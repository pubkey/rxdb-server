import assert from 'assert';

import {
    RxCollection,
    RxDocumentData,
    RxJsonSchema,
    clone,
    createRxDatabase,
    randomToken
} from 'rxdb/plugins/core';
import {
    type RxServerChangeValidator,
    type RxServerQueryModifier,
    createRxServer
} from '../../plugins/server';
import {
    replicateServer
} from '../../plugins/replication-server';
import {
    schemaObjects,
    schemas,
    humansCollection,
    ensureReplicationHasNoErrors,
    isFastMode,
    HumanDocumentType,
    humanDefault,
    randomStringWithSpecialChars
} from 'rxdb/plugins/test-utils';
import { ensureReplicationEndpointIsValid } from 'rxdb/plugins/replication-endpoint-tester';
import { nextPort, customFetchWithFixedHeaders } from './test-helpers.ts';
import { wait, waitUntil } from 'async-test-util';
import { EventSource } from 'eventsource';

import config from './config.ts';
import { AuthType, authHandler, headers, urlSubPaths } from './test-helpers.ts';
import { TEST_SERVER_ADAPTER } from './config-server.test.ts';


function trackedEventSource() {
    const open = new Set<EventSource>();
    let created = 0;
    class TrackedEventSource extends EventSource {
        constructor(...args: ConstructorParameters<typeof EventSource>) {
            super(...args);
            created++;
            open.add(this);
        }
        override close() {
            open.delete(this);
            super.close();
        }
    }
    return {
        EventSourceClass: TrackedEventSource,
        open,
        getCreatedCount: () => created
    };
}

describe('endpoint-replication.test.ts', () => {
    assert.ok(config);
    describe('basics', () => {
        it('should be able to reach the endpoint', async function () {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/pull';
            const response = await fetch(url, {
                headers
            });
            const data = await response.json();
            assert.ok(data.documents[0]);
            assert.ok(data.checkpoint);
            await col.database.close();
        });
    });
    describe('replication', () => {
        it('should replicate all data in both directions', async function () {
            const col = await humansCollection.create(5);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();
            const clientCol = await humansCollection.create(5);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            const docsB = await clientCol.find().exec();
            assert.strictEqual(docsB.length, 10);

            const docsA = await col.find().exec();
            assert.strictEqual(docsA.length, 10);

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('the endpoint must be valid according to the replication endpoint tester', async function () {
            this.timeout(1000 * 120);
            const serverCol = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol
            });
            await server.start();
            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer<HumanDocumentType>({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            await ensureReplicationEndpointIsValid(replicationState, {
                createDocument: () => ({
                    passportId: randomToken(12),
                    firstName: 'alice',
                    lastName: 'bob',
                    age: 1
                }),
                modifyDocument: (doc: HumanDocumentType) => ({ ...doc, age: (doc.age ?? 0) + 1 })
            });

            await replicationState.cancel();
            await serverCol.database.close();
            await clientCol.database.close();
        });
        it('create read update delete', async () => {
            const serverCol = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol
            });
            await server.start();
            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            // create
            const clientDoc = await clientCol.insert(schemaObjects.humanData(undefined, 1));
            await replicationState.awaitInSync();
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 1;
            });

            // update
            await clientDoc.incrementalPatch({ age: 2 });
            await replicationState.awaitInSync();
            await waitUntil(async () => {
                const serverDoc = await serverCol.findOne().exec(true);
                return serverDoc.age === 2;
            }, 1000);

            // delete
            await clientDoc.getLatest().remove();
            await replicationState.awaitInSync();
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 0;
            });

            /**
             * Cancel the live replication before the server database is closed,
             * otherwise it keeps pulling from the closed server and the 'fetch failed'
             * error is thrown by ensureReplicationHasNoErrors() while the next test runs.
             */
            await replicationState.cancel();
            await serverCol.database.close();
            await clientCol.database.close();
        });
        it('should give a 426 error on outdated versions', async () => {
            const newestSchema = clone(schemas.human);
            newestSchema.version = 1;
            const col = await humansCollection.createBySchema(newestSchema, undefined, undefined, { 1: d => d });
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            // check with plain requests
            for (const path of urlSubPaths) {
                const response = await fetch('http://localhost:' + port + '/' + endpoint.name + '/0/' + path);
                assert.strictEqual(response.status, 426);
            }

            // check with replication
            const clientCol = await humansCollection.createBySchema(schemas.human);
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.name + '/0',
                headers,
                push: {},
                pull: {},
                eventSource: EventSource
            });

            const errors: any[] = [];
            replicationState.error$.subscribe(err => errors.push(err));

            let emittedOutdated = false;
            replicationState.outdatedClient$.subscribe(() => emittedOutdated = true);
            await waitUntil(() => emittedOutdated);

            await waitUntil(() => errors.length > 0);
            const firstError = errors[0];
            assert.strictEqual(firstError.code, 'RC_PULL');

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('must replicate ongoing changes', async () => {
            const col = await humansCollection.create(5);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(5);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            await replicationState.awaitInSync();

            // server to client
            await col.insert(schemaObjects.humanData());
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 11;
            });

            // client to server
            await clientCol.insert(schemaObjects.humanData());
            await waitUntil(async () => {
                const docs = await col.find().exec();
                return docs.length === 12;
            });

            // do not miss updates when connection is dropped
            await server.adapter.closeAllConnections(server.serverApp);

            await col.insert(schemaObjects.humanData());
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 13;
            });

            await replicationState.cancel();
            col.database.close();
            clientCol.database.close();
        });
        it('should not keep the pullStream open when the client closes it while the authHandler runs', async function () {
            this.timeout(10000);
            const col = await humansCollection.create(0);
            const port = await nextPort();
            let responseWrites = 0;
            const adapter = Object.assign({}, TEST_SERVER_ADAPTER, {
                responseWrite(res: any, data: string) {
                    responseWrites++;
                    return TEST_SERVER_ADAPTER.responseWrite(res, data);
                }
            });
            const server = await createRxServer({
                adapter,
                database: col.database,
                port,
                authHandler: async (requestHeaders) => {
                    await wait(300);
                    return authHandler(requestHeaders);
                }
            });
            const endpoint = server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const abortController = new AbortController();
            fetch('http://localhost:' + port + '/' + endpoint.urlPath + '/pullStream', {
                headers,
                signal: abortController.signal
            }).catch(() => { });
            await wait(50);
            abortController.abort();
            // wait until the authHandler is done
            await wait(1000);

            const writesBefore = responseWrites;
            await col.insert(schemaObjects.humanData(undefined, 1, headers.userid));
            await wait(1000);
            assert.strictEqual(responseWrites, writesBefore);

            await col.database.close();
        });
        it('should keep only one open EventSource after pause() and start()', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const tracked = trackedEventSource();
            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: tracked.EventSourceClass
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();
            assert.strictEqual(tracked.open.size, 1);

            await replicationState.pause();
            assert.strictEqual(tracked.open.size, 0);

            await replicationState.start();
            await replicationState.awaitInSync();
            assert.strictEqual(tracked.open.size, 1);

            await col.insert(schemaObjects.humanData('after-restart'));
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 2;
            });

            await replicationState.cancel();
            assert.strictEqual(tracked.open.size, 0);
            await col.database.close();
            await clientCol.database.close();
        });
        it('should not open an EventSource when start() is called while cancel() is running', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const tracked = trackedEventSource();
            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: tracked.EventSourceClass
            });
            await replicationState.awaitInSync();

            const cancelPromise = replicationState.cancel();
            await Promise.resolve();
            await Promise.resolve();
            await replicationState.start().catch(() => { });
            await cancelPromise;
            await wait(20);

            assert.strictEqual(tracked.open.size, 0);
            await col.database.close();
            await clientCol.database.close();
        });
        it('should replicate the newest document state when the authHandler has a varying latency', async () => {
            const col = await humansCollection.create(0);
            const port = await nextPort();
            let streamAuthCalls = 0;
            let slowAuthDone = false;
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler: async (requestHeaders) => {
                    if (requestHeaders.accept === 'text/event-stream') {
                        streamAuthCalls++;
                        if (streamAuthCalls === 2) {
                            await wait(300);
                            slowAuthDone = true;
                        }
                    }
                    return authHandler(requestHeaders);
                },
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();
            await waitUntil(() => streamAuthCalls === 1);

            const doc = await col.insert(schemaObjects.humanData('order-doc', 1, 'v1'));
            await doc.incrementalPatch({ firstName: 'v2' });

            await waitUntil(() => slowAuthDone && streamAuthCalls === 3);
            await replicationState.awaitInSync();
            await wait(200);

            const clientDoc = await clientCol.findOne('order-doc').exec(true);
            assert.strictEqual(clientDoc.firstName, 'v2');

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('should start the pull from pull.initialCheckpoint', async () => {
            const col = await humansCollection.create(5);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const firstBatch = await (await fetch(url + '/pull?lwt=0&id=&limit=3', { headers })).json();
            assert.strictEqual(firstBatch.documents.length, 3);

            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: false,
                pull: {
                    initialCheckpoint: firstBatch.checkpoint
                },
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInitialReplication();

            const clientDocs = await clientCol.find().exec();
            assert.strictEqual(clientDocs.length, 2);

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('should start the push from push.initialCheckpoint', async () => {
            const col = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            await clientCol.insert(schemaObjects.humanData('a-old', 1));
            const lastOldDoc = await clientCol.insert(schemaObjects.humanData('b-old', 1));
            const lastOldDocData = lastOldDoc.toJSON(true);
            await wait(5);
            await clientCol.insert(schemaObjects.humanData('c-new', 1));

            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: false,
                push: {
                    initialCheckpoint: {
                        id: lastOldDocData.passportId,
                        lwt: lastOldDocData._meta.lwt
                    }
                }
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInitialReplication();

            const serverDocs = await col.find().exec();
            assert.deepStrictEqual(serverDocs.map(d => d.primary).sort(), ['c-new']);

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('should call push.waitBeforePersist before pushing ongoing changes', async () => {
            const col = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            let waitBeforePersistCalls = 0;
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: true,
                push: {
                    waitBeforePersist: () => {
                        waitBeforePersistCalls++;
                        return Promise.resolve();
                    }
                }
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            await clientCol.insert(schemaObjects.humanData('live-doc', 1));
            await waitUntil(async () => (await col.find().exec()).length === 1);
            assert.ok(waitBeforePersistCalls > 0);

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
    });
    describe('authentification', () => {
        it('should drop clients whose auth data has an expired validUntil', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler: (requestHeaders) => {
                    const authData = authHandler(requestHeaders) as any;
                    return {
                        data: authData.data,
                        validUntil: Date.now() - 1000
                    };
                },
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            for (const path of urlSubPaths) {
                const response = await fetch(url + '/' + path, {
                    method: path === 'push' ? 'POST' : 'GET',
                    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                    body: path === 'push' ? JSON.stringify([]) : undefined
                });
                assert.strictEqual(response.status, 401, path);
                await response.text();
            }
            await col.database.close();
        });
        it('should drop non authenticated clients', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;

            // check with plain requests
            for (const path of urlSubPaths) {
                const fullUrl = url + '/' + path;
                const method = path === 'push' ? 'POST' : 'GET';
                const response = await fetch(fullUrl, { method });
                assert.equal(response.status, 401);
                const data = await response.json();
            }

            // check with replication
            const clientCol = await humansCollection.create(1);
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers: {},
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource,
                retryTime: 100
            });

            let emittedUnauthorized = false;
            replicationState.unauthorized$.subscribe(() => emittedUnauthorized = true);

            await waitUntil(() => emittedUnauthorized === true);

            // setting correct headers afterwards should make the replication work again
            replicationState.headers = headers;
            await replicationState.awaitInSync();

            await col.insert(schemaObjects.humanData('after-correct-headers'));
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 3;
            }, 2500, 150);

            await replicationState.awaitInSync();
            await col.insert(schemaObjects.humanData('after-correct-headers-ongoing'));
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 4;
            });

            await replicationState.cancel();
            col.database.close();
            clientCol.database.close();
        });
        it('should not open a new EventSource after cancel() while retrying on 401', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const tracked = trackedEventSource();
            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers: {},
                live: true,
                push: {},
                pull: {},
                eventSource: tracked.EventSourceClass,
                retryTime: 50
            });
            let emittedUnauthorized = false;
            replicationState.unauthorized$.subscribe(() => emittedUnauthorized = true);
            await waitUntil(() => emittedUnauthorized === true);

            await replicationState.cancel();
            const createdOnCancel = tracked.getCreatedCount();
            await wait(300);

            assert.strictEqual(tracked.getCreatedCount(), createdOnCancel);
            assert.strictEqual(tracked.open.size, 0);
            await col.database.close();
            await clientCol.database.close();
        });
        it('should disconnect an open /pullStream when the auth becomes invalid', async function () {
            this.timeout(10 * 1000);
            const col = await humansCollection.create(1);
            const port = await nextPort();
            let isValid = true;
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler: (requestHeaders) => {
                    if (!isValid) {
                        throw new Error('auth expired');
                    }
                    return authHandler(requestHeaders);
                },
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/pullStream';
            const eventSource = new EventSource(url, { fetch: customFetchWithFixedHeaders(headers) });
            const errorCodes: (number | undefined)[] = [];
            eventSource.onerror = (err) => errorCodes.push(err.code);
            await waitUntil(() => eventSource.readyState === eventSource.OPEN);

            isValid = false;
            await col.insert(schemaObjects.humanData());

            // the stream ends, so the client starts to reconnect
            await waitUntil(() => errorCodes.length > 0);
            assert.strictEqual(eventSource.readyState, eventSource.CONNECTING);

            // the reconnect is answered with a 401
            await waitUntil(() => errorCodes.includes(401), 8000);
            assert.strictEqual(eventSource.readyState, eventSource.CLOSED);

            eventSource.close();
            await col.database.close();
        });
        it('should have access-control-allow-credentials set to true for /pull and /pullStream', async () => {
            const col = await humansCollection.create(5);
            await col.insert(schemaObjects.humanData('only-matching', 1, headers.userid));

            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port,
                cors: `http://localhost:${port}`
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            // ---- /pull ----
            const pullUrl = `http://localhost:${port}/${endpoint.urlPath}/pull`;
            const pullResponse = await fetch(pullUrl, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    ...headers
                }
            });

            assert.strictEqual(
                pullResponse.headers.get('access-control-allow-credentials'),
                'true',
                'Expected Access-Control-Allow-Credentials header to be true for /pull'
            );
            assert.strictEqual(
                pullResponse.headers.get('access-control-allow-origin'),
                `http://localhost:${port}`,
                'Expected Access-Control-Allow-Origin to match request origin for /pull'
            );

            // ---- /pullStream ----
            // We do a plain fetch to just inspect the headers (not consume the SSE stream)
            const pullStreamUrl = `http://localhost:${port}/${endpoint.urlPath}/pullStream`;
            const pullStreamResponse = await fetch(pullStreamUrl, {
                method: 'GET',
                headers: {
                    'Accept': 'text/event-stream',
                    ...headers
                }
            });

            assert.strictEqual(
                pullStreamResponse.headers.get('access-control-allow-credentials'),
                'true',
                'Expected Access-Control-Allow-Credentials header to be true for /pullStream'
            );
            assert.strictEqual(
                pullStreamResponse.headers.get('access-control-allow-origin'),
                `http://localhost:${port}`,
                'Expected Access-Control-Allow-Origin to match request origin for /pullStream'
            );

            await col.database.close();
        });
    });
    describe('queryModifier', () => {
        const queryModifier: RxServerQueryModifier<AuthType, HumanDocumentType> = (authData, query) => {
            query.selector.firstName = { $eq: authData.data.userid };
            return query;
        };
        it('should only return the matching documents to the client', async () => {
            const serverCol = await humansCollection.create(5);
            await serverCol.insert(schemaObjects.humanData('only-matching', 1, headers.userid));
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                queryModifier
            });
            await server.start();
            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            // only the allowed document should be on the client
            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 1;
            });

            // also ongoing events should only be replicated if matching
            await serverCol.bulkInsert([
                schemaObjects.humanData('matching1', 1, headers.userid),
                schemaObjects.humanData('matching2', 1, headers.userid),
                schemaObjects.humanData(),
                schemaObjects.humanData()
            ]);
            await replicationState.awaitInSync();

            await waitUntil(async () => {
                const docs = await clientCol.find().exec();
                return docs.length === 3;
            });

            await replicationState.cancel();
            serverCol.database.close();
            clientCol.database.close();
        });
        it('should use the current auth data to filter the events of an open pullStream', async () => {
            const serverCol = await humansCollection.create(0);
            let currentUserId = headers.userid;
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler: () => ({
                    validUntil: Date.now() + 100000,
                    data: { userid: currentUserId }
                }),
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                queryModifier
            });
            await server.start();

            const events: any[] = [];
            const eventSource = new EventSource('http://localhost:' + port + '/' + endpoint.urlPath + '/pullStream', {
                fetch: customFetchWithFixedHeaders(headers)
            });
            eventSource.onmessage = event => events.push(JSON.parse(event.data));
            const hasDoc = (id: string) => events.some(e => e.documents && e.documents.some((d: any) => d.passportId === id));
            await waitUntil(() => eventSource.readyState === EventSource.OPEN);

            await serverCol.insert(schemaObjects.humanData('before-change', 1, headers.userid));
            await waitUntil(() => hasDoc('before-change'));

            // the user has no longer access to the documents of the old userid
            currentUserId = 'bob';
            await serverCol.insert(schemaObjects.humanData('after-change', 1, headers.userid));
            await serverCol.insert(schemaObjects.humanData('bob-doc', 1, 'bob'));
            await waitUntil(() => hasDoc('bob-doc'));
            assert.strictEqual(hasDoc('after-change'), false);

            eventSource.close();
            await serverCol.database.close();
        });
        it('should end the pullStream when the queryModifier throws for the current auth data', async () => {
            const serverCol = await humansCollection.create(0);
            let currentUserId = headers.userid;
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler: () => ({
                    validUntil: Date.now() + 100000,
                    data: { userid: currentUserId }
                }),
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                queryModifier: (authData, query) => {
                    if (authData.data.userid === 'blocked-user') {
                        throw new Error('user is blocked');
                    }
                    return queryModifier(authData, query);
                }
            });
            await server.start();

            let errored = false;
            const eventSource = new EventSource('http://localhost:' + port + '/' + endpoint.urlPath + '/pullStream', {
                fetch: customFetchWithFixedHeaders(headers)
            });
            eventSource.onerror = () => errored = true;
            await waitUntil(() => eventSource.readyState === EventSource.OPEN);

            currentUserId = 'blocked-user';
            await serverCol.insert(schemaObjects.humanData('after-block', 1, headers.userid));
            // the server must end the stream instead of crashing
            await waitUntil(() => errored);

            eventSource.close();
            await serverCol.database.close();
        });
        it('should only accept the matching documents on the server', async () => {
            const serverCol = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                queryModifier
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            await clientCol.insert(schemaObjects.humanData('only-matching', 1, headers.userid));
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            await replicationState.awaitInSync();

            let forbiddenEmitted = false;
            replicationState.forbidden$.subscribe(() => forbiddenEmitted = true);

            // only the allowed document should be on the server
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 1;
            });

            // also ongoing events should only be replicated if matching
            await clientCol.insert(schemaObjects.humanData('matching1', 1, headers.userid));
            await replicationState.awaitInSync();
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 2;
            });

            // when at least one document does not match, do no longer push anything
            await clientCol.bulkInsert([
                schemaObjects.humanData(),
                schemaObjects.humanData(),
                schemaObjects.humanData('matching2', 2, headers.userid)
            ]);
            await wait(isFastMode() ? 100 : 200);

            // should not have pushed anything
            const serverDocs = await serverCol.find().exec();
            assert.strictEqual(serverDocs.length, 2);

            await waitUntil(() => forbiddenEmitted === true);

            await replicationState.cancel();
            serverCol.database.close();
            clientCol.database.close();
        });
        it('should not leak non-matching documents in the /push conflict response', async () => {
            const serverCol = await humansCollection.create(0);

            /**
             * A document that belongs to another user ('bob').
             * The client below authenticates as 'alice' and the queryModifier
             * only allows it to see documents where firstName === 'alice',
             * so the content of this document must never reach the client.
             */
            const foreignDocId = 'foreign-doc';
            const foreignDoc = schemaObjects.humanData(foreignDocId, 42, 'bob');
            foreignDoc.lastName = 'TopSecretLastName';
            await serverCol.insert(foreignDoc);

            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                queryModifier
            });
            await server.start();

            /**
             * The client pushes a write for the primary key of the foreign
             * document. It passes the write checks because the
             * newDocumentState is crafted to match the queryModifier and no
             * assumedMasterState is sent.
             */
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/push';
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify([{
                    newDocumentState: {
                        passportId: foreignDocId,
                        firstName: headers.userid,
                        lastName: 'anything',
                        age: 1,
                        _deleted: false
                    }
                }])
            });
            const responseBody = await response.text();

            assert.ok(
                !responseBody.includes('TopSecretLastName') && !responseBody.includes('"bob"'),
                'The server must not return the content of a document that the queryModifier does not allow the client to see, got: ' + responseBody
            );
            assert.strictEqual(response.status, 403);

            await serverCol.database.close();
        });
    });
    describe('changeValidator', () => {
        const changeValidator: RxServerChangeValidator<AuthType, HumanDocumentType> = (authData, change) => {
            if (change.assumedMasterState && change.assumedMasterState.firstName !== authData.data.userid) {
                return false;
            }
            if (change.newDocumentState.firstName !== authData.data.userid) {
                return false;
            }
            return true;
        };
        it('should not accept non-allowed writes', async () => {
            const serverCol = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                changeValidator
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            await replicationState.awaitInSync();
            let forbiddenEmitted = false;
            replicationState.forbidden$.subscribe(() => forbiddenEmitted = true);

            // insert document
            const clientDoc = await clientCol.insert(schemaObjects.humanData(undefined, 1, headers.userid));
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 1;
            });

            // update document
            await clientDoc.incrementalPatch({ age: 2 });
            await replicationState.awaitInSync();
            await waitUntil(async () => {
                const serverDoc = await serverCol.findOne().exec(true);
                return serverDoc.age === 2;
            });

            // make disallowed change
            await clientDoc.getLatest().incrementalPatch({ firstName: 'foobar' });
            await waitUntil(() => forbiddenEmitted === true);
            const serverDocAfter = await serverCol.findOne().exec(true);
            assert.strictEqual(serverDocAfter.firstName, headers.userid);

            await replicationState.cancel();
            serverCol.database.close();
            clientCol.database.close();
        });
        it('should not accept an insert with an assumedMasterState when the changeValidator only allows updates', async () => {
            const serverCol = await humansCollection.create(0);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                // only allow updates, no inserts
                changeValidator: (_authData, change) => !!change.assumedMasterState
            });
            await server.start();

            const newDoc = Object.assign(
                schemaObjects.humanData('forged-insert', 1, headers.userid),
                { _deleted: false }
            );
            const response = await fetch('http://localhost:' + port + '/' + endpoint.urlPath + '/push', {
                method: 'POST',
                headers: {
                    'Accept': 'application/json',
                    'Content-Type': 'application/json',
                    ...headers
                },
                body: JSON.stringify([{
                    newDocumentState: newDoc,
                    assumedMasterState: newDoc
                }])
            });
            assert.strictEqual(response.status, 403);
            const serverDocs = await serverCol.find().exec();
            assert.strictEqual(serverDocs.length, 0);

            await serverCol.database.close();
        });
    });
    describe('special characters in primary keys', () => {
        it('should replicate documents whose primary key contains url-unsafe characters', async function () {
            this.timeout(8000);

            const col = await humansCollection.create(0);
            // passport ids that contain characters which are relevant for URL query parsing.
            await col.insert(schemaObjects.humanData('first-doc'));
            await col.insert(schemaObjects.humanData('second&doc'));

            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer<HumanDocumentType>({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: false,
                push: {},
                // use batchSize=1 so the checkpoint id containing '&'
                // is actually sent back to the server on a subsequent pull.
                pull: { batchSize: 1 },
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            const clientDocs = await clientCol.find().exec();
            const clientIds = clientDocs.map(d => d.passportId).sort();
            assert.deepStrictEqual(clientIds, ['first-doc', 'second&doc']);

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
        it('should replicate documents with emojis and special characters in both directions', async function () {
            this.timeout(10000);
            function specialString() {
                return '%&#+?=/ \\😊🏳️‍🌈äß' + randomStringWithSpecialChars(8, 12);
            }

            const col = await humansCollection.create(0);
            const serverDocs = new Array(3).fill(0).map(() => schemaObjects.humanData(specialString(), 20, specialString()));
            await col.bulkInsert(serverDocs);

            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer<HumanDocumentType>({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: { batchSize: 1 },
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            const clientDocs = await clientCol.find().exec();
            assert.deepStrictEqual(
                clientDocs.map(d => d.toJSON()).sort((a, b) => a.passportId < b.passportId ? -1 : 1),
                serverDocs.slice(0).sort((a, b) => a.passportId < b.passportId ? -1 : 1)
            );

            // client to server
            const clientDoc = schemaObjects.humanData(specialString(), 21, specialString());
            await clientCol.insert(clientDoc);
            await waitUntil(async () => {
                const doc = await col.findOne(clientDoc.passportId).exec();
                return !!doc && doc.firstName === clientDoc.firstName;
            });

            // server to client over the pullStream
            const streamDoc = schemaObjects.humanData(specialString(), 22, specialString());
            await col.insert(streamDoc);
            await waitUntil(async () => {
                const doc = await clientCol.findOne(streamDoc.passportId).exec();
                return !!doc && doc.firstName === streamDoc.firstName;
            });

            await replicationState.cancel();
            await col.database.close();
            await clientCol.database.close();
        });
    });
    describe('.serverOnlyFields', () => {
        it('should not return serverOnlyFields to /pull requests', async () => {
            const col = await humansCollection.create(3);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/pull';
            const response = await fetch(url, {
                headers
            });
            const data = await response.json();

            data.documents.forEach((doc: RxDocumentData<HumanDocumentType>) => {
                assert.strictEqual(typeof doc.lastName, 'undefined');

                // these fields must also not be set
                assert.strictEqual(typeof doc._rev, 'undefined');
                assert.strictEqual(typeof doc._meta, 'undefined');
            });

            await col.database.close();
        });
        it('should not emit serverOnlyFields to /pullStream', async () => {
            const col = await humansCollection.create(3);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/pullStream';
            const eventSource = new EventSource(url, { fetch: customFetchWithFixedHeaders(headers) });
            const emitted: { documents: RxDocumentData<HumanDocumentType>[] }[] = [];
            eventSource.onmessage = event => {
                const eventData = JSON.parse(event.data);
                emitted.push(eventData);
            };

            await waitUntil(async () => {
                await col.insert(schemaObjects.humanData());
                return emitted.length > 3;
            });

            emitted.forEach(ev => {
                ev.documents.forEach((doc: RxDocumentData<HumanDocumentType>) => {
                    assert.strictEqual(typeof doc.lastName, 'undefined');

                    // these fields must also not be set
                    assert.strictEqual(typeof doc._rev, 'undefined');
                    assert.strictEqual(typeof doc._meta, 'undefined');
                });
            });

            await col.database.close();
        });
        it('should replicate a new document from client to server when serverOnlyFields are set', async () => {
            // Use humanDefault on both sides so the insert with lastName
            // stripped by the server is still schema-valid.
            const serverCol = await humansCollection.createBySchema(humanDefault);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: serverCol,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            const clientCol = await humansCollection.createBySchema(humanDefault);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            // insert a new document on the client
            await clientCol.insert(schemaObjects.humanData('new-doc-test', 1));
            await replicationState.awaitInSync();

            // the new document should appear on the server
            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 1;
            });

            const serverDoc = await serverCol.findOne().exec(true);
            assert.strictEqual(serverDoc.passportId, 'new-doc-test');

            await replicationState.cancel();
            await serverCol.database.close();
            await clientCol.database.close();
        });
        it('should not allow clients to set serverOnlyFields when inserting NEW documents via /push', async () => {
            // A client must not be able to populate a server-only field
            // when creating a new document via the replication push endpoint.
            // The /set REST endpoint already guards against this (via
            // stripServerOnlyFields), but the replication /push handler
            // passes the client document straight into masterWrite when
            // there is no existing serverDoc, so any server-only field
            // value sent by the client would be persisted.
            const serverCol = await humansCollection.createBySchema(humanDefault);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint<HumanDocumentType>({
                name: randomToken(10),
                collection: serverCol,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            const clientCol = await humansCollection.createBySchema(humanDefault);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = replicateServer<HumanDocumentType>({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            // Client inserts a new document and includes a value for the
            // server-only field. The schema allows lastName as a normal
            // field on the client, but the server treats it as server-only
            // and must not accept the client-provided value on insert.
            const hackedValue = 'HackedByClient';
            const newDoc = schemaObjects.humanData('push-new-doc-server-only');
            newDoc.lastName = hackedValue;
            await clientCol.insert(newDoc);
            await replicationState.awaitInSync();


            await waitUntil(async () => {
                const docs = await serverCol.find().exec();
                return docs.length === 1;
            });

            const serverDoc = await serverCol.findOne().exec(true);
            assert.strictEqual(serverDoc.passportId, 'push-new-doc-server-only');
            assert.notStrictEqual(
                serverDoc.lastName,
                hackedValue,
                'Client must not be able to set a server-only field on document creation via replication /push'
            );

            await replicationState.cancel();
            await serverCol.database.close();
            await clientCol.database.close();
        });
        it('should not return serverOnlyFields in push conflict responses', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            // get the current server doc
            const serverDoc = await col.findOne().exec(true);
            const docData = serverDoc.toJSON(true);
            const primaryPath = col.schema.primaryPath;
            const docId = (docData as any)[primaryPath];

            // modify the server doc to create a conflict
            await serverDoc.patch({ firstName: 'ServerUpdate' });

            // push with stale assumedMasterState to trigger a conflict
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath + '/push';
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify([{
                    assumedMasterState: {
                        [primaryPath]: docId,
                        passportId: docData.passportId,
                        firstName: docData.firstName,
                        lastName: docData.lastName,
                        age: docData.age,
                        _deleted: false
                    },
                    newDocumentState: {
                        [primaryPath]: docId,
                        passportId: docData.passportId,
                        firstName: 'ClientUpdate',
                        age: docData.age,
                        _deleted: false
                    }
                }])
            });
            const conflicts = await response.json();

            // should have a conflict
            assert.ok(conflicts.length > 0);

            // conflict documents should NOT contain serverOnlyFields
            conflicts.forEach((doc: RxDocumentData<HumanDocumentType>) => {
                assert.strictEqual(typeof doc.lastName, 'undefined');
                assert.strictEqual(typeof (doc as any)._rev, 'undefined');
                assert.strictEqual(typeof (doc as any)._meta, 'undefined');
            });

            await col.database.close();
        });
        it('should keep serverOnlyFields on writes', async () => {
            const col = await humansCollection.create(1);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col,
                serverOnlyFields: ['lastName']
            });
            await server.start();

            const clientCol = await humansCollection.createBySchema(humanDefault);
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = await replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            let serverDoc = await col.findOne().exec(true);
            const lastNameBefore = serverDoc.lastName;
            await replicationState.awaitInSync();

            const clientDoc = await clientCol.findOne().exec(true);
            await clientDoc.patch({ firstName: 'foobar' });
            await replicationState.awaitInSync();

            serverDoc = await col.findOne().exec(true);
            assert.strictEqual(serverDoc.firstName, 'foobar');
            assert.strictEqual(serverDoc.lastName, lastNameBefore);

            await replicationState.cancel();
            await col.database.close();
        });
        it('should allow pushing updates when the queryModifier uses a serverOnlyField', async () => {
            const col = await humansCollection.create(0);
            await col.bulkInsert([
                { ...schemaObjects.humanData('owned'), age: 42 },
                { ...schemaObjects.humanData('foreign'), age: 1 }
            ]);
            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: col.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint({
                name: randomToken(10),
                collection: col,
                queryModifier: (_authData, query) => {
                    query.selector.age = { $eq: 42 };
                    return query;
                },
                serverOnlyFields: ['age']
            });
            await server.start();

            const clientCol = await humansCollection.create(0);
            const replicationState = replicateServer({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url: 'http://localhost:' + port + '/' + endpoint.urlPath,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            let forbidden = false;
            replicationState.forbidden$.subscribe(() => forbidden = true);
            await replicationState.awaitInSync();

            const clientDocs = await clientCol.find().exec();
            assert.deepStrictEqual(clientDocs.map(d => d.primary), ['owned']);
            assert.strictEqual(typeof clientDocs[0].age, 'undefined');

            await clientDocs[0].incrementalPatch({ firstName: 'changed' });
            await waitUntil(async () => {
                const serverDoc = await col.findOne('owned').exec(true);
                return forbidden || serverDoc.firstName === 'changed';
            });
            assert.strictEqual(forbidden, false);
            const serverDoc = await col.findOne('owned').exec(true);
            assert.strictEqual(serverDoc.firstName, 'changed');
            assert.strictEqual(serverDoc.age, 42);

            await replicationState.cancel();
            await clientCol.database.close();
            await col.database.close();
        });
        it('should not produce false conflicts when a serverOnlyField is absent from the stored document', async () => {
            /**
             * Reproduces a conflict-handling bug:
             * When a document is stored on the server without the configured
             * serverOnlyField (e.g. because the field is optional and was
             * never set), the push endpoint merges a `null` value for that
             * field into the assumedMasterState before calling masterWrite.
             * masterWrite's isEqual check then fails because the stored
             * masterState has no such property, causing a false conflict
             * that silently reverts the client's update.
             */
            type ConflictDocType = {
                id: string;
                counter: number;
                serverSecret?: string;
            };
            const conflictSchema: RxJsonSchema<ConflictDocType> = {
                version: 0,
                primaryKey: 'id',
                type: 'object',
                properties: {
                    id: { type: 'string', maxLength: 100 },
                    counter: { type: 'integer', minimum: 0, maximum: 1000, multipleOf: 1 },
                    serverSecret: { type: 'string', maxLength: 100 }
                },
                required: ['id', 'counter']
            };

            async function createCol(): Promise<RxCollection<ConflictDocType>> {
                const db = await createRxDatabase<{ items: RxCollection<ConflictDocType> }>({
                    name: randomToken(10),
                    storage: config.storage.getStorage(),
                    multiInstance: false
                });
                const cols = await db.addCollections({
                    items: { schema: conflictSchema }
                });
                return cols.items;
            }

            const serverCol = await createCol();
            // Insert a document WITHOUT the server-only field.
            // serverSecret is optional in the schema, so this is a valid write.
            await serverCol.insert({ id: 'doc1', counter: 0 });

            const port = await nextPort();
            const server = await createRxServer({
                adapter: TEST_SERVER_ADAPTER,
                database: serverCol.database,
                authHandler,
                port
            });
            const endpoint = await server.addReplicationEndpoint<ConflictDocType>({
                name: randomToken(10),
                collection: serverCol,
                serverOnlyFields: ['serverSecret']
            });
            await server.start();

            const clientCol = await createCol();
            const url = 'http://localhost:' + port + '/' + endpoint.urlPath;
            const replicationState = replicateServer<ConflictDocType>({
                collection: clientCol,
                replicationIdentifier: randomToken(10),
                url,
                headers,
                live: true,
                push: {},
                pull: {},
                eventSource: EventSource
            });
            ensureReplicationHasNoErrors(replicationState);
            await replicationState.awaitInSync();

            // Client has the doc without serverSecret (as expected, it is stripped).
            const clientDoc = await clientCol.findOne('doc1').exec(true);
            assert.strictEqual(clientDoc.counter, 0);
            assert.strictEqual(typeof clientDoc.serverSecret, 'undefined');

            // Client modifies the document. This push must not produce a
            // false conflict because the only real change is `counter`.
            await clientDoc.getLatest().patch({ counter: 1 });
            await replicationState.awaitInSync();

            // The update must be reflected on the server. With the bug,
            // the false conflict overwrites the client's change, so the
            // server counter stays at 0.
            const serverDoc = await serverCol.findOne('doc1').exec(true);
            assert.strictEqual(
                serverDoc.counter,
                1,
                'server counter should be updated to 1 (false conflict silently reverts client update)'
            );

            await replicationState.cancel();
            await serverCol.database.close();
            await clientCol.database.close();
        });
    });
});

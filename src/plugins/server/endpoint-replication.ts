import {
    FilledMangoQuery,
    RxCollection,
    RxReplicationHandler,
    RxReplicationWriteToMasterRow,
    StringKeys,
    prepareQuery,
    getChangedDocumentsSinceQuery,
    RxDocumentData
} from 'rxdb/plugins/core';
import { getReplicationHandlerByCollection } from 'rxdb/plugins/replication-websocket';
import type { RxServer } from './rx-server.ts';
import type {
    RxServerAuthData,
    RxServerChangeValidator,
    RxServerEndpoint,
    RxServerQueryModifier
} from './types.ts';
import { concatMap, filter, takeWhile, tap } from 'rxjs';
import {
    ensureNotFalsy,
    lastOfArray
} from 'rxdb/plugins/utils';

import {
    docContainsServerOnlyFields,
    doesContainRegexQuerySelector,
    getAuthDataByRequest,
    getDocAllowedMatcher,
    mergeServerDocumentFieldsMonad,
    removeServerOnlyFieldsMonad,
    setCors,
    stripServerOnlyFieldsMonad
} from './helper.ts';
import type { RxServerCheckpoint } from '../replication-server/types.ts';

export type RxReplicationEndpointMessageType = {
    id: string;
    method: StringKeys<RxReplicationHandler<any, any>> | 'auth';
    params: any[];
};

export class RxServerReplicationEndpoint<ServerAppType, AuthType, RxDocType> implements RxServerEndpoint<AuthType, RxDocType> {
    readonly type = 'replication';
    readonly urlPath: string;
    readonly changeValidator: RxServerChangeValidator<AuthType, RxDocType>;
    readonly queryModifier: RxServerQueryModifier<AuthType, RxDocType>;
    constructor(
        public readonly server: RxServer<ServerAppType, AuthType>,
        public readonly name: string,
        public readonly collection: RxCollection<RxDocType>,
        queryModifier: RxServerQueryModifier<AuthType, RxDocType>,
        changeValidator: RxServerChangeValidator<AuthType, RxDocType>,
        public readonly serverOnlyFields: string[],
        public readonly cors?: string,
    ) {
        const adapter = this.server.adapter;

        setCors(this.server, [this.name].join('/'), cors);
        blockPreviousReplicationVersionPaths(this.server, [this.name].join('/'), collection.schema.version);

        this.urlPath = [this.name, collection.schema.version].join('/');

        const primaryPath = this.collection.schema.primaryPath;
        const replicationHandler: RxReplicationHandler<RxDocType, RxServerCheckpoint> = getReplicationHandlerByCollection<RxDocType>(this.server.database, collection.name);
        this.queryModifier = (authData, query) => {
            if (doesContainRegexQuerySelector(query.selector)) {
                throw new Error('$regex queries not allowed because of DOS-attacks');
            }
            return queryModifier(authData, query);
        }
        this.changeValidator = (authData, change) => {
            if (
                (change.assumedMasterState && docContainsServerOnlyFields(serverOnlyFields, change.assumedMasterState)) ||
                docContainsServerOnlyFields(serverOnlyFields, change.newDocumentState)
            ) {
                return false;
            }
            return changeValidator(authData, change);
        }
        const removeServerOnlyFields = removeServerOnlyFieldsMonad<RxDocType>(this.serverOnlyFields);
        const mergeServerDocumentFields = mergeServerDocumentFieldsMonad<RxDocType>(this.serverOnlyFields);
        const stripServerOnlyFields = stripServerOnlyFieldsMonad<RxDocType>(this.serverOnlyFields);

        this.server.adapter.get(this.server.serverApp, '/' + this.urlPath + '/pull', async (req: any, res: any) => {
            const authData = await getAuthDataByRequest(this.server, req, res);
            if (!authData) { return; }

            const urlQuery = adapter.getRequestQuery(req);
            const id = urlQuery.id ? urlQuery.id as string : '';
            const lwt = urlQuery.lwt ? parseFloat(urlQuery.lwt as string) : 0;
            const limit = urlQuery.limit ? parseInt(urlQuery.limit as string, 10) : 1;
            const plainQuery = getChangedDocumentsSinceQuery<RxDocType, RxServerCheckpoint>(
                this.collection.storageInstance,
                limit,
                { id, lwt }
            );
            const useQueryChanges: FilledMangoQuery<RxDocType> = this.queryModifier(
                ensureNotFalsy(authData),
                plainQuery
            );
            const prepared = prepareQuery<RxDocType>(
                this.collection.schema.jsonSchema,
                useQueryChanges
            );
            const result = await this.collection.storageInstance.query(prepared);

            const newCheckpoint: RxServerCheckpoint = result.documents.length === 0 ? { id, lwt } : {
                id: ensureNotFalsy(lastOfArray(result.documents))[primaryPath] as string,
                lwt: ensureNotFalsy(lastOfArray(result.documents))._meta.lwt
            };
            const responseDocuments = result.documents.map(d => removeServerOnlyFields(d));
            adapter.setResponseHeader(res, 'Content-Type', 'application/json');
            adapter.endResponseJson(res, {
                documents: responseDocuments,
                checkpoint: newCheckpoint
            });
        });

        this.server.adapter.post(this.server.serverApp, '/' + this.urlPath + '/push', async (req: any, res: any) => {
            const authData = await getAuthDataByRequest(this.server, req, res);
            if (!authData) { return; }

            const docDataMatcherWrite = getDocAllowedMatcher(this, ensureNotFalsy(authData as any));
            const rows: RxReplicationWriteToMasterRow<RxDocType>[] = adapter.getRequestBody(req);
            const ids: string[] = [];
            rows.forEach(row => ids.push((row.newDocumentState as any)[primaryPath]));

            for (const row of rows) {
                // TODO remove this check
                if (row.assumedMasterState && (row.assumedMasterState as any)._meta) {
                    throw new Error('body document contains meta!');
                }
            }

            const currentStateDocsArray = await this.collection.storageInstance.findDocumentsById(ids, true);
            const currentStateDocs = new Map<string, RxDocumentData<RxDocType>>();
            currentStateDocsArray.forEach(d => currentStateDocs.set((d as any)[primaryPath], d));

            /**
             * The client must also be allowed to access the state that is
             * currently stored on the server for the documents it writes to.
             * Only checking the client-provided newDocumentState/assumedMasterState
             * is not enough: a client can send a write for the primary of a foreign
             * document with a newDocumentState that matches the queryModifier and
             * without an assumedMasterState. The write itself is then refused by
             * the replication protocol because it is a conflict, but the conflict
             * response contains the full stored master document which would leak
             * documents that the queryModifier does not allow the client to see.
             */
            const nonAllowedServerDoc = currentStateDocsArray.find(d => !docDataMatcherWrite(d as any));
            if (nonAllowedServerDoc) {
                adapter.closeConnection(res, 403, 'Forbidden');
                return;
            }

            const useRows: typeof rows = rows.map((row) => {
                const id = (row.newDocumentState as any)[primaryPath];
                const serverDoc = currentStateDocs.get(id);
                // When the document does not yet exist on the server, strip
                // server-only fields from the new document state so a client
                // cannot populate them on insert. Updates of existing docs
                // are already protected because mergeServerDocumentFields
                // overwrites those fields with the stored server value.
                const newDocumentState = serverDoc
                    ? mergeServerDocumentFields(row.newDocumentState, serverDoc)
                    : stripServerOnlyFields(row.newDocumentState);
                return {
                    newDocumentState,
                    assumedMasterState: mergeServerDocumentFields(row.assumedMasterState as any, serverDoc)
                } as typeof row;
            });

            const nonAllowedRow = useRows.find(row => (
                !docDataMatcherWrite(row.newDocumentState as any) ||
                (row.assumedMasterState && !docDataMatcherWrite(row.assumedMasterState as any))
            ));
            if (nonAllowedRow) {
                adapter.closeConnection(res, 403, 'Forbidden');
                return;
            }

            /**
             * The changeValidator gets the document state that is stored on the server
             * instead of the assumedMasterState sent by the client.
             * The replication handler inserts a document that does not exist
             * on the server, even when the client sent an assumedMasterState,
             * so for these writes the changeValidator must see an insert.
             */
            const hasInvalidChange = rows.some(row => !this.changeValidator(ensureNotFalsy(authData), {
                newDocumentState: removeServerOnlyFields(row.newDocumentState),
                assumedMasterState: removeServerOnlyFields(
                    currentStateDocs.get((row.newDocumentState as any)[primaryPath]) as any
                )
            }));
            if (hasInvalidChange) {
                adapter.closeConnection(res, 403, 'Forbidden');
                return;
            }

            const conflicts = await replicationHandler.masterWrite(useRows);

            /**
             * The conflict response contains the documents as they are stored on
             * the server. Ensure none of them is a document that the client is not
             * allowed to see, for example when the stored document was changed by
             * someone else between the check above and the write.
             */
            const nonAllowedConflict = conflicts.find(c => !docDataMatcherWrite(c as any));
            if (nonAllowedConflict) {
                adapter.closeConnection(res, 403, 'Forbidden');
                return;
            }

            adapter.setResponseHeader(res, 'Content-Type', 'application/json');
            adapter.endResponseJson(res, conflicts.map(c => removeServerOnlyFields(c)));
        });
        this.server.adapter.get(this.server.serverApp, '/' + this.urlPath + '/pullStream', async (req, res) => {
            /**
             * The client can close the request while the authHandler runs.
             * The close event is then already emitted when the stream would be set up,
             * so the stream must not be started.
             */
            let requestClosed = false;
            adapter.onRequestClose(req, () => {
                requestClosed = true;
            });
            const authData = await getAuthDataByRequest<AuthType, any, any>(this.server, req, res);
            if (!authData) { return; }
            if (requestClosed) {
                adapter.endResponse(res);
                return;
            }

            adapter.setSSEHeaders(res);
            const subscription = replicationHandler.masterChangeStream$.pipe(
                concatMap(async (changes) => {
                    /**
                     * The auth-data might be expired
                     * so we re-run the auth parsing each time
                     * before emitting an event.
                     */
                    let authData: RxServerAuthData<AuthType>;
                    try {
                        authData = await server.authHandler(adapter.getRequestHeaders(req));
                    } catch (err) {
                        /**
                         * The SSE headers are already sent, so no 401 can be returned here.
                         * Instead the stream is ended, the client reconnects
                         * and then gets the 401 response on the new request.
                         */
                        return null;
                    }

                    if (changes === 'RESYNC') {
                        return changes;
                    } else {
                        /**
                         * The auth data can be different from the one of the connect,
                         * so the documents must be filtered by the current auth data.
                         */
                        let docDataMatcherStream: (docData: any) => boolean;
                        try {
                            docDataMatcherStream = getDocAllowedMatcher(this, authData);
                        } catch (err) {
                            // the queryModifier does not allow this auth data, so end the stream
                            return null;
                        }
                        const useDocs = changes.documents.filter(d => docDataMatcherStream(d as any));
                        return {
                            documents: useDocs,
                            checkpoint: changes.checkpoint
                        };
                    }
                }),
                takeWhile(f => f !== null),
                tap({ complete: () => adapter.endResponse(res) }),
                filter(f => f !== null && (f === 'RESYNC' || f.documents.length > 0))
            ).subscribe(filteredAndModified => {
                if (filteredAndModified === 'RESYNC') {
                    adapter.responseWrite(res, 'data: ' + JSON.stringify(filteredAndModified) + '\n\n');
                } else {
                    const responseDocuments = ensureNotFalsy(filteredAndModified).documents.map(d => removeServerOnlyFields(d as any));
                    adapter.responseWrite(
                        res,
                        'data: ' + JSON.stringify({
                            documents: responseDocuments,
                            checkpoint: ensureNotFalsy(filteredAndModified).checkpoint
                        }) + '\n\n'
                    );
                }

            });

            /**
             * @link https://youtu.be/0PcMuYGJPzM?si=AxkczxcMaUwhh8k9&t=363
             */
            adapter.onRequestClose(req, () => {
                subscription.unsubscribe();
                adapter.endResponse(res);
            });
        });
    }
}


/**
 * "block" the previous version urls and send a 426 on them so that
 * the clients know they must update.
 */
export function blockPreviousReplicationVersionPaths(
    server: RxServer<any, any>,
    path: string,
    currentVersion: number

) {
    let v = 0;
    while (v < currentVersion) {
        const version = v;
        /**
         * Some adapters do not allow regex or handle them property (like Koa),
         * so to make it easier, use the hard-coded array of path parts.
         */
        [
            '',
            'pull',
            'push',
            'pullStream'
        ].forEach(subPath => {
            server.adapter.all(server.serverApp, '/' + path + '/' + version + '/' + subPath, (req, res) => {
                server.adapter.closeConnection(res, 426, 'Outdated version ' + version + ' (newest is ' + currentVersion + ')');
            });
        });
        v++;
    }
}

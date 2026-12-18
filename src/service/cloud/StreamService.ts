/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

/* eslint-disable max-classes-per-file */
import { CloudUser, Executor, JanusSession, JanusSessionType } from "../../CommonTypes";
import * as types from "../../types";
import * as db from "../../db/Model";
import { AppException } from "../../api/AppException";
import { CloudKeyService } from "./CloudKeyService";
import { RepositoryFactory } from "../../db/RepositoryFactory";
import { StreamNotificationService } from "./StreamNotificationService";
import { AclFunctionNameX, CloudAclChecker } from "./CloudAclChecker";
import { PolicyService } from "./PolicyService";
import { BasePolicy } from "./BasePolicy";
import { CloudAccessValidator } from "./CloudAccessValidator";
import { DbDuplicateError } from "../../error/DbDuplicateError";
import { ActiveUsersMap } from "../../cluster/master/ipcServices/ActiveUsers";
import { BaseContainerService } from "./BaseContainerService";
import * as WebRtcTypes from "../webrtc/v2/WebRtcTypes";
import { WebSocketExtendedWithJanus } from "../../CommonTypes";
import { Config } from "../../cluster/common/ConfigUtils";
import { JanusContextFactory } from "./JanusContextFactory";
import { StreamSubscription } from "../../api/main/stream/StreamApiTypes";
import { StreamId } from "../webrtc/v2/WebRtcTypes";
import { SubscribeOnExistingRequest, UnsubscribeOnExistingRequest, UpdateSubscriptionsRequest } from "../webrtc/v2/janus/videoroom/Types";
import { JanusRoomsWatcher } from "./JanusRoomsWatcher";
import { JanusContext, isPublishingSession } from "./JanusContext";
import { AdminJanusConnection } from "./AdminJanusConnection";
import { JanusVideoRoomMapper } from "./JanusVideoRoomMapper";

const JanusConstants = {
    PLUGIN: "janus.plugin.videoroom",
    PTYPE: {
        PUBLISHER: "publisher",
        SUBSCRIBER: "subscriber",
    },
    SESSION_TYPE: {
        MAIN: "main" as JanusSessionType,
        SUBSCRIBER: "subscriber" as JanusSessionType,
    },
    REQUEST: {
        CREATE: "create",
        JOIN: "join",
        PUBLISH: "publish",
        SUBSCRIBE: "subscribe",
        UNSUBSCRIBE: "unsubscribe",
        UPDATE: "update",
        START: "start",
        LEAVE: "leave",
        UNPUBLISH: "unpublish",
        CONFIGURE: "configure",
        EDIT: "edit",
        DESTROY: "destroy",
    },
} as const;

function roomLockKey(streamRoomId: types.stream.StreamRoomId): string {
    return `room/${streamRoomId}`;
}

export class StreamService extends BaseContainerService {
    private policy: StreamRoomPolicy;
    
    constructor(
        repositoryFactory: RepositoryFactory,
        host: types.core.Host,
        activeUsersMap: ActiveUsersMap,
        private cloudKeyService: CloudKeyService,
        private streamNotificationService: StreamNotificationService,
        private cloudAclChecker: CloudAclChecker,
        private policyService: PolicyService,
        private cloudAccessValidator: CloudAccessValidator,
        private config: Config,
        private janusContextFactory: JanusContextFactory,
        private adminJanusConnection: AdminJanusConnection,
        private janusVideoRoomMapper: JanusVideoRoomMapper,
        private janusRoomsWatcher: JanusRoomsWatcher,
    ) {
        super(repositoryFactory, activeUsersMap, host);
        this.policy = new StreamRoomPolicy(this.policyService);
    }
    
    async createStreamRoom(cloudUser: CloudUser, contextId: types.context.ContextId, resourceId: types.core.ClientResourceId | null, type: types.stream.StreamRoomType | undefined, users: types.cloud.UserId[], managers: types.cloud.UserId[], data: types.stream.StreamRoomData, keyId: types.core.KeyId, keys: types.cloud.KeyEntrySet[], policy: types.cloud.ContainerWithoutItemPolicy, emptyRoomTtl: types.core.Timespan, groups: types.cloud.GroupGrant[] = [], groupKeys: types.cloud.GroupKeyEntrySet[] = []) {
        this.policyService.validateContainerPolicyForContainer("policy", policy);
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, contextId);
        
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomCreate", []);
        this.policy.makeCreateContainerCheck(user, context, await this.withGroupManagers(contextId, user.userId, managers, groups), policy);
        
        const newKeys = await this.cloudKeyService.checkKeysAndUsersDuringCreation(contextId, keys, keyId, users, managers);
        const newGroupKeys = await this.cloudKeyService.checkGroupKeysAndGrantees(contextId, [keyId], [], groupKeys, keyId, groups.map(g => g.groupId));
        
        const janusRoomId = await (async () => {
            if (this.config.streams.mediaServer.fake) {
                return 1234;
            }
            try {
                const createResult = await this.adminJanusConnection.withJanus(async (janusVideoRoomPluginApi, sessionId, handleId) => {
                    return await janusVideoRoomPluginApi.create({
                        janus: "message",
                        session_id: sessionId,
                        plugin: JanusConstants.PLUGIN,
                        handle_id: handleId,
                        body: {
                            request: JanusConstants.REQUEST.CREATE,
                            permanent: false,
                            publishers: this.config.streams.mediaServer.videoRoom.maxPublishers,
                            bitrate: this.config.streams.mediaServer.videoRoom.maxBitrate,
                            bitrate_cap: this.config.streams.mediaServer.videoRoom.bitrateCap,
                        },
                    });
                });
                return createResult.plugindata.data.room;
            }
            catch {
                throw new AppException("MEDIA_SERVER_ERROR", "Failed to allocate room");
            }
        })();
        
        try {
            const streamRoom = await this.repositoryFactory.createStreamRoomRepository().createStreamRoom(contextId, resourceId, type, user.userId, managers, users, data, keyId, newKeys, policy, janusRoomId, emptyRoomTtl, {groups, groupKeys: newGroupKeys});
            this.streamNotificationService.sendStreamRoomCreated(streamRoom, context.solution);
            return streamRoom;
        }
        catch (err) {
            if (!this.config.streams.mediaServer.fake) {
                void this.destroyJanusRoom(janusRoomId);
            }
            if (err instanceof DbDuplicateError) {
                throw new AppException("DUPLICATE_RESOURCE_ID");
            }
            throw err;
        }
    }
    
    private async destroyJanusRoom(janusRoomId: number) {
        try {
            await this.adminJanusConnection.withJanus(async (janusVideoRoomPluginApi, sessionId, handleId) => {
                await janusVideoRoomPluginApi.destroy({
                    janus: "message",
                    session_id: sessionId,
                    plugin: JanusConstants.PLUGIN,
                    handle_id: handleId,
                    body: { request: JanusConstants.REQUEST.DESTROY, room: janusRoomId as WebRtcTypes.VideoRoomId },
                });
            });
        }
        catch { /* best-effort cleanup of an orphaned Janus room */ }
    }
    
    /**
     * Frees the media-server resources of a stream room that is no longer in the database:
     * the watcher state and the videoroom itself. Destroying the videoroom disconnects everyone
     * still in the call, which is what deleting a room during an active call has to do - otherwise
     * the room lives on in Janus with media flowing and no record on our side.
     *
     * Must run after the deleting transaction has committed, never inside it: it talks to Janus.
     * The videoroom is destroyed without waiting: an unreachable or silent media server must not stall
     * the delete (admin Janus requests run one at a time and have no timeout).
     */
    private async releaseStreamRoomMedia(streamRoom: db.stream.StreamRoom) {
        // With a fake media server every room shares one id, so there is nothing real to detach or destroy.
        const fake = this.config.streams.mediaServer.fake;
        await this.janusRoomsWatcher.releaseRoom(this.host, streamRoom.id, fake ? null : streamRoom.janusRoomId);
        if (!fake) {
            void this.destroyJanusRoom(streamRoom.janusRoomId);
        }
    }
    
    async updateStreamRoom(cloudUser: CloudUser, id: types.stream.StreamRoomId, users: types.cloud.UserId[], managers: types.cloud.UserId[], data: types.stream.StreamRoomData, keyId: types.core.KeyId, keys: types.cloud.KeyEntrySet[], version: types.stream.StreamRoomVersion, force: boolean, policy: types.cloud.ContainerWithoutItemPolicy | undefined, resourceId: types.core.ClientResourceId | null, groups: types.cloud.GroupGrant[] = [], groupKeys: types.cloud.GroupKeyEntrySet[] = []) {
        if (policy) {
            this.policyService.validateContainerPolicyForContainer("policy", policy);
        }
        
        const { streamRoom: rStreamRoom, context: usedContext, oldStreamRoom: old } = await this.repositoryFactory.withTransaction(async session => {
            const streamRoomRepository = this.repositoryFactory.createStreamRoomRepository(session);
            const oldStreamRoom = await streamRoomRepository.get(id);
            if (!oldStreamRoom) {
                throw new AppException("STREAM_ROOM_DOES_NOT_EXIST");
            }
            
            const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, oldStreamRoom.contextId);
            
            this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomUpdate", ["streamRoomId=" + id]);
            const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
            const effectiveManagers = await this.withGroupManagers(context.id, user.userId, managers, groups, userGroupIds);
            this.policy.makeUpdateContainerCheck(user, context, this.withGroupMembership(oldStreamRoom, user.userId, userGroupIds), effectiveManagers, policy);
            
            const currentVersion = <types.stream.StreamRoomVersion>oldStreamRoom.history.length;
            if (currentVersion !== version && !force) {
                throw new AppException("ACCESS_DENIED", "version does not match");
            }
            
            const availableKeyIds = this.cloudKeyService.getAvailableKeyIds(oldStreamRoom, keyId);
            const newKeys = await this.cloudKeyService.checkKeysAndClients(oldStreamRoom.contextId, availableKeyIds, oldStreamRoom.keys, keys, keyId, users, managers);
            const newGroupKeys = await this.cloudKeyService.checkGroupKeysAndGrantees(oldStreamRoom.contextId, availableKeyIds, oldStreamRoom.groupKeys || [], groupKeys, keyId, groups.map(g => g.groupId));
            if (oldStreamRoom.clientResourceId && resourceId && oldStreamRoom.clientResourceId !== resourceId) {
                throw new AppException("RESOURCE_ID_MISSMATCH");
            }
            try {
                const streamRoom = await streamRoomRepository.updateStreamRoom(oldStreamRoom, user.userId, managers, users, data, keyId, newKeys, policy, resourceId, {groups, groupKeys: newGroupKeys});
                return { streamRoom, context, oldStreamRoom };
            }
            catch (err) {
                if (err instanceof DbDuplicateError) {
                    throw new AppException("DUPLICATE_RESOURCE_ID");
                }
                throw err;
            }
        });
        
        const updatedStreamRoomUsers = old.managers.concat(old.users);
        const deletedUsers = old.managers.concat(old.users).filter(u => !updatedStreamRoomUsers.includes(u));
        const additionalUsersToNotify = await this.getUsersWithStatus(deletedUsers, usedContext.id, usedContext.solution);
        this.streamNotificationService.sendStreamRoomUpdated(rStreamRoom, usedContext.solution, additionalUsersToNotify);
        
        return rStreamRoom;
    }
    
    async rotateStreamRoomKeys(cloudUser: CloudUser, id: types.stream.StreamRoomId, keyId: types.core.KeyId, keys: types.cloud.KeyEntrySet[], groupKeys: types.cloud.GroupKeyEntrySet[], version: types.stream.StreamRoomVersion, force: boolean) {
        const {streamRoom: rStreamRoom, context: usedContext} = await this.repositoryFactory.withTransaction(async session => {
            const streamRoomRepository = this.repositoryFactory.createStreamRoomRepository(session);
            const oldStreamRoom = await streamRoomRepository.get(id);
            if (!oldStreamRoom) {
                throw new AppException("STREAM_ROOM_DOES_NOT_EXIST");
            }
            const {user, context} = await this.cloudAccessValidator.getUserFromContext(cloudUser, oldStreamRoom.contextId);
            this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomRotateKeys", ["streamRoomId=" + id]);
            const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
            if (!this.policy.canRotateContainerKeys(user, context, this.withGroupMembership(oldStreamRoom, user.userId, userGroupIds))) {
                throw new AppException("ACCESS_DENIED");
            }
            const currentVersion = <types.stream.StreamRoomVersion>oldStreamRoom.history.length;
            if (currentVersion !== version && !force) {
                // See ThreadService.rotateThreadKeys: on a re-key a version mismatch means the container moved,
                // most likely a concurrent re-key of the same stale key, and a client can retry rather than fail.
                throw new AppException("CONTAINER_ROTATED_ALREADY", {version: currentVersion, keyId: oldStreamRoom.keyId});
            }
            const availableKeyIds = this.cloudKeyService.getAvailableKeyIds(oldStreamRoom, keyId);
            const newKeys = await this.cloudKeyService.checkKeysAndClients(oldStreamRoom.contextId, availableKeyIds, oldStreamRoom.keys, keys, keyId, oldStreamRoom.users, oldStreamRoom.managers);
            const newGroupKeys = await this.cloudKeyService.checkGroupKeysAndGrantees(oldStreamRoom.contextId, availableKeyIds, oldStreamRoom.groupKeys || [], groupKeys, keyId, (oldStreamRoom.groups || []).map(g => g.groupId));
            const streamRoom = await streamRoomRepository.rotateKeys(oldStreamRoom, user.userId, keyId, newKeys, {groups: oldStreamRoom.groups || [], groupKeys: newGroupKeys});
            return {streamRoom, context};
        });
        this.streamNotificationService.sendStreamRoomUpdated(rStreamRoom, usedContext.solution, []);
        return rStreamRoom;
    }
    
    async deleteStreamRoom(executor: Executor, id: types.stream.StreamRoomId) {
        const result = await this.repositoryFactory.withTransaction(async session => {
            const streamRoomRepository = this.repositoryFactory.createStreamRoomRepository(session);
            const streamRoom = await streamRoomRepository.get(id);
            if (!streamRoom) {
                throw new AppException("STREAM_ROOM_DOES_NOT_EXIST");
            }
            
            const usedContext = await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, streamRoom.contextId, async (user, context) => {
                this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomDelete", ["streamRoomId=" + id]);
                const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
                if (!this.policy.canDeleteContainer(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds))) {
                    throw new AppException("ACCESS_DENIED");
                }
            });
            await streamRoomRepository.deleteStreamRoom(streamRoom.id);
            return { streamRoom, usedContext };
        });
        await this.releaseStreamRoomMedia(result.streamRoom);
        this.streamNotificationService.sendStreamRoomDeleted(result.streamRoom, result.usedContext.solution);
        return result.streamRoom;
    }
    
    async deleteManyStreamRooms(executor: Executor, streamRoomIds: types.stream.StreamRoomId[]) {
        const resultMap: Map<types.stream.StreamRoomId, "OK" | "STREAM_ROOM_DOES_NOT_EXIST" | "ACCESS_DENIED"> = new Map();
        for (const id of streamRoomIds) {
            resultMap.set(id, "STREAM_ROOM_DOES_NOT_EXIST");
        }
        
        const result = await this.repositoryFactory.withTransaction(async session => {
            const streamRoomRepository = this.repositoryFactory.createStreamRoomRepository(session);
            const streamRooms = await streamRoomRepository.getMany(streamRoomIds);
            if (streamRooms.length === 0) {
                return { context: null, toNotify: [] };
            }
            
            const contextId = streamRooms[0].contextId;
            let additionalAccessCheck: ((streamRoom: db.stream.StreamRoom) => boolean) = () => true;
            
            const usedContext = await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, contextId, async (user, context) => {
                this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomDeleteMany", []);
                const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
                additionalAccessCheck = streamRoom => this.policy.canDeleteContainer(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds));
            });
            
            const toDelete: types.stream.StreamRoomId[] = [];
            const toNotify: db.stream.StreamRoom[] = [];
            for (const streamRoom of streamRooms) {
                if (streamRoom.contextId !== contextId) {
                    throw new AppException("RESOURCES_HAVE_DIFFERENT_CONTEXTS");
                }
                if (!additionalAccessCheck(streamRoom)) {
                    resultMap.set(streamRoom.id, "ACCESS_DENIED");
                }
                else {
                    resultMap.set(streamRoom.id, "OK");
                    toDelete.push(streamRoom.id);
                    toNotify.push(streamRoom);
                }
            }
            await streamRoomRepository.deleteManyStreamRooms(toDelete);
            return { context: usedContext, toNotify };
        });
        
        if (result.context) {
            for (const deletedStreamRoom of result.toNotify) {
                await this.releaseStreamRoomMedia(deletedStreamRoom);
                this.streamNotificationService.sendStreamRoomDeleted(deletedStreamRoom, result.context.solution);
            }
        }
        
        const resultArray: types.stream.StreamRoomDeleteStatus[] = [];
        for (const [id, status] of resultMap) {
            resultArray.push({ id, status });
        }
        
        return { contextId: result.context ? result.context.id : null, results: resultArray };
    }
    
    async deleteStreamRoomsByContext(contextId: types.context.ContextId, solutionId: types.cloud.SolutionId) {
        const streamRoomRepository = this.repositoryFactory.createStreamRoomRepository();
        await streamRoomRepository.deleteOneByOneByContext(contextId, async streamRoom => {
            await this.releaseStreamRoomMedia(streamRoom);
            this.streamNotificationService.sendStreamRoomDeleted(streamRoom, solutionId);
        });
    }
    
    async getStreamRoom(executor: Executor, streamRoomId: types.stream.StreamRoomId, type: types.stream.StreamRoomType | undefined) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        const ownGroupIds = await this.verifyRoomAccess(executor, streamRoom, "stream/streamRoomGet");
        if (type && streamRoom.type !== type) {
            throw new AppException("STREAM_ROOM_DOES_NOT_EXIST");
        }
        const groupEpochs = await this.getGroupEpochs(streamRoom.contextId, [streamRoom]);
        return {streamRoom, ownGroupIds, groupEpochs};
    }
    
    // =================================================================================================
    //  WebRTC Signaling
    // =================================================================================================
    
    async updateRemoteSubscriptions(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, subscriptionsToAdd: StreamSubscription[], subscriptionsToRemove: StreamSubscription[], websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const { streamRoom, ctx, user } = await this.ensureActiveStreamRoomWithAcl(cloudUser, streamRoomId, websocket, wsId, "stream/streamUpdateSubscriptions");
        return ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const result = await this.updateRemoteSubscriptionsInternal(user.userId, streamRoom, ctx, subscriptionsToAdd, subscriptionsToRemove);
            if (subscriptionsToAdd.length > 0) {
                await this.janusRoomsWatcher.addSubscriptions(this.host, streamRoom.id, user.userId, subscriptionsToAdd);
                this.streamNotificationService.sendStreamSubscribedEvent(streamRoom, { streamRoomId: streamRoom.id, userId: user.userId, subscriptions: subscriptionsToAdd });
            }
            if (subscriptionsToRemove.length > 0) {
                await this.janusRoomsWatcher.removeSubscriptions(this.host, streamRoom.id, user.userId, subscriptionsToRemove);
                this.streamNotificationService.sendStreamUnsubscribedEvent(streamRoom, { streamRoomId: streamRoom.id, userId: user.userId, subscriptions: subscriptionsToRemove });
            }
            return result;
        });
    }
    
    private async updateRemoteSubscriptionsInternal(userId: types.cloud.UserId, streamRoom: db.stream.StreamRoom, ctx: JanusContext, subscriptionsToAdd: StreamSubscription[], subscriptionsToRemove: StreamSubscription[]) {
        const existingSignalingSession = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.MAIN, streamRoom.janusRoomId);
        if (!existingSignalingSession) {
            throw new AppException("NOT_CONNECTED_TO_THE_ROOM");
        }
        
        if (subscriptionsToAdd.length === 0 && subscriptionsToRemove.length === 0) {
            throw new AppException("NO_SUBSCRIPTIONS_TO_MODIFY");
        }
        
        const existingJanusSession = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.SUBSCRIBER, streamRoom.janusRoomId);
        
        // Without an existing subscriber session there is nothing to unsubscribe from; the only
        // valid operation is the initial subscribe, which lazily creates the subscriber session.
        if (!existingJanusSession) {
            if (subscriptionsToRemove.length > 0) {
                throw new AppException("NO_SUBSCRIPTIONS_TO_MODIFY");
            }
            return this.joinAsRemoteSubscriber(userId, streamRoom, ctx, subscriptionsToAdd);
        }
        
        return this.modifyExistingRemoteSubscriptions(existingJanusSession, ctx, subscriptionsToAdd, subscriptionsToRemove);
    }
    
    private async joinAsRemoteSubscriber(userId: types.cloud.UserId, streamRoom: db.stream.StreamRoom, ctx: JanusContext, subscriptions: StreamSubscription[]) {
        const sessionType = JanusConstants.SESSION_TYPE.SUBSCRIBER;
        const mappedStreams = subscriptions.map(x => ({ feed: x.streamId, mid: x.streamTrackId }));
        
        let janusSessionX;
        try {
            janusSessionX = await ctx.createJanusSession(`${sessionType}/${streamRoom.janusRoomId}`, streamRoom.id, sessionType, userId);
            const janusSession = janusSessionX.session;
            const res = await ctx.ws.janusVideoRoomPluginApi.joinAsSubscriber({
                janus: "message",
                session_id: janusSession.id,
                plugin: JanusConstants.PLUGIN,
                handle_id: janusSession.handle,
                body: {
                    request: JanusConstants.REQUEST.JOIN,
                    ptype: JanusConstants.PTYPE.SUBSCRIBER,
                    room: streamRoom.janusRoomId,
                    data: true,
                    use_msid: true,
                    streams: mappedStreams,
                },
            });
            janusSessionX.addStreamsOffer(res.plugindata.data.streams.map((p: any) => p.feed_id as WebRtcTypes.StreamId));
            janusSessionX.addSubscriptions(subscriptions);
            return { sessionId: janusSession.id, offer: res.jsep };
        }
        catch (e) {
            if (janusSessionX) {
                try {
                    await ctx.deleteJanusSession(janusSessionX.session.id);
                }
                catch { /* ignore cleanup errors, they will be logged but user should not receive them */ }
            }
            throw e;
        }
    }
    
    async restartSubscriberIce(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const { streamRoom, ctx } = await this.ensureActiveStreamRoomWithAcl(cloudUser, streamRoomId, websocket, wsId, "stream/streamUpdateSubscriptions");
        return ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const existingJanusSession = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.SUBSCRIBER, streamRoom.janusRoomId);
            if (!existingJanusSession) {
                throw new AppException("NOT_CONNECTED_TO_THE_ROOM");
            }
            const janusSession = existingJanusSession.session;
            let res;
            try {
                // the plugin owns the subscriber's offer, so the restart is asked for rather than offered
                res = await ctx.ws.janusVideoRoomPluginApi.restartSubscriberIce({
                    janus: "message",
                    session_id: janusSession.id,
                    plugin: JanusConstants.PLUGIN,
                    handle_id: janusSession.handle,
                    body: { request: JanusConstants.REQUEST.CONFIGURE, restart: true },
                });
            }
            catch (e) {
                if (e instanceof AppException) {
                    throw e;
                }
                throw new AppException("MEDIA_SERVER_ERROR", "Failed to restart subscriber ICE");
            }
            // Janus may answer with the new offer in place, or send it afterwards as a reoffer event
            return { sessionId: janusSession.id, offer: res.jsep ? res.jsep : undefined };
        });
    }
    
    private async modifyExistingRemoteSubscriptions(existingJanusSession: JanusSession, ctx: JanusContext, subscriptionsToAdd: StreamSubscription[], subscriptionsToRemove: StreamSubscription[]) {
        const mappedStreamsToAdd = subscriptionsToAdd.map(x => ({ feed: x.streamId, mid: x.streamTrackId }));
        const mappedStreamsToRemove = subscriptionsToRemove.map(x => ({ feed: x.streamId, mid: x.streamTrackId }));
        const janusSession = existingJanusSession.session;
        
        const baseRequest = {
            janus: "message",
            session_id: janusSession.id,
            plugin: JanusConstants.PLUGIN,
            handle_id: janusSession.handle,
            body: {} as any,
        };
        
        let res: any;
        
        try {
            if (mappedStreamsToAdd.length > 0 && mappedStreamsToRemove.length > 0) {
                baseRequest.body = { request: JanusConstants.REQUEST.UPDATE, subscribe: mappedStreamsToAdd, unsubscribe: mappedStreamsToRemove };
                res = await ctx.ws.janusVideoRoomPluginApi.updateSubscriptions(baseRequest as UpdateSubscriptionsRequest);
            }
            else if (mappedStreamsToAdd.length > 0) {
                baseRequest.body = { request: JanusConstants.REQUEST.SUBSCRIBE, streams: mappedStreamsToAdd };
                res = await ctx.ws.janusVideoRoomPluginApi.subscribeOnExisting(baseRequest as SubscribeOnExistingRequest);
            }
            else {
                baseRequest.body = { request: JanusConstants.REQUEST.UNSUBSCRIBE, streams: mappedStreamsToRemove };
                res = await ctx.ws.janusVideoRoomPluginApi.unsubscribeOnExisting(baseRequest as UnsubscribeOnExistingRequest);
            }
        }
        catch (e) {
            // the plugin api already turned the Janus error into a specific one, so keep it instead of
            // flattening every cause into the same message
            if (e instanceof AppException) {
                throw e;
            }
            throw new AppException("MEDIA_SERVER_ERROR", "Modify subscription failed");
        }
        
        if (this.hasStreamsArray(res)) {
            existingJanusSession.addStreamsOffer(res.plugindata.data.streams.map((p: any) => p.feed_id) as types.stream.StreamId[]);
        }
        existingJanusSession.addSubscriptions(subscriptionsToAdd);
        existingJanusSession.removeSubscriptions(subscriptionsToRemove);
        return { sessionId: janusSession.id, offer: res.jsep ? res.jsep : undefined };
    }
    
    async acceptStreamOffer(cloudUser: CloudUser, answer: { type: "answer", sdp: string }, sessionId: types.stream.SessionId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        const session = ctx.findJanusSession(sessionId);
        
        const streamRoom = await this.getDbStreamRoom(session.streamRoomId);
        if (streamRoom.state === "closed") {
            throw new AppException("STREAM_ROOM_CLOSED");
        }
        await this.verifyRoomAccess(cloudUser, streamRoom, "stream/streamAcceptOffer");
        
        await ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const current = ctx.findJanusSessionByIdOrReturnNull(sessionId);
            if (!current) {
                return;
            }
            try {
                await ctx.ws.janusVideoRoomPluginApi.start({
                    janus: "message",
                    session_id: current.session.id,
                    plugin: JanusConstants.PLUGIN,
                    handle_id: current.session.handle,
                    body: { request: JanusConstants.REQUEST.START },
                    jsep: answer,
                });
                current.acceptStreamsOffer();
            }
            catch {
                throw new AppException("MEDIA_SERVER_ERROR", "Failed to start media session");
            }
        });
    }
    
    async setStreamOffer(_cloudUser: CloudUser, offer: { type: "offer", sdp: string }, sessionId: types.stream.SessionId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        const session = ctx.findJanusSession(sessionId);
        const streamRoom = await this.getDbStreamRoom(session.streamRoomId);
        
        return ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const current = ctx.findJanusSessionByIdOrReturnNull(sessionId);
            if (!current) {
                throw new AppException("INVALID_PARAMS", "Stream session no longer available");
            }
            const janusSession = current.session;
            let res;
            try {
                res = await ctx.ws.janusVideoRoomPluginApi.configure({
                    janus: "message",
                    session_id: janusSession.id,
                    plugin: JanusConstants.PLUGIN,
                    handle_id: janusSession.handle,
                    body: { request: JanusConstants.REQUEST.CONFIGURE },
                    jsep: offer,
                });
            }
            catch {
                throw new AppException("MEDIA_INVALID_SDP", "Failed to configure stream");
            }
            return {
                sessionId: janusSession.id,
                answer: res.jsep,
            };
        });
    }
    
    async trickle(cloudUser: CloudUser, rtcCandidate: WebRtcTypes.RTCIceCandidate, sessionId: types.stream.SessionId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        const session = ctx.findJanusSession(sessionId);
        
        const streamRoom = await this.getDbStreamRoom(session.streamRoomId);
        if (streamRoom.state === "closed") {
            throw new AppException("STREAM_ROOM_CLOSED");
        }
        await this.verifyRoomAccess(cloudUser, streamRoom, "stream/streamTrickle");
        
        await ctx.ws.janusVideoRoomPluginApi.trickle({
            janus: "trickle",
            session_id: session.session.id,
            plugin: JanusConstants.PLUGIN,
            handle_id: session.session.handle,
            candidate: rtcCandidate,
        });
    }
    
    async publishStream(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, offer: { type: "offer", sdp: string }, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const { streamRoom, ctx, user, context } = await this.ensureActiveStreamRoomWithAcl(cloudUser, streamRoomId, websocket, wsId, "stream/streamPublish");
        // Media is encrypted with the room's key, so publishing into a room still wrapped to a grantee group's
        // superseded epoch is a write a departed member can read — the same case as sending a message.
        await this.checkGroupEpochs(streamRoom, this.policy.isForwardSecrecyEnforced(context, streamRoom));
        return ctx.runExclusive(roomLockKey(streamRoom.id), () => this.publishStreamLocked(streamRoom, ctx, user.userId, offer));
    }
    
    private async publishStreamLocked(streamRoom: db.stream.StreamRoom, ctx: JanusContext, userId: types.cloud.UserId, offer: { type: "offer", sdp: string }) {
        const sessionType = JanusConstants.SESSION_TYPE.MAIN;
        
        const existingSession = this.findJanusSession(ctx, sessionType, streamRoom.janusRoomId);
        const isAlreadyJoined = !!(existingSession && existingSession.janusPublisherId);
        
        if (isAlreadyJoined && existingSession && existingSession.publishedStreams.length > 0) {
            throw new AppException("MEDIA_SERVER_ERROR", "Stream already published");
        }
        
        const janusSessionX = existingSession || await ctx.createJanusSession(`${sessionType}/${streamRoom.janusRoomId}`, streamRoom.id, sessionType, userId);
        const janusSession = janusSessionX.session;
        
        if (!isAlreadyJoined) {
            const joinRes = await ctx.ws.janusVideoRoomPluginApi.joinAsPublisher({
                janus: "message",
                session_id: janusSession.id,
                plugin: JanusConstants.PLUGIN,
                handle_id: janusSession.handle,
                body: {
                    request: JanusConstants.REQUEST.JOIN,
                    ptype: JanusConstants.PTYPE.PUBLISHER,
                    room: streamRoom.janusRoomId,
                    display: userId,
                },
            });
            
            janusSessionX.janusPublisherId = joinRes.plugindata.data.id as WebRtcTypes.VideoRoomPublisherId;
            
            await this.janusRoomsWatcher.addSessionToWatch({
                host: this.host,
                streamRoomId: streamRoom.id,
                janusRoomId: streamRoom.janusRoomId as number,
                publisherId: Number(janusSessionX.janusPublisherId),
                ttl: streamRoom.emptyRoomTtl,
            });
        }
        
        const publisherId = Number(janusSessionX.janusPublisherId);
        
        try {
            const res = await ctx.ws.janusVideoRoomPluginApi.publish({
                janus: "message",
                session_id: janusSession.id,
                plugin: JanusConstants.PLUGIN,
                handle_id: janusSession.handle,
                body: { request: JanusConstants.REQUEST.PUBLISH, e2ee: true, display: userId, data: true },
                jsep: offer,
            });
            
            if ("streams" in res.plugindata.data && Array.isArray(res.plugindata.data.streams)) {
                const publisher = this.janusVideoRoomMapper.normalizePublisher({ id: publisherId, streams: res.plugindata.data.streams, display: janusSessionX.userId });
                const convertedPublisher = this.janusVideoRoomMapper.convertPublisherToPublisherAsStream(publisher);
                
                janusSessionX.keepPublishedStream(publisher);
                janusSessionX.streamPublishedEventEmitted = false;
                
                if (janusSessionX.peerConnectionEstablished) {
                    janusSessionX.streamPublishedEventEmitted = true;
                    this.streamNotificationService.sendStreamPublishedEvent(streamRoom, {
                        streamRoomId: streamRoom.id,
                        stream: convertedPublisher,
                        userId,
                    });
                }
                
                return {
                    sessionId: janusSession.id,
                    answer: res.jsep,
                    publishedData: { streamRoomId: streamRoom.id, userId, stream: convertedPublisher },
                };
            }
            
            throw new AppException("MEDIA_SERVER_ERROR", "Publish returned no streams");
        }
        catch (e) {
            if (AppException.is(e, "MEDIA_SERVER_ERROR")) {
                throw e;
            }
            throw new AppException("MEDIA_INVALID_SDP", "Failed to publish stream");
        }
    }
    
    async updateStream(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, offer: { type: "offer", sdp: string }, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const { streamRoom, ctx, user, context } = await this.ensureActiveStreamRoomWithAcl(cloudUser, streamRoomId, websocket, wsId, "stream/streamUpdate");
        await this.checkGroupEpochs(streamRoom, this.policy.isForwardSecrecyEnforced(context, streamRoom));
        return ctx.runExclusive(roomLockKey(streamRoom.id), () => this.updateStreamLocked(streamRoom, ctx, user.userId, offer));
    }
    
    private async updateStreamLocked(streamRoom: db.stream.StreamRoom, ctx: JanusContext, userId: types.cloud.UserId, offer: { type: "offer", sdp: string }) {
        const janusSessionX = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.MAIN, streamRoom.janusRoomId);
        if (!janusSessionX) {
            throw new AppException("NOT_CONNECTED_TO_THE_ROOM");
        }
        
        const janusSession = janusSessionX.session;
        const publisherId = janusSessionX.janusPublisherId as unknown as StreamId;
        
        const beforePublisher = [...janusSessionX.publishedStreams].reverse().find(p => Number(p.id) === Number(publisherId));
        const beforeTracks: WebRtcTypes.Stream[] = beforePublisher ? beforePublisher.streams : [];
        
        let res;
        try {
            res = await ctx.ws.janusVideoRoomPluginApi.configure({
                janus: "message",
                session_id: janusSession.id,
                plugin: JanusConstants.PLUGIN,
                handle_id: janusSession.handle,
                body: { request: JanusConstants.REQUEST.CONFIGURE },
                jsep: offer,
            });
        }
        catch {
            throw new AppException("MEDIA_INVALID_SDP", "Failed to configure stream");
        }
        
        if ("streams" in res.plugindata.data && Array.isArray(res.plugindata.data.streams)) {
            const afterTracks: WebRtcTypes.Stream[] = (res.plugindata.data.streams ?? []).map(s => this.janusVideoRoomMapper.normalizeStream(s));
            const publisher = this.janusVideoRoomMapper.normalizePublisher({ id: publisherId, streams: afterTracks, display: janusSessionX.userId });
            const convertedPublisher = this.janusVideoRoomMapper.convertPublisherToPublisherAsStream(publisher);
            
            const trackDiffs = this.diffTracks(beforeTracks, afterTracks);
            const tracksAdded: WebRtcTypes.Stream[] = [];
            const tracksRemoved: WebRtcTypes.Stream[] = [];
            const tracksModified: { before: WebRtcTypes.Stream; after: WebRtcTypes.Stream }[] = [];
            for (const d of trackDiffs) {
                if (d.before && d.after) {
                    tracksModified.push({ before: d.before, after: d.after });
                }
                else if (d.after) {
                    tracksAdded.push(d.after);
                }
                else if (d.before) {
                    tracksRemoved.push(d.before);
                }
            }
            
            this.streamNotificationService.sendStreamUpdatedEvent(streamRoom, {
                streamRoomId: streamRoom.id,
                streamId: Number(publisherId),
                userId,
                tracksAdded,
                tracksRemoved,
                tracksModified,
            });
            
            janusSessionX.keepPublishedStream(publisher);
            
            return {
                sessionId: janusSession.id,
                answer: res.jsep,
                publishedData: { streamRoomId: streamRoom.id, userId, stream: convertedPublisher },
            };
        }
        else {
            throw new AppException("MEDIA_SERVER_ERROR", "Update returned no streams");
        }
    }
    
    async unpublishStream(cloudUser: CloudUser, sessionId: types.stream.SessionId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        const session = ctx.findJanusSession(sessionId);
        
        const streamRoom = await this.getDbStreamRoom(session.streamRoomId);
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, streamRoom.contextId);
        
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamUnpublish", ["streamRoomId=" + streamRoom.id]);
        const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        if (!this.policy.canReadContainer(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds))) {
            throw new AppException("ACCESS_DENIED");
        }
        
        await ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const current = ctx.findJanusSessionByIdOrReturnNull(sessionId);
            if (!current) {
                return;
            }
            await ctx.ws.janusVideoRoomPluginApi.unpublish({
                janus: "message",
                session_id: current.session.id,
                plugin: JanusConstants.PLUGIN,
                handle_id: current.session.handle,
                body: { request: JanusConstants.REQUEST.UNPUBLISH },
            });
            
            for (const published of [...current.publishedStreams]) {
                current.removePublishedStream(published.id as unknown as WebRtcTypes.StreamId);
            }
            // unpublishing tears the publisher's PeerConnection down on the media server, so the next
            // publication has to wait for webrtcup again before it is announced as published
            current.peerConnectionEstablished = false;
            
            this.streamNotificationService.sendStreamUnpublishedEvent(streamRoom, {
                streamRoomId: streamRoom.id,
                streamId: Number(current.janusPublisherId),
                userId: user.userId,
            });
        });
    }
    
    async joinStreamRoom(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const { streamRoom, ctx, user } = await this.ensureActiveStreamRoomWithAcl(cloudUser, streamRoomId, websocket, wsId, "stream/streamRoomJoin");
        const signalingSessionType = JanusConstants.SESSION_TYPE.MAIN;
        await ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const currentSession = this.findJanusSession(ctx, signalingSessionType, streamRoom.janusRoomId);
            if (currentSession) {
                return;
            }
            const newSession = await ctx.createJanusSession(`${signalingSessionType}/${streamRoom.janusRoomId}`, streamRoom.id, signalingSessionType, user.userId);
            try {
                const joinRes = await ctx.ws.janusVideoRoomPluginApi.joinAsPublisher({
                    janus: "message",
                    session_id: newSession.session.id,
                    plugin: JanusConstants.PLUGIN,
                    handle_id: newSession.session.handle,
                    body: {
                        request: JanusConstants.REQUEST.JOIN,
                        ptype: JanusConstants.PTYPE.PUBLISHER, // Join as publisher WITHOUT media
                        room: streamRoom.janusRoomId,
                        display: user.userId,
                    },
                });
                
                newSession.janusPublisherId = joinRes.plugindata.data.id as WebRtcTypes.VideoRoomPublisherId;
                
                await this.janusRoomsWatcher.addSessionToWatch({
                    host: this.host,
                    streamRoomId: streamRoom.id,
                    janusRoomId: streamRoom.janusRoomId as number,
                    publisherId: Number(newSession.janusPublisherId),
                    ttl: streamRoom.emptyRoomTtl,
                });
                await this.janusRoomsWatcher.addSubscriber(this.host, streamRoom.id, user.userId, streamRoom.emptyRoomTtl);
            }
            catch {
                throw new AppException("MEDIA_SERVER_ERROR", "Failed to join room");
            }
            this.streamNotificationService.sendStreamRoomJoinedEvent(streamRoom, {
                streamRoomId: streamRoom.id,
                userId: user.userId,
            });
        });
    }
    
    async leaveStreamRoom(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        await this.verifyRoomAccess(cloudUser, streamRoom, "stream/streamRoomLeave");
        const { user } = await this.cloudAccessValidator.getUserFromContext(cloudUser, streamRoom.contextId);
        
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        
        await ctx.runExclusive(roomLockKey(streamRoom.id), async () => {
            const mainSession = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.MAIN, streamRoom.janusRoomId);
            if (mainSession && isPublishingSession(mainSession)) {
                this.streamNotificationService.sendStreamUnpublishedEvent(streamRoom, {
                    streamRoomId: streamRoom.id,
                    streamId: Number(mainSession.janusPublisherId),
                    userId: user.userId,
                });
            }
            
            const subscriberSession = this.findJanusSession(ctx, JanusConstants.SESSION_TYPE.SUBSCRIBER, streamRoom.janusRoomId);
            if (subscriberSession && subscriberSession.subscriptions.length > 0) {
                this.streamNotificationService.sendStreamUnsubscribedEvent(streamRoom, {
                    streamRoomId: streamRoom.id,
                    userId: user.userId,
                    subscriptions: [...subscriberSession.subscriptions],
                });
            }
            
            await ctx.deleteAllJanusSessionsByRoom(streamRoom.id);
            // Drop the publisher ourselves instead of waiting for Janus to report the leave — a late or
            // lost event would otherwise keep an abandoned room open forever.
            if (mainSession && mainSession.janusPublisherId !== undefined) {
                await this.janusRoomsWatcher.removeSessionFromWatch({
                    host: this.host,
                    streamRoomId: streamRoom.id,
                    publisherId: Number(mainSession.janusPublisherId),
                });
            }
            await this.janusRoomsWatcher.removeSubscriber(this.host, streamRoom.id, user.userId);
            this.streamNotificationService.sendStreamRoomLeftEvent(streamRoom, {
                streamRoomId: streamRoom.id,
                userId: user.userId,
            });
        });
    }
    
    async listParticipants(executor: Executor, streamRoomId: types.stream.StreamRoomId) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        await this.verifyRoomAccess(executor, streamRoom, "stream/streamRoomListParticipants");
        const [subscribers, publishedStreams] = await Promise.all([
            this.janusRoomsWatcher.getRoomSubscribers(this.host, streamRoom.id),
            this.listStreamsInternal(streamRoom),
        ]);
        const publishedByUser = new Map(publishedStreams.map(s => [s.userId, s]));
        return subscribers.map(sub => ({
            ...sub,
            publishedStream: publishedByUser.get(sub.userId),
        }));
    }
    
    async listStreams(executor: Executor, streamRoomId: types.stream.StreamRoomId) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        if (streamRoom.state === "closed") {
            throw new AppException("STREAM_ROOM_CLOSED");
        }
        await this.verifyRoomAccess(executor, streamRoom, "stream/streamList");
        
        return this.listStreamsInternal(streamRoom);
    }
    
    private async listStreamsInternal(streamRoom: db.stream.StreamRoom) {
        const streams = await this.adminJanusConnection.withJanus(async (janusVideoRoomPluginApi, sessionId, handleId) => {
            const joinRes = await janusVideoRoomPluginApi.joinAsPublisher({
                janus: "message",
                session_id: sessionId,
                plugin: JanusConstants.PLUGIN,
                handle_id: handleId,
                body: {
                    request: JanusConstants.REQUEST.JOIN,
                    ptype: JanusConstants.PTYPE.PUBLISHER,
                    room: streamRoom.janusRoomId,
                },
            });
            
            const publishers = "publishers" in joinRes.plugindata.data && Array.isArray(joinRes.plugindata.data.publishers)
                ? joinRes.plugindata.data.publishers
                : [];
            
            const publishersAsStreams = publishers.map(x => this.janusVideoRoomMapper.convertPublisherToPublisherAsStream(this.janusVideoRoomMapper.normalizePublisher(x)));
            
            await janusVideoRoomPluginApi.leave({
                janus: "message",
                session_id: sessionId,
                plugin: JanusConstants.PLUGIN,
                handle_id: handleId,
                body: { request: JanusConstants.REQUEST.LEAVE },
            });
            return publishersAsStreams;
        });
        return streams;
    }
    
    async getAllStreamRooms(cloudUser: CloudUser, contextId: types.context.ContextId, type: types.stream.StreamRoomType | undefined, listParams: types.core.ListModel, sortBy: keyof db.stream.StreamRoom) {
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, contextId);
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomListAll", []);
        if (!this.policy.canListAllContainers(user, context)) {
            throw new AppException("ACCESS_DENIED");
        }
        const ownGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        const streamRooms = await this.repositoryFactory.createStreamRoomRepository().getAllStreams(contextId, type, listParams, sortBy);
        const groupEpochs = await this.getGroupEpochs(contextId, streamRooms.list);
        return { user, streamRooms, ownGroupIds, groupEpochs };
    }
    
    async getMyStreamRooms(cloudUser: CloudUser, contextId: types.context.ContextId, type: types.stream.StreamRoomType | undefined, listParams: types.core.ListModel, sortBy: keyof db.stream.StreamRoom, scope: types.core.ContainerAccessScope) {
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, contextId);
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomList", []);
        
        const canList = scope === "ALL"
            ? this.policy.canListAllContainers(user, context)
            : this.policy.canListMyContainers(user, context);
        
        if (!canList) {
            throw new AppException("ACCESS_DENIED");
        }
        
        const ownGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        const streamRooms = await this.repositoryFactory.createStreamRoomRepository().getPageByContextAndUser(contextId, type, user.userId, cloudUser.solutionId, listParams, sortBy, scope, ownGroupIds);
        const groupEpochs = await this.getGroupEpochs(contextId, streamRooms.list);
        return { user, streamRooms, ownGroupIds, groupEpochs };
    }
    
    async getStreamRoomsByContext(executor: Executor, contextId: types.context.ContextId, listParams: types.core.ListModel2<types.stream.StreamRoomId>, state: "all" | types.stream.StreamRoomState) {
        const ctx = await this.repositoryFactory.createContextRepository().get(contextId);
        if (!ctx) {
            throw new AppException("CONTEXT_DOES_NOT_EXIST");
        }
        
        await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, ctx, (user, context) => {
            if (!this.policy.canListAllContainers(user, context)) {
                throw new AppException("ACCESS_DENIED");
            }
            this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomList", []);
        });
        
        const repo = this.repositoryFactory.createStreamRoomRepository();
        switch (state) {
            case "all": return { streamRooms: await repo.getPageByContext(contextId, listParams) };
            case "created":
            case "open":
            case "closed": return { streamRooms: await repo.getPageOfStreamsByContextAndState(contextId, state, listParams) };
            default: throw new AppException("INVALID_PARAMS");
        }
    }
    
    async sendCustomNotification(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, keyId: types.core.KeyId, data: unknown, customChannelName: types.core.WsChannelName, users?: types.cloud.UserId[]) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, streamRoom.contextId);
        
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamSendCustomNotification", ["streamRoomId=" + streamRoomId]);
        const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        if (!this.policy.canSendCustomNotification(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds))) {
            throw new AppException("ACCESS_DENIED");
        }
        await this.assertCustomNotificationRecipients(streamRoom, users);
        
        this.streamNotificationService.sendStreamCustomEvent(streamRoom, keyId, data, { id: user.userId, pub: user.userPubKey }, customChannelName, users);
        return streamRoom;
    }
    
    async closeStreamRoom(cloudUser: CloudUser, id: types.stream.StreamRoomId) {
        const streamRoom = await this.getDbStreamRoom(id);
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, streamRoom.contextId);
        
        this.cloudAclChecker.verifyAccess(user.acl, "stream/streamRoomClose", ["streamRoomId=" + id]);
        const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        if (!this.policy.canUpdateContainer(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds))) {
            throw new AppException("ACCESS_DENIED");
        }
        
        await this.repositoryFactory.createStreamRoomRepository().closeStreamRoom(id);
        return streamRoom;
    }
    
    private diffTracks(beforeTracks: WebRtcTypes.Stream[], afterTracks: WebRtcTypes.Stream[]) {
        const beforeTrackMap = new Map(beforeTracks.map(t => [t.mid, t]));
        const afterTrackMap = new Map(afterTracks.map(t => [t.mid, t]));
        const diffs: { before?: WebRtcTypes.Stream, after?: WebRtcTypes.Stream }[] = [];
        
        for (const bt of beforeTracks) {
            const at = afterTrackMap.get(bt.mid);
            if (!at) {
                diffs.push({ before: bt, after: undefined });
            }
            else if (!this.janusStreamEqual(bt, at)) {
                diffs.push({ before: bt, after: at });
            }
        }
        
        for (const at of afterTracks) {
            if (!beforeTrackMap.has(at.mid)) {
                diffs.push({ before: undefined, after: at });
            }
        }
        return diffs;
    }
    
    private janusStreamEqual(a: Omit<WebRtcTypes.Stream, "mid">, b: Omit<WebRtcTypes.Stream, "mid">): boolean {
        return (
            a.type === b.type &&
            a.mindex === b.mindex &&
            a.codec === b.codec &&
            a.disabled === b.disabled &&
            a.description === b.description &&
            a.moderated === b.moderated &&
            a.simulcast === b.simulcast &&
            a.svc === b.svc &&
            a.talking === b.talking
        );
    }
    
    private async getDbStreamRoom(streamRoomId: types.stream.StreamRoomId) {
        const streamRoom = await this.repositoryFactory.createStreamRoomRepository().get(streamRoomId);
        if (!streamRoom) {
            throw new AppException("STREAM_ROOM_DOES_NOT_EXIST");
        }
        return streamRoom;
    }
    
    /**
     * @returns the caller's group ids, computed here for the policy check and reused to narrow
     *          `StreamRoom.groupKeys`. `undefined` for a plain executor: `checkIfCanExecuteInContext` runs the
     *          callback only for a cloud one, and a plain caller has no group membership to narrow by. Not `[]` —
     *          that would read as "belongs to no group" and would strip the key blobs from a user-facing payload.
     *          Plain callers serve `ManagementStreamConverter`, which carries no key blobs at all, so they
     *          discard this.
     */
    private async verifyRoomAccess(executor: Executor, streamRoom: db.stream.StreamRoom, requiredAcl: AclFunctionNameX) {
        let ownGroupIds: types.group.GroupId[]|undefined;
        await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, streamRoom.contextId, async (user, context) => {
            this.cloudAclChecker.verifyAccess(user.acl, requiredAcl, ["streamRoomId=" + streamRoom.id]);
            ownGroupIds = await this.getCallerGroupIds(context.id, user.userId);
            if (!this.policy.canReadContainer(user, context, this.withGroupMembership(streamRoom, user.userId, ownGroupIds))) {
                throw new AppException("ACCESS_DENIED");
            }
        });
        return ownGroupIds;
    }
    
    private async ensureActiveStreamRoomWithAcl(cloudUser: CloudUser, streamRoomId: types.stream.StreamRoomId, websocket: WebSocketExtendedWithJanus, wsId: types.core.WsId, requiredAcl: AclFunctionNameX) {
        const streamRoom = await this.getDbStreamRoom(streamRoomId);
        if (streamRoom.state === "closed") {
            throw new AppException("STREAM_ROOM_CLOSED");
        }
        
        const { user, context } = await this.cloudAccessValidator.getUserFromContext(cloudUser, streamRoom.contextId);
        this.cloudAclChecker.verifyAccess(user.acl, requiredAcl, ["streamRoomId=" + streamRoom.id]);
        const userGroupIds = await this.getCallerGroupIds(context.id, user.userId);
        if (!this.policy.canReadContainer(user, context, this.withGroupMembership(streamRoom, user.userId, userGroupIds))) {
            throw new AppException("ACCESS_DENIED");
        }
        
        const ctx = await this.janusContextFactory.prepareJanusContext(websocket, wsId);
        return { streamRoom, ctx, user, context, userGroupIds };
    }
    
    private findJanusSession(ctx: JanusContext, type: JanusSessionType, janusRoomId: number) {
        return ctx.findJanusSessionBySourceOrReturnNull(`${type}/${janusRoomId}`);
    }
    
    private hasStreamsArray(res: any): boolean {
        const streams = res?.plugindata?.data?.streams;
        return streams !== undefined && Array.isArray(streams);
    }
    
}

class StreamRoomPolicy extends BasePolicy<db.stream.StreamRoom, unknown> {
    protected isItemCreator() {
        return false;
    }
    protected extractPolicyFromContext(policy: types.context.ContextPolicy) {
        return policy?.stream || {};
    }
}

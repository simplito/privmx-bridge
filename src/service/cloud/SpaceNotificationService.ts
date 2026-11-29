/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import { JobService } from "../job/JobService";
import { WebSocketSender } from "../ws/WebSocketSender";
import { WebSocketPlainSender } from "../ws/WebSocketPlainSender";
import type { SpaceNotifyEvent } from "../../api/plain/space/ManagementSpaceApiTypes";
import * as contextApi from "../../api/main/context/ContextApiTypes";
import * as db from "../../db/Model";
import * as types from "../../types";
import { RepositoryFactory } from "../../db/RepositoryFactory";
import { DateUtils } from "../../utils/DateUtils";

/** Space events say what changed, never how the space now looks: whoever needs the state calls `spaceGet`. */
export class SpaceNotificationService {
    
    constructor(
        private jobService: JobService,
        private webSocketSender: WebSocketSender,
        private repositoryFactory: RepositoryFactory,
        private webSocketPlainSender: WebSocketPlainSender,
    ) {
    }
    
    private static readonly CHANNELS = {
        spaceCreated: "context/spaces/create", spaceUpdated: "context/spaces/update", spaceDeleted: "context/spaces/delete",
    } as const;
    
    /**
     * One event, to the space's recipients on `context/spaces/<channel>` and to the application's backend on its
     * `space` channel. Without `solution`, the backend is told nothing once the context is gone.
     * @param also recipients no longer in the space, told once more so their clients can let go.
     */
    private send(space: db.space.SpaceNotice, type: "spaceCreated"|"spaceUpdated"|"spaceDeleted", data: contextApi.SpaceChangedEventData|contextApi.SpaceDeletedEventData,
        also: {users?: types.cloud.UserId[], groups?: types.group.GroupId[], solution?: types.cloud.SolutionId} = {}) {
        this.jobService.addJob(async () => {
            const timestamp = DateUtils.now();
            const solution = also.solution ?? (await this.repositoryFactory.createContextRepository().get(space.contextId))?.solution;
            if (solution) {
                this.webSocketPlainSender.sendToPlainUsers(solution, {channel: "space", type, data, timestamp} as SpaceNotifyEvent);
            }
            this.webSocketSender.sendCloudEventAtChannel(await this.recipientKeys(space, also.users, also.groups),
                {contextId: space.contextId, containerId: space.id, channel: SpaceNotificationService.CHANNELS[type] as types.core.WsChannelName}, {channel: "context", type, data, timestamp});
        }, "Error " + type);
    }
    
    /** Every recipient: the users the space names and the members of the groups it names. */
    private async recipientKeys(space: db.space.SpaceNotice, alsoUsers: types.cloud.UserId[] = [], alsoGroups: types.group.GroupId[] = []) {
        const {groupsByUser} = await this.repositoryFactory.createGroupRepository().getGranteeView([...space.groups.map(g => g.groupId), ...alsoGroups]);
        const userIds = [...new Set([...space.users.map(u => u.userId), ...groupsByUser.keys(), ...alsoUsers])];
        const contextUsers = await this.repositoryFactory.createContextUserRepository().getUsers(space.contextId, userIds);
        return contextUsers.map(user => user.userPubKey);
    }
    
    private changedData(space: db.space.SpaceNotice, changeKind: contextApi.SpaceChangeKind): contextApi.SpaceChangedEventData {
        return {
            spaceId: space.id,
            contextId: space.contextId,
            keyVersion: space.keyVersion,
            publicMetaVersion: space.publicMetaVersion,
            privateMetaVersion: space.privateMetaVersion,
            changeKind: changeKind,
        };
    }
    
    sendCreatedSpace(space: db.space.Space) {
        this.send(space, "spaceCreated", this.changedData(space, "created"));
    }
    
    /**
     * @param alsoUsers users no longer in the space, told once more so their clients can let go.
     * @param alsoGroups groups no longer in the space, likewise.
     */
    sendUpdatedSpace(space: db.space.SpaceNotice, changeKind: contextApi.SpaceChangeKind, alsoUsers: types.cloud.UserId[] = [], alsoGroups: types.group.GroupId[] = []) {
        this.send(space, "spaceUpdated", this.changedData(space, changeKind), {users: alsoUsers, groups: alsoGroups});
    }
    
    /** A recipient group moved to a new epoch: every space that names it now holds a stale key. */
    sendKeyStaleOfGroup(groupId: types.group.GroupId) {
        this.jobService.addJob(async () => {
            await this.repositoryFactory.createSpaceRepository().forEachByGroup(groupId, space => this.sendUpdatedSpace(space, "keyStale"));
        }, "Error spaceKeyStale");
    }
    
    /** @param solution the context's, when the context is already deleted. */
    sendDeletedSpace(space: db.space.SpaceNotice, solution?: types.cloud.SolutionId) {
        this.send(space, "spaceDeleted", {spaceId: space.id, contextId: space.contextId}, {solution});
    }
}

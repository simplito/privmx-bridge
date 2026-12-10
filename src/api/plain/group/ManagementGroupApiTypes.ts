/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as types from "../../../types";
import type { GroupChangedEventData, GroupDeletedEventData } from "../../main/context/ContextApiTypes";

export interface GroupMember {
    /** User's ID */
    userId: types.cloud.UserId;
    /** User's public key in the Context, null when the user is no longer in the Context */
    pubKey: types.cloud.UserPubKey|null;
    /** User's role in the group */
    role: types.cloud.ContainerRole;
}

/** What the bridge knows of a group in the clear. The private metadata and every key stay with the members. */
export interface Group {
    /** Group's ID */
    id: types.group.GroupId;
    /** Context's ID */
    contextId: types.context.ContextId;
    /** Creator of the group */
    creator: types.cloud.UserId;
    /** Creation date */
    createDate: types.core.Timestamp;
    /** Last modification date */
    lastModificationDate: types.core.Timestamp;
    /** Current epoch of the group's key: what a write has to have been made under */
    keyVersion: number;
    /** Moves with every change of members or key */
    rosterVersion: number;
    /** Number of the group's latest signed statement */
    lastCommitSeq: number;
    /** Members with their roles */
    members: GroupMember[];
    /** The group's rules: who may do what to the group (see `types.cloud.GroupRules`); absent for a group stored
     *  before the rules format */
    rules?: types.cloud.GroupRules;
    /** Who beside the members may read the group's key and roster */
    visibleTo: types.cloud.GroupVisibility;
    /** Public metadata, as the members wrote it */
    publicMeta: unknown;
}

export interface GetGroupModel {
    /** Group's ID */
    groupId: types.group.GroupId;
}

export interface GetGroupResult {
    /** Group */
    group: Group;
}

export interface ListGroupsModel extends types.core.ListModel {
    /** Context's ID */
    contextId: types.context.ContextId;
}

export interface ListGroupsResult {
    /** List of groups */
    list: Group[];
    /** Number of all elements */
    count: number;
}

export interface ListGroupsOfUserModel extends types.core.ListModel {
    /** Context's ID */
    contextId: types.context.ContextId;
    /** User's ID */
    userId: types.cloud.UserId;
}

export interface GroupOfUser {
    /** Group's ID */
    groupId: types.group.GroupId;
    /** User's role in the group */
    role: types.cloud.ContainerRole;
    /** True when the user is the group's only manager */
    isLastManager: boolean;
}

export interface ListGroupsOfUserResult {
    /** Groups the user belongs to */
    list: GroupOfUser[];
    /** Number of all elements */
    count: number;
}

export interface ListGroupCommitsModel {
    /** Group's ID */
    groupId: types.group.GroupId;
    /** Statements after this number are returned; 0 starts at the group's creation */
    fromSeq: number;
    /** Maximal number of statements */
    limit: number;
}

export interface ListGroupCommitsResult {
    /** Signed statements, in order */
    commits: types.cloud.GroupTreeCommitStatement[];
    /** With seq 1: the users the group was created with, which seq 1 binds by `rosterHash` only */
    genesisUsers?: types.cloud.UserId[];
    /** With seq 1: the managers the group was created with (see `genesisUsers`) */
    genesisManagers?: types.cloud.UserId[];
}

export interface GroupRoleChange {
    /** Member's ID */
    userId: types.cloud.UserId;
    /** The member's role after the change */
    role: types.cloud.ContainerRole;
}

export interface ChangeRolesModel {
    /** Group's ID */
    groupId: types.group.GroupId;
    /** Members of the group with their new roles, each at most once; when none changes, nothing is written */
    changes: GroupRoleChange[];
}

export interface ChangeRulesModel {
    /** Group's ID */
    groupId: types.group.GroupId;
    /** The rules to change, at least one; those not named stay as they are */
    rules: Partial<types.cloud.GroupRules>;
}

export interface DeleteGroupModel {
    /** Group's ID */
    groupId: types.group.GroupId;
}

export interface DeleteManyGroupsModel {
    /** List of groups to delete */
    groupIds: types.group.GroupId[];
}

export interface GroupDeleteStatus {
    /** Group's ID */
    id: types.group.GroupId;
    /** Status */
    status: "OK"|"GROUP_DOES_NOT_EXIST"|"ACCESS_DENIED"|"GROUP_IN_USE";
}

export interface DeleteManyGroupsResult {
    /** List of deletions status */
    results: GroupDeleteStatus[];
}

export interface GroupCreatedEvent {
    channel: "group";
    type: "groupCreated";
    data: GroupChangedEventData;
    timestamp: types.core.Timestamp;
}

export interface GroupUpdatedEvent {
    channel: "group";
    type: "groupUpdated";
    data: GroupChangedEventData;
    timestamp: types.core.Timestamp;
}

export interface GroupDeletedEvent {
    channel: "group";
    type: "groupDeleted";
    data: GroupDeletedEventData;
    timestamp: types.core.Timestamp;
}

export type GroupNotifyEvent = GroupCreatedEvent|GroupUpdatedEvent|GroupDeletedEvent;

export interface IGroupApi {
    
    /**
    * Fetches the group with given ID
    * @param model Group's ID
    * @returns Group's info
    */
    getGroup(model: GetGroupModel): Promise<GetGroupResult>;
    
    /**
    * Lists the groups of given Context
    * @param model Context's ID
    * @returns List of groups
    */
    listGroups(model: ListGroupsModel): Promise<ListGroupsResult>;
    
    /**
    * Lists the groups of given Context a user belongs to
    * @param model Context's ID, user's ID
    * @returns List of group IDs with the user's role in each
    */
    listGroupsOfUser(model: ListGroupsOfUserModel): Promise<ListGroupsOfUserResult>;
    
    /**
    * Lists the signed statements of a group: its creation and every change of members and key
    * @param model Group's ID, the statement to start after, limit
    * @returns List of statements
    */
    listGroupCommits(model: ListGroupCommitsModel): Promise<ListGroupCommitsResult>;
    
    /**
    * Changes the roles of members of a group, whatever the group's own rules say. Needs the `group:write` scope.
    * A group that has managers keeps at least one
    * @param model Group's ID, members with their new roles
    * @returns "OK"
    */
    changeRoles(model: ChangeRolesModel): Promise<types.core.OK>;
    
    /**
    * Changes the rules of a group it names, whatever the group's own rules say; the others stay. Needs the
    * `group:write` scope
    * @param model Group's ID, the rules to change (at least one)
    * @returns "OK"
    */
    changeRules(model: ChangeRulesModel): Promise<types.core.OK>;
    
    /**
    * Deletes the group with given ID
    * @param model Group's ID
    * @returns "OK"
    */
    deleteGroup(model: DeleteGroupModel): Promise<types.core.OK>;
    
    /**
    * Deletes given groups
    * @param model List of group IDs
    * @returns List of ID and status for every deletion attempt
    */
    deleteManyGroups(model: DeleteManyGroupsModel): Promise<DeleteManyGroupsResult>;
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

/* eslint-disable @typescript-eslint/unbound-method */
/* eslint-disable @typescript-eslint/no-empty-function */

import "q2-test";
import * as assert from "assert";
import { RepositoryFactory } from "../../../db/RepositoryFactory";
import { CloudKeyService } from "../../../service/cloud/CloudKeyService";
import { GroupNotificationService } from "../../../service/cloud/GroupNotificationService";
import { ThreadRepository } from "../../../service/cloud/ThreadRepository";
import { GroupService } from "../../../service/cloud/GroupService";
import { StreamNotificationService } from "../../../service/cloud/StreamNotificationService";
import { createGroupRepositoryMock, createMock, fakeRateLimiter, hasNoCalls, hasOneCall, mock } from "../../testUtils/TestUtils";
import * as types from "../../../types";
import * as db from "../../../db/Model";
import * as mongodb from "mongodb";
import { ContextUserRepository } from "../../../service/cloud/ContextUserRepository";
import { DateUtils } from "../../../utils/DateUtils";
import { AppException } from "../../../api/AppException";
import { CloudAclChecker } from "../../../service/cloud/CloudAclChecker";
import { PolicyService } from "../../../service/cloud/PolicyService";
import { CloudUser } from "../../../CommonTypes";
import { CloudAccessValidator } from "../../../service/cloud/CloudAccessValidator";
import { ActiveUsersMap } from "../../../cluster/master/ipcServices/ActiveUsers";
import { ECUtils } from "../../../utils/crypto/ECUtils";
import { Config } from "../../../cluster/common/ConfigUtils";
import { TypesValidator } from "../../../api/TypesValidator";
import { TreeMath } from "../../../service/cloud/keytree/TreeMath";
import { buildTree, creationStatement, policyStatement, rolesCommitAgainst, rotationGrantEdge, rotationStatement, rungsFor, signStatement, userKeys } from "../../testUtils/TreeFixtures";
import { CommitStatement } from "../../../service/cloud/keytree/CommitStatement";

// Signing and verification are the endpoint's, committed inside the opaque `data`. These tests exercise the
// bridge's storage, ACL, coverage, version-CAS and referential-integrity logic only.

const solutionId = "MySolutionId" as types.cloud.SolutionId;
const contextId = "MyContextId" as types.context.ContextId;
const groupId = "MyGroupId" as types.group.GroupId;
const notExistingGroupId = "NotExistingGroupId" as types.group.GroupId;
const resourceId = "MyGroupResourceId" as types.core.ClientResourceId;
const keyId = "SomeKeyId" as types.core.KeyId;
const data = "SomeGroupData" as types.group.GroupData;

// The keys the fixtures sign commit statements with.
const janekPub = userKeys("janek").pub58;
const groupPubKey = janekPub as unknown as types.cloud.GroupPubKey;
const janek = "janek" as types.cloud.UserId;
const alice = "alice" as types.cloud.UserId;
const alicePub = userKeys("alice").pub58;
const janekCloudUser = new CloudUser(janekPub);
const aliceCloudUser = new CloudUser(alicePub);
const bobCloudUser = new CloudUser("SomeUnknownPubKey" as types.core.EccPubKey);
// carol belongs to the context with a full ACL but to no group — the group ACL is context-scoped, so she is
// what proves membership is gated separately from it.
const carol = "carol" as types.cloud.UserId;
const carolKeys = ECUtils.generateKeyPair();
const carolPub = carolKeys.pub58 as types.cloud.UserPubKey;
const carolCloudUser = new CloudUser(carolPub);

const myContext: db.context.Context = {
    id: contextId,
    created: DateUtils.now(),
    modified: DateUtils.now(),
    description: "" as types.context.ContextDescription,
    name: "" as types.context.ContextName,
    scope: "private",
    shares: [],
    solution: solutionId,
    policy: {},
};
const janekUser: db.context.ContextUser = {
    id: "xxx" as db.context.ContextUserId,
    created: DateUtils.now(),
    contextId: contextId,
    userId: janek,
    userPubKey: janekPub,
    acl: "ALLOW ALL" as types.cloud.ContextAcl,
};
// alice is a context user with full ACL but only a group MEMBER (not a manager) — used to prove that
// mutating operations (e.g. generateNewGroupKey) require the manager/policy gate, not just the ACL.
const aliceUser: db.context.ContextUser = {
    id: "yyy" as db.context.ContextUserId,
    created: DateUtils.now(),
    contextId: contextId,
    userId: alice,
    userPubKey: alicePub,
    acl: "ALLOW ALL" as types.cloud.ContextAcl,
};
const carolUser: db.context.ContextUser = {
    id: "zzz" as db.context.ContextUserId,
    created: DateUtils.now(),
    contextId: contextId,
    userId: carol,
    userPubKey: carolPub,
    acl: "ALLOW ALL" as types.cloud.ContextAcl,
};
// Every group is tree-backed, so even the plumbing fixture carries one.
const tree = buildTree([janek, alice], 1);
/** What an honest client submits to rotate the grant key at `newKeyVersion`, on a group created with `policy`. */
function rotation(newKeyVersion: number, committer = "janek", policy: types.cloud.GroupRules = CommitStatement.DEFAULT_RULES) {
    return {
        grantEdge: rotationGrantEdge(tree, newKeyVersion),
        rungs: rungsFor(newKeyVersion, 1),
        commit: rotationStatement(tree, 2, newKeyVersion, committer, {groupId, groupPubKey, rosterVersion: 2, users: [janek, alice], managers: [janek], previous: creationWith(policy)}),
    };
}

const creations = new Map<string, types.cloud.GroupTreeCommitStatement>();
/** The creation statement janek signs for `tree` with the roster this file creates and the group policy `policy`. */
function creationWith(policy: types.cloud.GroupRules) {
    const key = JSON.stringify(policy);
    if (!creations.has(key)) {
        creations.set(key, creationStatement(tree, "janek", {groupId: resourceId, groupPubKey, users: [janek, alice], managers: [janek], policy}));
    }
    return creations.get(key)!;
}
const creation = creationWith(CommitStatement.DEFAULT_RULES);
/** The default rules with `changes` over them. */
const rules = (changes: Partial<types.cloud.GroupRules>): types.cloud.GroupRules => ({...CommitStatement.DEFAULT_RULES, ...changes});

/** The policy commit `committer` signs to set `next` on a group created with `policy`. */
function policyChange(next: types.cloud.GroupRules, committer = "janek", policy: types.cloud.GroupRules = CommitStatement.DEFAULT_RULES) {
    return {
        id: groupId,
        commit: policyStatement(tree, 2, 1, committer, next, {groupId, groupPubKey, rosterVersion: 1, users: [janek, alice], managers: [janek],
            previous: creationWith(policy), creator: "janek"}),
        expectedKeyVersion: 1,
        expectedRosterVersion: 1,
    };
}

const group: db.group.Group = {
    id: groupId,
    clientResourceId: resourceId,
    contextId: contextId,
    groupPubKey: groupPubKey,
    createDate: DateUtils.now(),
    creator: janek,
    lastModificationDate: DateUtils.now(),
    lastModifier: janek,
    keyId: keyId,
    users: [janek, alice],
    managers: [janek],
    // The genesis entries live beside the document; the document keeps the counts. Deliberately different
    // numbers per metadata plane, so a method reading the wrong plane's counter has to fail rather than pass by
    // coincidence.
    publicMetaVersion: 1 as types.group.GroupVersion,
    privateMetaVersion: 5 as types.group.GroupVersion,
    rosterVersion: 1,
    policy: CommitStatement.DEFAULT_RULES,
    keyVersion: 1,
    eraFloor: 1,
    treeVersion: TreeMath.TREE_VERSION,
    treeCommitSeq: 1,
    numLeaves: tree.numLeaves,
    leafAssignment: tree.leafAssignment,
};

const listParams: types.core.ListModel = {skip: 0, limit: 10, sortOrder: "asc"};

function createGroupService(groupReferenced = false, contextPolicy: types.context.ContextPolicy = {}, groupPolicy: types.cloud.GroupRules = CommitStatement.DEFAULT_RULES) {
    const usedContext = {...myContext, policy: contextPolicy};
    const repositoryFactory = createMock<RepositoryFactory>({});
    const cloudKeyService = createMock<CloudKeyService>({});
    const groupNotificationService = createMock<GroupNotificationService>({});
    const groupRepository = createGroupRepositoryMock();
    const threadRepository = createMock<ThreadRepository>({});
    const contextUserRepository = createMock<ContextUserRepository>({});
    const cloudAclChecker = new CloudAclChecker();
    const policyService = new PolicyService();
    const cloudAccessValidator = createMock<CloudAccessValidator>({});
    const activeUsersMap = createMock<ActiveUsersMap>({});
    const host = "localhost" as types.core.Host;
    const groupRotationRateLimiter = fakeRateLimiter();
    const streamNotificationService = createMock<StreamNotificationService>({});
    mock(streamNotificationService, "sendStreamRoomsUpdatedForGroup", () => {});
    const groupService = new GroupService(repositoryFactory, activeUsersMap, host, cloudKeyService, groupNotificationService, cloudAclChecker, policyService, cloudAccessValidator, groupRotationRateLimiter, {maxGroupMembers: TypesValidator.MAX_GROUP_MEMBERS, maxGroupRotationsPerHour: 60, maxGroupRotationsPerMinute: 3} as Config, streamNotificationService, {sendKeyStaleOfGroup: () => {}} as never);
    
    const containerRepo = {isGroupReferenced: async () => groupReferenced};
    mock(repositoryFactory, "createGroupRepository", () => groupRepository);
    mock(repositoryFactory, "createThreadRepository", () => threadRepository);
    mock(repositoryFactory, "createStoreRepository", (() => containerRepo) as never);
    mock(repositoryFactory, "createInboxRepository", (() => containerRepo) as never);
    mock(repositoryFactory, "createKvdbRepository", (() => containerRepo) as never);
    mock(repositoryFactory, "createStreamRoomRepository", (() => containerRepo) as never);
    mock(repositoryFactory, "createSpaceRepository", (() => ({isGroupReferenced: async () => false})) as never);
    mock(repositoryFactory, "createContextUserRepository", () => contextUserRepository);
    mock(repositoryFactory, "withTransaction", f => f({} as mongodb.ClientSession));
    mock(threadRepository, "isGroupReferenced", async () => groupReferenced);
    
    mock(cloudKeyService, "checkUsersExistance", async () => {});
    mock(cloudKeyService, "checkKeysAndUsersDuringCreation", async () => []);
    mock(cloudKeyService, "checkKeysAndClients", async () => []);
    
    const served = groupPolicy === CommitStatement.DEFAULT_RULES ? group : {...group, policy: groupPolicy};
    mock(groupRepository, "get", async (id) => id === groupId ? served : null);
    mock(groupRepository.state, "getTreeCommitsAt", (async (_id: types.group.GroupId, seqs: number[]) => seqs.includes(1) ? [creationWith(groupPolicy)] : []) as never);
    mock(groupRepository, "createGroup", async () => group);
    mock(groupRepository, "updatePublicMeta", async () => group);
    mock(groupRepository, "updatePrivateMeta", async () => group);
    mock(groupRepository, "updatePolicyWithStatement", async () => group);
    mock(groupRepository, "deleteGroup", async () => {});
    mock(groupRepository, "getPage", async () => ({list: [group], count: 1}));
    // Phase 2 (epochs/CAS): default mocks — success path.
    // A lost CAS race reads the winning version's history entry for its confirmation tag.
    mock(groupRepository.state, "hasEpochWithGroupPubKey", (async () => false) as never);
    mock(groupRepository.state, "getNodesAt", (async () => [tree.nodes[tree.nodes.length - 1]]) as never);
    mock(groupRepository.state, "getNodes", (async () => tree.nodes) as never);
    mock(groupRepository, "casRotate", (async () => true) as never);
    mock(groupRepository, "generateNewGroupKey", (async () => ({...group, keyVersion: 2}) as db.group.Group) as never);
    
    mock(contextUserRepository, "getUsers", async () => []);
    mock(activeUsersMap, "getUsersState", async () => []);
    
    mock(groupNotificationService, "sendCreatedGroup", () => {});
    mock(groupNotificationService, "sendUpdatedGroup", () => {});
    mock(groupNotificationService, "sendDeletedGroup", () => {});
    mock(groupNotificationService, "sendGroupCustomEvent", () => {});
    
    mock(cloudAccessValidator, "getUserFromContext", async (cloudUser, ctx) => {
        const usersByPub: Record<string, db.context.ContextUser> = {[janekPub]: janekUser, [alicePub]: aliceUser, [carolPub]: carolUser};
        const user = ctx === contextId ? usersByPub[cloudUser.pub] ?? null : null;
        const context = ctx === contextId ? usedContext : null;
        if (!user || !context) {
            throw new AppException("ACCESS_DENIED");
        }
        return {user, context};
    });
    mock(cloudAccessValidator, "checkIfCanExecuteInContext", async (executor, ctx, onCloudUser) => {
        if (executor.type !== "cloud") {
            throw new Error(`Unsupported executor type=${executor.type}`);
        }
        const ctxId = typeof ctx === "string" ? ctx : ctx.id;
        const {user, context} = await cloudAccessValidator.getUserFromContext(executor, ctxId);
        await onCloudUser(user, context);
        return context;
    });
    
    return {groupService, repositoryFactory, cloudKeyService, groupNotificationService, groupRepository, cloudAccessValidator, groupRotationRateLimiter};
}

it("Should create group", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    const res = await groupService.createGroup(janekCloudUser, resourceId, contextId, undefined, groupPubKey, [janek, alice], [janek], data, data, data, keyId, CommitStatement.DEFAULT_RULES, tree, creation);
    expect(res).not.toBeNull();
    hasOneCall(groupRepository.createGroup);
    hasOneCall(groupNotificationService.sendCreatedGroup);
});

it("SECURITY: creating a group visible to the context takes the changeVisibility rule it is created with, and the context's veto", async () => {
    const create = (service: ReturnType<typeof createGroupService>, policy: types.cloud.GroupRules) =>
        service.groupService.createGroup(janekCloudUser, resourceId, contextId, undefined, groupPubKey, [janek, alice], [janek], data, data, data, keyId, policy,
            tree, creationWith(policy), undefined, "context");
    const closed = createGroupService();
    await expectRefusal("ACCESS_DENIED", () => create(closed, rules({changeVisibility: "nobody"})));
    hasNoCalls(closed.groupRepository.createGroup);
    const vetoed = createGroupService(false, {group: {updatePolicy: "none"}});
    await expectRefusal("ACCESS_DENIED", () => create(vetoed, CommitStatement.DEFAULT_RULES));
    hasNoCalls(vetoed.groupRepository.createGroup);
    // The ACL entry of groupSetVisibility too: a caller denied it cannot create a group already visible.
    const denied = createGroupService();
    const acl = janekUser.acl;
    janekUser.acl = ["ALLOW ALL", "DENY context/groupSetVisibility"].join("\n") as types.cloud.ContextAcl;
    try {
        await expectRefusal("ACCESS_DENIED", () => create(denied, CommitStatement.DEFAULT_RULES));
        hasNoCalls(denied.groupRepository.createGroup);
        // The same caller creates a group visible to its members only.
        mock(denied.groupRepository, "createGroup", async () => ({...group}));
        await denied.groupService.createGroup(janekCloudUser, resourceId, contextId, undefined, groupPubKey, [janek, alice], [janek], data, data, data, keyId,
            CommitStatement.DEFAULT_RULES, tree, creationWith(CommitStatement.DEFAULT_RULES));
        hasOneCall(denied.groupRepository.createGroup);
    }
    finally {
        janekUser.acl = acl;
    }
    const allowed = createGroupService();
    mock(allowed.groupRepository, "createGroup", async () => group);
    mock(allowed.groupRepository, "setVisibility", async () => true);
    await create(allowed, CommitStatement.DEFAULT_RULES);
    // In the inserted document, no second write.
    hasOneCall(allowed.groupRepository.createGroup);
    assert.strictEqual(allowed.groupRepository.createGroup.mock.calls[0][15], "context");
    hasNoCalls(allowed.groupRepository.setVisibility);
});

it("Should fail to create group as an unknown user", async () => {
    const {groupService, groupRepository} = createGroupService();
    try {
        await groupService.createGroup(bobCloudUser, resourceId, contextId, undefined, groupPubKey, [janek, alice], [janek], data, data, data, keyId, CommitStatement.DEFAULT_RULES, tree, creation);
    }
    catch (e) {
        expect(AppException.is(e, "ACCESS_DENIED")).toBe(true);
        hasNoCalls(groupRepository.createGroup);
        return;
    }
    expect(true).toBeFalsy();
});

it("groupList narrows to the caller's own groups unless the policy says otherwise", async () => {
    // Which groups a user is listed in is the context's membership graph. The
    // default policy allows the narrowed view (`listMy`) and not the unnarrowed one (`listAll`), and the
    // narrowing has to reach the query — filtering after the page is drawn would silently shorten it.
    const {groupService, groupRepository} = createGroupService();
    await groupService.getGroupsByContext(janekCloudUser, contextId, listParams, "createDate");
    hasOneCall(groupRepository.getPage);
    expect(groupRepository.getPage.mock.calls[0][3]).toBe(janek);
});

it("groupList serves every group when the policy allows the unnarrowed view", async () => {
    const {groupService, groupRepository} = createGroupService(false, {group: {listAll: "all"}});
    await groupService.getGroupsByContext(janekCloudUser, contextId, listParams, "createDate");
    expect(groupRepository.getPage.mock.calls[0][3]).toBe(undefined);
});

it("groupList is refused outright when neither list policy is met", async () => {
    const {groupService, groupRepository} = createGroupService(false, {group: {listAll: "none", listMy: "none"}});
    try {
        await groupService.getGroupsByContext(janekCloudUser, contextId, listParams, "createDate");
    }
    catch (e) {
        expect(AppException.is(e, "ACCESS_DENIED")).toBe(true);
        hasNoCalls(groupRepository.getPage);
        return;
    }
    expect(true).toBeFalsy();
});

it("Should get group", async () => {
    const {groupService} = createGroupService();
    const res = await groupService.getGroup(janekCloudUser, groupId, undefined);
    expect(res.id).toBe(groupId);
});

it("Should fail to get a not existing group", async () => {
    const {groupService} = createGroupService();
    try {
        await groupService.getGroup(janekCloudUser, notExistingGroupId, undefined);
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_DOES_NOT_EXIST")).toBe(true);
        return;
    }
    expect(true).toBeFalsy();
});

it("SECURITY: a member removed by a commit landing during groupGet does not get the newer document", async () => {
    const {groupService, groupRepository} = createGroupService();
    const afterRemoval = {...group, users: [janek], treeCommitSeq: (group.treeCommitSeq ?? 0) + 1};
    mock(groupRepository, "getFullState", (async () => ({group: afterRemoval, state: {}})) as never);
    await assert.rejects(() => groupService.getGroupWithState(aliceCloudUser, groupId, undefined), e => AppException.is(e, "ACCESS_DENIED"));
});

const publicMetaModel = (version: number) => ({id: groupId, data, keyId, version: version as types.group.GroupVersion});
const privateMetaModel = (version: number) => ({id: groupId, data, keyId, version: version as types.group.GroupVersion});

it("Should update the public metadata plane with a valid version", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    await groupService.updatePublicMeta(janekCloudUser, publicMetaModel(1));
    hasOneCall(groupRepository.updatePublicMeta);
    hasOneCall(groupNotificationService.sendUpdatedGroup);
});

it("Should update the private metadata plane with a valid version", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    await groupService.updatePrivateMeta(janekCloudUser, privateMetaModel(5));
    hasOneCall(groupRepository.updatePrivateMeta);
    hasOneCall(groupNotificationService.sendUpdatedGroup);
});

// There is no force to leave out: a group's entry commits a tag over the version it lands at, so a stale update
// has nothing it could publish that a client would accept. The check is unconditional.
it("Should reject a metadata update with a stale version", async () => {
    const {groupService, groupRepository} = createGroupService();
    try {
        await groupService.updatePublicMeta(janekCloudUser, publicMetaModel(99));
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_VERSION_MISMATCH")).toBe(true);
        hasNoCalls(groupRepository.updatePublicMeta);
        return;
    }
    expect(true).toBeFalsy();
});

async function expectRefusal(kind: Parameters<typeof AppException.is>[1], run: () => Promise<unknown>) {
    try {
        await run();
    }
    catch (e) {
        expect(AppException.is(e, kind)).toBe(true);
        return;
    }
    expect(true).toBeFalsy();
}

// The fixture puts the public plane at 1 and the private at 5, so each of these passes only if the method reads
// its OWN counter. With a single shared counter, or with the two fields transposed, this is the test that fails.
it("each metadata plane checks its own counter and not the other's", async () => {
    const publicSide = createGroupService();
    await expectRefusal("GROUP_VERSION_MISMATCH",
        () => publicSide.groupService.updatePublicMeta(janekCloudUser, publicMetaModel(5)));
    hasNoCalls(publicSide.groupRepository.updatePublicMeta);
    
    const privateSide = createGroupService();
    await expectRefusal("GROUP_VERSION_MISMATCH",
        () => privateSide.groupService.updatePrivateMeta(janekCloudUser, privateMetaModel(1)));
    hasNoCalls(privateSide.groupRepository.updatePrivateMeta);
});

it("a metadata update must use the current epoch's key", async () => {
    // A write under a superseded key would stay readable to whoever was removed at that rotation.
    const {groupService, groupRepository} = createGroupService();
    try {
        await groupService.updatePublicMeta(janekCloudUser, {...publicMetaModel(1), keyId: "otherKey" as types.core.KeyId});
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_META_KEY_MISMATCH")).toBe(true);
        hasNoCalls(groupRepository.updatePublicMeta);
        return;
    }
    expect(true).toBeFalsy();
});

it("Should update the policy without touching either metadata plane", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    await groupService.updatePolicy(janekCloudUser, policyChange(rules({addMembers: "members"})));
    hasOneCall(groupRepository.updatePolicyWithStatement);
    hasNoCalls(groupRepository.updatePublicMeta);
    hasNoCalls(groupRepository.updatePrivateMeta);
    hasOneCall(groupNotificationService.sendUpdatedGroup);
});

it("Should delete group", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    const res = await groupService.deleteGroup(janekCloudUser, groupId);
    expect(res.id).toBe(groupId);
    hasOneCall(groupRepository.deleteGroup);
    // The whole document, so the tombstone can be filed under the group's context.
    assert.strictEqual(groupRepository.deleteGroup.mock.calls[0][0], group);
    hasOneCall(groupNotificationService.sendDeletedGroup);
});

it("Should refuse to delete a group still referenced by a container", async () => {
    const {groupService, groupRepository} = createGroupService(true);
    try {
        await groupService.deleteGroup(janekCloudUser, groupId);
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_IN_USE")).toBe(true);
        hasNoCalls(groupRepository.deleteGroup);
        return;
    }
    expect(true).toBeFalsy();
});

it("deleting a context's groups prunes its tombstones after the last group is gone", async () => {
    // Before the loop, a tombstone written by the loop would survive; inside it, one delete per group.
    const {groupService, groupRepository} = createGroupService();
    const order: string[] = [];
    mock(groupRepository, "deleteOneByOneByContext", (async (_ctx: types.context.ContextId, func: (g: db.group.Group) => Promise<void>) => {
        for (const deleted of [group, {...group, id: "OtherGroupId" as types.group.GroupId}]) {
            order.push(deleted.id);
            await func(deleted);
        }
    }) as never);
    mock(groupRepository.state, "deleteTombstonesOfContext", (async () => {
        order.push("tombstones");
    }) as never);
    await groupService.deleteGroupsByContext(contextId);
    assert.deepStrictEqual(order, [groupId, "OtherGroupId", "tombstones"]);
    assert.deepStrictEqual([...groupRepository.state.deleteTombstonesOfContext.mock.calls[0]], [contextId]);
});

// ---------- rotation is decoupled from the metadata writes ----------

it("a metadata write touches its own plane only, never the roster and never the epoch", async () => {
    // Neither is reachable from here any more: membership moves the tree, so it goes through
    // addMember/removeMember, and rotating the grant key goes through generateNewGroupKey.
    const {groupService, groupRepository} = createGroupService();
    await groupService.updatePublicMeta(janekCloudUser, publicMetaModel(1));
    hasOneCall(groupRepository.updatePublicMeta);
    hasNoCalls(groupRepository.updatePrivateMeta);
    hasNoCalls(groupRepository.casRotate);
});

it("a policy write rotates nothing either, but moves treeCommitSeq", async () => {
    const {groupService, groupRepository} = createGroupService();
    await groupService.updatePolicy(janekCloudUser, policyChange(CommitStatement.DEFAULT_RULES));
    hasNoCalls(groupRepository.casRotate);
    hasNoCalls(groupRepository.generateNewGroupKey);
    const [oldGroup, , stored, statement] = groupRepository.updatePolicyWithStatement.mock.calls[0];
    assert.strictEqual(oldGroup.keyVersion, 1);
    assert.deepStrictEqual(stored, CommitStatement.DEFAULT_RULES);
    assert.strictEqual(statement.seq, 2, "the statement the repository CASes treeCommitSeq onto");
});

it("Should generate a new group key (rotation without membership change)", async () => {
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    const res = await groupService.generateNewGroupKey(janekCloudUser, {
        id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1,
    });
    expect(res.keyVersion).toBe(2);
    hasOneCall(groupRepository.generateNewGroupKey);
    hasOneCall(groupNotificationService.sendUpdatedGroup);
});

it("a rotation is a step of the statement chain: its statement goes to storage, at the next seq", async () => {
    const {groupService, groupRepository} = createGroupService();
    const model = {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1};
    await groupService.generateNewGroupKey(janekCloudUser, model);
    const params = (groupRepository.generateNewGroupKey as unknown as {mock: {calls: {statement: unknown}[][]}}).mock.calls[0][0];
    assert.strictEqual(params.statement, model.commit);
    assert.deepStrictEqual([model.commit.seq, model.commit.op, model.commit.path], [2, "rotate", []]);
});

it("SECURITY: a rotation whose statement is wrong or signed by somebody else is refused, and charged as a refusal", async () => {
    const {groupService, groupRepository, groupRotationRateLimiter} = createGroupService();
    const base = {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1};
    for (const commit of [
        signStatement(base.commit, "alice"),
        signStatement({...base.commit, keyVersion: 1}, "janek"),
        signStatement({...base.commit, treeHash: "00".repeat(32)}, "janek"),
        signStatement({...base.commit, path: [{nodeIndex: 1, generation: 1, publicKey: janekPub as unknown as types.core.EccPubKey, subtreeHash: "00".repeat(32)}]}, "janek"),
    ]) {
        try {
            await groupService.generateNewGroupKey(janekCloudUser, {...base, commit});
            assert.fail("expected a refusal");
        }
        catch (e) {
            expect(AppException.is(e, "GROUP_TREE_INVALID")).toBe(true);
        }
    }
    hasNoCalls(groupRepository.generateNewGroupKey);
    // Checking each one hashed the whole tree.
    assert.deepStrictEqual(groupRotationRateLimiter.kept, Array(4).fill(`refused|${groupId}|janek`));
});

it("SECURITY: a rotation refuses a new epoch under the grant key of an earlier one", async () => {
    // The rotation twin of the removal check: the key republished would reopen the epoch to whoever held it.
    const {groupService, groupRepository} = createGroupService();
    mock(groupRepository.state, "hasEpochWithGroupPubKey", (async (_id: types.group.GroupId, key: types.cloud.GroupPubKey) => key === groupPubKey) as never);
    try {
        await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
        assert.fail("expected a refusal");
    }
    catch (e) {
        expect(AppException.is(e, "INVALID_PARAMS")).toBe(true);
        assert.strictEqual((e as AppException).data, "groupPubKey of an earlier epoch");
    }
    hasNoCalls(groupRepository.generateNewGroupKey);
});

it("Should reject generateNewGroupKey with a stale expectedKeyVersion (ROTATED_ALREADY)", async () => {
    const {groupService, groupRepository} = createGroupService();
    try {
        await groupService.generateNewGroupKey(janekCloudUser, {
            id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 99, expectedRosterVersion: 1,
        });
    }
    catch (e) {
        expect(AppException.is(e, "ROTATED_ALREADY")).toBe(true);
        hasNoCalls(groupRepository.generateNewGroupKey);
        return;
    }
    expect(true).toBeFalsy();
});

it("Should return ROTATED_ALREADY when the rotation CAS loses mid-write", async () => {
    const {groupService, groupRepository} = createGroupService();
    mock(groupRepository, "generateNewGroupKey", (async () => null) as never); // CAS lost after the version check
    try {
        await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
    }
    catch (e) {
        expect(AppException.is(e, "ROTATED_ALREADY")).toBe(true);
        return;
    }
    expect(true).toBeFalsy();
});

it("a rotation is charged to the rotating member's own budgets, which no removal shares", async () => {
    const {groupService, groupRotationRateLimiter} = createGroupService();
    await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
    assert.deepStrictEqual(groupRotationRateLimiter.kept, [`rotateBurst|${groupId}|${janek}`, `rotate|${groupId}|${janek}`]);
    // The burst budget is `maxGroupRotationsPerMinute` a minute.
    assert.deepStrictEqual(groupRotationRateLimiter.reserve.mock.calls[0][0], {key: `rotateBurst|${groupId}|${janek}`, limit: 3, windowMs: 60000});
});

it("Should reject a rotation when the (IPC) rate limiter denies it", async () => {
    const {groupService, groupRotationRateLimiter} = createGroupService();
    groupRotationRateLimiter.allow = () => false;
    try {
        await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_ROTATION_RATE_LIMIT")).toBe(true);
        return;
    }
    expect(true).toBeFalsy();
});

it("SECURITY: a member whose burst budget is spent cannot rotate, and keeps no other unit", async () => {
    const {groupService, groupRepository, groupRotationRateLimiter} = createGroupService();
    groupRotationRateLimiter.allow = key => !key.startsWith("rotateBurst|");
    await expectRefusal("GROUP_ROTATION_RATE_LIMIT", () => groupService.generateNewGroupKey(aliceCloudUser,
        {id: groupId, groupPubKey, data, keyId, ...rotation(2, "alice"), expectedKeyVersion: 1, expectedRosterVersion: 1}));
    hasNoCalls(groupRepository.generateNewGroupKey);
    assert.deepStrictEqual(groupRotationRateLimiter.kept, []);
});

it("any member rotates the group key: there is no rule for it", async () => {
    // alice is a plain member; rotation is membership, fixed.
    const {groupService, groupRepository} = createGroupService();
    await groupService.generateNewGroupKey(aliceCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2, "alice"), expectedKeyVersion: 1, expectedRosterVersion: 1});
    hasOneCall(groupRepository.generateNewGroupKey);
});

it("SECURITY: a non-member cannot rotate whatever the context says", async () => {
    const {groupService, groupRepository, groupRotationRateLimiter} = createGroupService(false, {group: {rotateKeys: "all"}});
    await expectRefusal("ACCESS_DENIED", () => groupService.generateNewGroupKey(carolCloudUser,
        // Whatever it signs: the gate refuses before the statement is read.
        {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1}));
    hasNoCalls(groupRepository.generateNewGroupKey);
    assert.deepStrictEqual(groupRotationRateLimiter.kept, []); // budget not charged when the gate rejects
});

// ---------- the granularity the rules exist for ----------

it("rejects a metadata write from a non-manager by default (context ACL alone is insufficient)", async () => {
    // alice has ALLOW ALL context ACL and is a group member, but not a manager; both metadata rules default to managers.
    const publicSide = createGroupService();
    await expectRefusal("ACCESS_DENIED",
        () => publicSide.groupService.updatePublicMeta(aliceCloudUser, publicMetaModel(1)));
    hasNoCalls(publicSide.groupRepository.updatePublicMeta);
    
    const privateSide = createGroupService();
    await expectRefusal("ACCESS_DENIED",
        () => privateSide.groupService.updatePrivateMeta(aliceCloudUser, privateMetaModel(5)));
    hasNoCalls(privateSide.groupRepository.updatePrivateMeta);
});

it("SECURITY: each metadata plane follows its own signed rule; a context's cannot widen either", async () => {
    const publicOnly = rules({editPublicMeta: "members"});
    const publicSide = createGroupService(false, {}, publicOnly);
    await publicSide.groupService.updatePublicMeta(aliceCloudUser, publicMetaModel(1));
    hasOneCall(publicSide.groupRepository.updatePublicMeta);
    const notPrivate = createGroupService(false, {}, publicOnly);
    await expectRefusal("ACCESS_DENIED", () => notPrivate.groupService.updatePrivateMeta(aliceCloudUser, privateMetaModel(5)));
    hasNoCalls(notPrivate.groupRepository.updatePrivateMeta);
    
    const privateOnly = rules({editPrivateMeta: "members"});
    const privateSide = createGroupService(false, {}, privateOnly);
    await privateSide.groupService.updatePrivateMeta(aliceCloudUser, privateMetaModel(5));
    hasOneCall(privateSide.groupRepository.updatePrivateMeta);
    const notPublic = createGroupService(false, {}, privateOnly);
    await expectRefusal("ACCESS_DENIED", () => notPublic.groupService.updatePublicMeta(aliceCloudUser, publicMetaModel(1)));
    hasNoCalls(notPublic.groupRepository.updatePublicMeta);
    
    const contextOnly = createGroupService(false, {group: {update: "all"}});
    await expectRefusal("ACCESS_DENIED", () => contextOnly.groupService.updatePublicMeta(aliceCloudUser, publicMetaModel(1)));
    hasNoCalls(contextOnly.groupRepository.updatePublicMeta);
});

it("SECURITY: nobody means nobody, managers included", async () => {
    const {groupService, groupRepository} = createGroupService(false, {}, rules({editPublicMeta: "nobody"}));
    await expectRefusal("ACCESS_DENIED", () => groupService.updatePublicMeta(janekCloudUser, publicMetaModel(1)));
    hasNoCalls(groupRepository.updatePublicMeta);
});

it("the context policy still denies (deny-only veto)", async () => {
    // The group's signed rule lets every member write; the operator's context narrows it back to managers.
    const vetoed = createGroupService(false, {group: {update: "manager"}}, rules({editPublicMeta: "members", editPrivateMeta: "members"}));
    await expectRefusal("ACCESS_DENIED", () => vetoed.groupService.updatePublicMeta(aliceCloudUser, publicMetaModel(1)));
    await expectRefusal("ACCESS_DENIED", () => vetoed.groupService.updatePrivateMeta(aliceCloudUser, privateMetaModel(5)));
    hasNoCalls(vetoed.groupRepository.updatePublicMeta);
    const rotate = createGroupService(false, {group: {rotateKeys: "manager"}});
    await expectRefusal("ACCESS_DENIED", () => rotate.groupService.generateNewGroupKey(aliceCloudUser,
        {id: groupId, groupPubKey, data, keyId, ...rotation(2, "alice"), expectedKeyVersion: 1, expectedRosterVersion: 1}));
    hasNoCalls(rotate.groupRepository.generateNewGroupKey);
    const rulesVeto = createGroupService(false, {group: {updatePolicy: "none"}});
    await expectRefusal("ACCESS_DENIED", () => rulesVeto.groupService.updatePolicy(janekCloudUser, policyChange(CommitStatement.DEFAULT_RULES)));
    hasNoCalls(rulesVeto.groupRepository.updatePolicyWithStatement);
});

it("SECURITY: updatePolicy follows the group's signed changeRules rule, not a context's nor another rule", async () => {
    const widened = createGroupService(false, {group: {updatePolicy: "user", update: "all"}});
    await expectRefusal("ACCESS_DENIED", () => widened.groupService.updatePolicy(aliceCloudUser, policyChange(CommitStatement.DEFAULT_RULES, "alice")));
    hasNoCalls(widened.groupRepository.updatePolicyWithStatement);
    const others = rules({addMembers: "members", removeMembers: "members", changeRoles: "members", editPublicMeta: "members"});
    const otherRules = createGroupService(false, {}, others);
    await expectRefusal("ACCESS_DENIED", () => otherRules.groupService.updatePolicy(aliceCloudUser, policyChange(others, "alice", others)));
    hasNoCalls(otherRules.groupRepository.updatePolicyWithStatement);
    const open = rules({changeRules: "members"});
    const signed = createGroupService(false, {}, open);
    await signed.groupService.updatePolicy(aliceCloudUser, policyChange(open, "alice", open));
    hasOneCall(signed.groupRepository.updatePolicyWithStatement);
});

it("SECURITY: setVisibility follows the group's signed changeVisibility rule", async () => {
    const closed = createGroupService(false, {}, rules({changeVisibility: "nobody"}));
    mock(closed.groupRepository, "setVisibility", async () => true);
    await expectRefusal("ACCESS_DENIED", () => closed.groupService.setVisibility(janekCloudUser, groupId, "context"));
    hasNoCalls(closed.groupRepository.setVisibility);
    const member = createGroupService();
    mock(member.groupRepository, "setVisibility", async () => true);
    await expectRefusal("ACCESS_DENIED", () => member.groupService.setVisibility(aliceCloudUser, groupId, "context"));
    const open = createGroupService(false, {}, rules({changeVisibility: "members"}));
    mock(open.groupRepository, "setVisibility", async () => true);
    await open.groupService.setVisibility(aliceCloudUser, groupId, "context");
    hasOneCall(open.groupRepository.setVisibility);
});

it("SECURITY: setVisibility writes only on the statement chain it checked the rules against", async () => {
    // A rules or roles commit landing between the check and the write moves treeCommitSeq: the write misses.
    const raced = createGroupService(false, {}, rules({changeVisibility: "members"}));
    mock(raced.groupRepository, "setVisibility", async () => false);
    await expectRefusal("ROTATED_ALREADY", () => raced.groupService.setVisibility(aliceCloudUser, groupId, "context"));
    const [, , seq] = raced.groupRepository.setVisibility.mock.calls[0];
    assert.strictEqual(seq, group.treeCommitSeq, "compare-and-swap on the seq the check read");
    hasNoCalls(raced.groupNotificationService.sendUpdatedGroup);
});

/** The `groupSetRoles` request `committer` signs on a group created with `policy`: `toUsers` become users, `toManagers` managers. */
function rolesChange(committer: string, toUsers: types.cloud.UserId[], toManagers: types.cloud.UserId[], policy = CommitStatement.DEFAULT_RULES) {
    const served = {id: groupId, numLeaves: tree.numLeaves, leafAssignment: tree.leafAssignment, treeNodes: tree.nodes, treeEdges: tree.edges,
        keyVersion: 1, groupPubKey, rosterVersion: 1, users: [janek, alice], managers: [janek], treeCommit: creationWith(policy)};
    return {
        id: groupId, keyId, data, expectedKeyVersion: 1, expectedRosterVersion: 1,
        changes: [...toUsers.map(userId => ({userId, role: "user" as const})), ...toManagers.map(userId => ({userId, role: "manager" as const}))],
        commit: rolesCommitAgainst(served, committer, toUsers, toManagers),
    };
}

describe("setRoles", () => {
    const service = (contextPolicy: types.context.ContextPolicy = {}, policy = CommitStatement.DEFAULT_RULES) => {
        const created = createGroupService(false, contextPolicy, policy);
        mock(created.groupRepository, "setRolesWithStatement", async () => group);
        return created;
    };
    
    it("SECURITY: follows the group's changeRoles rule", async () => {
        const closed = service();
        await expectRefusal("ACCESS_DENIED", () => closed.groupService.setRoles(aliceCloudUser, rolesChange("alice", [], [alice])));
        hasNoCalls(closed.groupRepository.setRolesWithStatement);
        const open = rules({changeRoles: "members"});
        const allowed = service({}, open);
        await allowed.groupService.setRoles(aliceCloudUser, rolesChange("alice", [], [alice], open));
        hasOneCall(allowed.groupRepository.setRolesWithStatement);
    });
    
    it("SECURITY: the context's updatePolicy vetoes it", async () => {
        const vetoed = service({group: {updatePolicy: "none"}});
        await expectRefusal("ACCESS_DENIED", () => vetoed.groupService.setRoles(janekCloudUser, rolesChange("janek", [], [alice])));
        hasNoCalls(vetoed.groupRepository.setRolesWithStatement);
    });
    
    it("SECURITY: does not demote the last manager", async () => {
        const {groupService, groupRepository} = service();
        await expectRefusal("GROUP_LAST_MANAGER", () => groupService.setRoles(janekCloudUser, rolesChange("janek", [janek], [])));
        hasNoCalls(groupRepository.setRolesWithStatement);
    });
    
    it("refuses a change that changes nothing: it would move the roster version for nothing", async () => {
        const {groupService, groupRepository} = service();
        await expectRefusal("INVALID_PARAMS", () => groupService.setRoles(janekCloudUser, rolesChange("janek", [alice], [])));
        hasNoCalls(groupRepository.setRolesWithStatement);
    });
    
    it("takes no new content key: no epoch moves", async () => {
        const {groupService, groupRepository} = service();
        await expectRefusal("GROUP_META_KEY_MISMATCH", () => groupService.setRoles(janekCloudUser, {...rolesChange("janek", [], [alice]), keyId: "OtherKeyId" as types.core.KeyId}));
        hasNoCalls(groupRepository.setRolesWithStatement);
    });
    
    it("promotes a member under a statement listing it in addedManagers", async () => {
        const {groupService, groupRepository, groupNotificationService} = service();
        await groupService.setRoles(janekCloudUser, rolesChange("janek", [], [alice]));
        const [{users, managers}] = groupRepository.setRolesWithStatement.mock.calls[0] as [{users: string[], managers: string[]}];
        assert.deepStrictEqual([users, managers], [[janek], [janek, alice]]);
        hasOneCall(groupNotificationService.sendUpdatedGroup);
    });
});

it("SECURITY: a rotation refused by the hourly budget hands back the burst unit it took", async () => {
    const {groupService, groupRepository, groupRotationRateLimiter} = createGroupService();
    groupRotationRateLimiter.allow = key => !key.startsWith("rotate|");
    await expectRefusal("GROUP_ROTATION_RATE_LIMIT", () => groupService.generateNewGroupKey(janekCloudUser,
        {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1}));
    assert.deepStrictEqual(groupRotationRateLimiter.reserve.mock.calls.map(call => (call[0] as {key: string}).key), [`rotateBurst|${groupId}|${janek}`, `rotate|${groupId}|${janek}`],
        "the burst unit is taken first");
    assert.deepStrictEqual(groupRotationRateLimiter.kept, [], "and handed back");
    hasNoCalls(groupRepository.generateNewGroupKey);
});

it("a context that forbids overwriting its policy no longer has a say over a group's signed rules", async () => {
    const policySide = createGroupService(false, {group: {canOverwriteContextPolicy: "no"}});
    await policySide.groupService.updatePolicy(janekCloudUser, policyChange(CommitStatement.DEFAULT_RULES));
    hasOneCall(policySide.groupRepository.updatePolicyWithStatement);
});

it("charges the rotation rate-limit budgets only after a successful rotation", async () => {
    const {groupService, groupRotationRateLimiter} = createGroupService();
    await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
    assert.strictEqual(groupRotationRateLimiter.kept.length, 2, "the burst and the hourly one");
});

it("does NOT charge the rate-limit budget on a lost CAS race (ROTATED_ALREADY)", async () => {
    const {groupService, groupRepository, groupRotationRateLimiter} = createGroupService();
    mock(groupRepository, "generateNewGroupKey", (async () => null) as never); // CAS lost mid-write
    try {
        await groupService.generateNewGroupKey(janekCloudUser, {id: groupId, groupPubKey, data, keyId, ...rotation(2), expectedKeyVersion: 1, expectedRosterVersion: 1});
    }
    catch (e) {
        expect(AppException.is(e, "ROTATED_ALREADY")).toBe(true);
        assert.deepStrictEqual(groupRotationRateLimiter.kept, []);
        return;
    }
    expect(true).toBeFalsy();
});

const typing = "typing" as types.core.WsChannelName;

it("a member can send a custom event, and the payload is relayed untouched", async () => {
    const {groupService, groupNotificationService} = createGroupService();
    await groupService.sendCustomNotification(aliceCloudUser, groupId, "base64Envelope", typing);
    hasOneCall(groupNotificationService.sendGroupCustomEvent);
    expect(groupNotificationService.sendGroupCustomEvent.mock.calls[0][1]).toBe("base64Envelope");
    expect(groupNotificationService.sendGroupCustomEvent.mock.calls[0][2]).toEqual({id: alice, pub: alicePub});
});

it("a context user who is not in the group cannot send a custom event", async () => {
    // The `context/groupSendCustomEvent` ACL is context-scoped and carol has ALLOW ALL, so the ACL alone lets
    // her through. Membership is the gate that stops her.
    const {groupService, groupNotificationService} = createGroupService();
    try {
        await groupService.sendCustomNotification(carolCloudUser, groupId, "base64Envelope", typing);
    }
    catch (e) {
        expect(AppException.is(e, "ACCESS_DENIED")).toBe(true);
        hasNoCalls(groupNotificationService.sendGroupCustomEvent);
        return;
    }
    expect(true).toBeFalsy();
});

it("a custom event cannot be aimed at somebody outside the group", async () => {
    const {groupService, groupNotificationService} = createGroupService();
    try {
        await groupService.sendCustomNotification(janekCloudUser, groupId, "base64Envelope", typing, [carol]);
    }
    catch (e) {
        expect(AppException.is(e, "USER_DOES_NOT_HAVE_ACCESS_TO_CONTAINER")).toBe(true);
        hasNoCalls(groupNotificationService.sendGroupCustomEvent);
        return;
    }
    expect(true).toBeFalsy();
});

it("a custom event can address a 16k roster", async () => {
    // `includes` per recipient blocked the event loop for ~1 s at 16k; any member could trigger it.
    const roster = Array.from({length: 16384}, (_, i) => `member-${i}` as types.cloud.UserId);
    const {groupService, groupRepository, groupNotificationService} = createGroupService();
    mock(groupRepository, "get", async () => ({...group, users: [...roster, alice]}));
    await groupService.sendCustomNotification(aliceCloudUser, groupId, "base64Envelope", typing, roster);
    hasOneCall(groupNotificationService.sendGroupCustomEvent);
});

it("a custom event on a group that does not exist is refused", async () => {
    const {groupService, groupNotificationService} = createGroupService();
    try {
        await groupService.sendCustomNotification(janekCloudUser, notExistingGroupId, "base64Envelope", typing);
    }
    catch (e) {
        expect(AppException.is(e, "GROUP_DOES_NOT_EXIST")).toBe(true);
        hasNoCalls(groupNotificationService.sendGroupCustomEvent);
        return;
    }
    expect(true).toBeFalsy();
});

it("a context can narrow who may send a group custom event", async () => {
    const {groupService, groupNotificationService} = createGroupService(false, {group: {sendCustomNotification: "manager"}});
    try {
        await groupService.sendCustomNotification(aliceCloudUser, groupId, "base64Envelope", typing);
    }
    catch (e) {
        expect(AppException.is(e, "ACCESS_DENIED")).toBe(true);
        hasNoCalls(groupNotificationService.sendGroupCustomEvent);
        return;
    }
    expect(true).toBeFalsy();
});

it("a custom event never reads the group's tree or history", async () => {
    // A notification does not need the state, and reading it would put the cost of a keystroke back on the
    // size of the group.
    const {groupService, groupRepository} = createGroupService();
    mock(groupRepository, "getFullState");
    await groupService.sendCustomNotification(janekCloudUser, groupId, "base64Envelope", typing);
    hasNoCalls(groupRepository.getFullState);
});

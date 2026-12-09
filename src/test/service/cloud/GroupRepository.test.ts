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
import * as mongodb from "mongodb";
import { GroupRepository } from "../../../service/cloud/GroupRepository";
import { GroupStateRepository } from "../../../service/cloud/GroupStateRepository";
import { CommitStatement } from "../../../service/cloud/keytree/CommitStatement";
import { MongoObjectRepository } from "../../../db/mongo/MongoObjectRepository";
import { API_ERROR_CODES, AppException } from "../../../api/AppException";
import { createFake, createMock, hasNoCalls, hasOneCall, hasOneCallWithArguments, mock } from "../../testUtils/TestUtils";
import { acceptedCommit, buildTree, rotationGrantEdge, rungsFor } from "../../testUtils/TreeFixtures";
import * as types from "../../../types";
import * as db from "../../../db/Model";
import { DateUtils } from "../../../utils/DateUtils";
import { DbDuplicateError } from "../../../error/DbDuplicateError";

/**
 * These tests are about *what gets written*, not what is returned: a removal must be a small `$set` plus
 * `O(log n)` documents, appending a version must be an insert, and pruning must not touch the document at all.
 */

const contextId = "MyContextId" as types.context.ContextId;
const groupId = "MyGroupId" as types.group.GroupId;
const keyId = "SomeKeyId" as types.core.KeyId;
const newKeyId = "AnotherKeyId" as types.core.KeyId;
const data = "SomeGroupData" as types.group.GroupData;
const groupPubKey = "GroupPubKey" as unknown as types.cloud.GroupPubKey;
const nextGroupPubKey = "NextGroupPubKey" as unknown as types.cloud.GroupPubKey;

const janek = "janek" as types.cloud.UserId;
const alice = "alice" as types.cloud.UserId;
const bob = "bob" as types.cloud.UserId;
const carol = "carol" as types.cloud.UserId;
const SEATING = ["janek", "alice", "bob", "carol"];
const EPOCH = 5;

interface CapturedUpdate {
    filter: Record<string, unknown>;
    set: Record<string, unknown>;
}

function group(overrides: Partial<db.group.Group> = {}): db.group.Group {
    const tree = buildTree(SEATING, EPOCH);
    return {
        id: groupId,
        contextId: contextId,
        groupPubKey: groupPubKey,
        createDate: DateUtils.now(),
        creator: janek,
        lastModificationDate: DateUtils.now(),
        lastModifier: janek,
        keyId: keyId,
        users: [alice, bob, carol],
        managers: [janek],
        // Deliberately three different numbers: a write that increments the wrong plane's counter, or a filter
        // that pins the wrong one, has to show rather than coincide.
        publicMetaVersion: 7 as types.group.GroupVersion,
        privateMetaVersion: 11 as types.group.GroupVersion,
        rosterVersion: 5,
        policy: CommitStatement.DEFAULT_RULES,
        keyVersion: EPOCH,
        eraFloor: 1,
        treeCommitSeq: 3,
        numLeaves: tree.numLeaves,
        leafAssignment: tree.leafAssignment,
        ...overrides,
    };
}

/** `rereads`: what each read of the document by id returns, in order. */
function createRepository(options: {casMiss?: boolean, rereads?: db.group.Group[], deleted?: boolean} = {}) {
    const updates: CapturedUpdate[] = [];
    const replacements: unknown[] = [];
    const inserted: db.group.Group[] = [];
    const collection = createFake<mongodb.Collection>({
        updateOne: (async (filter: Record<string, unknown>, update: {$set: Record<string, unknown>, $inc?: Record<string, number>}) => {
            updates.push({filter, set: update.$set ?? update.$inc});
            return {matchedCount: options.casMiss ? 0 : 1};
        }) as never,
        // Nothing here may call it: a removal is a `$set`, never a whole-document replace.
        replaceOne: (async (...args: unknown[]) => {
            replacements.push(args);
            return {matchedCount: 1};
        }) as never,
    });
    const objectRepository = createFake<MongoObjectRepository<types.group.GroupId, db.group.Group>>({
        collection: collection,
        getOptions: (() => ({})) as never,
        generateId: (() => "GeneratedGroupId") as never,
        insert: (async (value: db.group.Group) => {
            inserted.push(value);
        }) as never,
        delete: (async () => {}) as never,
        get: (async () => options.rereads?.shift() ?? null) as never,
    });
    const state = createMock<GroupStateRepository>({});
    mock(state, "insertHistoryEntry", async () => {});
    mock(state, "writePublicMetaEntry", async () => {});
    mock(state, "writePrivateMetaEntry", async () => {});
    mock(state, "writeTree", async () => {});
    mock(state, "applyCommit", async () => {});
    mock(state, "insertRungs", async () => {});
    mock(state, "deleteRungsTargetingBelow", async () => {});
    mock(state, "deleteState", async () => {});
    mock(state, "replaceGrantEdge", async () => {});
    mock(state, "insertTreeCommit", async () => {});
    mock(state, "writeEpochKey", async () => {});
    mock(state, "deleteEpochKeysBelow", async () => {});
    mock(state, "markDeleted", async () => {});
    mock(state, "wasDeleted", async () => options.deleted ?? false);
    const repository = new GroupRepository(objectRepository, state);
    return {repository, state, updates, replacements, inserted};
}

/** A statement as the repository sees it: already checked by the service, stored as it is. */
function statement(seq: number, op: types.cloud.GroupTreeCommitOp = "remove"): types.cloud.GroupTreeCommitStatement {
    return {
        seq, prevDigest: "", op, groupId: groupId, treeVersion: 2, date: 0, keyVersion: EPOCH + 1, groupPubKey: nextGroupPubKey, rosterVersion: 6,
        rosterHash: "00".repeat(32), treeHash: "00".repeat(32), policyHash: "00".repeat(32), committer: janek,
        committerPubKey: "pub" as types.cloud.UserPubKey, committerSeat: 0, path: [],
        addedUsers: [], addedManagers: [], removed: [], signature: "sig" as types.core.EccSignature,
    };
}

function removal(oldGroup: db.group.Group) {
    return {
        oldGroup: oldGroup,
        modifier: janek,
        removedUsers: [bob],
        newGroupPubKey: nextGroupPubKey,
        keyId: newKeyId,
        data: data,
        commit: acceptedCommit(buildTree(SEATING, EPOCH), EPOCH, {kind: "remove", committer: "janek", removed: ["bob"]}).commit,
        statement: statement(4),
        rungs: [{atKeyVersion: EPOCH + 1, targetKeyVersion: EPOCH, data: "rung" as types.core.UserKeyData}],
    };
}

function historyEntry(state: ReturnType<typeof createRepository>["state"]): db.group.GroupHistoryEntry {
    return (state.insertHistoryEntry as unknown as {mock: {calls: db.group.GroupHistoryEntry[][]}}).mock.calls[0][0];
}

function publicMetaEntry(state: ReturnType<typeof createRepository>["state"]): db.group.GroupPublicMetaEntry {
    return (state.writePublicMetaEntry as unknown as {mock: {calls: db.group.GroupPublicMetaEntry[][]}}).mock.calls[0][0];
}

function privateMetaEntry(state: ReturnType<typeof createRepository>["state"]): db.group.GroupPrivateMetaEntry {
    return (state.writePrivateMetaEntry as unknown as {mock: {calls: db.group.GroupPrivateMetaEntry[][]}}).mock.calls[0][0];
}

// ─────────────────────────────────────────────────────────────────────────────
// the shape of a write
// ─────────────────────────────────────────────────────────────────────────────

it("a removal updates the fields that changed instead of replacing the document", async () => {
    // A whole-document replace meant rewriting the entire tree to add one edge.
    const {repository, updates, replacements} = createRepository();
    const oldGroup = group();
    await repository.removeMembersWithTransition(removal(oldGroup));
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(replacements.length, 0);
    const written = Object.keys(updates[0].set).sort();
    // `rosterVersion` and neither metadata counter: a removal moves the roster plane, and the metadata planes
    // are not its business. No `data` either — the entry carries it, the document does not keep a copy.
    assert.deepStrictEqual(written, [
        "groupPubKey", "keyId", "keyVersion",
        "lastModificationDate", "lastModifier", "leafAssignment", "managers", "rosterVersion", "treeCommitSeq", "users",
    ]);
});

it("a removal keeps the compare-and-swap on both counters it was computed against", async () => {
    // The epoch alone is not enough. An addition moves `rosterVersion` without moving `keyVersion`, so a
    // filter on the epoch would let a retried transaction renumber this entry — and the `rosterTag` inside
    // `data` commits the version it lands at, which would then be a version no reader can verify.
    const {repository, updates} = createRepository();
    await repository.removeMembersWithTransition(removal(group()));
    assert.deepStrictEqual(updates[0].filter, {_id: groupId, keyVersion: EPOCH, rosterVersion: 5, treeCommitSeq: 3});
    assert.strictEqual(updates[0].set.keyVersion, EPOCH + 1);
    assert.strictEqual(updates[0].set.treeCommitSeq, 4, "the statement chain moves in the same write");
});

it("a lost race writes nothing at all, in the document or beside it", async () => {
    // Half a transition is worse than none: edges of a tree the document never adopted would be read as real.
    const {repository, state} = createRepository({casMiss: true});
    const result = await repository.removeMembersWithTransition(removal(group()));
    assert.strictEqual(result, null);
    hasNoCalls(state.insertHistoryEntry);
    hasNoCalls(state.applyCommit);
    hasNoCalls(state.insertRungs);
    hasNoCalls(state.writeEpochKey);
});

it("only the transition is written, never a whole tree", async () => {
    const {repository, state} = createRepository();
    const params = removal(group());
    await repository.removeMembersWithTransition(params);
    hasOneCall(state.applyCommit);
    hasNoCalls(state.writeTree);
    const call = state.applyCommit.mock.calls[0];
    assert.strictEqual(call[0], groupId);
    assert.strictEqual(call[1], params.oldGroup, "applied against the geometry it was checked against");
    assert.strictEqual(call[2], params.commit);
});

it("a removal abandoning history closes the era at the new epoch, in the same write", async () => {
    // Nobody could recover the old grant key, so nothing points down to it any more: what a history cut drops goes
    // under the removal's own compare-and-swap.
    const {repository, state, updates} = createRepository();
    await repository.removeMembersWithTransition({...removal(group()), rungs: [], abandonHistory: true});
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].set.eraFloor, EPOCH + 1);
    const calls = state.deleteRungsTargetingBelow.mock.calls;
    assert.deepStrictEqual(calls.map(call => [...call]), [[groupId, EPOCH + 1]]);
    const keyCalls = state.deleteEpochKeysBelow.mock.calls;
    assert.deepStrictEqual(keyCalls.map(call => [...call]), [[groupId, EPOCH + 1]], "every epoch row below the new one goes, the one just left included");
});

it("a new epoch's key material is a row of its own, never an array on the document", async () => {
    // Two arrays growing by one entry per rotation took the document to Mongo's 16 MB ceiling, after which every
    // CAS on it failed and the group was stuck for good.
    const groupKey = {keyId: newKeyId, data: "self" as types.core.UserKeyData, groupEpoch: EPOCH + 1};
    for (const write of ["remove", "rotate"] as const) {
        const {repository, state, updates} = createRepository();
        if (write === "remove") {
            await repository.removeMembersWithTransition({...removal(group()), groupKey});
        }
        else {
            await repository.generateNewGroupKey({
                oldGroup: group(), modifier: janek, newGroupPubKey: nextGroupPubKey, data: data, keyId: newKeyId,
                grantEdge: rotationGrantEdge(buildTree(SEATING, EPOCH), EPOCH + 1), statement: {seq: 4} as types.cloud.GroupTreeCommitStatement,
                rungs: [], groupKey,
            });
        }
        assert(!("keyHistory" in updates[0].set) && !("groupKeys" in updates[0].set), write);
        const calls = state.writeEpochKey.mock.calls;
        assert.deepStrictEqual(calls.map(call => [...call]), [[groupId, EPOCH + 1, nextGroupPubKey, groupKey]], write);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// version as a counter
// ─────────────────────────────────────────────────────────────────────────────

it("appending a roster version is one insert, and the number comes from the counter", async () => {
    // Not from an array length: counting the entries would mean reading the whole history to append to it.
    const {repository, state} = createRepository();
    const result = await repository.removeMembersWithTransition(removal(group({rosterVersion: 41})));
    hasOneCall(state.insertHistoryEntry);
    assert.strictEqual(result?.rosterVersion, 42);
    assert.strictEqual(result?.publicMetaVersion, 7, "the metadata counters are not a removal's business");
    assert.strictEqual(result?.privateMetaVersion, 11);
    const entry = historyEntry(state);
    assert.strictEqual(entry.version, 42);
    assert.strictEqual(entry.groupId, groupId);
    assert.strictEqual(entry.id, `${groupId}|42`);
    assert.strictEqual(entry.keyId, newKeyId);
    // No roster on the entry: the removal is committed as a signed delta inside `data`, which the bridge does
    // not read. That bob is gone is asserted on the group document above, which is what ACL actually uses.
    assert.strictEqual("users" in entry, false);
});

it("an addition advances the roster version without advancing the epoch", async () => {
    // The epoch staying put is what keeps every container the group can read valid.
    const {repository, state, updates} = createRepository();
    const oldGroup = group();
    const result = await repository.addMembersWithTransition({
        oldGroup: oldGroup,
        commit: acceptedCommit(buildTree(SEATING, EPOCH), EPOCH, {kind: "add", committer: "janek", members: ["dave"], positions: [4]}).commit,
        statement: statement(4, "add"),
        modifier: janek,
        newUsers: ["dave" as types.cloud.UserId],
        newManagers: [],
        keyId: keyId,
        data: data,
    });
    assert.strictEqual(result?.rosterVersion, 6);
    assert.strictEqual(result?.publicMetaVersion, 7, "an addition is not a metadata edit either");
    assert.strictEqual(result?.privateMetaVersion, 11);
    assert.strictEqual(result?.keyVersion, EPOCH);
    assert.strictEqual("keyVersion" in updates[0].set, false);
    assert.strictEqual(historyEntry(state).version, 6);
});

it("a one-leaf self-update advances treeCommitSeq and leaves the epoch alone", async () => {
    // A sole member renewing its leaf after an identity key change: one statement, no epoch, no roster move.
    const {repository, state, updates} = createRepository();
    const tree = buildTree(["janek"], EPOCH);
    const oldGroup = group({users: [], numLeaves: tree.numLeaves, leafAssignment: tree.leafAssignment});
    const commit = acceptedCommit(tree, EPOCH, {kind: "selfUpdate", committer: "janek"}).commit;
    assert.strictEqual(await repository.selfUpdateWithTransition(oldGroup, commit, statement(4, "selfUpdate")), true);
    assert.deepStrictEqual(updates[0].filter, {_id: groupId, keyVersion: EPOCH, rosterVersion: 5, treeCommitSeq: 3});
    assert.strictEqual(updates[0].set.treeCommitSeq, 4);
    assert.strictEqual("keyVersion" in updates[0].set, false, "a self-update is not a rotation");
    assert.strictEqual("rosterVersion" in updates[0].set, false);
    hasOneCall(state.applyCommit);
});

it("a public-metadata update writes its own counter and nothing else", async () => {
    const {repository, state, updates, replacements} = createRepository();
    const result = await repository.updatePublicMeta(group(), janek, data, keyId, null);
    assert.ok(result, "the CAS matched, so an update is returned");
    assert.strictEqual(result.publicMetaVersion, 8);
    assert.strictEqual(result.privateMetaVersion, 11, "the other plane's counter is untouched");
    assert.strictEqual(replacements.length, 0);
    // An exact key set, which subsumes every "x is not in the set" assertion at once: no numLeaves, no users,
    // no policy, no rosterVersion, no keyId — and, the new one, no privateMetaVersion.
    assert.deepStrictEqual(Object.keys(updates[0].set).sort(), [
        "lastModificationDate", "lastModifier", "publicMetaVersion",
    ]);
    // The entry lands in its own plane's collection, and nothing is appended to the other two.
    assert.strictEqual(publicMetaEntry(state).version, 8);
    assert.strictEqual(publicMetaEntry(state).keyVersion, EPOCH, "written under the group's current epoch");
    hasNoCalls(state.writePrivateMetaEntry);
    hasNoCalls(state.insertHistoryEntry);
});

it("a private-metadata update is the exact mirror", async () => {
    const {repository, state, updates} = createRepository();
    const result = await repository.updatePrivateMeta(group(), janek, data, keyId, null);
    assert.ok(result);
    assert.strictEqual(result.privateMetaVersion, 12);
    assert.strictEqual(result.publicMetaVersion, 7, "the other plane's counter is untouched");
    assert.deepStrictEqual(Object.keys(updates[0].set).sort(), [
        "lastModificationDate", "lastModifier", "privateMetaVersion",
    ]);
    assert.strictEqual(privateMetaEntry(state).version, 12);
    hasNoCalls(state.writePublicMetaEntry);
    hasNoCalls(state.insertHistoryEntry);
});

it("each metadata update is a real CAS on its own counter", async () => {
    // Not a read-then-write inside the transaction: the entry commits the version it lands at, so landing at a
    // different one would publish a tag no reader can ever accept. And each filter names only its own counter,
    // which is what lets the two planes be written concurrently and both land.
    const publicSide = createRepository();
    await publicSide.repository.updatePublicMeta(group(), janek, data, keyId, null);
    assert.deepStrictEqual(publicSide.updates[0].filter, {_id: groupId, publicMetaVersion: 7});
    
    const privateSide = createRepository();
    await privateSide.repository.updatePrivateMeta(group(), janek, data, keyId, null);
    assert.deepStrictEqual(privateSide.updates[0].filter, {_id: groupId, privateMetaVersion: 11});
});

it("a metadata update that loses the CAS reports it instead of writing", async () => {
    const {repository, state} = createRepository({casMiss: true});
    assert.strictEqual(await repository.updatePublicMeta(group(), janek, data, keyId, null), null,
        "the caller turns this into GROUP_VERSION_MISMATCH");
    assert.strictEqual(await repository.updatePrivateMeta(group(), janek, data, keyId, null), null);
    hasNoCalls(state.writePublicMetaEntry);
    hasNoCalls(state.writePrivateMetaEntry);
});

it("a group with a metadata plane missing is an internal invariant, not a client error", async () => {
    // `createGroup` writes the document and both entries in one transaction, so only a leftover from an older
    // build can be missing one. Nothing the caller sends changes the answer — same treatment as the missing
    // roster counter. Both planes, because either can be the one gone.
    for (const missing of ["getPublicMetaHead", "getPrivateMetaHead"] as const) {
        const {repository, state} = createRepository();
        mock(state, "getTree", async () => ({nodes: [], edges: []}) as never);
        mock(state, "getHistory", async () => [] as never);
        mock(state, "getEpochKeysAt", async () => [] as never);
        mock(state, "getPublicMetaHead", async () => ({}) as never);
        mock(state, "getPrivateMetaHead", async () => ({}) as never);
        mock(state, "getTreeCommitsAt", async () => [] as never);
        mock(state, missing, async () => null as never);
        await assert.rejects(
            () => repository.getFullState(group()),
            (err: unknown) => err instanceof AppException && err.getCode() === API_ERROR_CODES.INTERNAL_ERROR.code,
            `a missing ${missing} must be an INTERNAL_ERROR`,
        );
    }
});

/** A repository whose state reads succeed, the latest statement being the one at the seq it is asked for. */
function fullStateRepository(rereads: db.group.Group[]) {
    const {repository, state} = createRepository({rereads});
    mock(state, "getTree", async () => ({nodes: [], edges: []}) as never);
    mock(state, "getHistory", async () => [] as never);
    mock(state, "getEpochKeysAt", async () => [] as never);
    mock(state, "getPublicMetaHead", async () => ({}) as never);
    mock(state, "getPrivateMetaHead", async () => ({}) as never);
    mock(state, "getTreeCommitsAt", (async (_id: types.group.GroupId, seqs: number[]) => seqs.map(seq => statement(seq))) as never);
    return {repository, state};
}

it("a group read while no commit lands is read once more, to confirm it", async () => {
    const {repository, state} = fullStateRepository([group()]);
    const {group: read, state: full} = await repository.getFullState(group());
    assert.strictEqual(read.treeCommitSeq, 3);
    assert.strictEqual(full.treeCommit?.seq, 3);
    hasOneCall(state.getTree);
});

it("SECURITY: a commit landing during a read restarts it, so new nodes never pair with an older statement", async () => {
    const {repository, state} = fullStateRepository([group({treeCommitSeq: 4}), group({treeCommitSeq: 4})]);
    const {group: read, state: full} = await repository.getFullState(group());
    assert.strictEqual(read.treeCommitSeq, 4, "the document the state was read against");
    assert.strictEqual(full.treeCommit?.seq, 4);
    const asked = state.getTreeCommitsAt.mock.calls.map(call => call[1]);
    assert.deepStrictEqual(asked, [[3], [4]]);
});

it("a group that keeps moving is refused after a bounded number of reads", async () => {
    const {repository, state} = fullStateRepository([4, 5, 6, 7].map(seq => group({treeCommitSeq: seq})));
    await assert.rejects(
        () => repository.getFullState(group()),
        (err: unknown) => err instanceof AppException && err.getCode() === API_ERROR_CODES.INTERNAL_ERROR.code,
    );
    assert.strictEqual((state.getTree as unknown as {mock: {calls: unknown[]}}).mock.calls.length, GroupRepository.FULL_STATE_ATTEMPTS);
});

it("groupGet serves only the current epoch and the ones the metadata heads sit at, in one indexed read", async () => {
    // Any other epoch only opens an old envelope, and comes from groupGetEpochKeys by keyId or grant key.
    const current = group({keyVersion: 2000});
    const {repository, state} = fullStateRepository([current]);
    mock(state, "getEpochKeysAt", (async (_id: types.group.GroupId, keyVersions: number[]) =>
        [...keyVersions].sort((a, b) => a - b).map(keyVersion => ({keyVersion}) as db.group.GroupEpochKey)) as never);
    mock(state, "getPublicMetaHead", async () => ({keyVersion: 3}) as never);
    mock(state, "getPrivateMetaHead", async () => ({keyVersion: 1500}) as never);
    const {state: full} = await repository.getFullState(current);
    assert.deepStrictEqual(full.epochKeys.map(row => row.keyVersion), [3, 1500, 2000]);
    hasOneCall(state.getEpochKeysAt);
    
    // Both heads at the current epoch: one row, asked for once.
    const fresh = fullStateRepository([group({keyVersion: 7})]);
    mock(fresh.state, "getEpochKeysAt", (async () => []) as never);
    mock(fresh.state, "getPublicMetaHead", async () => ({keyVersion: 7}) as never);
    mock(fresh.state, "getPrivateMetaHead", async () => ({keyVersion: 7}) as never);
    await fresh.repository.getFullState(group({keyVersion: 7}));
    assert.deepStrictEqual(fresh.state.getEpochKeysAt.mock.calls[0][1], [7]);
});

it("a policy commit stores the policy and its statement under the commit CAS, and moves no other counter", async () => {
    // Appending to a plane would move a counter the client's envelope pins, and moving one without writing the
    // entry that commits it would leave the group unreadable. So: neither. The statement chain moves.
    const {repository, state, updates, replacements} = createRepository();
    const result = await repository.updatePolicyWithStatement(group(), janek, {...CommitStatement.DEFAULT_RULES, addMembers: "members"}, statement(4, "policy"));
    assert.ok(result);
    assert.strictEqual(replacements.length, 0);
    assert.deepStrictEqual(Object.keys(updates[0].set).sort(), [
        "lastModificationDate", "lastModifier", "policy", "treeCommitSeq",
    ]);
    assert.deepStrictEqual(updates[0].filter, {_id: groupId, keyVersion: EPOCH, rosterVersion: 5, treeCommitSeq: 3});
    assert.strictEqual(result.publicMetaVersion, 7);
    assert.strictEqual(result.privateMetaVersion, 11);
    assert.strictEqual(result.treeCommitSeq, 4);
    hasOneCall(state.insertTreeCommit);
    hasNoCalls(state.writePublicMetaEntry);
    hasNoCalls(state.writePrivateMetaEntry);
    hasNoCalls(state.insertHistoryEntry);
});

it("a policy commit that loses the CAS stores nothing", async () => {
    const {repository, state} = createRepository({casMiss: true});
    const result = await repository.updatePolicyWithStatement(group(), janek, CommitStatement.DEFAULT_RULES, statement(4, "policy"));
    assert.strictEqual(result, null, "the caller turns this into ROTATED_ALREADY");
    hasNoCalls(state.insertTreeCommit);
});

// ─────────────────────────────────────────────────────────────────────────────
// abandoning history
// ─────────────────────────────────────────────────────────────────────────────

it("SECURITY: abandoning history leaves every statement in place", async () => {
    // The grant-key reuse check reads the statements for every key the group ever had; if this took statements
    // with it, the keys below the floor would be forgotten again.
    const deletes = (state: ReturnType<typeof createRepository>["state"]) => (Object.keys(state) as (keyof typeof state)[])
        .filter(name => /^delete|^markDeleted$/.test(name) && state[name].mock.calls.length > 0).sort();
    const abandoned = createRepository();
    await abandoned.repository.removeMembersWithTransition({...removal(group()), rungs: [], abandonHistory: true});
    assert.deepStrictEqual(deletes(abandoned.state), ["deleteEpochKeysBelow", "deleteRungsTargetingBelow"]);
    hasNoCalls(abandoned.state.deleteState);
});

it("a plain rotation moves no floor and deletes nothing", async () => {
    const {repository, state, updates} = createRepository();
    await repository.generateNewGroupKey({
        oldGroup: group(), modifier: janek, newGroupPubKey: nextGroupPubKey, data: data, keyId: newKeyId,
        grantEdge: rotationGrantEdge(buildTree(SEATING, EPOCH), EPOCH + 1), statement: statement(4, "rotate"), rungs: rungsFor(EPOCH + 1, 1),
    });
    assert.strictEqual("eraFloor" in updates[0].set, false);
    hasNoCalls(state.deleteRungsTargetingBelow);
    hasNoCalls(state.deleteEpochKeysBelow);
});

// ─────────────────────────────────────────────────────────────────────────────
// creation and deletion
// ─────────────────────────────────────────────────────────────────────────────

it("a new tree-backed group keeps its seating and writes the rest beside the document", async () => {
    const {repository, state, inserted} = createRepository();
    const tree = buildTree(SEATING, 1);
    const created = await repository.createGroup(contextId, "res" as types.core.ClientResourceId, undefined, groupPubKey, janek, [janek], [alice, bob, carol], data, data, data, keyId, CommitStatement.DEFAULT_RULES, tree, statement(1, "create"));
    assert.strictEqual(created.publicMetaVersion, 1);
    assert.strictEqual(created.privateMetaVersion, 1);
    assert.strictEqual(created.rosterVersion, 1, "all three planes start at 1 and diverge from there");
    // The single counter is gone from the document, not merely unused.
    assert.strictEqual("version" in inserted[0], false);
    assert.strictEqual(created.keyVersion, 1);
    assert.strictEqual(created.eraFloor, 1);
    assert.strictEqual(created.id, CommitStatement.groupId(contextId, "res" as types.core.ClientResourceId), "SECURITY: the id is derived from what the genesis statement signs");
    assert.strictEqual(inserted[0].numLeaves, tree.numLeaves);
    assert.deepStrictEqual(inserted[0].leafAssignment, tree.leafAssignment);
    // Neither the nodes nor the edges nor the genesis entry are part of the document.
    assert.strictEqual("tree" in inserted[0], false);
    assert.strictEqual("history" in inserted[0], false);
    hasOneCall(state.writeTree);
    // One entry per plane, all three under the epoch-1 key.
    assert.strictEqual(historyEntry(state).version, 1);
    assert.strictEqual(historyEntry(state).keyVersion, 1);
    assert.strictEqual(publicMetaEntry(state).version, 1);
    assert.strictEqual(publicMetaEntry(state).keyVersion, 1);
    assert.strictEqual(privateMetaEntry(state).version, 1);
    assert.strictEqual(privateMetaEntry(state).keyVersion, 1);
    // Epoch 1 gets its row like every later epoch, so `keyHistory` has its grant key once the group rotates.
    const epochRows = state.writeEpochKey.mock.calls.map(call => [...call]);
    assert.deepStrictEqual(epochRows, [[created.id, 1, groupPubKey, undefined]]);
    assert.strictEqual("groupKeys" in inserted[0], false);
});

it("deleting a group takes its state with it", async () => {
    // Keyed by groupId, so leaving them behind leaks the group's shape and never reclaims the space.
    const {repository, state} = createRepository();
    await repository.deleteGroup({id: groupId, contextId});
    hasOneCall(state.deleteState);
    hasOneCall(state.markDeleted);
    assert.deepStrictEqual([...state.markDeleted.mock.calls[0]], [groupId, contextId], "the tombstone is filed under the group's context");
});

it("SECURITY: a deleted group's id cannot be created again", async () => {
    // Ids derive from (contextId, resourceId): a new group under a deleted one's id would pass for it.
    const {repository, inserted} = createRepository({deleted: true});
    await assert.rejects(() => repository.createGroup(contextId, "res" as types.core.ClientResourceId, undefined, groupPubKey, janek, [janek], [alice, bob, carol],
        data, data, data, keyId, CommitStatement.DEFAULT_RULES, buildTree(SEATING, 1), statement(1, "create")), DbDuplicateError);
    assert.deepStrictEqual(inserted, []);
});

// ─────────────────────────────────────────────────────────────────────────────
// rotation
// ─────────────────────────────────────────────────────────────────────────────

it("a rotation advances the epoch and writes exactly one edge", async () => {
    // No node key moves, so the tree write is the grant edge and nothing else — the same cost at any group size.
    const {repository, state, updates} = createRepository();
    const tree = buildTree(SEATING, EPOCH);
    const result = await repository.generateNewGroupKey({
        oldGroup: group(),
        modifier: janek,
        newGroupPubKey: nextGroupPubKey,
        data: data,
        keyId: newKeyId,
        grantEdge: rotationGrantEdge(tree, EPOCH + 1),
        statement: statement(4, "rotate"),
        rungs: rungsFor(EPOCH + 1, 1),
    });
    assert.strictEqual(result?.keyVersion, EPOCH + 1);
    assert.deepStrictEqual(updates[0].filter, {_id: groupId, keyVersion: EPOCH, rosterVersion: 5, treeCommitSeq: 3});
    assert.strictEqual(updates[0].set.treeCommitSeq, 4, "a rotation is a step of the statement chain too");
    hasOneCall(state.insertTreeCommit);
    assert.strictEqual("numLeaves" in updates[0].set, false, "a rotation does not touch the geometry");
    assert.strictEqual("users" in updates[0].set, false, "nor the roster");
    hasOneCall(state.replaceGrantEdge);
    hasOneCall(state.insertRungs);
    hasNoCalls(state.writeTree);
});

it("commit rungs are stored with the committer as author", async () => {
    // The author of a stored rung is the bridge's word, never a field the client sent: whoever made the commit.
    const {repository, state} = createRepository();
    const removed = removal(group());
    await repository.removeMembersWithTransition(removed);
    hasOneCallWithArguments(state.insertRungs, [groupId, janek, removed.rungs]);
    const rotation = createRepository();
    const rungs = rungsFor(EPOCH + 1, 1);
    await rotation.repository.generateNewGroupKey({
        oldGroup: group(), modifier: janek, newGroupPubKey: nextGroupPubKey, data: data, keyId: newKeyId,
        grantEdge: rotationGrantEdge(buildTree(SEATING, EPOCH), EPOCH + 1), statement: statement(4, "rotate"), rungs,
    });
    hasOneCallWithArguments(rotation.state.insertRungs, [groupId, janek, rungs]);
});

it("a repair serialises on the group document, conditioned on the floors it was validated against", async () => {
    // Every floor change writes this document too, so inside a transaction a racing one is a write conflict.
    const {repository, updates} = createRepository();
    assert.strictEqual(await repository.touchLadder(group({eraFloor: 3})), true);
    assert.deepStrictEqual(updates[0].filter, {_id: groupId, eraFloor: 3});
    // A floor that moved: nothing written, reported to the caller.
    assert.strictEqual(await createRepository({casMiss: true}).repository.touchLadder(group()), false);
});

it("a rotation that loses the race writes nothing beside the document either", async () => {
    const {repository, state} = createRepository({casMiss: true});
    const tree = buildTree(SEATING, EPOCH);
    const result = await repository.generateNewGroupKey({
        oldGroup: group(),
        modifier: janek,
        newGroupPubKey: nextGroupPubKey,
        data: data,
        keyId: newKeyId,
        grantEdge: rotationGrantEdge(tree, EPOCH + 1),
        statement: statement(4, "rotate"),
        rungs: rungsFor(EPOCH + 1, 1),
    });
    assert.strictEqual(result, null);
    hasNoCalls(state.replaceGrantEdge);
    hasNoCalls(state.insertRungs);
    hasNoCalls(state.insertHistoryEntry);
});

/**
 * `getGranteeView` replaced `getMembersOfGroups`, which read the same documents and then threw everything but the
 * member list away. Every part of its result now has a consumer: the membership keys are the notification
 * recipient list, the membership values narrow each recipient's `groupKeys`, and the epochs give the payload its
 * `staleGroups` — so a fan-out matches what `threadGet` serves without a second lookup.
 *
 * It reads the rosters and the epoch and nothing else. Wider than `getKeyVersions` below, but on the same hot
 * path, so the fake refuses a whole-document read the same way that one does.
 */
function createMembershipRepository(groups: db.group.Group[]) {
    const queried: types.group.GroupId[][] = [];
    const projections: {[field: string]: 1}[] = [];
    const objectRepository = createFake<MongoObjectRepository<types.group.GroupId, db.group.Group>>({
        getMulti: (async () => {
            throw new Error("getGranteeView must not read whole group documents");
        }) as never,
        getMultiProjected: (async (ids: types.group.GroupId[], projection: {[field: string]: 1}) => {
            queried.push(ids);
            projections.push(projection);
            // What Mongo would hand back: the projected fields only, so a rule reaching for anything else fails.
            return groups
                .filter(g => ids.includes(g.id))
                .map(g => ({id: g.id, users: g.users, managers: g.managers, keyVersion: g.keyVersion}));
        }) as never,
    });
    const repository = new GroupRepository(objectRepository, createMock<GroupStateRepository>({}));
    return {repository, queried, projections};
}

const engineeringId = "engineering" as types.group.GroupId;
const legalId = "legal" as types.group.GroupId;

/** alice sits in both groups, bob only in engineering, carol only in legal, janek manages engineering. */
const TWO_GROUPS = [
    group({id: engineeringId, users: [alice, bob], managers: [janek]}),
    group({id: legalId, users: [alice, carol], managers: []}),
];

it("getGranteeView reports each member's own groups out of one query", async () => {
    const {repository, queried} = createMembershipRepository(TWO_GROUPS);
    const {groupsByUser} = await repository.getGranteeView([engineeringId, legalId]);
    assert.deepStrictEqual(queried, [[engineeringId, legalId]], "one lookup, not one per member");
    assert.deepStrictEqual(groupsByUser.get(alice), [engineeringId, legalId]);
    assert.deepStrictEqual(groupsByUser.get(bob), [engineeringId]);
    assert.deepStrictEqual(groupsByUser.get(carol), [legalId]);
    assert.deepStrictEqual(groupsByUser.get(janek), [engineeringId], "a manager belongs to the group too");
});

it("getGranteeView reads the rosters and the epoch, not the documents", async () => {
    // `leafAssignment` is an entry per seat and `groupKeys` one per rotation; neither is readable from the result,
    // and this runs on every item write into a group-granted container.
    const {repository, projections} = createMembershipRepository(TWO_GROUPS);
    await repository.getGranteeView([engineeringId, legalId]);
    assert.deepStrictEqual(projections, [{users: 1, managers: 1, keyVersion: 1}], "`_id` comes along on its own");
});

it("getGranteeView reports the epochs out of that same query", async () => {
    // The notification fan-out needs them for `staleGroups`, and they are fields of documents it already read: a
    // second lookup here would make every write into a group-granted container cost one more query.
    const {repository, queried} = createMembershipRepository(TWO_GROUPS);
    const {groupEpochs} = await repository.getGranteeView([engineeringId, legalId]);
    assert.strictEqual(queried.length, 1, "still one lookup");
    assert.deepStrictEqual([...groupEpochs.entries()].sort(), [[engineeringId, EPOCH], [legalId, EPOCH]].sort());
});

it("getGranteeView keys are the recipient list the fan-out sends to", async () => {
    const {repository} = createMembershipRepository(TWO_GROUPS);
    const {groupsByUser} = await repository.getGranteeView([engineeringId, legalId]);
    assert.deepStrictEqual([...groupsByUser.keys()].sort(), [alice, bob, carol, janek].sort());
});

it("getGranteeView does not list a group twice for someone who is both member and manager of it", async () => {
    const {repository} = createMembershipRepository([group({id: engineeringId, users: [alice], managers: [alice]})]);
    const {groupsByUser} = await repository.getGranteeView([engineeringId]);
    assert.deepStrictEqual(groupsByUser.get(alice), [engineeringId]);
});

it("getGranteeView agrees with the per-caller lookup the request path uses", async () => {
    // `getGroupsOfUser` matches on `users` OR `managers` within a context; the map has to draw the same line, or
    // a notification would narrow a payload differently from the `threadGet` for the same container.
    const {repository} = createMembershipRepository(TWO_GROUPS);
    const granted = [engineeringId, legalId];
    const {groupsByUser} = await repository.getGranteeView(granted);
    for (const user of [alice, bob, carol, janek]) {
        const viaQuery = TWO_GROUPS
            .filter(g => granted.includes(g.id) && (g.users.includes(user) || g.managers.includes(user)))
            .map(g => g.id);
        assert.deepStrictEqual(groupsByUser.get(user) ?? [], viaQuery, `membership of ${user} must match`);
    }
});

it("getGranteeView on a container with no group grants asks nothing", async () => {
    const {repository, queried} = createMembershipRepository(TWO_GROUPS);
    const {groupsByUser, groupEpochs} = await repository.getGranteeView([]);
    assert.strictEqual(groupsByUser.size, 0);
    assert.strictEqual(groupEpochs.size, 0);
    assert.deepStrictEqual(queried, [], "no grants, no lookup");
});

/**
 * `getKeyVersions` is on the hot path twice over — every container read serves `staleGroups` from it, and every
 * item write into a group-granted container is checked against it — and one integer per group is all it yields.
 * So it must not read documents: `keys` alone is ~1.29 KB per member, and a list page can ask about a hundred
 * groups at once, so the projection itself is what these assert.
 */
function createEpochRepository(groups: db.group.Group[]) {
    const projections: {[field: string]: 1}[] = [];
    const objectRepository = createFake<MongoObjectRepository<types.group.GroupId, db.group.Group>>({
        getMulti: (async () => {
            throw new Error("getKeyVersions must not read whole group documents");
        }) as never,
        getMultiProjected: (async (ids: types.group.GroupId[], projection: {[field: string]: 1}) => {
            projections.push(projection);
            // What Mongo would hand back: the projected fields only, so a rule reaching for anything else fails.
            return groups
                .filter(g => ids.includes(g.id))
                .map(g => ({id: g.id, contextId: g.contextId, keyVersion: g.keyVersion}));
        }) as never,
    });
    const repository = new GroupRepository(objectRepository, createMock<GroupStateRepository>({}));
    return {repository, projections};
}

it("getKeyVersions reads four fields (getKeyHeads'), not the documents", async () => {
    const {repository, projections} = createEpochRepository(TWO_GROUPS);
    const epochs = await repository.getKeyVersions(contextId, [engineeringId, legalId]);
    assert.deepStrictEqual(epochs.get(engineeringId), EPOCH);
    assert.deepStrictEqual(epochs.get(legalId), EPOCH);
    assert.deepStrictEqual(projections, [{contextId: 1, keyVersion: 1, groupPubKey: 1}], "`_id` comes along on its own");
});

it("getGroupsOfUser reads only the ids: it runs on every container call, and a document carries every roster", async () => {
    const props: string[][] = [];
    const chain = {
        props: (...fields: string[]) => {
            props.push(fields);
            return chain;
        },
        array: async () => [{id: engineeringId}],
    };
    const objectRepository = createFake<MongoObjectRepository<types.group.GroupId, db.group.Group>>({query: (() => chain) as never});
    const repository = new GroupRepository(objectRepository, createMock<GroupStateRepository>({}));
    assert.deepStrictEqual(await repository.getGroupsOfUser(contextId, alice), [{id: engineeringId}]);
    assert.deepStrictEqual(props, [["id"]]);
});

it("getKeyVersions asks about each group once and about none when there are none", async () => {
    const {repository, projections} = createEpochRepository(TWO_GROUPS);
    const epochs = await repository.getKeyVersions(contextId, [engineeringId, engineeringId, legalId]);
    assert.strictEqual(epochs.size, 2);
    assert.strictEqual((await repository.getKeyVersions(contextId, [])).size, 0);
    assert.strictEqual(projections.length, 1, "an empty grant list costs no query");
});

it("getKeyVersions drops a group from another context", async () => {
    // A grant cannot cross contexts, so a group answering from a different one is a mismatch, not an epoch: it
    // must not be able to mark a container stale.
    const otherContext = "OtherContextId" as types.context.ContextId;
    const {repository} = createEpochRepository([group({id: engineeringId, contextId: otherContext})]);
    const epochs = await repository.getKeyVersions(contextId, [engineeringId]);
    assert.strictEqual(epochs.size, 0);
});

/**
 * `getPage` serves `groupList`, and a client filters it by id: having read `staleGroups` off a container, it asks
 * for those groups' `groupPubKey` and `keyVersion` in one request instead of a `groupGet` each.
 *
 * What is asserted is the pipeline, because the pipeline is where the guarantees live. Two of them cannot be seen
 * from the result of a single query and would fail silently: a caller's query landing *before* the `contextId`
 * match could read a group from another context, and landing *after* the `$project` could only ever match the
 * summary fields.
 */
function createPageRepository() {
    const pipelines: any[][] = [];
    const objectRepository = createFake<MongoObjectRepository<types.group.GroupId, db.group.Group>>({
        getMatchingPage: (async (stages: any[]) => {
            pipelines.push(stages);
            return {list: [], count: 0};
        }) as never,
    });
    const repository = new GroupRepository(objectRepository, createMock<GroupStateRepository>({}));
    return {repository, pipelines};
}

const LIST_PARAMS: types.core.ListModel = {skip: 0, limit: 100, sortOrder: "asc"};

it("getPage without a query filters by context and projects, and nothing else", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, LIST_PARAMS, "createDate");
    assert.strictEqual(pipelines.length, 1);
    assert.strictEqual(pipelines[0].length, 2, "no query, no extra stage");
    assert.deepStrictEqual(pipelines[0][0], {$match: {contextId: contextId}});
    assert.ok("$project" in pipelines[0][1], "the projection is still last");
});

it("getPage turns an id query into an `_id` match between the context filter and the projection", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {"#id": {$in: [engineeringId, legalId]}}}, "createDate");
    const [contextStage, queryStage, projectStage] = pipelines[0];
    // A query that names only the group document's own fields is served without the metadata join: three stages,
    // as before the plane became reachable.
    assert.strictEqual(pipelines[0].length, 3);
    assert.deepStrictEqual(contextStage, {$match: {contextId: contextId}}, "the context filter runs first, so a foreign id cannot be reached");
    assert.deepStrictEqual(queryStage, {$match: {$and: [{_id: {$in: [engineeringId, legalId]}}]}}, "`#id` addresses `_id`");
    assert.ok("$project" in projectStage, "and the query sees whole documents, not the summary");
});

it("getPage joins the metadata entry once a query names one of its fields beside a '#' one", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {$or: [{"#id": engineeringId}, {name: "Team"}]}}, "createDate");
    assert.strictEqual(pipelines[0].length, 6, "one field past the document is enough to need the join");
    assert.deepStrictEqual(pipelines[0][3], {$match: {$or: [
        {$and: [{_id: engineeringId}]},
        {$and: [{"publicMetaEntry.publicMetaObject.name": "Team"}]},
    ]}}, "and both halves are addressed as they were");
});

it("getPage leaves the join out of a '$nor' that names the group document's own fields only", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {$nor: [{"#id": engineeringId}, {"#creator": janek}]}}, "createDate");
    assert.strictEqual(pipelines[0].length, 3, "nesting does not make a '#'-only query pay for the join");
    assert.deepStrictEqual(pipelines[0][1], {$match: {$nor: [
        {$and: [{_id: engineeringId}]},
        {$and: [{creator: janek}]},
    ]}});
});

/**
 * A group whose entry the join did not bring in has no queryable copy, and Mongo matches a missing path against
 * `null`. Asking for a field that holds `null` must serve the groups that hold one, not every group without an
 * entry — the same reading `{name: "Team"}` already has.
 */
it("getPage asks a null-valued public-meta query for a field that is there", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {name: null}}, "createDate");
    assert.deepStrictEqual(pipelines[0][3], {$match: {$and: [
        {"publicMetaEntry.publicMetaObject.name": {$eq: null, $exists: true}},
    ]}});
});

/**
 * A query on public metadata is matched against the group's current entry, which lives in its own collection.
 *
 * The join is what makes the plane reachable at all, and dropping it again is what keeps a filtered listing
 * serving the same fields as an unfiltered one — neither can be seen from the result of a single query.
 */
it("getPage matches a public-meta query against the joined entry and leaves the join out of the page", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {name: "Team"}}, "createDate");
    const [contextStage, lookupStage, unwindStage, queryStage, unsetStage, projectStage] = pipelines[0];
    assert.strictEqual(pipelines[0].length, 6);
    assert.deepStrictEqual(contextStage, {$match: {contextId: contextId}}, "the context filter still runs first");
    assert.deepStrictEqual(lookupStage, {$lookup: {
        from: "groupPublicMetaEntry",
        localField: "_id",
        foreignField: "groupId",
        as: "publicMetaEntry",
    }}, "one row per group, so the join brings in the entry in force");
    assert.deepStrictEqual(unwindStage, {$unwind: {path: "$publicMetaEntry", preserveNullAndEmptyArrays: true}}, "a group without an entry still answers a '#' query");
    assert.deepStrictEqual(queryStage, {$match: {$and: [{"publicMetaEntry.publicMetaObject.name": "Team"}]}}, "the query addresses the joined entry");
    assert.deepStrictEqual(unsetStage, {$unset: "publicMetaEntry"}, "the join is dropped before the page is served");
    assert.ok("$project" in projectStage, "and the projection is still last");
});

it("a page of 100 groups of 16k members projects to a few KB, nowhere near the 16 MB document limit", async () => {
    // The summary is what the projection keeps, so its size is what a page document is made of. Rosters, seats and
    // statements grow with the group; a page of them, at 16k members each, broke the 16 MB limit at ~30 groups.
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, LIST_PARAMS, "createDate");
    const projection = pipelines[0][pipelines[0].length - 1].$project as Record<string, 1>;
    const members = Array.from({length: 16384}, (_, i) => `user-${String(i).padStart(14, "0")}` as types.cloud.UserId);
    const {id, ...big} = group({users: members, managers: members.slice(0, 100), leafAssignment: members});
    const stored: Record<string, unknown> = {_id: id, ...big};
    const projected = Object.fromEntries(Object.keys(projection).filter(field => field in stored).map(field => [field, stored[field]]));
    assert.ok(mongodb.BSON.calculateObjectSize(stored) > 500_000, "the stored group is big");
    const pageSize = 100 * mongodb.BSON.calculateObjectSize({_id: id, ...projected});
    assert.ok(pageSize < 100 * 1024, `a page of 100 summaries is ${pageSize} B`);
    for (const growing of ["users", "managers", "leafAssignment", "treeCommitSeq"]) {
        assert.ok(!(growing in projection), `the listing does not project '${growing}'`);
    }
});

it("getPage refuses a query naming a field outside the whitelist", async () => {
    // The filter must not become a way to probe key material: `groupKeys` is not queryable, and neither is
    // anything else the whitelist leaves out.
    const {repository} = createPageRepository();
    await assert.rejects(
        () => repository.getPage(contextId, {...LIST_PARAMS, query: {"#groupKeys": {$exists: true}}}, "createDate"),
        (e: unknown) => AppException.is(e, "INVALID_PARAMS"),
    );
});

// ─────────────────────────────────────────────────────────────────────────────
// self-update
// ─────────────────────────────────────────────────────────────────────────────

it("a self-update moves no counter and writes no history, but still lands only on the state it was checked against", async () => {
    const {repository, state, updates} = createRepository();
    const oldGroup = group();
    const {commit} = acceptedCommit(buildTree(SEATING, EPOCH), EPOCH, {kind: "selfUpdate", committer: "bob"});
    assert.strictEqual(await repository.selfUpdateWithTransition(oldGroup, commit, statement(4, "selfUpdate")), true);
    assert.deepStrictEqual(updates, [{filter: {_id: groupId, keyVersion: EPOCH, rosterVersion: 5, treeCommitSeq: 3}, set: {treeCommitSeq: 4}}]);
    hasNoCalls(state.insertHistoryEntry);
    hasOneCall(state.applyCommit);
});

it("a self-update that lost the race writes nothing", async () => {
    const {repository, state} = createRepository({casMiss: true});
    const {commit} = acceptedCommit(buildTree(SEATING, EPOCH), EPOCH, {kind: "selfUpdate", committer: "bob"});
    assert.strictEqual(await repository.selfUpdateWithTransition(group(), commit, statement(4, "selfUpdate")), false);
    hasNoCalls(state.applyCommit);
});

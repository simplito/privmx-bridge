/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as types from "../../types";
import * as db from "../../db/Model";
import { AppException } from "../../api/AppException";
import { RepositoryFactory } from "../../db/RepositoryFactory";
import { CloudUser, Executor } from "../../CommonTypes";
import { AclFunctionNameX, CloudAclChecker } from "./CloudAclChecker";
import { CloudAccessValidator } from "./CloudAccessValidator";
import { DbDuplicateError } from "../../error/DbDuplicateError";
import { ActiveUsersMap } from "../../cluster/master/ipcServices/ActiveUsers";
import { BaseContainerService } from "./BaseContainerService";
import { SpaceNotificationService } from "./SpaceNotificationService";
import { GroupEpochs } from "../../api/main/GroupKeys";
import { Crypto } from "../../utils/crypto/Crypto";
import { ByteWriter } from "./keytree/ByteWriter";
import { DateUtils } from "../../utils/DateUtils";
import { FilterableMeta } from "./FilterableMeta";
import { Roster, SpaceStatement } from "./SpaceStatement";
import { CommitStatement } from "./keytree/CommitStatement";
import { GroupRotationRateLimiter } from "../../cluster/master/ipcServices/GroupRotationRateLimiter";
import { Config } from "../../cluster/common/ConfigUtils";
import { LadderMath } from "./keytree/LadderMath";
import { LadderArchive } from "./keytree/LadderArchive";
import { Reservations } from "./Reservations";
import { meetsRule } from "./BasePolicy";
import { GroupRepository } from "./GroupRepository";
import { SpaceRepository } from "./SpaceRepository";
import type { SpaceAddRecipientsModel, SpaceCreateModel, SpaceGetKeyArchiveModel, SpaceGetStatementsModel, SpaceRemoveRecipientsModel, SpaceUpdateMetaModel } from "../../api/main/context/ContextApiTypes";

type Caller = {userId: types.cloud.UserId, pubKey: types.cloud.UserPubKey, ownGroupIds: types.group.GroupId[]};

type SpaceAcl = Extract<AclFunctionNameX, `context/space${string}`>;

/** A space with what one caller is served of it. `keys` is empty for a caller that is not a user. */
export interface SpaceView {
    space: db.space.Space;
    keys: db.space.SpaceKey[];
    keyIsStale: boolean;
}

/**
 * A space holds versions of one key, and nothing else: the current version wrapped for several groups and users,
 * each older one reached down a ladder of rungs from a newer one. Any recipient reads it; what else a recipient may
 * do its rules say (`types.cloud.SpaceRules`), against the roles the bridge keeps.
 */
export class SpaceService extends BaseContainerService {
    
    /** Recipients of one space, groups and users together. */
    static readonly MAX_RECIPIENTS = 128;
    /** Key versions per `spaceGetKeyArchive` page when the caller names no limit. */
    static readonly ARCHIVE_PAGE_VERSIONS = 256;
    /**
     * Rows of each kind (rungs, wraps) one archive page carries at most: a rung is 60 bytes, a wrap ~5 KB at worst.
     * A page ends before the first version that would go past it. Above what one version can hold — at most `MAX_RUNGS_PER_SPAN` rungs on
     * each of its ~33 spans, and one wrap per recipient — so a page always takes at least its first version whole.
     */
    static readonly ARCHIVE_PAGE_ROWS = 1024;
    /** Rungs one rotation carries, its own and repairs together. */
    static readonly MAX_REQUEST_RUNGS = 64;
    
    /** The rules of a space created without any. */
    static readonly DEFAULT_RULES: types.cloud.SpaceRules = Object.freeze({
        addGroupRecipients: "managers", addUserRecipients: "managers", removeRecipients: "managers", changeRoles: "managers", changeRules: "managers",
        rotateKey: "members", editPublicMeta: "managers", editPrivateMeta: "managers",
    });
    
    /** Throws unless `role` (the caller's in the space) meets every one of `rules`. */
    static requireRules(space: Pick<db.space.Space, "rules">, role: types.cloud.ContainerRole, ...rules: (keyof types.cloud.SpaceRules)[]) {
        for (const rule of rules) {
            // Every caller here is a recipient, so a member.
            if (!meetsRule(space.rules[rule], role === "manager", true)) {
                throw new AppException("ACCESS_DENIED", `the space's ${rule} rule is not met`);
            }
        }
    }
    
    constructor(
        repositoryFactory: RepositoryFactory,
        activeUsersMap: ActiveUsersMap,
        host: types.core.Host,
        private cloudAclChecker: CloudAclChecker,
        private cloudAccessValidator: CloudAccessValidator,
        private spaceNotificationService: SpaceNotificationService,
        private rotationRateLimiter: GroupRotationRateLimiter,
        private config: Config,
    ) {
        super(repositoryFactory, activeUsersMap, host);
    }
    
    /** Derived as a group's id is: lowercase hex of `H("pmx-space-id\0" || lp(contextId) || lp(resourceId))`. */
    static spaceId(contextId: types.context.ContextId, resourceId: types.core.ClientResourceId): types.space.SpaceId {
        return Crypto.sha256(new ByteWriter().tag("pmx-space-id").lp(contextId).lp(resourceId).bytes()).toString("hex") as types.space.SpaceId;
    }
    
    /**
     * The caller's role in the space: the highest of its own and of the groups it belongs to. A group that inherits
     * gives the role the caller holds in that group: `managedGroupIds` are the groups the caller is a manager of.
     */
    static roleOf(space: {groups: {groupId: types.group.GroupId, role: types.cloud.SpaceGroupRole}[], users: {userId: types.cloud.UserId, role: types.cloud.ContainerRole}[]},
        userId: types.cloud.UserId, ownGroupIds: types.group.GroupId[], managedGroupIds: types.group.GroupId[]): types.cloud.ContainerRole|undefined {
        const roles: types.cloud.ContainerRole[] = [
            ...space.users.filter(u => u.userId === userId).map(u => u.role),
            ...space.groups.filter(g => ownGroupIds.includes(g.groupId))
                .map(g => g.role !== "inherit" ? g.role : managedGroupIds.includes(g.groupId) ? "manager" : "user"),
        ];
        return roles.includes("manager") ? "manager" : roles[0];
    }
    
    /** A recipient whose role can make somebody a manager: one with the manager role, or a group that inherits. */
    static grantsManager(recipient: {role: types.cloud.SpaceGroupRole}) {
        return recipient.role === "manager" || recipient.role === "inherit";
    }
    
    /**
     * The caller's groups, and the inheriting groups of `space` it is a manager of: two queries side by side (a
     * group's managers are its members, so the second needs nothing of the first). No second query without an
     * inheriting group.
     */
    private async callerGroups(contextId: types.context.ContextId, space: {groups: {groupId: types.group.GroupId, role: types.cloud.SpaceGroupRole}[]}, userId: types.cloud.UserId) {
        const inheriting = space.groups.filter(g => g.role === "inherit").map(g => g.groupId);
        const [ownGroupIds, managedGroupIds] = await Promise.all([
            this.getCallerGroupIds(contextId, userId),
            this.repositoryFactory.createGroupRepository().getManagedAmong(contextId, userId, inheriting),
        ]);
        return {ownGroupIds, managedGroupIds};
    }
    
    /** True when a recipient group is past the epoch the current key was wrapped to, or cannot be found. */
    static isStale(space: {groups: {groupId: types.group.GroupId, groupKeyVersion: number}[]}, groupEpochs: GroupEpochs): boolean {
        return space.groups.some(g => {
            const epoch = groupEpochs.get(g.groupId);
            return epoch === undefined || epoch > g.groupKeyVersion;
        });
    }
    
    /**
     * Which rotation budget a change of key spends. A removal spends its own (`spaceRemove`), so nothing anybody
     * else does — a member rotating a recipient group, which makes the space stale and the next writer re-key it —
     * can use up the allowance a manager removes somebody with; it stays limited because each removal also adds a
     * key version. A rotation that only replaces a stale key (a recipient group past the epoch the key was wrapped
     * to) spends no hourly budget: it is what a group's own, already rate-limited, epoch change forces. It does spend
     * a per-minute budget of its own (`spaceRotateStaleBurst`), since a user naming many groups of its own could
     * otherwise rotate them in turn and re-key the space as fast as it likes. Only a gratuitous rotation spends
     * `spaceRotate`.
     */
    static rotationBudget(removing: boolean, staying: {groupId: types.group.GroupId, groupKeyVersion: number}[], groupEpochs: GroupEpochs): "rotate"|"remove"|"stale" {
        if (removing) {
            return "remove";
        }
        return SpaceService.isStale({groups: staying}, groupEpochs) ? "stale" : "rotate";
    }
    
    private static recipientKey(recipient: {groupId: types.group.GroupId}|{userId: types.cloud.UserId}) {
        return "groupId" in recipient ? "g:" + recipient.groupId : "u:" + recipient.userId;
    }
    
    /**
     * The submitted wraps have to be exactly one per recipient, all of the current key version. A group's wrap names
     * the group epoch it was made for, which has to be the one the group is at now: a key wrapped to a past epoch
     * would be stale from its first moment.
     */
    static assertKeysCover(
        keys: types.cloud.SpaceKeyEntry[],
        recipients: ({groupId: types.group.GroupId}|{userId: types.cloud.UserId})[],
        version: number,
        groupEpochs: GroupEpochs,
    ) {
        const expected = new Set(recipients.map(r => version + "/" + SpaceService.recipientKey(r)));
        const given = keys.map(k => k.keyVersion + "/" + SpaceService.recipientKey(k.recipient));
        if (given.length !== expected.size || !given.every(k => expected.has(k)) || new Set(given).size !== given.length) {
            throw new AppException("SPACE_KEYS_INVALID", "there has to be exactly one key entry for every recipient and key version");
        }
        for (const key of keys) {
            if (!("groupId" in key.recipient)) {
                continue;
            }
            const epoch = groupEpochs.get(key.recipient.groupId);
            const wrappedTo = key.recipient.groupKeyVersion;
            if (epoch === undefined || wrappedTo !== epoch) {
                // Without the group's epoch: the caller may not be a member and must not learn it from here.
                throw new AppException("SPACE_KEYS_INVALID", `the entry for group '${key.recipient.groupId}' names epoch ${wrappedTo}, not the group's current one`);
            }
        }
    }
    
    /**
     * The rungs a rotation to `keyVersion` publishes have to be exactly the spans of `LadderMath.rungSpansFor(keyVersion, 1)`:
     * the unit rung and the aligned skips, nothing missing, extra, repeated or at another version. A space has no
     * eras, so its floor is 1. A missing rung would leave a version nobody can reach any more.
     */
    static assertRungs(rungs: types.cloud.SpaceRung[], keyVersion: number) {
        const result = LadderMath.validateRungSubmission(rungs, keyVersion, 1, true);
        if (!result.ok) {
            const owed = LadderMath.rungSpansFor(keyVersion, 1).map(span => span.target).join(", ");
            throw new AppException("SPACE_KEYS_INVALID", `key version ${keyVersion} takes exactly one rung to each of versions ${owed} (${result.problem.kind})`);
        }
    }
    
    /**
     * Ends an archive page before the first key version whose rows were not all read (`ARCHIVE_PAGE_ROWS + 1` asked
     * of each kind, sorted by version), so every version a page carries is whole and `nextKeyVersion` resumes there.
     */
    static capArchivePage<R extends {atKeyVersion: number}, K extends {keyVersion: number}>(
        next: number|undefined, rungs: R[], keys: K[],
    ): {rungs: R[], keys: K[], nextKeyVersion?: number} {
        const N = SpaceService.ARCHIVE_PAGE_ROWS;
        const cut = Math.min(rungs[N]?.atKeyVersion ?? Infinity, keys[N]?.keyVersion ?? Infinity);
        return {rungs: rungs.filter(r => r.atKeyVersion < cut), keys: keys.filter(k => k.keyVersion < cut), nextKeyVersion: cut === Infinity ? next : cut};
    }
    
    /**
     * Repair rungs: each one more rung for a canonical span of a version below the new one (`LadderMath.rungSpansFor(at, 1)`),
     * at most one per span in a request, and together with the rotation's own rungs at most
     * `MAX_REQUEST_RUNGS`. How many a span already holds is checked where they are stored.
     */
    static assertRepairs(repairs: types.cloud.SpaceRung[], newKeyVersion: number, ownRungs: number) {
        const bad = (why: string): never => {
            throw new AppException("SPACE_KEYS_INVALID", why);
        };
        if (repairs.length + ownRungs > SpaceService.MAX_REQUEST_RUNGS) {
            bad(`a rotation carries at most ${SpaceService.MAX_REQUEST_RUNGS} rungs, repairs included`);
        }
        const seen = new Set<string>();
        for (const rung of repairs) {
            const result = LadderMath.validateRepairSpan({at: rung.atKeyVersion, target: rung.targetKeyVersion}, newKeyVersion - 1, 1);
            if (!result.ok) {
                bad(`repair rung ${rung.atKeyVersion}->${rung.targetKeyVersion} is no canonical span below version ${newKeyVersion} (${result.problem.kind})`);
            }
            const span = rung.atKeyVersion + "/" + rung.targetKeyVersion;
            if (seen.has(span)) {
                bad(`repair rung ${span} is repeated`);
            }
            seen.add(span);
        }
    }
    
    /**
     * Holds a submitted statement to the history it continues and to the state the bridge is about to store, and
     * the standing it names (a user the space names, or a recipient group the signer belongs to) to one the signer
     * has. A statement the readers would refuse must not get into the history, or every reader would stop at it for
     * good. Whether the signer may make the change is the caller's check (`requireRules`).
     */
    static assertStatement(st: types.cloud.SpaceStatement, x: {
        spaceId: types.space.SpaceId, contextId: types.context.ContextId, prior?: Pick<db.space.Space, "seq"|"statement"|"groups"|"users">,
        op: types.cloud.SpaceStatementOp, keyVersion: number, after: Roster, caller: Caller,
    }): void {
        const bad = (why: string): never => {
            throw new AppException("SPACE_STATEMENT_INVALID", why);
        };
        if (st.seq !== (x.prior ? x.prior.seq + 1 : 1)) {
            throw new AppException("SPACE_VERSION_MISMATCH", `the next statement is seq ${x.prior ? x.prior.seq + 1 : 1}`);
        }
        if (st.spaceId !== x.spaceId || st.contextId !== x.contextId) {
            bad("the statement names another space or context");
        }
        if (st.prevDigest !== (x.prior ? SpaceStatement.digest(x.prior.statement) : "")) {
            bad("prevDigest is not the digest of the statement before");
        }
        if (st.op !== x.op) {
            bad(`the statement is a '${st.op}', the call a '${x.op}'`);
        }
        // The same bound as a group statement's, so a forward-dated statement cannot freeze the ones after it.
        if (CommitStatement.isBadDate(st.date, x.prior ? x.prior.statement.date : 0, DateUtils.now())) {
            bad("date is off the bridge's clock or before the statement it extends");
        }
        if (st.keyVersion !== x.keyVersion) {
            bad(`the statement names key version ${st.keyVersion}, the change makes ${x.keyVersion}`);
        }
        if (x.op === "add" && st.keyCommit !== x.prior!.statement.keyCommit) {
            bad("adding recipients does not change the key: keyCommit has to stay");
        }
        const opProblem = SpaceStatement.opProblem(st);
        if (opProblem) {
            bad(opProblem);
        }
        const applied = SpaceStatement.applyDeltas(x.prior || {groups: [], users: []}, st);
        if (typeof(applied) === "string") {
            return bad(applied);
        }
        // `applyDeltas` leaves no id twice, so the hash alone compares the two rosters.
        const appliedHash = SpaceStatement.rosterHash(applied);
        if (!appliedHash.equals(SpaceStatement.rosterHash(x.after))) {
            bad("the deltas do not lead to the recipients after the change, each group at its current epoch and key");
        }
        if (st.rosterHash !== appliedHash.toString("hex")) {
            bad("rosterHash is not the hash of the recipients after the change");
        }
        if (st.signer !== x.caller.userId || st.signerPubKey !== x.caller.pubKey) {
            bad("the signer is not the caller under its context key");
        }
        if (!SpaceStatement.verifySignature(st)) {
            bad("the signature does not verify");
        }
        // The standing is judged in the state before the change; a creation has only its own.
        const before = x.prior || x.after;
        if (st.via === "") {
            if (st.viaSignature !== "") {
                bad("viaSignature without via");
            }
            if (!before.users.some(u => u.userId === x.caller.userId && u.pubKey === x.caller.pubKey)) {
                bad("the signer is not a user the space names: name the group it acts through in via");
            }
        }
        else {
            const group = before.groups.find(g => g.groupId === st.via);
            if (!group || !x.caller.ownGroupIds.includes(st.via)) {
                bad("via is not a recipient group the caller belongs to");
            }
            if (!SpaceStatement.verifyViaSignature(st, group!.groupPubKey)) {
                bad("viaSignature does not verify under the key the space holds for the group");
            }
        }
    }
    
    /**
     * Holds every group the space wraps at or above the group's floors, inside the space's transaction. The group
     * document is written as well (`touchLadder`), so a floor raised concurrently (a removal
     * abandoning history writes that document too) is a write conflict and
     * one transaction re-runs against the other's result. A check alone would be write skew: each side would pass
     * against the other's old state, and the space would hold a key nobody can sign through any more.
     */
    // ponytail: every space write touches each named group's document, so concurrent writes to many spaces sharing
    // a group serialize on that document. Upgrade path: have floor-raising ops bump the spaces naming the group
    // instead, and keep `touchLadder` only for groups newly added to a space.
    static async assertGroupFloors(groupRepository: Pick<GroupRepository, "get"|"touchLadder">, groups: db.space.Space["groups"]) {
        for (const g of groups) {
            const group = await groupRepository.get(g.groupId);
            if (!group || g.groupKeyVersion < group.eraFloor || !await groupRepository.touchLadder(group)) {
                throw new AppException("SPACE_KEYS_INVALID", `group '${g.groupId}' no longer reaches epoch ${g.groupKeyVersion}`);
            }
        }
    }
    
    /** Each space with the caller's wraps of its current key version only: older ones are reached down the rungs (`getKeyArchive`). */
    private async views(spaces: db.space.Space[], caller: {userId: types.cloud.UserId, ownGroupIds: types.group.GroupId[]}|undefined): Promise<SpaceView[]> {
        if (spaces.length === 0) {
            return [];
        }
        const groupEpochs = await this.getGroupEpochs(spaces[0].contextId, spaces);
        const keys = caller
            ? await this.repositoryFactory.createSpaceRepository().getKeys(caller.userId, caller.ownGroupIds,
                new Map(spaces.map(s => [s.id, s.keyVersion])))
            : [];
        return spaces.map(space => ({space, keys: keys.filter(k => k.spaceId === space.id), keyIsStale: SpaceService.isStale(space, groupEpochs)}));
    }
    
    /**
     * A space and the caller's role in it. A backend (no user) is no caller: it reads (served no keys) and deletes.
     */
    private async load(executor: Executor, id: types.space.SpaceId, acl: SpaceAcl, fresh = false) {
        // A read in a session is never one shared with a concurrent read (`withSingleFlightCache`), so a retry after
        // a lost version race does not see the same stale space again.
        const space = fresh
            ? await this.repositoryFactory.withTransaction(session => this.repositoryFactory.createSpaceRepository(session).get(id))
            : await this.repositoryFactory.createSpaceRepository().get(id);
        if (!space) {
            throw new AppException("SPACE_DOES_NOT_EXIST");
        }
        let caller: Caller&{role: types.cloud.ContainerRole}|undefined;
        await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, space.contextId, async user => {
            this.cloudAclChecker.verifyAccess(user.acl, acl, ["spaceId=" + space.id]);
            const {ownGroupIds, managedGroupIds} = await this.callerGroups(space.contextId, space, user.userId);
            const role = SpaceService.roleOf(space, user.userId, ownGroupIds, managedGroupIds);
            if (!role) {
                throw new AppException("ACCESS_DENIED");
            }
            caller = {userId: user.userId, pubKey: user.userPubKey, ownGroupIds, role};
        });
        return {space, caller};
    }
    
    async getSpace(executor: Executor, id: types.space.SpaceId): Promise<SpaceView> {
        const {space, caller} = await this.load(executor, id, "context/spaceGet");
        const [view] = await this.views([space], caller);
        return view;
    }
    
    /**
     * A page of the space's rungs, by the key version they sit at, every rung of a page's versions whole, with the
     * caller's own wraps (its user entry and its groups') of those versions that still have them. A backend (no
     * user) is served the rungs only.
     */
    async getKeyArchive(executor: Executor, model: SpaceGetKeyArchiveModel) {
        const {space, caller} = await this.load(executor, model.id, "context/spaceGetKeyArchive");
        const page = LadderArchive.versionPage(model.fromKeyVersion, model.toKeyVersion, space.keyVersion, model.limit ?? SpaceService.ARCHIVE_PAGE_VERSIONS);
        if (page.empty) {
            return {space, rungs: [], keys: [], nextKeyVersion: page.next};
        }
        const rows = SpaceService.ARCHIVE_PAGE_ROWS + 1;
        const repository = this.repositoryFactory.createSpaceRepository();
        const [rungs, keys] = await Promise.all([
            repository.getRungs(space.id, page.from, page.upTo, rows),
            caller ? repository.getKeyRange(space.id, caller.userId, caller.ownGroupIds, page.from, page.upTo, rows) : [],
        ]);
        return {space, ...SpaceService.capArchivePage(page.next, rungs, keys)};
    }
    
    async getStatements(executor: Executor, model: SpaceGetStatementsModel) {
        const {space} = await this.load(executor, model.id, "context/spaceGetStatements");
        return {space, statements: await this.repositoryFactory.createSpaceRepository().getStatements(model.id, model.fromSeq, model.limit)};
    }
    
    async listSpaces(executor: Executor, contextId: types.context.ContextId, listParams: types.core.ListModel, sortBy: keyof db.space.Space) {
        let caller: {userId: types.cloud.UserId, ownGroupIds: types.group.GroupId[]}|undefined;
        const context = await this.repositoryFactory.createContextRepository().get(contextId);
        if (!context) {
            throw new AppException("CONTEXT_DOES_NOT_EXIST");
        }
        await this.cloudAccessValidator.checkIfCanExecuteInContext(executor, context, async user => {
            this.cloudAclChecker.verifyAccess(user.acl, "context/spaceList", []);
            caller = {userId: user.userId, ownGroupIds: await this.getCallerGroupIds(contextId, user.userId)};
        });
        const page = await this.repositoryFactory.createSpaceRepository().getPage(contextId, listParams, sortBy,
            caller && {userId: caller.userId, groupIds: caller.ownGroupIds});
        return {list: await this.views(page.list, caller), count: page.count};
    }
    
    async createSpace(cloudUser: CloudUser, model: SpaceCreateModel) {
        const {user} = await this.cloudAccessValidator.getUserFromContext(cloudUser, model.contextId);
        this.cloudAclChecker.verifyAccess(user.acl, "context/spaceCreate", []);
        const {groups, users, groupEpochs} = await this.resolveRecipients(model.contextId, model.recipients);
        const {ownGroupIds, managedGroupIds} = await this.callerGroups(model.contextId, {groups}, user.userId);
        if (SpaceService.roleOf({groups, users}, user.userId, ownGroupIds, managedGroupIds) !== "manager") {
            throw new AppException("ACCESS_DENIED", "the creator has to be a manager of the space");
        }
        // An inheriting group's managers may all go, so the space needs a manager of its own.
        if (![...groups, ...users].some(r => r.role === "manager")) {
            throw new AppException("SPACE_LAST_MANAGER");
        }
        SpaceService.assertKeysCover(model.keys, model.recipients, 1, groupEpochs);
        const id = SpaceService.spaceId(model.contextId, model.resourceId);
        SpaceService.assertStatement(model.statement, {
            spaceId: id, contextId: model.contextId, op: "create", keyVersion: 1, after: {groups, users},
            caller: {userId: user.userId, pubKey: user.userPubKey, ownGroupIds},
        });
        const now = DateUtils.now();
        const space: db.space.Space = {
            id: id,
            clientResourceId: model.resourceId,
            contextId: model.contextId,
            creator: user.userId,
            createDate: now,
            lastModifier: user.userId,
            lastModificationDate: now,
            groups: groups,
            users: users,
            rules: {...SpaceService.DEFAULT_RULES, ...model.rules},
            keyId: model.keyId,
            keyVersion: 1,
            keysPrunedBelow: 0,
            seq: 1,
            statement: model.statement,
            publicMeta: model.publicMeta,
            publicMetaObject: FilterableMeta.copyOf(model.publicMeta),
            privateMeta: model.privateMeta,
            publicMetaVersion: 1,
            privateMetaVersion: 1,
            version: 1,
        };
        try {
            await this.repositoryFactory.withTransaction(async session => {
                await SpaceService.assertGroupFloors(this.repositoryFactory.createGroupRepository(session), space.groups);
                await this.repositoryFactory.createSpaceRepository(session).insert(space, model.keys);
            });
        }
        catch (err) {
            if (err instanceof DbDuplicateError) {
                throw new AppException("DUPLICATE_RESOURCE_ID");
            }
            throw err;
        }
        this.spaceNotificationService.sendCreatedSpace(space);
        return space;
    }
    
    async addRecipients(cloudUser: CloudUser, model: SpaceAddRecipientsModel) {
        // Each kind of recipient added takes its own rule; what can hand out the manager role (that role, or a
        // group that inherits its members' roles) takes changeRoles too.
        const {space, user} = await this.getForChange(cloudUser, model.id, "context/spaceAddRecipients",
            ...(model.recipients.some(r => "groupId" in r) ? ["addGroupRecipients" as const] : []),
            ...(model.recipients.some(r => "userId" in r) ? ["addUserRecipients" as const] : []),
            ...(model.recipients.some(r => SpaceService.grantsManager(r)) ? ["changeRoles" as const] : []));
        const {groups, users, groupEpochs} = await this.resolveRecipients(space.contextId, model.recipients);
        if (groups.some(g => space.groups.some(x => x.groupId === g.groupId)) || users.some(u => space.users.some(x => x.userId === u.userId))) {
            throw new AppException("INVALID_PARAMS", "a recipient is already in the space");
        }
        if (space.groups.length + space.users.length + model.recipients.length > SpaceService.MAX_RECIPIENTS) {
            throw new AppException("INVALID_PARAMS", `a space takes at most ${SpaceService.MAX_RECIPIENTS} recipients`);
        }
        // The current version only: a new recipient reaches the older ones down the rungs.
        SpaceService.assertKeysCover(model.keys, model.recipients, space.keyVersion, groupEpochs);
        const after = {groups: [...space.groups, ...groups], users: [...space.users, ...users]};
        SpaceService.assertStatement(model.statement, {
            spaceId: space.id, contextId: space.contextId, prior: space, op: "add", keyVersion: space.keyVersion, after, caller: user,
        });
        const changed = await this.write(space, user.userId, after, repository => repository.insertKeys(space.id, model.keys), model.statement);
        this.spaceNotificationService.sendUpdatedSpace(changed, "recipientsAdded");
        return changed;
    }
    
    /** Moves the space to a new key, leaving `model.groups` and `model.users` out of it. Leaving nobody out is a rotation. */
    async rotateKey(cloudUser: CloudUser, model: SpaceRemoveRecipientsModel, acl: "context/spaceRotateKey"|"context/spaceRemoveRecipients") {
        const removedGroups = model.groups || [];
        const removedUsers = model.users || [];
        const removing = acl === "context/spaceRemoveRecipients";
        const {space, user} = await this.getForChange(cloudUser, model.id, acl, removing ? "removeRecipients" : "rotateKey");
        // First: on a stale read "not a recipient" may only mean somebody removed it already.
        if (model.expectedKeyVersion !== space.keyVersion) {
            throw new AppException("SPACE_VERSION_MISMATCH");
        }
        if (removing && removedGroups.length + removedUsers.length === 0) {
            throw new AppException("INVALID_PARAMS", "nobody to remove");
        }
        if (removedGroups.some(id => !space.groups.some(g => g.groupId === id)) || removedUsers.some(id => !space.users.some(u => u.userId === id))) {
            throw new AppException("INVALID_PARAMS", "not a recipient of the space");
        }
        // Removing a manager, or a group that inherits roles, takes a manager's role away too.
        if (space.groups.some(g => SpaceService.grantsManager(g) && removedGroups.includes(g.groupId)) || space.users.some(u => u.role === "manager" && removedUsers.includes(u.userId))) {
            SpaceService.requireRules(space, user.role, "changeRoles");
        }
        const users = space.users.filter(u => !removedUsers.includes(u.userId));
        const staying = space.groups.filter(g => !removedGroups.includes(g.groupId));
        if (![...users, ...staying].some(r => r.role === "manager")) {
            throw new AppException("SPACE_LAST_MANAGER");
        }
        const heads = await this.repositoryFactory.createGroupRepository().getKeyHeads(space.contextId, staying.map(g => g.groupId));
        const groupEpochs = GroupRepository.epochsOf(heads);
        const keyVersion = space.keyVersion + 1;
        SpaceService.assertKeysCover(model.keys, [...staying, ...users], keyVersion, groupEpochs);
        SpaceService.assertRungs(model.rungs, keyVersion);
        // The new key is wrapped to each group's current epoch: `assertKeysCover` just held the entries to that.
        const groups = staying.map(g => ({...g, groupKeyVersion: heads.get(g.groupId)!.keyVersion, groupPubKey: heads.get(g.groupId)!.groupPubKey}));
        SpaceService.assertStatement(model.statement, {
            spaceId: space.id, contextId: space.contextId, prior: space, op: removing ? "remove" : "rotate", keyVersion, after: {groups, users},
            caller: user,
        });
        const prune = model.prune === true;
        const repairs = model.repairRungs ?? [];
        // What only a manager may add: the bridge cannot open a rung, so a non-manager rotating with garbage rungs
        // must not take the older wraps with it, nor fill a span with rungs; a manager could delete the space anyway.
        if (user.role !== "manager" && (prune || repairs.length > 0)) {
            throw new AppException("ACCESS_DENIED", "prune and repairRungs take a manager");
        }
        SpaceService.assertRepairs(repairs, keyVersion, model.rungs.length);
        // Every rotation adds a key version every later recipient needs a wrap of, so it is rate-limited
        // (`rotationBudget` says which budget this one spends). Only a rotation that landed is charged.
        const budget = new Reservations(this.rotationRateLimiter, "SPACE_ROTATION_RATE_LIMIT");
        const changed = await budget.unlessCommitted(async () => {
            await this.reserveRotation(budget, space.id, user.userId, SpaceService.rotationBudget(removing, staying, groupEpochs));
            const changes = {groups, users, keyId: model.keyId, keyVersion, ...(prune ? {keysPrunedBelow: keyVersion} : {})};
            return this.write(space, user.userId, changes, async repository => {
                // First, before anything is deleted: at most `MAX_RUNGS_PER_SPAN` per span, stored and repair together.
                const stored = await repository.countRungs(space.id, repairs);
                const full = repairs.find(r => (stored.get(r.atKeyVersion + "/" + r.targetKeyVersion) ?? 0) >= LadderMath.MAX_RUNGS_PER_SPAN);
                if (full) {
                    throw new AppException("SPACE_KEYS_INVALID", `span ${full.atKeyVersion}->${full.targetKeyVersion} holds ${LadderMath.MAX_RUNGS_PER_SPAN} rungs already`);
                }
                if (removing) {
                    await repository.deleteKeysOf(space.id, removedGroups, removedUsers);
                }
                // Only on request, from a manager whose Endpoint checked (and repaired) every rung since the last prune:
                // readers then reach the older versions down the rungs.
                // ponytail: one deleteMany in the rotation's transaction, up to MAX_RECIPIENTS wraps per version since
                // the last prune, a range the rotation rate limits bound (60 an hour per user and space). Upgrade path
                // if a long unpruned run makes it slow: delete in batches after the transaction, below `keysPrunedBelow`.
                if (prune) {
                    await repository.deleteKeysBelow(space.id, keyVersion);
                }
                await repository.insertKeys(space.id, model.keys);
                await repository.insertRungs(space.id, [...model.rungs, ...repairs], model.statement.seq);
            }, model.statement);
        });
        this.spaceNotificationService.sendUpdatedSpace(changed, removing ? "recipientsRemoved" : "keyRotated", removedUsers, removedGroups);
        return changed;
    }
    
    async updateMeta(cloudUser: CloudUser, model: SpaceUpdateMetaModel, plane: "publicMeta"|"privateMeta") {
        const {space, user} = await this.getForChange(cloudUser, model.id, plane === "publicMeta" ? "context/spaceUpdatePublicMeta" : "context/spaceUpdatePrivateMeta",
            plane === "publicMeta" ? "editPublicMeta" : "editPrivateMeta");
        const counter = plane === "publicMeta" ? "publicMetaVersion" : "privateMetaVersion";
        if (model.version !== space[counter]) {
            throw new AppException("SPACE_VERSION_MISMATCH");
        }
        // The queryable copy is rewritten with the plane it is taken from, so a renamed space answers to its new
        // name and a space that stops being JSON stops answering at all.
        const changes: Partial<db.space.Space> = plane === "publicMeta"
            ? {publicMeta: model.meta, publicMetaObject: FilterableMeta.copyOf(model.meta)}
            : {privateMeta: model.meta};
        const changed = await this.write(space, user.userId, {...changes, [counter]: space[counter] + 1});
        this.spaceNotificationService.sendUpdatedSpace(changed, "metaUpdated");
        return changed;
    }
    
    async deleteSpace(executor: Executor, id: types.space.SpaceId) {
        const {space, caller} = await this.load(executor, id, "context/spaceDelete");
        if (caller && caller.role !== "manager") {
            throw new AppException("ACCESS_DENIED");
        }
        await this.repositoryFactory.withTransaction(session => this.repositoryFactory.createSpaceRepository(session).delete(space));
        this.spaceNotificationService.sendDeletedSpace(space);
        return space;
    }
    
    /** The context is gone by now, so the backend is told under the solution it had. */
    async deleteSpacesByContext(contextId: types.context.ContextId, solution: types.cloud.SolutionId) {
        const repository = this.repositoryFactory.createSpaceRepository();
        for (const space of await repository.getByContext(contextId)) {
            // Each space whole or not at all, as `deleteSpace`; no tombstone, the context's go below.
            await this.repositoryFactory.withTransaction(session => this.repositoryFactory.createSpaceRepository(session).delete(space, false));
            this.spaceNotificationService.sendDeletedSpace(space, solution);
        }
        // Those of spaces deleted earlier one by one.
        await repository.deleteTombstonesOfContext(contextId);
    }
    
    /** A space, its recipient caller and the caller's role, after its rules allowed the change. */
    private async getForChange(cloudUser: CloudUser, id: types.space.SpaceId, acl: SpaceAcl, ...rules: (keyof types.cloud.SpaceRules)[]) {
        const {space, caller} = await this.load(cloudUser, id, acl);
        if (!caller) {
            throw new AppException("ACCESS_DENIED");
        }
        SpaceService.requireRules(space, caller.role, ...rules);
        return {space, user: caller};
    }
    
    /**
     * Roles and rules grant no key, so they are the bridge's state: nothing is signed and the key does not move. A
     * recipient needs the space's `rule`; the application's backend (a plain executor, which checked its API key
     * scope) needs nothing the space says; any other executor is refused. `change` computes the write from the space
     * as loaded (undefined: nothing to write), and runs again on a fresh read when a concurrent write moved the space.
     */
    private async changeBridgeState(executor: Executor, id: types.space.SpaceId, rule: "changeRoles"|"changeRules",
        change: (space: db.space.Space) => Partial<db.space.Space>|undefined) {
        const acl = rule === "changeRoles" ? "context/spaceSetRoles" : "context/spaceUpdateRules";
        for (let attempt = 1; ; attempt++) {
            const {space, caller} = await this.load(executor, id, acl, attempt > 1);
            if (caller) {
                SpaceService.requireRules(space, caller.role, rule);
            }
            else if (executor.type !== "plain") {
                throw new AppException("ACCESS_DENIED");
            }
            const changes = change(space);
            if (!changes) {
                return {space, changed: false};
            }
            try {
                return {space: await this.write(space, caller?.userId, changes), changed: true};
            }
            catch (e) {
                // Three attempts, then a concurrent write's mismatch is passed on.
                if (!AppException.is(e, "SPACE_VERSION_MISMATCH") || attempt === 3) {
                    throw e;
                }
            }
        }
    }
    
    /** Sets the role of recipients; one that changes nothing is done already (a retry after a lost reply). */
    async setRoles(executor: Executor, id: types.space.SpaceId, changes: types.cloud.SpaceRoleChange[]) {
        // Kept apart by kind, so a user's role stays a user's ("inherit" is a group's only) by its type.
        const groupRoles = new Map<types.group.GroupId, types.cloud.SpaceGroupRole>();
        const userRoles = new Map<types.cloud.UserId, types.cloud.ContainerRole>();
        for (const change of changes) {
            if ("groupId" in change) {
                groupRoles.set(change.groupId, change.role);
            }
            else {
                userRoles.set(change.userId, change.role);
            }
        }
        if (groupRoles.size + userRoles.size !== changes.length) {
            throw new AppException("INVALID_PARAMS", "a recipient is given twice");
        }
        const {space, changed} = await this.changeBridgeState(executor, id, "changeRoles", current => {
            if ([...groupRoles.keys()].some(groupId => !current.groups.some(g => g.groupId === groupId)) || [...userRoles.keys()].some(userId => !current.users.some(u => u.userId === userId))) {
                throw new AppException("INVALID_PARAMS", "not a recipient of the space");
            }
            const groups = current.groups.map(g => ({...g, role: groupRoles.get(g.groupId) ?? g.role}));
            const users = current.users.map(u => ({...u, role: userRoles.get(u.userId) ?? u.role}));
            if (groups.every((g, i) => g.role === current.groups[i].role) && users.every((u, i) => u.role === current.users[i].role)) {
                return undefined;
            }
            if (![...groups, ...users].some(r => r.role === "manager")) {
                throw new AppException("SPACE_LAST_MANAGER");
            }
            return {groups, users};
        });
        if (changed) {
            this.spaceNotificationService.sendUpdatedSpace(space, "rolesChanged");
        }
        return space;
    }
    
    /** Merges the named rules over the stored ones. */
    async updateRules(executor: Executor, id: types.space.SpaceId, rules: Partial<types.cloud.SpaceRules>) {
        if (Object.keys(rules).length === 0) {
            throw new AppException("INVALID_PARAMS", "no rule to change");
        }
        const {space} = await this.changeBridgeState(executor, id, "changeRules", current => ({rules: {...current.rules, ...rules}}));
        this.spaceNotificationService.sendUpdatedSpace(space, "rulesUpdated");
        return space;
    }
    
    /**
     * The document and its keys in one transaction, behind the compare-and-swap on the document's version. A group
     * floor is checked only with a statement: a role or rule change wraps no key anew. `modifier` is undefined for
     * the application's backend.
     */
    private async write(
        space: db.space.Space, modifier: types.cloud.UserId|undefined, changes: Partial<db.space.Space>,
        alsoInTransaction?: (repository: SpaceRepository) => Promise<void>, statement?: types.cloud.SpaceStatement,
    ) {
        const all = {...changes, ...(statement ? {seq: statement.seq, statement} : {}), ...(modifier ? {lastModifier: modifier} : {}), lastModificationDate: DateUtils.now()};
        await this.repositoryFactory.withTransaction(async session => {
            const repository = this.repositoryFactory.createSpaceRepository(session);
            if (!await repository.update(space, all)) {
                throw new AppException("SPACE_VERSION_MISMATCH");
            }
            if (changes.groups && statement) {
                await SpaceService.assertGroupFloors(this.repositoryFactory.createGroupRepository(session), changes.groups);
            }
            await alsoInTransaction?.(repository);
            if (statement) {
                await repository.insertStatement(statement);
            }
        });
        return {...space, ...all, version: space.version + 1};
    }
    
    /**
     * Reserves one unit of each of the caller's budgets of `kind` for the space — `maxSpaceRotationsPerMinute` a
     * minute and `maxSpaceRotationsPerHour` an hour, removals and rotations each their own, a stale re-key only the
     * per-minute one — into `budget`, whose `unlessCommitted` hands back what it took when one refuses.
     */
    private async reserveRotation(budget: Reservations, spaceId: types.space.SpaceId, userId: types.cloud.UserId, kind: "rotate"|"remove"|"stale") {
        const prefix = kind === "remove" ? "spaceRemove" : kind === "stale" ? "spaceRotateStale" : "spaceRotate";
        await budget.reserve(`${prefix}Burst|${spaceId}|${userId}`, this.config.maxSpaceRotationsPerMinute, DateUtils.minutes(1));
        if (kind !== "stale") {
            await budget.reserve(`${prefix}|${spaceId}|${userId}`, this.config.maxSpaceRotationsPerHour);
        }
    }
    
    /** Splits recipients into groups and users, after checking each exists in the context under the key given. */
    private async resolveRecipients(contextId: types.context.ContextId, recipients: types.cloud.SpaceRecipient[]) {
        if (new Set(recipients.map(r => SpaceService.recipientKey(r))).size !== recipients.length) {
            throw new AppException("INVALID_PARAMS", "a recipient is given twice");
        }
        const users = recipients.flatMap(r => "userId" in r ? [{userId: r.userId, pubKey: r.pubKey, role: r.role}] : []);
        const groupIds = recipients.flatMap(r => "groupId" in r ? [r.groupId] : []);
        const contextUsers = await this.repositoryFactory.createContextUserRepository().getUsers(contextId, users.map(u => u.userId));
        if (users.some(u => !contextUsers.some(c => c.userId === u.userId && c.userPubKey === u.pubKey))) {
            throw new AppException("USER_DOESNT_EXIST", "a recipient is not a user of the context under the given key");
        }
        const groupRepository = this.repositoryFactory.createGroupRepository();
        await groupRepository.checkGroupsExistence(contextId, groupIds);
        const heads = await groupRepository.getKeyHeads(contextId, groupIds);
        const groupEpochs = GroupRepository.epochsOf(heads);
        const groups = recipients.flatMap(r => "groupId" in r ? [{groupId: r.groupId, role: r.role, groupKeyVersion: heads.get(r.groupId)!.keyVersion, groupPubKey: heads.get(r.groupId)!.groupPubKey}] : []);
        return {groups, users, groupEpochs};
    }
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as types from "./";

export type InstanceId = string&{__instanceId: never};
export type SolutionId = string&{__solutionId: never};
export type SolutionName = string&{__solutionName: never};
export type UserId = string&{__userId: never};
export type ContextAcl = string&{__contextAcl: never};
export type AclFunctionName = string&{__aclFunctionName: never};
export type AclFunctionArgument = string&{__aclFunctionArgument: never};
export type AclFunctions = Record<AclFunctionName, AclFunctionArgument[]>;
export type AclGroupName = string&{__aclGroupName: never};
export type AclGroups =  Record<AclGroupName, AclFunctions>;
export type AppPubKey = types.core.EccPubKey;
export type UserPubKey = types.core.EccPubKey;
export type GroupPubKey = types.core.EccPubKey;

export interface GroupPubKeyAtEpoch {
    keyVersion: number;
    groupPubKey: GroupPubKey;
}
export type KnownKeyId = string&{__knownKeyId: never};
export type KnownKeyStatus = "login"|"logout";
export type ChannelSchemeOptions = Pick<ChannelScheme, "containerType"|"limitedBy"|"objectId">;
export type ChannelSchemeSelectors = "containerId"|"itemId"|"contextId"|"none";

export interface UserIdentity {
    id: UserId;
    pub: UserPubKey;
}
export interface ChannelScheme {
    subscriptionId: types.core.SubscriptionId;
    orgChannel: string;
    path: string;
    limitedBy: string;
    objectId: string;
    version: number;
    containerType?: string;
}

export interface KnownKeyStatusChange {
    action: KnownKeyStatus;
    timestamp: types.core.Timestamp;
}

export interface UserIdentityWithStatus {
    id: UserId;
    pub: UserPubKey;
    status: "active"|"inactive";
}

export interface UserIdentityWithStatusAndAction {
    id: UserId;
    pub: UserPubKey;
    status: "active"|"inactive";
    lastStatusChange: null|KnownKeyStatusChange;
}

export interface UserKeysEntry {
    user: UserId;
    keys: types.core.KeyEntry[];
}

export interface KeyEntrySet {
    user: UserId;
    keyId: types.core.KeyId;
    data: types.core.UserKeyData;
}

/** One container-key blob wrapped to a group's pubkey, tagged with the epoch it was wrapped at. */
export interface GroupKeyEntry {
    keyId: types.core.KeyId;
    data: types.core.UserKeyData;
    groupEpoch?: number;
}

/** Container key blobs distributed to a group grantee (the container key encrypted to the group's pubkey). */
export interface GroupKeysEntry {
    group: types.group.GroupId;
    keys: GroupKeyEntry[];
}

export interface GroupKeyEntrySet {
    group: types.group.GroupId;
    groupEpoch: number;  // required: the group epoch the CK was wrapped to; must equal the group's current keyVersion
    keyId: types.core.KeyId;
    data: types.core.UserKeyData;
}

// ── Hidden key tree ─────────────────────────────────────────────────────────────────────────────────────────
// Every `data` below is a ciphertext addressed to a key only clients hold. The bridge checks the shape only —
// integer arithmetic over node indices, see keytree/TreeMath.ts.

/**
 * Public half of one keyed tree node (see `TreeMath.isKeyed`).
 *
 * `publicKey` absent means the node is **blank**: a removal dropped its key because a departing member may know
 * it, and `generation` is kept so that whoever refills it continues from there. A keyed node
 * with no record at all has never been filled.
 */
export interface GroupTreeNode {
    nodeIndex: number;
    generation: number;
    publicKey?: types.core.EccPubKey;
    /** On a filled node: the `seq` of the commit statement that set this key — the statement that vouches for it.
     *  Part of the node hash. Absent on a blank node. */
    setBy?: number;
}

export type GroupTreeChildKind = "user"|"node";

/**
 * One edge: `wrap(sk_parent -> pk_child)`, letting a client that reached the child reach the parent.
 *
 * The parent is the child's lowest *filled* keyed ancestor — not necessarily its structural parent — so every
 * member and every filled node has exactly one incoming edge. `isGrantEdge` marks the single edge joining the grant keypair to the tree root. That indirection is what
 * keeps tree growth from advancing the epoch.
 */
export interface GroupTreeEdge {
    isGrantEdge?: boolean;
    /** Absent on the grant edge, whose "parent" is the grant keypair rather than a node. */
    parentIndex?: number;
    /** Node generation for an ordinary edge; the epoch (keyVersion) for the grant edge. */
    parentGeneration: number;
    childKind: GroupTreeChildKind;
    childIndex?: number;
    childGeneration?: number;
    childUserId?: UserId;
    data: types.core.UserKeyData;
}

/**
 * A removal expressed as what it changes, `O(log n)` nodes.
 *
 * A removal re-keys **only the remover's own keyed path**. Everything a departing member may know — its path,
 * every node it set, and every ancestor of those — is blanked, not re-keyed: a key minted for somebody else's
 * subtree is one more key that the departing member's knowledge could reach. The bridge derives the blanked set
 * itself from the stored records and the statements that set them; the client sends only what it minted.
 *
 * Every refreshed node states the generation it was read at. That precondition is what makes the delta safe: a
 * transition computed against a state that has since moved is refused rather than applied to a base it never
 * saw, and a replayed transition is a no-op instead of a second refresh.
 */
export interface GroupTreeTransition {
    /** The epoch the client planned against; must still be the group's current one. */
    baseKeyVersion: number;
    /** Seats being blanked — each removed member must hold one. A batch blanks them all in one epoch. */
    blankedPositions: number[];
    /** The remover's keyed path, each node with the generation it was read at. */
    refreshedNodes: GroupTreeRefreshedNode[];
    /** Edges to install: the ones out of the refreshed nodes, plus the grant edge at the new epoch. */
    edges: GroupTreeEdge[];
}

export interface GroupTreeRefreshedNode {
    nodeIndex: number;
    /** Generation this node had when the client read it — the precondition. Absent when the node has no record
     *  yet (never filled). */
    fromGeneration?: number;
    /** `fromGeneration + 1`, or 0 for a node with no record. */
    generation: number;
    /** Must differ from the key it replaces: a bumped generation with the old key revokes nothing. */
    publicKey: types.core.EccPubKey;
}

/** An addition expressed as a delta: the adder's and the newcomers' keyed paths re-keyed by the adder, at the
 *  same epoch. */
export interface GroupTreeAdditionTransition {
    /** The epoch the client planned against; must still be the group's current one, and does not advance. */
    baseKeyVersion: number;
    /** Seats being taken, one per newcomer and index-aligned with them: a blank, or the next position when the
     *  tree grows. Appends must be contiguous — a skipped seat is one nothing can reuse. */
    positions: number[];
    /** Every node the adder sets: the newcomers' keyed paths ascending where they leave the adder's, then the
     *  adder's keyed path bottom-up, in the geometry seating every newcomer produces. */
    seatedNodes: GroupTreeSeatedNode[];
    /** Edges to install: the ones out of the seated nodes, plus the grant edge re-issued to the new root. */
    edges: GroupTreeEdge[];
}

/** Same rules as `GroupTreeRefreshedNode`; kept as its own name because it is the addition's wire type. */
export type GroupTreeSeatedNode = GroupTreeRefreshedNode;

/**
 * A member re-keying its own keyed path, nothing else: no seat, no epoch and no roster moves. This is how the
 * blanks a removal leaves behind get filled again, and nodes set from outside their subtree (by a creator or an
 * adder) taken over, by somebody entitled to know those keys.
 */
export interface GroupTreeSelfUpdateTransition {
    /** The epoch the client planned against; must still be the group's current one, and does not advance. */
    baseKeyVersion: number;
    /** The caller's keyed path, each node with the generation it was read at. */
    refreshedNodes: GroupTreeRefreshedNode[];
    /** Edges out of the refreshed nodes, plus the grant edge re-wrapped at the unchanged epoch. */
    edges: GroupTreeEdge[];
}

/**
 * `reseat` is a removal that keeps its subjects seated and on the roster (`removed`: who was reseated). Roles and
 * rules are not signed: they grant no key, so they are the bridge's state (`groupSetRoles`, `groupUpdatePolicy`).
 */
export type GroupTreeCommitOp = "create"|"add"|"remove"|"selfUpdate"|"rotate"|"reseat";

/** One node a commit re-keyed, as the committer signed it. */
export interface GroupTreeCommitPathEntry {
    nodeIndex: number;
    generation: number;
    publicKey: types.core.EccPubKey;
    /** Hex `CH` of the node in the tree after the commit: pins the subtree the key was minted over. */
    subtreeHash: string;
}

/**
 * A commit statement: what the tree, the roster and the grant key look like **after** one tree commit, signed by
 * the member who made it with its long-term key. A client checks the latest one against what it is served, and the
 * statement named by a node's `setBy` to know which member vouched for that node's key — so a bridge that swaps a
 * public key, seats an outsider or replays an old state has nothing it can sign. Encoding and hashes:
 * `keytree/CommitStatement.ts`, `keytree/TreeHash.ts`.
 */
export interface GroupTreeCommitStatement {
    /** 1 at creation, then exactly one more for every tree commit of the group, rotations included. */
    seq: number;
    /** Hex SHA-256 of the statement at `seq - 1` (its signed bytes and signature), "" at seq 1: chains the history. */
    prevDigest: string;
    op: GroupTreeCommitOp;
    /** The group's id; at creation, which happens before the bridge assigns one, the client's `resourceId`. */
    groupId: string;
    treeVersion: number;
    /** Client time in milliseconds. */
    date: number;
    keyVersion: number;
    groupPubKey: GroupPubKey;
    rosterVersion: number;
    /** Hex SHA-256 of the members after the commit (`TreeHash.rosterHash`): who, not in which role. */
    rosterHash: string;
    /** Hex SHA-256 of the tree after the commit. */
    treeHash: string;
    committer: UserId;
    /** The committer's context public key when it signed — what the signature verifies against. */
    committerPubKey: UserPubKey;
    committerSeat: number;
    /** Every node the commit set, as submitted: off-path fills ascending, then the committer's path bottom-up. */
    path: GroupTreeCommitPathEntry[];
    /** Who an `add` seated, sorted. */
    added: UserId[];
    /** Who a `remove` removed or a `reseat` reseated, sorted. */
    removed: UserId[];
    /** Base64 compact ECDSA (65 bytes) over SHA-256 of the signed bytes. */
    signature: types.core.EccSignature;
}

/** Complete public tree state of a group. `leafAssignment` uses "" for a blank left by a removal. */
export interface GroupTreeState {
    numLeaves: number;
    leafAssignment: UserId[];
    nodes: GroupTreeNode[];
    edges: GroupTreeEdge[];
}

// ── Epoch Ladder ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * One rung as a client submits it: `wrap(sk_targetKeyVersion -> pk_atKeyVersion)`.
 *
 * `targetKeyVersion < atKeyVersion` always — an upward rung would hand a removed member a key from after their
 * removal. Enforced on every write. Every rung is sealed to the grant key of `atKeyVersion`: there is no other
 * kind of recipient, so an era-crossing link sealed to somebody's own key cannot pass as the unit rung.
 */
export interface GroupArchiveRungSubmission {
    atKeyVersion: number;
    targetKeyVersion: number;
    data: types.core.UserKeyData;
}

/**
 * One rung as the bridge serves it: the submission plus who stored it. `author` is set by the bridge to the caller
 * of the operation that stored the rung (a commit or `groupRepairRung`), never taken from the client. It is the
 * bridge's word, so clients use it as a label only; blame comes from the signed statement that opened the epoch.
 * Rows stored before the field was server-set may lack it.
 */
export interface GroupArchiveRung extends GroupArchiveRungSubmission {
    author?: UserId;
}

/** Role a group grantee holds in a container. */
export type ContainerRole = "user"|"manager";

/**
 * Who may read a group's identity key, roster and statements beside its members. "context" exposes the whole signed
 * membership history (past members, removals, their dates) through `groupGetTreeCommits`; narrowing it later does
 * not retract what was already read.
 */
export type GroupVisibility = "members"|"context";

/** A group granted access to a container, with the role it holds there. */
export interface GroupGrant {
    groupId: types.group.GroupId;
    role: ContainerRole;
}

/**
 * Role a recipient group holds in a space. "inherit" gives each member of the group the role they hold in the group:
 * a manager of the group is a manager of the space, any other member a user. Whoever may change roles in the group
 * then decides who manages the space through it, so adding a group that inherits, making one inherit and removing
 * one take the space's `changeRoles` rule. An inheriting group does not count as the space's manager: the space
 * keeps at least one recipient whose role is "manager" itself.
 */
export type SpaceGroupRole = ContainerRole|"inherit";

/** Who a space's key is wrapped for: a group (its members reach it through the group's key) or one user. */
export type SpaceRecipient = ({groupId: types.group.GroupId; role: SpaceGroupRole})|({userId: UserId; pubKey: UserPubKey; role: ContainerRole});

export type SpaceStatementOp = "create"|"add"|"remove"|"rotate";

/** A recipient group as a space statement names it: the group epoch (and key) the space wraps to. */
export interface SpaceStatementGroup {
    groupId: types.group.GroupId;
    groupKeyVersion: number;
    groupPubKey: GroupPubKey;
}

/** A recipient user as a space statement names it. */
export interface SpaceStatementUser {
    userId: UserId;
    pubKey: UserPubKey;
}

/** A recipient group as the bridge stores and serves it: as signed, plus its role. */
export type SpaceRosterGroup = SpaceStatementGroup&{role: SpaceGroupRole};

/** A recipient user as the bridge stores and serves it: as signed, plus its role. */
export type SpaceRosterUser = SpaceStatementUser&{role: ContainerRole};

/** A role change of one recipient of a space, addressed as `SpaceRecipient` addresses it (a user without its key). */
export type SpaceRoleChange = ({groupId: types.group.GroupId; role: SpaceGroupRole})|({userId: UserId; role: ContainerRole});

/**
 * A space's rules: who of its recipients may do what. `members` is any recipient, directly or through a recipient
 * group; `managers` a recipient whose role, its own or a group's it acts through, is manager; `nobody` nobody,
 * managers included. Deleting the space is a manager's, with no rule; creating it is not gated by them (the creator
 * picks the first recipients).
 */
export interface SpaceRules {
    /** Who may add recipient groups (a manager group also needs `changeRoles`) */
    addGroupRecipients: GroupRuleWho;
    /** Who may add recipient users (a manager also needs `changeRoles`) */
    addUserRecipients: GroupRuleWho;
    /** Who may remove recipients (a manager also needs `changeRoles`) */
    removeRecipients: GroupRuleWho;
    /** Who may change recipients' roles */
    changeRoles: GroupRuleWho;
    /** Who may change these rules */
    changeRules: GroupRuleWho;
    /** Who may move the space to a new key without removing anybody; never `nobody`, so a stale key stays rotatable */
    rotateKey: "managers"|"members";
    /** Who may rewrite the public metadata */
    editPublicMeta: GroupRuleWho;
    /** Who may rewrite the private metadata */
    editPrivateMeta: GroupRuleWho;
}

/**
 * One signed entry of a space's history. It names what the change does to the recipients as deltas, and binds
 * the whole roster after it by `rosterHash`. Every id appears at most once across a statement's group lists and
 * once across its user lists. See `SpaceStatement` (the service) for the bytes; the hashes and digests are
 * lowercase hex.
 */
export interface SpaceStatement {
    spaceId: types.space.SpaceId;
    contextId: types.context.ContextId;
    /** From 1, without gaps. */
    seq: number;
    /** Digest of the statement at `seq - 1`, "" at seq 1. */
    prevDigest: string;
    op: SpaceStatementOp;
    /** The author's clock, ms. */
    date: number;
    /** The space's key version after the change. */
    keyVersion: number;
    /** The author's commitment to the key at `keyVersion`: 32 bytes the bridge does not interpret. */
    keyCommit: string;
    /** Recipients this statement adds: everyone at seq 1, only these on an `add`, none otherwise. */
    addedGroups: SpaceStatementGroup[];
    addedUsers: SpaceStatementUser[];
    /** Recipients this statement removes: only on a `remove`. */
    removedGroups: types.group.GroupId[];
    removedUsers: UserId[];
    /** Recipient groups whose key the space now wraps to a newer epoch, role unchanged: on a `remove` or `rotate`. */
    refreshedGroups: SpaceStatementGroup[];
    /** SHA-256 of the whole roster after the statement (`SpaceStatement.rosterHash`). */
    rosterHash: string;
    signer: UserId;
    signerPubKey: UserPubKey;
    /** "" when the author acts as a user the space names, else the recipient group it acts through. */
    via: types.group.GroupId|"";
    signature: types.core.Base64;
    /** By the key of the group `via`, at the epoch the space held it at before this statement; "" without `via`. */
    viaSignature: types.core.Base64|"";
}

/**
 * One version of a space's key wrapped for one recipient. `data` and `signature` are the client's: the bridge
 * stores them and checks only that every recipient has an entry, and that a group's entry names the epoch the
 * group is at.
 */
export interface SpaceKeyEntry {
    keyVersion: number;
    recipient: {groupId: types.group.GroupId; groupKeyVersion: number}|{userId: UserId};
    data: types.core.Base64;
    signature: types.core.Base64;
}

/**
 * One rung of a space's key ladder: key version `targetKeyVersion` sealed under key version `atKeyVersion`, as
 * base64 `iv || ciphertext || tag` of AES-256-GCM. A rotation to version v publishes exactly the rungs of
 * `LadderMath.rungSpansFor(v, 1)`: the unit rung v -> v-1 and the aligned skips. Not signed: a reader checks every
 * key it derives against the `keyCommit` of the space's signed history, so a forged rung only fails that check.
 */
export interface SpaceRung {
    atKeyVersion: number;
    targetKeyVersion: number;
    data: types.core.Base64;
}

/** Group grantees passed to a container repository on create/update (Phase 2 group-as-member). */
export interface ContainerGrantees {
    groups?: GroupGrant[];
    groupKeys?: GroupKeysEntry[];
}

export interface Event<T extends string, C extends string, D> {
    type: T;
    channel: C;
    data: D;
    timestamp: types.core.Timestamp;
}

export interface ContainerWithoutItemPolicy extends ItemPolicy {
    /** Determines who can get a container */
    get?: PolicyEntry;
    /** Determines who can list containers created by themselves */
    listMy?: PolicyEntry;
    /** Determines who can list all containers */
    listAll?: PolicyEntry;
    /** Determines who can create a container */
    create?: PolicyEntry;
    /** Determines who can update a container */
    update?: PolicyEntry;
    /** Determines who can update a container */
    delete?: PolicyEntry;
    /** Determines who can rotate container keys */
    rotateKeys?: PolicyEntry;
    /** Determines who can update policy */
    updatePolicy?: PolicyEntry;
    /** Determines whether the creator has to be added to the list of managers */
    creatorHasToBeManager?: PolicyBooleanEntry;
    /** Determines whether the updater can be removed from the list of managers */
    updaterCanBeRemovedFromManagers?: PolicyBooleanEntry;
    /** Determines whether the owner can be removed from the list of managers */
    ownerCanBeRemovedFromManagers?: PolicyBooleanEntry;
    /** Determines whether the policy can be overwritten in container */
    canOverwriteContextPolicy?: PolicyBooleanEntry;
    /** Determines who can send custom notifications */
    sendCustomNotification?: PolicyEntry;
    /** When "yes", item writes are refused while a grantee group's epoch is ahead of the container's key, so
     *  clients must re-key before writing. Advisory: the bridge does not re-key anything itself. */
    forwardSecrecy?: PolicyBooleanEntry;
    /** Names the algorithm set used for data in this container. Fixed when the container is created; an update
     *  that would change it is refused. Not settable on a context policy. */
    cryptoSuite?: CryptoSuiteName;
}

/**
 * The name of an algorithm set, e.g. "aes256gcm-sha256".
 *
 * Opaque to the bridge, deliberately: it is stored, handed back and compared for equality, never interpreted, so
 * clients can agree on a new suite without the bridge learning about it.
 *
 * @doctype string
 */
export type CryptoSuiteName = string&{__cryptoSuiteName: never};

export interface ContainerPolicy extends ContainerWithoutItemPolicy {
    /** Item policy */
    item?: ItemPolicy;
}

export interface ContextInnerPolicy {
    /** Determines who can list users of this context */
    listUsers?: PolicyEntry;
    /** Determines who can send custom notifications */
    sendCustomNotification?: PolicyEntry;
    /** Names the key algorithm every user identity in this context is made of, e.g. "ed25519x25519".
     *  A user whose key names another algorithm is refused at `addUserToContext`, and an update that would
     *  change this is refused. Left unset, the context takes the algorithm of the users it already has, so
     *  the first user added settles it either way. */
    keyAlgorithm?: KeyAlgorithmName;
}

/**
 * The name of a key algorithm, as `VerifyKey` spells it — e.g. "secp256k1", "ed25519x25519mlkem768".
 *
 * Unlike {@link CryptoSuiteName} this is **not** opaque to the bridge, and that is the point: the bridge
 * reads the same name off a public key's tag, so a context can be held to one algorithm without the bridge
 * being told anything a key does not already say about itself.
 *
 * @doctype string
 */
export type KeyAlgorithmName = string&{__keyAlgorithmName: never};

/** Who of a group's members a rule lets act. */
export type GroupRuleWho = "managers"|"members"|"nobody";

/**
 * A group's own rules, one responsibility each. A group is created with all eight (or the defaults); an update
 * names any of them and is merged over the stored ones. Anything unknown or outside these values is refused. An
 * operation needs every rule whose responsibility it touches, checked against the rules as they stand before it.
 *
 * Fixed besides them: any member re-keys its own path (`groupSelfUpdate`) and rotates the group key (rate-limited
 * per member); only a manager deletes the group; nobody removes themselves; a group that has managers keeps at
 * least one; the creator holds no privilege.
 */
export interface GroupRules {
    /** Who may add someone to the group (a manager also needs `changeRoles`) */
    addMembers: GroupRuleWho;
    /** Who may remove someone from the group (a manager also needs `changeRoles`) */
    removeMembers: GroupRuleWho;
    /** Who may replace a member's key (`groupReseat`) */
    replaceMemberKeys: GroupRuleWho;
    /** Who may grant or revoke the manager role */
    changeRoles: GroupRuleWho;
    /** Who may change these rules */
    changeRules: GroupRuleWho;
    /** Who may change who beside the members sees the group (`groupSetVisibility`) */
    changeVisibility: GroupRuleWho;
    /** Who may rewrite the public metadata */
    editPublicMeta: GroupRuleWho;
    /** Who may rewrite the private metadata */
    editPrivateMeta: GroupRuleWho;
}

/** @doctype string */
export type PolicyEntry = "inherit"|"yes"|"no"|"default"|"none"|"all"|"user"|"owner"|"manager"|"itemOwner"|"itemOwner&user"|"itemOwner&user,manager"|"owner&user"|"manager&owner"|"itemOwner,manager"|"itemOwner,owner"|"itemOwner,manager,owner"|"manager,owner"|(string&{__policyEntry: never});
export type PolicyBooleanEntry = "inherit"|"default"|"yes"|"no";

export interface ItemPolicy {
    /** Determines who can get an item */
    get?: PolicyEntry;
    /** Determines who can list items created by themselves */
    listMy?: PolicyEntry;
    /** Determines who can list all items */
    listAll?: PolicyEntry;
    /** Determines who can create an item */
    create?: PolicyEntry;
    /** Determines who can update an item */
    update?: PolicyEntry;
    /** Determines who can update an item */
    delete?: PolicyEntry;
}

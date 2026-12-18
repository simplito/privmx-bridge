/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as AdvValidator from "adv-validator";
import Validator = AdvValidator.Types.Validator;
import ObjectValidator = AdvValidator.Types.ObjectValidator;
import { canonicalPublicKeyFromBase58, publicVerifyKeyFromBase58 } from "../utils/crypto/VerifyKey";
import * as types from "../types";
import { StringChecker } from "../utils/StringChecker";
import * as ByteBuffer from "bytebuffer";
import { Crypto } from "../utils/crypto/Crypto";
import { TreeMath } from "../service/cloud/keytree/TreeMath";
import { CommitStatement } from "../service/cloud/keytree/CommitStatement";
import { SpaceService } from "../service/cloud/SpaceService";

export interface CustomValidatorWithLength extends AdvValidator.Types.CustomValidator, AdvValidator.Types.WithLengthValidator {
}

export class TypesValidator {
    
    /** What a client may store in a space's metadata plane, counted as the bytes it encoded (base64 decoded). */
    static readonly SPACE_META_MAX_BYTES = 64 * 1024;
    /**
     * What the private plane's envelope may add on top: the Endpoint seals it in a space envelope (version, key
     * ids, IV, tag and binding), well under 1 KiB; 4 KiB leaves room for its format to grow.
     */
    static readonly SPACE_META_ENVELOPE_BYTES = 4 * 1024;
    
    /** The largest group the protocol accepts. Every group-shaped limit derives from this one number. */
    static readonly MAX_GROUP_MEMBERS = 16384;
    
    /**
     * Members one `groupAddMembers`/`groupRemoveMembers` call may name.
     *
     * Deliberately far below `MAX_GROUP_MEMBERS`: the delta a batch carries grows with it, and so does the
     * validator's work, so an unbounded batch is a request-size and CPU lever a member could pull. 128 covers
     * "onboard a team" and "clear out a department" while keeping the payload in the hundreds of kilobytes.
     */
    static readonly MAX_GROUP_BATCH = 128;
    
    builder: AdvValidator.ValidatorBuilder;
    checker: AdvValidator.ValidatorChecker;
    
    byteBuffer: CustomValidatorWithLength;
    eccPub: Validator;
    /** The canonical public key: one string per key. Use it for every public key the Bridge compares as a string. */
    eccPubCanonical: Validator;
    base64: CustomValidatorWithLength;
    bi10: Validator;
    bi16: Validator;
    intNonNegative: Validator;
    username: Validator;
    loginProperty: Validator;
    loginProperties: ObjectValidator;
    requestId: Validator;
    keyId: Validator;
    userKeyData: Validator;
    eccSignature: Validator;
    timestampStr: Validator;
    timestamp: Validator;
    nonce: Validator;
    deviceId: Validator;
    ip: Validator;
    sessionId: Validator;
    userAgent: Validator;
    userAgentOpt: Validator;
    id: Validator;
    bufferReadRange: Validator;
    cloudInstanceId: Validator;
    cloudContextId: Validator;
    cloudSolutionId: Validator;
    cloudSolutionName: Validator;
    cloudUserId: Validator;
    cloudUserPubKey: Validator;
    threadId: Validator;
    threadMessageId: Validator;
    threadData: Validator;
    threadMessageData: Validator;
    cloudKeyEntrySet: Validator;
    groupId: Validator;
    groupData: Validator;
    /** A space's public metadata: at most `SPACE_META_MAX_BYTES` decoded, so a page of spaces stays a few megabytes. */
    spacePublicMeta: Validator;
    /** A space's private metadata: `SPACE_META_MAX_BYTES` plus `SPACE_META_ENVELOPE_BYTES` for the envelope it is
     *  sealed in, decoded. */
    spacePrivateMeta: Validator;
    groupPubKey: Validator;
    groupTreeNode: Validator;
    groupTreeEdge: Validator;
    groupTreeState: Validator;
    groupTreeRefreshedNode: Validator;
    groupTreeTransition: Validator;
    groupTreeAdditionTransition: Validator;
    groupTreeSelfUpdateTransition: Validator;
    groupTreeCommitStatement: ObjectValidator;
    groupRules: ObjectValidator;
    groupRulesUpdate: ObjectValidator;
    spaceRules: ObjectValidator;
    /** `spaceSetRoles` and the backend's `space/changeRoles`: recipients addressed as `spaceAddRecipients` does, without a user's key. */
    spaceRoleChanges: Validator;
    groupArchiveRung: Validator;
    /** A space rung (`types.cloud.SpaceRung`): one sealed 32-byte key, `iv(12) || ciphertext(32) || tag(16)`, so
     *  exactly 60 bytes decoded; anything else is no rung a reader could open, only storage spent. */
    spaceRung: Validator;
    groupGrant: Validator;
    cloudGroupKeyEntrySet: Validator;
    cloudGroupKeyEntrySetForNewGroup: Validator;
    storeId: Validator;
    storeData: Validator;
    storeFileId: Validator;
    storeFileMeta: Validator;
    storeFileOperations: Validator;
    listModel: ObjectValidator;
    inboxId: Validator;
    inboxData: Validator;
    streamRoomId: Validator;
    streamRoomData: Validator;
    unknown32Kb: Validator;
    itemPayload: Validator;
    unknown1Mb: Validator;
    resourceType: Validator;
    optResourceType: Validator;
    contextAcl: Validator;
    apiKeyId: Validator;
    apiKeyName: Validator;
    apiKeySecret: Validator;
    apiAccessToken: Validator;
    apiRefreshToken: Validator;
    apiScope: Validator;
    contextName: Validator;
    contextDescription: Validator;
    contextScope: Validator;
    ed25519PemPublicKey: Validator;
    contextPolicy: Validator;
    containerPolicy: Validator;
    containerWithoutItemPolicy: Validator;
    itemPolicy: Validator;
    sortOrder: Validator;
    limit: Validator;
    plainApiWsChannelName: Validator;
    dbQuery: Validator;
    queryPropertiesMap: Validator;
    queryProperty: Validator;
    queryValue: Validator;
    objectId: Validator;
    wsChannelName: Validator;
    subscriptionId: Validator;
    kvdbId: Validator;
    kvdbData: Validator;
    kvdbEntryKey: Validator;
    uuidv4: Validator;
    /** A random uuid v4, as every container takes, or the 64 hex digits of a digest: a group or space whose id has to
     *  follow from something the application already has (the entity it belongs to) names itself by a hash of it. */
    derivableResourceId: Validator;
    /** 32 bytes as lowercase hex: a SHA-256 digest. */
    sha256Hex: Validator;
    /** A statement's link to the one before: `sha256Hex`, or "" at seq 1. */
    prevDigest: Validator;
    groupVisibility: Validator;
    containerRole: Validator;
    spaceGroupRole: Validator;
    /** `groupSetRoles` and the backend's `group/changeRoles`: at least one member, each with the role it ends in. */
    groupRoleChanges: Validator;
    spaceId: Validator;
    stringOrNull: Validator;
    numberOrNull: Validator;
    containerAccessScope: Validator;
    optionalContainerAccessScope: Validator;
    streamId: Validator;
    
    constructor() {
        this.builder = new AdvValidator.ValidatorBuilder();
        this.checker = new AdvValidator.ValidatorChecker();
        
        this.byteBuffer = this.builder.createCustom((value, validator, checker) => {
            if (value instanceof ByteBuffer) {
                value = value.toBuffer();
            }
            if (!Buffer.isBuffer(value)) {
                throw new Error("Expected buffer");
            }
            checker.validateLength(value.length, validator as AdvValidator.Types.WithLengthValidator);
        });
        this.eccPub = this.builder.createCustom(value => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            // Any algorithm the bridge can verify a signature with, not secp256k1 alone. The check stays
            // rather than being dropped for agility's sake: a key is matched by its encoding
            // (`userPubKeyExists` is a string lookup), so a truncated or mistyped one has to fail here and
            // not later, as a container nobody can open.
            if (publicVerifyKeyFromBase58(value as types.core.EccPubKey) === null) {
                throw new Error("Expected Ecc public key");
            }
            return;
        });
        this.eccPubCanonical = this.builder.createCustom(value => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            // One string per key: `NODE_NOT_NEW` and the grant-key reuse check compare keys as strings, so a
            // key spelled a second way would pass for one nobody had seen. Tagged like every other key — the
            // bridge never verifies with these, but a group whose keys cannot name their own algorithm is a
            // group that can never leave secp256k1, which is the one thing this is all for.
            if (canonicalPublicKeyFromBase58(value as types.core.EccPubKey) === null) {
                throw new Error("Expected a canonical tagged public key");
            }
        });
        this.base64 = this.builder.createCustom((value, validator, checker) => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            const base64Info = StringChecker.getBase64Info(value);
            if (!base64Info.valid) {
                throw new Error("Expected base64");
            }
            checker.validateLength(base64Info.length, validator as AdvValidator.Types.WithLengthValidator);
        });
        this.bi16 = this.builder.createCustom((value) => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            if (!StringChecker.isStringHex(value)) {
                throw new Error("Expected BigInteger from hex");
            }
        });
        this.bi10 = this.builder.createCustom((value) => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            if (!StringChecker.isStringDigit(value)) {
                throw new Error("Expected BigInteger from decimal");
            }
        });
        this.intNonNegative = this.builder.min(this.builder.int, 0);
        const usernameRegex = /^[a-z0-9]+([._-]?[a-z0-9]+)*$/;
        this.username = this.builder.extends(this.builder.error(this.builder.rangeLength(this.builder.string, 3, 50), "INVALID_USERNAME"), {custom: (s: string) => usernameRegex.test(s)});
        this.id = this.builder.rangeLength(this.builder.string, 1, 60);
        
        // A signature's length follows the signing algorithm, and this validator sees the signature
        // before the key that made it: 65 for compact ECDSA (secp256k1), 64 for Ed25519. Bounded
        // rather than exact — `verifySignature` still checks the length the key's own algorithm
        // requires, so a signature of the wrong shape for its key is refused there.
        this.eccSignature = this.builder.error(this.builder.rangeLength(this.base64, 64, 65), "INVALID_SIGNATURE");
        
        this.timestampStr = this.builder.error(this.bi10, "INVALID_TIMESTAMP");
        this.timestamp = this.builder.error(this.builder.int, "INVALID_TIMESTAMP");
        this.nonce = this.builder.error(this.builder.rangeLength(this.builder.string, 32, 64), "INVALID_NONCE");
        this.deviceId = this.builder.maxLength(this.builder.string, 150);
        this.ip = this.builder.maxLength(this.builder.string, 150);
        this.sessionId = this.builder.maxLength(this.builder.string, 150);
        this.userAgent = this.builder.maxLength(this.builder.string, 1024);
        this.userAgentOpt = this.builder.nullableOptional(this.userAgent);
        // Container data and wrapped keys. 4 KB was ample while an identity was a 33-byte point; a
        // post-quantum one is 1248 bytes, and these fields carry them several times over — the author's
        // key in each integrity object, and a wrapped container key that now also carries a 1088-byte
        // ML-KEM ciphertext per recipient. A three-member thread overran 4 KB outright.
        //
        // This is a sanity bound, not a security one: the server never reads inside these blobs. It is
        // here so that a malformed or hostile request fails early instead of becoming a document nobody
        // can use, which is why it is raised rather than removed.
        this.unknown32Kb = this.builder.createCustom(value => {
            const size = this.getValueSize(value, "<root>");
            const maxSize = 32768;
            if (size > maxSize) {
                throw new Error("Invalid length! Expected max " + maxSize + ", get " + size);
            }
        });
        // The per-item counterpart of the bound above, and it pays the same post-quantum cost: every item
        // envelope spells out two public keys — the author's, and the creator's inside the integrity
        // object — so a post-quantum identity costs about 3.4 KB before any content, against roughly 100
        // bytes for secp256k1.
        //
        // At 16 KB that left a post-quantum client about 90 bytes of margin on a maximum-size message,
        // which the next format change spends: making the integrity object's checksums follow the
        // container's suite (SHA-512 instead of SHA-256) overran it by 96 bytes. The budget here is
        // therefore 16 KB of content plus room for a post-quantum envelope, not a round number.
        this.itemPayload = this.builder.createCustom(value => {
            const size = this.getValueSize(value, "<root>");
            const maxSize = 24576;
            if (size > maxSize) {
                throw new Error("Invalid length! Expected max " + maxSize + ", get " + size);
            }
        });
        this.unknown1Mb = this.builder.createCustom(value => {
            const size = this.getValueSize(value, "<root>");
            const maxSize = 1024 * 1024;
            if (size > maxSize) {
                throw new Error("Invalid length! Expected max " + maxSize + ", get " + size);
            }
        });
        this.loginProperty = this.builder.optional(this.builder.maxLength(this.builder.string, 150));
        this.loginProperties = this.builder.createObject({
            appVersion: this.loginProperty,
            sysVersion: this.loginProperty,
            deviceId: this.builder.optional(this.deviceId),
            deviceName: this.builder.optional(this.loginProperty),
            osName: this.builder.optional(this.loginProperty),
            deviceToken: this.loginProperty,
            unregisteredSession: this.builder.optional(this.builder.maxLength(this.builder.string, 1024)),
        });
        
        this.keyId = this.builder.rangeLength(this.builder.string, 1, 128);
        this.userKeyData = this.unknown32Kb;
        this.requestId = this.builder.rangeLength(this.builder.string, 1, 60);
        
        this.bufferReadRange = this.builder.createOneOf([
            this.builder.createObject({
                type: this.builder.createConst("all"),
            }),
            this.builder.createObject({
                type: this.builder.createConst("slice"),
                from: this.intNonNegative,
                to: this.intNonNegative,
            }),
            this.builder.createObject({
                type: this.builder.createConst("checksum"),
            }),
        ], "type");
        const id = this.builder.rangeLength(this.builder.string, 1, 128);
        
        this.cloudInstanceId = id;
        this.cloudContextId = id;
        this.cloudSolutionId = id;
        this.cloudSolutionName = this.builder.maxLength(this.builder.string, 256);
        this.cloudUserId = id;
        this.cloudUserPubKey = this.eccPub;
        this.threadId = id;
        this.threadMessageId = id;
        this.threadData = this.unknown32Kb;
        this.kvdbData = this.unknown32Kb;
        this.threadMessageData = this.itemPayload;
        this.cloudKeyEntrySet = this.builder.createObject({
            user: this.cloudUserId,
            keyId: this.keyId,
            data: this.userKeyData,
        });
        this.groupId = id;
        // Unlike a thread's or a store's, a group's data carries the endpoint's DIO, which names every member —
        // ~19 B each, measured. At 16 KB a group could not pass ~870 members; 1 MB covers all 16 384 seats.
        this.groupData = this.unknown1Mb;
        this.spacePublicMeta = this.spaceMetaOf(TypesValidator.SPACE_META_MAX_BYTES);
        this.spacePrivateMeta = this.spaceMetaOf(TypesValidator.SPACE_META_MAX_BYTES + TypesValidator.SPACE_META_ENVELOPE_BYTES);
        // `eccPubCanonical`, not dev's `eccPubCompressed`: same slot, same "one string per key" rule, but a
        // group's keys have to be able to name their own algorithm. A compressed-point check pins the group
        // to secp256k1 for good.
        this.groupPubKey = this.eccPubCanonical;
        this.groupTreeNode = this.builder.createObject({
            nodeIndex: this.intNonNegative,
            generation: this.intNonNegative,
            publicKey: this.eccPubCanonical,
            // Accepted for symmetry with what `groupGet` serves, and ignored: the bridge sets it to the seq of the
            // statement the node arrives with.
            setBy: this.builder.optional(this.intNonNegative),
        });
        this.groupTreeEdge = this.builder.createObject({
            isGrantEdge: this.builder.optional(this.builder.bool),
            // Absent on the grant edge, whose parent is the grant keypair rather than a node.
            parentIndex: this.builder.optional(this.intNonNegative),
            parentGeneration: this.intNonNegative,
            childKind: this.builder.createEnum(["user", "node"]),
            childIndex: this.builder.optional(this.intNonNegative),
            childGeneration: this.builder.optional(this.intNonNegative),
            childUserId: this.builder.optional(this.cloudUserId),
            data: this.userKeyData,
        });
        const groupTreeStateShape = this.builder.createObject({
            // Bounded on both sides. Without an upper bound this was held down only indirectly, by the length of
            // `leafAssignment` — and a client could name a geometry the server would then compute paths in.
            numLeaves: this.builder.range(this.builder.int, 1, TypesValidator.MAX_GROUP_MEMBERS),
            // An empty string marks a blank left by a removal, so this is not cloudUserId (which requires a
            // non-empty id). The structural validator checks the entries against the roster.
            leafAssignment: this.builder.createListWithMaxLength(this.builder.maxLength(this.builder.string, 128), TypesValidator.MAX_GROUP_MEMBERS),
            nodes: this.builder.createListWithMaxLength(this.groupTreeNode, TypesValidator.MAX_GROUP_MEMBERS),
            edges: this.builder.createListWithMaxLength(this.groupTreeEdge, 2 * TypesValidator.MAX_GROUP_MEMBERS),
        });
        // The list caps above are the ceiling for the largest legal tree; these are the ceiling for *this* tree.
        // A tree of N leaves has N-1 internal nodes and 2(N-1)+1 edges, so both follow from `numLeaves` — and
        // counting them first is what stops a one-leaf tree from carrying 32 768 public keys to parse and
        // 65 536 blobs to buffer before `TreeValidator` ever gets to reject it.
        this.groupTreeState = this.builder.createCustom((value, _validator, checker) => {
            const tree = value as {numLeaves?: unknown, leafAssignment?: unknown, nodes?: unknown, edges?: unknown};
            const numLeaves = tree.numLeaves;
            if (typeof numLeaves !== "number" || !Number.isInteger(numLeaves)
                || numLeaves < 1 || numLeaves > TypesValidator.MAX_GROUP_MEMBERS) {
                throw new Error(`numLeaves has to be an integer between 1 and ${TypesValidator.MAX_GROUP_MEMBERS}`);
            }
            TypesValidator.assertTreeListLength("leafAssignment", tree.leafAssignment, numLeaves);
            TypesValidator.assertTreeListLength("nodes", tree.nodes, numLeaves - 1);
            TypesValidator.assertTreeListLength("edges", tree.edges, 2 * numLeaves - 1);
            checker.validateValue(value, groupTreeStateShape);
        });
        this.groupTreeRefreshedNode = this.builder.createObject({
            nodeIndex: this.intNonNegative,
            // Absent when the node has no record yet: there is no generation it was read at.
            fromGeneration: this.builder.optional(this.intNonNegative),
            generation: this.intNonNegative,
            publicKey: this.eccPubCanonical,
        });
        // A creation sets every keyed node (one per bucket of 2^BUCKET_LEVEL seats, minus one), and an addition the
        // newcomers' paths. Its edges are what those nodes owe, and a node whose sibling subtree is all blank wraps
        // to every member under it — so the edge cap is the whole-tree one, not `O(log n)`.
        const maxCommitNodes = TypesValidator.MAX_GROUP_MEMBERS / 2 ** TreeMath.BUCKET_LEVEL;
        const maxCommitEdges = 2 * TypesValidator.MAX_GROUP_MEMBERS;
        this.groupTreeTransition = this.builder.createObject({
            baseKeyVersion: this.builder.min(this.builder.int, 0),
            blankedPositions: this.builder.createListWithMaxLength(this.intNonNegative, TypesValidator.MAX_GROUP_BATCH),
            refreshedNodes: this.builder.createListWithMaxLength(this.groupTreeRefreshedNode, maxCommitNodes),
            edges: this.builder.createListWithMaxLength(this.groupTreeEdge, maxCommitEdges),
        });
        this.groupTreeAdditionTransition = this.builder.createObject({
            baseKeyVersion: this.builder.min(this.builder.int, 0),
            positions: this.builder.createListWithMaxLength(this.intNonNegative, TypesValidator.MAX_GROUP_BATCH),
            seatedNodes: this.builder.createListWithMaxLength(this.groupTreeRefreshedNode, maxCommitNodes),
            edges: this.builder.createListWithMaxLength(this.groupTreeEdge, maxCommitEdges),
        });
        this.groupTreeSelfUpdateTransition = this.builder.createObject({
            baseKeyVersion: this.builder.min(this.builder.int, 0),
            refreshedNodes: this.builder.createListWithMaxLength(this.groupTreeRefreshedNode, maxCommitNodes),
            edges: this.builder.createListWithMaxLength(this.groupTreeEdge, maxCommitEdges),
        });
        const hexValidator = (re: RegExp, message: string) => this.builder.createCustom(value => {
            if (typeof value !== "string" || !re.test(value)) {
                throw new Error(message);
            }
        });
        this.sha256Hex = hexValidator(/^[0-9a-f]{64}$/, "Expected 64 lowercase hex characters");
        this.prevDigest = this.builder.createOneOf([this.builder.createConst(""), this.sha256Hex]);
        this.containerRole = this.builder.createEnum(["user", "manager"]);
        this.spaceGroupRole = this.builder.createEnum(["user", "manager", "inherit"]);
        this.groupRoleChanges = this.builder.createListWithRangeLength(this.builder.createObject({
            userId: this.cloudUserId,
            role: this.containerRole,
        }), 1, TypesValidator.MAX_GROUP_BATCH);
        this.groupVisibility = this.builder.createEnum(["members", "context"]);
        const memberList = this.builder.createListWithMaxLength(this.cloudUserId, TypesValidator.MAX_GROUP_MEMBERS);
        // Shape only. Whether each field says what it must is `CommitStatement.validate`'s job.
        this.groupTreeCommitStatement = this.builder.createObject({
            seq: this.builder.min(this.builder.int, 1),
            prevDigest: this.prevDigest,
            op: this.builder.createEnum(["create", "add", "remove", "selfUpdate", "rotate", "reseat"]),
            groupId: this.builder.maxLength(this.builder.string, 128),
            treeVersion: this.intNonNegative,
            date: this.intNonNegative,
            keyVersion: this.builder.min(this.builder.int, 1),
            groupPubKey: this.groupPubKey,
            rosterVersion: this.builder.min(this.builder.int, 1),
            rosterHash: this.sha256Hex,
            treeHash: this.sha256Hex,
            committer: this.cloudUserId,
            committerPubKey: this.cloudUserPubKey,
            committerSeat: this.intNonNegative,
            path: this.builder.createListWithMaxLength(this.builder.createObject({
                nodeIndex: this.intNonNegative,
                generation: this.intNonNegative,
                publicKey: this.eccPubCanonical,
                // `this.sha256Hex`: dev promoted the local const to a field, and the local one is gone.
                subtreeHash: this.sha256Hex,
            }), maxCommitNodes),
            added: memberList,
            removed: memberList,
            signature: this.eccSignature,
        });
        this.groupArchiveRung = this.builder.createObject({
            atKeyVersion: this.builder.min(this.builder.int, 1),
            targetKeyVersion: this.builder.min(this.builder.int, 1),
            data: this.builder.maxLength(this.base64, 4096),
        });
        this.spaceRung = this.builder.createObject({
            atKeyVersion: this.builder.min(this.builder.int, 1),
            targetKeyVersion: this.builder.min(this.builder.int, 1),
            data: this.builder.length(this.base64, 60),
        });
        this.groupGrant = this.builder.createObject({
            groupId: this.groupId,
            role: this.containerRole,
        });
        this.cloudGroupKeyEntrySet = this.builder.createObject({
            group: this.groupId,
            groupEpoch: this.builder.int,
            keyId: this.keyId,
            data: this.userKeyData,
        });
        // The same entry at creation time, minus `group`: the id does not exist until the server generates it,
        // and the repository files the entry against the group it is creating.
        this.cloudGroupKeyEntrySetForNewGroup = this.builder.createObject({
            groupEpoch: this.builder.int,
            keyId: this.keyId,
            data: this.userKeyData,
        });
        this.storeId = id;
        this.storeData = this.unknown32Kb;
        this.storeFileId = id;
        this.storeFileMeta = this.unknown32Kb;
        this.storeFileOperations = this.builder.createCustom((value, _validator, checker) => {
            const storeFileOperation = this.builder.createObject({
                type: this.builder.createEnum(["file", "checksum"]),
                pos: this.builder.min(this.builder.int, -1),
                data: this.byteBuffer,
                truncate: this.builder.bool,
            });
            const maxSize = 5242880;
            checker.validateValue(value, this.builder.createList(storeFileOperation));
            const totalDataSize = (value as {data: Buffer}[]).reduce((sum, op) => sum + op.data.length, 0);
            if (totalDataSize > maxSize) {
                throw new Error(`Total operations data size ${totalDataSize} exceeds limit of ${maxSize} bytes`);
            }
        });
        this.queryValue = this.builder.createOneOf([this.builder.int, this.builder.string, this.builder.bool, this.builder.nullValue]);
        this.queryProperty = this.builder.createOneOf([this.queryValue, this.builder.createObject({
            $gt: this.builder.optional(this.builder.int),
            $gte: this.builder.optional(this.builder.int),
            $lt: this.builder.optional(this.builder.int),
            $lte: this.builder.optional(this.builder.int),
            $exists: this.builder.optional(this.builder.bool),
            $eq: this.builder.optional(this.queryValue),
            $ne: this.builder.optional(this.queryValue),
            $in: this.builder.optional(this.builder.createList(this.queryValue)),
            $nin: this.builder.optional(this.builder.createList(this.queryValue)),
            $startsWith: this.builder.optional(this.builder.string),
            $endsWith: this.builder.optional(this.builder.string),
            $contains: this.builder.optional(this.builder.string),
        })]);
        this.queryPropertiesMap = this.builder.createMap(this.builder.string, this.queryProperty);
        const dbQueryValidators = [] as Validator[];
        this.dbQuery = this.builder.createOneOf(dbQueryValidators);
        dbQueryValidators.push(this.builder.createObject({
            $and: this.builder.createList(this.dbQuery),
        }));
        dbQueryValidators.push(this.builder.createObject({
            $or: this.builder.createList(this.dbQuery),
        }));
        dbQueryValidators.push(this.builder.createObject({
            $nor: this.builder.createList(this.dbQuery),
        }));
        dbQueryValidators.push(this.queryPropertiesMap);
        this.listModel = this.builder.createObject({
            skip: this.intNonNegative,
            limit: this.builder.range(this.builder.int, 1, 100),
            sortOrder: this.builder.createEnum(["asc", "desc"]),
            lastId: this.builder.optional(id),
            query: this.builder.optional(this.dbQuery),
            
        });
        this.inboxId = id;
        this.inboxData = this.builder.createObject({
            threadId: this.threadId,
            storeId: this.storeId,
            fileConfig: this.builder.createObject({
                minCount: this.intNonNegative,
                maxCount: this.intNonNegative,
                maxFileSize: this.intNonNegative,
                maxWholeUploadSize: this.intNonNegative,
            }),
            meta: this.unknown32Kb,
            publicData: this.unknown32Kb,
        });
        this.streamRoomId = id;
        this.streamRoomData = this.unknown32Kb;
        this.resourceType = this.builder.rangeLength(this.builder.string, 1, 128);
        this.optResourceType = this.builder.optional(this.resourceType);
        this.contextAcl = this.builder.maxLength(this.builder.string, 4096);
        this.apiKeyId = id;
        this.apiKeySecret = this.builder.rangeLength(this.builder.string, 1, 128);
        this.apiAccessToken = this.builder.rangeLength(this.builder.string, 1, 2048);
        this.apiRefreshToken = this.apiAccessToken;
        this.apiScope = this.builder.createListWithMaxLength(this.builder.rangeLength(this.builder.string, 1, 128), 128);
        this.apiKeyName = this.builder.maxLength(this.builder.string, 128);
        this.contextName = this.builder.maxLength(this.builder.string, 128);
        this.contextDescription = this.builder.maxLength(this.builder.string, 128);
        this.contextScope = this.builder.createEnum(["private", "public"]);
        this.ed25519PemPublicKey = this.builder.createCustom(value => {
            if (typeof(value) !== "string") {
                throw new Error("Expected string");
            }
            if (!Crypto.isEd25519PEMPublicKey(value)) {
                throw new Error("Not ed25519 PEM public key");
            }
        });
        const policyEntry = this.builder.optional(this.builder.maxLength(this.builder.string, 32));
        this.itemPolicy = this.builder.createObject({
            get: policyEntry,
            listMy: policyEntry,
            listAll: policyEntry,
            create: policyEntry,
            update: policyEntry,
            delete: policyEntry,
        });
        this.containerWithoutItemPolicy = this.builder.addFields(this.itemPolicy, {
            updatePolicy: policyEntry,
            rotateKeys: policyEntry,
            creatorHasToBeManager: policyEntry,
            updaterCanBeRemovedFromManagers: policyEntry,
            ownerCanBeRemovedFromManagers: policyEntry,
            canOverwriteContextPolicy: policyEntry,
            forwardSecrecy: policyEntry,
            sendCustomNotification: policyEntry,
            // Opaque to the bridge; PolicyService decides where it may appear, this only bounds its size.
            cryptoSuite: this.builder.optional(this.builder.maxLength(this.builder.string, 64)),
        });
        this.containerPolicy = this.builder.addFields(this.containerWithoutItemPolicy, {
            item: this.builder.optional(this.itemPolicy),
        });
        const who = this.builder.createEnum(["managers", "members", "nobody"]);
        // Any subset of a space's rules, merged over the stored ones (or the defaults at creation); a misspelt or
        // unknown rule is refused. Whether an update names any is the service's check.
        this.spaceRules = this.builder.createObject({
            addGroupRecipients: this.builder.optional(who),
            addUserRecipients: this.builder.optional(who),
            removeRecipients: this.builder.optional(who),
            changeRoles: this.builder.optional(who),
            changeRules: this.builder.optional(who),
            // Never nobody: a key nobody may rotate stays stale for good.
            rotateKey: this.builder.optional(this.builder.createEnum(["managers", "members"])),
            editPublicMeta: this.builder.optional(who),
            editPrivateMeta: this.builder.optional(who),
        });
        // A group's rules: closed enums, all eight required, nothing else, so a rule cannot be left out or misspelt.
        this.groupRules = this.builder.createObject(Object.fromEntries(CommitStatement.RULE_FIELDS.map(field => [field, who])));
        this.groupRulesUpdate = this.builder.createObject(Object.fromEntries(CommitStatement.RULE_FIELDS.map(field => [field, this.builder.optional(who)])));
        this.contextPolicy = this.builder.addFields(this.itemPolicy, {
            context: this.builder.optional(this.builder.createObject({
                listUsers: policyEntry,
                sendCustomNotification: policyEntry,
                // PolicyService checks the name against the algorithms the bridge knows; this only bounds it.
                keyAlgorithm: this.builder.optional(this.builder.maxLength(this.builder.string, 64)),
            })),
            thread: this.builder.optional(this.containerPolicy),
            store: this.builder.optional(this.containerPolicy),
            kvdb: this.builder.optional(this.containerPolicy),
            inbox: this.builder.optional(this.containerWithoutItemPolicy),
            stream: this.builder.optional(this.containerWithoutItemPolicy),
            group: this.builder.optional(this.containerPolicy),
        });
        this.limit = this.builder.range(this.builder.int, 1, 100);
        this.sortOrder = this.builder.createEnum(["asc", "desc"]);
        this.plainApiWsChannelName = this.builder.createEnum(["thread", "store", "stream", "inbox", "kvdb", "group", "space"]);
        this.wsChannelName = this.builder.createCustom((value) => {
            const alphaNumericalRegex = /^[a-zA-Z0-9,/_|=:-]*$/;
            if (typeof value !== "string") {
                throw new Error("Expected string");
            }
            if (!alphaNumericalRegex.test(value)) {
                throw new Error("Value has to be alphanumerical string with '/', '|', '=', `:`, '-', ',' and '_' special characters only");
            }
            if (value.length > 512) {
                throw new Error("Max value length: 512");
            }
        });
        this.objectId = this.builder.rangeLength(this.builder.string, 3, 128);
        this.subscriptionId = id;
        this.kvdbId = id;
        this.kvdbEntryKey = this.builder.createCustom((value) => {
            const kvdbEntryKeyRegex = /^[a-zA-Z0-9/_:-]*$/;
            if (typeof value !== "string") {
                throw new Error("Expected string");
            }
            if (value.length < 1 || value.length > 256) {
                throw new Error("Invalid length, expected range between 1-256.");
            }
            if (!kvdbEntryKeyRegex.test(value)) {
                throw new Error("Value has to be an alphanumerical string with '/', `_`, ':' and '-' special characters only. No whitespaces allowed.");
            }
        });
        this.uuidv4 = this.builder.createCustom((value) => {
            const uuidv4Regex = /^[0-9A-F]{8}-[0-9A-F]{4}-[4][0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/i;
            if (typeof value !== "string") {
                throw new Error("Expected string");
            }
            if (!uuidv4Regex.test(value)) {
                throw new Error("Value has to be uuid v4");
            }
        });
        this.derivableResourceId = this.builder.createOneOf([this.uuidv4, this.sha256Hex]);
        // Always derived (`SpaceService.spaceId`): 64 lowercase hex digits, never anything a client names.
        this.spaceId = this.sha256Hex;
        this.spaceRoleChanges = this.builder.createListWithRangeLength(this.builder.createOneOf([
            this.builder.createObject({groupId: this.groupId, role: this.spaceGroupRole}),
            this.builder.createObject({userId: this.cloudUserId, role: this.containerRole}),
        ]), 1, SpaceService.MAX_RECIPIENTS);
        this.stringOrNull = this.builder.createOneOf([this.builder.string, this.builder.nullValue]);
        this.numberOrNull = this.builder.createOneOf([this.builder.nullValue, this.builder.int]);
        this.containerAccessScope = this.builder.createEnum(["ALL", "MANAGER", "USER", "MEMBER", "OWNER"]);
        this.optionalContainerAccessScope = this.builder.optional(this.containerAccessScope);
        this.streamId = this.builder.min(this.builder.int, 1);
    }
    
    /** Rejects an over-long tree list before its elements are parsed. A shorter list is fine — the structural
     *  validator is what decides whether the set is complete. */
    private static assertTreeListLength(field: string, value: unknown, max: number) {
        if (!Array.isArray(value)) {
            return; // shape validation reports it
        }
        if (value.length > max) {
            throw new Error(`${field} has ${value.length} entries, at most ${max} for this numLeaves`);
        }
    }
    
    createAcl(entryType: Validator, aclType: Validator, propertyType: Validator, maxEntryLength: number, maxAclLength: number, maxAclListLength: number) {
        const acls = this.builder.createListWithMaxLength(this.builder.createObject({
            type: this.builder.createEnum([0, 1, 2, 3]),
            property: propertyType,
            list: this.builder.createListWithMaxLength(aclType, maxAclListLength),
        }), maxAclLength);
        return this.builder.createObject({
            defaultAcls: this.builder.optional(acls),
            list: this.builder.createListWithMaxLength(this.builder.createOneOf([
                entryType,
                this.builder.createObject({
                    value: entryType,
                    acls: acls,
                }),
            ]), maxEntryLength),
        });
    }
    
    /**
     * A space metadata validator measuring what was encoded: a base64 string counts its decoded bytes, so the cap is
     * the client's own size and not three quarters of it. Anything else is counted as is.
     */
    private spaceMetaOf(maxBytes: number) {
        return this.builder.createCustom(value => {
            const b64 = typeof value === "string" ? StringChecker.getBase64Info(value) : {valid: false as const};
            const size = b64.valid ? b64.length : this.getValueSize(value, "<root>");
            if (size > maxBytes) {
                throw new Error("Invalid length! Expected max " + maxBytes + " bytes, get " + size);
            }
        });
    }
    
    getValueSize(value: unknown, entryPath: string): number {
        if (typeof(value) === "undefined") {
            return 0;
        }
        if (typeof(value) === "number") {
            return value.toString().length;
        }
        if (typeof(value) === "string") {
            return value.length + 2;
        }
        if (value === true) {
            return 4;
        }
        if (value === false) {
            return 5;
        }
        if (typeof(value) === "object") {
            if (value === null) {
                return 4;
            }
            if (Array.isArray(value)) {
                let size = 2;
                for (const [i, e] of value.entries()) {
                    size += this.getValueSize(e, entryPath + "[" + i + "]") + 1;
                }
                return size;
            }
            let size = 2;
            if (value.constructor.name !== "Object") {
                throw new Error("Not plain object at " + entryPath);
            }
            for (const key in value) {
                size += key.length + 4 + this.getValueSize((value as any)[key], entryPath + "." + key);
            }
            return size;
        }
        throw new Error("Unsupported value at " + entryPath);
    }
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as types from "../../../types";
import { Crypto } from "../../../utils/crypto/Crypto";
import { publicVerifyKeyFromBase58, verifySignature } from "../../../utils/crypto/VerifyKey";
import { ByteWriter } from "./ByteWriter";
import { HashableTree, TreeHash } from "./TreeHash";

export type StatementProblem =
    | {kind: "BAD_COMMIT_STATEMENT", field: string}
    | {kind: "BAD_COMMIT_SIGNATURE"};

/** Everything a statement must say, as the bridge derives it from its own state and the caller — never from the
 *  statement itself. */
export interface ExpectedStatement {
    seq: number;
    /** `digest` of the stored latest statement, "" for a creation: a statement extends exactly the history stored. */
    prevDigest: string;
    /** The stored latest statement's date: a chain's dates never go back; past the tolerance only a date equal to
     *  this one is taken (see `CommitStatement.isBadDate`). */
    notBefore: number;
    op: types.cloud.GroupTreeCommitOp;
    groupId: string;
    treeVersion: number;
    keyVersion: number;
    groupPubKey: types.cloud.GroupPubKey;
    rosterVersion: number;
    rosterHash: Buffer;
    /** The tree after the commit: the statement's `treeHash` and each path entry's `subtreeHash` are read off it. */
    tree: HashableTree;
    committer: types.cloud.UserId;
    /** The caller's current context key: the statement must name it, and is checked against it. */
    committerPubKey: types.cloud.UserPubKey;
    committerSeat: number;
    /** The refreshed nodes as submitted in the transition, in submitted order. */
    path: {nodeIndex: number, generation: number, publicKey: types.core.EccPubKey}[];
    added: types.cloud.UserId[];
    removed: types.cloud.UserId[];
}

/**
 * Commit statements (addendum spec §3): the signed bytes, the signature, and the bridge's field-by-field check.
 *
 * The bridge checks a statement so that what it stores is something every client will accept, and so that a
 * client which trusts the latest statement never finds a bridge-written state behind it. It does not make the
 * statement trustworthy — that is the signature, checked by the clients themselves.
 */
export class CommitStatement {
    
    /** Clock skew a statement's `date` may have against the bridge; past it ahead only a date equal to the extended
     *  statement's is taken (see `isBadDate`). */
    static readonly DATE_TOLERANCE_MS = 10 * 60 * 1000;
    
    /** Whether `date` is unacceptable for a statement extending one dated `notBefore`, at bridge time `now`.
     *  Dates never go back and are at most T behind the clock. Past `now + T` only a date equal to `notBefore` is
     *  taken, so a forward-dated statement cannot freeze the honest commits after it nor be moved further ahead. */
    static isBadDate(date: number, notBefore: number, now: number): boolean {
        const tolerance = CommitStatement.DATE_TOLERANCE_MS;
        return !Number.isSafeInteger(date) || date < notBefore || date < now - tolerance || date > Math.max(now + tolerance, notBefore);
    }
    
    /** 6 and 7 were the signed `policy` and `roles` ops; they stay unused. */
    static readonly OP_CODES: Record<types.cloud.GroupTreeCommitOp, number> = {create: 1, add: 2, remove: 3, selfUpdate: 4, rotate: 5, reseat: 8};
    
    static readonly RULE_FIELDS = ["addMembers", "removeMembers", "replaceMemberKeys", "changeRoles", "changeRules", "changeVisibility",
        "editPublicMeta", "editPrivateMeta"] as const;
    
    /**
     * Whether `value` is a rules object: exactly the eight rules, each a valid value. A group stored before the rules
     * format holds something else under `policy`; it is refused with `GROUP_RULES_UNSUPPORTED`.
     */
    static isRules(value: unknown): value is types.cloud.GroupRules {
        if (typeof value !== "object" || value === null || Object.keys(value).length !== CommitStatement.RULE_FIELDS.length) {
            return false;
        }
        const record = value as Record<string, unknown>;
        return CommitStatement.RULE_FIELDS.every(field => record[field] === "managers" || record[field] === "members" || record[field] === "nobody");
    }
    
    /** The rules of a group created without any. */
    static readonly DEFAULT_RULES: types.cloud.GroupRules = Object.freeze({
        addMembers: "managers", removeMembers: "managers", replaceMemberKeys: "managers", changeRoles: "managers", changeRules: "managers",
        changeVisibility: "managers", editPublicMeta: "managers", editPrivateMeta: "managers",
    });
    
    /**
     * A group's id, derived rather than generated: lowercase hex of `H("pmx-group-id\0" || lp(contextId) || lp(resourceId))`.
     * The creator signs only the resourceId at seq 1, so this is what ties that statement to one group id — clients
     * recompute it, and a genesis statement cannot be served as another group's.
     */
    static groupId(contextId: types.context.ContextId, resourceId: types.core.ClientResourceId): types.group.GroupId {
        return Crypto.sha256(new ByteWriter().tag("pmx-group-id").lp(contextId).lp(resourceId).bytes()).toString("hex") as types.group.GroupId;
    }
    
    /** `SB` — the bytes the committer signs (the signature is over their SHA-256). `-v2`: roles and rules left the
     *  statement, so no v1 statement verifies as a v2 one. */
    static signedBytes(cs: Omit<types.cloud.GroupTreeCommitStatement, "signature">): Buffer {
        const prevDigest = Buffer.from(cs.prevDigest, "hex");
        const writer = new ByteWriter()
            .tag("pmx-tree-commit-v2")
            .lp(cs.groupId)
            .u32(cs.treeVersion)
            .u64(cs.seq)
            .u32(prevDigest.length)
            .raw(prevDigest)
            .u8(CommitStatement.OP_CODES[cs.op])
            .u64(cs.date)
            .u64(cs.keyVersion)
            .lp(cs.groupPubKey)
            .u64(cs.rosterVersion)
            .raw(Buffer.from(cs.rosterHash, "hex"))
            .raw(Buffer.from(cs.treeHash, "hex"))
            .lp(cs.committer)
            .lp(cs.committerPubKey)
            .u32(cs.committerSeat)
            .u32(cs.path.length);
        for (const entry of cs.path) {
            writer.u32(entry.nodeIndex).u32(entry.generation).lp(entry.publicKey).raw(Buffer.from(entry.subtreeHash, "hex"));
        }
        for (const list of [cs.added, cs.removed]) {
            writer.u32(list.length);
            list.forEach(userId => writer.lp(userId));
        }
        return writer.bytes();
    }
    
    /** Identity of a statement as signed — what the next one names as `prevDigest`. Hex. */
    static digest(cs: types.cloud.GroupTreeCommitStatement): string {
        return Crypto.sha256(Buffer.concat([CommitStatement.signedBytes(cs), Buffer.from(cs.signature, "base64")])).toString("hex");
    }
    
    /**
     * Against the key the statement names itself; whether that is the committer's key is the reader's check.
     *
     * The algorithm comes from the key's tag, not from an assumption: a group whose members are Ed25519
     * identities signs its statements with Ed25519, and the same stored history has to verify either way.
     *
     * The recovery header is checked only for secp256k1, because only a compact ECDSA signature has one. It
     * must be a byte the native Endpoint verifies (27..42, `ECCImpl::verify`), or one member's stored
     * statement would freeze the group for every native client while web ones carry on. Honest signers emit
     * 27 (native) or 27..30 (web).
     */
    static verifySignature(cs: types.cloud.GroupTreeCommitStatement): boolean {
        return CommitStatement.verifyCompact(cs.committerPubKey, cs.signature, CommitStatement.signedBytes(cs));
    }
    
    /** A compact signature over sha256(bytes) whose header byte is one the native Endpoint verifies; shared with spaces. */
    static verifyCompact(pubKey: string, signature: string, bytes: Buffer): boolean {
        try {
            const key = publicVerifyKeyFromBase58(pubKey as types.core.EccPubKey);
            if (!key) {
                return false;
            }
            const raw = Buffer.from(signature, "base64");
            // Both secp flavours, not the bare one alone: an identity signs with secp256k1 whether or not it
            // carries an X25519 half, and only a compact ECDSA signature has a recovery header to check.
            const compactEcdsa = key.algorithm === "secp256k1" || key.algorithm === "secp256k1x25519";
            if (compactEcdsa && (raw[0] < 27 || raw[0] > 42)) {
                return false;
            }
            return verifySignature(key, raw, Crypto.sha256(bytes));
        }
        catch {
            return false;
        }
    }
    
    /**
     * Compares a submitted statement with what the bridge expects — `committerPubKey` included — and checks its
     * signature against that key. Cheapest first: the plain fields, then the signature, and only then the tree,
     * which costs a hash of every node — so a statement nobody signed never gets that far. Problems within a
     * stage are all reported; a later stage runs only when the earlier ones agree.
     */
    static validate(
        cs: types.cloud.GroupTreeCommitStatement,
        expected: ExpectedStatement,
        now: number,
    ): StatementProblem[] {
        const problems: StatementProblem[] = [];
        const bad = (field: string) => problems.push({kind: "BAD_COMMIT_STATEMENT", field});
        const scalars = ["seq", "prevDigest", "op", "groupId", "treeVersion", "keyVersion", "groupPubKey", "rosterVersion", "committer", "committerPubKey", "committerSeat"] as const;
        for (const field of scalars) {
            if (cs[field] !== expected[field]) {
                bad(field);
            }
        }
        if (!CommitStatement.isHash(cs.rosterHash) || cs.rosterHash !== expected.rosterHash.toString("hex")) {
            bad("rosterHash");
        }
        for (const field of ["added", "removed"] as const) {
            if (!CommitStatement.sameList(cs[field], TreeHash.sortedUnique(expected[field]))) {
                bad(field);
            }
        }
        if (CommitStatement.isBadDate(cs.date, expected.notBefore, now)) {
            bad("date");
        }
        if (problems.length > 0) {
            return problems;
        }
        if (!CommitStatement.verifySignature(cs)) {
            return [{kind: "BAD_COMMIT_SIGNATURE"}];
        }
        const hashes = new Map<number, Buffer>();
        if (!CommitStatement.isHash(cs.treeHash) || cs.treeHash !== TreeHash.treeHash(expected.tree, hashes).toString("hex")) {
            bad("treeHash");
        }
        const samePath = cs.path.length === expected.path.length && cs.path.every((entry, i) =>
            entry.nodeIndex === expected.path[i].nodeIndex
            && entry.generation === expected.path[i].generation
            && entry.publicKey === expected.path[i].publicKey
            && entry.subtreeHash === hashes.get(entry.nodeIndex)?.toString("hex"));
        if (!samePath) {
            bad("path");
        }
        return problems;
    }
    
    /**
     * The stored-state half of the statement invariant, for `verifyGroupTrees.ts` and the tests: the latest
     * statement describes the stored group exactly, every statement given is signed by the key it names, and every
     * filled record names a statement that lists its key over its current subtree and was signed by a current member.
     */
    static checkStoredState(
        group: {treeCommitSeq?: number, keyVersion: number, groupPubKey: types.cloud.GroupPubKey, rosterVersion: number,
            users: string[], managers: string[]},
        tree: types.cloud.GroupTreeState,
        statements: Map<number, types.cloud.GroupTreeCommitStatement>,
    ): string[] {
        const problems: string[] = [];
        const latest = group.treeCommitSeq === undefined ? undefined : statements.get(group.treeCommitSeq);
        if (!latest) {
            return [`no statement at treeCommitSeq ${group.treeCommitSeq ?? "(none)"}`];
        }
        const hashes = new Map<number, Buffer>();
        if (latest.treeHash !== TreeHash.treeHash(TreeHash.of(tree), hashes).toString("hex")) {
            problems.push("the tree does not hash to the latest statement's treeHash");
        }
        if (latest.rosterHash !== TreeHash.rosterHash([...group.users, ...group.managers]).toString("hex")) {
            problems.push("the members do not hash to the latest statement's rosterHash");
        }
        if (latest.keyVersion !== group.keyVersion || latest.groupPubKey !== group.groupPubKey || latest.rosterVersion !== group.rosterVersion) {
            problems.push("the latest statement names another epoch, grant key or roster version");
        }
        for (const statement of statements.values()) {
            if (!CommitStatement.verifySignature(statement)) {
                problems.push(`statement ${statement.seq} is not signed by the key it names`);
            }
        }
        for (const node of tree.nodes.filter(record => record.publicKey)) {
            const vouching = node.setBy === undefined ? undefined : statements.get(node.setBy);
            // Over the subtree it was minted over, too: a child re-keyed since without re-keying it is a rollback.
            const listed = vouching?.path.some(entry =>
                entry.nodeIndex === node.nodeIndex && entry.generation === node.generation && entry.publicKey === node.publicKey
                && entry.subtreeHash === hashes.get(node.nodeIndex)?.toString("hex"));
            if (!listed || node.setBy! > latest.seq) {
                problems.push(`node ${node.nodeIndex} is not vouched for by statement ${node.setBy ?? "(none)"}`);
            }
            // A removal blanks every node its departing members set, so a filled node's setter is still a member.
            else if (!group.users.includes(vouching!.committer) && !group.managers.includes(vouching!.committer)) {
                problems.push(`node ${node.nodeIndex} was set by ${vouching!.committer}, who is not a member`);
            }
        }
        return problems;
    }
    
    private static isHash(value: string): boolean {
        return /^[0-9a-f]{64}$/.test(value);
    }
    
    /** Same values in the same order: the statement's lists must already be in their canonical sorted form. */
    private static sameList(got: string[], expected: string[]): boolean {
        return got.length === expected.length && got.every((value, i) => value === expected[i]);
    }
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import { BaseTestSet, shouldThrowErrorWithCode2, Test } from "../BaseTestSet";
import * as assert from "assert";
import { testData } from "../../datasets/testData";
import * as types from "../../../types";
import { ECUtils } from "../../../utils/crypto/ECUtils";
import { ContextApiClient } from "../../../api/main/context/ContextApiClient";
import type { SpaceRemoveRecipientsModel } from "../../../api/main/context/ContextApiTypes";
import type * as elliptic from "elliptic";
import { Crypto } from "../../../utils/crypto/Crypto";
import { Roster, SpaceStatement } from "../../../service/cloud/SpaceStatement";
import { LadderMath } from "../../../service/cloud/keytree/LadderMath";
import { createStatement, signSpaceStatement, UnsignedSpaceStatement } from "../../testUtils/SpaceFixtures";
import { buildTree, creationStatement, registerUserKey, useRealNodeKeys } from "../../testUtils/TreeFixtures";

/**
 * A recipient group with the role "inherit": each of its members holds in the space the role they hold in the
 * group. janek manages the group, bob and carol are its users; carol is also the space's manager of its own.
 */

const me = testData.userId;
const bob = "bob" as types.cloud.UserId;
const carol = "carol" as types.cloud.UserId;
const SEATING = ["janek", "bob", "carol"];

useRealNodeKeys();
registerUserKey(me, testData.userPrivKey as types.core.EccWif);
const bobIdentity = ECUtils.generateKeyPair();
const carolIdentity = ECUtils.generateKeyPair();
const myPub = testData.userPubKey as types.cloud.UserPubKey;
const carolPub = carolIdentity.pub58 as types.cloud.UserPubKey;
const identities: Record<string, {keyPair: elliptic.ec.KeyPair, pub58: string}> = {
    [me]: {keyPair: ECUtils.fromWIF(testData.userPrivKey as types.core.EccWif)!, pub58: myPub},
    [bob]: bobIdentity,
    [carol]: carolIdentity,
};

type Recipient = types.cloud.SpaceRecipient;
const b64 = (text: string) => Buffer.from(text).toString("base64") as types.core.Base64;

export class SpaceInheritRoleTests extends BaseTestSet {
    
    private apis_ = new Map<types.cloud.UserId, ContextApiClient>();
    private usersAdded = false;
    private groupKeys = new Map<types.group.GroupId, elliptic.ec.KeyPair>();
    
    @Test()
    async shouldGiveEachMemberOfAnInheritingGroupTheirRoleInTheGroup() {
        const groupId = await this.createGroup();
        const spaceId = await this.createSpace([{userId: carol, pubKey: carolPub, role: "manager"}, {groupId, role: "inherit"}], carol);
        const space = (await this.apis.contextApi.spaceGet({id: spaceId})).space;
        assert(space.groups[0].role === "inherit", `the group's role is served as set: ${JSON.stringify(space.groups)}`);
        // janek manages the group, so the space: he changes its rules. bob is a user of the group, so of the space.
        assert(await this.apis.contextApi.spaceUpdateRules({id: spaceId, rules: {editPublicMeta: "managers"}}) === "OK", "janek, a manager through the group, changes the rules");
        const asBob = await this.apiOf(bob);
        await shouldThrowErrorWithCode2(() => asBob.spaceUpdateRules({id: spaceId, rules: {editPublicMeta: "members"}}), "ACCESS_DENIED");
        // Made a manager of the group, bob manages the space at once: the space follows the group's roles.
        assert(await this.apis.contextApi.groupSetRoles({id: groupId, changes: [{userId: bob, role: "manager"}]}) === "OK", "groupSetRoles did not return OK");
        assert(await asBob.spaceUpdateRules({id: spaceId, rules: {editPublicMeta: "members"}}) === "OK", "bob, a manager of the group now, changes the rules");
    }
    
    @Test()
    async shouldKeepAManagerOfItsOwnBesideInheritingGroups() {
        const groupId = await this.createGroup();
        // janek would manage it through the group alone, and the group may lose its managers.
        await shouldThrowErrorWithCode2(() => this.createSpace([{groupId, role: "inherit"}], me), "SPACE_LAST_MANAGER");
        const spaceId = await this.createSpace([{userId: carol, pubKey: carolPub, role: "manager"}, {groupId, role: "inherit"}], carol);
        await shouldThrowErrorWithCode2(() => this.apis.contextApi.spaceSetRoles({id: spaceId, changes: [{userId: carol, role: "user"}]}), "SPACE_LAST_MANAGER");
        // Only a group inherits.
        await shouldThrowErrorWithCode2(() => this.apis.contextApi.spaceSetRoles({id: spaceId, changes: [{userId: carol, role: "inherit" as "user"}]}), "INVALID_PARAMS");
    }
    
    @Test()
    async shouldTakeChangeRolesToMakeAGroupInherit() {
        const groupId = await this.createGroup();
        const spaceId = await this.createSpace([{userId: carol, pubKey: carolPub, role: "manager"}, {groupId, role: "user"}], carol);
        const asCarol = await this.apiOf(carol);
        assert(await asCarol.spaceUpdateRules({id: spaceId, rules: {changeRoles: "nobody", addGroupRecipients: "managers"}}) === "OK", "spaceUpdateRules did not return OK");
        await shouldThrowErrorWithCode2(() => asCarol.spaceSetRoles({id: spaceId, changes: [{groupId, role: "inherit"}]}), "ACCESS_DENIED");
        // Adding a group that inherits hands out roles, so it takes changeRoles beside addGroupRecipients.
        const other = await this.createGroup();
        const add: Recipient = {groupId: other, role: "inherit"};
        await shouldThrowErrorWithCode2(async () => asCarol.spaceAddRecipients({
            id: spaceId, recipients: [add], keys: this.keysFor([add], 1), statement: await this.addStatement(spaceId, carol, [add]),
        }), "ACCESS_DENIED");
        const plain: Recipient = {groupId: other, role: "user"};
        assert(await asCarol.spaceAddRecipients({
            id: spaceId, recipients: [plain], keys: this.keysFor([plain], 1), statement: await this.addStatement(spaceId, carol, [plain]),
        }) === "OK", "a group that only holds the user role is added under addGroupRecipients alone");
    }
    
    @Test()
    async shouldTakeChangeRolesToRemoveAnInheritingGroup() {
        const inheriting = await this.createGroup();
        const plain = await this.createGroup();
        const spaceId = await this.createSpace([
            {userId: carol, pubKey: carolPub, role: "manager"}, {groupId: inheriting, role: "inherit"}, {groupId: plain, role: "user"},
        ], carol);
        const asCarol = await this.apiOf(carol);
        assert(await asCarol.spaceUpdateRules({id: spaceId, rules: {changeRoles: "nobody", removeRecipients: "managers"}}) === "OK", "spaceUpdateRules did not return OK");
        // Removing a group that inherits takes managers away with it, so it takes changeRoles beside removeRecipients.
        await shouldThrowErrorWithCode2(async () => asCarol.spaceRemoveRecipients(await this.removal(spaceId, carol, inheriting)), "ACCESS_DENIED");
        const removed = await asCarol.spaceRemoveRecipients(await this.removal(spaceId, carol, plain));
        assert(removed.keyVersion === 2, "a group holding the user role is removed under removeRecipients alone");
    }
    
    @Test()
    async shouldLetAManagerThroughAnInheritingGroupDeleteTheSpace() {
        const groupId = await this.createGroup();
        const spaceId = await this.createSpace([{userId: carol, pubKey: carolPub, role: "manager"}, {groupId, role: "inherit"}], carol);
        // bob is a user of the group, so of the space; janek manages the group.
        await shouldThrowErrorWithCode2(async () => (await this.apiOf(bob)).spaceDelete({id: spaceId}), "ACCESS_DENIED");
        assert(await this.apis.contextApi.spaceDelete({id: spaceId}) === "OK", "janek, a manager through the group, deletes the space");
    }
    
    /** A removal of `groupId` by `as`: the next key wrapped for whoever stays, with the rungs down to version 1. */
    private async removal(spaceId: types.space.SpaceId, as: types.cloud.UserId, groupId: types.group.GroupId): Promise<SpaceRemoveRecipientsModel> {
        const prior = (await this.apis.contextApi.spaceGet({id: spaceId})).space;
        const groups = prior.groups.filter(g => g.groupId !== groupId);
        const staying: Recipient[] = [...groups.map(g => ({groupId: g.groupId, role: g.role})), ...prior.users.map(u => ({userId: u.userId, pubKey: u.pubKey, role: u.role}))];
        const keyVersion = prior.keyVersion + 1;
        const statement = this.sign({
            spaceId, contextId: testData.contextId, seq: prior.seq + 1, prevDigest: SpaceStatement.digest(prior.statement), op: "remove",
            date: Date.now(), keyVersion, keyCommit: Crypto.randomBytes(32).toString("hex"),
            addedGroups: [], addedUsers: [], removedGroups: [groupId], removedUsers: [], refreshedGroups: [],
            rosterHash: SpaceStatement.rosterHash({groups, users: prior.users}).toString("hex"),
            signer: as, signerPubKey: identities[as].pub58 as types.cloud.UserPubKey, via: "",
        }, prior);
        const rungs = LadderMath.rungSpansFor(keyVersion, 1).map(span => ({atKeyVersion: span.at, targetKeyVersion: span.target,
            data: Buffer.concat([Buffer.from(`rung ${span.at}->${span.target}`), Buffer.alloc(60)]).subarray(0, 60).toString("base64") as types.core.Base64}))
            .sort((a, b) => a.targetKeyVersion - b.targetKeyVersion);
        return {
            id: spaceId, groups: [groupId], keyId: `space-key-${keyVersion}` as types.core.KeyId, keys: this.keysFor(staying, keyVersion),
            rungs, expectedKeyVersion: prior.keyVersion, statement,
        };
    }
    
    private keysFor(recipients: Recipient[], keyVersion: number): types.cloud.SpaceKeyEntry[] {
        return recipients.map(r => ({
            keyVersion: keyVersion,
            recipient: "groupId" in r ? {groupId: r.groupId, groupKeyVersion: 1} : {userId: r.userId},
            data: b64(`key${keyVersion} for ${"groupId" in r ? "g:" + r.groupId : "u:" + r.userId}`),
            signature: b64("signature"),
        }));
    }
    
    private stateOf(recipients: Recipient[]): Roster {
        return {
            groups: recipients.flatMap(r => "groupId" in r ? [{groupId: r.groupId, groupKeyVersion: 1, groupPubKey: this.groupPubKey(r.groupId)}] : []),
            users: recipients.flatMap(r => "userId" in r ? [{userId: r.userId, pubKey: r.pubKey}] : []),
        };
    }
    
    private groupPubKey(groupId: types.group.GroupId) {
        return ECUtils.publicToBase58DER(this.groupKeys.get(groupId)!) as unknown as types.cloud.GroupPubKey;
    }
    
    /** Signs as a user the roster names, or else through its first group. */
    private sign(unsigned: UnsignedSpaceStatement, standing: Roster) {
        const named = standing.users.some(u => u.userId === unsigned.signer);
        unsigned.via = named ? "" : standing.groups[0]?.groupId ?? "";
        const viaKey = unsigned.via === "" ? undefined : this.groupKeys.get(unsigned.via);
        return signSpaceStatement(unsigned, identities[unsigned.signer].keyPair, viaKey);
    }
    
    private async createSpace(recipients: Recipient[], as: types.cloud.UserId) {
        const roster = this.stateOf(recipients);
        const resourceId = this.helpers.generateResourceId();
        const res = await (await this.apiOf(as)).spaceCreate({
            contextId: testData.contextId,
            resourceId: resourceId,
            recipients: recipients,
            keyId: "space-key-1" as types.core.KeyId,
            keys: this.keysFor(recipients, 1),
            publicMeta: "public" as types.space.SpaceData,
            privateMeta: "private" as types.space.SpaceData,
            statement: this.sign(createStatement(testData.contextId, resourceId, roster, as, identities[as].pub58 as types.cloud.UserPubKey, Crypto.randomBytes(32).toString("hex")), roster),
        });
        return res.spaceId;
    }
    
    private async addStatement(spaceId: types.space.SpaceId, as: types.cloud.UserId, add: Recipient[]) {
        const prior = (await this.apis.contextApi.spaceGet({id: spaceId})).space;
        const added = this.stateOf(add);
        const groups = [...prior.groups, ...added.groups];
        const users = [...prior.users, ...added.users];
        return this.sign({
            spaceId, contextId: testData.contextId, seq: prior.seq + 1, prevDigest: SpaceStatement.digest(prior.statement), op: "add",
            date: Date.now(), keyVersion: prior.keyVersion, keyCommit: prior.statement.keyCommit,
            addedGroups: added.groups, addedUsers: added.users, removedGroups: [], removedUsers: [], refreshedGroups: [],
            rosterHash: SpaceStatement.rosterHash({groups, users}).toString("hex"),
            signer: as, signerPubKey: identities[as].pub58 as types.cloud.UserPubKey, via: "",
        }, prior);
    }
    
    private async apiOf(userId: types.cloud.UserId): Promise<ContextApiClient> {
        if (userId === me) {
            return this.apis.contextApi;
        }
        await this.addUsers();
        let api = this.apis_.get(userId);
        if (!api) {
            const wif = (userId === bob ? bobIdentity : carolIdentity).privWif as string;
            api = new ContextApiClient(await this.helpers.createNewConnection(wif, testData.solutionId));
            this.apis_.set(userId, api);
        }
        return api;
    }
    
    private async addUsers() {
        if (this.usersAdded) {
            return;
        }
        this.helpers.authorizePlainApi();
        for (const [userId, userPubKey] of [[bob, bobIdentity.pub58], [carol, carolIdentity.pub58]] as const) {
            const res = await this.plainApis.contextApi.addUserToContext({
                contextId: testData.contextId,
                userId: userId,
                userPubKey: userPubKey as types.cloud.UserPubKey,
                acl: "ALLOW ALL" as types.cloud.ContextAcl,
            });
            assert(res === "OK", `addUserToContext(${userId}) did not return OK`);
        }
        this.usersAdded = true;
    }
    
    /** janek manages it, bob and carol are its users. */
    private async createGroup(): Promise<types.group.GroupId> {
        await this.addUsers();
        const users = [bob, carol];
        const managers = [me];
        const tree = buildTree(SEATING, 1);
        const resourceId = this.helpers.generateResourceId();
        const groupKey = ECUtils.generateKeyPair();
        const groupPubKey = groupKey.pub58 as unknown as types.cloud.GroupPubKey;
        const res = await this.apis.contextApi.groupCreate({
            contextId: testData.contextId,
            resourceId: resourceId,
            groupPubKey: groupPubKey,
            users: users,
            managers: managers,
            data: "roster" as types.group.GroupData,
            publicMeta: "PUB" as types.group.GroupData,
            privateMeta: "PRIV" as types.group.GroupData,
            keyId: "group-key-1" as types.core.KeyId,
            tree: tree,
            commit: creationStatement(tree, me, {groupId: resourceId, groupPubKey, users, managers}),
        });
        this.groupKeys.set(res.groupId, groupKey.keyPair);
        return res.groupId;
    }
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import type * as elliptic from "elliptic";
import * as types from "../../types";
import { Crypto } from "../../utils/crypto/Crypto";
import { ECUtils } from "../../utils/crypto/ECUtils";
import { Roster, SpaceStatement } from "../../service/cloud/SpaceStatement";
import { SpaceService } from "../../service/cloud/SpaceService";

export type UnsignedSpaceStatement = Omit<types.cloud.SpaceStatement, "signature"|"viaSignature">;

/**
 * Signs a space statement the way the endpoint does: the author's compact ECDSA over SHA-256 of the signed
 * bytes and, when the author acts through a group (`via`), the group's key over the via bytes.
 */
export function signSpaceStatement(unsigned: UnsignedSpaceStatement, signer: elliptic.ec.KeyPair, viaKey?: elliptic.ec.KeyPair): types.cloud.SpaceStatement {
    const sign = (key: elliptic.ec.KeyPair, bytes: Buffer) => ECUtils.signToCompactSignature(key, Crypto.sha256(bytes)).toString("base64") as types.core.Base64;
    return {
        ...unsigned,
        signature: sign(signer, SpaceStatement.signedBytes(unsigned)),
        viaSignature: viaKey ? sign(viaKey, SpaceStatement.viaBytes(unsigned)) : "",
    };
}

/** Statement 1 (op `create`), unsigned, of the space `resourceId` names in the context: `roster` is everybody added. */
export function createStatement(contextId: types.context.ContextId, resourceId: types.core.ClientResourceId, roster: Roster,
    signer: types.cloud.UserId, signerPubKey: types.cloud.UserPubKey, keyCommit = "00".repeat(32)): UnsignedSpaceStatement {
    return {
        spaceId: SpaceService.spaceId(contextId, resourceId), contextId, seq: 1, prevDigest: "", op: "create", date: Date.now(), keyVersion: 1, keyCommit,
        addedGroups: roster.groups, addedUsers: roster.users, removedGroups: [], removedUsers: [], refreshedGroups: [],
        rosterHash: SpaceStatement.rosterHash(roster).toString("hex"), signer, signerPubKey, via: "",
    };
}

/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as contextApi from "./ContextApiTypes";
import * as types from "../../../types";
import * as db from "../../../db/Model";
import type { SpaceView } from "../../../service/cloud/SpaceService";

export class SpaceConverter {
    
    static convertKey(k: db.space.SpaceKey): types.cloud.SpaceKeyEntry {
        return {
            keyVersion: k.keyVersion,
            recipient: k.groupId !== undefined ? {groupId: k.groupId, groupKeyVersion: k.groupKeyVersion!} : {userId: k.userId!},
            data: k.data,
            signature: k.signature,
        };
    }
    
    static convertSpace(view: SpaceView): contextApi.SpaceInfo {
        const space = view.space;
        return {
            id: space.id,
            resourceId: space.clientResourceId,
            contextId: space.contextId,
            creator: space.creator,
            createDate: space.createDate,
            lastModifier: space.lastModifier,
            lastModificationDate: space.lastModificationDate,
            groups: space.groups,
            users: space.users,
            ...(space.rules ? {rules: space.rules} : {}),
            keyId: space.keyId,
            keyVersion: space.keyVersion,
            seq: space.seq,
            statement: space.statement,
            keyIsStale: view.keyIsStale,
            keysPrunedBelow: space.keysPrunedBelow,
            keys: view.keys.map(k => SpaceConverter.convertKey(k)),
            publicMeta: space.publicMeta,
            privateMeta: space.privateMeta,
            publicMetaVersion: space.publicMetaVersion,
            privateMetaVersion: space.privateMetaVersion,
        };
    }
}

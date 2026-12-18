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

/**
 * A Store file's version counts its updates. It is kept in `version`, so `updates` only needs the latest entries; a
 * file written before `version` existed derives it from its history.
 */
export class StoreFileHistory {
    
    static readonly MAX_UPDATES = 100;
    
    static getVersion(file: db.store.StoreFile): types.store.StoreFileVersion {
        return (typeof(file.version) === "number" ? file.version : (file.updates || []).length + 1) as types.store.StoreFileVersion;
    }
    
    /** The `updates` and `version` the file has after `update`. Leaves `file` unchanged. */
    static withUpdate(file: db.store.StoreFile, update: types.store.StoreFileUpdate) {
        return {
            updates: [...(file.updates || []), update].slice(-StoreFileHistory.MAX_UPDATES),
            version: (StoreFileHistory.getVersion(file) + 1) as types.store.StoreFileVersion,
        };
    }
}

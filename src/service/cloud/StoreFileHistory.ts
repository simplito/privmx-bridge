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
 * A Store file's version counts every update it has had. It used to be derived from the length of `updates`, which
 * then had to keep every entry forever: a random-write file (a search index) gains one on every write, so its
 * document grew without bound and every read of the file carried the whole history. The counter lives in `version`
 * and `updates` keeps only the latest entries. A file written before the counter existed derives it the old way.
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

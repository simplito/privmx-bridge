/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import "q2-test";
import * as assert from "assert";
import * as types from "../../../types";
import * as db from "../../../db/Model";
import { StoreFileHistory } from "../../../service/cloud/StoreFileHistory";

function update(i: number): types.store.StoreFileUpdate {
    return {createDate: i as types.core.Timestamp, author: `user${i}` as types.cloud.UserId};
}

function file(updates: number|undefined, version?: number) {
    return {
        updates: updates === undefined ? undefined : Array.from({length: updates}, (_, i) => update(i)),
        version: version,
    } as db.store.StoreFile;
}

describe("StoreFileHistory", () => {
    it("derives the version of a file written before the counter from its updates", () => {
        assert.strictEqual(StoreFileHistory.getVersion(file(undefined)), 1);
        assert.strictEqual(StoreFileHistory.getVersion(file(0)), 1);
        assert.strictEqual(StoreFileHistory.getVersion(file(7)), 8);
    });
    
    it("reads the counter when the file has one, whatever its updates hold", () => {
        assert.strictEqual(StoreFileHistory.getVersion(file(3, 250)), 250);
    });
    
    it("counts every update past the cap while keeping only the latest entries", () => {
        let current = file(undefined);
        for (let i = 0; i < StoreFileHistory.MAX_UPDATES + 25; i++) {
            current = {...current, ...StoreFileHistory.withUpdate(current, update(i))};
        }
        assert.strictEqual(StoreFileHistory.getVersion(current), StoreFileHistory.MAX_UPDATES + 26);
        assert.strictEqual(current.updates!.length, StoreFileHistory.MAX_UPDATES);
        assert.deepStrictEqual(current.updates![current.updates!.length - 1], update(StoreFileHistory.MAX_UPDATES + 24));
        assert.deepStrictEqual(current.updates![0], update(25));
    });
    
    it("continues a legacy file's version and trims its history on the first update", () => {
        const next = StoreFileHistory.withUpdate(file(500), update(500));
        assert.strictEqual(next.version, 502);
        assert.strictEqual(next.updates.length, StoreFileHistory.MAX_UPDATES);
    });
    
    it("leaves the file it is given unchanged", () => {
        const before = file(2);
        StoreFileHistory.withUpdate(before, update(9));
        assert.strictEqual(before.updates!.length, 2);
        assert.strictEqual(before.version, undefined);
    });
});

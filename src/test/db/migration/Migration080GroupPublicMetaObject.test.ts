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
import { Migration080GroupPublicMetaObject } from "../../../db/migration/Migration080GroupPublicMetaObject";
import { IOC } from "../../../service/ioc/IOC";
import { createFake } from "../../testUtils/TestUtils";

const b64 = (text: string) => Buffer.from(text).toString("base64");

/** The migration over a collection of entries: what it read, and what it set on each. */
function migrate(entries: {_id: string, data: unknown}[]) {
    const updates: {id: unknown, update: unknown}[] = [];
    let projection: unknown;
    const collection = {
        find: (_filter: unknown, options: {projection?: unknown}) => {
            projection = options.projection;
            return (async function* () {
                yield* entries;
            })();
        },
        updateOne: async (filter: {_id: unknown}, update: unknown) => {
            updates.push({id: filter._id, update});
        },
    };
    const ioc = createFake<IOC>({
        getMongoDbManager: (() => ({createOrGetCollection: async () => collection})) as never,
    });
    return {run: () => Migration080GroupPublicMetaObject.go(ioc, undefined), updates, projection: () => projection};
}

/**
 * Groups shipped before their public plane was filterable, so every entry written until now carries the client's
 * blob and no queryable copy. Without the backfill a query over a field of the public metadata would pass over
 * every group that existed before the upgrade.
 */
it("gives every entry the copy read from the bytes it already holds", async () => {
    const {run, updates, projection} = migrate([
        {_id: "g1|publicMeta", data: {publicMeta: b64(JSON.stringify({name: "Team"}))}},
        {_id: "g2|publicMeta", data: {publicMeta: b64("not json")}},
        {_id: "g3|publicMeta", data: "PUB"},
        // A copy an endpoint sent beside the bytes: the backfill reads the bytes, as a write does.
        {_id: "g4|publicMeta", data: {publicMeta: b64(JSON.stringify({name: "Team"})), publicMetaObject: {name: "Other"}}},
    ]);
    await run();
    assert.deepStrictEqual(updates, [
        {id: "g1|publicMeta", update: {$set: {publicMetaObject: {name: "Team"}}}},
        {id: "g2|publicMeta", update: {$set: {publicMetaObject: null}}},
        {id: "g3|publicMeta", update: {$set: {publicMetaObject: null}}},
        {id: "g4|publicMeta", update: {$set: {publicMetaObject: {name: "Team"}}}},
    ]);
    assert.deepStrictEqual(projection(), {data: 1}, "the blob is all it reads, so a page of entries stays small");
});

it("re-runs without changing what it wrote", async () => {
    const entry = {_id: "g1|publicMeta", data: {publicMeta: b64(JSON.stringify({name: "Team"}))}};
    const first = migrate([entry]);
    await first.run();
    const again = migrate([{...entry, publicMetaObject: {name: "Team"}} as never]);
    await again.run();
    assert.deepStrictEqual(again.updates, first.updates);
});

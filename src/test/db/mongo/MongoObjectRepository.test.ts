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
import * as mongodb from "mongodb";
import { MongoObjectRepository } from "../../../db/mongo/MongoObjectRepository";

it("a page is read as documents, not as one `$facet` document that a page of large ones overflows", async () => {
    const pipelines: any[][] = [];
    const collection = {
        aggregate: (pipeline: any[]) => {
            pipelines.push(pipeline);
            const counting = "$count" in pipeline[pipeline.length - 1];
            return {toArray: async () => counting ? [{count: 3}] : [{_id: "a"}, {_id: "b"}]};
        },
    } as unknown as mongodb.Collection<any>;
    const repository = new MongoObjectRepository<string, {id: string}>(collection, "id", undefined, undefined as never, undefined as never, "test", new Map());
    const match = {$match: {contextId: "c"}};
    const page = await repository.aggregationX([match], {skip: 2, limit: 2, sortOrder: "desc"}, "id");
    assert.deepStrictEqual(page, {list: [{id: "a"}, {id: "b"}], count: 3});
    assert.ok(!JSON.stringify(pipelines).includes("$facet"));
    assert.deepStrictEqual(pipelines, [
        [match, {$sort: {_id: -1}}, {$skip: 2}, {$limit: 2}],
        [match, {$count: "count"}],
    ]);
});

it("SECURITY: a read inside a transaction is never shared with another, while reads outside one still are", async () => {
    const asked: (mongodb.ClientSession|undefined)[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => release = resolve);
    const collection = {
        findOne: async (_filter: unknown, options: {session?: mongodb.ClientSession}) => {
            asked.push(options.session);
            await gate;
            return {_id: "g"};
        },
        collectionName: "test",
    } as unknown as mongodb.Collection<any>;
    const cache = new Map<string, unknown>();
    const services = [{time: () => undefined}, {addDbRequest: () => undefined}] as const;
    const repo = (session?: mongodb.ClientSession) => new MongoObjectRepository<string, {id: string}>(collection, "id", session,
        services[0] as never, services[1] as never, "test", cache);
    const session = {} as mongodb.ClientSession;
    const reads = [repo().get("g"), repo(session).get("g"), repo().get("g")];
    release();
    const results = await Promise.all(reads);
    assert.deepStrictEqual(results.map(r => r?.id), ["g", "g", "g"]);
    // One query shared by the two reads outside a transaction, one of its own for the transaction's.
    assert.strictEqual(asked.length, 2);
    assert.deepStrictEqual([asked[0], asked[1]], [undefined, session]);
});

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
import { SpaceRepository } from "../../../service/cloud/SpaceRepository";
import { MongoObjectRepository } from "../../../db/mongo/MongoObjectRepository";
import { createFake, createMock } from "../../testUtils/TestUtils";
import * as types from "../../../types";
import * as db from "../../../db/Model";

/**
 * `getPage` serves `spaceList`, and a client filters it by what the space holds in its public metadata.
 *
 * What is asserted is the pipeline: that the caller's query lands *after* the recipient filter cannot be seen
 * from the result of a single query, and a query reaching the wrong field matches nothing rather than failing.
 */

const contextId = "MyContextId" as types.context.ContextId;
const janek = "janek" as types.cloud.UserId;
const LIST_PARAMS: types.core.ListModel = {skip: 0, limit: 100, sortOrder: "asc"};

function createPageRepository() {
    const pipelines: any[][] = [];
    const objectRepository = createFake<MongoObjectRepository<types.space.SpaceId, db.space.Space>>({
        getMatchingPage: (async (stages: any[]) => {
            pipelines.push(stages);
            return {list: [], count: 0};
        }) as never,
    });
    const repository = new SpaceRepository(
        objectRepository,
        createMock<MongoObjectRepository<string, db.space.SpaceKey>>({}) as never,
        createMock<MongoObjectRepository<string, db.space.SpaceStatementEntry>>({}) as never,
        createMock<MongoObjectRepository<types.space.SpaceId, db.space.SpaceTombstone>>({}) as never,
        createMock<MongoObjectRepository<string, db.space.SpaceRung>>({}) as never,
    );
    return {repository, pipelines};
}

it("getPage without a query filters by context and nothing else", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, LIST_PARAMS, "createDate");
    assert.strictEqual(pipelines[0].length, 1, "no query, no extra stage");
    assert.deepStrictEqual(pipelines[0][0], {$match: {contextId: contextId}});
});

it("getPage matches a query against the space's own public metadata, after the recipient filter", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {name: "Team"}}, "createDate", {userId: janek, groupIds: []});
    const [match, query] = pipelines[0];
    assert.strictEqual(pipelines[0].length, 2);
    assert.deepStrictEqual(
        match,
        {$match: {contextId: contextId, $or: [{"users.userId": janek}, {"groups.groupId": {$in: []}}]}},
        "the recipient filter runs first, so a query cannot widen it back",
    );
    assert.deepStrictEqual(
        query,
        {$match: {$and: [{"publicMetaObject.name": "Team"}]}},
        "the query addresses the queryable copy, a field of the space's own document",
    );
});

it("getPage keeps serving a query over the space document's own fields", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {"#creator": janek}}, "createDate");
    assert.deepStrictEqual(pipelines[0][1], {$match: {$and: [{creator: janek}]}});
});

/**
 * A space whose public metadata is not a JSON object has no queryable copy, and Mongo matches a missing path
 * against `null`. Asking for a field that holds `null` must serve the spaces that hold one, not those two.
 */
it("getPage asks a null-valued public-meta query for a field that is there", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {name: null}}, "createDate");
    assert.deepStrictEqual(pipelines[0][1], {$match: {$and: [{"publicMetaObject.name": {$eq: null, $exists: true}}]}});
});

it("getPage leaves a null asked of the space document's own field a plain comparison", async () => {
    const {repository, pipelines} = createPageRepository();
    await repository.getPage(contextId, {...LIST_PARAMS, query: {"#lastModifier": null}}, "createDate");
    assert.deepStrictEqual(pipelines[0][1], {$match: {$and: [{lastModifier: null}]}});
});

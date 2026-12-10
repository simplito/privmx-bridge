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
import { SpaceNotificationService } from "../../../service/cloud/SpaceNotificationService";
import * as types from "../../../types";
import * as db from "../../../db/Model";

it("tells the members of a removed group that they were removed", async () => {
    const asked: types.group.GroupId[][] = [];
    const sentTo: unknown[] = [];
    const jobs: Promise<void>[] = [];
    const service = new SpaceNotificationService(
        {addJob: (f: () => Promise<void>) => jobs.push(f())} as never,
        {sendCloudEventAtChannel: (keys: unknown[]) => sentTo.push(...keys)} as never,
        {
            createContextRepository: () => ({get: async () => null}),
            createGroupRepository: () => ({getGranteeView: async (ids: types.group.GroupId[]) => {
                asked.push(ids);
                return {groupsByUser: new Map(ids.includes("gone" as types.group.GroupId) ? [["bob", ["gone"]]] : [])};
            }}),
            createContextUserRepository: () => ({getUsers: async (_c: unknown, ids: string[]) => ids.map(id => ({userPubKey: "pub:" + id}))}),
        } as never,
        {} as never,
    );
    const space = {id: "s", contextId: "c", groups: [{groupId: "stays"}], users: [{userId: "alice"}]} as unknown as db.space.Space;
    service.sendUpdatedSpace(space, "recipientsRemoved", [], ["gone" as types.group.GroupId]);
    await Promise.all(jobs);
    assert.deepStrictEqual(asked, [["stays", "gone"]]);
    assert.deepStrictEqual(sentTo, ["pub:alice", "pub:bob"]);
});

it("tells the backend a space was deleted with its context, under the solution the context had", async () => {
    const toBackend: unknown[] = [];
    const toRecipients: unknown[] = [];
    const jobs: Promise<void>[] = [];
    const service = new SpaceNotificationService(
        {addJob: (f: () => Promise<void>) => jobs.push(f())} as never,
        {sendCloudEventAtChannel: (_keys: unknown, target: {channel: string}, event: {channel: string, type: string}) => toRecipients.push([target.channel, event.channel, event.type])} as never,
        {
            createContextRepository: () => ({get: async () => null}),
            createGroupRepository: () => ({getGranteeView: async () => ({groupsByUser: new Map()})}),
            createContextUserRepository: () => ({getUsers: async () => []}),
        } as never,
        {sendToPlainUsers: (solution: string, event: {type: string}) => toBackend.push([solution, event.type])} as never,
    );
    service.sendDeletedSpace({id: "s", contextId: "c", groups: [], users: []} as unknown as db.space.Space, "sol" as types.cloud.SolutionId);
    await Promise.all(jobs);
    assert.deepStrictEqual(toBackend, [["sol", "spaceDeleted"]]);
    assert.deepStrictEqual(toRecipients, [["context/spaces/delete", "context", "spaceDeleted"]], "the same event to the recipients");
});

it("one path, one event type: created on create, every change (keyStale and the removed's own notice too) on update, deletion on delete", async () => {
    const toBackend: unknown[] = [];
    const toRecipients: unknown[] = [];
    const jobs: Promise<void>[] = [];
    const space = {id: "s", contextId: "c", keyVersion: 1, publicMetaVersion: 1, privateMetaVersion: 1, groups: [{groupId: "g"}], users: []} as unknown as db.space.Space;
    const service = new SpaceNotificationService(
        {addJob: (f: () => Promise<void>) => jobs.push(f())} as never,
        {sendCloudEventAtChannel: (_keys: unknown, target: {channel: string}, event: {type: string, data: {changeKind?: string}}) =>
            toRecipients.push([target.channel, event.type, event.data.changeKind])} as never,
        {
            createContextRepository: () => ({get: async () => ({solution: "sol"})}),
            createGroupRepository: () => ({getGranteeView: async () => ({groupsByUser: new Map()})}),
            createContextUserRepository: () => ({getUsers: async () => []}),
            createSpaceRepository: () => ({forEachByGroup: async (_g: unknown, f: (x: db.space.Space) => void) => f(space)}),
        } as never,
        {sendToPlainUsers: (_solution: string, event: {channel: string, type: string, data: {changeKind?: string}}) => toBackend.push([event.channel, event.type, event.data.changeKind])} as never,
    );
    service.sendCreatedSpace(space);
    const kinds = ["recipientsAdded", "recipientsRemoved", "keyRotated", "metaUpdated", "rolesChanged", "rulesUpdated"] as const;
    for (const kind of kinds) {
        service.sendUpdatedSpace(space, kind, kind === "recipientsRemoved" ? ["gone" as types.cloud.UserId] : []);
    }
    service.sendKeyStaleOfGroup("g" as types.group.GroupId);
    service.sendDeletedSpace(space);
    await Promise.all(jobs);
    await Promise.all(jobs);
    // The jobs run concurrently: compared regardless of order.
    const sorted = (x: unknown[]) => x.map(e => JSON.stringify(e)).sort();
    const updated = [...kinds, "keyStale"].map(kind => ["context/spaces/update", "spaceUpdated", kind]);
    assert.deepStrictEqual(sorted(toRecipients), sorted([["context/spaces/create", "spaceCreated", "created"], ...updated, ["context/spaces/delete", "spaceDeleted", undefined]]));
    assert.deepStrictEqual(sorted(toBackend), sorted([["space", "spaceCreated", "created"], ...updated.map(([, type, kind]) => ["space", type, kind]), ["space", "spaceDeleted", undefined]]));
});

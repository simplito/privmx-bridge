/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import "q2-test";
import { StreamService } from "../../../service/cloud/StreamService";
import * as db from "../../../db/Model";
import * as types from "../../../types";
import { hasNoCalls, hasOneCall } from "../../testUtils/TestUtils";

const HOST = "localhost" as types.core.Host;
const CONTEXT = "ctx" as types.context.ContextId;
const SOLUTION = "sol" as types.cloud.SolutionId;
const ROOM = { id: "R" as types.stream.StreamRoomId, janusRoomId: 4321 } as db.stream.StreamRoom;

function build(fake: boolean) {
    const streamRoomRepo = {
        deleteOneByOneByContext: mockFn(async (_contextId: unknown, func: (room: db.stream.StreamRoom) => Promise<void>) => func(ROOM)),
    };
    const repositoryFactory = { createStreamRoomRepository: mockFn(() => streamRoomRepo) };
    const notifications = { sendStreamRoomDeleted: mockFn(() => undefined) };
    const watcher = { releaseRoom: mockFn(async () => undefined) };
    // A media server that accepted the connection but never answers.
    const adminJanus = { withJanus: mockFn(() => new Promise(() => undefined)) };
    const config = { streams: { mediaServer: { fake } } };
    const service = new StreamService(
        repositoryFactory as never, HOST, null as never, null as never, notifications as never, null as never,
        null as never, null as never, config as never, null as never, adminJanus as never, null as never, watcher as never,
    );
    return { service, notifications, watcher, adminJanus };
}

describe("StreamService releasing the media of deleted rooms", () => {
    it("does not wait for a silent media server to destroy the videoroom", async () => {
        const { service, notifications, watcher, adminJanus } = build(false);
        const outcome = await Promise.race([
            service.deleteStreamRoomsByContext(CONTEXT, SOLUTION).then(() => "done"),
            new Promise(resolve => setTimeout(() => resolve("stuck"), 100)),
        ]);
        
        expect(outcome).toBe("done");
        hasOneCall(adminJanus.withJanus);
        hasOneCall(watcher.releaseRoom);
        expect(watcher.releaseRoom.mock.calls[0]?.[2]).toBe(ROOM.janusRoomId);
        hasOneCall(notifications.sendStreamRoomDeleted);
    });
    
    it("with a fake media server keeps the shared plugin handle and destroys nothing", async () => {
        const { service, notifications, watcher, adminJanus } = build(true);
        await service.deleteStreamRoomsByContext(CONTEXT, SOLUTION);
        
        hasNoCalls(adminJanus.withJanus);
        expect(watcher.releaseRoom.mock.calls[0]?.[2]).toBe(null);
        hasOneCall(notifications.sendStreamRoomDeleted);
    });
});

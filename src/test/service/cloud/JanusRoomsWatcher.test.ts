/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import "q2-test";
import { JanusRoomsWatcher } from "../../../service/cloud/JanusRoomsWatcher";
import { JanusRoomsWatcherCache } from "../../../cluster/master/ipcServices/JanusRoomsWatcherCache";
import { JanusConnector } from "../../../service/cloud/JanusConnector";
import { JobService } from "../../../service/job/JobService";
import { RepositoryFactory } from "../../../db/RepositoryFactory";
import { Logger } from "../../../service/log/Logger";
import { StreamRoomId } from "../../../types/stream";
import { UserId } from "../../../types/cloud";
import * as db from "../../../db/Model";
import { empty, hasNoCalls, hasOneCall } from "../../testUtils/TestUtils";

const HOST = "localhost";
const ROOM = "R" as StreamRoomId;
const JANUS_ROOM = 4321;
const USER_A = "userA" as UserId;

function room(state: db.stream.StreamRoom["state"]): db.stream.StreamRoom {
    return { id: ROOM, janusRoomId: JANUS_ROOM, state } as db.stream.StreamRoom;
}

function build(streamRoom: db.stream.StreamRoom | null, roomIsEmptyAfterLeave = true) {
    const logger = { debug: mockFn(empty), warning: mockFn(empty), error: mockFn(empty), out: mockFn(empty) };
    const cache = {
        removeSubscriber: mockFn(async () => roomIsEmptyAfterLeave),
        removeRoomWatcher: mockFn(async () => JANUS_ROOM as number | undefined),
    };
    const streamRoomRepo = {
        get: mockFn(async () => streamRoom),
        closeStreamRoom: mockFn(async () => undefined),
    };
    const repositoryFactory = {
        withTransaction: mockFn(async (func: (session: unknown) => Promise<unknown>) => func(null)),
        createStreamRoomRepository: mockFn(() => streamRoomRepo),
    };
    // The connector and the job service are only touched when the watcher talks to Janus,
    // which these tests never make it do.
    const watcher = new JanusRoomsWatcher(
        cache as unknown as JanusRoomsWatcherCache,
        logger as unknown as Logger,
        null as unknown as JanusConnector,
        null as unknown as JobService,
        repositoryFactory as unknown as RepositoryFactory,
    );
    return { watcher, cache, streamRoomRepo, logger };
}

describe("JanusRoomsWatcher room release", () => {
    it("releases the watcher state of a room that was deleted mid-call", async () => {
        // The room is gone from the database, so there is nothing left to close - but its cached
        // publishers, members and the plugin handle would leak forever if we stopped here.
        const { watcher, cache, streamRoomRepo } = build(null);
        await watcher.removeSubscriber(HOST, ROOM, USER_A);
        
        hasNoCalls(streamRoomRepo.closeStreamRoom);
        hasOneCall(cache.removeRoomWatcher);
        expect(cache.removeRoomWatcher.mock.calls[0]?.[0]?.streamRoomId).toBe(ROOM);
    });
    
    it("closes an open room and releases its watcher state", async () => {
        const { watcher, cache, streamRoomRepo } = build(room("open"));
        await watcher.removeSubscriber(HOST, ROOM, USER_A);
        
        hasOneCall(streamRoomRepo.closeStreamRoom);
        hasOneCall(cache.removeRoomWatcher);
    });
    
    it("releases the watcher state of an already closed room without closing it again", async () => {
        const { watcher, cache, streamRoomRepo } = build(room("closed"));
        await watcher.removeSubscriber(HOST, ROOM, USER_A);
        
        hasNoCalls(streamRoomRepo.closeStreamRoom);
        hasOneCall(cache.removeRoomWatcher);
    });
    
    it("leaves the room alone while it still has members", async () => {
        const { watcher, cache, streamRoomRepo } = build(room("open"), false);
        await watcher.removeSubscriber(HOST, ROOM, USER_A);
        
        hasNoCalls(streamRoomRepo.closeStreamRoom);
        hasNoCalls(cache.removeRoomWatcher);
    });
    
    it("releaseRoom swallows cache failures so a delete is never blocked by cleanup", async () => {
        const { watcher, cache, logger } = build(null);
        cache.removeRoomWatcher = mockFn(async () => {
            throw new Error("ipc down");
        });
        
        await watcher.releaseRoom(HOST, ROOM, JANUS_ROOM);
        hasOneCall(logger.error);
    });
    
    it("releaseRoom detaches the plugin handle, falling back to the cached janus room id", async () => {
        const { watcher, janusApi } = withHandle(build(null));
        await watcher.releaseRoom(HOST, ROOM);
        hasOneCall(janusApi.detach);
    });
    
    it("releaseRoom with null keeps the plugin handle shared by a fake media server", async () => {
        const { watcher, cache, janusApi } = withHandle(build(null));
        await watcher.releaseRoom(HOST, ROOM, null);
        hasOneCall(cache.removeRoomWatcher);
        hasNoCalls(janusApi.detach);
    });
});

/** Gives the watcher a live Janus connection with a plugin handle joined to JANUS_ROOM. */
function withHandle<T extends ReturnType<typeof build>>(built: T) {
    const janusApi = { detach: mockFn(async () => undefined) };
    const internals = built.watcher as unknown as { janusConnection: unknown, mainSessionId: number, roomHandles: Map<number, number> };
    internals.janusConnection = { janusApi };
    internals.mainSessionId = 1;
    internals.roomHandles.set(JANUS_ROOM, 7);
    return { ...built, janusApi };
}

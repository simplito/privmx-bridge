/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/unbound-method */
import "q2-test";
import { JanusEventDispatcher } from "../../../service/cloud/JanusEventDispatcher";
import { JanusNotificationParser } from "../../../service/cloud/JanusNotificationParser";
import { JanusVideoRoomMapper } from "../../../service/cloud/JanusVideoRoomMapper";
import { isPublishingSession } from "../../../service/cloud/JanusContext";
import { JanusSession } from "../../../CommonTypes";
import { Logger } from "../../../service/log/Logger";
import { LoggerFactory } from "../../../service/log/LoggerFactory";
import { RepositoryFactory } from "../../../db/RepositoryFactory";
import { StreamNotificationService } from "../../../service/cloud/StreamNotificationService";
import { JanusRoomsWatcher } from "../../../service/cloud/JanusRoomsWatcher";
import { createMock, empty, hasNoCalls, hasOneCall } from "../../testUtils/TestUtils";
import { PromiseUtils } from "../../../utils/PromiseUtils";

function noopLogger(): Logger {
    return createMock<Logger>({ debug: mockFn(empty), warning: mockFn(empty), error: mockFn(empty), out: mockFn(empty) });
}

function build() {
    const logger = noopLogger();
    const loggerFactory = createMock<LoggerFactory>({ createLogger: mockFn(() => logger) as any });
    const streamRoomRepo = { get: mockFn(async () => ({ id: "R", users: ["U"], managers: [] })) };
    const repositoryFactory = createMock<RepositoryFactory>({ createStreamRoomRepository: mockFn(() => streamRoomRepo) as any });
    const notifications = createMock<StreamNotificationService>({
        sendStreamRoomReofferSingleEvent: mockFn(empty),
        sendStreamPublishedEvent: mockFn(empty),
        sendStreamUnpublishedEvent: mockFn(empty),
        sendStreamUnsubscribedEvent: mockFn(empty),
        sendStreamRoomLeftEvent: mockFn(empty),
    });
    const parser = new JanusNotificationParser(loggerFactory);
    const janusRoomsWatcher = createMock<JanusRoomsWatcher>({
        removeSubscriber: mockFn(async () => undefined) as any,
        removeSessionFromWatch: mockFn(async () => undefined) as any,
    });
    const dispatcher = new JanusEventDispatcher(loggerFactory, repositoryFactory, notifications, parser, new JanusVideoRoomMapper(), janusRoomsWatcher, "localhost" as any);
    return { dispatcher, notifications, janusRoomsWatcher };
}

function session(type: "main" | "subscriber", overrides: Partial<JanusSession> = {}): JanusSession {
    return {
        source: `${type}/1`,
        type,
        streamRoomId: "R" as any,
        userId: "U" as any,
        session: { id: 5 as any, handle: 1 as any },
        keepAlivePinger: null as any,
        streamsToAccept: [],
        publishedStreams: [],
        streamPublishedEventEmitted: false,
        peerConnectionEstablished: false,
        subscriptions: [],
        janusPublisherId: undefined,
        addStreamsOffer: empty as any,
        acceptStreamsOffer: empty as any,
        keepPublishedStream: empty as any,
        removePublishedStream: empty as any,
        addSubscriptions: empty as any,
        removeSubscriptions: empty as any,
        ...overrides,
    };
}

function websocketWith(sess: JanusSession | undefined) {
    const ctx = { findJanusSessionByIdOrReturnNull: () => sess };
    return {
        ex: {
            janus: { ws1: { janusContextPromise: Promise.resolve(ctx) } },
            sessions: [{ wsId: "ws1" }],
        },
    } as any;
}

function notification(videoroom: string, extra: Record<string, unknown> = {}) {
    return { janus: "event", session_id: 5, plugindata: { data: { videoroom, ...extra } }, jsep: { type: "offer", sdp: "x" } };
}

function webrtcup() {
    return { janus: "webrtcup", session_id: 5 };
}

function publishingMain(): JanusSession {
    return session("main", { janusPublisherId: 1 as any, publishedStreams: [{ id: 1, display: "U", streams: [{ type: "audio", mid: "0", mindex: 0 }] } as any] });
}

describe("isPublishingSession", () => {
    it("is true only for a main session with a publisher id and live streams", () => {
        expect(isPublishingSession(session("main", { janusPublisherId: 1 as any, publishedStreams: [{ id: 1 } as any] }))).toBe(true);
        expect(isPublishingSession(session("main", { janusPublisherId: 1 as any, publishedStreams: [] }))).toBe(false);
        expect(isPublishingSession(session("main", { janusPublisherId: undefined, publishedStreams: [{ id: 1 } as any] }))).toBe(false);
        expect(isPublishingSession(session("subscriber", { janusPublisherId: 1 as any, publishedStreams: [{ id: 1 } as any] }))).toBe(false);
    });
});

describe("JanusEventDispatcher.handleJanusNotification", () => {
    it("translates a subscriber `updated` into a single re-offer event", async () => {
        const { dispatcher, notifications } = build();
        await dispatcher.handleJanusNotification(notification("updated"), websocketWith(session("subscriber")), "ws1" as any);
        hasOneCall(notifications.sendStreamRoomReofferSingleEvent as any);
    });
    
    it("ignores publishers/unpublished/leaving (covered by broadcast events)", async () => {
        for (const data of [notification("event", { publishers: [] }), notification("event", { unpublished: 1 }), notification("event", { leaving: 1 })]) {
            const { dispatcher, notifications } = build();
            await dispatcher.handleJanusNotification(data, websocketWith(session("main")), "ws1" as any);
            hasNoCalls(notifications.sendStreamRoomReofferSingleEvent as any);
        }
    });
    
    it("emits streamPublished when a publishing main session reports webrtcup", async () => {
        const { dispatcher, notifications } = build();
        await dispatcher.handleJanusNotification(webrtcup(), websocketWith(publishingMain()), "ws1" as any);
        hasOneCall(notifications.sendStreamPublishedEvent as any);
    });
    
    it("does not emit streamPublished on webrtcup before anything was published", async () => {
        const { dispatcher, notifications } = build();
        await dispatcher.handleJanusNotification(webrtcup(), websocketWith(session("main")), "ws1" as any);
        hasNoCalls(notifications.sendStreamPublishedEvent as any);
    });
    
    it("marks the session's PeerConnection established on webrtcup", async () => {
        const { dispatcher } = build();
        const sess = publishingMain();
        await dispatcher.handleJanusNotification(webrtcup(), websocketWith(sess), "ws1" as any);
        expect(sess.peerConnectionEstablished).toBe(true);
    });
    
    it("emits this session's published stream, not the last array element", async () => {
        const { dispatcher, notifications } = build();
        const sess = session("main", {
            janusPublisherId: 1 as any,
            publishedStreams: [
                { id: 1, display: "U", streams: [{ type: "audio", mid: "0", mindex: 0 }] } as any,
                { id: 99, display: "U", streams: [{ type: "video", mid: "1", mindex: 1 }] } as any,
            ],
        });
        await dispatcher.handleJanusNotification(webrtcup(), websocketWith(sess), "ws1" as any);
        hasOneCall(notifications.sendStreamPublishedEvent as any);
        const emitted = (notifications.sendStreamPublishedEvent as any).mock.calls[0][1];
        expect(emitted.stream.id).toBe(1);
    });
    
    it("does not translate `updated` for a main (publisher) session", async () => {
        const { dispatcher, notifications } = build();
        await dispatcher.handleJanusNotification(notification("updated"), websocketWith(session("main")), "ws1" as any);
        hasNoCalls(notifications.sendStreamRoomReofferSingleEvent as any);
    });
});

describe("JanusEventDispatcher.emitDisconnectEventsForSessions", () => {
    it("emits streamUnpublished for publishing sessions and one streamRoomLeft per room+user", async () => {
        const { dispatcher, notifications, janusRoomsWatcher } = build();
        dispatcher.emitDisconnectEventsForSessions([
            session("main", { janusPublisherId: 9 as any, publishedStreams: [{ id: 9 } as any] }),
            session("subscriber"),
        ]);
        await PromiseUtils.wait(50);
        hasOneCall(notifications.sendStreamUnpublishedEvent as any);
        hasOneCall(notifications.sendStreamRoomLeftEvent as any);
        hasOneCall(janusRoomsWatcher.removeSubscriber as any);
    });
    
    it("emits only streamRoomLeft when nothing was publishing", async () => {
        const { dispatcher, notifications } = build();
        dispatcher.emitDisconnectEventsForSessions([session("main")]);
        await PromiseUtils.wait(50);
        hasNoCalls(notifications.sendStreamUnpublishedEvent as any);
        hasOneCall(notifications.sendStreamRoomLeftEvent as any);
    });
    
    it("emits streamUnsubscribed for a subscriber session that still held subscriptions", async () => {
        const { dispatcher, notifications } = build();
        dispatcher.emitDisconnectEventsForSessions([session("subscriber", { subscriptions: [{ streamId: 7 as any }] })]);
        await PromiseUtils.wait(50);
        hasOneCall(notifications.sendStreamUnsubscribedEvent as any);
        hasOneCall(notifications.sendStreamRoomLeftEvent as any);
    });
    
    it("does not emit streamUnsubscribed for a subscriber with no remaining subscriptions", async () => {
        const { dispatcher, notifications } = build();
        dispatcher.emitDisconnectEventsForSessions([session("subscriber")]);
        await PromiseUtils.wait(50);
        hasNoCalls(notifications.sendStreamUnsubscribedEvent as any);
    });
    
    it("drops the publisher from the watcher cache without waiting for an event from Janus", async () => {
        const { dispatcher, janusRoomsWatcher } = build();
        dispatcher.emitDisconnectEventsForSessions([session("main", { janusPublisherId: 9 as any })]);
        await PromiseUtils.wait(50);
        hasOneCall(janusRoomsWatcher.removeSessionFromWatch as any);
        expect((janusRoomsWatcher.removeSessionFromWatch as any).mock.calls[0][0]).toEqual({ host: "localhost", streamRoomId: "R", publisherId: 9 });
    });
    
    it("does not touch the watcher cache for a main session that never joined a Janus room", async () => {
        const { dispatcher, janusRoomsWatcher } = build();
        dispatcher.emitDisconnectEventsForSessions([session("main"), session("subscriber", { janusPublisherId: 9 as any })]);
        await PromiseUtils.wait(50);
        hasNoCalls(janusRoomsWatcher.removeSessionFromWatch as any);
    });
});

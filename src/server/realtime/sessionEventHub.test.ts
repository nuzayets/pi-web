import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { SessionStatus, SessionUiEvent } from "../../shared/apiTypes.js";
import { toolTextFromContent } from "../../shared/sessionToolText.js";
import { SessionMediaIndex } from "../sessions/sessionMediaIndex.js";
import { SessionEventHub, type RealtimeSocket } from "./sessionEventHub.js";

const mediaScope = { id: "s1", cwd: "/workspace" };

class FakeSocket extends EventEmitter implements RealtimeSocket {
  readonly OPEN = 1;
  readyState = this.OPEN;
  send = vi.fn();
  terminate = vi.fn();
}

function sessionStatus(patch: Partial<SessionStatus> = {}): SessionStatus {
  return {
    sessionId: "s1",
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    pendingMessageCount: 0,
    queuedMessages: [],
    messageCount: 1,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    ...patch,
  };
}

function contentOf(frame: unknown): unknown {
  return typeof frame === "object" && frame !== null && "content" in frame ? frame.content : undefined;
}

function publishStatusOnBothChannels(hub: SessionEventHub, status: SessionStatus): void {
  hub.publish(status.sessionId, { type: "status.update", status });
  hub.publishGlobal({ type: "status.update", status });
}

describe("SessionEventHub", () => {
  it("counts only open session sockets before the close event arrives", () => {
    const hub = new SessionEventHub();
    const socket = new FakeSocket();
    hub.add("s1", socket);
    expect(hub.hasSessionSubscribers("s1")).toBe(true);
    socket.readyState = 3;
    expect(hub.hasSessionSubscribers("s1")).toBe(false);
  });

  it("publishes session events only to sockets for that session", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const otherSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.add("s2", otherSocket);

    hub.publish("s1", { type: "assistant.delta", text: "hello" });

    expect(sessionSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "assistant.delta", text: "hello", seq: 1 }));
    expect(otherSocket.send).not.toHaveBeenCalled();
  });

  it("keeps notification inbox events session-scoped and sequence-stamped", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const otherSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.add("s2", otherSocket);
    const notification = { id: "daemon-test:1", message: "notice", truncated: false, severity: "warning" as const, receivedAt: "2026-01-01T00:00:00.000Z", order: 1 };
    const summary = { sessionId: "s1", cwd: "/workspace", inboxRevision: 1, retainedCount: 1, discardedCount: 0, highestSeverity: "warning" as const };

    hub.publish("s1", {
      type: "notifications.inbox",
      daemonInstanceId: "daemon-test",
      catalogRevision: 1,
      summary,
      dismissThrough: { order: 1, overflowWatermark: 0 },
      delta: { kind: "added", notification },
    });

    expect(sessionSocket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "notifications.inbox",
      daemonInstanceId: "daemon-test",
      catalogRevision: 1,
      summary,
      dismissThrough: { order: 1, overflowWatermark: 0 },
      delta: { kind: "added", notification },
      seq: 1,
    }));
    expect(otherSocket.send).not.toHaveBeenCalled();
  });

  it("omits thinking signatures from final-message payloads without mutating source events", () => {
    const hub = new SessionEventHub();
    const socket = new FakeSocket();
    hub.add("s1", socket);
    const thinkingBlock = { type: "thinking", thinking: "private chain", thinkingSignature: "opaque-provider-payload", redacted: true };
    const message = { role: "assistant", content: [thinkingBlock, { type: "text", text: "visible answer" }] };

    hub.publish("s1", { type: "message.end", message });

    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "message.end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "private chain", redacted: true }, { type: "text", text: "visible answer" }] },
      seq: 1,
    }));
    expect(thinkingBlock.thinkingSignature).toBe("opaque-provider-payload");
  });

  it("negotiates image references independently per subscriber with one shared watermark", () => {
    const hub = new SessionEventHub();
    const inline = new FakeSocket();
    const reference = new FakeSocket();
    hub.add("s1", inline);
    hub.add("s1", reference, "reference");
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    const thinking = { type: "thinking", thinking: "working", thinkingSignature: "secret" };
    const source = { role: "assistant", content: [thinking, image] };
    const imageReference = hub.mediaIndex.reference(mediaScope, image);
    hub.publish("s1", { type: "message.end", message: source }, mediaScope);
    expect(JSON.parse(String(inline.send.mock.calls[0]?.[0]))).toEqual({ type: "message.end", message: { ...source, content: [{ type: "thinking", thinking: "working" }, image] }, seq: 1 });
    expect(JSON.parse(String(reference.send.mock.calls[0]?.[0]))).toEqual({ type: "message.end", message: { ...source, content: [{ type: "thinking", thinking: "working" }, imageReference] }, seq: 1 });
    const tool = { type: "tool.update" as const, toolName: "read", toolCallId: "call", text: "[image]", content: [image] };
    hub.publish("s1", tool, mediaScope);
    expect(inline.send).toHaveBeenLastCalledWith(JSON.stringify({ ...tool, seq: 2 }));
    expect(reference.send).toHaveBeenLastCalledWith(JSON.stringify({ ...tool, content: [imageReference], seq: 2 }));
    reference.emit("close");
    hub.publish("s1", { ...tool, type: "tool.end", isError: false }, mediaScope);
    expect(reference.send).toHaveBeenCalledTimes(2);
    expect(hub.currentSeq("s1")).toBe(3);
    expect(source.content).toEqual([thinking, image]);
    expect(thinking.thinkingSignature).toBe("secret");
  });

  it("omits tool text only for derived-text subscribers whose content rebuilds it, with legacy frames and seq unchanged", () => {
    const hub = new SessionEventHub();
    const legacyInline = new FakeSocket();
    const legacyReference = new FakeSocket();
    const derivedReference = new FakeSocket();
    const derivedInline = new FakeSocket();
    hub.add("s1", legacyInline);
    hub.add("s1", legacyReference, "reference");
    hub.add("s1", derivedReference, "reference", "derived");
    hub.add("s1", derivedInline, undefined, "derived");
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    const imageReference = hub.mediaIndex.reference(mediaScope, image);
    if (imageReference === undefined) throw new Error("Expected image reference");
    const text = "naïve 🚀 \ud800";
    const derivable: SessionUiEvent[] = [
      { type: "tool.update", toolName: "bash", toolCallId: "call", text: "", content: [] },
      { type: "tool.update", toolName: "read", toolCallId: "call", text: `${text}\n[image]\nlast`, content: [{ type: "text", text }, { type: "text", text: "" }, image, { type: "text", text: "last" }], details: { truncation: { content: text } } },
      { type: "tool.end", toolName: "bash", toolCallId: "call", text: "done", content: [{ type: "text", text: "done" }], isError: false },
    ];
    const kept: SessionUiEvent[] = [
      { type: "tool.end", toolName: "bash", toolCallId: "call", text: "summary", content: [{ type: "text", text: "full" }], isError: false },
      { type: "tool.update", toolName: "mcp", toolCallId: "call", text: "resource", content: [{ type: "resource", text: "resource" }] },
      { type: "tool.end", toolName: "bash", toolCallId: "call", text: "", isError: true },
      { type: "assistant.delta", text: "hello" },
    ];
    for (const event of [...derivable, ...kept]) hub.publish("s1", event, mediaScope);

    // Reference projection replaces only the image object inside an otherwise identical frame.
    const reference = (frame: string) => frame.replaceAll(JSON.stringify(image), JSON.stringify(imageReference));
    [...derivable, ...kept].forEach((event, index) => {
      const seq = index + 1;
      const legacyFrame = JSON.stringify({ ...event, seq });
      expect(legacyInline.send).toHaveBeenNthCalledWith(seq, legacyFrame);
      expect(legacyReference.send).toHaveBeenNthCalledWith(seq, reference(legacyFrame));
      if (index < derivable.length && (event.type === "tool.update" || event.type === "tool.end")) {
        const { text: omitted, ...lean } = event;
        const derivedFrame = JSON.stringify({ ...lean, seq });
        expect(derivedInline.send).toHaveBeenNthCalledWith(seq, derivedFrame);
        expect(derivedReference.send).toHaveBeenNthCalledWith(seq, reference(derivedFrame));
        for (const frame of [derivedFrame, reference(derivedFrame)]) expect(toolTextFromContent(contentOf(JSON.parse(frame)))).toBe(omitted);
      } else {
        expect(derivedInline.send).toHaveBeenNthCalledWith(seq, legacyFrame);
        expect(derivedReference.send).toHaveBeenNthCalledWith(seq, reference(legacyFrame));
      }
    });
    expect(hub.currentSeq("s1")).toBe(derivable.length + kept.length);
  });

  it("binds transient live images to the explicit workspace without decoding, even with no subscribers", () => {
    const decode = vi.fn((source: string) => Buffer.from(source, "base64"));
    const hub = new SessionEventHub(new SessionMediaIndex({ decode }));
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    hub.publish("s1", { type: "tool.end", toolName: "read", toolCallId: "call", text: "[image]", content: [image], isError: false }, mediaScope);
    const projected = hub.mediaIndex.reference(undefined, image);
    if (projected === undefined) throw new Error("Expected image reference");
    const id = projected.mediaId;
    expect(hub.mediaIndex.get({ ...mediaScope, cwd: "/other" }, id)).toBeUndefined();
    expect(decode).not.toHaveBeenCalled();
    expect(hub.mediaIndex.get(mediaScope, id)).toEqual({ data: Buffer.from([1, 2, 3]), mimeType: "image/png" });
    expect(decode).toHaveBeenCalledExactlyOnceWith(image.data);
    hub.mediaIndex.clear();
    hub.publish("s1", { type: "message.append", message: { role: "user", content: [image] } });
    expect(hub.mediaIndex.get(mediaScope, id)).toBeUndefined(); // No implicit id-only binding.
  });

  it("removes session sockets on close and skips non-open sockets", () => {
    const hub = new SessionEventHub();
    const closed = new FakeSocket();
    const removed = new FakeSocket();
    closed.readyState = 3;
    hub.add("s1", closed);
    hub.add("s1", removed);
    removed.emit("close");

    hub.publish("s1", { type: "session.error", message: "boom" });

    expect(closed.send).not.toHaveBeenCalled();
    expect(removed.send).not.toHaveBeenCalled();
  });

  it("terminates a failed session socket without disrupting healthy delivery or sequence watermarks", () => {
    const hub = new SessionEventHub();
    const failed = new FakeSocket();
    const healthy = new FakeSocket();
    failed.send.mockImplementation(() => { throw new Error("socket closed"); });
    hub.add("s1", failed);
    hub.add("s1", healthy);

    hub.publish("s1", { type: "assistant.delta", text: "hello" });

    expect(failed.send).toHaveBeenCalledOnce();
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(healthy.send).toHaveBeenCalledWith(JSON.stringify({ type: "assistant.delta", text: "hello", seq: 1 }));
    expect(hub.currentSeq("s1")).toBe(1);

    failed.send.mockClear();
    hub.publish("s1", { type: "assistant.delta", text: "again" });

    expect(failed.send).not.toHaveBeenCalled();
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(healthy.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "assistant.delta", text: "again", seq: 2 }));
    expect(hub.currentSeq("s1")).toBe(2);
  });

  it("publishes global events only to global sockets", () => {
    const hub = new SessionEventHub();
    const globalSocket = new FakeSocket();
    const sessionSocket = new FakeSocket();
    hub.addGlobal(globalSocket);
    hub.add("s1", sessionSocket);

    const status = {
      sessionId: "s1",
      isStreaming: false,
      isCompacting: false,
      isBashRunning: false,
      pendingMessageCount: 0,
      queuedMessages: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
    };

    hub.publishGlobal({ type: "status.update", status });

    expect(globalSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "status.update", status }));
    expect(sessionSocket.send).not.toHaveBeenCalled();
  });

  it("publishes authoritative unread deltas only to global sockets", () => {
    const hub = new SessionEventHub();
    const globalSocket = new FakeSocket();
    const sessionSocket = new FakeSocket();
    hub.addGlobal(globalSocket);
    hub.add("s1", sessionSocket);
    const event = {
      type: "sessions.unread" as const,
      catalogId: "catalog-test",
      catalogRevision: 3,
      sessionId: "s1",
      cwd: "/workspace",
      unread: { sessionId: "s1", cwd: "/workspace", completionOrder: 2, completedAt: "2026-07-20T00:00:00.000Z" },
    };

    hub.publishGlobal(event);

    expect(globalSocket.send).toHaveBeenCalledWith(JSON.stringify(event));
    expect(sessionSocket.send).not.toHaveBeenCalled();
  });

  it("publishes notification summaries only to global sockets", () => {
    const hub = new SessionEventHub();
    const globalSocket = new FakeSocket();
    const sessionSocket = new FakeSocket();
    hub.addGlobal(globalSocket);
    hub.add("s1", sessionSocket);
    const summary = { sessionId: "s1", cwd: "/workspace", inboxRevision: 1, retainedCount: 1, discardedCount: 0, highestSeverity: "warning" as const };

    hub.publishNotificationSummary({
      type: "notifications.summary",
      daemonInstanceId: "daemon-test",
      catalogRevision: 1,
      summary,
    });

    expect(globalSocket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "notifications.summary",
      daemonInstanceId: "daemon-test",
      catalogRevision: 1,
      summary,
    }));
    expect(sessionSocket.send).not.toHaveBeenCalled();
  });

  it("contains termination failures while publishing unstamped global events", () => {
    const hub = new SessionEventHub();
    const failed = new FakeSocket();
    const healthy = new FakeSocket();
    failed.send.mockImplementation(() => { throw new Error("socket closed"); });
    failed.terminate.mockImplementation(() => { throw new Error("termination failed"); });
    hub.addGlobal(failed);
    hub.addGlobal(healthy);

    hub.publishGlobal({ type: "session.name", sessionId: "s1", name: "Renamed" });

    expect(failed.send).toHaveBeenCalledOnce();
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(healthy.send).toHaveBeenCalledWith(JSON.stringify({ type: "session.name", sessionId: "s1", name: "Renamed" }));

    failed.send.mockClear();
    hub.publishGlobal({ type: "session.name", sessionId: "s1", name: "Renamed again" });

    expect(failed.send).not.toHaveBeenCalled();
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(healthy.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "session.name", sessionId: "s1", name: "Renamed again" }));
  });

  it("stamps a monotonically increasing per-session seq on published events", () => {
    const hub = new SessionEventHub();
    const socket = new FakeSocket();
    hub.add("s1", socket);

    hub.publish("s1", { type: "assistant.delta", text: "a" });
    hub.publish("s1", { type: "assistant.delta", text: "b" });
    hub.publish("s1", { type: "assistant.delta", text: "c" });

    expect(socket.send).toHaveBeenNthCalledWith(1, JSON.stringify({ type: "assistant.delta", text: "a", seq: 1 }));
    expect(socket.send).toHaveBeenNthCalledWith(2, JSON.stringify({ type: "assistant.delta", text: "b", seq: 2 }));
    expect(socket.send).toHaveBeenNthCalledWith(3, JSON.stringify({ type: "assistant.delta", text: "c", seq: 3 }));
  });

  it("advances seq even when no sockets are attached so the watermark stays accurate", () => {
    const hub = new SessionEventHub();

    hub.publish("s1", { type: "assistant.delta", text: "a" });
    hub.publish("s1", { type: "assistant.delta", text: "b" });

    expect(hub.currentSeq("s1")).toBe(2);

    const socket = new FakeSocket();
    hub.add("s1", socket);
    hub.publish("s1", { type: "assistant.delta", text: "c" });

    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "assistant.delta", text: "c", seq: 3 }));
  });

  it("tracks seq independently per session", () => {
    const hub = new SessionEventHub();
    const s1 = new FakeSocket();
    const s2 = new FakeSocket();
    hub.add("s1", s1);
    hub.add("s2", s2);

    hub.publish("s1", { type: "assistant.delta", text: "a" });
    hub.publish("s1", { type: "assistant.delta", text: "b" });
    hub.publish("s2", { type: "assistant.delta", text: "x" });

    expect(hub.currentSeq("s1")).toBe(2);
    expect(hub.currentSeq("s2")).toBe(1);
    expect(s1.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "assistant.delta", text: "b", seq: 2 }));
    expect(s2.send).toHaveBeenCalledWith(JSON.stringify({ type: "assistant.delta", text: "x", seq: 1 }));
  });

  it("hands the join frame to each global subscriber as it joins, and to no one else", () => {
    const hub = new SessionEventHub();
    const early = new FakeSocket();
    hub.addGlobal(early);
    const frame = { type: "session.name", sessionId: "s1", name: "Joined" } as const;
    hub.setGlobalJoinFrame(() => frame);
    const late = new FakeSocket();
    const sessionSocket = new FakeSocket();

    hub.addGlobal(late);
    hub.add("s1", sessionSocket);

    expect(late.send).toHaveBeenCalledWith(JSON.stringify(frame));
    // The frame belongs to the joining socket only: an already-connected
    // subscriber has the state and a per-session socket never carries it.
    expect(early.send).not.toHaveBeenCalled();
    expect(sessionSocket.send).not.toHaveBeenCalled();
  });

  it("drops a global socket that fails on its join frame", () => {
    const hub = new SessionEventHub();
    const failed = new FakeSocket();
    failed.send.mockImplementation(() => { throw new Error("socket closed"); });
    hub.setGlobalJoinFrame(() => ({ type: "session.name", sessionId: "s1", name: "Joined" }));

    hub.addGlobal(failed);
    hub.publishGlobal({ type: "session.name", sessionId: "s1", name: "Renamed" });

    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(failed.send).toHaveBeenCalledOnce();
  });

  it("skips repeated active statuses on both channels without consuming a sequence number", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const globalSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.addGlobal(globalSocket);
    const status = sessionStatus();

    // A fresh but equal object is a repeat: work republishes the same status per agent event.
    for (let index = 0; index < 3; index += 1) publishStatusOnBothChannels(hub, sessionStatus());
    hub.publish("s1", { type: "assistant.delta", text: "a" });

    // Delivered frames keep the existing wire encoding and a gapless sequence.
    expect(sessionSocket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "status.update", status, seq: 1 })],
      [JSON.stringify({ type: "assistant.delta", text: "a", seq: 2 })],
    ]);
    expect(globalSocket.send.mock.calls).toEqual([[JSON.stringify({ type: "status.update", status })]]);
    expect(hub.currentSeq("s1")).toBe(2);
  });

  it("delivers changed statuses and every inactive status, even an identical one", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const globalSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.addGlobal(globalSocket);
    const working = sessionStatus();
    const moreMessages = sessionStatus({ messageCount: 2 });
    // Clients clear an active activity label whenever they apply an inactive status.
    const idle = sessionStatus({ isStreaming: false, messageCount: 2 });
    const sequence = [working, moreMessages, idle, idle, moreMessages, moreMessages];

    for (const status of sequence) publishStatusOnBothChannels(hub, status);

    const delivered = [working, moreMessages, idle, idle, moreMessages];
    expect(sessionSocket.send.mock.calls).toEqual(delivered.map((status, index) => [JSON.stringify({ type: "status.update", status, seq: index + 1 })]));
    expect(globalSocket.send.mock.calls).toEqual(delivered.map((status) => [JSON.stringify({ type: "status.update", status })]));
  });

  it("repeats an active status while an extension dialog waits for the user", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const globalSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.addGlobal(globalSocket);
    const working = sessionStatus();
    const dialog = { dialogId: "d1", kind: "confirm" as const, title: "Allow?", askedAt: "2026-01-01T00:00:00.000Z", runScoped: true };
    const waiting = sessionStatus({ interventionRequired: true, pendingDialogs: [dialog] });
    const sequence = [working, waiting, waiting, working, working];

    for (const status of sequence) publishStatusOnBothChannels(hub, status);

    // A repeat restores a dialog that an older HTTP response dropped in the browser.
    // The dialog also resets the comparison, so the next working status goes out.
    const delivered = [working, waiting, waiting, working];
    expect(sessionSocket.send.mock.calls).toEqual(delivered.map((status, index) => [JSON.stringify({ type: "status.update", status, seq: index + 1 })]));
    expect(globalSocket.send.mock.calls).toEqual(delivered.map((status) => [JSON.stringify({ type: "status.update", status })]));
  });

  it("delivers the next status after a subscriber joins its channel", () => {
    const hub = new SessionEventHub();
    const sessionSocket = new FakeSocket();
    const globalSocket = new FakeSocket();
    hub.add("s1", sessionSocket);
    hub.addGlobal(globalSocket);
    const status = sessionStatus();
    publishStatusOnBothChannels(hub, status);

    const lateSessionSocket = new FakeSocket();
    hub.add("s1", lateSessionSocket);
    hub.add("s2", new FakeSocket());
    publishStatusOnBothChannels(hub, status);

    // Only the joined channel repeats; a join for another session changes nothing.
    const sessionFrame = JSON.stringify({ type: "status.update", status, seq: 2 });
    expect(sessionSocket.send).toHaveBeenLastCalledWith(sessionFrame);
    expect(lateSessionSocket.send.mock.calls).toEqual([[sessionFrame]]);
    expect(globalSocket.send).toHaveBeenCalledOnce();

    const lateGlobalSocket = new FakeSocket();
    hub.addGlobal(lateGlobalSocket);
    publishStatusOnBothChannels(hub, status);

    const globalFrame = JSON.stringify({ type: "status.update", status });
    expect(globalSocket.send.mock.calls).toEqual([[globalFrame], [globalFrame]]);
    expect(lateGlobalSocket.send.mock.calls).toEqual([[globalFrame]]);
    expect(sessionSocket.send).toHaveBeenCalledTimes(2);
    expect(hub.currentSeq("s1")).toBe(2);
  });

  it("reports zero seq for a session that has never published", () => {
    const hub = new SessionEventHub();
    expect(hub.currentSeq("never")).toBe(0);
  });

  it("does not stamp seq on global events", () => {
    const hub = new SessionEventHub();
    const globalSocket = new FakeSocket();
    hub.addGlobal(globalSocket);

    hub.publishGlobal({ type: "session.name", sessionId: "s1", name: "Renamed" });

    expect(globalSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "session.name", sessionId: "s1", name: "Renamed" }));
  });
});

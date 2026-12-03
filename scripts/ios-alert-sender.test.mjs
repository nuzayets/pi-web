import { generateKeyPairSync, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startIosAlertSender } from "./ios-alert-sender.mjs";

// Synthetic identities and a throwaway key; nothing here belongs to a real account or device.
const TEAM_ID = "TEAMID0001";
const KEY_ID = "KEYID00001";
const BUNDLE_ID = "dev.example.piweb";
const ACCEPTED_DEVICE = "a1".repeat(32);
const REJECTED_DEVICE = "b2".repeat(32);
const CWD = "/synthetic/workspace";
const START_TIME = Date.UTC(2026, 0, 1);
const QUESTION = { "core:intervention-required": true };

let directory;
let configPath;
let publicKey;
let statusRevision = 0;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ios-alert-sender-"));
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  publicKey = keys.publicKey;
  await writeFile(join(directory, "AuthKey.p8"), keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  await writeFile(join(directory, "device-tokens.txt"), `# synthetic devices\n${ACCEPTED_DEVICE}\n\n${REJECTED_DEVICE}\n`, { mode: 0o600 });
  configPath = join(directory, "config.json");
  await writeConfig();
});

afterEach(() => rm(directory, { recursive: true, force: true }));

it("submits one generic unread alert per newer completion order, including manual marks", async () => {
  const { peers, sender, socket } = await startSender({ catalog: unreadCatalog("catalog-1", [["session-idle", 2]]) });
  socket.open();
  socket.receive(
    joinFrame(),
    unreadEvent("session-finished", 3),
    unreadEvent("session-finished", 3),
    unreadEvent("session-stale", 1),
    clearedEvent("session-finished", 4),
    // A manual mark on an idle session arrives exactly like a completion.
    unreadEvent("session-idle", 5),
  );
  await sender.stop();

  expect(socket.url).toBe("ws://127.0.0.1:8504/api/machines/local/events");
  expect(peers.fetches).toEqual([{ url: "http://127.0.0.1:8504/api/machines/local/sessions/unread", redirect: "error" }]);
  expect(acceptedAlerts(peers)).toEqual(["unread:session-finished", "unread:session-idle"]);
  const [request] = peers.requests;
  expect(request.origin).toBe("https://api.sandbox.push.apple.com");
  const { authorization, ...headers } = request.headers;
  expect(headers).toEqual({
    ":method": "POST",
    ":path": `/3/device/${ACCEPTED_DEVICE}`,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-topic": BUNDLE_ID,
  });
  expect(verifiedProviderToken(authorization)).toEqual({
    header: { alg: "ES256", kid: KEY_ID },
    claims: { iss: TEAM_ID, iat: START_TIME / 1000 },
  });
  expect(request.body).toEqual({ aps: { alert: { title: "A session is unread" } }, machine: "local", session: "session-finished", kind: "unread" });
  expect(peers.requests.map((submitted) => submitted.headers[":path"].slice("/3/device/".length)))
    .toEqual([ACCEPTED_DEVICE, REJECTED_DEVICE, ACCEPTED_DEVICE, REJECTED_DEVICE]);
  expect(peers.logs).toContain("APNs rejected unread alert for device 2: HTTP 400 BadDeviceToken");
  const logged = peers.logs.join("\n");
  for (const identifier of [ACCEPTED_DEVICE, REJECTED_DEVICE, TEAM_ID, KEY_ID, "bearer", "session-finished", "session-idle", CWD]) {
    expect(logged).not.toContain(identifier);
  }
});

it("alerts when an intervention flag rises and re-baselines a new daemon epoch", async () => {
  const { peers, sender, socket } = await startSender();
  socket.open();
  socket.receive(
    machineStatus("epoch-1", { waiting: QUESTION, busy: { "core:working": true } }),
    machineStatus("epoch-1", { waiting: QUESTION, asking: { ...QUESTION, "core:working": true } }),
    machineStatus("epoch-1", { waiting: QUESTION, asking: QUESTION }),
    machineStatus("epoch-1", { asking: QUESTION }),
    machineStatus("epoch-1", { waiting: QUESTION, asking: QUESTION }),
    machineStatus("epoch-2", { restarted: QUESTION }),
    machineStatus("epoch-2", { restarted: QUESTION, fresh: QUESTION }),
  );
  await sender.stop();

  expect(acceptedAlerts(peers)).toEqual(["question:asking", "question:waiting", "question:fresh"]);
  expect(peers.requests[0].body).toEqual({ aps: { alert: { title: "A session needs you" } }, machine: "local", session: "asking", kind: "question" });
});

it("after a restart alerts only for markers newer than its saved state that are still present", async () => {
  // The first run only records a baseline.
  let run = await startSender({ catalog: unreadCatalog("catalog-1", [["seen", 2]]) });
  run.socket.open();
  run.socket.receive(machineStatus("epoch-1", { asked: QUESTION }));
  await run.sender.stop();
  expect(run.peers.requests).toEqual([]);

  // While stopped, "retained" became unread and "missed" asked a question; a
  // live event then arrives before the catalog response.
  let releaseCatalog;
  run = await startSender({ catalog: new Promise((resolve) => { releaseCatalog = resolve; }) });
  run.socket.open();
  run.socket.receive(machineStatus("epoch-1", { asked: QUESTION, missed: QUESTION }), unreadEvent("live", 7));
  releaseCatalog(unreadCatalog("catalog-1", [["live", 7], ["retained", 5], ["seen", 2]]));
  await run.sender.stop();
  expect(acceptedAlerts(run.peers)).toEqual(["unread:retained", "unread:live", "question:missed"]);

  // While stopped, a session was marked unread then read, and a question was asked then answered.
  run = await startSender({ catalog: unreadCatalog("catalog-1", [["live", 7], ["retained", 5]]) });
  run.socket.open();
  run.socket.receive(machineStatus("epoch-1", { asked: QUESTION, missed: QUESTION }));
  await run.sender.stop();
  expect(run.peers.requests).toEqual([]);

  // A reset catalog cannot be compared with the saved watermark, so it starts a new baseline.
  run = await startSender({ catalog: unreadCatalog("catalog-2", [["before-reconnect", 1]]) });
  run.socket.open();
  run.socket.receive(joinFrame(), unreadEvent("after-reconnect", 2, "catalog-2"));
  await run.sender.stop();
  expect(acceptedAlerts(run.peers)).toEqual(["unread:after-reconnect"]);
});

it("reads the unread catalog only after the daemon's status snapshot shows the subscription is live", async () => {
  let run = await startSender({ catalog: unreadCatalog("catalog-1", [["seen", 2]]) });
  run.socket.open();
  run.socket.receive(joinFrame());
  await run.sender.stop();

  run = await startSender({ catalog: unreadCatalog("catalog-1", [["seen", 2]]) });
  run.socket.open();
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(run.peers.fetches).toEqual([]);
  // The web tier accepted the socket before the daemon subscribed it, so this
  // marker was published to no one and reaches only the catalog.
  run.peers.catalog = unreadCatalog("catalog-1", [["attach-gap", 5], ["seen", 2]]);
  run.socket.receive(joinFrame(), unreadEvent("live", 7));
  await run.sender.stop();
  expect(acceptedAlerts(run.peers)).toEqual(["unread:attach-gap", "unread:live"]);
});

it("reports a connection that closes before the status snapshot and stops without waiting for catch-up", async () => {
  const { peers, sender, socket } = await startSender();
  socket.open();
  socket.receive(unreadEvent("early", 1));
  socket.close();
  await sender.stop();

  expect(peers.fetches).toEqual([]);
  expect(peers.requests).toEqual([]);
  expect(peers.logs).toContain("disconnected from pi-web events before the session daemon sent its status snapshot; reconnecting in 5s");
  expect(peers.logs).toContain("ignored unread event: unread catch-up has not completed");
});

it("drops live unread events after a failed catch-up so the next catch-up still finds missed markers", async () => {
  let run = await startSender({ catalog: unreadCatalog("catalog-1", [["seen", 2]]) });
  run.socket.open();
  run.socket.receive(joinFrame());
  await run.sender.stop();

  run = await startSender({ catalogStatus: 503 });
  run.socket.open();
  run.socket.receive(joinFrame(), unreadEvent("live", 7));
  await vi.waitFor(() => { expect(run.peers.logs).toContain("disconnected from pi-web events; reconnecting in 5s"); });
  await run.sender.stop();
  expect(run.peers.logs).toContain("unread catch-up failed: HTTP 503");
  expect(run.peers.requests).toEqual([]);

  run = await startSender({ catalog: unreadCatalog("catalog-1", [["live", 7], ["retained", 5], ["seen", 2]]) });
  run.socket.open();
  run.socket.receive(joinFrame());
  await run.sender.stop();
  expect(acceptedAlerts(run.peers)).toEqual(["unread:retained", "unread:live"]);
});

it("also reads event frames sent as text", async () => {
  const { peers, sender, socket } = await startSender();
  socket.open();
  socket.receiveText(joinFrame(), unreadEvent("text-frame", 1));
  await sender.stop();

  expect(acceptedAlerts(peers)).toEqual(["unread:text-frame"]);
});

it("reuses the provider token until it is 50 minutes old", async () => {
  const { peers, sender, socket } = await startSender();
  socket.open();
  socket.receive(joinFrame(), unreadEvent("first", 1));
  await vi.waitFor(() => { expect(peers.requests).toHaveLength(2); });
  peers.time += 50 * 60 * 1000 - 1;
  socket.receive(unreadEvent("second", 2));
  await vi.waitFor(() => { expect(peers.requests).toHaveLength(4); });
  peers.time += 1;
  socket.receive(unreadEvent("third", 3));
  await sender.stop();

  const [first, second, third] = peers.requests.filter((submitted) => submitted.headers[":path"].endsWith(ACCEPTED_DEVICE))
    .map((submitted) => submitted.headers.authorization);
  expect(second).toBe(first);
  expect(verifiedProviderToken(third).claims).toEqual({ iss: TEAM_ID, iat: (START_TIME + 50 * 60 * 1000) / 1000 });
});

it("adds a listed connection ID only to that recipient's alerts, keeping servers with the same raw IDs apart", async () => {
  // Two pi-web servers, each with its own sender, both call their machine "local" and hold a session "session-1".
  const legacyDevice = "c3".repeat(32);
  const emitted = [];
  for (const [server, tokenLines] of [
    ["home", [`${ACCEPTED_DEVICE} conn-Home_1`, legacyDevice, legacyDevice]],
    ["work", [`  ${ACCEPTED_DEVICE.toUpperCase()}\tconn-home_1  `]],
  ]) {
    await writeFile(join(directory, "device-tokens.txt"), `${tokenLines.join("\n")}\n`);
    await writeConfig({ stateFile: `${server}-state.json` });
    const { peers, sender, socket } = await startSender();
    socket.open();
    socket.receive(joinFrame(), unreadEvent("session-1", 1));
    await sender.stop();
    emitted.push(...peers.requests.map((submitted) => `${server} ${submitted.headers[":path"]} ${submitted.bodyText}`));
  }

  const legacyPayload = '{"aps":{"alert":{"title":"A session is unread"}},"machine":"local","session":"session-1","kind":"unread"';
  expect(emitted).toEqual([
    `home /3/device/${ACCEPTED_DEVICE} ${legacyPayload},"connection":"conn-Home_1"}`,
    `home /3/device/${legacyDevice} ${legacyPayload}}`,
    `home /3/device/${legacyDevice} ${legacyPayload}}`,
    `work /3/device/${ACCEPTED_DEVICE} ${legacyPayload},"connection":"conn-home_1"}`,
  ]);
});

it("refuses a malformed or inconsistently paired token file by line number alone and sends nothing", async () => {
  const peers = fakePeers();
  const address = "https://192.0.2.10:8504/";
  for (const [tokenLines, message] of [
    [[`${ACCEPTED_DEVICE} ${"c".repeat(129)}`], "Device token file line 1 has an invalid connection ID"],
    [[`${ACCEPTED_DEVICE} ${address}`], "Device token file line 1 has an invalid connection ID"],
    [[`${ACCEPTED_DEVICE} conn-1 ${address}`], "Device token file line 1 holds more than a device token and a connection ID"],
    [["conn-1"], "Device token file line 1 does not start with a hex device token"],
    [[`${ACCEPTED_DEVICE} conn-1`, "", ACCEPTED_DEVICE], "Device token file lines 1 and 3 list one device token with and without a connection ID"],
    [[REJECTED_DEVICE, `${ACCEPTED_DEVICE} conn-1`, `${ACCEPTED_DEVICE.toUpperCase()} Conn-1`], "Device token file lines 2 and 3 list one device token with different connection IDs"],
  ]) {
    await writeFile(join(directory, "device-tokens.txt"), `${tokenLines.join("\n")}\n`);
    await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error(message));
  }
  expect(peers.sockets).toEqual([]);

  // An edit while running is checked again before every delivery.
  await writeFile(join(directory, "device-tokens.txt"), `${ACCEPTED_DEVICE} conn-1\n`);
  const run = await startSender();
  run.socket.open();
  await writeFile(join(directory, "device-tokens.txt"), `${ACCEPTED_DEVICE} conn-1\n${ACCEPTED_DEVICE}\n`);
  run.socket.receive(joinFrame(), unreadEvent("session-1", 1));
  await run.sender.stop();
  expect(run.peers.requests).toEqual([]);
  expect(run.peers.logs).toContain("skipped 1 alert(s): Device token file lines 1 and 2 list one device token with and without a connection ID");
});

it("refuses a non-loopback pi-web URL and a key file readable by others", async () => {
  const peers = fakePeers();
  await writeConfig({ piWebUrl: "https://pi-web.example.com" });
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow("loopback");
  await writeConfig();
  await chmod(join(directory, "AuthKey.p8"), 0o644);
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow("readable only by its owner");
  expect(peers.sockets).toEqual([]);
});

it("submits identical requests to the APNs origin the config names, sandbox unless production is chosen", async () => {
  await writeFile(join(directory, "device-tokens.txt"), `${ACCEPTED_DEVICE} conn-1\n${REJECTED_DEVICE}\n`);
  const submitted = {};
  for (const apnsEnvironment of [undefined, "sandbox", "production"]) {
    await writeConfig({ apnsEnvironment, stateFile: `${String(apnsEnvironment)}-state.json` });
    const { peers, sender, socket } = await startSender();
    socket.open();
    socket.receive(joinFrame(), unreadEvent("session-1", 1));
    await sender.stop();
    expect(peers.connections).toHaveLength(1);
    submitted[String(apnsEnvironment)] = peers.requests.map(({ origin, headers: { authorization, ...headers }, bodyText }) => ({ origin, headers, bodyText }));
  }

  const legacyPayload = '{"aps":{"alert":{"title":"A session is unread"}},"machine":"local","session":"session-1","kind":"unread"';
  const requests = (origin) => [
    { origin, headers: expect.objectContaining({ ":path": `/3/device/${ACCEPTED_DEVICE}`, "apns-topic": BUNDLE_ID }), bodyText: `${legacyPayload},"connection":"conn-1"}` },
    { origin, headers: expect.objectContaining({ ":path": `/3/device/${REJECTED_DEVICE}`, "apns-topic": BUNDLE_ID }), bodyText: `${legacyPayload}}` },
  ];
  expect(submitted.undefined).toEqual(requests("https://api.sandbox.push.apple.com"));
  expect(submitted.sandbox).toEqual(submitted.undefined);
  expect(submitted.production).toEqual(requests("https://api.push.apple.com"));
  expect(submitted.production.map(({ headers }) => headers)).toEqual(submitted.sandbox.map(({ headers }) => headers));
});

it("refuses an APNs environment other than sandbox or production before connecting to anything", async () => {
  const peers = fakePeers();
  for (const apnsEnvironment of ["Production", "development", "", "https://api.push.apple.com", "https://apns.example.com", null, true]) {
    await writeConfig({ apnsEnvironment });
    await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error('Config field apnsEnvironment must be "sandbox" or "production"'));
  }
  expect(peers.sockets).toEqual([]);
  expect(peers.fetches).toEqual([]);
  expect(peers.connections).toEqual([]);
});

it("submits only the selected session's alerts, live and after a reconnect, while state still advances for every session", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await writeConfig({ sessionId: "session-pilot" });
    const { peers, sender, socket } = await startSender({ catalog: unreadCatalog("catalog-1", [["session-other", 1]]) });
    socket.open();
    socket.receive(
      joinFrame(),
      unreadEvent("session-other", 2),
      unreadEvent("session-pilot", 3),
      machineStatus("epoch-1", { "session-other": QUESTION }),
      machineStatus("epoch-1", { "session-other": QUESTION, "session-pilot": QUESTION }),
      machineStatus("epoch-1", {}),
    );
    await vi.waitFor(() => { expect(acceptedAlerts(peers)).toEqual(["unread:session-pilot", "question:session-pilot"]); });

    // While disconnected both sessions get newer markers and ask again; the reconnect catches up on both.
    peers.catalog = unreadCatalog("catalog-1", [["session-other", 4], ["session-pilot", 5], ["session-other", 6]]);
    socket.close();
    vi.advanceTimersByTime(5_000);
    const reconnected = peers.sockets[1];
    reconnected.open();
    reconnected.receive(
      machineStatus("epoch-1", { "session-other": QUESTION, "session-pilot": QUESTION }),
      unreadEvent("session-pilot", 7),
      unreadEvent("session-other", 8),
    );
    await sender.stop();

    expect(peers.fetches).toHaveLength(2);
    expect(acceptedAlerts(peers)).toEqual([
      "unread:session-pilot", "question:session-pilot", "unread:session-pilot", "question:session-pilot", "unread:session-pilot",
    ]);
    expect(peers.requests.map(({ body }) => body.session)).toEqual(Array(10).fill("session-pilot"));
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(state.unread).toEqual({ catalogId: "catalog-1", completionOrder: 8 });
    expect(state.questions).toEqual({ epochId: "epoch-1", sessions: ["session-other", "session-pilot"] });
    const logged = peers.logs.join("\n");
    for (const identifier of ["session-pilot", "session-other"]) expect(logged).not.toContain(identifier);
  } finally {
    vi.useRealTimers();
  }
});

it("never opens an APNs stream for alerts outside the selected session, live or in catch-up after a restart", async () => {
  await writeConfig({ sessionId: "session-pilot" });
  let run = await startSender({ catalog: unreadCatalog("catalog-1", [["session-other", 1]]) });
  run.socket.open();
  run.socket.receive(joinFrame(), unreadEvent("session-other", 2), machineStatus("epoch-1", { "session-other": QUESTION }));
  await run.sender.stop();
  expect(run.peers.connections).toEqual([]);
  expect(run.peers.requests).toEqual([]);

  run = await startSender({ catalog: unreadCatalog("catalog-1", [["session-other", 3]]) });
  run.socket.open();
  run.socket.receive(machineStatus("epoch-1", { "session-other": QUESTION, "session-pilot-2": QUESTION }), unreadEvent("session-other", 4));
  await run.sender.stop();
  expect(run.peers.fetches).toHaveLength(1);
  expect(run.peers.connections).toEqual([]);
  expect(run.peers.requests).toEqual([]);
  expect(run.peers.logs).toEqual(["connected to pi-web events"]);
});

it("refuses a session selector that is not a non-empty string before connecting to anything", async () => {
  const peers = fakePeers();
  for (const sessionId of ["", null, 7, true, ["session-pilot"], { id: "session-pilot" }]) {
    await writeConfig({ sessionId });
    await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error("Config field sessionId must be a non-empty string"));
  }
  expect(peers.sockets).toEqual([]);
  expect(peers.fetches).toEqual([]);
  expect(peers.connections).toEqual([]);
});

function writeConfig(overrides = {}) {
  return writeFile(configPath, JSON.stringify({
    piWebUrl: "http://127.0.0.1:8504",
    machine: "local",
    bundleId: BUNDLE_ID,
    teamId: TEAM_ID,
    keyId: KEY_ID,
    keyFile: "AuthKey.p8",
    deviceTokenFile: "device-tokens.txt",
    stateFile: "state.json",
    ...overrides,
  }));
}

async function startSender(options) {
  const peers = fakePeers(options);
  const sender = await startIosAlertSender(configPath, peers.deps);
  return { peers, sender, socket: peers.sockets[0] };
}

/** Fake pi-web socket and HTTP peers plus an APNs HTTP/2 peer that rejects one device. */
function fakePeers({ catalog = unreadCatalog("catalog-1", []), catalogStatus = 200 } = {}) {
  const peers = { sockets: [], fetches: [], connections: [], catalog, requests: [], logs: [], time: START_TIME };
  class FakeWebSocket {
    binaryType = "blob";

    constructor(url) {
      this.url = url;
      peers.sockets.push(this);
    }

    open() {
      this.onopen();
    }

    /** Delivers binary frames, as pi-web's proxy does, typed like Node's WebSocket by `binaryType`. */
    receive(...frames) {
      for (const frame of frames) {
        const bytes = new TextEncoder().encode(JSON.stringify(frame));
        this.onmessage({ data: this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]) });
      }
    }

    receiveText(...frames) {
      for (const frame of frames) this.onmessage({ data: JSON.stringify(frame) });
    }

    close() {
      this.onclose();
    }
  }
  peers.deps = {
    WebSocket: FakeWebSocket,
    fetch: async (url, { redirect }) => {
      peers.fetches.push({ url, redirect });
      const body = JSON.stringify(await peers.catalog);
      return { ok: catalogStatus === 200, status: catalogStatus, text: async () => body };
    },
    connectHttp2: (origin) => {
      peers.connections.push(origin);
      const session = Object.assign(new EventEmitter(), { closed: false, destroyed: false });
      session.close = () => { session.closed = true; };
      session.request = (headers) => {
        const stream = Object.assign(new EventEmitter(), { setEncoding() {}, setTimeout() {} });
        stream.end = (body) => {
          peers.requests.push({ origin, headers, body: JSON.parse(body), bodyText: body });
          const rejected = headers[":path"] === `/3/device/${REJECTED_DEVICE}`;
          queueMicrotask(() => {
            stream.emit("response", { ":status": rejected ? 400 : 200 });
            if (rejected) stream.emit("data", JSON.stringify({ reason: "BadDeviceToken" }));
            stream.emit("end");
            stream.emit("close");
          });
        };
        return stream;
      };
      return session;
    },
    now: () => peers.time,
    log: (line) => { peers.logs.push(line); },
  };
  return peers;
}

function acceptedAlerts(peers) {
  return peers.requests
    .filter((submitted) => submitted.headers[":path"].endsWith(ACCEPTED_DEVICE))
    .map((submitted) => `${submitted.body.kind}:${submitted.body.session}`);
}

function verifiedProviderToken(authorization) {
  const [scheme, token] = authorization.split(" ");
  const [header, claims, signature] = token.split(".");
  expect(scheme).toBe("bearer");
  expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString()),
    claims: JSON.parse(Buffer.from(claims, "base64url").toString()),
  };
}

/** The status snapshot the daemon sends first once it has subscribed a connection. */
function joinFrame() {
  return machineStatus("epoch-1", {});
}

function machineStatus(epochId, sessions) {
  statusRevision += 1;
  return {
    type: "machine.status",
    status: { epochId, revision: statusRevision, machine: {}, projects: {}, workspaces: {}, sessions, unattributed: {}, generatedAt: "2026-01-01T00:00:00.000Z" },
  };
}

function unreadSummary(sessionId, completionOrder) {
  return { sessionId, cwd: CWD, completionOrder, completedAt: "2026-01-01T00:00:00.000Z" };
}

function unreadEvent(sessionId, completionOrder, catalogId = "catalog-1") {
  return { type: "sessions.unread", catalogId, catalogRevision: completionOrder, sessionId, cwd: CWD, unread: unreadSummary(sessionId, completionOrder) };
}

function clearedEvent(sessionId, catalogRevision) {
  return { type: "sessions.unread", catalogId: "catalog-1", catalogRevision, sessionId, cwd: CWD, unread: null };
}

function unreadCatalog(catalogId, entries) {
  return {
    catalogId,
    catalogRevision: Math.max(0, ...entries.map(([, completionOrder]) => completionOrder)),
    sessions: entries.map(([sessionId, completionOrder]) => unreadSummary(sessionId, completionOrder)),
  };
}

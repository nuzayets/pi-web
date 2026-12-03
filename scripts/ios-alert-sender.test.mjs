import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

const DAY_MS = 24 * 60 * 60 * 1000;

/** Writes the native-ios-push plugin's enrollment file and points an automatic production sender at it. */
async function useRegistrations(devices, { file = "registrations.json", stateFile = "state.json", version = 1 } = {}) {
  if (devices !== undefined) await writeFile(join(directory, file), `${JSON.stringify({ version, devices })}\n`, { mode: 0o600 });
  await writeConfig({ deviceTokenFile: undefined, registrationFile: file, apnsEnvironment: "production", stateFile });
}

it("sends every alert to each enrolled device with its connection ID until its enrollment expires, live and in catch-up", async () => {
  const thirdDevice = "c3".repeat(32);
  await useRegistrations([
    { token: ACCEPTED_DEVICE, connection: "conn-ipad", expiresAt: START_TIME + 30 * DAY_MS },
    { token: thirdDevice, connection: "conn-phone", expiresAt: START_TIME + DAY_MS },
    { token: REJECTED_DEVICE, connection: "conn-old", expiresAt: START_TIME },
  ]);
  // Each run stops its sender, so all its deliveries finish at that run's clock; state carries over between runs.
  const requests = [];
  const logs = [];
  for (const [time, frames] of [
    [START_TIME, [joinFrame(), unreadEvent("session-1", 1)]],
    // The second device's enrollment ends at its expiresAt: a device is enrolled only while now < expiresAt.
    [START_TIME + DAY_MS - 1, [joinFrame(), machineStatus("epoch-1", { "session-2": QUESTION })]],
    [START_TIME + DAY_MS, [joinFrame(), unreadEvent("session-3", 2)]],
  ]) {
    const { peers, sender, socket } = await startSender();
    peers.time = time;
    socket.open();
    socket.receive(...frames);
    await sender.stop();
    expect(peers.connections).toEqual(["https://api.push.apple.com"]);
    requests.push(...peers.requests);
    logs.push(...peers.logs);
  }

  expect(requests.map(({ headers, body }) => `${headers[":path"].slice("/3/device/".length)} ${body.kind}:${body.session} ${body.connection}`)).toEqual([
    `${ACCEPTED_DEVICE} unread:session-1 conn-ipad`,
    `${thirdDevice} unread:session-1 conn-phone`,
    `${ACCEPTED_DEVICE} question:session-2 conn-ipad`,
    `${thirdDevice} question:session-2 conn-phone`,
    `${ACCEPTED_DEVICE} unread:session-3 conn-ipad`,
  ]);
  const logged = logs.join("\n");
  for (const identifier of [ACCEPTED_DEVICE, thirdDevice, REJECTED_DEVICE, "conn-ipad", "conn-phone", "conn-old", "session-1"]) {
    expect(logged).not.toContain(identifier);
  }

  // Catch-up after a restart past the last expiry sends nothing.
  const restarted = await startSender({ catalog: unreadCatalog("catalog-1", [["session-4", 3]]) });
  restarted.peers.time = START_TIME + 30 * DAY_MS;
  restarted.socket.open();
  restarted.socket.receive(joinFrame());
  await restarted.sender.stop();
  expect(restarted.peers.fetches).toHaveLength(1);
  expect(restarted.peers.connections).toEqual([]);
  expect(restarted.peers.logs).toContain("no enrolled devices take 1 alert(s)");
});

it("checks expiry during fan-out and reloads enrollments between alerts in one catch-up", async () => {
  const expiring = "c3".repeat(32);
  const rotated = "d4".repeat(32);
  const expiresLater = START_TIME + DAY_MS;
  await useRegistrations([
    { token: ACCEPTED_DEVICE, connection: "conn-A", expiresAt: expiresLater },
    { token: expiring, connection: "conn-expiring", expiresAt: START_TIME + 1 },
    { token: REJECTED_DEVICE, connection: "conn-B", expiresAt: expiresLater },
  ]);
  let run = await startSender();
  run.socket.receive(joinFrame());
  await run.sender.stop();

  run = await startSender({
    catalog: unreadCatalog("catalog-1", [["first", 1], ["second", 2]]),
    async beforeApnsResponse({ headers, body }, peers) {
      if (body.session !== "first") return;
      if (headers[":path"] === `/3/device/${ACCEPTED_DEVICE}`) peers.time = START_TIME + 1;
      if (headers[":path"] === `/3/device/${REJECTED_DEVICE}`) {
        await writeFile(join(directory, "registrations.json"), JSON.stringify({
          version: 1,
          devices: [{ token: rotated, connection: "conn-A", expiresAt: expiresLater }],
        }));
      }
    },
  });
  run.socket.receive(joinFrame());
  await run.sender.stop();
  expect(run.peers.requests.map(({ headers, body }) => [headers[":path"], body.session, body.connection])).toEqual([
    [`/3/device/${ACCEPTED_DEVICE}`, "first", "conn-A"],
    [`/3/device/${REJECTED_DEVICE}`, "first", "conn-B"],
    [`/3/device/${rotated}`, "second", "conn-A"],
  ]);
});

it("keeps one manual token snapshot for the whole catch-up batch", async () => {
  let run = await startSender();
  run.socket.receive(joinFrame());
  await run.sender.stop();

  run = await startSender({
    catalog: unreadCatalog("catalog-1", [["first", 1], ["second", 2]]),
    async beforeApnsResponse({ headers, body }) {
      if (body.session === "first" && headers[":path"] === `/3/device/${REJECTED_DEVICE}`) {
        await writeFile(join(directory, "device-tokens.txt"), `${REJECTED_DEVICE}\n`);
      }
    },
  });
  run.socket.receive(joinFrame());
  await run.sender.stop();
  expect(acceptedAlerts(run.peers)).toEqual(["unread:first", "unread:second"]);
});

it("treats a missing or empty enrollment file as no devices", async () => {
  for (const devices of [undefined, []]) {
    await useRegistrations(devices, { file: `registrations-${String(devices?.length)}.json`, stateFile: `state-${String(devices?.length)}.json` });
    const { peers, sender, socket } = await startSender();
    socket.open();
    socket.receive(joinFrame(), unreadEvent("session-1", 1));
    await sender.stop();
    expect(peers.connections).toEqual([]);
    expect(peers.logs).toContain("no enrolled devices take 1 alert(s)");
  }
});

it("refuses a malformed, oversized or exposed enrollment file at start and withholds alerts when it breaks later", async () => {
  const device = (overrides = {}) => ({ token: ACCEPTED_DEVICE, connection: "conn-1", expiresAt: START_TIME + DAY_MS, ...overrides });
  const peers = fakePeers();
  for (const [source, message] of [
    ["{", "Registration file is not valid JSON"],
    [{ version: 3, devices: [] }, "Registration file is malformed"],
    [{ version: 2, devices: [device()] }, "Registration file is malformed"],
    [{ version: 2, devices: [device({ kinds: ["finished"] })] }, "Registration file is malformed"],
    [{ version: 2, devices: [device({ kinds: ["question", "question"] })] }, "Registration file is malformed"],
    [{ version: 2, devices: [device({ kinds: [] })] }, "Registration file is malformed"],
    [{ version: 1, devices: [], extra: true }, "Registration file is malformed"],
    [{ version: 1, devices: [device({ token: ACCEPTED_DEVICE.toUpperCase() })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device({ token: "ab".repeat(101) })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device({ connection: "https://192.0.2.10/" })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device({ expiresAt: "soon" })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device({ note: "x" })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device(), device({ connection: "conn-2" })] }, "Registration file is malformed"],
    [{ version: 1, devices: [device(), device({ token: REJECTED_DEVICE })] }, "Registration file is malformed"],
    [{ version: 1, devices: Array.from({ length: 65 }, (_, index) => device({ token: index.toString(16).padStart(2, "0").repeat(32), connection: `conn-${String(index)}` })) }, "Registration file is malformed"],
  ]) {
    await useRegistrations();
    await writeFile(join(directory, "registrations.json"), typeof source === "string" ? source : JSON.stringify(source), { mode: 0o600 });
    await chmod(join(directory, "registrations.json"), 0o600);
    await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error(message));
  }
  await chmod(join(directory, "registrations.json"), 0o644);
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow("Registration file must be readable only by its owner");
  expect(peers.sockets).toEqual([]);

  await useRegistrations([device()]);
  await chmod(join(directory, "registrations.json"), 0o600);
  const run = await startSender();
  run.socket.open();
  await writeFile(join(directory, "registrations.json"), "{\"version\":1,\"devices\":[");
  run.socket.receive(joinFrame(), unreadEvent("session-1", 1));
  await run.sender.stop();
  expect(run.peers.connections).toEqual([]);
  expect(run.peers.logs).toContain("skipped 1 alert(s): Registration file is not valid JSON");
  expect(JSON.parse(await readFile(join(directory, "state.json"), "utf8")).unread.completionOrder).toBe(1);
});

it("refuses a config that combines or omits the recipient files, or leaves an automatic sender's environment implicit", async () => {
  const peers = fakePeers();
  await writeConfig({ registrationFile: "registrations.json", apnsEnvironment: "production" });
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error("Config must set exactly one of deviceTokenFile and registrationFile"));
  await writeConfig({ deviceTokenFile: undefined });
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error("Config must set exactly one of deviceTokenFile and registrationFile"));
  await writeConfig({ deviceTokenFile: undefined, registrationFile: "registrations.json" });
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error("Config field apnsEnvironment is required with registrationFile"));
  expect(peers.sockets).toEqual([]);
});

it("rejects a sender state path that resolves to the enrollment path even when neither file exists", async () => {
  await useRegistrations(undefined, { stateFile: "./unused/../registrations.json" });
  const peers = fakePeers();
  await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow("registrationFile and stateFile must name different files");
  expect(peers.sockets).toEqual([]);
  await expect(readFile(join(directory, "registrations.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("sends each device only the kinds its connection chose, on every machine of a gateway, live and in catch-up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const unreadOnly = "c3".repeat(32);
    const legacy = "d4".repeat(32);
    // The v2 roster makes both kinds explicit for registrations from older apps.
    await useGateway({}, [
      { token: ACCEPTED_DEVICE, connection: "conn-questions", expiresAt: START_TIME + DAY_MS, kinds: ["question"] },
      { token: unreadOnly, connection: "conn-unread", expiresAt: START_TIME + DAY_MS, kinds: ["unread"] },
      { token: legacy, connection: "conn-legacy", expiresAt: START_TIME + DAY_MS, kinds: ["unread", "question"] },
    ], 2);
    const { peers, sender, socket: local } = await startSender({
      registry: [machineList("sputnik")],
      catalogs: { local: unreadCatalog("catalog-1", [["kept", 1]]), sputnik: unreadCatalog("catalog-1", [["kept", 1]]) },
    });
    await vi.waitFor(() => { expect(peers.sockets).toHaveLength(2); });
    const sputnik = machineSocket(peers, "sputnik");
    for (const socket of [local, sputnik]) {
      socket.open();
      socket.receive(joinFrame(), unreadEvent("finished", 2), machineStatus("epoch-1", { asking: QUESTION }));
    }
    await vi.waitFor(() => { expect(peers.requests).toHaveLength(8); });
    // Replay after a reconnect goes through the same choice.
    sputnik.close();
    peers.catalogs.sputnik = unreadCatalog("catalog-1", [["missed", 3]]);
    await vi.advanceTimersByTimeAsync(5_000);
    const reconnected = machineSocket(peers, "sputnik");
    reconnected.open();
    reconnected.receive(joinFrame());
    await sender.stop();

    const sent = (token) => peers.requests.filter(({ headers }) => headers[":path"] === `/3/device/${token}`).map(({ bodyText }) => bodyText).sort();
    expect(sent(ACCEPTED_DEVICE)).toEqual([
      gatewayPayload("local", "asking", "question", "conn-questions"),
      gatewayPayload("sputnik", "asking", "question", "conn-questions"),
    ].sort());
    expect(sent(unreadOnly)).toEqual([
      gatewayPayload("local", "finished", "unread", "conn-unread"),
      gatewayPayload("sputnik", "finished", "unread", "conn-unread"),
      gatewayPayload("sputnik", "missed", "unread", "conn-unread"),
    ].sort());
    expect(sent(legacy)).toEqual([
      gatewayPayload("local", "asking", "question", "conn-legacy"),
      gatewayPayload("local", "finished", "unread", "conn-legacy"),
      gatewayPayload("sputnik", "asking", "question", "conn-legacy"),
      gatewayPayload("sputnik", "finished", "unread", "conn-legacy"),
      gatewayPayload("sputnik", "missed", "unread", "conn-legacy"),
    ].sort());
    expect(peers.requests).toHaveLength(10);
    const logged = peers.logs.join("\n");
    for (const identifier of ["conn-questions", "conn-unread", "conn-legacy"]) expect(logged).not.toContain(identifier);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["narrowed", "withdrawn", "rotated", "missing", "malformed"])("rechecks a %s roster after an earlier APNs submission", async (change) => {
  const first = { token: ACCEPTED_DEVICE, connection: "conn-A", expiresAt: START_TIME + DAY_MS, kinds: ["unread"] };
  const second = { ...first, token: REJECTED_DEVICE, connection: "conn-B" };
  const file = join(directory, "registrations.json");
  const newToken = "e5".repeat(32);
  await useRegistrations([first, second], { version: 2 });
  let run = await startSender();
  run.socket.receive(joinFrame());
  await run.sender.stop();

  run = await startSender({
    catalog: unreadCatalog("catalog-1", [["first", 1], ["second", 2]]),
    async beforeApnsResponse({ body }) {
      if (body.session !== "first") return;
      if (change === "missing") return rm(file);
      const devices = change === "withdrawn" ? [first] : [first, {
        ...second,
        token: change === "rotated" ? newToken : second.token,
        kinds: change === "malformed" ? undefined : change === "rotated" ? ["unread"] : ["question"],
      }];
      await writeFile(`${file}.tmp`, JSON.stringify({ version: 2, devices }), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    },
  });
  run.socket.receive(joinFrame());
  await run.sender.stop();
  const expected = [[`/3/device/${ACCEPTED_DEVICE}`, "first"]];
  if (!["missing", "malformed"].includes(change)) expected.push([`/3/device/${ACCEPTED_DEVICE}`, "second"]);
  if (change === "rotated") expected.push([`/3/device/${newToken}`, "second"]);
  expect(run.peers.requests.map(({ headers, body }) => [headers[":path"], body.session])).toEqual(expected);
});

const MACHINE_LIST_URL = "http://127.0.0.1:8504/api/machines?identity=cached";
const LOCAL_MACHINE = { id: "local", name: "gateway", kind: "local", createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z" };

function remoteMachine(id) {
  return { id, name: id, kind: "remote", baseUrl: `https://${id}.example.invalid`, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
}

/** The gateway's `GET /api/machines` body: its own machine first, then the remotes it routes to. */
function machineList(...remotes) {
  return { machines: [LOCAL_MACHINE, ...remotes.map(remoteMachine)] };
}

async function useGateway(overrides = {}, devices = [{ token: ACCEPTED_DEVICE, connection: "conn-gateway", expiresAt: START_TIME + DAY_MS }], version = 1) {
  await writeFile(join(directory, "registrations.json"), JSON.stringify({ version, devices }), { mode: 0o600 });
  await writeConfig({ machine: undefined, machines: "gateway", deviceTokenFile: undefined, registrationFile: "registrations.json", apnsEnvironment: "production", ...overrides });
}

function gatewayPayload(machine, session, kind, connection = "conn-gateway") {
  const title = kind === "unread" ? "A session is unread" : "A session needs you";
  return `{"aps":{"alert":{"title":"${title}"}},"machine":"${machine}","session":"${session}","kind":"${kind}","connection":"${connection}"}`;
}

function sentPayloads(peers) {
  return peers.requests.map(({ bodyText }) => bodyText).sort();
}

it("watches each machine the gateway lists on its own feed once discovery answers, keeping exact machine IDs apart", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const devices = [
      { token: ACCEPTED_DEVICE, connection: "conn-gateway", expiresAt: START_TIME + DAY_MS },
      { token: "c3".repeat(32), connection: "conn-other", expiresAt: START_TIME + DAY_MS },
    ];
    await useGateway({}, devices);
    const { peers, sender, socket: local } = await startSender({
      registry: [
        new TypeError("fetch failed"),
        { machines: [LOCAL_MACHINE, remoteMachine("sputnik"), remoteMachine("luna-7f3a"), { id: 7 }, { kind: "remote" }, { id: "." }, { id: ".." }, remoteMachine("sputnik")], pendingIdentityMachineIds: ["sputnik"] },
      ],
      catalogs: { local: unreadCatalog("catalog-1", [["shared", 2]]), sputnik: unreadCatalog("catalog-1", []), "luna-7f3a": unreadCatalog("catalog-9", []) },
    });
    // The gateway's own machine is watched at once, while discovery is still failing.
    expect(local.url).toBe("ws://127.0.0.1:8504/api/machines/local/events");
    local.open();
    local.receive(joinFrame(), unreadEvent("shared", 3));
    await vi.waitFor(() => { expect(peers.requests).toHaveLength(2); });
    expect(peers.logs).toContain("machine discovery failed: fetch failed; retrying in 5s");

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => { expect(peers.sockets).toHaveLength(3); });
    const sputnik = machineSocket(peers, "sputnik");
    sputnik.open();
    // The same raw session ID and completion order as on local: only this machine's own watermark applies.
    sputnik.receive(joinFrame(), unreadEvent("shared", 3));
    const luna = machineSocket(peers, "luna-7f3a");
    luna.open();
    luna.receive(machineStatus("epoch-1", {}), machineStatus("epoch-1", { shared: QUESTION }));
    await vi.waitFor(() => { expect(peers.requests).toHaveLength(6); });

    sputnik.close();
    peers.catalogs.sputnik = unreadCatalog("catalog-1", [["shared", 3], ["retained", 4]]);
    await vi.advanceTimersByTimeAsync(5_000);
    const reconnected = machineSocket(peers, "sputnik");
    expect(reconnected).not.toBe(sputnik);
    reconnected.open();
    reconnected.receive(joinFrame(), unreadEvent("retained", 4));
    expect(local.closed).toBe(false);
    expect(luna.closed).toBe(false);
    await sender.stop();

    expect(peers.sockets.map(({ url }) => url)).toEqual([
      "ws://127.0.0.1:8504/api/machines/local/events",
      "ws://127.0.0.1:8504/api/machines/sputnik/events",
      "ws://127.0.0.1:8504/api/machines/luna-7f3a/events",
      "ws://127.0.0.1:8504/api/machines/sputnik/events",
    ]);
    expect(peers.fetches.filter(({ url }) => url === MACHINE_LIST_URL)).toEqual([
      { url: MACHINE_LIST_URL, redirect: "error" },
      { url: MACHINE_LIST_URL, redirect: "error" },
    ]);
    expect(peers.fetches.filter(({ url }) => url !== MACHINE_LIST_URL).map(({ url }) => url).sort()).toEqual([
      "http://127.0.0.1:8504/api/machines/local/sessions/unread",
      "http://127.0.0.1:8504/api/machines/luna-7f3a/sessions/unread",
      "http://127.0.0.1:8504/api/machines/sputnik/sessions/unread",
      "http://127.0.0.1:8504/api/machines/sputnik/sessions/unread",
    ]);
    expect(peers.connections).toEqual(["https://api.push.apple.com"]);
    for (const { token, connection } of devices) {
      expect(peers.requests.filter(({ headers }) => headers[":path"] === `/3/device/${token}`).map(({ bodyText }) => bodyText).sort()).toEqual([
        gatewayPayload("local", "shared", "unread", connection),
        gatewayPayload("luna-7f3a", "shared", "question", connection),
        gatewayPayload("sputnik", "retained", "unread", connection),
        gatewayPayload("sputnik", "shared", "unread", connection),
      ].sort());
    }
    expect(peers.requests).toHaveLength(8);
    expect(peers.logs).toContain("ignored 4 machine list entries without a valid ID");
    expect(peers.logs).toContain("machine sputnik: submitted unread alert to device 1");
    const logged = peers.logs.join("\n");
    for (const identifier of [...devices.flatMap(({ token, connection }) => [token, connection]), "shared", "retained", TEAM_ID, KEY_ID]) expect(logged).not.toContain(identifier);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps watching the other machines when one has an unusable state file or an unreachable remote", async () => {
  await useGateway();
  const brokenFile = join(directory, `state.${createHash("sha256").update("broken").digest("hex")}.json`);
  await writeFile(brokenFile, "{}\n");
  const { peers, sender, socket: local } = await startSender({
    registry: [machineList("broken", "luna-7f3a", "sputnik")],
    catalogs: { "luna-7f3a": 502 },
  });
  await vi.waitFor(() => { expect(peers.sockets).toHaveLength(3); });
  const luna = machineSocket(peers, "luna-7f3a");
  luna.open();
  luna.receive(joinFrame(), unreadEvent("on-luna", 1));
  await vi.waitFor(() => { expect(peers.logs).toContain("machine luna-7f3a: disconnected from pi-web events; reconnecting in 5s"); });
  for (const socket of [local, machineSocket(peers, "sputnik")]) {
    socket.open();
    socket.receive(joinFrame(), unreadEvent("session-1", 1));
  }
  await sender.stop();

  expect(peers.logs).toContain("machine broken: not watched until the sender restarts: Alert sender state file has an unsupported format");
  expect(peers.logs).toContain("machine luna-7f3a: unread catch-up failed: HTTP 502");
  expect(peers.logs).toContain("machine luna-7f3a: ignored unread event: unread catch-up has not completed");
  expect(peers.sockets.filter(({ url }) => url === local.url)).toHaveLength(1);
  expect(sentPayloads(peers)).toEqual([gatewayPayload("local", "session-1", "unread"), gatewayPayload("sputnik", "session-1", "unread")]);
  expect(await readFile(brokenFile, "utf8")).toBe("{}\n");
});

it("keeps case-distinct machine checkpoints independent even on a case-insensitive volume", async () => {
  await useGateway();
  const registry = [machineList("sputnik", "Sputnik")];
  const first = await startSender({ registry: [...registry] });
  await vi.waitFor(() => { expect(first.peers.sockets).toHaveLength(3); });
  machineSocket(first.peers, "sputnik").receive(joinFrame(), unreadEvent("shared", 2));
  machineSocket(first.peers, "Sputnik").receive(joinFrame(), unreadEvent("shared", 4));
  await first.sender.stop();

  const files = (await readdir(directory)).filter((file) => file.startsWith("state."));
  expect(new Set(files.map((file) => file.toLowerCase())).size).toBe(2);
  const states = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(directory, file), "utf8"))));
  expect(Object.fromEntries(states.map(({ machine, unread }) => [machine, unread.completionOrder]))).toEqual({ sputnik: 2, Sputnik: 4 });

  const second = await startSender({ registry });
  await vi.waitFor(() => { expect(second.peers.sockets).toHaveLength(3); });
  for (const machine of ["sputnik", "Sputnik"]) machineSocket(second.peers, machine).receive(joinFrame(), unreadEvent("shared", 3));
  await second.sender.stop();
  expect(sentPayloads(second.peers)).toEqual([gatewayPayload("sputnik", "shared", "unread")]);
});

it("keeps the single-machine sender's state in gateway mode and catches up each machine from its own state after a restart", async () => {
  // Before the release transition, a single-machine sender recorded local's baseline.
  await useGateway({ machines: undefined, machine: "local" });
  let run = await startSender({ catalog: unreadCatalog("catalog-1", [["shared", 2]]) });
  run.socket.open();
  run.socket.receive(joinFrame());
  await run.sender.stop();
  expect(run.peers.fetches).toEqual([{ url: "http://127.0.0.1:8504/api/machines/local/sessions/unread", redirect: "error" }]);

  await useGateway();
  const sent = [];
  // The first gateway run finds nothing new on local and only sets sputnik's baseline; the second catches up both.
  for (const [local, sputnik] of [
    [[["shared", 2]], [["shared", 5]]],
    [[["shared", 6]], [["other", 7], ["shared", 5]]],
  ]) {
    run = await startSender({
      registry: [machineList("sputnik")],
      catalogs: { local: unreadCatalog("catalog-1", local), sputnik: unreadCatalog("catalog-1", sputnik) },
    });
    await vi.waitFor(() => { expect(run.peers.sockets).toHaveLength(2); });
    for (const socket of run.peers.sockets) {
      socket.open();
      socket.receive(joinFrame());
    }
    await run.sender.stop();
    sent.push(sentPayloads(run.peers));
  }
  expect(sent).toEqual([[], [gatewayPayload("local", "shared", "unread"), gatewayPayload("sputnik", "other", "unread")]]);
});

it("refuses both or neither of machine and machines, another machines value, or a session selector with machines", async () => {
  const peers = fakePeers();
  for (const [overrides, message] of [
    [{ machines: "gateway" }, "Config must set exactly one of machine and machines"],
    [{ machine: undefined }, "Config must set exactly one of machine and machines"],
    [{ machine: undefined, machines: "all" }, 'Config field machines must be "gateway"'],
    [{ machine: undefined, machines: true }, 'Config field machines must be "gateway"'],
    [{ machine: undefined, machines: "gateway", sessionId: "session-pilot" }, "Config field sessionId requires machine, not machines"],
  ]) {
    await writeConfig(overrides);
    await expect(startIosAlertSender(configPath, peers.deps)).rejects.toThrow(new Error(message));
  }
  expect(peers.sockets).toEqual([]);
  expect(peers.fetches).toEqual([]);
  expect(peers.connections).toEqual([]);
});

it("stops discovery that is waiting to retry or still reading, and watches no machine it finds afterwards", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await useGateway();
    let run = await startSender({ registry: [503] });
    await vi.waitFor(() => { expect(run.peers.logs).toContain("machine discovery failed: HTTP 503; retrying in 5s"); });
    await run.sender.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.peers.fetches).toEqual([{ url: MACHINE_LIST_URL, redirect: "error" }]);

    let answerRegistry;
    run = await startSender({ registry: [new Promise((resolve) => { answerRegistry = resolve; })] });
    const stopping = run.sender.stop();
    const closedDuringDiscovery = run.socket.closed;
    answerRegistry(machineList("sputnik"));
    await stopping;
    expect(closedDuringDiscovery).toBe(true);
    expect(run.peers.sockets.map(({ url }) => url)).toEqual(["ws://127.0.0.1:8504/api/machines/local/events"]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("runs as an installed command through a symlink, as npm installs package bins", async () => {
  const command = join(directory, "pi-web-ios-alert-sender");
  await symlink(fileURLToPath(new URL("./ios-alert-sender.mjs", import.meta.url)), command);
  const result = spawnSync(command, [], { encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stderr).toBe("Usage: pi-web-ios-alert-sender <config.json>\n");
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

/**
 * Fake pi-web socket and HTTP peers plus an APNs HTTP/2 peer that rejects one device. `catalogs` answers one
 * machine's unread catalog by machine ID; `registry` lists the gateway's answers to successive machine list
 * reads, each a body, an HTTP status or a thrown error, possibly behind a promise.
 */
function fakePeers({ catalog = unreadCatalog("catalog-1", []), catalogStatus = 200, catalogs = {}, registry = [], beforeApnsResponse } = {}) {
  const peers = { sockets: [], fetches: [], connections: [], catalog, catalogs, registry, requests: [], logs: [], time: START_TIME };
  class FakeWebSocket {
    binaryType = "blob";
    closed = false;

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
      this.closed = true;
      this.onclose();
    }
  }
  peers.deps = {
    WebSocket: FakeWebSocket,
    fetch: async (url, { redirect }) => {
      peers.fetches.push({ url, redirect });
      if (url === MACHINE_LIST_URL) return answer(await peers.registry.shift());
      const machine = decodeURIComponent(new URL(url).pathname.split("/")[3]);
      if (Object.hasOwn(peers.catalogs, machine)) return answer(await peers.catalogs[machine]);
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
          const request = { origin, headers, body: JSON.parse(body), bodyText: body };
          peers.requests.push(request);
          const rejected = headers[":path"] === `/3/device/${REJECTED_DEVICE}`;
          queueMicrotask(async () => {
            try {
              await beforeApnsResponse?.(request, peers);
            } catch (error) {
              stream.emit("error", error);
              return;
            }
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

function answer(value) {
  if (value instanceof Error) throw value;
  if (typeof value === "number") return { ok: false, status: value, text: async () => "" };
  return { ok: true, status: 200, text: async () => JSON.stringify(value) };
}

/** The opened socket for one machine's events, by its exact route. */
function machineSocket(peers, machine) {
  return peers.sockets.findLast((socket) => socket.url === `ws://127.0.0.1:8504/api/machines/${encodeURIComponent(machine)}/events`);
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

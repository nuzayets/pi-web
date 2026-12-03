#!/usr/bin/env node
// Turns one pi-web machine's unread and question signals into generic alerts through
// Apple's APNs sandbox, or production when configured. See docs/ios-alert-sender.md.
import { createPrivateKey, sign } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { connect as connectHttp2, constants as http2Constants } from "node:http2";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Device and provider tokens go only to Apple: the config picks one of these by name, never a URL.
const APNS_ORIGINS = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" };
// Apple rejects provider tokens older than an hour and throttles refreshes more frequent than every 20 minutes.
const PROVIDER_TOKEN_LIFETIME_MS = 50 * 60 * 1000;
const APNS_REQUEST_TIMEOUT_MS = 10_000;
const CATALOG_REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 5_000;
const STATE_VERSION = 1;
const INTERVENTION_REQUIRED_FLAG = "core:intervention-required";
// A marker may also come from a manual "mark unread", so unread alerts never claim the session finished.
const ALERT_TITLES = { unread: "A session is unread", question: "A session needs you" };
// The sender has no credentials for pi-web, so it must reach the API without the public access proxy.
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
// The app's persisted connection ID, compared case-sensitively by the app.
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// The enrollment file the native-ios-push plugin writes; its README in the user's dotfiles defines the format.
const REGISTRATION_FORMAT_VERSION = 1;
const REGISTRATION_MAX_DEVICES = 64;
const REGISTERED_TOKEN_PATTERN = /^(?:[0-9a-f]{2}){1,100}$/;

/**
 * @typedef {{ machine: string, session: string, kind: "unread" | "question" }} Alert
 * @typedef {{ deviceToken: string, connection?: string, expiresAt?: number }} Recipient
 * @typedef {{
 *   version: 1,
 *   machine: string,
 *   unread?: { catalogId: string, completionOrder: number },
 *   questions?: { epochId: string, sessions: string[] },
 * }} SenderState
 * @typedef {{ state: SenderState, alerts: Alert[] }} Decision
 */

/**
 * Start forwarding alerts for the machine named in the config file. Network and
 * clock built-ins are injectable so tests never reach pi-web or Apple.
 */
export async function startIosAlertSender(configPath, {
  WebSocket: WebSocketImpl = globalThis.WebSocket,
  fetch: fetchImpl = globalThis.fetch,
  connectHttp2: connect = connectHttp2,
  now = Date.now,
  log = (line) => { console.log(`${new Date().toISOString()} ${line}`); },
} = {}) {
  const config = await loadConfig(configPath);
  const urls = machineUrls(config.piWebUrl, config.machine);
  const privateKey = createPrivateKey(await readPrivateFile(config.keyFile, "APNs key file"));
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("APNs key file must contain a P-256 (ES256) private key");
  }
  // Refuses a malformed recipient file before connecting, in either mode.
  await recipientsNow();
  let state = await loadState(config.stateFile, config.machine);
  const apns = createApnsClient({ ...config, privateKey, connect, now, log });

  let stopped = false;
  let socket;
  let reconnectTimer;
  // One chain orders catch-up, live frames and state writes.
  let work = Promise.resolve();
  const enqueue = (task) => {
    work = work.then(task).catch((error) => { log(`alert processing failed: ${describeError(error)}`); });
  };

  async function commit(decide) {
    const decision = decide(state);
    if (decision.state === state) return;
    state = decision.state;
    // Saved before submission: a crash may drop an alert, and repeats one only after a logged save failure.
    try {
      await saveState(config.stateFile, state);
    } catch (error) {
      log(`could not save sender state: ${describeError(error)}`);
    }
    // The selector withholds only submission, so state still advances past other sessions' alerts.
    const alerts = config.sessionId === undefined ? decision.alerts : decision.alerts.filter((alert) => alert.session === config.sessionId);
    if (alerts.length > 0) await deliver(alerts);
  }

  function recipientsNow() {
    return config.registrationFile === undefined ? readRecipients(config.deviceTokenFile) : readRegistrations(config.registrationFile);
  }

  async function deliver(alerts) {
    let recipients;
    let noDevices = 0;
    for (const [alertIndex, alert] of alerts.entries()) {
      try {
        // Refresh enrollments between alerts, but keep the manual token file's batch behavior.
        if (config.registrationFile !== undefined || recipients === undefined) recipients = await recipientsNow();
      } catch (error) {
        log(`skipped ${String(alerts.length - alertIndex)} alert(s): ${describeError(error)}`);
        break;
      }
      const payload = alertPayload(alert);
      let attempted = false;
      for (const [index, { deviceToken, connection, expiresAt }] of recipients.entries()) {
        // Previous APNs sends may have taken this device past its expiry.
        if (expiresAt !== undefined && now() >= expiresAt) continue;
        attempted = true;
        const device = `device ${String(index + 1)}`;
        try {
          const response = await apns.send(deviceToken, connection === undefined ? payload : { ...payload, connection });
          log(response.status === 200
            ? `submitted ${alert.kind} alert to ${device}`
            : `APNs rejected ${alert.kind} alert for ${device}: HTTP ${String(response.status)}${response.reason === undefined ? "" : ` ${response.reason}`}`);
        } catch (error) {
          log(`APNs request for ${device} failed: ${describeError(error)}`);
        }
      }
      if (!attempted) noDevices += 1;
    }
    if (noDevices > 0) log(`no enrolled devices for ${String(noDevices)} alert(s)`);
  }

  /** Returns whether the unread watermark now reflects the current catalog. */
  async function catchUpUnread() {
    let catalog;
    try {
      // A redirect could leave loopback, the only host the sender trusts.
      const response = await fetchImpl(urls.unread, { redirect: "error", signal: AbortSignal.timeout(CATALOG_REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      catalog = parseUnreadCatalog(parseJson(await response.text(), "unread catalog"));
    } catch (error) {
      log(`unread catch-up failed: ${describeError(error)}`);
      return false;
    }
    await commit((current) => applyUnreadCatalog(current, catalog));
    return true;
  }

  function connectEvents() {
    const connection = new WebSocketImpl(urls.events);
    // pi-web's proxy forwards the daemon's JSON as binary frames, which Node
    // would otherwise deliver as Blobs that cannot be read synchronously.
    connection.binaryType = "arraybuffer";
    socket = connection;
    // The web tier opens the socket before the daemon subscribes it, and a
    // marker created in between is in neither a catalog read at open nor the
    // stream. The daemon's first frame is its status snapshot, sent once the
    // subscription is live, so catch-up starts there.
    let joined = false;
    // Live unread events wait behind the catalog request and are dropped until
    // it succeeds, so they cannot move the watermark past a missed entry.
    let caughtUp = false;
    connection.onopen = () => { log("connected to pi-web events"); };
    connection.onmessage = (message) => {
      let frame;
      try {
        frame = parseEventFrame(message.data);
      } catch (error) {
        log(`ignored event frame: ${describeError(error)}`);
        return;
      }
      if (frame?.type === "machine.status" && !joined) {
        joined = true;
        enqueue(async () => {
          caughtUp = await catchUpUnread();
          if (!caughtUp) connection.close();
        });
      }
      if (frame?.type === "machine.status") enqueue(() => commit((current) => applyMachineStatus(current, frame.status)));
      if (frame?.type === "sessions.unread") {
        enqueue(() => {
          if (caughtUp) return commit((current) => applyUnreadEvent(current, frame));
          log("ignored unread event: unread catch-up has not completed");
          return undefined;
        });
      }
    };
    connection.onclose = () => {
      if (socket === connection) socket = undefined;
      if (stopped) return;
      const phase = joined ? "" : " before the session daemon sent its status snapshot";
      log(`disconnected from pi-web events${phase}; reconnecting in ${String(RECONNECT_DELAY_MS / 1000)}s`);
      reconnectTimer = setTimeout(connectEvents, RECONNECT_DELAY_MS);
    };
  }

  connectEvents();
  return {
    /** Disconnect, finish queued alerts, then release the APNs connection. */
    async stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      socket?.close();
      await work;
      apns.close();
    },
  };
}

/**
 * Reconnect catch-up. Entries still in the catalog and newer than the
 * watermark alert; a first or reset catalog cannot be compared, so it only
 * sets the baseline.
 * @returns {Decision}
 */
function applyUnreadCatalog(state, catalog) {
  const entries = [...catalog.sessions].sort((left, right) => left.completionOrder - right.completionOrder);
  const watermark = state.unread;
  if (watermark?.catalogId !== catalog.catalogId) {
    return { state: { ...state, unread: { catalogId: catalog.catalogId, completionOrder: entries.at(-1)?.completionOrder ?? 0 } }, alerts: [] };
  }
  const missed = entries.filter((entry) => entry.completionOrder > watermark.completionOrder);
  const latest = missed.at(-1);
  if (latest === undefined) return { state, alerts: [] };
  return {
    state: { ...state, unread: { catalogId: catalog.catalogId, completionOrder: latest.completionOrder } },
    alerts: missed.map((entry) => ({ machine: state.machine, session: entry.sessionId, kind: "unread" })),
  };
}

/** @returns {Decision} */
function applyUnreadEvent(state, event) {
  if (event.unread === null) return { state, alerts: [] };
  const watermark = state.unread;
  const sameCatalog = watermark?.catalogId === event.catalogId;
  if (sameCatalog && event.unread.completionOrder <= watermark.completionOrder) return { state, alerts: [] };
  return {
    state: { ...state, unread: { catalogId: event.catalogId, completionOrder: event.unread.completionOrder } },
    // An order from another catalog cannot be compared with the watermark, so it only re-baselines.
    alerts: sameCatalog ? [{ machine: state.machine, session: event.sessionId, kind: "unread" }] : [],
  };
}

/**
 * Alerts when a session's intervention flag rises. The socket delivers
 * complete snapshots in order, so each frame replaces the last; a new daemon
 * epoch re-baselines without alerting.
 * @returns {Decision}
 */
function applyMachineStatus(state, status) {
  // Daemons that predate per-session flags omit the map, so their questions cannot be detected.
  if (status.sessions === undefined) return { state, alerts: [] };
  const flagged = Object.entries(status.sessions)
    .filter(([, flags]) => flags[INTERVENTION_REQUIRED_FLAG] === true)
    .map(([sessionId]) => sessionId)
    .sort();
  const previous = state.questions;
  const sameEpoch = previous?.epochId === status.epochId;
  if (sameEpoch && previous.sessions.length === flagged.length && previous.sessions.every((sessionId, index) => sessionId === flagged[index])) {
    return { state, alerts: [] };
  }
  return {
    state: { ...state, questions: { epochId: status.epochId, sessions: flagged } },
    alerts: sameEpoch
      ? flagged.filter((sessionId) => !previous.sessions.includes(sessionId)).map((session) => ({ machine: state.machine, session, kind: "question" }))
      : [],
  };
}

/** Generic by design: Apple's servers carry it, so it holds no transcript, path or session name. */
function alertPayload(alert) {
  return { aps: { alert: { title: ALERT_TITLES[alert.kind] } }, machine: alert.machine, session: alert.session, kind: alert.kind };
}

function createApnsClient({ apnsOrigin, teamId, keyId, bundleId, privateKey, connect, now, log }) {
  let session;
  let token;

  function authorization() {
    const issuedAt = now();
    if (token === undefined || issuedAt - token.issuedAt >= PROVIDER_TOKEN_LIFETIME_MS) {
      token = { issuedAt, value: providerToken(teamId, keyId, privateKey, Math.floor(issuedAt / 1000)) };
    }
    return `bearer ${token.value}`;
  }

  function openSession() {
    if (session !== undefined && !session.closed && !session.destroyed) return session;
    const opened = connect(apnsOrigin);
    // In-flight requests reject on their own; an idle failure only retires the connection.
    opened.on("error", (error) => { log(`APNs connection failed: ${describeError(error)}`); });
    opened.on("close", () => { if (session === opened) session = undefined; });
    session = opened;
    return opened;
  }

  return {
    send(deviceToken, payload) {
      return new Promise((resolveResponse, reject) => {
        const stream = openSession().request({
          ":method": "POST",
          ":path": `/3/device/${deviceToken}`,
          authorization: authorization(),
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-topic": bundleId,
        });
        let status;
        let body = "";
        stream.setEncoding("utf8");
        stream.setTimeout(APNS_REQUEST_TIMEOUT_MS, () => { stream.close(http2Constants.NGHTTP2_CANCEL); });
        stream.on("response", (headers) => { status = headers[":status"]; });
        stream.on("data", (chunk) => { body += chunk; });
        stream.on("end", () => { resolveResponse({ status, reason: apnsReason(body) }); });
        stream.on("error", reject);
        // No-op after a response; otherwise covers cancellation and resets.
        stream.on("close", () => { reject(new Error("APNs request closed without a response")); });
        stream.end(JSON.stringify(payload));
      });
    },
    close() {
      session?.close();
    },
  };
}

function providerToken(teamId, keyId, privateKey, issuedAtSeconds) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "ES256", kid: keyId })}.${encode({ iss: teamId, iat: issuedAtSeconds })}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

function apnsReason(body) {
  if (body === "") return undefined;
  try {
    const parsed = JSON.parse(body);
    return isRecord(parsed) && typeof parsed.reason === "string" ? parsed.reason : undefined;
  } catch {
    return undefined;
  }
}

async function loadConfig(configPath) {
  const config = parseJson(await readFile(configPath, "utf8"), "Alert sender config");
  if (!isRecord(config)) throw new Error("Alert sender config must be a JSON object");
  const text = (field) => requireText(config[field], `Config field ${field}`);
  const fileFromConfig = (field) => resolve(dirname(resolve(configPath)), text(field));
  // Automatic enrollment replaces the manual token file; one sender never mixes the two.
  if ((config.deviceTokenFile === undefined) === (config.registrationFile === undefined)) {
    throw new Error("Config must set exactly one of deviceTokenFile and registrationFile");
  }
  // App builds enroll whatever environment they were signed for, so an automatic sender must name it.
  if (config.registrationFile !== undefined && config.apnsEnvironment === undefined) {
    throw new Error("Config field apnsEnvironment is required with registrationFile");
  }
  // Optional so existing sandbox configs keep working unchanged.
  const environment = config.apnsEnvironment === undefined ? "sandbox" : config.apnsEnvironment;
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error('Config field apnsEnvironment must be "sandbox" or "production"');
  }
  // Optional so existing configs keep alerting for every session; when set, only exactly this session alerts.
  const sessionId = config.sessionId === undefined ? undefined : text("sessionId");
  const registrationFile = config.registrationFile === undefined ? undefined : fileFromConfig("registrationFile");
  const stateFile = fileFromConfig("stateFile");
  if (registrationFile === stateFile) throw new Error("Config fields registrationFile and stateFile must name different files");
  return {
    apnsOrigin: APNS_ORIGINS[environment],
    sessionId,
    piWebUrl: text("piWebUrl"),
    machine: text("machine"),
    bundleId: text("bundleId"),
    teamId: text("teamId"),
    keyId: text("keyId"),
    keyFile: fileFromConfig("keyFile"),
    deviceTokenFile: config.deviceTokenFile === undefined ? undefined : fileFromConfig("deviceTokenFile"),
    registrationFile,
    stateFile,
  };
}

/** Machine-scoped routes keep the alert's machine id meaningful when more machines are added later. */
function machineUrls(piWebUrl, machine) {
  const base = new URL(piWebUrl);
  if (base.protocol !== "http:" || !LOOPBACK_HOSTNAMES.has(base.hostname)) {
    throw new Error("Config field piWebUrl must be an http:// URL on this host's loopback interface");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const machinePath = `api/machines/${encodeURIComponent(machine)}/`;
  const events = new URL(`${machinePath}events`, base);
  events.protocol = "ws:";
  return { events: events.href, unread: new URL(`${machinePath}sessions/unread`, base).href };
}

async function readPrivateFile(path, label) {
  const info = await stat(path);
  if ((info.mode & 0o077) !== 0) throw new Error(`${label} must be readable only by its owner (chmod 600)`);
  return readFile(path, "utf8");
}

/**
 * One hex token per line, as the app displays it, optionally followed by the ID of the app connection its alerts
 * are for; blank lines and `#` comments are ignored. A repeated token must repeat its connection ID too, so a
 * device never gets alerts both with and without one. Errors cite line numbers, never file contents.
 * @returns {Promise<Recipient[]>}
 */
async function readRecipients(path) {
  const recipients = [];
  /** @type {Map<string, { line: number, connection?: string }>} */
  const firstListings = new Map();
  for (const [index, line] of (await readPrivateFile(path, "Device token file")).split("\n").entries()) {
    const entry = line.trim();
    if (entry === "" || entry.startsWith("#")) continue;
    const lineNumber = index + 1;
    const [token, connection, ...extra] = entry.split(/[ \t]+/);
    if (!/^(?:[0-9a-f]{2})+$/i.test(token)) throw new Error(`Device token file line ${String(lineNumber)} does not start with a hex device token`);
    if (extra.length > 0) throw new Error(`Device token file line ${String(lineNumber)} holds more than a device token and a connection ID`);
    if (connection !== undefined && !CONNECTION_ID_PATTERN.test(connection)) {
      throw new Error(`Device token file line ${String(lineNumber)} has an invalid connection ID`);
    }
    const deviceToken = token.toLowerCase();
    const first = firstListings.get(deviceToken);
    if (first === undefined) {
      firstListings.set(deviceToken, { line: lineNumber, connection });
    } else if (first.connection !== connection) {
      const difference = first.connection === undefined || connection === undefined ? "with and without a connection ID" : "with different connection IDs";
      throw new Error(`Device token file lines ${String(first.line)} and ${String(lineNumber)} list one device token ${difference}`);
    }
    recipients.push(connection === undefined ? { deviceToken } : { deviceToken, connection });
  }
  if (recipients.length === 0) throw new Error("Device token file lists no device tokens");
  return recipients;
}

/**
 * A missing enrollment file means none have enrolled yet; anything but the exact format refuses dispatch rather than guessing.
 * Keep expiry on each recipient for the check at submission time. Errors quote no content.
 * @returns {Promise<Recipient[]>}
 */
async function readRegistrations(path) {
  let source;
  try {
    source = await readPrivateFile(path, "Registration file");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  }
  const registry = parseJson(source, "Registration file");
  const malformed = () => new Error("Registration file is malformed");
  if (!isRecord(registry) || Object.keys(registry).length !== 2 || registry.version !== REGISTRATION_FORMAT_VERSION) throw malformed();
  if (!Array.isArray(registry.devices) || registry.devices.length > REGISTRATION_MAX_DEVICES) throw malformed();
  const tokens = new Set();
  const connections = new Set();
  const recipients = [];
  for (const device of registry.devices) {
    if (!isRecord(device) || Object.keys(device).length !== 3) throw malformed();
    const { token, connection, expiresAt } = device;
    if (typeof token !== "string" || !REGISTERED_TOKEN_PATTERN.test(token) || tokens.has(token)) throw malformed();
    if (typeof connection !== "string" || !CONNECTION_ID_PATTERN.test(connection) || connections.has(connection)) throw malformed();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw malformed();
    tokens.add(token);
    connections.add(connection);
    recipients.push({ deviceToken: token, connection, expiresAt });
  }
  return recipients;
}

/** @returns {Promise<SenderState>} */
async function loadState(path, machine) {
  let source;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return { version: STATE_VERSION, machine };
    throw error;
  }
  const state = parseJson(source, "Alert sender state file");
  if (!isRecord(state) || state.version !== STATE_VERSION) throw new Error("Alert sender state file has an unsupported format");
  if (state.machine !== machine) throw new Error("Alert sender state file belongs to another machine; use one state file per machine");
  return state;
}

async function saveState(path, state) {
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, path);
}

function parseEventFrame(data) {
  let text;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else throw new Error("content is neither text nor bytes");
  const frame = parseJson(text, "content");
  if (!isRecord(frame)) throw new Error("not a JSON object");
  if (frame.type === "machine.status") {
    const status = frame.status;
    if (!isRecord(status)) throw new Error("machine.status without a snapshot");
    requireText(status.epochId, "machine.status epochId");
    if (status.sessions !== undefined && (!isRecord(status.sessions) || !Object.values(status.sessions).every(isRecord))) {
      throw new Error("machine.status sessions must map ids to flags");
    }
    return frame;
  }
  if (frame.type === "sessions.unread") {
    requireText(frame.catalogId, "sessions.unread catalogId");
    requireText(frame.sessionId, "sessions.unread sessionId");
    if (frame.unread !== null) {
      if (!isRecord(frame.unread)) throw new Error("sessions.unread unread must be an object or null");
      requireCompletionOrder(frame.unread.completionOrder);
    }
    return frame;
  }
  return undefined;
}

function parseUnreadCatalog(value) {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error("unread catalog must list sessions");
  return {
    catalogId: requireText(value.catalogId, "unread catalog catalogId"),
    sessions: value.sessions.map((entry) => {
      if (!isRecord(entry)) throw new Error("unread catalog entries must be objects");
      return { sessionId: requireText(entry.sessionId, "unread catalog sessionId"), completionOrder: requireCompletionOrder(entry.completionOrder) };
    }),
  };
}

/** Unlike `JSON.parse` errors, the message quotes no input, which may hold paths or identifiers. */
function parseJson(source, label) {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function requireText(value, label) {
  if (typeof value !== "string" || value === "") throw new Error(`${label} must be a non-empty string`);
  return value;
}

function requireCompletionOrder(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("completionOrder must be a positive integer");
  return value;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

// Installed as a package bin, argv[1] is a symlink to this file.
if (process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const configPath = process.argv[2];
  if (configPath === undefined) {
    console.error("Usage: pi-web-ios-alert-sender <config.json>");
    process.exitCode = 2;
  } else {
    const sender = await startIosAlertSender(configPath);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void sender.stop(); });
  }
}

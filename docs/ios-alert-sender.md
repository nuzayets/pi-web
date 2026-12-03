# iOS alert sender

`pi-web-ios-alert-sender` (`scripts/ios-alert-sender.mjs`) sends a push alert to an iPhone or iPad when a pi-web session becomes unread or needs an answer, even while the app is suspended. It is optional: the package installs the command, but pi-web never configures or starts it. It submits to Apple's development sandbox (`api.sandbox.push.apple.com`) unless its config [chooses production](#apns-environment).

Normal setup is managed: the dotfiles updater provisions the APNs key and the sender's config and service on eligible hosts where the `native-ios-push` plugin is already linked. A keyless update does not opt in a new host. See the [managed setup guide](https://github.com/nuzayets/dotfiles/blob/main/pi/pi-web-plugins/native-ios-push/README.md). Each device then enrolls itself while it is signed in to the server and has **Notify me about sessions** on in PiNative. There are no credentials to copy by hand or extra per-device steps. The rest of this page describes what the sender does and the config it reads.

The sender learns its recipients in one of two ways:

- **Automatic enrollment**, which the managed setup uses: the app enrolls itself through the plugin, and the sender reads the plugin's enrollment file. See [Automatic enrollment](#automatic-enrollment).
- **Manual token file** (legacy): one line per device. It remains for older configs and tests. Current PiNative builds export no device tokens; see [Legacy manual pairing](#legacy-manual-pairing).

## Verified so far

- **Device delivery, one machine.** PiNative TestFlight build 0.1.0 (25) enrolled automatically with a managed single-machine sender. That sender delivered one unread alert through production APNs to an iPad and an iPhone, both in the background. Tapping the alert on the iPad opened that exact session. Cold launches, question alerts and catch-up after a restart have not been tried on a device.
- **Gateway mode.** On a production gateway, the sender connected to every machine the gateway listed and kept the existing enrollments. Remote recipients, payloads and reconnects are verified only with the stubs under [Tests](#tests). No alert for a remote machine has been observed on a device.

## What it sends

| Trigger | Title | `kind` |
| --- | --- | --- |
| A `sessions.unread` event with a marker newer than the last one handled | A session is unread | `unread` |
| A session's `core:intervention-required` flag in `machine.status` changes from unset to set, for example while `ask_user` waits | A session needs you | `question` |

A manual "mark unread" produces the same event as a finished turn, so unread alerts never say that a session finished.

Each alert is a separate HTTP/2 request per device token, with `apns-push-type: alert`, `apns-priority: 10`, `apns-topic` set to the bundle ID, and a provider token signed with the APNs key. The payload carries only IDs:

```json
{
  "aps": { "alert": { "title": "A session needs you" } },
  "machine": "local",
  "session": "<sessionId>",
  "kind": "question"
}
```

It holds no transcript text, path or session name, because Apple's servers carry it.

A device listed with a [connection ID](#connection-ids) also gets that ID as the last field, so the app opens the session on the connection it belongs to:

```json
{
  "aps": { "alert": { "title": "A session needs you" } },
  "machine": "local",
  "session": "<sessionId>",
  "kind": "question",
  "connection": "<connection ID>"
}
```

The ID goes only to the device it is listed with. A device listed by token alone gets exactly the first payload, with no `connection` field.

## Requirements

- Node.js 22.19 or newer. The sender uses only Node built-ins.
- pi-web's web/API server reachable at an `http://` loopback address (`127.0.0.1`, `localhost` or `[::1]`). The sender has no pi-web credentials and refuses other hosts, including redirects to them.
- A build of the iOS app with the `aps-environment` entitlement, and an APNs auth key (`.p8` file, Key ID, Team ID) that Apple allows for that build's [environment](#apns-environment) and bundle ID. Obtaining these requires a paid Apple Developer account and happens outside this repository.

## Manual configuration

This is for running the sender by hand, for example in development. A managed server needs none of it.

Keep these files in a private directory outside the repository, readable only by you (`chmod 600`). The sender refuses a key or token file with any group or other permissions.

- **APNs key**: the `.p8` file Apple issued.
- **Device tokens** (manual mode only): one device per line: its hex token, optionally followed by a space and a [connection ID](#connection-ids). Blank lines and lines starting with `#` are ignored. The file is read again whenever alerts are sent, so edits apply without a restart. Logs refer to tokens by position (`device 2`), never by value.
- **Config**: relative paths resolve against the config file's directory. The sender creates the state file.

```json
{
  "piWebUrl": "http://127.0.0.1:8504",
  "machine": "local",
  "bundleId": "<iOS bundle ID>",
  "teamId": "<Team ID>",
  "keyId": "<Key ID>",
  "keyFile": "AuthKey.p8",
  "deviceTokenFile": "device-tokens.txt",
  "stateFile": "state.json"
}
```

### APNs environment

The optional `apnsEnvironment` field chooses where alerts go:

| Value | APNs host | For device tokens from |
| --- | --- | --- |
| `"sandbox"`, or no field | `api.sandbox.push.apple.com` | development-signed builds |
| `"production"` | `api.push.apple.com` | TestFlight and App Store builds |

Any other value, including a URL, stops the sender before it connects to pi-web or Apple. Only the host changes: requests, payloads and connection IDs are the same in both environments.

A device token works only in the environment of the build that registered it; Apple rejects it in the other one, typically with `BadDeviceToken`.

PiNative's TestFlight and App Store builds register production tokens, so their sender uses `"production"` and a production APNs key for the app's bundle ID (the `bundleId` topic). The managed config does both. A sandbox sender needs a state file of its own.

### Session selector

The optional `sessionId` field limits alerts to one session. With it, the sender submits only alerts whose session ID equals the value exactly, from live events and from catch-up alike. Alerts for other sessions make no APNs request. The state file still records them as handled, so removing the field later does not replay them. Without the field, every session alerts as before. A value that is not a non-empty string stops the sender before it connects to pi-web or Apple.

The managed config sets no `sessionId`. Logs never name the session.

Run the installed command, or `node scripts/ios-alert-sender.mjs` from a pi-web checkout, and stop it with Ctrl-C:

```sh
pi-web-ios-alert-sender ~/.config/pi-web-ios-alerts/config.json
```

Logs report connections and per-device submission results, including Apple's rejection reason. They contain no tokens, connection IDs, key identifiers or session IDs. A submitted request means only that Apple accepted it; APNs can still delay or drop the alert.

## Automatic enrollment

With the `native-ios-push` plugin enabled on the server, a PiNative build that supports automatic enrollment enrolls each device that has **Notify me about sessions** on, for each of its signed-in connections to this server, and withdraws it on opt-out, sign-out and removal. The plugin keeps one owner-only file of enrolled devices; the sender reads it and never writes it.

The plugin accepts enrollments only while the sender is running and has initialized on the provisioned key and config. Setting `plugins.native-ios-push.enabled` to `false` in the host's pi-web config disables the plugin.

The sender uses `registrationFile` instead of `deviceTokenFile`. See the [gateway config example](#machines); the managed config uses `"machine": "local"` instead of `"machines": "gateway"` on older releases. TestFlight and App Store builds use `"apnsEnvironment": "production"`.

The file is `$PI_WEB_DATA_DIR/plugin-data/native-ios-push/registrations.json`. It must be distinct from the sender's writable `stateFile`. A config that sets both `deviceTokenFile` and `registrationFile`, or `registrationFile` without `apnsEnvironment`, stops the sender before it connects.

Earlier, the plugin was turned on by hand with `PI_WEB_NATIVE_IOS_PUSH=1` in the session daemon's environment. That variable no longer activates enrollment.

The file is `{"version":1,"devices":[{"token","connection","expiresAt"}]}`: at most 64 devices, each a lowercase hex token of 1 to 100 bytes, a [connection ID](#connection-ids), and an expiry in milliseconds since the epoch. Tokens and connection IDs are each unique. The plugin's `README.md` is the reference for the format and for the plugin's requests.

- Version 1 records take both kinds. The first narrower choice accepted for a capable sender switches the file permanently to `version: 2`: every record also has `kinds`, one of `["unread"]`, `["question"]` or `["unread","question"]`. A device is enrolled while the sender's clock is before its `expiresAt`. Each renewal sets a 30-day expiry, so a device that stops using this server, or could not withdraw, stops receiving alerts within 30 days.
- The file is read for each alert, live or catch-up; after an APNs await, the sender rechecks the token, connection, expiry and kind before submitting to another device. An absent file means no recipients. If no enrolled device takes the kind, the log says `no enrolled devices take N alert(s)`.
- An invalid or exposed roster stops the sender at start and withholds alerts while running. The log quotes none of its content. The sender never repairs or replaces it.

### Who can enroll

pi-web has no user accounts, and the plugin sees no caller identity. Anyone who can reach this server's API can enroll a device and then receives an alert, naming only the machine and session IDs, for every session on the server, and with [`"machines": "gateway"`](#machines) on every machine it routes to. Enable the plugin only on a server whose whole origin is behind an authenticating proxy, such as Cloudflare Access, allowing only the people who may use the server, and reject direct connections that bypass it. Host and Origin header checks are not authentication. The sender itself connects only to the loopback address.

## Connection IDs

The app can hold connections to several pi-web servers, whose machine and session IDs can coincide, such as `local`. A connection ID tells the app which of its connections an alert belongs to. It belongs to one connection on one device: replacing a connection's address in the app's Settings, or adding a connection again, gives it a new ID. With automatic enrollment the app sends the ID with its token and enrolls again under a new one, replacing the old record.

### Legacy manual pairing

This served the pilot before automatic enrollment, which PiNative has used since build 0.1.0 (25). Before it, development builds launched with `--development-push` wrote the token and their connection IDs into their container, and TestFlight build 0.1.0 (24) offered **Share Pairing Line** instead. Current builds export neither, so a manual token file only keeps such lines working. Lines with and without a connection ID can share a file:

```text
# A device paired with its connection to this pi-web
<hex device token> <connection ID>
# A device listed by token alone
<hex device token>
```

A connection ID is 1 to 128 ASCII letters, digits, `_` or `-`, copied exactly; case matters. The sender refuses to start, or skips the alerts when the file changes while it runs, if the file has:

- a malformed line or connection ID;
- one token listed both with and without a connection ID;
- one token listed with two different connection IDs.

These errors name line numbers only, never tokens or connection IDs. As before, a token listed more than once in the same way gets each alert once per line.

A bare `<hex>` line still works as before and never sends a connection ID, even if the device has one for this pi-web. The app opens a session from such an alert only while exactly one of its connections gets pushes.

A device that receives alerts from several pi-web servers appears in each of their senders' files with the same token and, in each file, the connection ID of its connection to that server. A line whose connection ID is out of date still receives the alerts, but tapping one opens no session.

## Restarts and reconnects

The state file records the newest unread marker handled and the sessions already known to be waiting for an answer. After a start or reconnect, the sender waits for the status snapshot the session daemon sends once it is streaming events to the sender. It then reads the current unread catalog and alerts for:

- unread markers newer than the recorded one that are still unread;
- questions still waiting that were not waiting before.

This is best-effort catch-up, not replay:

- A marker read, or a question answered, while the sender was disconnected produces no alert.
- A session marked unread again replaces its earlier marker, and only the newest marker can alert.
- The first run and a reset unread catalog only set a new baseline.
- A restarted session daemon keeps its unread catalog, so unread catch-up still applies. It resets only the question baseline: questions already waiting when the sender reconnects produce no alert.
- State is saved before submitting, so a crash can drop an alert. An alert can repeat only if saving the state failed, which is logged; the sender does not retry or queue alerts.

The sender cannot recall a delivered notification. When PiNative 0.1.0 (26) or later becomes active or refreshes a connection while active, it checks delivered notifications that name a matching connection and removes only those it can confirm are handled. PiNative does not remove them while suspended.

## Machines

A sender watches one machine, or every machine its pi-web gateway lists. Either way it reads the machine-scoped routes `/api/machines/<machine>/events` and `/api/machines/<machine>/sessions/unread` on the loopback pi-web, and puts the machine ID in every payload, so the app can tell machines apart.

- **One machine.** `"machine": "<id>"`, normally `local`, as in the examples above. This is the only mode of releases before gateway mode, and the managed config keeps it for them. The optional [session selector](#session-selector) applies only here.
- **Gateway.** `"machines": "gateway"` instead of `machine`, which the managed config sets where the release supports it. It covers the gateway's own `local` machine and every remote machine registered on it, with one sender, key and enrollment file on the gateway and nothing installed on the remote machines.

```json
{
  "piWebUrl": "http://127.0.0.1:8504",
  "machines": "gateway",
  "bundleId": "<iOS bundle ID>",
  "teamId": "<Team ID>",
  "keyId": "<Key ID>",
  "keyFile": "AuthKey.p8",
  "registrationFile": "/home/<user>/.pi-web/plugin-data/native-ios-push/registrations.json",
  "apnsEnvironment": "production",
  "stateFile": "state.json"
}
```

In gateway mode:

- The sender watches `local` at once, as a one-machine sender does. It then reads `GET /api/machines?identity=cached` from the same loopback address, retrying every 5 seconds until the gateway answers. It starts the other listed feeds without waiting for remote display names. The gateway relays those machines' routes with the access it already has to them; the sender holds no credentials for them and never connects to their addresses.
- The list is read once per start. A machine added to or removed from the gateway later is watched or dropped when the sender next restarts, not at an interval. The managed updater restarts the sender with each PI WEB restart it makes; otherwise restart the sender's service.
- A machine watched for the first time has no state, so its first catch-up only sets a baseline: unread entries and questions already pending then produce no alert. Nothing earlier is replayed.
- Each alert carries the gateway's ID for the machine, the one the app uses on its connection to the gateway. Machines can share raw session IDs; the `machine` field tells them apart.
- Each machine has its own connection, reconnects, catch-up and state, as described under [Restarts and reconnects](#restarts-and-reconnects). A machine that is unreachable or whose catch-up fails delays no other machine's alerts.
- `local` keeps the configured `stateFile`, so a one-machine `local` sender switched to gateway mode keeps its state. Every other machine has a file of the same format beside it, with a digest of its exact ID before the extension. A machine whose state file cannot be read is logged and left unwatched until the next restart. Nothing deletes the file of a removed machine.
- `sessionId` is refused, and so is a config that sets both `machine` and `machines`, or another `machines` value. List entries without an ID of 1 to 256 characters with no control characters, or whose ID is `.` or `..`, are skipped and counted in the log.
- Each machine's log lines start with `machine <id>: `. Discovery and the shared APNs connection log without it. No line names a session, token or connection.

The module exports `GATEWAY_MACHINES` so that an installer can tell a sender with gateway mode from an older one. An older sender refuses a config without `machine`.

## Tests

`scripts/ios-alert-sender.test.mjs` drives the sender with fake pi-web socket and HTTP peers, a fake HTTP/2 peer and a generated key. For automatic enrollment it checks fan-out to every enrolled device with its connection ID, each device's chosen kinds on every gateway machine, live and after a reconnect, beside an older enrollment that gets every kind, invalid or exposed version 1 and version 2 rosters withholding alerts, renewal and withdrawal during fan-out, the expiry boundary live and in catch-up, a missing or empty file, refusal of malformed, oversized and exposed files at start and while running, the config rules for `registrationFile`, and that the installed command runs through a symlink. It also checks the exact request path, headers, signed provider token and payload, including the exact payload bytes with and without a connection ID; the APNs host for each `apnsEnvironment` and the refusal of any other value before a connection; that a `sessionId` keeps other sessions' live and catch-up alerts from reaching APNs while state still advances, and the refusal of an invalid one before a connection; gateway mode with cached discovery that fails before it answers, invalid route IDs skipped, exact machine IDs and per-device payloads for local and two remotes sharing a raw session ID, isolated remote reconnect and catch-up, one machine's unreachable feed or unusable state file leaving the others watched, separate checkpoints for case-distinct IDs, the local state file kept across the switch, per-machine catch-up after restart, config rules, and feed shutdown while discovery is still pending or waiting to retry; device token file validation; completion ordering, manual marks, question edges, epoch and catalog resets; and catch-up after a restart, a late daemon subscription or a failed catalog read. It never contacts pi-web, Apple or the network.

```sh
npm test -- scripts/ios-alert-sender.test.mjs
```

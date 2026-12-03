# iOS alert sender (development pilot)

`scripts/ios-alert-sender.mjs` sends a push alert to an iPhone or iPad when a pi-web session becomes unread or needs an answer, even while the app is suspended. It is an optional development tool: it submits to Apple's development sandbox (`api.sandbox.push.apple.com`) unless its config [chooses production](#apns-environment), and pi-web neither installs nor starts it.

So far it has been verified only against synthetic fixtures with fake pi-web, fake APNs, and throwaway keys. Delivery through Apple's sandbox or production service to a device has not been tested.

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

## Set up

Keep these files in a private directory outside the repository, readable only by you (`chmod 600`). The sender refuses a key or token file with any group or other permissions.

- **APNs key**: the `.p8` file Apple issued.
- **Device tokens**: one device per line, copied from the app: its hex token, optionally followed by a space and a [connection ID](#connection-ids). Blank lines and lines starting with `#` are ignored. The file is read again whenever alerts are sent, so edits apply without a restart. Logs refer to tokens by position (`device 2`), never by value.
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

For the PiNative TestFlight pilot, set `"apnsEnvironment": "production"` and use a production APNs key scoped to the app's bundle ID (the `bundleId` topic). On the device running the TestFlight build, open PiNative's **Notifications** settings, turn on **Notify me about sessions**, and allow notifications in iOS. Use **Share Pairing Line** for the intended server, identified by its address, to get the production device token and its connection ID. Put that line in the production sender's device token file, not in logs or chat. Keep the production sender's token and state files separate from the sandbox sender's.

### Session selector

The optional `sessionId` field limits alerts to one session. With it, the sender submits only alerts whose session ID equals the value exactly, from live events and from catch-up alike. Alerts for other sessions make no APNs request. The state file still records them as handled, so removing the field later does not replay them. Without the field, every session alerts as before. A value that is not a non-empty string stops the sender before it connects to pi-web or Apple.

The TestFlight pilot's config sets `sessionId` to its one designated session and uses a state file of its own. Logs never name the session.

Run it from a pi-web checkout and stop it with Ctrl-C:

```sh
node scripts/ios-alert-sender.mjs ~/.config/pi-web-ios-alerts/config.json
```

Logs report connections and per-device submission results, including Apple's rejection reason. They contain no tokens, connection IDs, key identifiers or session IDs. A submitted request means only that Apple accepted it; APNs can still delay or drop the alert.

## Connection IDs

The app can hold connections to several pi-web servers, whose machine and session IDs can coincide, such as `local`. A connection ID tells the app which of its connections an alert belongs to.

For TestFlight, use **Share Pairing Line** as described under [APNs environment](#apns-environment). In the development launch workflow, `--development-push` makes the app write two owner-only files side by side in its container:

- `development-push-token`: the device's hex token alone, as before;
- `development-push-connections`: one `<connectionId> <address>` line per connection that gets pushes, with no token.

To pair the device with this sender's pi-web, find the line in `development-push-connections` whose address is that server's. In the sender's device token file, write the hex token from `development-push-token`, a space, and that line's connection ID. Leave the address out: it only tells the lines apart, and the sender rejects anything after the connection ID. Do not paste the token or the address into logs or chat. Lines with and without a connection ID can share a file:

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

A device that receives alerts from several pi-web servers appears in each of their senders' files with the same token and, in each file, the connection ID of its connection to that server.

### Re-pairing

A connection ID belongs to one connection on one device. Replacing a connection's address in the app's Settings, or adding a connection again, gives it a new ID. On TestFlight, use **Share Pairing Line** again for the intended server and replace the old line in that server's sender token file. In the development launch workflow, relaunch with `--development-push`, find the server's address in the new `development-push-connections`, and replace the connection ID on the device's line. Other lines, bare-token lines and other senders' files stay as they are. Until the line is updated, the device still receives the alerts, but tapping one opens no session.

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

A delivered banner stays on the device after the session is read elsewhere.

## Machines

The pilot runs one sender for one machine, normally `local`. It reads the machine-scoped routes `/api/machines/<machine>/events` and `/api/machines/<machine>/sessions/unread` and puts the machine ID in every payload, so the app can tell machines apart. Another machine could later get its own sender with its own config and state file, through the same loopback pi-web. Federated machines have not been tested.

## Tests

`scripts/ios-alert-sender.test.mjs` drives the sender with fake pi-web socket and HTTP peers, a fake HTTP/2 peer and a generated key. It checks the exact request path, headers, signed provider token and payload, including the exact payload bytes with and without a connection ID; the APNs host for each `apnsEnvironment` and the refusal of any other value before a connection; that a `sessionId` keeps other sessions' live and catch-up alerts from reaching APNs while state still advances, and the refusal of an invalid one before a connection; device token file validation; completion ordering, manual marks, question edges, epoch and catalog resets; and catch-up after a restart, a late daemon subscription or a failed catalog read. It never contacts pi-web, Apple or the network.

```sh
npm test -- scripts/ios-alert-sender.test.mjs
```

# Configuration and API reference

This page describes the checked-in plugin, not all server APIs. The manifest
`openclaw.plugin.json` is the configuration-schema authority; tool schemas live in
`src/tools.ts`. Historical server fixture pins and execution limits are in
[README verification](../README.md#development-verification) and [review evidence](maintainer-review.md).

## Configuration lookup

Prefer `channels.vauxr`. Registration also accepts plugin config, nested `vauxr`
before flat fields; it does not merge these slots. Bridge agent selection does
not honor nested legacy `targetAgent` (known mismatch). All fields below are
preferences/addresses, never credential input.

| Field | Default / contract |
| --- | --- |
| `url` | Required for configured channel; HTTP(S) origin or WS(S) equivalent; socket path becomes `/agent`. No userinfo, query, fragment or custom path. |
| `httpUrl` | Derived from `url`; only port 8765 becomes 8080. Must match socket hostname and selected security scheme; ports can differ. |
| `strictTls` | `false`; when true requires HTTPS/WSS. HTTPS validates certificates even when false. |
| `targetAgent` | Bridge falls back to configured default agent, first agent, then `default`; explicit ID required with nonempty `alsoAllow`. |
| `alsoAllow` | Extra tool names mirrored by setup into selected agent's per-sender policy; not a server authority grant. |
| `voiceSystemPrompt` | Shared plain-speech default in `src/defaults.ts`; custom value preserved. Hook consent is separately required. |
| `otaPublicBase` | Optional public HTTP(S) origin for `/firmware/satellite1.bin`; must be reachable by device, not just gateway. Secure clients require HTTPS. |

Commands `/vauxr status`, `/vauxr pair`, `/vauxr cancel` require authentication and
`operator.admin`. Status returns a public state with optional matching code and
Unix-second deadline. [README recovery](../README.md#recovery-and-migration) is the
state/action lookup. Protected records are version 1, bound to both endpoints;
path derivation and durability are documented in [auth lifecycle](auth-lifecycle.md).

## Tool inputs and results

| Tool | Inputs / effects |
| --- | --- |
| `vauxr_context_action` | Physical Live voice only: `op: voice_end` or `op: voice_follow_up` with integer `seconds` (1–8). Applies after speech and outstanding backend work; does not cancel external work or override mute. |
| `vauxr_devices` | Empty object; text list and projected `details.devices`, not raw server objects. Optional server-reported `volume` is shown as 0–100%; absent or invalid values are unknown. |
| `vauxr_announce` | `device_id`, plain-speech `text`; submits server TTS announcement. |
| `vauxr_control` | `device_id`, `command`; volume finite 0–100 for `set_volume`, boolean `enabled` for `set_barge_in`; `mute`, `unmute`, `reboot` need no extra params. |
| `vauxr_control` OTA | `command: ota`; `firmware_filename` (existing `.bin`) and `url` mutually exclusive. Otherwise uses `otaPublicBase`. Filename route mints an internal same-origin capability, reported lifetime 1–120 seconds, never returned to caller. No firmware publication. |
| `vauxr_pairing` | `action: list` or `initiate`/`approve`; mutations require `request_id`, `device_id`, four-digit string `code`, `heard_from_device: true`, `physical_window_open: true` from current human confirmation. |

Control/announcement success acknowledges submission, not device completion.
Pairing rechecks request identity, state (`ready` for initiate, `initiated` for
approve) and deadline. Current validator requires request ID 32 lowercase hex and
device ID `dev_` + 64 lowercase hex; see the recorded server mismatch before
assuming this is a portable opaque-ID contract. Unknown device fields are dropped;
rendered strings are bounded/redacted. No playback-URL, owner-admin or credential
input/output tool exists.

## Socket and Realtime lookup

`agent.auth` precedes traffic. Only matching `agent.ready.agentId` and accepted auth
state admit requests. [Ownership explanation](explanation.md) distinguishes the
IDs. Standard input is `agent.transcript` with `deviceId`, `text`, optional
`deviceDisplayName`. Output `agent.response.delta/end/error` carries `deviceId`
and wire `runId`; delta has `text`, error has `message`. Display names are trimmed,
max 128 characters, with control/bidi/invisible characters rejected.
For compatibility, voice controls still travel as `agent.ui.action` with
`deviceId`, `requestId`, and the voice-only `action` object. A matching
`agent.ui.result` accepts or rejects the request; it does not confirm that
listening has changed. The plugin no longer exposes browser companion tools.

Realtime input `agent.realtime.request` carries `deviceId`, `requestId`, `session`,
`operation`, optional `payload`. Result `agent.realtime.result` echoes device and
request IDs with `result` or a bounded `error` (not raw exceptions).

| Operation | Payload / result / limits |
| --- | --- |
| `bootstrap` | Returns instructions, messages, backend `sessionId`; last 24 entries, max 2000 characters each and 12000 total. Max 128 bound scopes; guard also applies to rebinding. |
| `record` | `fragments`: max 64, each `{id,role,text,delivered?}`; ID 1–100 alphanumeric/underscore/hyphen, role user/assistant, text max 16000 characters; returns count and notifies open chats for newly committed fragments only. When delivery is unconfirmed, the assistant message carries a `senderLabel`; its text is unchanged. |
| `consult` | `request` is the actual utterance (max 32000 characters); omit that utterance from `record` because normal backend dispatch saves it. Blank requests return empty `{text}` without dispatch. A consult collects `{text}` without a separate voice reply; includes `yielded: true` only when the exact consult run reports a yielded end. Refuses an active turn for same device. |
| `release` | Deletes ephemeral scope, returns `{released:true}`; does not erase history. |

Session tokens use 1–100 alphanumeric/underscore/hyphen characters. Deduplication
key is device + session + request ID; successes and failures are memoized up to
4096 distinct keys per bridge lifetime, including across reconnect. Retrying a
key with a changed payload does not execute a new operation. Non-consult operations
serialize per device; consult is not appended to that serialization tail.

## Detached voice follow-ups

The host message target resolver accepts an exact connected device ID or its
canonical `agent:<agentId>:vauxr:<deviceId>` address for the configured agent.
It rejects names, unknown/offline IDs and malformed or mismatched addresses.
Resolution is not permission to speak.

With conversation hooks enabled, trusted inter-session provenance
(`sessions_send`, `subagent_announce`, `subagent_settle`,
`agent_harness_completion`, or `agent_harness_task`) can open a
send window for the duration of the receiving run. Run completion, a new voice turn,
or socket disconnect revokes the window. The explicit message
must come from that session and name the same device. The plugin checks the
authenticated roster without requiring a prior voice turn, and refuses
detached delivery while that device has an active turn. The server still checks
the playback route.

For an eligible wake, the plugin keeps the configured `voiceSystemPrompt`
(or the shared default) and appends guidance to use the exact device ID:

```text
message(action="send", channel="vauxr", target="<exact device ID>", message="...")
```

By default, send one concise user-facing reply in the assistant's own words.
Relevant updates or reminders from peer sessions (`sessions_send`) or
subagents can be summarized, but this guidance does not authorize unverified
actions or raw worker relays. Preserve the reply in the receiving conversation.
If voice is unavailable, reply in chat; do not retry or choose another device.
Stay silent only when there is nothing to communicate.

The plugin claims the window before sending one `agent.followup` frame
(`deviceId`, `idempotencyKey`, `text`, up to 4096 characters). Only a matching
`agent.followup.result` with the same device and idempotency key can confirm the send, with a wait
of up to 20 seconds. `held` acknowledges custody, not audible playback.
An unconfirmed send must not be retried; preserve the chat reply. Run completion,
a competing run or socket retirement can close an unused window. When prompt
builds overlap in one session, the plugin blocks detached sends until every
tracked run ends. Other device sessions are unaffected.

OpenClaw 2026.12.1 supplies the producing session to `sendText`, not the
producing run ID. Ordinary turns are serialized, but a delayed send can still
consume a later verified window in the same session. This is not strict
per-run isolation. The plugin never infers the producing session from the
destination.

## Transport failures and units

`requestJson<T>` is an internal JSON transport, not runtime schema validation.
It has a 10-second total deadline, 1 MiB response cap, no redirect/cookie behavior
or AbortSignal argument. Empty success resolves undefined. Non-2xx maps 401 to
`re_pair_required`, 403 to `operation_denied`, 429 to `rate_limited`, redirects to
`redirect_refused`, others to `http_<status>`. Native failures are bounded codes;
`VauxrError.status` defaults to 0 when no HTTP status is mapped.

Enrollment/lifecycle deadlines are Unix seconds; context timestamps are epoch
milliseconds. Limits above measure JavaScript string characters, not UTF-8 bytes;
the transport response and protected-store (65536) caps measure bytes.

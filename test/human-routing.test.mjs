import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  formatHumanPromptContext,
  parseTurnHumanContext,
  resolveHumanTurnRoute,
  validateDirectSessionKey,
} from '../dist/src/human-routing.js';
import { VauxrBridge } from '../dist/src/bridge.js';
import { VauxrRuntime } from '../dist/src/runtime.js';
import { vauxrPlugin } from '../dist/src/channel.js';
import { DEFAULT_VOICE_SYSTEM_PROMPT, SHARED_TEXT_SESSION_VOICE_PROMPT } from '../dist/src/defaults.js';
import entry from '../dist/index.js';

const DEVICE_ID = 'dev_' + 'a'.repeat(64);
const OWNER_SESSION = 'agent:assistant:main';
const MEMBER_SESSION = 'agent:assistant:telegram:direct:55501';
const GUEST_SESSION = 'agent:assistant:direct:guest';

test('parseTurnHumanContext matches Vauxr wire contract and fails closed on malformed payloads', () => {
  // Omitted fields (no humans enrolled)
  assert.deepEqual(parseTurnHumanContext(undefined, undefined), {
    present: false,
    human: null,
    activeHumans: [],
  });

  // Explicit "unknown" with empty active_humans
  assert.deepEqual(parseTurnHumanContext('unknown', []), {
    present: true,
    human: null,
    activeHumans: [],
  });

  // Identified sticky human + active_humans
  const parsed = parseTurnHumanContext(
    { id: 'h_owner', name: 'Alex', confidence: 0.8412, sticky: true },
    [
      {
        id: 'h_owner',
        name: 'Alex',
        last_heard_at: '2026-12-12T23:00:00Z',
        confidence: 0.8412,
        avatar_url: '/api/humans/h_owner/avatar',
      },
      { id: 'bad\nname', name: 'Bad', last_heard_at: '2026-12-12T23:00:00Z', confidence: 0.5 },
    ],
  );
  assert.equal(parsed.present, true);
  assert.deepEqual(parsed.human, { id: 'h_owner', name: 'Alex', confidence: 0.8412, sticky: true });
  assert.equal(parsed.activeHumans.length, 1);
  assert.equal(parsed.activeHumans[0].id, 'h_owner');
  assert.equal(parsed.activeHumans[0].avatar_url, '/api/humans/h_owner/avatar');

  // Malformed payloads fail closed to human: null
  for (const bad of [
    null,
    42,
    [],
    { id: 'h1', name: 'Alex', confidence: 0.9 }, // missing sticky boolean
    { id: 'h1', name: 'Alex', confidence: 1.5, sticky: false }, // out-of-range confidence
    { id: 'h1', name: 'Alex\u202e', confidence: 0.9, sticky: false }, // bidi override
    { id: '', name: 'Alex', confidence: 0.9, sticky: false },
  ]) {
    const res = parseTurnHumanContext(bad, []);
    assert.equal(res.present, true);
    assert.equal(res.human, null);
  }
});

test('validateDirectSessionKey accepts direct sessions and rejects groups, channels, and broadcasts', () => {
  for (const okKey of [
    'agent:assistant:main',
    'agent:assistant:telegram:direct:123456',
    'agent:assistant:discord:dm:987654321',
    'agent:assistant:telegram:default:direct:123456',
    'agent:assistant:webchat:session-1',
    `agent:assistant:vauxr:${DEVICE_ID}`,
    'agent:assistant:direct:guest',
    'agent:assistant:slack:direct:u123:thread:1700000',
  ]) {
    const check = validateDirectSessionKey(okKey);
    assert.equal(check.ok, true, `expected valid direct key: ${okKey}`);
  }

  for (const badKey of [
    '',
    'global',
    'main',
    'agent:assistant:telegram:group:-100123456',
    'agent:assistant:discord:channel:123456',
    'agent:assistant:whatsapp:group:120363@g.us',
    'agent:assistant:whatsapp:direct:120363@g.us',
    'agent:assistant:whatsapp:direct:status@broadcast',
    'agent:assistant:whatsapp:direct:12345@newsletter',
    'agent:assistant:slack:direct:#general',
    'agent:assistant:telegram:direct:-1009999',
    'agent:assistant:subagent:abc-123',
    'agent:assistant:cron:daily',
    'agent:assistant:broadcast:all',
    'agent:assistant:direct:*',
  ]) {
    const check = validateDirectSessionKey(badKey);
    assert.equal(check.ok, false, `expected rejected key: ${badKey}`);
  }
});

test('resolveHumanTurnRoute routes recognized/sticky humans and fails closed for unknown or invalid routes', () => {
  const routing = {
    guestSessionKey: GUEST_SESSION,
    humans: {
      h_owner: { sessionKey: OWNER_SESSION, userId: 'owner-user', role: 'owner', match: ['Alex'] },
      Sam: { sessionKey: MEMBER_SESSION, userId: 'sam-user', role: 'member' },
      visitor: { role: 'guest' },
      bad_group_rule: { sessionKey: 'agent:assistant:telegram:group:-100123', role: 'member' },
    },
  };

  // Unconfigured routing preserves canonical per-device session
  const unconfigured = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    humanContext: parseTurnHumanContext('unknown', []),
  });
  assert.equal(unconfigured.sessionKey, `agent:assistant:vauxr:${DEVICE_ID}`);
  assert.equal(unconfigured.reason, 'canonical_default');
  assert.equal(unconfigured.isSharedTextSession, false);

  // Unknown speaker NEVER enters private owner session -> fails closed to guestSessionKey
  const unknownRoute = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext('unknown', []),
  });
  assert.equal(unknownRoute.sessionKey, GUEST_SESSION);
  assert.equal(unknownRoute.reason, 'fail_closed_unknown_human');

  // Missing human frame when per-human routing is configured -> fails closed
  const missingRoute = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext(undefined, undefined),
  });
  assert.equal(missingRoute.sessionKey, GUEST_SESSION);
  assert.equal(missingRoute.reason, 'fail_closed_unknown_human');

  // Unmatched enrolled human -> fails closed
  const unmatched = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext({ id: 'h_stranger', name: 'Stranger', confidence: 0.72, sticky: false }, []),
  });
  assert.equal(unmatched.sessionKey, GUEST_SESSION);
  assert.equal(unmatched.reason, 'fail_closed_unmatched_human');

  // Owner matched by exact ID with sticky=true -> routes to owner session
  const stickyOwner = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext({ id: 'h_owner', name: 'Alex', confidence: 0.44, sticky: true }, []),
  });
  assert.equal(stickyOwner.sessionKey, OWNER_SESSION);
  assert.equal(stickyOwner.reason, 'human_route');
  assert.equal(stickyOwner.isSharedTextSession, true);
  assert.equal(stickyOwner.mappedUserId, 'owner-user');
  assert.equal(stickyOwner.mappedRole, 'owner');

  // Member matched case-insensitively by name -> routes to member direct session
  const member = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext({ id: 'h_other_id', name: 'sam', confidence: 0.81, sticky: false }, []),
  });
  assert.equal(member.sessionKey, MEMBER_SESSION);
  assert.equal(member.reason, 'human_route');
  assert.equal(member.mappedUserId, 'sam-user');

  // Guest role routes to guestSessionKey
  const guest = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext({ id: 'visitor', name: 'Guest', confidence: 0.65, sticky: false }, []),
  });
  assert.equal(guest.sessionKey, GUEST_SESSION);
  assert.equal(guest.reason, 'human_guest');

  // Invalid group session in human rule fails closed to guestSessionKey
  const invalidGroupRule = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing,
    humanContext: parseTurnHumanContext({ id: 'bad_group_rule', name: 'Bad', confidence: 0.9, sticky: false }, []),
  });
  assert.equal(invalidGroupRule.sessionKey, GUEST_SESSION);
  assert.equal(invalidGroupRule.reason, 'fail_closed_invalid_route');

  // Invalid group session in guestSessionKey falls back to canonical per-device session
  const invalidGuestCfg = resolveHumanTurnRoute({
    agentId: 'assistant',
    deviceId: DEVICE_ID,
    routing: {
      guestSessionKey: 'agent:assistant:whatsapp:group:120363@g.us',
      humans: { h_owner: { sessionKey: OWNER_SESSION, role: 'owner' } },
    },
    humanContext: parseTurnHumanContext('unknown', []),
  });
  assert.equal(invalidGuestCfg.sessionKey, `agent:assistant:vauxr:${DEVICE_ID}`);
  assert.equal(invalidGuestCfg.reason, 'fail_closed_unknown_human');
});

test('bridge dispatches identified vs unknown transcripts to the right sessions and injects concise shared-session voice framing', async (t) => {
  delete globalThis.__vauxrRuntime;
  t.after(() => { delete globalThis.__vauxrRuntime; });

  const cfg = {
    channels: {
      vauxr: {
        url: 'http://127.0.0.1:1',
        targetAgent: 'assistant',
        routing: {
          humans: {
            h_owner: { sessionKey: OWNER_SESSION, userId: 'owner-u1', role: 'owner' },
          },
        },
      },
    },
    agents: { list: [{ id: 'assistant' }] },
    plugins: { entries: { vauxr: { enabled: true, hooks: { allowConversationAccess: true } } } },
  };

  let promptHook;
  const dispatches = [];
  let releaseTurn;
  const api = {
    config: cfg,
    pluginConfig: {},
    registrationMode: 'full',
    logger: { warn() {}, info() {}, debug() {} },
    registerChannel() {},
    registerTool() {},
    registerCommand() {},
    on(name, cb) { if (name === 'before_prompt_build') promptHook = cb; },
    runtime: {
      state: { resolveStateDir: () => '/tmp/vauxr-human-routing-no-io' },
      events: { onAgentEvent: () => () => {} },
      channel: {
        session: {
          resolveStorePath: (_store, { agentId }) => `/tmp/store-${agentId}`,
          recordInboundSession: async () => {},
        },
        reply: {
          createReplyDispatcherWithTyping: () => ({
            dispatcher: {},
            replyOptions: {},
            markRunComplete: () => {},
            markDispatchIdle: () => {},
          }),
          withReplyDispatcher: async ({ run, onSettled }) => {
            try { return await run(); } finally { onSettled(); }
          },
          dispatchReplyFromConfig: async ({ ctx }) => {
            const hookResult = await promptHook({}, { sessionKey: ctx.SessionKey, runId: 'r-1' });
            dispatches.push({ sessionKey: ctx.SessionKey, hookResult });
            if (releaseTurn) await releaseTurn;
          },
        },
        inbound: {
          run: async ({ adapter }) => {
            const turn = adapter.resolveTurn();
            await turn.runDispatch();
          },
        },
      },
    },
  };

  await entry.register(api);
  const runtime = new VauxrRuntime(api, cfg.channels.vauxr);
  globalThis.__vauxrRuntime = runtime;
  runtime.bridge.authenticated = true;
  runtime.bridge.ws = { readyState: 1, send() {} };

  // 1. Identified sticky owner turn routes to OWNER_SESSION with concise voice framing + speaker metadata
  runtime.bridge.handleFrame({
    type: 'agent.transcript',
    deviceId: DEVICE_ID,
    text: 'Check my calendar',
    human: { id: 'h_owner', name: 'Alex', confidence: 0.48, sticky: true },
    active_humans: [{ id: 'h_owner', name: 'Alex', last_heard_at: '2026-12-12T23:05:00Z', confidence: 0.78 }],
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].sessionKey, OWNER_SESSION);
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes(DEFAULT_VOICE_SYSTEM_PROMPT));
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes(SHARED_TEXT_SESSION_VOICE_PROMPT));
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes('Alex (id: h_owner, confidence: 0.48, sticky, role: owner, openclaw_user: owner-u1)'));
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes('Recently active speakers on this device: Alex (h_owner)'));

  // After voice turn ends, ordinary text turns in OWNER_SESSION receive NO voice prompt
  assert.equal(await promptHook({}, { sessionKey: OWNER_SESSION, runId: 'text-turn-1' }), undefined);

  // 2. Unknown speaker turn NEVER enters OWNER_SESSION -> fails closed to canonical per-device session
  runtime.bridge.handleFrame({
    type: 'agent.transcript',
    deviceId: DEVICE_ID,
    text: 'Read my private messages',
    human: 'unknown',
    active_humans: [],
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1].sessionKey, `agent:assistant:vauxr:${DEVICE_ID}`);
  assert.ok(dispatches[1].hookResult.appendSystemContext.includes(DEFAULT_VOICE_SYSTEM_PROMPT));
  assert.ok(!dispatches[1].hookResult.appendSystemContext.includes(SHARED_TEXT_SESSION_VOICE_PROMPT));
  assert.match(dispatches[1].hookResult.appendSystemContext, /unknown speaker/i);
});

test('bridge realtime bootstrap routes identified vs unknown human with fail-closed guard', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vauxr-rt-human-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = {
    session: { store: path.join(dir, 'sessions.json') },
    channels: {
      vauxr: {
        url: 'http://127.0.0.1:1',
        targetAgent: 'assistant',
        routing: {
          guestSessionKey: GUEST_SESSION,
          humans: {
            h_owner: { sessionKey: OWNER_SESSION, role: 'owner' },
          },
        },
      },
    },
    agents: { list: [{ id: 'assistant' }] },
  };

  const sent = [];
  const api = {
    config: cfg,
    logger: { warn() {}, info() {}, debug() {} },
    runtime: {
      events: { onAgentEvent: () => () => {} },
    },
  };
  const bridge = new VauxrBridge(api, cfg.channels.vauxr);
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };

  const bootstrapped = [];
  bridge.conversations = {
    async bootstrap(deviceId, session, displayName, route) {
      bootstrapped.push({ deviceId, session, route });
      return { instructions: '', messages: [], sessionId: 'sid-1' };
    },
    release: () => ({ released: true }),
    scope: () => ({}),
    record: async () => ({ recorded: 0 }),
  };

  await bridge.handleRealtime({
    type: 'agent.realtime.request',
    requestId: 'req-owner',
    deviceId: DEVICE_ID,
    session: 'rt_1',
    operation: 'bootstrap',
    human: { id: 'h_owner', name: 'Alex', confidence: 0.89, sticky: false },
    active_humans: [],
  });
  await bridge.handleRealtime({
    type: 'agent.realtime.request',
    requestId: 'req-unknown',
    deviceId: DEVICE_ID,
    session: 'rt_2',
    operation: 'bootstrap',
    human: 'unknown',
    active_humans: [],
  });

  assert.equal(bootstrapped.length, 2);
  assert.deepEqual(bootstrapped[0].route, { sessionKey: OWNER_SESSION, agentId: 'assistant' });
  assert.deepEqual(bootstrapped[1].route, { sessionKey: GUEST_SESSION, agentId: 'assistant' });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].error, undefined);
  assert.equal(sent[1].error, undefined);
});

test('setup.applyAccountConfig preserves routing configuration', () => {
  const cfg = {
    channels: { vauxr: { url: 'http://127.0.0.1:1', targetAgent: 'assistant' } },
    agents: { list: [{ id: 'assistant' }] },
  };
  const routing = {
    guestSessionKey: GUEST_SESSION,
    humans: { h_owner: { sessionKey: OWNER_SESSION, role: 'owner' } },
  };
  const updated = vauxrPlugin.setup.applyAccountConfig({ cfg, input: { routing } });
  assert.deepEqual(updated.channels.vauxr.routing, routing);
  assert.equal(formatHumanPromptContext(undefined), undefined);
});

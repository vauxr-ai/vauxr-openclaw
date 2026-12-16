import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHumanPromptContext, parseTurnHumanContext } from '../dist/src/human-identity.js';
import { VauxrBridge } from '../dist/src/bridge.js';
import { VauxrRuntime } from '../dist/src/runtime.js';
import { DEFAULT_VOICE_SYSTEM_PROMPT } from '../dist/src/defaults.js';
import entry from '../dist/index.js';

const DEVICE_ID = 'dev_' + 'a'.repeat(64);
const CANONICAL_SESSION = `agent:assistant:vauxr:${DEVICE_ID}`;

test('parseTurnHumanContext matches Vauxr wire contract and sanitizes malformed payloads', () => {
  // Omitted fields (no humans enrolled)
  assert.deepEqual(parseTurnHumanContext(undefined, undefined), {
    present: false,
    human: null,
    activeHumans: [],
  });
  assert.equal(formatHumanPromptContext(parseTurnHumanContext(undefined, undefined)), undefined);

  // Explicit "unknown" with empty active_humans
  const unknown = parseTurnHumanContext('unknown', []);
  assert.deepEqual(unknown, { present: true, human: null, activeHumans: [] });
  assert.match(formatHumanPromptContext(unknown), /Human voiceprint match: unknown/i);

  // Identified sticky human + active_humans (invalid entry dropped)
  const parsed = parseTurnHumanContext(
    { id: 'h_1', name: 'Alex', confidence: 0.8412, sticky: true },
    [
      {
        id: 'h_1',
        name: 'Alex',
        last_heard_at: '2026-12-12T23:00:00Z',
        confidence: 0.8412,
        avatar_url: '/api/humans/h_1/avatar',
      },
      { id: 'bad\nname', name: 'Bad', last_heard_at: '2026-12-12T23:00:00Z', confidence: 0.5 },
    ],
  );
  assert.equal(parsed.present, true);
  assert.deepEqual(parsed.human, { id: 'h_1', name: 'Alex', confidence: 0.8412, sticky: true });
  assert.equal(parsed.activeHumans.length, 1);
  assert.equal(parsed.activeHumans[0].avatar_url, '/api/humans/h_1/avatar');
  const formatted = formatHumanPromptContext(parsed);
  assert.ok(formatted.includes('Human voiceprint match: Alex (sticky).'));
  assert.ok(!formatted.includes('confidence:'));
  assert.ok(!formatted.includes('h_1'));
  assert.ok(formatted.includes('Recently active speakers on this device: Alex.'));

  // Malformed payloads fail closed to human: null
  for (const bad of [
    null,
    42,
    [],
    { id: 'h1', name: 'Alex', confidence: 0.9 },
    { id: 'h1', name: 'Alex', confidence: 1.5, sticky: false },
    { id: 'h1', name: 'Alex\u202e', confidence: 0.9, sticky: false },
    { id: '', name: 'Alex', confidence: 0.9, sticky: false },
  ]) {
    const res = parseTurnHumanContext(bad, []);
    assert.equal(res.present, true);
    assert.equal(res.human, null);
  }
});

test('agent.transcript surfaces human metadata in before_prompt_build without changing session routing', async (t) => {
  delete globalThis.__vauxrRuntime;
  t.after(() => { delete globalThis.__vauxrRuntime; });

  const cfg = {
    channels: { vauxr: { url: 'http://127.0.0.1:1', targetAgent: 'assistant' } },
    agents: { list: [{ id: 'assistant' }] },
    plugins: { entries: { vauxr: { enabled: true, hooks: { allowConversationAccess: true } } } },
  };

  let promptHook;
  const dispatches = [];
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
      state: { resolveStateDir: () => '/tmp/vauxr-human-identity-no-io' },
      events: { onAgentEvent: () => () => {} },
      channel: {
        session: {
          resolveStorePath: () => '/tmp/store-assistant',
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

  // 1. Identified sticky speaker + active_humans
  runtime.bridge.handleFrame({
    type: 'agent.transcript',
    deviceId: DEVICE_ID,
    text: 'Hello',
    human: { id: 'h_1', name: 'Alex', confidence: 0.48, sticky: true },
    active_humans: [{ id: 'h_1', name: 'Alex', last_heard_at: '2026-12-12T23:05:00Z', confidence: 0.78 }],
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].sessionKey, CANONICAL_SESSION);
  assert.ok(dispatches[0].hookResult.appendSystemContext.startsWith(DEFAULT_VOICE_SYSTEM_PROMPT + '\n\n'));
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes('Human voiceprint match: Alex (sticky).'));
  assert.ok(dispatches[0].hookResult.appendSystemContext.includes('Recently active speakers on this device: Alex.'));

  // 2. Unknown speaker
  runtime.bridge.handleFrame({
    type: 'agent.transcript',
    deviceId: DEVICE_ID,
    text: 'Who am I?',
    human: 'unknown',
    active_humans: [],
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1].sessionKey, CANONICAL_SESSION);
  assert.match(dispatches[1].hookResult.appendSystemContext, /Human voiceprint match: unknown/i);

  // 3. No human fields on frame (no humans enrolled) -> exact default voice prompt, unchanged
  runtime.bridge.handleFrame({
    type: 'agent.transcript',
    deviceId: DEVICE_ID,
    text: 'What time is it?',
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatches.length, 3);
  assert.equal(dispatches[2].sessionKey, CANONICAL_SESSION);
  assert.equal(dispatches[2].hookResult.appendSystemContext, DEFAULT_VOICE_SYSTEM_PROMPT);
});

test('agent.realtime.request bootstrap surfaces speaker metadata without altering routing', async () => {
  const cfg = {
    channels: { vauxr: { url: 'http://127.0.0.1:1', targetAgent: 'assistant' } },
    agents: { list: [{ id: 'assistant' }] },
  };
  const sent = [];
  const api = {
    config: cfg,
    logger: { warn() {}, info() {}, debug() {} },
    runtime: { events: { onAgentEvent: () => () => {} } },
  };
  const bridge = new VauxrBridge(api, cfg.channels.vauxr);
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };

  const bootstrapped = [];
  bridge.conversations = {
    async bootstrap(deviceId, session, displayName, speakerContext) {
      bootstrapped.push({ deviceId, session, speakerContext });
      return { instructions: speakerContext ?? '', messages: [], sessionId: 'sid-1' };
    },
    release: () => ({ released: true }),
    scope: () => ({}),
    record: async () => ({ recorded: 0 }),
  };

  await bridge.handleRealtime({
    type: 'agent.realtime.request',
    requestId: 'req-1',
    deviceId: DEVICE_ID,
    session: 'rt_1',
    operation: 'bootstrap',
    human: { id: 'h_1', name: 'Alex', confidence: 0.89, sticky: false },
    active_humans: [],
  });
  await bridge.handleRealtime({
    type: 'agent.realtime.request',
    requestId: 'req-2',
    deviceId: DEVICE_ID,
    session: 'rt_2',
    operation: 'bootstrap',
    human: 'unknown',
    active_humans: [],
  });
  await bridge.handleRealtime({
    type: 'agent.realtime.request',
    requestId: 'req-3',
    deviceId: DEVICE_ID,
    session: 'rt_3',
    operation: 'bootstrap',
  });

  assert.equal(bootstrapped.length, 3);
  assert.ok(bootstrapped[0].speakerContext.includes('Human voiceprint match: Alex.'));
  assert.match(bootstrapped[1].speakerContext, /Human voiceprint match: unknown/i);
  assert.equal(bootstrapped[2].speakerContext, undefined);
  assert.equal(sent.every((frame) => frame.error === undefined), true);
});

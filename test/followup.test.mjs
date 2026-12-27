import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { currentTurnContextState, VauxrBridge } from '../dist/src/bridge.js';
import { vauxrPlugin } from '../dist/src/channel.js';

const DEVICE_A = 'dev_' + 'a'.repeat(64);
const DEVICE_B = 'dev_' + 'b'.repeat(64);
const A = 'agent:assistant:vauxr:' + DEVICE_A;
const B = 'agent:assistant:vauxr:' + DEVICE_B;

const wake = (runId, sourceTool = 'sessions_send', sessionKey = A) => ({
  sessionKey,
  runId,
  inputProvenance: {
    kind: 'inter_session',
    sourceTool,
    sourceSessionKey: sourceTool === 'sessions_send' ? 'agent:peer:main' : 'agent:assistant:subagent:fixture',
  },
});

function fixture(t, url) {
  const frames = [];
  let emit;
  const api = {
    config: { agents: { list: [{ id: 'assistant' }] } },
    logger: { info() {}, warn() {} },
    runtime: {
      events: { onAgentEvent(fn) { emit = fn; return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
        reply: {
          withReplyDispatcher: ({ run }) => run(),
          createReplyDispatcherWithTyping: () => ({ dispatcher: {} }),
          async dispatchReplyFromConfig({ ctx, replyOptions }) {
            replyOptions.onAgentRunStart('voice-' + ctx.SenderId);
          },
        },
      },
    },
  };
  const auth = {
    bearer: async () => 'fixture-credential',
    subject: () => 'fixture-agent',
    connected() {},
    disconnected() {},
    status: () => ({ state: 'connected' }),
  };
  const bridge = new VauxrBridge(api, { url: url ?? 'http://localhost:1' }, auth);
  if (!url) {
    bridge.deviceRoster.listDevices = async () => [
      { id: DEVICE_A, state: 'idle' },
      { id: DEVICE_B, state: 'offline' },
    ];
    bridge.authenticated = true;
    bridge.ws = { readyState: 1, send(raw, callback) { frames.push({ wire: JSON.parse(raw), callback }); } };
    bridge.subscribeAgentEvents();
  }
  globalThis.__vauxrRuntime = bridge;
  t.after(() => { delete globalThis.__vauxrRuntime; });
  const outbound = (overrides = {}) => vauxrPlugin.outbound.sendText({
    cfg: api.config,
    to: DEVICE_A,
    sessionKey: A,
    text: 'Summary update',
    ...overrides,
  });
  const result = (wire, status, overrides = {}) => bridge.handleFrame({
    type: 'agent.followup.result',
    deviceId: wire.deviceId,
    idempotencyKey: wire.idempotencyKey,
    status,
    ...overrides,
  });
  return { bridge, frames, emit, outbound, result };
}

test('active voice turn streams into current turn as agent.response.delta and isolates cross-device sends', async t => {
  const { bridge, frames, outbound } = fixture(t);
  bridge.api.runtime.channel.reply.dispatchReplyFromConfig = async () => {
    assert.equal(currentTurnContextState(), 'active');
    const streamed = await outbound({ text: 'Checking that now.' });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].wire.type, 'agent.response.delta');
    assert.equal(frames[0].wire.deviceId, DEVICE_A);
    assert.equal(frames[0].wire.text, 'Checking that now.');
    assert.equal(streamed.messageId, `${frames[0].wire.runId}:1`);

    await assert.rejects(
      outbound({ to: DEVICE_B, sessionKey: B, text: 'wrong device' }),
      /Vauxr voice turn is no longer available/,
    );
    assert.equal(frames.length, 1);
  };
  await bridge.dispatchTranscript(DEVICE_A, 'voice request');
  assert.equal(frames.length, 2);
  assert.equal(frames[1].wire.type, 'agent.response.end');
  assert.equal(currentTurnContextState(), 'absent');
});

test('proactive outbound sendText sends agent.followup with no prior voice turn, sessionKey, or openFollowup call', async t => {
  const { frames, outbound, result } = fixture(t);
  const first = outbound({ sessionKey: undefined, text: '  Proactive reminder  ' });
  assert.equal(frames.length, 1);
  const wire1 = frames[0].wire;
  assert.deepEqual(wire1, {
    type: 'agent.followup',
    deviceId: DEVICE_A,
    idempotencyKey: wire1.idempotencyKey,
    text: 'Proactive reminder',
  });
  // Mismatched device or key cannot confirm the send.
  result(wire1, 'played', { deviceId: DEVICE_B });
  result(wire1, 'played', { idempotencyKey: 'wrong-key' });
  result(wire1, 'held');
  assert.deepEqual(await first, { channel: 'vauxr', messageId: wire1.idempotencyKey });

  // A subsequent proactive send to another device also succeeds cleanly.
  const second = outbound({ to: DEVICE_B, sessionKey: undefined, text: 'Second update' });
  assert.equal(frames.length, 2);
  const wire2 = frames[1].wire;
  assert.equal(wire2.type, 'agent.followup');
  assert.equal(wire2.deviceId, DEVICE_B);
  assert.notEqual(wire2.idempotencyKey, wire1.idempotencyKey);
  result(wire2, 'played');
  assert.deepEqual(await second, { channel: 'vauxr', messageId: wire2.idempotencyKey });
});

test('sessions_yield retired turn followed by subagent_settle delivers agent.followup cleanly', async t => {
  const { bridge, frames, outbound, result } = fixture(t);
  let release;
  const retired = new Promise(resolve => { release = resolve; });
  let settled;
  bridge.api.runtime.channel.reply.dispatchReplyFromConfig = async () => {
    assert.equal(currentTurnContextState(), 'active');
    await outbound({ text: 'Starting background check.' });
    assert.equal(frames[0].wire.type, 'agent.response.delta');
    settled = retired.then(async () => {
      // Continuation inherited ALS from the now-retired voice turn.
      assert.equal(currentTurnContextState(), 'retired');
      const reply = outbound({ text: 'Background check finished.' });
      assert.equal(frames.length, 2);
      assert.equal(frames[1].wire.type, 'agent.followup');
      assert.equal(frames[1].wire.deviceId, DEVICE_A);
      assert.equal(frames[1].wire.text, 'Background check finished.');
      result(frames[1].wire, 'played');
      assert.equal((await reply).messageId, frames[1].wire.idempotencyKey);
    });
  };
  await bridge.dispatchTranscript(DEVICE_A, 'run background check');
  assert.equal(frames.splice(1, 1)[0].wire.type, 'agent.response.end');
  assert.equal(currentTurnContextState(), 'absent');
  release();
  await settled;
});

test('retired turn cannot send agent.followup while a replacement voice turn is active for the same device', async t => {
  const { bridge, frames, outbound } = fixture(t);
  let release;
  const retired = new Promise(resolve => { release = resolve; });
  let lateSend;
  bridge.api.runtime.channel.reply.dispatchReplyFromConfig = async () => {
    lateSend = retired.then(async () => {
      assert.equal(currentTurnContextState(), 'retired');
      await assert.rejects(
        outbound({ text: 'stale progress' }),
        /voice turn is already active/,
      );
      assert.equal(frames.length, 0);
    });
  };
  await bridge.dispatchTranscript(DEVICE_A, 'first turn');
  assert.equal(frames.splice(0, 1)[0].wire.type, 'agent.response.end');
  bridge.activeRuns.set(DEVICE_A, {
    deviceId: DEVICE_A,
    sessionKey: A,
    protocolRunId: 'replacement-run',
    outboundSequence: 0,
  });
  release();
  await lateSend;
});

test('disconnected /agent WS and missing/invalid target device IDs fail cleanly', async t => {
  const { bridge, frames, outbound } = fixture(t);

  // Missing or non-canonical target device IDs.
  await assert.rejects(outbound({ to: '' }), /Invalid or missing Vauxr target device ID/);
  await assert.rejects(outbound({ to: 'device-1' }), /Invalid or missing Vauxr target device ID/);
  await assert.rejects(outbound({ to: A }), /Invalid or missing Vauxr target device ID/);

  // Invalid outbound text or silent flag.
  await assert.rejects(outbound({ text: '   ' }), /Invalid Vauxr outbound text/);
  await assert.rejects(outbound({ text: 'NO_REPLY' }), /Invalid Vauxr outbound text/);
  await assert.rejects(outbound({ text: 'x'.repeat(4097) }), /Invalid Vauxr outbound text/);
  await assert.rejects(outbound({ silent: true }), /suppressed for silent send/);

  // Unauthenticated socket.
  bridge.authenticated = false;
  await assert.rejects(outbound(), /Vauxr bridge is not connected/);

  // Closed or absent socket.
  bridge.authenticated = true;
  bridge.ws = { readyState: 3, send() {} };
  await assert.rejects(outbound(), /Vauxr bridge is not connected/);
  bridge.ws = null;
  await assert.rejects(outbound(), /Vauxr bridge is not connected/);

  // Absent runtime.
  delete globalThis.__vauxrRuntime;
  await assert.rejects(outbound(), /Vauxr bridge is not connected/);

  assert.equal(frames.length, 0);
});

test('offline, socket write error, and confirmation timeout fail without retrying', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { frames, outbound, result } = fixture(t);

  const offline = outbound({ text: 'Offline device' });
  result(frames[0].wire, 'offline');
  await assert.rejects(offline, /not confirmed/);

  const writeError = outbound({ text: 'Socket error' });
  frames[1].callback(new Error('socket error after possible send'));
  await assert.rejects(writeError, /not confirmed/);

  const timedOut = assert.rejects(outbound({ text: 'No ACK' }), /not confirmed/);
  t.mock.timers.tick(20_000);
  await timedOut;
  // Late ACK after expiry cannot retroactively succeed.
  result(frames[2].wire, 'played');

  const delayed = outbound({ text: 'Delayed ACK' });
  t.mock.timers.tick(5_000);
  result(frames[3].wire, 'played');
  assert.equal((await delayed).messageId, frames[3].wire.idempotencyKey);
  assert.equal(frames.length, 4);
});

test('proactive outbound send works over a real authenticated /agent WebSocket without prior voice ingress', { timeout: 3000 }, async t => {
  const rosterCalls = [];
  const http = createServer((req, res) => {
    rosterCalls.push([req.method, req.url, req.headers.authorization]);
    if (req.headers.authorization !== 'Bearer fixture-credential') {
      res.writeHead(401).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([
      { id: DEVICE_A, state: 'idle', lastSeen: '2000-01-01T00:00:00Z', name: 'A' },
      { id: DEVICE_B, state: 'offline', lastSeen: '2000-01-01T00:00:00Z', name: 'B' },
    ]));
  });
  const server = new WebSocketServer({ server: http });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const { bridge, outbound } = fixture(t, 'http://127.0.0.1:' + http.address().port);
  t.after(async () => {
    bridge.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => http.close(resolve));
  });
  const client = once(server, 'connection');
  bridge.start();
  const [peer, request] = await client;
  assert.equal(request.url, '/agent');
  const [auth] = await once(peer, 'message');
  assert.deepEqual(JSON.parse(auth), { type: 'agent.auth', token: 'fixture-credential' });
  peer.send(JSON.stringify({ type: 'agent.ready', agentId: 'fixture-agent' }));
  while (!bridge.authenticated) await new Promise(resolve => setImmediate(resolve));

  // openFollowup still validates prompt guidance boundaries for inter-session wakes.
  assert.equal(await bridge.openFollowup(wake('wrong-agent', 'subagent_announce', A.replace(':assistant:', ':other:'))), undefined);
  assert.equal(await bridge.openFollowup(wake('bare', 'subagent_announce', 'vauxr:' + DEVICE_A)), undefined);
  assert.equal(await bridge.openFollowup(wake('offline', 'subagent_announce', B)), undefined);
  assert.equal(await bridge.openFollowup({ ...wake('self'), inputProvenance: { kind: 'inter_session', sourceTool: 'sessions_send', sourceSessionKey: A } }), undefined);
  assert.equal(await bridge.openFollowup({ ...wake('non-inter'), inputProvenance: { kind: 'internal_system', sourceTool: 'exec', sourceSessionKey: 'agent:peer:main' } }), undefined);
  assert.equal(await bridge.openFollowup(wake('native', 'subagent_announce')), DEVICE_A);
  assert.deepEqual(rosterCalls, Array(2).fill(['GET', '/api/devices', 'Bearer fixture-credential']));

  const frame = once(peer, 'message');
  const reply = outbound({ sessionKey: undefined, text: 'Summary update' });
  const [raw] = await frame;
  const sent = JSON.parse(raw);
  assert.deepEqual(sent, {
    type: 'agent.followup',
    deviceId: DEVICE_A,
    text: 'Summary update',
    idempotencyKey: sent.idempotencyKey,
  });
  peer.send(JSON.stringify({
    type: 'agent.followup.result',
    deviceId: sent.deviceId,
    idempotencyKey: sent.idempotencyKey,
    status: 'played',
  }));
  assert.equal((await reply).messageId, sent.idempotencyKey);
});

test('pinned OpenClaw outbound adapter delivers agent.followup without requiring prior eligibility state', { timeout: 5000 }, async t => {
  // Test-only entrypoints from the exact development dependency, not plugin APIs.
  const dist = new URL('../node_modules/openclaw/dist/', import.meta.url);
  const { o: createChannelHandler } = await import(new URL('deliver-prepare-DqngnfZd.mjs', dist));
  const { t: createRegistry } = await import(new URL('registry-empty-BemZ6KCg.mjs', dist));
  const { C: setRegistry, l: getRegistry } = await import(new URL('runtime-Bp-aPyRe.mjs', dist));
  const { bridge, frames, result } = fixture(t);
  const registry = createRegistry();
  registry.channels.push({ pluginId: 'vauxr', plugin: vauxrPlugin });
  const previous = getRegistry();
  setRegistry(registry);
  t.after(() => setRegistry(previous));

  const handler = await createChannelHandler({
    cfg: bridge.api.config,
    channel: 'vauxr',
    to: DEVICE_A,
  });
  const pending = handler.sendText('Adapter proactive update');
  await Promise.race([pending, (async () => {
    while (!frames[0] && !t.signal.aborted) await new Promise(resolve => setImmediate(resolve));
  })()]);
  assert.equal(frames[0].wire.type, 'agent.followup');
  assert.equal(frames[0].wire.deviceId, DEVICE_A);
  assert.equal(frames[0].wire.text, 'Adapter proactive update');
  result(frames[0].wire, 'played');
  assert.equal((await pending).messageId, frames[0].wire.idempotencyKey);
});

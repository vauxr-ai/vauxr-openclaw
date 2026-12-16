import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { FollowupGate } from '../dist/src/followup.js';
import { currentTurnContextState, VauxrBridge } from '../dist/src/bridge.js';
import { vauxrPlugin } from '../dist/src/channel.js';

const DEVICE_A = 'dev_' + 'a'.repeat(64);
const DEVICE_B = 'dev_' + 'b'.repeat(64);
const A = 'agent:nova:vauxr:' + DEVICE_A;
const B = 'agent:nova:vauxr:' + DEVICE_B;
const wake = (runId, sourceTool = 'sessions_send', sessionKey = A) => ({
  sessionKey, runId,
  inputProvenance: { kind: 'inter_session', sourceTool,
    sourceSessionKey: sourceTool === 'sessions_send' ? 'agent:ada:main' : 'agent:nova:subagent:fixture' },
});

test('peer and native wakes require separate roster verification and exact session/target', () => {
  const gate = new FollowupGate();
  assert.equal(gate.open({ ...wake('wrong-device'), channel: 'vauxr', chatId: DEVICE_B }, DEVICE_A), undefined);
  for (const [run, tool] of [['peer', 'sessions_send'], ['native', 'subagent_announce']]) {
    assert.equal(gate.open(wake(run, tool), DEVICE_A), DEVICE_A);
    assert.equal(gate.claim(A, DEVICE_A, 'not verified yet'), undefined);
    assert.equal(gate.verify(A, 'wrong-run'), false);
    assert.equal(gate.verify(A, run), true);
    assert.equal(gate.claim(B, DEVICE_A, 'text'), undefined);
    assert.equal(gate.claim(A, DEVICE_B, 'text'), undefined);
    assert.equal(gate.claim(A, DEVICE_A, '   '), undefined);
    assert.equal(gate.claim(A, DEVICE_A, 'NO_REPLY'), undefined);
    assert.equal(gate.claim(A, DEVICE_A, '  Nova summary  ')?.text, 'Nova summary');
    assert.equal(gate.claim(A, DEVICE_A, 'retry'), undefined);
    gate.close(run);
    assert.equal(gate.open(wake(run, tool), DEVICE_A), undefined);
  }
});

test('active wakes survive 178 seconds and retired wakes fail closed', () => {
  let now = 0;
  const gate = new FollowupGate(() => now);
  assert.equal(gate.open({ ...wake('manual'), inputProvenance: undefined }, DEVICE_A), undefined);
  assert.equal(gate.open({ ...wake('missing'), runId: undefined }, DEVICE_A), undefined);
  assert.equal(gate.open({ ...wake('exec'), inputProvenance: { kind: 'internal_system', sourceTool: 'exec' } }, DEVICE_A), undefined);
  assert.equal(gate.open(wake('expires'), DEVICE_A), DEVICE_A);
  now += 178_000;
  assert.equal(gate.verify(A, 'expires'), true);
  assert.equal(gate.claim(A, DEVICE_A, 'late')?.text, 'late');
  assert.equal(gate.claim(A, DEVICE_A, 'again'), undefined);
  assert.equal(gate.open(wake('expires'), DEVICE_A), undefined);
  gate.close('expires');
  assert.equal(gate.open(wake('fresh'), DEVICE_A), DEVICE_A);
  gate.clear();
  assert.equal(gate.claim(A, DEVICE_A, 'retired'), undefined);
  assert.equal(gate.open(wake('fresh'), DEVICE_A), undefined);
  gate.close('fresh');
  now += 30 * 60_000;
  assert.equal(gate.open(wake('far-later'), DEVICE_A), DEVICE_A);
});


test('run end, new voice turn and disconnect revoke immediately', () => {
  for (const [run, retire] of [
    ['ended', gate => gate.close('ended')],
    ['new-turn', gate => gate.revoke(A)],
    ['disconnect', gate => gate.clear()],
  ]) {
    const gate = new FollowupGate();
    assert.equal(gate.open(wake(run), DEVICE_A), DEVICE_A);
    assert.equal(gate.verify(A, run), true);
    retire(gate);
    assert.equal(gate.claim(A, DEVICE_A, 'too late'), undefined);
    assert.equal(gate.verify(A, run), false);
  }
});

for (const endOrder of ['abc', 'acb', 'bac', 'bca', 'cab', 'cba']) {
  test(`overlapping wakes stay closed through end order ${endOrder}`, () => {
    let now = 0;
    const gate = new FollowupGate(() => now);
    assert.equal(gate.open(wake('a'), DEVICE_A), DEVICE_A);
    gate.close('unrelated');
    assert.equal(gate.verify(A, 'a'), true);
    assert.equal(gate.open(wake('b'), DEVICE_A), undefined);
    assert.equal(gate.open(wake('c'), DEVICE_A), undefined);
    assert.equal(gate.open(wake('independent', 'sessions_send', B), DEVICE_B), DEVICE_B);
    assert.equal(gate.verify(B, 'independent'), true);
    assert.equal(gate.claim(B, DEVICE_B, 'independent')?.text, 'independent');
    // Expiring replay TTL must not end an active run.
    now += 16 * 60_000;
    for (const [i, run] of [...endOrder].entries()) {
      for (const id of 'abc') {
        assert.equal(gate.open(wake(id), DEVICE_A), undefined);
        assert.equal(gate.verify(A, id), false);
      }
      assert.equal(gate.claim(A, DEVICE_A, 'blocked'), undefined);
      gate.close(run);
      if (i < 2) {
        const probe = `mid-overlap-${i}`;
        assert.equal(gate.open(wake(probe), DEVICE_A), undefined);
        gate.close(probe);
      }
    }
    assert.equal(gate.open(wake('next'), DEVICE_A), DEVICE_A);
    assert.equal(gate.verify(A, 'next'), true);
    assert.equal(gate.claim(A, DEVICE_A, 'recovered')?.text, 'recovered');
  });
}

function fixture(t, url) {
  const frames = [];
  let emit;
  const api = {
    config: { agents: { list: [{ id: 'nova' }] } },
    logger: { info() {}, warn() {} },
    runtime: { events: { onAgentEvent(fn) { emit = fn; return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
        reply: {
          withReplyDispatcher: ({run}) => run(), createReplyDispatcherWithTyping: () => ({ dispatcher: {} }),
          async dispatchReplyFromConfig({ ctx, replyOptions }) {
            replyOptions.onAgentRunStart('voice-' + ctx.SenderId);
          },
        },
      },
    },
  };
  const auth = { bearer: async () => 'fixture-credential', subject: () => 'fixture-agent',
    connected() {}, disconnected() {}, status: () => ({ state: 'connected' }) };
  const bridge = new VauxrBridge(api, { url: url ?? 'http://localhost:1' }, auth);
  if (!url) {
    bridge.deviceRoster.listDevices = async () => [{ id: DEVICE_A, state: "idle" }, { id: DEVICE_B, state: "offline" }];
    bridge.authenticated = true;
    bridge.ws = { readyState: 1, send(raw, callback) { frames.push({ wire: JSON.parse(raw), callback }); } };
    bridge.subscribeAgentEvents();
  }
  globalThis.__vauxrRuntime = bridge;
  t.after(() => { delete globalThis.__vauxrRuntime; });
  const outbound = (overrides = {}) => vauxrPlugin.outbound.sendText({
    cfg: api.config, to: DEVICE_A, sessionKey: A, text: 'Nova summary', ...overrides,
  });
  const result = (wire, status, overrides = {}) => bridge.handleFrame({
    type: 'agent.followup.result', deviceId: wire.deviceId,
    idempotencyKey: wire.idempotencyKey, status, ...overrides,
  });
  return { bridge, frames, emit, outbound, result };
}

test('A then B: only an eligible explicit send to A reaches the socket, once', async t => {
  const { bridge, frames, emit, outbound, result } = fixture(t);
  await bridge.dispatchTranscript(DEVICE_A, 'request A');
  await bridge.dispatchTranscript(DEVICE_B, 'request B');
  assert.deepEqual(frames.splice(0).map(({ wire }) => [wire.type, wire.deviceId]),
    [DEVICE_A, DEVICE_B].map(deviceId => ['agent.response.end', deviceId]));
  assert.equal(await bridge.openFollowup(wake('peer')), DEVICE_A);
  emit({ runId: 'peer', stream: 'assistant', data: { text: 'not proof of finality' } });
  emit({ runId: 'peer', stream: 'assistant', data: { delta: 'raw delta' } });
  emit({ runId: 'peer', stream: 'item', data: { phase: 'end', kind: 'preamble', progressText: 'worker chatter' } });
  emit({ runId: 'peer', stream: 'tool', data: { result: 'private tool result' } });
  await assert.rejects(outbound({ to: DEVICE_B }), /eligible follow-up/);
  await assert.rejects(outbound({ sessionKey: B }), /eligible follow-up/);
  await assert.rejects(outbound({ sessionKey: undefined }), /eligible follow-up/);
  await assert.rejects(outbound({ silent: true }), /No active/);
  assert.equal(frames.length, 0);
  const live = outbound();
  const { wire } = frames[0];
  assert.deepEqual(wire, { type: 'agent.followup', deviceId: DEVICE_A, idempotencyKey: wire.idempotencyKey, text: 'Nova summary' });
  await assert.rejects(outbound(), /eligible follow-up/);
  result(wire, 'played', { deviceId: DEVICE_B });
  result(wire, 'played', { idempotencyKey: 'wrong-key' });
  result(wire, 'held');
  assert.deepEqual(await live, { channel: 'vauxr', messageId: wire.idempotencyKey });
  result(wire, 'cancelled');
  emit({ runId: 'peer', stream: 'lifecycle', data: { phase: 'end', executionSettled: true,
    terminalReply: { disposition: 'visible', text: 'not a history receipt' } } });
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 1);
});

test('native wake: errors, offline and ambiguous writes never fall through or retry', async t => {
  const { bridge, frames, emit, outbound, result } = fixture(t);
  await bridge.dispatchTranscript(DEVICE_A, 'native delegation');
  assert.deepEqual(frames.splice(0).map(({ wire }) => [wire.type, wire.deviceId]),
    [DEVICE_A].map(deviceId => ['agent.response.end', deviceId]));
  assert.equal(await bridge.openFollowup(wake('terminal-native', 'subagent_announce')), DEVICE_A);
  emit({ runId: 'terminal-native', stream: 'lifecycle', data: { phase: 'error' } });
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 0);
  assert.equal(await bridge.openFollowup(wake('offline-native', 'subagent_announce')), DEVICE_A);
  const offline = outbound();
  result(frames[0].wire, 'offline');
  await assert.rejects(offline, /not confirmed/);
  await assert.rejects(outbound(), /eligible follow-up/);
  emit({ runId: 'offline-native', stream: 'lifecycle', data: { phase: 'end' } });
  assert.equal(await bridge.openFollowup(wake('uncertain-native', 'subagent_announce')), DEVICE_A);
  const uncertain = outbound();
  frames[1].callback(new Error('socket error after possible send'));
  await assert.rejects(uncertain, /not confirmed/);
  result(frames[1].wire, 'played');
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 2);
});

test('native wake does not require voice ingress on an authenticated /agent WebSocket', { timeout: 3000 }, async t => {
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
  peer.send(JSON.stringify({ type: 'agent.transcript', deviceId: DEVICE_B, text: 'unauthenticated' }));
  peer.send(JSON.stringify({ type: 'agent.ready', agentId: 'fixture-agent' }));
  // Wait until the plugin admits the socket; do not send any authenticated transcript.
  while (!bridge.authenticated) await new Promise(resolve => setImmediate(resolve));
  assert.equal(await bridge.openFollowup(wake('wrong-agent', 'subagent_announce', A.replace(':nova:', ':other:'))), undefined);
  assert.equal(await bridge.openFollowup(wake('bare', 'subagent_announce', 'vauxr:' + DEVICE_A)), undefined);
  assert.equal(await bridge.openFollowup(wake('offline', 'subagent_announce', B)), undefined);
  assert.equal(await bridge.openFollowup(wake('native', 'subagent_announce')), DEVICE_A);
  assert.deepEqual(rosterCalls, Array(2).fill(['GET', '/api/devices', 'Bearer fixture-credential']));
  const frame = once(peer, 'message');
  const reply = outbound();
  const [raw] = await frame;
  const sent = JSON.parse(raw);
  assert.deepEqual(sent, {
    type: 'agent.followup', deviceId: DEVICE_A, text: 'Nova summary', idempotencyKey: sent.idempotencyKey,
  });
  peer.send(JSON.stringify({ type: 'agent.followup.result', deviceId: sent.deviceId,
    idempotencyKey: sent.idempotencyKey, status: 'played' }));
  assert.equal((await reply).messageId, sent.idempotencyKey);
});

test('an ended wake cannot claim while its authenticated roster reply is in flight', async t => {
  const { bridge, emit, outbound, frames } = fixture(t);
  let respond;
  bridge.deviceRoster.listDevices = () => new Promise(resolve => { respond = resolve; });
  const pending = bridge.openFollowup(wake('finishing'));
  await assert.rejects(outbound(), /eligible follow-up/);
  emit({ runId: 'finishing', stream: 'lifecycle', data: { phase: 'end' } });
  respond([{ id: DEVICE_A, state: 'idle' }]);
  assert.equal(await pending, undefined);
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.deepEqual(frames, []);
});

test('idle native follow-up accepts delayed playback confirmation past the old deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, outbound, frames, result } = fixture(t);
  assert.equal(await bridge.openFollowup(wake('cold-native', 'subagent_announce')), DEVICE_A);
  const pending = outbound();
  t.mock.timers.tick(5_000);
  result(frames[0].wire, 'played');
  assert.equal((await pending).messageId, frames[0].wire.idempotencyKey);
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 1);
});

test('confirmation expiry is bounded and cannot retry or turn a late ACK into success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, outbound, frames, result } = fixture(t);
  assert.equal(await bridge.openFollowup(wake('silent-native', 'subagent_announce')), DEVICE_A);
  const pending = assert.rejects(outbound(), /not confirmed/);
  t.mock.timers.tick(20_000);
  await pending;
  result(frames[0].wire, 'played');
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 1);
});

test('codex-native harness completion wake delivers outbound text after retired voice turn while enforcing boundaries', async t => {
  const { bridge, frames, emit, outbound, result } = fixture(t);
  const stale = /Vauxr voice turn is no longer available/;
  const codexRunId = 'announce:codex-native:01a277a9-8aa8-7842-a600-f701c4fc1647:codex-thread:01a277a9-d9a4-7f23-a1e6-360cf3aba072:turn:01a277a9-d9ad-7653-b9ca-ff5c36719e78:succeeded';
  const codexWake = (overrides = {}) => ({
    sessionKey: A,
    runId: codexRunId,
    channel: 'vauxr',
    chatId: A,
    channelId: A,
    inputProvenance: {
      kind: 'inter_session',
      sourceTool: 'agent_harness_completion',
      sourceSessionKey: 'codex-thread:01a277a9-d9a4-7f23-a1e6-360cf3aba072',
    },
    ...overrides,
  });

  // Security boundaries reject invalid provenance, self-wake, unknown tools, and mismatched targets.
  assert.equal(await bridge.openFollowup(codexWake({
    runId: 'announce:codex-native:bad-kind',
    inputProvenance: { kind: 'internal_system', sourceTool: 'agent_harness_completion', sourceSessionKey: 'codex-thread:child' },
  })), undefined);
  assert.equal(await bridge.openFollowup(codexWake({
    runId: 'announce:codex-native:self-wake',
    inputProvenance: { kind: 'inter_session', sourceTool: 'agent_harness_completion', sourceSessionKey: A },
  })), undefined);
  assert.equal(await bridge.openFollowup(codexWake({
    runId: 'announce:codex-native:missing-source',
    inputProvenance: { kind: 'inter_session', sourceTool: 'agent_harness_completion' },
  })), undefined);
  assert.equal(await bridge.openFollowup(codexWake({
    runId: 'announce:codex-native:unknown-tool',
    inputProvenance: { kind: 'inter_session', sourceTool: 'exec', sourceSessionKey: 'codex-thread:child' },
  })), undefined);
  assert.equal(await bridge.openFollowup(codexWake({
    runId: 'announce:codex-native:wrong-chat',
    chatId: DEVICE_B,
  })), undefined);

  // Reproduce a voice turn whose ALS context retires before the codex-native announce resumes.
  let release;
  const retired = new Promise(resolve => { release = resolve; });
  let resumed;
  bridge.api.runtime.channel.reply.dispatchReplyFromConfig = async () => {
    resumed = retired.then(async () => {
      assert.equal(currentTurnContextState(), 'retired');
      await assert.rejects(outbound(), stale);
      assert.equal(await bridge.openFollowup(codexWake()), DEVICE_A);
      await assert.rejects(outbound({ to: DEVICE_B }), stale);
      await assert.rejects(outbound({ sessionKey: B }), stale);
      assert.equal(frames.length, 0);

      const pending = outbound({ text: 'Codex subagent finished.' });
      assert.equal(frames.length, 1);
      assert.equal(frames[0].wire.type, 'agent.followup');
      assert.equal(frames[0].wire.deviceId, DEVICE_A);
      assert.equal(frames[0].wire.text, 'Codex subagent finished.');
      result(frames[0].wire, 'played');
      assert.equal((await pending).messageId, frames[0].wire.idempotencyKey);

      // Single-claim and lifecycle close still hold after delivery.
      await assert.rejects(outbound(), stale);
      emit({ runId: codexRunId, stream: 'lifecycle', data: { phase: 'end' } });
      assert.equal(await bridge.openFollowup(codexWake()), undefined);

      // Sibling agent_harness_task inter-session wake is also admitted cleanly.
      const taskRunId = 'announce:codex-native:task-followup';
      assert.equal(await bridge.openFollowup(codexWake({
        runId: taskRunId,
        inputProvenance: { kind: 'inter_session', sourceTool: 'agent_harness_task', sourceSessionKey: 'codex-thread:task-child' },
      })), DEVICE_A);
      const taskReply = outbound({ text: 'Harness task complete.' });
      result(frames[1].wire, 'held');
      assert.equal((await taskReply).messageId, frames[1].wire.idempotencyKey);
      emit({ runId: taskRunId, stream: 'lifecycle', data: { phase: 'end' } });
      await assert.rejects(outbound(), stale);
    });
  };
  await bridge.dispatchTranscript(DEVICE_A, 'delegate to codex');
  assert.equal(frames.splice(0, 1)[0].wire.type, 'agent.response.end');
  release();
  await resumed;
  assert.equal(frames.length, 2);
});

test('yielded settle accepts only canonical context matching its exact device and producer session', async t => {
  const { bridge, frames, emit, outbound, result } = fixture(t);
  const context = runId => ({ ...wake(runId, 'subagent_settle'), channel: 'vauxr', chatId: A, channelId: A });
  assert.equal(await bridge.openFollowup({ ...context('wrong-context'), chatId: B }), undefined);
  assert.equal(await bridge.openFollowup({ ...context('wrong-source'),
    inputProvenance: { kind: 'internal_system', sourceTool: 'subagent_settle' } }), undefined);
  assert.equal(await bridge.openFollowup(context('settle')), DEVICE_A);
  emit({ runId: 'settle', stream: 'assistant', data: { text: 'raw completion' } });
  await assert.rejects(outbound({ sessionKey: B }), /eligible follow-up/);
  await assert.rejects(outbound({ to: DEVICE_B }), /eligible follow-up/);
  assert.deepEqual(frames, []);
  const reply = outbound();
  result(frames[0].wire, 'held');
  await reply;
  await assert.rejects(outbound(), /eligible follow-up/);
  assert.equal(frames.length, 1);
});

test('inherited ALS uses the active turn exclusively, then admits only a verified settle wake after retirement', async t => {
  const { bridge, frames, outbound, result, emit } = fixture(t);
  const stale = /Vauxr voice turn is no longer available/;
  let release;
  const retired = new Promise(resolve => { release = resolve; });
  let detached;
  bridge.deviceRoster.listDevices = async () => [DEVICE_A, DEVICE_B].map(id => ({ id, state: 'idle' }));
  bridge.api.runtime.channel.reply.dispatchReplyFromConfig = async () => {
    assert.equal(currentTurnContextState(), 'active');
    assert.equal(await bridge.openFollowup(wake('other-device', 'subagent_settle', B)), DEVICE_B);
    await assert.rejects(outbound({ to: DEVICE_B, sessionKey: B }), stale);
    assert.deepEqual(frames, []);
    await outbound();
    assert.equal(frames[0].wire.type, 'agent.response.delta');
    detached = retired.then(async () => {
      assert.equal(currentTurnContextState(), 'retired');
      await assert.rejects(outbound(), stale);
      assert.equal(frames.length, 1);
      assert.equal(await bridge.openFollowup(wake('retired-settle', 'subagent_settle')), DEVICE_A);
      const reply = outbound();
      assert.equal(frames[1].wire.type, 'agent.followup');
      result(frames[1].wire, 'played');
      assert.equal((await reply).messageId, frames[1].wire.idempotencyKey);
      await assert.rejects(outbound(), stale);
      assert.equal(frames.length, 2);

      emit({ runId: 'retired-settle', stream: 'lifecycle', data: { phase: 'end' } });
      assert.equal(await bridge.openFollowup(wake('retired-ambiguous', 'subagent_settle')), DEVICE_A);
      const ambiguous = outbound();
      frames[2].callback(new Error('possible write'));
      await assert.rejects(ambiguous, /Vauxr follow-up not confirmed/);
      await assert.rejects(outbound(), stale);
      assert.equal(frames.length, 3);
    });
  };
  await bridge.dispatchTranscript(DEVICE_A, 'voice turn');
  assert.equal(frames.splice(1, 1)[0].wire.type, 'agent.response.end');
  assert.ok(detached, 'the active assertions completed before dispatch retired');
  assert.equal(currentTurnContextState(), 'absent');
  release();
  await detached;
});

test('pinned OpenClaw outbound adapter passes the producer session but no producing run', { timeout: 5000 }, async t => {
  // Test-only entrypoints from the exact development dependency, not plugin APIs.
  const dist = new URL('../node_modules/openclaw/dist/', import.meta.url);
  const { o: createChannelHandler } = await import(new URL('deliver-prepare-DqngnfZd.mjs', dist));
  const { t: createRegistry } = await import(new URL('registry-empty-BemZ6KCg.mjs', dist));
  const { C: setRegistry, l: getRegistry } = await import(new URL('runtime-Bp-aPyRe.mjs', dist));
  const { bridge, frames, result, emit } = fixture(t);
  const registry = createRegistry();
  const contexts = [];
  registry.channels.push({ pluginId: 'vauxr', plugin: { ...vauxrPlugin, outbound: {
    ...vauxrPlugin.outbound,
    sendText(ctx) { contexts.push(ctx); return vauxrPlugin.outbound.sendText(ctx); },
  } } });
  const previous = getRegistry();
  setRegistry(registry);
  t.after(() => setRegistry(previous));
  const send = async (sessionKey, text = 'Nova summary') => {
    const handler = await createChannelHandler({
      cfg: bridge.api.config, channel: 'vauxr', to: DEVICE_A, sessionKey, runId: 'not-projected',
    });
    return handler.sendText(text);
  };
  assert.equal(await bridge.openFollowup(wake('host-path')), DEVICE_A);
  await assert.rejects(send(undefined), /eligible follow-up/);
  await assert.rejects(send(B), /eligible follow-up/);
  assert.deepEqual(frames, []);
  const play = async (pending, index) => {
    // Propagate adapter failures rather than spinning until the test timeout.
    await Promise.race([pending, (async () => {
      while (!frames[index] && !t.signal.aborted) await new Promise(resolve => setImmediate(resolve));
    })()]);
    result(frames[index].wire, 'played');
    assert.equal((await pending).messageId, frames[index].wire.idempotencyKey);
  };
  await play(send(A), 0);
  assert.deepEqual(contexts.map(ctx => [ctx.to, ctx.sessionKey, ctx.runId]), [
    [DEVICE_A, undefined, undefined], [DEVICE_A, B, undefined], [DEVICE_A, A, undefined],
  ]);
  // Document the residual behavior at the real adapter boundary, not a
  // stronger guarantee than the missing producing-run field can support.
  emit({ runId: 'host-path', stream: 'lifecycle', data: { phase: 'end' } });
  assert.equal(await bridge.openFollowup(wake('next-host-path')), DEVICE_A);
  await play(send(A, 'delayed from previous run'), 1);
  assert.equal(frames[1].wire.text, 'delayed from previous run');
  await assert.rejects(send(A, 'current run'), /eligible follow-up/);
});

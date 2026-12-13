import assert from 'node:assert/strict';
import test from 'node:test';
import { VauxrBridge } from '../dist/src/bridge.js';
import { vauxrPlugin } from '../dist/src/channel.js';

test('every Vauxr transcript requests automatic delivery without changing shared config', async () => {
  for (const visibleReplies of [undefined, 'automatic', 'message_tool']) {
    const cfg = { agents: { list: [{ id: 'assistant', default: true }] },
      messages: { visibleReplies } };
    const original = structuredClone(cfg);
    const dispatched = [];
    const errors = [];
    const api = {
      config: cfg,
      logger: { info() {}, warn(message) { errors.push(message); } },
      runtime: { channel: {
        session: { resolveStorePath() { return '/unused'; }, recordInboundSession() {} },
        inbound: { async run({ channel, adapter }) {
          assert.equal(channel, 'vauxr');
          const turn = adapter.resolveTurn();
          assert.equal(turn.routeSessionKey, 'agent:assistant:vauxr:device-1');
          await turn.runDispatch();
        } },
        reply: {
          withReplyDispatcher: ({run}) => run(), createReplyDispatcherWithTyping() { return { dispatcher: {} }; },
          async dispatchReplyFromConfig(args) { dispatched.push(args); },
        },
      } },
    };
    // TypeScript-private method is callable in emitted JS; no socket or agent run.
    // A fresh bridge also covers reconstruction after restart/session reset.
    for (let i = 0; i < 2; i++) {
      const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
      await bridge.dispatchTranscript('device-1', 'Hello');
      await bridge.dispatchTranscript('device-1', 'Hello again');
    }
    assert.deepEqual(errors, []);
    assert.equal(dispatched.length, 4);
    for (const args of dispatched) {
      const { onAgentRunStart, turnAdoptionLifecycle, ...deliveryOptions } = args.replyOptions;
      assert.equal(typeof turnAdoptionLifecycle.onAdopted, 'function');
      assert.equal(typeof onAgentRunStart, 'function');
      assert.deepEqual(deliveryOptions, { sourceReplyDeliveryMode: 'automatic' });
      assert.equal(args.ctx.Provider, 'vauxr');
      assert.equal(args.cfg, cfg);
    }
    assert.equal(new Set(dispatched.map(({ctx}) => ctx.MessageSid)).size, 4);
    assert.deepEqual(cfg, original);
  }
});

test('late message-tool progress from a retired turn cannot leak into its replacement', async () => {
  const sent = [];
  let releaseOld;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const api = {
    config: { agents: { list: [{ id: 'assistant', default: true }] } },
    logger: { info() {}, warn() {} },
    runtime: { channel: {
      session: { resolveStorePath() { return '/unused'; }, recordInboundSession() {} },
      inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
      reply: {
        withReplyDispatcher: ({run}) => run(), createReplyDispatcherWithTyping() { return { dispatcher: {} }; },
        async dispatchReplyFromConfig() {
          const blocked = new Promise(resolve => { releaseOld = resolve; });
          markStarted();
          await blocked;
          await vauxrPlugin.outbound.sendText({ cfg: {}, to: 'device-1', text: 'stale progress' });
        },
      },
    } },
  };
  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

  const oldDispatch = bridge.dispatchTranscript('device-1', 'old request');
  await started;
  const oldTurn = bridge.activeRuns.get('device-1');
  const replacement = { deviceId: 'device-1', protocolRunId: 'replacement', outboundSequence: 0 };
  bridge.activeRuns.set('device-1', replacement);
  releaseOld();
  await oldDispatch;

  assert.notEqual(oldTurn, replacement);
  assert.equal(bridge.activeRuns.get('device-1'), replacement);
  assert.deepEqual(sent, []);
});

test('installed dispatcher releases registered cleanup on success and preserves the dispatch error', {
  skip: !process.env.VAUXR_TEST_HOST_SDK_DIST && 'Set VAUXR_TEST_HOST_SDK_DIST to installed OpenClaw dist',
}, async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dist = process.env.VAUXR_TEST_HOST_SDK_DIST;
  const files = await readdir(dist);
  const load = async (prefix, names) => {
    const file = join(dist, files.find(name => name.startsWith(prefix) && name.endsWith('.mjs')));
    const source = await readFile(file, 'utf8');
    const mod = await import(pathToFileURL(file));
    return names.map(name => mod[new RegExp('\\b' + name + ' as (\\w+)').exec(source)?.[1]]);
  };
  const [withReplyDispatcher, registerSettledTask] = await load('dispatch-dispatcher-',
    ['withReplyDispatcher', 'registerReplyDispatcherSettledTask']);
  const [createDispatcher] = await load('reply-dispatcher-', ['createReplyDispatcherWithTyping']);
  for (const throws of [false, true]) {
    const order = [];
    const dispatchError = new Error('original dispatch error');
    let release, started;
    const barrier = new Promise(resolve => { release = resolve; });
    const enteredCleanup = new Promise(resolve => { started = resolve; });
    const config = { agents: { list: [{ id: 'assistant' }] } };
    const api = { config, logger: { info() {}, warn() {} }, runtime: { channel: {
      session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
      inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
      reply: {
        withReplyDispatcher,
        createReplyDispatcherWithTyping(options) {
          const result = createDispatcher(options);
          return { ...result,
            markRunComplete() { order.push('complete'); result.markRunComplete(); },
            markDispatchIdle() { order.push('idle'); result.markDispatchIdle(); },
          };
        },
        async dispatchReplyFromConfig({ dispatcher, replyOptions }) {
          assert.equal(typeof replyOptions.onTypingController, 'function');
          registerSettledTask(dispatcher, async () => {
            order.push('cleanup-start');
            started();
            await barrier;
            order.push('cleanup-done');
            if (throws) throw new Error('cleanup error must not replace dispatch error');
          });
          if (throws) throw dispatchError;
        },
      },
    } } };
    const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
    const run = bridge.dispatchTranscript('device-1', 'test', undefined, () => {});
    const checked = throws ? assert.rejects(run, error => error === dispatchError) : run;
    await enteredCleanup;
    assert.deepEqual(order, ['cleanup-start']);
    assert.equal(bridge.activeRuns.has('device-1'), true);
    release();
    await checked;
    assert.deepEqual(order, ['cleanup-start', 'cleanup-done', 'complete', 'idle']);
    assert.equal(bridge.activeRuns.has('device-1'), false);
  }
});

test('busy voice turn refuses both OpenClaw queue and steering custody before either can execute', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const dist = process.env.VAUXR_TEST_HOST_SDK_DIST ??
    fileURLToPath(new URL('../node_modules/openclaw/dist/', import.meta.url));
  // Exercise the queue gate in the pinned SDK or the installed host, not a
  // dispatch mock that simply returns the collision we expect.
  let enqueueFollowupRun;
  for (const name of (await readdir(dist)).filter(name => /^queue-.*\.mjs$/.test(name))) {
    const file = join(dist, name);
    const exported = /\benqueueFollowupRun as (\w+)/.exec(await readFile(file, 'utf8'));
    if (exported) {
      enqueueFollowupRun = (await import(pathToFileURL(file)))[exported[1]];
      break;
    }
  }
  assert.equal(typeof enqueueFollowupRun, 'function');
  const sent = [];
  let listener, attempts = 0, queueRuns = 0, busy = true;
  const config = { agents: { list: [{ id: 'assistant' }] } };
  const api = { config, logger: { info() {}, warn() {} }, runtime: {
    events: { onAgentEvent(callback) { listener = callback; return () => {}; } },
    channel: {
      session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
      inbound: { async run({ adapter, raw, turnAdoptionLifecycle }) {
        const turn = adapter.resolveTurn();
        const { id } = adapter.ingest(raw);
        assert.equal(turn.ctxPayload.MessageSid, id);
        assert.equal(turn.ctxPayload.MessageSidFull, id);
        assert.equal(turn.runDispatchLifecycle.turnAdoptionLifecycle, turnAdoptionLifecycle);
        await turn.runDispatch();
      } },
      reply: {
        withReplyDispatcher: ({ run }) => run(),
        createReplyDispatcherWithTyping: () => ({ dispatcher: {} }),
        async dispatchReplyFromConfig({ ctx, replyOptions }) {
          attempts++;
          if (busy) {
            for (const steerCandidate of [true, false]) {
              assert.equal(enqueueFollowupRun(ctx.SessionKey, {
                messageId: ctx.MessageSid,
                originatingChannel: 'vauxr', originatingTo: 'device-1',
                run: { config, agentId: 'assistant', sessionId: 'voice-session', sessionKey: ctx.SessionKey },
                turnAdoptionLifecycle: replyOptions.turnAdoptionLifecycle,
              }, { mode: 'steer', debounceMs: 0, cap: 20, dropPolicy: 'new' },
              'message-id', async () => { queueRuns++; }, true, { steerCandidate, storePath: '/unused/sessions.json' }), false);
            }
            return;
          }
          await replyOptions.turnAdoptionLifecycle.onAdopted();
          replyOptions.onAgentRunStart('next-voice-run');
          listener({ runId: 'next-voice-run', stream: 'assistant', data: { delta: 'Heard you' } });
          listener({ runId: 'next-voice-run', stream: 'lifecycle', data: { phase: 'end' } });
        },
      },
    },
  } };
  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.subscribeAgentEvents();
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };
  bridge.authenticated = true;

  await bridge.dispatchTranscript('device-1', 'Okay, thanks.');
  assert.deepEqual(sent.map(({ type, message }) => [type, message]),
    [['agent.response.error', 'Voice session is busy']]);
  assert.equal(bridge.activeRuns.size, 0);
  assert.equal(bridge.runIdToTurn.size, 0);

  busy = false;
  await bridge.dispatchTranscript('device-1', 'New request');
  assert.equal(attempts, 2);
  assert.equal(queueRuns, 0);
  assert.deepEqual(sent.map(frame => frame.type), [
    'agent.response.error', 'agent.response.delta', 'agent.response.end',
  ]);
  assert.equal(sent[1].text, 'Heard you');
  assert.notEqual(sent[0].runId, sent[1].runId);
  assert.equal(sent[1].runId, sent[2].runId);
  assert.equal(bridge.activeRuns.size, 0);
  assert.equal(bridge.runIdToTurn.size, 0);
});

for (const [scenario, expected] of [
  ['silent settlement', ['agent.response.end', undefined]],
  ['lifecycle end', ['agent.response.end', undefined]],
  ['agent error then lifecycle end', ['agent.response.error', 'Agent error']],
  ['skipped then rejected', ['agent.response.error', 'Dispatch skipped']],
  ['rejected', ['agent.response.error', 'Transcript dispatch failed']],
  ['silent consultation', undefined],
]) {
  test(`transcript terminal delivery: ${scenario}`, async () => {
    const sent = [];
    let emit, protocolRunId;
    const failure = new Error('dispatch failed');
    const api = {
      config: { agents: { list: [{ id: 'assistant' }] } },
      logger: { info() {}, warn() {} },
      runtime: {
        events: { onAgentEvent(callback) { emit = callback; return () => {}; } },
        channel: {
          session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
          inbound: { async run({ adapter }) {
            protocolRunId = bridge.activeRuns.get('device-1').protocolRunId;
            const turn = adapter.resolveTurn();
            // A parked inbound can settle without dispatch or any callbacks.
            if (scenario.startsWith('silent')) return;
            if (scenario === 'skipped then rejected') {
              turn.runDispatchLifecycle.onDispatchSkipped();
              throw failure;
            }
            if (scenario === 'rejected') throw failure;
            await turn.runDispatch();
          } },
          reply: {
            withReplyDispatcher: ({ run }) => run(),
            createReplyDispatcherWithTyping: () => ({ dispatcher: {} }),
            async dispatchReplyFromConfig({ replyOptions }) {
              const runId = 'voice-run';
              replyOptions.onAgentRunStart(runId);
              if (scenario === 'agent error then lifecycle end') {
                emit({ runId, stream: 'error', data: {} });
              }
              emit({ runId, stream: 'lifecycle', data: { phase: 'end' } });
            },
          },
        },
      },
    };
    const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
    bridge.subscribeAgentEvents();
    bridge.authenticated = true;
    bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

    const collect = scenario === 'silent consultation' ? () => assert.fail('Unexpected text') : undefined;
    assert.equal(await bridge.dispatchTranscript('device-1', 'test', undefined, collect), undefined);
    assert.ok(protocolRunId);
    assert.deepEqual(sent, expected ? [{
      type: expected[0], deviceId: 'device-1', runId: protocolRunId,
      ...(expected[1] ? { message: expected[1] } : {}),
    }] : []);
    assert.equal(bridge.activeRuns.size, 0);
    assert.equal(bridge.runIdToTurn.size, 0);
  });
}

test('deliver-only runtime forwards final and block replies without onAgentEvent deltas, including collect mode', async () => {
  const sent = [];
  let emit;
  let scenario = 'final-after-lifecycle';
  const api = {
    config: { agents: { list: [{ id: 'assistant', default: true }] } },
    logger: { info() {}, warn() {} },
    runtime: {
      events: { onAgentEvent(callback) { emit = callback; return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
        reply: {
          withReplyDispatcher: ({ run }) => run(),
          createReplyDispatcherWithTyping({ deliver }) {
            return {
              dispatcher: { deliver },
              replyOptions: {},
              markRunComplete() {},
              markDispatchIdle() {},
            };
          },
          async dispatchReplyFromConfig({ dispatcher, replyOptions }) {
            const runId = `deliver-${scenario}`;
            replyOptions.onAgentRunStart(runId);
            if (scenario === 'final-after-lifecycle') {
              // Simulate a deliver-only runtime where lifecycle end fires before
              // the dispatcher delivers the final payload (and tool payloads are ignored).
              emit({ runId, stream: 'lifecycle', data: { phase: 'end' } });
              await dispatcher.deliver({ text: 'tool output' }, { kind: 'tool' });
              await dispatcher.deliver({ text: 'Delivered final answer.' }, { kind: 'final' });
              await dispatcher.deliver({ text: 'Duplicate final ignored.' }, { kind: 'final' });
            } else if (scenario === 'blocks-then-final') {
              await dispatcher.deliver({ text: 'First block. ' }, { kind: 'block' });
              await dispatcher.deliver({ text: 'Second block.' }, { kind: 'block' });
              await dispatcher.deliver({ text: 'First block. Second block.' }, { kind: 'final' });
            } else if (scenario === 'collect') {
              emit({ runId, stream: 'lifecycle', data: { phase: 'end' } });
              await dispatcher.deliver({ text: 'Collected via deliver.' }, { kind: 'final' });
            }
          },
        },
      },
    },
  };
  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.subscribeAgentEvents();
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

  await bridge.dispatchTranscript('device-1', 'Hello');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, 'agent.response.delta');
  assert.equal(sent[0].text, 'Delivered final answer.');
  assert.equal(sent[1].type, 'agent.response.end');
  assert.equal(sent[0].runId, sent[1].runId);

  sent.length = 0;
  scenario = 'blocks-then-final';
  await bridge.dispatchTranscript('device-1', 'Two blocks');
  assert.deepEqual(sent.map(({ type, text }) => [type, text]), [
    ['agent.response.delta', 'First block. '],
    ['agent.response.delta', 'Second block.'],
    ['agent.response.end', undefined],
  ]);

  sent.length = 0;
  scenario = 'collect';
  let collected = '';
  await bridge.dispatchTranscript('device-1', 'Consult', undefined, delta => { collected += delta; });
  assert.equal(collected, 'Collected via deliver.');
  assert.deepEqual(sent, []);
});

test('streaming delta runtime does not duplicate speech when deliver also fires', async () => {
  const sent = [];
  let emit;
  const api = {
    config: { agents: { list: [{ id: 'assistant', default: true }] } },
    logger: { info() {}, warn() {} },
    runtime: {
      events: { onAgentEvent(callback) { emit = callback; return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
        reply: {
          withReplyDispatcher: ({ run }) => run(),
          createReplyDispatcherWithTyping({ deliver }) {
            return {
              dispatcher: { deliver },
              replyOptions: {},
              markRunComplete() {},
              markDispatchIdle() {},
            };
          },
          async dispatchReplyFromConfig({ dispatcher, replyOptions }) {
            const runId = 'stream-run';
            replyOptions.onAgentRunStart(runId);
            emit({ runId, stream: 'assistant', data: { delta: 'Hello ' } });
            emit({ runId, stream: 'assistant', data: { delta: 'world!' } });
            await dispatcher.deliver({ text: 'Hello world!' }, { kind: 'block' });
            await dispatcher.deliver({ text: 'Hello world!' }, { kind: 'final' });
            emit({ runId, stream: 'lifecycle', data: { phase: 'end' } });
          },
        },
      },
    },
  };
  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.subscribeAgentEvents();
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

  await bridge.dispatchTranscript('device-1', 'Stream please');
  assert.deepEqual(sent.map(({ type, text }) => [type, text]), [
    ['agent.response.delta', 'Hello '],
    ['agent.response.delta', 'world!'],
    ['agent.response.end', undefined],
  ]);

  let collected = '';
  await bridge.dispatchTranscript('device-1', 'Consult stream', undefined, delta => { collected += delta; });
  assert.equal(collected, 'Hello world!');
});

test('NO_REPLY sentinel is suppressed in deliver for both voice and collect turns', async () => {
  const sent = [];
  let deliveredText = 'NO_REPLY';
  const api = {
    config: { agents: { list: [{ id: 'assistant', default: true }] } },
    logger: { info() {}, warn() {} },
    runtime: {
      events: { onAgentEvent() { return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: { async run({ adapter }) { await adapter.resolveTurn().runDispatch(); } },
        reply: {
          withReplyDispatcher: ({ run }) => run(),
          createReplyDispatcherWithTyping({ deliver }) {
            return {
              dispatcher: { deliver },
              replyOptions: {},
              markRunComplete() {},
              markDispatchIdle() {},
            };
          },
          async dispatchReplyFromConfig({ dispatcher }) {
            await dispatcher.deliver({ text: deliveredText }, { kind: 'final' });
          },
        },
      },
    },
  };
  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.subscribeAgentEvents();
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

  for (const token of ['NO_REPLY', '  no_reply \n']) {
    sent.length = 0;
    deliveredText = token;
    await bridge.dispatchTranscript('device-1', 'Stay silent');
    assert.deepEqual(sent.map(({ type }) => type), ['agent.response.end']);

    let collected = '';
    await bridge.dispatchTranscript('device-1', 'Consult silent', undefined, delta => { collected += delta; });
    assert.equal(collected, '');
  }
});

test('replacement agent.transcript retires the active turn, isolates late callbacks, and completes the new turn cleanly', async () => {
  const sent = [];
  const dispatches = [];
  let emit;
  const api = {
    config: { agents: { list: [{ id: 'assistant', default: true }] } },
    logger: { info() {}, warn() {} },
    runtime: {
      events: { onAgentEvent(callback) { emit = callback; return () => {}; } },
      channel: {
        session: { resolveStorePath: () => '/unused', recordInboundSession() {} },
        inbound: {
          run({ adapter }) {
            const turn = adapter.resolveTurn();
            const promise = turn.runDispatch();
            dispatches.at(-1).skip = turn.runDispatchLifecycle.onDispatchSkipped;
            return promise;
          },
        },
        reply: {
          withReplyDispatcher: ({ run }) => run(),
          createReplyDispatcherWithTyping({ deliver }) {
            return {
              dispatcher: { deliver },
              replyOptions: {},
              markRunComplete() {},
              markDispatchIdle() {},
            };
          },
          dispatchReplyFromConfig({ ctx, dispatcher, replyOptions }) {
            return new Promise((resolve, reject) => {
              dispatches.push({
                body: ctx.Body,
                deliver: dispatcher.deliver,
                onAgentRunStart: replyOptions.onAgentRunStart,
                resolve,
                reject,
              });
            });
          },
        },
      },
    },
  };

  const bridge = new VauxrBridge(api, { url: 'http://localhost:1' });
  bridge.subscribeAgentEvents();
  bridge.authenticated = true;
  bridge.ws = { readyState: 1, send(frame) { sent.push(JSON.parse(frame)); } };

  // First transcript starts and stays in-flight with a pending voice action.
  bridge.handleFrame({ type: 'agent.transcript', deviceId: 'device-1', text: 'First utterance' });
  assert.equal(dispatches.length, 1);
  const firstTurn = bridge.activeRuns.get('device-1');
  dispatches[0].onAgentRunStart('old-run');
  const pendingAction = bridge.contextAction(firstTurn, { op: 'voice_end' });
  // Discard the outbound agent.ui.action frame so we only assert response frames below.
  assert.equal(sent.splice(0).length, 1);

  // Second transcript arrives while the first turn is still active.
  bridge.handleFrame({ type: 'agent.transcript', deviceId: 'device-1', text: 'Second utterance' });
  assert.equal(dispatches.length, 2);
  await assert.rejects(pendingAction, /Vauxr voice turn retired/);
  const secondTurn = bridge.activeRuns.get('device-1');
  assert.notEqual(secondTurn, firstTurn);
  assert.equal(bridge.runIdToTurn.has('old-run'), false);
  // Retiring the first turn must NOT emit a stale agent.response.end.
  assert.deepEqual(sent, []);

  // Start the replacement run and bombard with late callbacks from the retired turn.
  dispatches[1].onAgentRunStart('new-run');
  dispatches[0].onAgentRunStart('late-old-run');
  emit({ runId: 'old-run', stream: 'assistant', data: { delta: 'stale delta' } });
  emit({ runId: 'late-old-run', stream: 'assistant', data: { delta: 'late stale delta' } });
  emit({ runId: 'old-run', stream: 'error', data: {} });
  emit({ runId: 'old-run', stream: 'lifecycle', data: { phase: 'end' } });
  await dispatches[0].deliver({ text: 'stale delivered reply' }, { kind: 'final' });
  dispatches[0].skip();
  dispatches[0].resolve({});
  await new Promise(resolve => setImmediate(resolve));

  // Replacement turn still owns activeRuns and received zero stale frames.
  assert.equal(bridge.activeRuns.get('device-1'), secondTurn);
  assert.equal(bridge.runIdToTurn.get('new-run'), secondTurn);
  assert.equal(bridge.runIdToTurn.has('late-old-run'), false);
  assert.deepEqual(sent, []);

  // Complete the replacement turn via deliver and verify clean delta + end.
  await dispatches[1].deliver({ text: 'Fresh replacement answer.' }, { kind: 'final' });
  dispatches[1].resolve({});
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(sent, [
    { type: 'agent.response.delta', deviceId: 'device-1', runId: secondTurn.protocolRunId, text: 'Fresh replacement answer.' },
    { type: 'agent.response.end', deviceId: 'device-1', runId: secondTurn.protocolRunId },
  ]);
  assert.equal(bridge.activeRuns.size, 0);
  assert.equal(bridge.runIdToTurn.size, 0);
});

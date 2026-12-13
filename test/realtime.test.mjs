import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerTools } from '../dist/src/tools.js';
import { RealtimeConversations } from '../dist/src/realtime.js';
import { readVisibleSessionTranscriptMessageEntries } from 'openclaw/plugin-sdk/session-transcript-runtime';

// The listener is exposed on PluginRuntime.events in Gateway. The fixture
// subscribes to the corresponding SDK event bundle without starting Gateway.
async function subscribeToTranscript(listener) {
  const base = process.env.VAUXR_TEST_HOST_SDK_DIST
    ? pathToFileURL(process.env.VAUXR_TEST_HOST_SDK_DIST.replace(/\/?$/, '/'))
    : new URL('../node_modules/openclaw/dist/', import.meta.url);
  const files = (await readdir(base)).filter(name => /^transcript-events-.*\.mjs$/.test(name));
  assert.equal(files.length, 1);
  const url = new URL(files[0], base);
  const exportName = /\bonSessionTranscriptUpdate as (\w+)/.exec(await readFile(url, 'utf8'))?.[1];
  assert.ok(exportName);
  return (await import(url.href))[exportName](listener);
}

test('SDK records and emits each committed fragment once, with exact session ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vauxr70-realtime-'));
  const updates = [];
  const unsubscribe = await subscribeToTranscript(update => { if (update.message) updates.push(update); });
  try {
    const workspace = join(root, 'workspace'); await mkdir(workspace);
    await writeFile(join(workspace, 'SOUL.md'), 'You are the selected kitchen assistant.');
    const cfg = { session: { store: join(root, 'sessions.json') }, agents: { list: [{ id: 'kitchen', workspace, default: true }] } };
    const conversations = new RealtimeConversations(cfg, 'kitchen');
    const bootstrap = await conversations.bootstrap('browser', 'session1');
    assert.match(bootstrap.instructions, /selected kitchen assistant/);
    assert.deepEqual(bootstrap.messages, []);
    const fragments = [{ id: 'u1', role: 'user', text: 'Remember the blue mug.' },
      { id: 'a1', role: 'assistant', text: 'The blue mug is', delivered: false },
      { id: 'a2', role: 'assistant', text: 'The blue mug is on the table.', delivered: true }];
    await assert.rejects(conversations.record('browser', 'session1', [fragments[0], { ...fragments[1], id: 'bad id' }]), /Invalid transcript fragment/);
    assert.deepEqual(updates, [], 'invalid batch must not notify');
    await conversations.record('browser', 'session1', fragments);
    await conversations.record('browser', 'session1', fragments);
    await conversations.record('browser', 'session1', []);
    const scope = conversations.scope('browser', 'session1');
    assert.equal(scope.sessionKey, 'agent:kitchen:vauxr:browser');
    const entries = await readVisibleSessionTranscriptMessageEntries(scope);
    assert.equal(entries.length, 3, 'retry must not duplicate transcript messages');
    assert.deepEqual(updates.map(u => u.messageId), entries.map(e => e.entryId));
    for (const [index, update] of updates.entries()) {
      assert.equal(update.target.sessionKey, scope.sessionKey);
      assert.equal(update.target.sessionId, scope.sessionId);
      assert.deepEqual(update.message.content, entries[index].message.content);
      assert.equal(update.message.senderLabel, entries[index].message.senderLabel);
      if (update.messageSeq !== undefined) assert.equal(update.messageSeq, index + 1);
    }
    assert.equal(entries[1].message.content[0].text, fragments[1].text);
    assert.equal(entries[1].message.senderLabel, 'Voice output; delivery unconfirmed');
    assert.equal(entries[0].message.senderLabel, undefined);
    assert.equal(entries[2].message.senderLabel, undefined);
    // Use the same history display projection as OpenClaw rather than a mock.
    const sdk = process.env.VAUXR_TEST_HISTORY_SDK_DIST
      ? pathToFileURL(process.env.VAUXR_TEST_HISTORY_SDK_DIST.replace(/\/?$/, '/'))
      : new URL('../node_modules/openclaw/dist/', import.meta.url);
    const bundle = (await readdir(sdk)).filter(name => /^chat-display-projection\.core-.*\.mjs$/.test(name));
    const projections = await Promise.all(bundle.map(name => readFile(new URL(name, sdk), 'utf8')));
    const projectionIndex = projections.findIndex(source => /export\{[^\n]+[,\s]projectChatDisplayMessages[,}]/.test(source));
    assert.notEqual(projectionIndex, -1);
    const { projectChatDisplayMessages } = await import(new URL(bundle[projectionIndex], sdk).href);
    const history = projectChatDisplayMessages(entries.map(entry => entry.message));
    assert.equal(history[1].senderLabel, entries[1].message.senderLabel);
    assert.equal(history[1].content[0].text, fragments[1].text);
    assert.deepEqual(conversations.release('browser', 'session1'), { released: true });
    assert.throws(() => conversations.scope('browser', 'session1'), /session changed/);
    const resume = await conversations.bootstrap('browser', 'session2');
    assert.equal(resume.sessionId, bootstrap.sessionId);
    assert.equal(resume.messages.length, 3);
    assert.throws(() => conversations.scope('other-browser', 'session1'), /session changed/);
  } finally { unsubscribe(); await rm(root, { recursive: true, force: true }); }
});

test('record protocol persists whole turns once; only a unique consultation dispatches a backend action', async () => {
  const { VauxrBridge } = await import('../dist/src/bridge.js');
  const { WebSocketServer } = await import('ws');
  const { once } = await import('node:events');
  const root = await mkdtemp(join(tmpdir(), 'vauxr70-record-'));
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  await once(server, 'listening');
  const config = {session:{store:join(root, 'sessions.json')}, agents:{list:[{id:'kitchen', workspace:root, default:true}]}};
  let emit, dispatches = 0, connected = false;
  const dispatchOptions = [];
  const tools = new Map();
  registerTools({registerTool(tool){tools.set(tool.name, tool);}}, {});
  const action = tools.get('vauxr_context_action');
  const actions = [];
  const api = { config, logger:{debug(){}, info(){}, warn(){}, error(){}}, runtime:{
    events:{onAgentEvent(callback){emit = callback; return () => {}; }},
    channel:{
      session:{resolveStorePath(){return config.session.store;}, recordInboundSession(){}},
      inbound:{async run({adapter}){dispatches++; await adapter.resolveTurn().runDispatch();}},
      reply:{withReplyDispatcher: ({run}) => run(), createReplyDispatcherWithTyping(){return {dispatcher:{}};},
        async dispatchReplyFromConfig({ctx, replyOptions}){
          dispatchOptions.push({body:ctx.Body, suppress:replyOptions.suppressNextUserMessagePersistence});
          if (dispatches === 1) {
            for (const op of ['navigate', 'highlight', 'rename_agent', 'interface_read', 'interface_save']) {
              await assert.rejects(action.execute('removed', {op}), /Invalid Vauxr voice action/);
            }
            for (const invalid of [{op:'voice_follow_up'}, {op:'voice_follow_up', seconds:9},
              {op:'voice_end', revision:'old'}, {op:'voice_end', seconds:3}]) {
              await assert.rejects(action.execute('invalid', invalid), /Invalid Vauxr voice action/);
            }
            for (const input of [{op:'voice_end'}, {op:'voice_follow_up', seconds:4}]) {
              assert.deepEqual((await action.execute('voice', input)).details, {requested:true});
            }
          }
          const runId = 'action-' + dispatches;
          if (dispatches === 1) replyOptions.onAgentRunStart('superseded-consult');
          replyOptions.onAgentRunStart(runId);
          emit({ runId: 'superseded-consult', stream:'lifecycle', data:{phase:'end', yielded:true} });
          emit({ runId: 'other-action', stream:'lifecycle', data:{phase:'end', yielded:true} });
          if (dispatches === 1 || dispatches === 4) {
            emit({ runId, stream:'assistant', data:{delta:'Action completed.'} });
          }
          emit({ runId, stream:'lifecycle', data:{phase:'end', yielded:dispatches === 3 || dispatches === 4} });
        }},
    },
  }};
  const auth = {async bearer(){return 'local-test';}, subject(){return 'integration';},
    connected(){connected=true;}, disconnected(){connected=false;}, status(){return {state:connected?'connected':'disconnected'};}};
  const bridge = new VauxrBridge(api, {url:`http://127.0.0.1:${server.address().port}`}, auth);
  try {
    const accepted = once(server, 'connection');
    bridge.start();
    const [socket] = await accepted;
    const [raw] = await once(socket, 'message');
    assert.equal(JSON.parse(String(raw)).type, 'agent.auth');
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type !== 'agent.ui.action') return;
      actions.push(frame.action);
      socket.send(JSON.stringify({type:'agent.ui.result', requestId:frame.requestId,
        deviceId:'unrelated', error:'Wrong device cannot settle the action'}));
      socket.send(JSON.stringify({type:'agent.ui.result', requestId:frame.requestId,
        deviceId:frame.deviceId, result:{requested:true}}));
    });
    socket.send(JSON.stringify({type:'agent.ready', agentId:'integration'}));
    let sequence = 0;
    const request = async (operation, payload = {}, requestId = String(++sequence)) => {
      const response = new Promise((resolve, reject) => {
        const signal = AbortSignal.timeout(5000);
        function onMessage(raw) {
          const frame = JSON.parse(String(raw));
          if (frame.type !== 'agent.realtime.result') return;
          socket.off('message', onMessage);
          signal.removeEventListener('abort', onTimeout);
          resolve(frame);
        }
        function onTimeout() { socket.off('message', onMessage); reject(signal.reason); }
        signal.addEventListener('abort', onTimeout, {once:true});
        socket.on('message', onMessage);
      });
      socket.send(JSON.stringify({type:'agent.realtime.request', requestId, deviceId:'browser', session:'live-session', operation, payload}));
      const result = await response;
      assert.equal(result.requestId, requestId);
      assert.equal(result.error, undefined);
      return result.result;
    };
    const bootstrap = await request('bootstrap');
    assert.deepEqual(bootstrap.messages, []);
    const fragments = [
      {id:'live-session-1', role:'user', text:'Turn on the lamp', delivered:false},
      {id:'live-session-2', role:'assistant', text:'I will check.', delivered:false},
      {id:'live-session-3', role:'assistant', text:'Working on', delivered:false},
      {id:'live-session-4', role:'user', text:'Actually, stop.', delivered:false},
    ];
    await request('record', {fragments:fragments.slice(0,2)});
    assert.equal(dispatches, 0, 'recording does not execute tools');
    for (const requestText of ['', ' \t\n ']) {
      assert.deepEqual(await request('consult', {request:requestText}), { text: '' });
    }
    assert.equal(dispatches, 0, 'blank consultations do not create a turn');
    const result = await request('consult', {request:'Set the lamp to blue.'}, 'one-consult');
    await request('record', {fragments:fragments.slice(2)}); // interruption is history, not another action
    await request('record', {fragments}); // retry with a new request ID still cannot duplicate history
    assert.deepEqual(await request('consult', {request:'Set the lamp to blue.'}, 'one-consult'), result);
    assert.equal(dispatches, 1);
    assert.deepEqual(result, { text: 'Action completed.' });
    assert.deepEqual(await request('consult', {request:'Ordinary empty.'}), { text: '' });
    assert.deepEqual(await request('consult', {request:'Yielded empty.'}), { text: '', yielded: true });
    assert.deepEqual(await request('consult', {request:'Yielded with text.'}), { text: 'Action completed.', yielded: true });
    await request('release');
    const resumed = await request('bootstrap');
    assert.equal(resumed.sessionId, bootstrap.sessionId);
    assert.deepEqual(resumed.messages, fragments.map(f => ({role:f.role, content:f.text})));
    assert.deepEqual(actions, [{op:'voice_end'}, {op:'voice_follow_up', seconds:4}]);
    assert.equal(dispatchOptions.length, 4);
    assert.ok(dispatchOptions.every(option => option.suppress === undefined));
    assert.deepEqual(dispatchOptions.map(option => option.body),
      ['Set the lamp to blue.', 'Ordinary empty.', 'Yielded empty.', 'Yielded with text.']);
    // Older servers may still send browser context alongside real transcripts.
    const standardEnd = once(socket, 'message', {signal:AbortSignal.timeout(5000)});
    socket.send(JSON.stringify({type:'agent.transcript', deviceId:'browser', text:'Real Standard utterance.',
      uiContext:{route:'settings', revision:'old'}}));
    assert.equal(JSON.parse(String((await standardEnd)[0])).type, 'agent.response.end');
    assert.deepEqual(dispatchOptions[4], {body:'Real Standard utterance.', suppress:undefined});
  } finally {
    bridge.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive:true, force:true});
  }
});

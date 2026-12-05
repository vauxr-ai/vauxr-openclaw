import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
      { id: 'a1', role: 'assistant', text: 'The blue mug is', delivered: false }];
    await assert.rejects(conversations.record('browser', 'session1', [fragments[0], { ...fragments[1], id: 'bad id' }]), /Invalid transcript fragment/);
    assert.deepEqual(updates, [], 'invalid batch must not notify');
    await conversations.record('browser', 'session1', fragments);
    await conversations.record('browser', 'session1', fragments);
    await conversations.record('browser', 'session1', []);
    const scope = conversations.scope('browser', 'session1');
    assert.equal(scope.sessionKey, 'agent:kitchen:vauxr:browser');
    const entries = await readVisibleSessionTranscriptMessageEntries(scope);
    assert.equal(entries.length, 2, 'retry must not duplicate transcript messages');
    assert.deepEqual(updates.map(u => u.messageId), entries.map(e => e.entryId));
    for (const [index, update] of updates.entries()) {
      assert.equal(update.target.sessionKey, scope.sessionKey);
      assert.equal(update.target.sessionId, scope.sessionId);
      assert.deepEqual(update.message.content, entries[index].message.content);
      if (update.messageSeq !== undefined) assert.equal(update.messageSeq, index + 1);
    }
    assert.match(entries[1].message.content[0].text, /delivery unconfirmed/);
    assert.deepEqual(conversations.release('browser', 'session1'), { released: true });
    assert.throws(() => conversations.scope('browser', 'session1'), /session changed/);
    const resume = await conversations.bootstrap('browser', 'session2');
    assert.equal(resume.sessionId, bootstrap.sessionId);
    assert.equal(resume.messages.length, 2);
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
  const api = { config, logger:{debug(){}, info(){}, warn(){}, error(){}}, runtime:{
    events:{onAgentEvent(callback){emit = callback; return () => {}; }},
    channel:{
      session:{resolveStorePath(){return config.session.store;}, recordInboundSession(){}},
      inbound:{async run({adapter}){dispatches++; await adapter.resolveTurn().runDispatch();}},
      reply:{withReplyDispatcher: ({run}) => run(), createReplyDispatcherWithTyping(){return {dispatcher:{}};},
        async dispatchReplyFromConfig({replyOptions}){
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
    socket.send(JSON.stringify({type:'agent.ready', agentId:'integration'}));
    let sequence = 0;
    const request = async (operation, payload = {}, requestId = String(++sequence)) => {
      const response = once(socket, 'message', {signal:AbortSignal.timeout(5000)});
      socket.send(JSON.stringify({type:'agent.realtime.request', requestId, deviceId:'browser', session:'live-session', operation, payload}));
      const result = JSON.parse(String((await response)[0]));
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
    const result = await request('consult', {request:'Consult the latest outstanding request.'}, 'one-consult');
    await request('record', {fragments:fragments.slice(2)}); // interruption is history, not another action
    await request('record', {fragments}); // retry with a new request ID still cannot duplicate history
    assert.deepEqual(await request('consult', {request:'Consult the latest outstanding request.'}, 'one-consult'), result);
    assert.equal(dispatches, 1);
    assert.deepEqual(result, { text: 'Action completed.' });
    assert.deepEqual(await request('consult', {request:'Ordinary empty.'}), { text: '' });
    assert.deepEqual(await request('consult', {request:'Yielded empty.'}), { text: '', yielded: true });
    assert.deepEqual(await request('consult', {request:'Yielded with text.'}), { text: 'Action completed.', yielded: true });
    await request('release');
    const resumed = await request('bootstrap');
    assert.equal(resumed.sessionId, bootstrap.sessionId);
    assert.deepEqual(resumed.messages, fragments.map(f => ({role:f.role,
      content:f.role === 'assistant' ? `[Voice output; delivery unconfirmed] ${f.text}` : f.text})));
  } finally {
    bridge.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive:true, force:true});
  }
});

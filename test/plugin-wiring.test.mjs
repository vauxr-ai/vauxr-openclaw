import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import entry from '../dist/index.js';
import { vauxrPlugin } from '../dist/src/channel.js';
import { VauxrRuntime } from '../dist/src/runtime.js';

const config = () => ({ channels: { vauxr: { url: 'http://127.0.0.1:1', voiceSystemPrompt: 'Custom voice prompt',
  targetAgent: 'assistant', alsoAllow: ['custom_tool'], otaPublicBase: 'http://127.0.0.1:1' } },
  agents: { list: [{ id: 'assistant', tools: { unrelated: true } }] },
  plugins: { entries: { vauxr: { enabled: true, hooks: { allowConversationAccess: true } } } },
  speech: { provider: 'preserved-fixture' } });

test('setup preserves speech, voice prompt and user policies while dropping obsolete credential input', () => {
  const cfg = config(), original = structuredClone(cfg);
  cfg.channels.vauxr.token = 'obsolete-test-only';
  const updated = vauxrPlugin.setup.applyAccountConfig({ cfg, input: { token: 'ignored-test-only', httpUrl: 'http://127.0.0.1:2' } });
  assert.equal(updated.channels.vauxr.token, undefined);
  assert.equal(updated.channels.vauxr.voiceSystemPrompt, original.channels.vauxr.voiceSystemPrompt);
  assert.deepEqual(updated.speech, original.speech);
  assert.equal(updated.agents.list[0].tools.unrelated, true);
  assert.deepEqual(updated.agents.list[0].tools.toolsBySender['channel:vauxr:*'], { alsoAllow: ['custom_tool'] });
  assert.equal(cfg.channels.vauxr.token, 'obsolete-test-only');
  const account = vauxrPlugin.config.resolveAccount(updated);
  assert.equal(account.connected, undefined);
  assert.equal(account.accountId, 'default');
});

test('entry introspection registers safe commands/tools, preserves custom voice prompt and does no storage/network I/O', async () => {
  delete globalThis.__vauxrRuntime;
  const tools = [], commands = [], hooks = [];
  const cfg = config(), original = structuredClone(cfg);
  const directory = new URL('../test-artifacts/must-not-create-introspection', import.meta.url).pathname;
  const api = { config: cfg, pluginConfig: {}, registrationMode: 'full', logger: { warn() {}, info() {} },
    registerChannel() {}, registerTool(tool) { tools.push(tool); }, registerCommand(command) { commands.push(command); },
    on(name, callback) { hooks.push({name,callback}); }, runtime: { state: { resolveStateDir() { return directory; } } } };
  const channels = [];
  api.registerChannel = ({ plugin }) => channels.push(plugin);
  await entry.register(api);
  assert.equal(existsSync(directory), false);
  assert.deepEqual(cfg, original);
  assert.deepEqual(tools.map(x=>x.name).sort(), ['vauxr_announce','vauxr_context_action','vauxr_control','vauxr_devices','vauxr_pairing']);
  assert.equal(commands[0].requireAuth, true);
  assert.deepEqual(commands[0].requiredScopes, ['operator.admin']);
  assert.equal((await hooks[0].callback({}, { sessionKey: 'agent:assistant:vauxr:device' })).appendSystemContext, 'Custom voice prompt');
  assert.equal(await hooks[0].callback({}, { sessionKey: 'agent:assistant:chat' }), undefined);
  const result = await commands[0].handler({ args: 'status' });
  assert.match(result.text, /unpaired/);
  assert.equal(existsSync(directory), false);
  const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url)));
  assert.deepEqual(manifest.contracts.tools.sort(), tools.map(x=>x.name).sort());
  assert.equal(manifest.configSchema.required, undefined, 'channel config must not require duplicate plugin config');
  delete globalThis.__vauxrRuntime;
});

test('an eligible follow-up adds the exact send syntax without replacing the voice prompt', async t => {
  const { DEFAULT_VOICE_SYSTEM_PROMPT } = await import('../dist/src/defaults.js');
  const deviceId = 'dev_' + 'a'.repeat(64);
  const sessionKey = 'agent:assistant:vauxr:' + deviceId;
  t.after(() => { delete globalThis.__vauxrRuntime; });
  for (const customized of [true, false]) {
    const cfg = config();
    if (!customized) delete cfg.channels.vauxr.voiceSystemPrompt;
    let hook;
    const fixture = { config: cfg, registrationMode: 'full', logger: { warn() {} },
      registerChannel() {}, registerTool() {}, registerCommand() {},
      on(name, callback) { if (name === 'before_prompt_build') hook = callback; },
      runtime: { state: { resolveStateDir: () => '/tmp/vauxr-followup-prompt-no-io' } },
    };
    await entry.register(fixture);
    const runtime = new VauxrRuntime(fixture, cfg.channels.vauxr);
    globalThis.__vauxrRuntime = runtime;
    globalThis.__vauxrRuntime.openFollowup = async ctx => ctx.runId === 'eligible' ? deviceId : undefined;
    const prompt = customized ? 'Custom voice prompt' : DEFAULT_VOICE_SYSTEM_PROMPT;
    const { appendSystemContext: guidance } = await hook({}, { sessionKey, runId: 'eligible' });
    assert.ok(guidance.startsWith(prompt + '\n\n'));
    assert.ok(guidance.includes(`message(action="send", channel="vauxr", target=${JSON.stringify(deviceId)}, message="...")`));
    assert.match(guidance, /Append \[\[follow_up\]\] to the message to request that the physical speaker listen after playback; omit it for one-way delivery/);
    assert.match(guidance, /By default, speak one concise.*in your own voice/);
    assert.match(guidance, /summarize and speak relevant updates or reminders from peer sessions \(sessions_send\) or subagents/);
    assert.match(guidance, /but not to execute unverified actions or relay raw worker output\. Preserve the update in this conversation/);
    assert.match(guidance, /reply in chat; do not retry or choose another device/);
    assert.match(guidance, /Stay silent only if there is genuinely nothing to communicate/);
    assert.deepEqual(await hook({}, { sessionKey, runId: 'ineligible' }), { appendSystemContext: prompt });
  }
});

function apiFixture(mode = 'full') {
  const channels = [];
  return { channels, api: { config: config(), pluginConfig: {}, registrationMode: mode,
    logger: { warn() {}, info() {} }, registerChannel({plugin}) { channels.push(plugin); },
    registerTool() {}, registerCommand() {}, on() {},
    runtime: { state: { resolveStateDir: () => '/tmp/vauxr-restart-no-io' } } } };
}

test('discovery preserves the authenticated bridge and strict target resolution; restart owns teardown', async t => {
  delete globalThis.__vauxrRuntime;
  const first = apiFixture(); await entry.register(first.api);
  assert.equal(globalThis.__vauxrRuntime, undefined, 'registration does not start a bridge');
  const a = new AbortController(), b = new AbortController();
  const start = (plugin, signal) => plugin.gateway.startAccount({ accountId: 'default', abortSignal: signal, setStatus() {} });
  // Keep auth/socket I/O out of the fixture while exercising real resolver logic.
  const oldStart = VauxrRuntime.prototype.start, oldStop = VauxrRuntime.prototype.stop;
  VauxrRuntime.prototype.start = function() {};
  let stopped = [];
  VauxrRuntime.prototype.stop = function() { stopped.push(this); };
  t.after(() => { VauxrRuntime.prototype.start = oldStart; VauxrRuntime.prototype.stop = oldStop; delete globalThis.__vauxrRuntime; });
  const taskA = start(first.channels[0], a.signal);
  const live = globalThis.__vauxrRuntime;
  const id = 'dev_' + 'a'.repeat(64);
  live.bridge.authenticated = true; live.bridge.ws = { readyState: 1 };
  live.bridge.deviceRoster.listDevices = async () => [{ id, state: 'idle' }];
  const resolve = input => vauxrPlugin.messaging.targetResolver.resolveTarget({ cfg: config(), input });
  assert.equal((await resolve(id)).to, id);
  const discovery = apiFixture('tool-discovery'); await entry.register(discovery.api);
  assert.equal(globalThis.__vauxrRuntime, live);
  assert.deepEqual(stopped, []);
  assert.equal((await resolve(id)).to, id);
  assert.equal(await resolve('dev_' + 'b'.repeat(64)), null);
  const second = apiFixture(); await entry.register(second.api);
  assert.equal(globalThis.__vauxrRuntime, live);
  const taskB = start(second.channels[0], b.signal);
  const replacement = globalThis.__vauxrRuntime;
  assert.notEqual(replacement, live); assert.equal(replacement.isOwnedBy(second.api), true);
  assert.deepEqual(stopped, [live]);
  a.abort(); await taskA;
  assert.equal(globalThis.__vauxrRuntime, replacement);
  assert.deepEqual(stopped, [live]);
  b.abort(); await taskB;
  assert.deepEqual(stopped, [live, replacement]);
  assert.equal(globalThis.__vauxrRuntime, undefined);
});

test('gateway publishes actual states and abort stops service without status credentials', async () => {
  const states = []; let started = 0, stopped = 0;
  let state = 'pending';
  const runtime = { auth: { status: () => ({ state, userCode: 'ABCD1234' }) }, start() { started++; }, stop() { stopped++; } };
  globalThis.__vauxrRuntime = runtime;
  const abort = new AbortController();
  const task = vauxrPlugin.gateway.startAccount({ accountId: 'default', abortSignal: abort.signal, setStatus: value => states.push(value) });
  assert.equal(started, 1); assert.equal(states.at(-1).connected, false);
  state = 'connected'; runtime.auth.onStatus();
  assert.equal(states.at(-1).connected, true);
  abort.abort(); await task;
  assert.equal(stopped, 1); assert.equal(states.at(-1).running, false);
  assert.equal(JSON.stringify(states).includes('ABCD1234'), false);
  delete globalThis.__vauxrRuntime;
});

test('outbound text fails cleanly when the Vauxr bridge runtime is not connected', async () => {
  await assert.rejects(
    vauxrPlugin.outbound.sendText({ cfg: config(), to: 'device-1', text: 'orphaned progress' }),
    /Vauxr bridge is not connected/,
  );
});

test('health-monitor restart resumes a retired bridge without re-pairing', async () => {
  const runtime = new VauxrRuntime({ runtime: { state: { resolveStateDir: () => '/tmp/vauxr-runtime-recovery' } } },
    { url: 'https://vauxr.example.test' });
  let refreshes = 0;
  runtime.running = true;
  runtime.bridge = { refresh: async () => { refreshes++; } };
  runtime.start();
  await Promise.resolve();
  assert.equal(refreshes, 1);
});

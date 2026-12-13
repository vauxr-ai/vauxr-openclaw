import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { VauxrBridge } from '../dist/src/bridge.js';
import { vauxrPlugin } from '../dist/src/channel.js';

const online = 'dev_' + 'a'.repeat(64);
const offline = 'dev_' + 'b'.repeat(64);
const unknown = 'dev_' + 'c'.repeat(64);
const canonical = id => 'agent:nova:vauxr:' + id;
const hostResolver = process.env.VAUXR_TEST_HOST_TARGET_RESOLVER;

function fixture(t) {
  const cfg = { channels: { vauxr: { url: 'http://localhost:1', targetAgent: 'nova' } } };
  const bridge = new VauxrBridge({ config: cfg }, cfg.channels.vauxr, {});
  bridge.authenticated = true;
  bridge.ws = { readyState: 1 };
  let calls = 0;
  bridge.deviceRoster.listDevices = async () => {
    calls++;
    return [{ id: online, state: 'idle' }, { id: offline, state: 'offline' }];
  };
  globalThis.__vauxrRuntime = bridge;
  t.after(() => { delete globalThis.__vauxrRuntime; });
  return { bridge, cfg, calls: () => calls };
}

test('strict Vauxr target adapter checks exact online device and never aliases or guesses', async t => {
  const { bridge, cfg, calls } = fixture(t);
  const resolve = (input, extra) => vauxrPlugin.messaging.targetResolver.resolveTarget({ cfg, input, normalized: input, ...extra });
  for (const input of ['speaker', '@' + online, 'user:' + online, online.toUpperCase(), online + 'x', 'agent:other:vauxr:' + online, canonical(online) + ':extra', '']) {
    assert.equal(await resolve(input), null);
  }
  assert.equal(await resolve(online, { accountId: 'other' }), null);
  assert.equal(await resolve(online, { preferredKind: 'group' }), null);
  assert.equal(calls(), 0);
  assert.deepEqual(await resolve(online), { to: online, kind: 'user', source: 'normalized' });
  assert.deepEqual(await resolve(canonical(online)), { to: online, kind: 'user', source: 'normalized' });
  assert.equal(await resolve(canonical(offline)), null);
  assert.equal(await resolve(canonical(unknown)), null);
  assert.equal(await resolve(offline), null);
  assert.equal(await resolve(unknown), null);
  bridge.deviceRoster.listDevices = async () => { bridge.ws = { readyState: 1 }; return [{ id: online, state: 'idle' }]; };
  assert.equal(await resolve(online), null, 'a snapshot from a retired socket grants no target');
  bridge.authenticated = false;
  assert.equal(await resolve(online), null);
});

test('installed host strict message target resolver accepts exact live ID and rejects misses', {
  skip: !hostResolver && 'Set VAUXR_TEST_HOST_TARGET_RESOLVER to the installed target-resolver bundle',
}, async t => {
  const { cfg } = fixture(t);
  const src = await readFile(hostResolver, 'utf8');
  const exportName = /\bresolveChannelTarget as (\w+)/.exec(src)?.[1];
  assert.ok(exportName, 'could not identify the installed host resolver export');
  const { [exportName]: resolveChannelTarget } = await import(pathToFileURL(hostResolver).href);
  const resolve = input => resolveChannelTarget({ cfg, channel: 'vauxr', input, accountId: 'default', plugin: vauxrPlugin });
  const before = await resolveChannelTarget({ cfg, channel: 'vauxr', input: canonical(online),
    accountId: 'default', plugin: { ...vauxrPlugin, messaging: undefined } });
  assert.equal(before.ok, false, 'reproduce the pre-outbound failure before wiring the plugin resolver');
  const result = await resolve(canonical(online));
  assert.equal(result.ok, true);
  assert.equal(result.target.to, online);
  assert.equal(result.target.resolutionSource, 'plugin');
  for (const target of [offline, unknown, canonical(offline), canonical(unknown), 'agent:other:vauxr:' + online, canonical(online) + ':extra', '@' + online, online.toUpperCase(), 'Kitchen']) {
    assert.equal((await resolve(target)).ok, false, target);
  }
});

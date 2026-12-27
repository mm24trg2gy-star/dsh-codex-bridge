import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installHost, rpcFetchHandler } from '../src/host.js';

const owner = { principal: { kind: 'owner' } };
const endpoints = ['setup-get', 'setup-start', 'setup-cancel'];

function fixture(t, { finishDispose, isRunning = () => false } = {}) {
  const calls = [];
  const routes = new Map();
  const listeners = new Map();
  let state = { phase: 'idle', busy: false, action: null, message: '', health: null, errorCode: null };
  let disposedSetup = 0;
  let disposedBridge = 0;
  const setupService = {
    get() { calls.push(['get']); return { ...state }; },
    start({ action }) {
      calls.push(['start', action]);
      if (state.busy) throw new Error('已有 Codex 安装或登录任务正在运行');
      state = { ...state, phase: action === 'install' ? 'installing' : 'logging_in', busy: true, action };
      return { ...state };
    },
    cancel() { calls.push(['cancel']); state = { ...state, phase: 'cancelled', busy: false }; return { ...state }; },
    dispose() { disposedSetup++; state = { ...state, busy: false }; return finishDispose?.(); },
  };
  const service = {
    isRunning,
    get() { throw new Error('Setup must not read session state'); },
    configure() { throw new Error('Setup must not enable sessions'); },
    dispose() { disposedBridge++; },
  };
  const ctx = {
    agents: { list: () => [], get() { throw new Error('Setup must not access an agent'); } },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    on(name, callback) { listeners.set(name, callback); return () => listeners.delete(name); },
    effect(callback) { callback(); },
  };
  const host = installHost(ctx, { service, setupService });
  const controller = new AbortController();
  const call = (endpoint, payload = {}, peer = owner) => host.handleRpc(endpoint, payload, controller.signal, peer);
  t.after(() => host.dispose());
  return { host, call, calls, routes, listeners, controller, disposed: () => ({ setup: disposedSetup, bridge: disposedBridge }) };
}

test('setup endpoints are owner-only and never touch session or agent state', async t => {
  const f = fixture(t);
  for (const endpoint of endpoints) {
    assert.ok(f.routes.has('/api/codex-bridge/' + endpoint));
    assert.deepEqual(f.routes.get('/api/codex-bridge/' + endpoint).methods, ['POST']);
    for (const peer of [undefined, { principal: { kind: 'agent' } }]) {
      const result = await f.host.handleRpc(endpoint, { action: 'install' }, f.controller.signal, peer);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'codex-bridge/forbidden');
    }
  }
  assert.deepEqual(f.calls, []);
  assert.equal((await f.call('setup-get')).value.phase, 'idle');
  assert.equal((await f.call('setup-start', { action: 'install' })).value.phase, 'installing');
  assert.equal((await f.call('setup-cancel')).value.phase, 'cancelled');
  assert.equal((await f.call('setup-start', { action: 'login' })).value.phase, 'logging_in');
  assert.deepEqual(f.calls, [['get'], ['start', 'install'], ['cancel'], ['start', 'login']]);
});

test('setup validates exact actions and forbids arbitrary commands, URLs, paths and session IDs', async t => {
  const f = fixture(t);
  for (const payload of [null, [], 'install', {}, { action: 'remove' }, { action: ['install'] },
    { action: 'install', command: 'untrusted' }, { action: 'install', url: 'https://example.invalid' },
    { action: 'login', path: 'C:\\untrusted.exe' }, { action: 'install', sessionId: 'unrelated' }]) {
    const result = await f.call('setup-start', payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.deepEqual(result.error.details, {});
  }
  for (const endpoint of ['setup-get', 'setup-cancel']) {
    assert.equal((await f.call(endpoint, { action: 'install' })).ok, false);
    assert.equal((await f.call(endpoint, { sessionId: 'unrelated' })).ok, false);
  }
  assert.deepEqual(f.calls, []);
});

test('environment checks and proxy sync remain owner-only fixed actions', async t => {
  const f = fixture(t);
  for (const action of ['check', 'proxy']) {
    assert.equal((await f.call('setup-start', { action }, { principal: { kind: 'agent' } })).ok, false);
    assert.equal((await f.call('setup-start', { action, command: 'injected' })).ok, false);
    assert.equal((await f.call('setup-start', { action })).ok, true);
    await f.call('setup-cancel');
  }
  assert.deepEqual(f.calls.filter(([name]) => name === 'start'), [['start', 'check'], ['start', 'proxy']]);
});

test('setup starts immediately and keeps running after its request signal is aborted', async t => {
  const f = fixture(t);
  const started = await f.call('setup-start', { action: 'install' });
  assert.equal(started.value.busy, true);
  f.controller.abort();
  assert.equal((await f.call('setup-get')).value.busy, true);
  assert.equal(f.calls.some(([action]) => action === 'cancel'), false);
  const cancelled = await f.call('setup-cancel');
  assert.equal(cancelled.value.busy, false);
  const again = await f.call('setup-start', { action: 'login' });
  assert.equal(again.ok, false);
  assert.match(again.error.message, /已取消/);
  assert.deepEqual(f.calls, [['start', 'install'], ['get'], ['cancel']]);
});

test('duplicate setup action errors are propagated without cancelling the existing job', async t => {
  const f = fixture(t);
  await f.call('setup-start', { action: 'install' });
  const duplicate = await f.call('setup-start', { action: 'login' });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error.message, /正在运行/);
  const state = (await f.call('setup-get')).value;
  assert.equal(state.phase, 'installing');
  assert.equal(state.action, 'install');
});

test('setup refuses to alter the CLI while any session consultation is running', async t => {
  let running = true;
  const f = fixture(t, { isRunning: () => running });
  for (const action of ['install', 'login']) {
    const result = await f.call('setup-start', { action });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /仍有会话正在调用/);
  }
  assert.deepEqual(f.calls, [], 'an active consultation is never cancelled or interrupted');
  running = false;
  assert.equal((await f.call('setup-start', { action: 'install' })).value.busy, true);
});

test('unload unregisters setup routes immediately and awaits setup process cancellation', async t => {
  let finish;
  const f = fixture(t, { finishDispose: () => new Promise(resolve => { finish = resolve; }) });
  await f.call('setup-start', { action: 'install' });
  let completed = false;
  const stopping = f.host.dispose().then(() => { completed = true; });
  assert.equal(f.routes.size, 0);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.disposed(), { setup: 1, bridge: 1 });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal((await f.call('setup-get')).ok, false);
  finish();
  await stopping;
  assert.equal(completed, true);
  await f.host.dispose();
  assert.deepEqual(f.disposed(), { setup: 1, bridge: 1 });
});

test('setup POST routes enforce RPC envelope and body validation before starting processes', async t => {
  const f = fixture(t);
  const handler = f.routes.get('/api/codex-bridge/setup-start').fetch;
  const make = (payload, extra = {}) => new Request('http://localhost/api/codex-bridge/setup-start', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'setup-test', method: 'codex-bridge/setup-start', payload, ...extra }),
  });
  assert.equal((await handler(make({ action: 'install' }, { method: 'other/install' }))).status, 400);
  assert.equal((await handler(make({ action: 'install' }, { rpcId: '' }))).status, 400);
  const injected = await handler(make({ action: 'install', command: 'untrusted' }));
  assert.equal((await injected.json()).result.ok, false);
  assert.deepEqual(f.calls, []);
  const response = await handler(make({ action: 'install' }));
  const envelope = await response.json();
  assert.equal(envelope.type, 'server-response');
  assert.equal(envelope.rpcId, 'setup-test');
  assert.equal(envelope.result.ok, true);
  assert.equal(envelope.result.value.phase, 'installing');
  assert.throws(() => rpcFetchHandler('setup-shell', () => {}), /未知/);
});

const runtimeRoot = process.env.DSH_RUNTIME_ROOT || 'E:\\deepseek_harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai';
const canRun = existsSync(join(runtimeRoot, 'dsh-client-connection', 'lib', 'index.js'));
if (process.env.DSH_RUNTIME_ROOT) assert.ok(canRun, 'DSH_RUNTIME_ROOT must contain the installed Connection runtime');
test('installed Connection rejects non-owner setup requests before the process service', {
  skip: !canRun,
}, async t => {
  const runtimeImport = name => import(pathToFileURL(join(runtimeRoot, name, 'lib', 'index.js')).href);
  const { Context, Service } = await runtimeImport('cordis');
  const { ConnectionAuthentication, HostConnectionService } = await runtimeImport('dsh-client-connection');
  const ctx = new Context();
  class Connection extends HostConnectionService {
    static inject = ['connection:authentication'];
    constructor(context) { super(context, []); }
  }
  class Agents extends Service {
    constructor(context) { super(context, 'agents'); }
    list() { return []; }
  }
  let host;
  t.after(async () => { await host?.dispose(); await ctx.fiber.dispose(); });
  await ctx.plugin(ConnectionAuthentication);
  await ctx.plugin(Connection);
  await ctx.plugin(Agents);
  const calls = [];
  host = installHost(ctx, {
    service: { dispose() {}, isRunning: () => false },
    setupService: {
      get() { calls.push('get'); return { phase: 'idle' }; },
      start({ action }) { calls.push(action); return { phase: 'installing' }; },
      cancel() { calls.push('cancel'); return { phase: 'cancelled' }; },
      dispose() {},
    },
  });
  const api = ctx.connection.createSharedFetchHandler('/api');
  const request = (endpoint, payload) => new Request(`http://localhost/api/codex-bridge/${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'real-setup', method: 'codex-bridge/' + endpoint, payload }),
  });
  for (const endpoint of endpoints) {
    const response = await api.fetch(request(endpoint, endpoint === 'setup-start' ? { action: 'install' } : {}), { principal: { kind: 'agent' } });
    assert.equal(response.status, 403);
  }
  assert.deepEqual(calls, []);
  const admitted = await api.fetch(request('setup-start', { action: 'install' }), owner);
  assert.equal(admitted.status, 200);
  assert.equal((await admitted.json()).result.value.phase, 'installing');
  assert.deepEqual(calls, ['install']);
  await host.dispose();
  assert.equal((await api.fetch(request('setup-get', {}), owner)).status, 404);
});

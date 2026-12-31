import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { BridgeService } from '../src/bridge-service.js';
import { historyFor, installHost, readCodexModels, rpcFetchHandler } from '../src/host.js';

const owner = { principal: { kind: 'owner' } };
const output = { answer: 'Review complete', decision: 'proceed', nextSteps: ['Run tests'], checks: ['Check results'] };

function fixture(t, customRunner, listModels, getQuota) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-codex-host-test-'));
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  const calls = [];
  const runner = async args => { calls.push(args); return customRunner ? customRunner(args) : output; };
  const service = new BridgeService({ stateDir: join(directory, 'state'), runner });
  const agents = new Map();
  const listeners = new Map();
  const tools = new Map();
  const prompts = new Map();
  let messageNumber = 0;
  const routes = new Map();
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    workingDirectory: { get: () => workspace },
    connection: { fetch: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    logger: { warn() {} },
    on(event, callback) {
      const handlers = listeners.get(event) ?? new Set();
      listeners.set(event, handlers);
      handlers.add(callback);
      return () => handlers.delete(callback);
    },
    effect(callback) { callback(); return () => {}; },
  };
  const makeAgent = id => {
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix the issue' }] }];
    const injected = [];
    const session = { id, deriveMessages: () => messages };
    const agent = { id, session, injected, inject: message => injected.push(message) };
    agents.set(id, agent);
    return agent;
  };
  const first = makeAgent('session-one');
  const second = makeAgent('session-two');
  const host = installHost(ctx, {
    service, listModels, getQuota, defineTool: definition => definition,
    createUserMessage: message => ({ ...message, role: 'user', id: 'message-' + ++messageNumber }),
    healthCheck: async () => ({ available: true, authenticated: true, version: 'test', message: 'OK' }),
    createScope: (_ctx, agent) => ({
      ctx: {
        tools: { register: tool => { tools.set(agent.id, tool); return () => tools.delete(agent.id); } },
        systemPrompt: { section: section => { prompts.set(agent.id, section); return () => prompts.delete(agent.id); } },
      },
      dispose: async () => {},
    }),
  });
  const signal = new AbortController().signal;
  const call = (endpoint, payload = {}, peer = owner) => host.handleRpc(endpoint, payload, signal, peer);
  const enable = async (id = first.id, settings = {}) => {
    const result = await call('configure', { sessionId: id, settings: { enabled: true, ...settings } });
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const preStep = (agent = first, turn = 1, messages = first.session.deriveMessages()) =>
    [...listeners.get('agent/pre-step')][0]({ agent, turn, step: 1, signal }, async () => ({ kind: 'enter', messages, startsRequestSeries: true }));
  const stop = (agent = first, turn = 1) => [...listeners.get('agent/turn-stopping')][0]({ agent, turn, signal });
  t.after(async () => {
    await host.dispose();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('dsh-codex-host-test-'));
    rmSync(target, { recursive: true, force: true });
  });
  return { host, ctx, service, calls, first, second, agents, listeners, tools, prompts, routes, call, enable, preStep, stop, workspace, signal };
}

test('quota is owner-only and rejects arbitrary arguments', async t => {
  let calls = 0;
  const f = fixture(t, undefined, undefined, async () => ++calls);
  assert.equal((await f.call('quota', {}, { principal: { kind: 'agent' } })).ok, false);
  assert.equal((await f.call('quota', { cwd: '.' })).ok, false);
  assert.deepEqual(await f.call('quota'), { ok: true, value: 1 });
});

test('models RPC is owner-only and exposes only visible, bounded picker fields', async t => {
  let invocation;
  const model = { slug: 'example', display_name: 'Example', visibility: 'list', instructions: 'private',
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'high' }, null, { effort: 'future' }, { effort: '--bad arg' }] };
  const f = fixture(t, undefined, signal => readCodexModels(signal, {
    resolveCommand: async () => ({ file: 'verified', args: [] }),
    execute: async (...args) => {
      invocation = args;
      return { stdout: JSON.stringify({ models: [null, model, model, { ...model, slug: '--bad' }, { ...model, slug: 'other', visibility: 'hide' }] }) };
    },
  }));
  assert.ok(f.routes.has('/api/codex-bridge/models'));
  assert.equal((await f.call('models', {}, { principal: { kind: 'agent' } })).ok, false);
  assert.equal((await f.call('models', { executable: 'other' })).ok, false);
  assert.equal(invocation, undefined);
  assert.deepEqual(await f.call('models'), { ok: true, value: [{ slug: 'example', displayName: 'Example', levels: ['high', 'future'] }] });
  const [file, args, options] = invocation;
  assert.equal(file, 'verified');
  assert.deepEqual(args, ['debug', 'models']);
  assert.equal(options.shell, false);
  assert.ok(options.timeout > 0 && options.maxBuffer <= 4 * 1024 * 1024);
  assert.equal(f.calls.length, 0);
});

test('catalog failure leaves session RPC usable and never exposes CLI diagnostics', async t => {
  const resolveCommand = async () => ({ file: 'verified', args: [] });
  for (const stdout of ['invalid', 'null', '{}', '{"models":false}', '{"models":[{}]}']) {
    assert.deepEqual(await readCodexModels(undefined, { resolveCommand, execute: async () => ({ stdout }) }), []);
  }
  const fail = async () => { throw new Error('private diagnostics'); };
  assert.deepEqual(await readCodexModels(undefined, { resolveCommand: fail }), []);
  const f = fixture(t, undefined, signal => readCodexModels(signal, { resolveCommand, execute: fail }));
  assert.deepEqual(await f.call('models'), { ok: true, value: [] });
  assert.equal((await f.call('get', { sessionId: f.first.id })).ok, true);
});

test('default off; owner controls and execution directories are enforced', async t => {
  const f = fixture(t);
  assert.equal(f.tools.size, 0);
  assert.equal((await f.call('get', { sessionId: f.first.id })).value.settings.enabled, false);
  assert.equal((await f.call('get', { sessionId: f.first.id }, { principal: { kind: 'agent' } })).ok, false);
  assert.equal((await f.call('run', { sessionId: f.first.id, kind: 'review', question: 'Review', cwd: 'C:\\' })).ok, false);
  await f.enable('not-yet-live');
  assert.equal((await f.call('get', { sessionId: 'not-yet-live' })).value.settings.enabled, true);
  assert.equal((await f.call('run', { sessionId: 'not-yet-live', kind: 'review', question: 'Review' })).ok, false);
  assert.equal(f.calls.length, 0);
});

test('tool registration is per enabled session and inherited tools cannot execute', async t => {
  const f = fixture(t);
  await f.enable();
  assert.deepEqual([...f.tools.keys()], [f.first.id]);
  const tool = f.tools.get(f.first.id);
  await assert.rejects(tool.execute({ kind: 'review', question: 'Review' }, { agent: f.second, signal: f.signal }), /子会话/);
  const result = await tool.execute({ kind: 'review', question: 'Review' }, { agent: f.first, signal: f.signal });
  assert.match(result, /Review complete/);
  await f.call('configure', { sessionId: f.first.id, settings: { enabled: false } });
  assert.equal(f.tools.size, 0);
  assert.equal(f.prompts.size, 0);
  assert.equal(f.routes.size, 10, 'disabling one session preserves the management and setup routes');
  await assert.rejects(tool.execute({ kind: 'review', question: 'Review' }, { agent: f.first, signal: f.signal }), /仅授权/);
});

test('automatic plan and final review run once per turn without recursive review', async t => {
  const f = fixture(t);
  await f.enable();
  const planned = await f.preStep();
  assert.equal(planned.startsRequestSeries, true);
  assert.equal(planned.messages.length, 2);
  await f.preStep();
  await f.stop();
  await f.stop();
  assert.equal(f.calls.length, 2);
  assert.equal(f.first.injected.length, 1);
  await f.preStep(f.second);
  await f.stop(f.second);
  assert.equal(f.calls.length, 2);
  await f.preStep(f.first, 2);
  assert.equal(f.calls.length, 3);
});

test('manual mode never invokes automatic hooks and UI run does not wake the agent', async t => {
  const f = fixture(t);
  await f.enable(f.first.id, { mode: 'manual' });
  await f.preStep();
  await f.stop();
  assert.equal(f.calls.length, 0);
  const response = await f.call('run', { sessionId: f.first.id, kind: 'review', question: 'Review current work' });
  assert.equal(response.ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.service.get(f.first.id).lastResult.answer, output.answer);
  assert.equal(f.first.injected.length, 0);
});

test('vision is session-scoped, uses only new user attachments, and avoids repeated calls', async t => {
  const f = fixture(t);
  f.ctx.attachments = { imageHostPath: ref => join(f.workspace, ref.attachmentId + '.png') };
  const image = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '图片里是什么？' }, { type: 'image', attachment: { attachmentId: 'image1' } }] };
  await f.enable(f.first.id, { autoVision: true, mode: 'manual' });
  await f.preStep(f.first, 1, [{ role: 'user', content: [{ type: 'text', text: '无图' }] }]);
  await f.preStep(f.second, 1, [image]);
  assert.equal(f.calls.length, 0);
  const decision = await f.preStep(f.first, 1, [image]);
  assert.deepEqual(f.calls[0].images, [join(f.workspace, 'image1.png')]);
  assert.match(decision.messages.at(-1).content[0].text, /Codex 图片识别结果/);
  await f.preStep(f.first, 1, [image]);
  assert.equal(f.calls.length, 1);
  await f.preStep(f.first, 2, [{ ...image, source: { kind: 'codex-bridge' } }]);
  assert.equal(f.calls.length, 1);
});

test('vision quota and missing attachment failures are explicit', async t => {
  const f = fixture(t);
  const image = id => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: id } }] });
  await f.enable(f.first.id, { autoVision: true, mode: 'manual', maxCallsPerTurn: 1 });
  let decision = await f.preStep(f.first, 1, [image('missing')]);
  assert.match(decision.messages.at(-1).content[0].text, /自动识图失败.*无法读取图片/);
  f.ctx.attachments = { imageHostPath: ref => join(f.workspace, ref.attachmentId) };
  await f.preStep(f.first, 1, [image('one')]);
  decision = await f.preStep(f.first, 1, [image('two')]);
  assert.equal(f.calls.length, 1);
  assert.match(decision.messages.at(-1).content[0].text, /自动识图失败.*已达上限/);
});

test('disabled/re-enabled session discards a late automatic result', async t => {
  let finish;
  const f = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  await f.enable();
  const reviewing = f.stop();
  assert.equal(f.calls.length, 1);
  await f.call('configure', { sessionId: f.first.id, settings: { enabled: false } });
  await f.enable();
  finish(output);
  await reviewing;
  assert.equal(f.first.injected.length, 0);
  assert.equal(f.service.get(f.first.id).lastResult, null);
});

test('advisor failure becomes explicit context and does not stop the main agent', async t => {
  const f = fixture(t, () => { throw new Error('Provider unavailable'); });
  await f.enable();
  const decision = await f.preStep();
  assert.equal(decision.kind, 'enter');
  assert.match(decision.messages.at(-1).content[0].text, /顾问调用未成功/);
  await f.stop();
  assert.match(f.first.injected[0].content[0].text, /没有有效顾问结论/);
});

test('cancellation aborts the child request and never cancels DeepSeek', async t => {
  let childSignal;
  const f = fixture(t, ({ signal }) => new Promise((_resolve, reject) => {
    childSignal = signal;
    signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
  }));
  await f.enable();
  const reviewing = f.stop();
  const response = await f.call('cancel', { sessionId: f.first.id });
  assert.equal(response.ok, true);
  await reviewing;
  assert.equal(childSignal.aborted, true);
  assert.equal(f.first.injected.length, 0);
});

test('history excludes hidden prompts, reasoning, and plugin contexts', () => {
  const agent = { session: { deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM SECRET' }] },
    { role: 'developer', content: [{ type: 'text', text: 'DEVELOPER SECRET' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'REASONING SECRET' }, { type: 'text', text: 'Visible response' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'INTERNAL SECRET' }] },
    { role: 'tool', content: [{ type: 'text', text: 'Tests passed' }] },
  ] } };
  const history = historyFor(agent, [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Latest request' }] }]);
  assert.doesNotMatch(history, /SECRET/);
  assert.match(history, /Visible response/);
  assert.match(history, /Tests passed/);
  assert.match(history, /Latest request/);
});

test('unload removes RPC, tools, prompts, and all hook listeners synchronously', async t => {
  const f = fixture(t);
  await f.enable();
  const disposing = f.host.dispose();
  assert.equal(f.tools.size, 0);
  assert.equal(f.prompts.size, 0);
  assert.equal(f.routes.size, 0);
  assert.equal([...f.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0), 0);
  await disposing;
});

test('desktop exact routes accept only their own validated RPC envelopes', async () => {
  const calls = [];
  const handler = rpcFetchHandler('get', async (...args) => { calls.push(args); return { ok: true, value: { enabled: false } }; });
  const make = (changes = {}, method = 'POST', path = '/api/codex-bridge/get') => new Request('http://localhost' + path, {
    method, headers: { 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify({ type: 'client-request', rpcId: 'test-rpc', method: 'codex-bridge/get', payload: { sessionId: 'test' }, ...changes }) }),
  });
  const good = await handler(make());
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), { type: 'server-response', rpcId: 'test-rpc', result: { ok: true, value: { enabled: false } } });
  assert.equal((await handler(make({}, 'GET'))).status, 405);
  assert.equal((await handler(make({ rpcId: 7 }))).status, 400);
  assert.equal((await handler(make({ rpcId: '' }))).status, 400);
  assert.equal((await handler(make({ method: 'codex-bridge/run' }))).status, 400);
  assert.equal((await handler(make({ method: 'other/get' }))).status, 400);
  assert.equal((await handler(make({}, 'POST', '/codex-bridge/get'))).status, 404);
  assert.equal(calls.length, 1);
});

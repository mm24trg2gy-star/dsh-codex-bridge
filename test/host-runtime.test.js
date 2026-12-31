import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { BridgeService } from '../src/bridge-service.js';
import { inspectEnvironment, isSupportedDshVersion } from '../src/environment-check.js';
import { apply, inject, installHost } from '../src/host.js';
import manifest from '../package.json' with { type: 'json' };

// Optional local integration tier. No model provider is mounted or called.
const runtimeRoot = process.env.DSH_RUNTIME_ROOT || 'E:\\deepseek_harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai';
const canRun = existsSync(join(runtimeRoot, 'cordis', 'lib', 'index.js'));
if (process.env.DSH_RUNTIME_ROOT) assert.ok(canRun, 'DSH_RUNTIME_ROOT must contain the installed Cordis runtime');
const runtimeImport = name => import(pathToFileURL(join(runtimeRoot, name, 'lib', 'index.js')).href);

test('installed DSH admits the profile bundle without exemptions and agrees with environment checks', { skip: !canRun }, async t => {
  const { evaluatePluginCompatibility, getDshRuntimeVersion, loadProfileDirectory, composeEntries } = await runtimeImport('dsh-app-boot');
  assert.equal(evaluatePluginCompatibility(manifest), undefined, getDshRuntimeVersion());
  // engines.dsh takes precedence. Check the fallback peer ranges independently.
  const { engines, ...peersOnly } = manifest;
  const previous = { ...manifest, version: '0.7.0', engines: { ...engines, dsh: '=0.4.0-rc.1' } };
  assert.deepEqual(evaluatePluginCompatibility(previous, {}, '0.4.0-rc.2').requirements, { 'engines.dsh': '=0.4.0-rc.1' });
  for (const version of ['0.4.0-rc.0', '0.4.0-rc.1', '0.4.0-rc.1.1', '0.4.0-rc.2', '0.4.0-rc.2+build.42', '0.4.0-rc.3', '0.4.0', '0.4.1']) {
    for (const candidate of [manifest, peersOnly]) {
      assert.equal(evaluatePluginCompatibility(candidate, {}, version) === undefined, isSupportedDshVersion(version), version);
    }
  }

  const profile = mkdtempSync(join(tmpdir(), 'dsh-codex-profile-test-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const bundle = join(profile, 'node_modules', manifest.name);
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    private: true, dependencies: { [manifest.name]: manifest.version }, dsh: { profile: { bundles: [manifest.name] } },
  }));
  for (const file of ['package.json', 'cordis.patch.yml']) copyFileSync(new URL('../' + file, import.meta.url), join(bundle, file));
  const loaded = loadProfileDirectory('dsh', profile, resolve(runtimeRoot, '../../package.json'), { userLayer: false });
  assert.deepEqual(loaded.skippedBundles, []);
  assert.deepEqual(loaded.layers.map(layer => layer.packageName), [manifest.name]);
  const entries = composeEntries(loaded.layers.map(layer => layer.patches));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, manifest.name);
  assert.notEqual(entries[0].disabled, true);
});

test('installed Cordis, scopes, tools, agent loop and actual plugin apply', { skip: !canRun }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-codex-runtime-test-'));
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  const { Context, Service } = await runtimeImport('cordis');
  const scopeModule = await runtimeImport('dsh-scope');
  const toolModule = await runtimeImport('dsh-tools');
  const llmModule = await runtimeImport('dsh-llm');
  const agentModule = await runtimeImport('dsh-agent');
  const { ConnectionAuthentication, HostConnectionService } = await runtimeImport('dsh-client-connection');
  const ctx = new Context();
  class Connection extends HostConnectionService {
    static inject = ['connection:authentication'];
    constructor(context) {
      super(context, []);
    }
  }
  class WorkingDirectory extends Service {
    constructor(context) { super(context, 'workingDirectory'); }
    get(session) { return session.header.cwd; }
  }
  let ownedHost;
  t.after(async () => {
    await ownedHost?.dispose();
    await ctx.fiber.dispose();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('dsh-codex-runtime-test-'));
    rmSync(target, { recursive: true, force: true });
  });
  await ctx.plugin(ConnectionAuthentication);
  await ctx.plugin(Connection);
  await ctx.plugin(WorkingDirectory);
  const api = ctx.connection.createSharedFetchHandler('/api');
  const fetchRpc = (endpoint, payload, signal, peer) => api.fetch(new Request(`http://localhost/api/codex-bridge/${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ type: 'client-request', rpcId: 'integration-rpc', method: `codex-bridge/${endpoint}`, payload }),
  }), peer);
  const rpc = async (...args) => {
    const response = await fetchRpc(...args);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  for (const name of ['dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-session-store', 'dsh-session-data-persisted', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-agent-loop']) {
    const module = await runtimeImport(name);
    await ctx.plugin(module.default ?? module, {});
  }
  const parentHandle = await ctx.agents.create({ sessionId: 'runtime-parent', meta: { cwd: workspace } });
  const agent = parentHandle.agent;
  const childHandle = await ctx.agents.create({
    sessionId: 'runtime-child', meta: { cwd: workspace, parentSession: agent.id, origin: 'subagent', delegationDepth: 1 },
  });
  const child = childHandle.agent;
  assert.equal(child.session.header.parentSession, agent.id);
  assert.equal(child.session.header.origin, 'subagent');
  const signal = new AbortController().signal;
  const calls = [];
  const service = new BridgeService({ stateDir: join(directory, 'state'), runner: async args => {
    calls.push(args);
    return { answer: 'Real registry integration passed', decision: 'proceed', nextSteps: [], checks: [] };
  } });
  let quotaReads = 0;
  const quota = { windows: [{ minutes: 300, remaining: 0 }], points: null };
  const hostFiber = ctx.plugin({
    name: 'codex-bridge-test', inject,
    apply(pluginCtx) {
      ownedHost = installHost(pluginCtx, {
        service, createScope: scopeModule.createScope, defineTool: toolModule.defineTool,
        createUserMessage: llmModule.createUserMessage,
        getQuota: async () => { quotaReads++; return quota; },
      });
    },
  });
  await hostFiber;
  assert.equal((await fetchRpc('get', { sessionId: agent.id }, signal, { principal: { kind: 'other' } })).status, 403, 'the actual Connection rejects non-owner peers before the plugin callback');
  assert.equal((await fetchRpc('quota', {}, signal, { principal: { kind: 'agent' } })).status, 403);
  assert.equal(quotaReads, 0);
  assert.deepEqual(await rpc('quota', {}, signal, { principal: { kind: 'owner' } }), { ok: true, value: quota });
  assert.equal(quotaReads, 1);
  assert.equal(ctx.tools.get('consult_codex', agent), undefined);
  const configured = await rpc('configure', { sessionId: agent.id, settings: { enabled: true } }, signal, { principal: { kind: 'owner' } });
  assert.equal(configured.ok, true, JSON.stringify(configured));
  assert.ok(ctx.tools.get('consult_codex', agent));
  assert.equal(ctx.tools.get('consult_codex', child), undefined, 'runtime children start with independent tool scope');
  // A preset or another plugin can explicitly bind scope ancestry.
  scopeModule.bindScopeParent(child, agent);
  assert.ok(ctx.tools.get('consult_codex', child), 'explicit scope ancestry inherits the parent tool');
  const assembly = await ctx.systemPrompt.assemble(agentModule.assembleContextFor(agent, signal));
  assert.ok(assembly.sections.some(section => section.name === 'codex-bridge:advisor'));
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', name: 'consult_codex', id: 'integration-tool', arguments: JSON.stringify({ kind: 'review', question: 'Verify the registry' }) }], agent, signal });
  assert.equal(batch.results.length, 1);
  assert.equal(batch.results[0].callId, 'integration-tool');
  const toolResult = batch.results[0].result;
  assert.equal(toolResult.isError, false, JSON.stringify(toolResult));
  assert.match(toolResult.content[0].text, /Real registry integration passed/);
  const deniedBatch = await ctx.tools.execute({ calls: [{ type: 'tool-call', name: 'consult_codex', id: 'integration-child', arguments: JSON.stringify({ kind: 'review', question: 'Do not inherit permission' }) }], agent: child, signal });
  assert.equal(deniedBatch.results.length, 1);
  assert.equal(deniedBatch.results[0].callId, 'integration-child');
  const denied = deniedBatch.results[0].result;
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /子会话/);
  const user = llmModule.createUserMessage({ content: [{ type: 'text', text: 'Plan this task' }], source: { kind: 'user' } });
  const decision = await ctx.waterfall(scopeModule.scopeTarget(agent, agent), 'agent/pre-step', {
    agent, turn: 1, step: 1, signal, messages: [user], modelSelection: { provider: 'fixture', model: 'fixture' },
  }, async () => ({ kind: 'enter', messages: [user] }));
  assert.equal(decision.messages.length, 2);
  assert.equal(Object.isFrozen(decision.messages[1]), true);
  agent.inject(decision.messages[1]);
  assert.equal(agent.inbox.nextStep.length, 1, 'real inbox accepts the generated source and message schema');
  assert.equal(agent.status, 'idle', 'inject does not start an LLM request');
  await ctx.serial(scopeModule.scopeTarget(agent, agent), 'agent/turn-stopping', { agent, turn: 1, signal });
  assert.equal(agent.inbox.nextStep.length, 2);
  await ctx.serial(scopeModule.scopeTarget(agent, agent), 'agent/turn-stopping', { agent, turn: 1, signal });
  assert.equal(calls.length, 3, 'one explicit call, one plan, one review');
  await hostFiber.dispose();
  assert.equal(ctx.tools.get('consult_codex', agent), undefined);
  assert.equal((await fetchRpc('get', { sessionId: agent.id }, signal, { principal: { kind: 'owner' } })).status, 404);

  // Resolve only the plugin's bare DSH imports against the installed distribution.
  // This tests its exported apply() without installing test-only dependencies.
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (['@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-agent'].includes(specifier)) {
      return { url: pathToFileURL(join(runtimeRoot, specifier.split('/')[1], 'lib', 'index.js')).href, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  const previousHome = process.env.DSH_HOME;
  let actualFiber;
  try {
    process.env.DSH_HOME = join(directory, 'dsh-home');
    const report = await inspectEnvironment({ platform: 'win32', probe: async () => ({}) });
    const harness = report.checks.find(row => row.id === 'harness');
    assert.equal(harness.status, 'ok', harness.detail);
    assert.ok(harness.detail.startsWith((await runtimeImport('dsh-app-boot')).getDshRuntimeVersion() + '；'));
    actualFiber = ctx.plugin({ name: 'codex-bridge-actual-apply', inject, apply });
    await actualFiber;
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    hooks.deregister();
  }
  const actualEnabled = await rpc('configure', { sessionId: agent.id, settings: { enabled: true, mode: 'manual' } }, signal, { principal: { kind: 'owner' } });
  assert.equal(actualEnabled.ok, true, JSON.stringify(actualEnabled));
  assert.ok(ctx.tools.get('consult_codex', agent));
  await actualFiber.dispose();
  assert.equal(ctx.tools.get('consult_codex', agent), undefined);
  assert.equal((await fetchRpc('get', { sessionId: agent.id }, signal, { principal: { kind: 'owner' } })).status, 404);
  await childHandle.dispose();
  await parentHandle.dispose();
});

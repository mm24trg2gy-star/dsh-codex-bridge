import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BridgeService, normalizeSettings, sessionKey } from '../src/bridge-service.js';

const answer = () => ({ answer: '已检查，需要添加验证。', decision: 'revise', nextSteps: ['补充验证'], checks: ['测试通过'] });
function setup(t, runner = async () => answer(), beforeRequest) {
  const base = mkdtempSync(path.join(tmpdir(), 'dsh-bridge-test-'));
  const workspace = path.join(base, 'project');
  mkdirSync(workspace);
  const stateDir = path.join(base, 'state');
  const service = new BridgeService({ stateDir, runner, beforeRequest });
  t.after(() => { service.dispose(); rmSync(base, { recursive: true, force: true }); });
  return { base, workspace, stateDir, service };
}
const request = (service, workspace, extra = {}) => service.request({ sessionId: 'a', workspace, kind: 'plan', question: '检查项目', ...extra });

test('setup guard rejects every session before side effects or turn budget are consumed', async t => {
  let busy = true;
  let calls = 0;
  const { service, workspace } = setup(t, async () => { calls++; return answer(); }, () => {
    if (busy) throw new Error('setup busy');
  });
  for (const id of ['a', 'b']) service.configure(id, { enabled: true, maxCallsPerTurn: 1 });
  for (const id of ['a', 'b']) await assert.rejects(request(service, workspace, { sessionId: id, turnId: 1 }), /setup busy/);
  assert.equal(calls, 0);
  assert.equal(service.isRunning(), false);
  assert.deepEqual(readdirSync(workspace), []);
  busy = false;
  await request(service, workspace, { turnId: 1 });
  assert.equal(calls, 1, 'blocked setup requests did not consume the one-call turn budget');
});

test('global running status remains true until cancelled consultation has settled', async t => {
  let finish;
  const { service, workspace } = setup(t, () => new Promise(resolve => { finish = resolve; }));
  service.configure('a', { enabled: true });
  const pending = request(service, workspace);
  assert.equal(service.isRunning(), true, 'running is published before request yields');
  service.cancel('a');
  assert.equal(service.isRunning(), true, 'cancellation does not release the setup exclusion early');
  finish(answer());
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(service.isRunning(), false);
});

test('reasoning effort is strictly validated, persisted per session and passed to the runner', async t => {
  assert.equal(normalizeSettings({}).reasoningEffort, '');
  for (const reasoningEffort of ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.equal(normalizeSettings({ reasoningEffort }).reasoningEffort, reasoningEffort);
  }
  for (const reasoningEffort of [undefined, null, false, ['low'], 'HIGH', 'high ', 'high"\nfoo', 'future']) {
    assert.throws(() => normalizeSettings({ reasoningEffort }), /推理强度/);
  }
  const { service, workspace, stateDir } = setup(t);
  service.configure('a', { enabled: true, model: 'custom/model', reasoningEffort: 'ultra' });
  const calls = [];
  const restored = new BridgeService({ stateDir, runner: async args => { calls.push(args); return answer(); } });
  t.after(() => restored.dispose());
  assert.equal(restored.get('b').settings.reasoningEffort, '');
  await request(restored, workspace);
  assert.equal(calls[0].model, 'custom/model');
  assert.equal(calls[0].reasoningEffort, 'ultra');
});

test('fresh and copied sessions default off; configuration is isolated and persists', t => {
  const { service, stateDir } = setup(t);
  assert.equal(service.get('a').settings.enabled, false);
  service.configure('a', { enabled: true, features: ['training'] });
  assert.equal(service.get('b').settings.enabled, false);
  assert.equal(new BridgeService({ stateDir }).get('a').settings.enabled, true);
  const snapshot = service.get('a');
  snapshot.settings.features.push('plan');
  assert.deepEqual(service.get('a').settings.features, ['training']);
});

test('oversized results fail without poisoning persisted settings or later requests', async t => {
  let large = true;
  const { service, workspace, stateDir } = setup(t, async () => ({ ...answer(), answer: large ? '长'.repeat(100000) : '正常结果' }));
  service.configure('a', { enabled: true });
  await assert.rejects(request(service, workspace), /结果过长/);
  assert.equal(new BridgeService({ stateDir }).get('a').settings.enabled, true);
  large = false;
  await request(service, workspace);
  assert.equal(new BridgeService({ stateDir }).get('a').lastResult.answer, '正常结果');
});

test('failed persistence cannot enable collaboration in memory', t => {
  const { service } = setup(t);
  service.get('a');
  service.save = () => { throw new Error('disk unavailable'); };
  assert.throws(() => service.configure('a', { enabled: true }), /disk unavailable/);
  assert.equal(service.get('a').settings.enabled, false);
});

test('disabled or unselected capability never invokes a model or writes workspace records', async t => {
  let calls = 0;
  const { service, workspace } = setup(t, async () => { calls++; return answer(); });
  await assert.rejects(request(service, workspace), /尚未开启/);
  service.configure('a', { enabled: true, features: ['review'] });
  await assert.rejects(request(service, workspace), /未开启此协作功能/);
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(workspace), []);
});

test('shared records and results stay in their session directory', async t => {
  const { service, workspace } = setup(t);
  service.configure('a', { enabled: true });
  const result = await request(service, workspace);
  assert.equal(result.decision, 'revise');
  const dir = service.get('a').recordsPath;
  assert.match(readFileSync(path.join(dir, 'TASK.md'), 'utf8'), /检查项目/);
  assert.match(readFileSync(path.join(dir, 'DECISIONS.md'), 'utf8'), /补充验证/);
  assert.equal(service.get('b').lastResult, null);
  service.recordStep({ sessionId: 'a', workspace, turn: 1, step: 2, summary: '完成测试' });
  service.recordStep({ sessionId: 'a', workspace, turn: 1, step: 2, summary: '完成测试' });
  assert.equal(readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8').split('完成测试').length, 2);
});

test('closing a session cancels its runner and rejects a late successful result', async t => {
  let resolve;
  let observed;
  const { service, workspace } = setup(t, args => { observed = args; return new Promise(done => { resolve = done; }); });
  service.configure('a', { enabled: true });
  const promise = request(service, workspace);
  assert.equal(service.get('a').runtime.status, 'running');
  service.configure('a', { enabled: false });
  assert.equal(observed.signal.aborted, true);
  resolve(answer());
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(service.get('a').lastResult, null);
  assert.equal(service.get('a').runtime.status, 'idle');
});

test('same session forbids overlap; calls in other sessions remain independent', async t => {
  const pending = [];
  const { service, workspace } = setup(t, () => new Promise(resolve => pending.push(resolve)));
  service.configure('a', { enabled: true });
  service.configure('b', { enabled: true });
  const a = request(service, workspace);
  await assert.rejects(request(service, workspace), /已有 Codex 请求/);
  const b = request(service, workspace, { sessionId: 'b' });
  pending.forEach(resolve => resolve(answer()));
  await Promise.all([a, b]);
  assert.notEqual(service.get('a').lastResult.runId, service.get('b').lastResult.runId);
});

test('per-turn quota counts attempts and resets only for a different turn', async t => {
  const { service, workspace } = setup(t);
  service.configure('a', { enabled: true, maxCallsPerTurn: 1 });
  await request(service, workspace, { turnId: 1 });
  await assert.rejects(request(service, workspace, { turnId: 1 }), /已达上限/);
  await request(service, workspace, { turnId: 2 });
});

test('shared history and records can be omitted; recording can be disabled', async t => {
  let prompt;
  const { service, workspace } = setup(t, async args => { prompt = args.prompt; return answer(); });
  service.configure('a', { enabled: true, shareHistory: false, shareRecords: false, recordSteps: false });
  await request(service, workspace, { history: 'SHOULD_NOT_BE_INCLUDED' });
  assert.ok(!prompt.includes('SHOULD_NOT_BE_INCLUDED'));
  assert.deepEqual(readdirSync(workspace), []);
});

test('unsafe settings and path-like identifiers cannot escape state directory', t => {
  assert.throws(() => normalizeSettings({ timeoutSeconds: 0 }));
  assert.throws(() => normalizeSettings({ model: 'x\nrun' }));
  assert.throws(() => normalizeSettings({ enabled: 'true' }));
  assert.throws(() => normalizeSettings({ unknown: true }));
  assert.match(sessionKey('../../outside'), /^[a-f0-9]{32}$/);
});

test('record directory junction is refused instead of writing outside workspace', async t => {
  const { base, workspace, service } = setup(t);
  const outside = path.join(base, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, path.join(workspace, '.codex-bridge'), process.platform === 'win32' ? 'junction' : 'dir');
  service.configure('a', { enabled: true });
  await assert.rejects(request(service, workspace), /记录目录不能是链接/);
  assert.deepEqual(readdirSync(outside), []);
});

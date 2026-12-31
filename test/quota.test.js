import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import manifest from '../package.json' with { type: 'json' };
import { quotaSnapshot, readQuota } from '../src/quota.js';

const primary = { windowDurationMins: 300, usedPercent: 74, resetsAt: 1800000000 };
const result = { accountId: 'private', rateLimitsByLimitId: { codex: { primary,
  secondary: { windowDurationMins: 10080, usedPercent: 100 }, credits: { balance: '92' } } } };

test('only numeric quota fields escape; absent data is not zero', () => {
  assert.deepEqual(quotaSnapshot(result), { windows: [
    { minutes: 300, remaining: 26, reset: 1800000000000 },
    { minutes: 10080, remaining: 0, reset: null }], points: '92' });
  assert.equal(quotaSnapshot({ rateLimits: { primary: {}, credits: { balance: 'secret' } } }), null);
  assert.equal(quotaSnapshot({ rateLimits: { primary } }).points, null);
});

function mock(reply) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    kill() { this.killed = true; } });
  const methods = [];
  child.stdin.on('data', data => {
    const { id, method, params } = JSON.parse(data);
    if (method === 'initialize') assert.equal(params.clientInfo.version, manifest.version);
    methods.push(method);
    if (id && reply) queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result: id === 1 ? {} : reply }) + '\n'));
  });
  return { child, methods, options: { resolveCommand: () => ({ file: 'codex', args: [] }), launch: () => child } };
}

test('only initialize and read limits; never start a turn', async () => {
  const f = mock(result);
  assert.deepEqual(await readQuota(undefined, f.options), quotaSnapshot(result));
  assert.deepEqual(f.methods, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.ok(f.child.killed);
});

test('timeout and cancellation stop the subprocess', async () => {
  for (const cancel of [true, false]) {
    const f = mock();
    const c = new AbortController();
    const pending = readQuota(c.signal, { ...f.options, timeout: 30 });
    await Promise.resolve();
    if (cancel) c.abort();
    assert.equal(await pending, null);
    assert.ok(f.child.killed);
  }
});

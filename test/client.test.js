import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Expose the closure locally without adding test exports to the DSH module.
const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
test('quota panel is click-only, renders zero, and cancels on close', async () => {
  let factory, cleanup, signal, calls = 0;
  const window = { __ModuleLoader__: { load: module => { factory = module.factory; } } };
  runInNewContext(source.replace('return { apply, inject:', 'return { QuotaPanel, apply, inject:'), { window, AbortController });
  const state = [], ref = { current: null };
  let index;
  const { QuotaPanel } = factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useEffect(fn) { cleanup = fn(); }, useRef: () => ref,
    useState(initial) { const i = index++; return [state[i] ?? initial, value => { state[i] = value; }]; },
  }));
  const rpc = async (name, payload, current) => {
    assert.equal(name, 'quota'); signal = current; calls++;
    return { windows: [{ minutes: 300, remaining: 0 }], points: '92' };
  };
  const render = () => { index = 0; return QuotaPanel({ rpc }); };
  const click = render().children[0].children[1].props.onClick;
  assert.equal(calls, 0);
  await Promise.all([click(), click()]);
  assert.equal(calls, 1);
  assert.match(JSON.stringify(render()), /刷新额度.*5 小时 · 剩余 0%.*剩余点数：92/);
  const pending = click(); cleanup(); await pending;
  assert.equal(calls, 2);
  assert.equal(signal.aborted, true);
});

function picker(models, settings) {
  let factory;
  const window = { __ModuleLoader__: { load: module => { factory = module.factory; } } };
  runInNewContext(source.replace('return { apply, inject:', 'return { ModelPicker, settingsOf, apply, inject:'), { window });
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useState: initial => [Array.isArray(initial) ? models : initial, () => {}],
    useEffect() {},
  };
  const { ModelPicker, settingsOf } = factory(() => React);
  const draft = settingsOf(settings);
  const change = (key, value) => { draft[key] = value; };
  const tree = ModelPicker({ draft, change, blocked: false });
  const [model, effort] = tree.children[0].children;
  return { draft, model, effort, manual: tree.children.at(-1).children[1].children[1] };
}

test('visible model and lightning selectors reset unsupported effort and retain shared levels', () => {
  const models = [
    { slug: 'a', displayName: 'Alpha', levels: ['high', 'ultra', 'future'] },
    { slug: 'b', displayName: 'Beta', levels: ['high'] },
  ];
  const { draft, model, effort } = picker(models, { model: 'a', reasoningEffort: 'ultra' });
  assert.equal(model.children[0], 'Codex 模型');
  assert.equal(effort.children[0], '⚡ 推理强度');
  const select = model.children[1];
  assert.equal(select.type, 'select');
  assert.equal(select.children[0].props.value, '');
  assert.equal(select.children[2].children[0], 'Alpha · a');
  const levels = effort.children[1];
  assert.equal(levels.type, 'select');
  assert.equal(levels.props.value, 'ultra');
  assert.equal(levels.children[3].children[0], '极限（ultra）');
  assert.equal(levels.children[4].props.disabled, true);
  assert.equal(levels.children[4].children[0], 'future');
  select.props.onChange({ target: { value: 'b' } });
  assert.equal(draft.reasoningEffort, '');
  const next = picker(models, draft);
  next.effort.children[1].props.onChange({ target: { value: 'high' } });
  next.model.children[1].props.onChange({ target: { value: 'a' } });
  assert.equal(next.draft.reasoningEffort, 'high');
  assert.match(source, /"configure", \{ settings: \{ \.\.\.draft, enabled \}/);
});

test('empty catalog keeps saved custom model, manual entry and CLI defaults', () => {
  const { draft, model, manual } = picker([], { model: 'custom' });
  assert.equal(model.children[1].children[1].props.value, 'custom');
  assert.equal(draft.reasoningEffort, '');
  manual.props.onChange({ target: { value: 'custom/new' } });
  assert.equal(draft.model, 'custom/new');
  model.children[1].props.onChange({ target: { value: '' } });
  assert.equal(draft.model, '');
});

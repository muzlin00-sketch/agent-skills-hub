/**
 * Integration against the REAL packages: cordis 4.1.0 and `@deepseek-ai/dsh-subagent`
 * 0.2.2-rc.1 (`SubagentRuntime`), both taken from the installed app.asar into `./runtime`.
 *
 * This is the suite that pins the decoration contract the previous version got wrong:
 *
 *   `ctx.subagents` is a tracing proxy built by `getTraceable()` on *every read*, and every
 *   function read is a fresh shadow-method proxy. Identity through it is never stable, so a gate
 *   that decorates `ctx.subagents` (or compares `target.startActivation !== wrapper`) can never
 *   verify its own install, throws inside `ctx.effect`, and leaves the plugin fiber FAILED — at
 *   which point every wrapper that reads `ctx.subagents` dies with
 *   `cannot get required service "subagents" in inactive context`.
 *
 * C1  apply does not throw and the plugin fiber ends ACTIVE
 * C2  the mount is logged with a fingerprint
 * C3  an omitted route is pinned to the single checked one, at the real runtime boundary
 * C4  when the service instance is replaced the gate is unloaded and re-decorates the new one
 * C5  after dispose the real runtime behaves exactly as shipped (no rewrite, no gate)
 * C6  when the raw instance is out of reach the gate fails while the service keeps working
 *
 * Stubs are limited to services unrelated to the gate: the settings service that supplies the
 * checked list, and the SubagentManager (which owns Agents/Session materialization). Everything
 * the gate touches is real: cordis's traceable service, and SubagentRuntime's own
 * `startActivation`, `getProvider`, `assertCapabilities`, `expectProvider` and exact-parent check.
 *
 * Skips when ./runtime is absent (regenerate with `node test/extract-runtime.mjs`).
 * Run: node --test test/cordis-mount.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import * as gate from '../index.js';

const CORDIS = new URL('./runtime/node_modules/@deepseek-ai/cordis/lib/index.js', import.meta.url);
const SUBAGENT = new URL('./runtime/node_modules/@deepseek-ai/dsh-subagent/lib/index.js', import.meta.url);
const available = fs.existsSync(CORDIS) && fs.existsSync(SUBAGENT);
const skip = available ? false : 'extracted runtime not present (run test/extract-runtime.mjs)';

const load = async (url) => import(pathToFileURL(url.pathname.slice(1)).href);
const cordis = available ? await load(CORDIS) : undefined;
const subagentModule = available ? await load(SUBAGENT) : undefined;

const { Context } = cordis ?? {};
const { SubagentRuntime } = subagentModule ?? {};

/** cordis 4.1's escape hatch from the tracing proxy: the instance the host registered. */
const RAW = Symbol.for('cordis.original');
/** `@deepseek-ai/dsh-subagent`'s own marker for "this instance is decorated". */
const INSTALLED = Symbol.for('dsh.subagent-model-gate');
/** Fiber states from cordis' Fiber#state: 0 pending, 2 active, 3 failed, 4 disposed. */
const ACTIVE = 2;
const FAILED = 3;

const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const PARENT_ROUTE = { provider: 'ai12mini', model: 'gpt-6.1-sol' };

/** The delegating agent, shaped like the runtime reads it (`request.parent`). */
const PARENT = {
  id: 'parent-real-1',
  options: {},
  model: { current: () => ({ ...PARENT_ROUTE }) },
  session: {
    header: { id: 'session-parent-real-1' },
    requestHeader: () => ({ config: { ...PARENT_ROUTE } }),
    // One completed turn: the fork seed prefix the gate folds.
    snapshotEvents: () => [
      { type: 'turn/start', seq: 0 },
      { type: 'request/header', seq: 1, data: { header: { config: { ...PARENT_ROUTE } } } },
      { type: 'turn/end', seq: 2 },
    ],
  },
};

/**
 * A real cordis context with only the unrelated services stubbed.
 * `SubagentRuntime` itself injects `workingDirectory` and `sessionProjections`; the settings
 * service is what the gate reads the checked list from; `agents` answers the runtime's
 * exact-live-parent check.
 */
function makeRoot({ allowedModels = [OPENCODE] } = {}) {
  const root = new Context();
  root.provide('workingDirectory', { path: '<TEST_WORKDIR>' });
  root.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) });
  root.provide('subagentModelSelection', { current: () => ({ enabled: true, allowedModels: allowedModels.map((route) => ({ ...route })) }) });
  root.provide('agents', { get: (id) => (id === PARENT.id ? PARENT : undefined) });
  return root;
}

/**
 * Mount the real SubagentRuntime and replace its manager with a recorder.
 * The manager is the collaborator that materializes Agents and Sessions; it is the one piece
 * replaced here, so `startActivation` still runs the shipped implementation up to the dispatch.
 */
async function mountRuntime(root) {
  const fiber = root.plugin(SubagentRuntime, {});
  await fiber;
  const raw = root.subagents[RAW];
  const captured = [];
  raw.requireManager = () => ({
    async startExternal(spec) {
      captured.push(spec);
      return { childId: `child-real-${captured.length}`, messageId: `message-real-${captured.length}` };
    },
  });
  const provider = {
    name: 'spawn',
    inheritsParentContext: false,
    capabilities: { agentOptions: true },
    start: async () => ({ childId: 'not-used' }),
  };
  raw.providers.set('spawn', provider);
  return { fiber, raw, captured };
}

function activate(root, { agentOptions, provider = 'spawn' } = {}) {
  return root.subagents.startActivation({
    provider,
    label: 'real',
    request: {
      prompt: [{ type: 'text', text: 'do it' }],
      parent: PARENT,
      ...agentOptions === undefined ? {} : { agentOptions },
    },
    delivery: 'parent',
  });
}

function tempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cordis-'));
  const file = path.join(dir, 'gate.log');
  return {
    file,
    read() {
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    },
    clean() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('C1 the gate mounts on the real traceable service and its fiber ends ACTIVE', { skip }, async () => {
  const root = makeRoot();
  const { raw } = await mountRuntime(root);
  assert.equal(Object.hasOwn(raw, 'startActivation'), false, 'the shipped method lives on the prototype');

  const fiber = root.plugin(gate, { logDecisions: false });
  await fiber; // rethrows whatever apply() threw
  assert.equal(fiber.state, ACTIVE);
  assert.ok(Object.hasOwn(raw, INSTALLED), 'the install marker must land on the raw instance');
  assert.notEqual(raw.startActivation, SubagentRuntime.prototype.startActivation);
  assert.ok(Object.hasOwn(raw, 'startActivation'), 'the wrapper is an own property of the raw instance');

  // The context really resolves the gate: an unchecked explicit route is now rejected.
  await assert.rejects(
    () => activate(root, { agentOptions: { provider: 'ai12mini', model: 'gpt-6.1-sol' } }),
    (error) => error.code === 'NOT_ALLOWED',
  );
  assert.equal(fiber.state, ACTIVE, 'a rejected delegation must not fail the fiber');
});

test('C2 the mount is recorded with a fingerprint', { skip }, async () => {
  const log = tempLog();
  try {
    const root = makeRoot();
    await mountRuntime(root);
    const fiber = root.plugin(gate, { logFile: log.file });
    await fiber;
    const mount = log.read().find((entry) => entry.event === 'mount');
    assert.ok(mount, 'the mount line must exist');
    assert.match(mount.fingerprint, /^v1-[0-9a-f]+$/);
    assert.deepEqual(mount.methods, ['startActivation', 'sendMessage', 'prompt']);
    assert.ok(!log.read().some((entry) => entry.event === 'mount-failed'));
  } finally {
    log.clean();
  }
});

test('C3 an omitted route reaches the real runtime pinned to the single checked route', { skip }, async () => {
  const root = makeRoot();
  const { captured } = await mountRuntime(root);
  const fiber = root.plugin(gate, { logDecisions: false });
  await fiber;

  const result = await activate(root);
  assert.deepEqual(result, { childId: 'child-real-1', messageId: 'message-real-1' });
  assert.deepEqual(captured[0].request.agentOptions, OPENCODE);
  assert.equal(captured[0].provider, 'spawn');
});

test('C4 a replaced subagents instance is re-decorated after the gate is unloaded', { skip }, async () => {
  const root = makeRoot();
  const first = await mountRuntime(root);
  const fiber = root.plugin(gate, { logDecisions: false });
  await fiber;
  const firstWrapper = first.raw.startActivation;

  await first.fiber.dispose();
  assert.equal(fiber.state, 0, 'without the service the gate is pending, not silently enforcing');
  assert.equal(Object.hasOwn(first.raw, 'startActivation'), false, 'the old instance got its method back');
  assert.equal(Object.hasOwn(first.raw, INSTALLED), false);
  assert.equal(root.get('subagents', false), undefined);

  const second = await mountRuntime(root);
  await fiber;
  assert.equal(fiber.state, ACTIVE);
  assert.notEqual(second.raw.startActivation, SubagentRuntime.prototype.startActivation, 'the new instance is decorated');
  assert.notEqual(second.raw.startActivation, firstWrapper);
  assert.ok(Object.hasOwn(second.raw, INSTALLED));

  const result = await activate(root);
  assert.equal(result.childId, 'child-real-1');
  assert.deepEqual(second.captured[0].request.agentOptions, OPENCODE, 'the new instance enforces the same rule');
});

test('C5 after dispose the real runtime behaves exactly as shipped', { skip }, async () => {
  const root = makeRoot();
  const { raw, captured } = await mountRuntime(root);
  const fiber = root.plugin(gate, { logDecisions: false });
  await fiber;

  await activate(root);
  assert.deepEqual(captured[0].request.agentOptions, OPENCODE);

  await fiber.dispose();
  assert.equal(fiber.state, 4);
  assert.equal(Object.hasOwn(raw, 'startActivation'), false, 'the own-property wrapper is gone');
  assert.equal(Object.hasOwn(raw, INSTALLED), false);
  assert.equal(raw.startActivation, SubagentRuntime.prototype.startActivation);

  // Shipped semantics: 0.2.2-rc.1 only checks an explicit selection, so an omitted route is
  // passed through untouched. That is exactly what the gate exists to change.
  await activate(root);
  assert.equal(captured[1].request.agentOptions, undefined, 'no gate, no rewrite');
});

test('C6 an unreachable raw instance fails the gate, and the service keeps working', { skip }, async () => {
  const log = tempLog();
  try {
    // The real runtime, re-published through another context. `ctx.subagents` then hands out a
    // tracing layer whose `cordis.original` is *another* tracing layer, so one unwrap does not
    // reach the instance: exactly the "future cordis / extra layer" case the gate must refuse.
    const inner = makeRoot();
    const { raw, captured } = await mountRuntime(inner);
    const outer = new Context();
    outer.provide('subagents', inner.get('subagents', false));
    assert.notEqual(outer.subagents[RAW], raw, 'one unwrap lands on a tracing layer, not the instance');

    const fiber = outer.plugin(gate, { logFile: log.file });
    await assert.rejects(Promise.resolve(fiber), (error) => {
      assert.equal(error.code, 'MOUNT_TARGET');
      assert.match(error.message, /cordis-original-is-another-traceable-layer/);
      return true;
    });
    assert.equal(fiber.state, FAILED, 'the failed fiber is visible, not silently absent');
    const failure = log.read().find((entry) => entry.event === 'mount-failed');
    assert.equal(failure.code, 'MOUNT_TARGET');

    // Nothing was written anywhere: the real instance is untouched.
    assert.equal(Object.hasOwn(raw, 'startActivation'), false);
    assert.equal(Object.hasOwn(raw, INSTALLED), false);

    // The service is still fully callable and, on the shipped rule, passes an omitted route
    // through untouched — the gate failed, delegation did not.
    const result = await activate(inner);
    assert.deepEqual(result, { childId: 'child-real-1', messageId: 'message-real-1' });
    assert.equal(captured[0].request.agentOptions, undefined);
  } finally {
    log.clean();
  }
});

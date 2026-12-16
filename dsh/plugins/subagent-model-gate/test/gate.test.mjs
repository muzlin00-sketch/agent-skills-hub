/**
 * Tests for the subagent model gate.
 *
 * Part A exercises the real exported policy/resolution functions.
 * Part B mounts the real `apply()` and drives creation through `ctx.subagents.startActivation`.
 * Part C covers route-locked backends through the real seed shape: the parent session's
 *   `snapshotEvents()` fold over the completed-turn prefix, not `requestHeader()` alone.
 * Part D covers continuation gating (`sendMessage`, `prompt`, cold resume).
 * Part E covers lifecycle/version ownership and the audit log.
 *
 * The stand-in host mirrors the contracts the gate relies on:
 *   - `ctx.subagents` is a *tracing proxy* like cordis 4.1 builds: a fresh Proxy per read,
 *     `Symbol.for('cordis.original')` returns the raw instance, and the raw instance keeps its
 *     methods on a stable object (the gate decorates that object, never the proxy).
 *   - `ctx.subagents.startActivation(spec)` -> `original(spec)`, `spec.request.parent`,
 *     `spec.request.agentOptions` (as read by `resolveChildAgentOptions`)
 *   - `ctx.subagents.getProvider(name)` -> `{name, inheritsParentContext}`
 *   - `ctx.subagents.sendMessage(sender, targetId, content, options)` and `prompt(request, signal)`
 *   - `ctx.get('subagentModelSelection').current()` -> `{enabled, allowedModels}` and throws
 *     when the feature is enabled with an empty list (SubagentModelSelectionConfig semantics)
 *   - `ctx.get('agents').get(id)` -> live agent with `model.current()`
 *   - `ctx.get('sessionQuery').observeSession(id, {signal})` -> persisted child facts
 *   - `parent.session.snapshotEvents()` + `parent.session.requestHeader()`
 *
 * Run: node --test test/gate.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  apply,
  creationRoute,
  foldSelection,
  probeRouteOwnership,
  readPolicy,
  resolveChildRoute,
  seededRoute,
  GateError,
} from '../index.js';

const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const API12 = { provider: 'api12', model: 'deepseek-v4.1-flash' };
const PARENT_ROUTE = { provider: 'ai12mini', model: 'gpt-6.1-sol' };
/** The escape hatch cordis 4.1's `createTraceable()` exposes; the gate resolves the raw service with it. */
const RAW = Symbol.for('cordis.original');
const TRACKER = Symbol.for('cordis.tracker');

/**
 * Stand-in for cordis's tracing proxy: every read is a new Proxy, every function read a new
 * shadow method, and `cordis.original` yields the raw instance the gate must decorate.
 * `test/cordis-mount.test.mjs` runs the same contract against the real cordis.
 */
function traceable(service) {
  return new Proxy(service, {
    get(target, property, receiver) {
      if (property === RAW) return target;
      if (property === TRACKER) return Reflect.get(target, property, target);
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return function traced(...args) {
        return value.apply(target, args);
      };
    },
  });
}

const SPAWN = { name: 'spawn', inheritsParentContext: false, capabilities: { agentOptions: true } };
const FORK = { name: 'fork', inheritsParentContext: true, capabilities: { agentOptions: true } };

/**
 * A parent session shaped like the real one: completed turns with request headers, an optional
 * pending selection inside the seed, and an optional in-flight turn that is NOT part of the seed.
 */
function makeSession({
  seedRoute = PARENT_ROUTE,
  pending = null,
  inFlight = undefined,
  completed = true,
  withSeedHeader = true,
} = {}) {
  const events = [];
  if (completed) {
    events.push({ type: 'turn/start', seq: events.length });
    if (withSeedHeader) {
      events.push({ type: 'request/header', seq: events.length, data: { header: { config: { ...seedRoute } } } });
    }
    if (pending !== null) events.push({ type: 'model/selection', seq: events.length, data: { ...pending } });
    events.push({ type: 'turn/end', seq: events.length });
  }
  const requestHeader = completed && withSeedHeader ? { config: { ...seedRoute } } : undefined;
  if (inFlight !== undefined) {
    events.push({ type: 'turn/start', seq: events.length });
    events.push({ type: 'request/header', seq: events.length, data: { header: { config: { ...inFlight } } } });
    events.push({ type: 'tool/call', seq: events.length });
  }
  return {
    header: { id: 'session-parent-0000' },
    snapshotEvents: () => events,
    requestHeader: () => (inFlight !== undefined ? { config: { ...inFlight } } : requestHeader),
    events,
  };
}

function makeParent(options = {}) {
  const normalized = typeof options === 'string' || (options.provider !== undefined && options.model !== undefined)
    ? { seedRoute: options }
    : options;
  return {
    options: normalized.creationOptions ?? {},
    session: makeSession(normalized),
    ...normalized.modelCurrent === undefined ? {} : { model: { current: () => normalized.modelCurrent } },
  };
}

/** Stand-in for the live SubagentModelSelectionConfig service (`.current()` is the real contract). */
function makeSettings({ enabled = true, allowedModels = [OPENCODE] } = {}) {
  return {
    current() {
      if (enabled && allowedModels.length === 0) {
        throw new Error('enabled subagent model selection requires at least one allowed model');
      }
      return { enabled, allowedModels: allowedModels.map((route) => ({ ...route })) };
    },
  };
}

function makeContext({
  settings = makeSettings(),
  settingsMissing = false,
  service,
  agents,
  sessionQuery,
} = {}) {
  const ctx = {
    subagents: service === undefined ? undefined : traceable(service),
    __lastDisposer: undefined,
    get(name) {
      if (name === 'subagentModelSelection') return settingsMissing ? undefined : settings;
      if (name === 'agents') return agents;
      if (name === 'sessionQuery') return sessionQuery;
      return undefined;
    },
    effect(callback) {
      const dispose = callback();
      ctx.__lastDisposer = () => dispose?.();
      return ctx.__lastDisposer;
    },
  };
  return ctx;
}

/** Mount the plugin on a fresh context and return the effect disposer the plugin registered. */
function mountAndCapture(service, { config = { logDecisions: false }, ...options } = {}) {
  const ctx = makeContext({ service, ...options });
  apply(ctx, config);
  return ctx.__lastDisposer;
}

/** Records every call the runtime would receive. */
function makeService({ providers = { spawn: SPAWN, fork: FORK }, getProvider } = {}) {
  const calls = [];
  const service = {
    calls,
    providers,
    async startActivation(spec) {
      calls.push({ spec });
      return { childId: `child-${calls.length}`, messageId: `message-${calls.length}` };
    },
    async sendMessage(sender, targetId, content, options) {
      calls.push({ kind: 'sendMessage', sender, targetId, content, options });
      return 'message-id';
    },
    async prompt(request, signal) {
      calls.push({ kind: 'prompt', request, signal });
      return { messageId: 'prompt-id' };
    },
    getProvider(name) {
      if (getProvider !== undefined) return getProvider(name);
      return providers[name];
    },
  };
  return service;
}

const SIGNAL = { throwIfAborted() {}, aborted: false };

function activation(service, { agentOptions, parent = makeParent(), provider = 'spawn' } = {}) {
  return service.startActivation({
    provider,
    label: 'test',
    request: { prompt: [{ type: 'text', text: 'do it' }], parent, ...(agentOptions === undefined ? {} : { agentOptions }) },
    delivery: 'parent',
  });
}

/** A live child the agents registry would return, on the exact route its next request will use. */
function makeLiveChild(route) {
  return { id: 'child-live', model: { current: () => (route === undefined ? undefined : { ...route }) } };
}

function makeColdObservation({ descriptor, projection, events } = {}) {
  const own = events ?? [
    {
      type: 'subagent/descriptor',
      seq: 0,
      data: descriptor ?? {
        version: 3,
        mode: 'continuable',
        provider: 'spawn',
        label: 'cold',
        agentProvider: OPENCODE.provider,
        agentModel: OPENCODE.model,
      },
    },
  ];
  return {
    header: { id: 'child-cold', parentSession: 'session-parent-0000', origin: 'subagent' },
    inheritedEventCount: 0,
    events: own,
    ...projection === undefined ? {} : { projections: { values: { modelSelection: projection } } },
  };
}

function tempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-gate-'));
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

// ── Part A: real resolution functions ────────────────────────────────────────────────────

test('A1 single checked route + omitted selection selects that route', () => {
  const policy = readPolicy(makeContext());
  const { options, decision } = resolveChildRoute(policy, { agentOptions: undefined }, makeParent());
  assert.deepEqual(options, OPENCODE);
  assert.equal(decision.kind, 'single');
  assert.equal(decision.changed, true);
});

test('A2 single checked route drops the inherited reasoning effort when the route changes', () => {
  const policy = readPolicy(makeContext());
  const parent = makeParent({ seedRoute: PARENT_ROUTE, creationOptions: { reasoningEffort: 'high' }, inFlight: PARENT_ROUTE });
  const { options } = resolveChildRoute(policy, { agentOptions: { reasoningEffort: 'high' } }, parent);
  assert.deepEqual(options, OPENCODE);
  assert.equal('reasoningEffort' in options, false);
});

test('A3 single checked route keeps an inherited effort when the route already matches', () => {
  const policy = readPolicy(makeContext({ settings: makeSettings({ allowedModels: [PARENT_ROUTE] }) }));
  const parent = makeParent({ seedRoute: { ...PARENT_ROUTE, reasoningEffort: 'low' } });
  const { options, decision } = resolveChildRoute(policy, { agentOptions: { reasoningEffort: 'low' } }, parent);
  assert.deepEqual(options, { reasoningEffort: 'low', ...PARENT_ROUTE });
  assert.equal(decision.changed, false);
});

test('A4 multiple checked routes + omitted selection is rejected with the choices', () => {
  const policy = readPolicy(makeContext({ settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }));
  assert.throws(
    () => resolveChildRoute(policy, { agentOptions: undefined }, makeParent()),
    (error) => error instanceof GateError
      && error.code === 'CHOOSE_EXPLICITLY'
      && error.message.includes('opencode-go/deepseek-v4.1-flash')
      && error.message.includes('api12/deepseek-v4.1-flash'),
  );
});

test('A5 enabled with zero checked routes is a configuration error', () => {
  assert.throws(
    () => readPolicy(makeContext({ settings: makeSettings({ allowedModels: [] }) })),
    (error) => error.code === 'CONFIG_ERROR' && /模型选择/.test(error.message),
  );
});

test('A6 an explicit checked route passes through untouched', () => {
  const policy = readPolicy(makeContext({ settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }));
  const requested = { provider: API12.provider, model: API12.model, reasoningEffort: 'high' };
  const { options, decision } = resolveChildRoute(policy, { agentOptions: requested }, makeParent());
  assert.equal(options, requested);
  assert.equal(decision.kind, 'explicit');
});

test('A7 an explicit unchecked route is rejected and never substituted', () => {
  const policy = readPolicy(makeContext());
  assert.throws(
    () => resolveChildRoute(policy, { agentOptions: { provider: 'ai12mini', model: 'gpt-6.1-sol' } }, makeParent()),
    (error) => error.code === 'NOT_ALLOWED' && error.message.includes('opencode-go/deepseek-v4.1-flash'),
  );
});

test('A8 half a route is rejected instead of falling back to inheritance', () => {
  const policy = readPolicy(makeContext());
  assert.throws(
    () => resolveChildRoute(policy, { agentOptions: { provider: 'opencode-go' } }, makeParent()),
    (error) => error.code === 'INCOMPLETE_ROUTE',
  );
  assert.throws(
    () => resolveChildRoute(policy, { agentOptions: { model: 'deepseek-v4.1-flash' } }, makeParent()),
    (error) => error.code === 'INCOMPLETE_ROUTE',
  );
});

test('A9 the switch being off disables enforcement', () => {
  const policy = readPolicy(makeContext({ settings: makeSettings({ enabled: false }) }));
  assert.deepEqual(policy, { state: 'off' });
});

test('A10 a missing settings service is rejected, never treated as opt-out', () => {
  assert.throws(
    () => readPolicy(makeContext({ settingsMissing: true })),
    (error) => error.code === 'POLICY_UNAVAILABLE' && /subagentModelSelection/.test(error.message),
  );
});

test('A11 a malformed policy answer is rejected instead of assumed', () => {
  const settings = { current: () => ({ enabled: true }) };
  assert.throws(
    () => readPolicy(makeContext({ settings })),
    (error) => error.code === 'CONFIG_ERROR' && /allowedModels/.test(error.message),
  );
  const badEntry = { current: () => ({ enabled: true, allowedModels: [{ provider: 'x' }] }) };
  assert.throws(() => readPolicy(makeContext({ settings: badEntry })), (error) => error.code === 'CONFIG_ERROR');
});

test('A12 a policy read failure is a configuration error, not opt-out', () => {
  const settings = { current: () => { throw new Error('settings store unavailable'); } };
  assert.throws(
    () => readPolicy(makeContext({ settings })),
    (error) => error.code === 'CONFIG_ERROR' && /settings store unavailable/.test(error.message),
  );
});

// ── Part B: mounted through apply(), the real wrapper path ──────────────────────────────

test('B1 omitted selection reaches the runtime with the single checked route', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service);
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('B2 the real parent route differs from the checked route, and the checked route wins', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { parent: makeParent({ seedRoute: { provider: 'ai12-gemini', model: 'gemini-3.8-flash' } }) });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('B3 multiple checked routes + omitted selection never reaches the runtime', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }), { logDecisions: false });
  await assert.rejects(() => activation(service), (error) => error.code === 'CHOOSE_EXPLICITLY');
  assert.equal(service.calls.length, 0);
});

test('B4 zero checked routes rejects before the runtime is touched', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ allowedModels: [] }) }), { logDecisions: false });
  await assert.rejects(() => activation(service), (error) => error.code === 'CONFIG_ERROR');
  assert.equal(service.calls.length, 0);
});

test('B5 an unchecked explicit route is rejected without reaching the runtime', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => activation(service, { agentOptions: { provider: 'ai12mini', model: 'gpt-6.1-sol' } }),
    (error) => error.code === 'NOT_ALLOWED',
  );
  assert.equal(service.calls.length, 0);
});

test('B6 an authorized explicit route is forwarded byte-for-byte', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }), { logDecisions: false });
  const requested = { provider: API12.provider, model: API12.model, reasoningEffort: 'high', maxTokens: 4096 };
  await activation(service, { agentOptions: requested });
  assert.equal(service.calls[0].spec.request.agentOptions, requested);
});

test('B7 a route-less tool on a switching backend is pinned; a multi-checked list is rejected', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'spawn' });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);

  const multi = makeService();
  apply(makeContext({ service: multi, settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }), { logDecisions: false });
  await assert.rejects(() => activation(multi, { provider: 'spawn' }), (error) => error.code === 'CHOOSE_EXPLICITLY');
});

test('B8 the caller spec object is never mutated', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  const parent = makeParent();
  const spec = { provider: 'spawn', request: { prompt: [], parent }, delivery: 'parent' };
  await service.startActivation(spec);
  assert.equal(spec.request.agentOptions, undefined);
  assert.equal(service.calls[0].spec === spec, false);
});

test('B9 the switch off means no rewriting and no rejection', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ enabled: false }) }), { logDecisions: false });
  await activation(service, { agentOptions: { provider: 'ai12mini', model: 'gpt-6.1-sol' } });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, { provider: 'ai12mini', model: 'gpt-6.1-sol' });
});

test('B10 dispose restores every decorated method and is idempotent', async () => {
  const service = makeService();
  const original = service.startActivation;
  const sendMessage = service.sendMessage;
  const prompt = service.prompt;
  const dispose = mountAndCapture(service);
  assert.notEqual(service.startActivation, original);
  assert.notEqual(service.sendMessage, sendMessage);
  assert.notEqual(service.prompt, prompt);
  dispose();
  assert.equal(service.startActivation, original);
  assert.equal(service.sendMessage, sendMessage);
  assert.equal(service.prompt, prompt);
  dispose(); // double dispose must stay a no-op
  assert.equal(service.startActivation, original);
});

test('B11 a second install on the same service refuses instead of double-wrapping', () => {
  const service = makeService();
  const original = service.startActivation;
  const log = tempLog();
  try {
    const dispose = mountAndCapture(service, { config: { logFile: log.file } });
    const wrapper = service.startActivation;
    assert.throws(
      () => apply(makeContext({ service }), { logFile: log.file }),
      (error) => error.code === 'MOUNT_ALREADY_INSTALLED',
    );
    assert.equal(service.startActivation, wrapper, 'the installed wrapper must stay untouched');
    assert.ok(log.read().some((entry) => entry.event === 'mount-failed' && entry.code === 'MOUNT_ALREADY_INSTALLED'));
    dispose();
    assert.equal(service.startActivation, original, 'one dispose restores the only install');
  } finally {
    log.clean();
  }
});

test('B12 a missing settings service rejects every delegation before the runtime', async () => {
  const service = makeService();
  apply(makeContext({ service, settingsMissing: true }), { logDecisions: false });
  await assert.rejects(() => activation(service), (error) => error.code === 'POLICY_UNAVAILABLE');
  assert.equal(service.calls.length, 0);
});

test('B13 explicit enabled:false stays an opt-out and is logged', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    apply(makeContext({ service, settings: makeSettings({ enabled: false }) }), { logFile: log.file });
    await activation(service);
    assert.equal(service.calls.length, 1);
    assert.ok(log.read().some((entry) => entry.event === 'optout'), 'the opt-out must leave a log line');
  } finally {
    log.clean();
  }
});

test('B14 an unregistered backend is rejected, not treated as switchable', async () => {
  const service = makeService({ providers: { fork: FORK } });
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(() => activation(service, { provider: 'spawn' }), (error) => error.code === 'BACKEND_UNKNOWN');
  assert.equal(service.calls.length, 0);
});

test('B15 a throwing getProvider is rejected, not failed open', async () => {
  const service = makeService({ getProvider: () => { throw new Error('registry exploded'); } });
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => activation(service),
    (error) => error.code === 'BACKEND_UNKNOWN' && /registry exploded/.test(error.message),
  );
  assert.equal(service.calls.length, 0);
});

test('B16 a provider without an explicit capability declaration is rejected', async () => {
  const service = makeService({ providers: { spawn: { name: 'spawn' } } });
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(() => activation(service), (error) => error.code === 'BACKEND_UNKNOWN');
  assert.equal(service.calls.length, 0);
});

// ── Part C: route-locked backends and the real fork seed ───────────────────────────────
// A backend declaring `inheritsParentContext` seeds the child with the parent's events through
// the last turn/end. The child's modelSelection projection folds that seed and outranks the
// creation options, so the seed fold — not requestHeader() and not the parent's current state —
// is the route the child really runs on.

test('C1 a locked backend whose seed route is checked passes through untouched', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent: makeParent(OPENCODE) });
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0].spec.request.agentOptions, undefined, 'no rewrite: the child cannot switch anyway');
});

test('C2 a locked backend whose seed route is unchecked is rejected, never re-routed', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => activation(service, { provider: 'fork' }),
    (error) => error.code === 'NOT_ALLOWED'
      && error.message.includes('ai12mini/gpt-6.1-sol')
      && error.message.includes('opencode-go/deepseek-v4.1-flash')
      && error.message.includes('subagent'),
  );
  assert.equal(service.calls.length, 0, 'nothing may reach the runtime');
});

test('C3 a locked backend rejects an explicit route it could not honour', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => activation(service, { provider: 'fork', agentOptions: OPENCODE }),
    (error) => error.code === 'ROUTE_LOCKED' && error.message.includes('opencode-go/deepseek-v4.1-flash'),
  );
  assert.equal(service.calls.length, 0);
});

test('C4 a locked backend accepts an explicit route that matches the seeded one', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent: makeParent(OPENCODE), agentOptions: OPENCODE });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('C5 a locked backend without a readable parent log is rejected instead of guessed', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  const parent = { options: {}, session: { header: { id: 'session-parent-0000' } } };
  await assert.rejects(() => activation(service, { provider: 'fork', parent }), (error) => error.code === 'UNKNOWN_ROUTE');
  assert.equal(service.calls.length, 0);
});

test('C6 a locked backend does not demand an explicit choice when the seeded route is checked', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ allowedModels: [OPENCODE, API12] }) }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent: makeParent(API12) });
  assert.equal(service.calls.length, 1);
});

test('C7 resolveChildRoute reports the locked decision instead of a rewrite', () => {
  const policy = { state: 'on', routes: [OPENCODE] };
  const resolved = resolveChildRoute(policy, { agentOptions: undefined }, makeParent(OPENCODE), {
    routeLocked: true,
    inherited: OPENCODE,
    backend: 'fork',
  });
  assert.deepEqual(resolved.decision, { kind: 'locked', route: 'opencode-go/deepseek-v4.1-flash', changed: false });
});

test('C8 a switching backend is detected by capability, not by the name "fork"', async () => {
  const service = makeService({ providers: { fork: { ...FORK, inheritsParentContext: false } } });
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork' });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE, 'a backend that can switch still gets pinned');
});

test('C9 a pending selection inside the seed outranks a checked request header', async () => {
  // The parent recorded an unchecked selection before the last turn/end; the fork child folds it
  // as `pending` and will request with it, even though requestHeader() still names a checked route.
  const parent = makeParent({ seedRoute: PARENT_ROUTE, pending: { provider: 'opencode-go', model: 'kimi-k3' } });
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => activation(service, { provider: 'fork', parent }),
    (error) => error.code === 'NOT_ALLOWED' && error.message.includes('opencode-go/kimi-k3'),
  );
  assert.equal(service.calls.length, 0);
});

test('C10 a selection recorded after the seed boundary does not move the child', async () => {
  // The parent switched to an unchecked model in the in-flight turn, after the last turn/end.
  // The fork child is seeded only through that turn/end, so it still inherits the checked route.
  const parent = makeParent({ seedRoute: OPENCODE, inFlight: { provider: 'opencode-go', model: 'kimi-k3' } });
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent });
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0].spec.request.agentOptions, undefined);
});

test('C11 an unchecked in-flight header does not override the checked seed route', async () => {
  // The reverse overreach: judging by requestHeader() alone would reject this fork, but the child
  // really inherits the checked completed-turn route.
  const parent = makeParent({ seedRoute: OPENCODE, inFlight: PARENT_ROUTE });
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent });
  assert.equal(service.calls.length, 1);
});

test('C12 a fork before any completed turn has no seed and can be pinned', async () => {
  // prepareContinuable() returns {} for an empty completed-turn prefix, so the child is not
  // seeded and the creation options decide its route. Rejecting would be pretending, and
  // pinning is what really takes effect.
  const parent = makeParent({ completed: false });
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('C13 a seed without any recorded selection leaves the creation options in charge', async () => {
  const parent = makeParent({ withSeedHeader: false });
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await activation(service, { provider: 'fork', parent });
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('C14 probeRouteOwnership reports the exact source it used', () => {
  // The probe takes the service instance, not the gate's context: reading `ctx.subagents` inside
  // a wrapper would fail once the gate's own fiber is inactive.
  const service = makeService();
  assert.equal(probeRouteOwnership(service, 'spawn', makeParent()).probe, 'creation-options');
  assert.equal(probeRouteOwnership(service, 'fork', makeParent(OPENCODE)).probe, 'seed');
  assert.equal(probeRouteOwnership(service, 'fork', makeParent({ completed: false })).probe, 'empty-seed');
  assert.equal(probeRouteOwnership(service, 'fork', makeParent({ withSeedHeader: false })).probe, 'seed-without-selection');
});

test('C15 creationRoute mirrors parentAgentOptionsForDelegation', () => {
  const parent = makeParent({ seedRoute: PARENT_ROUTE, inFlight: OPENCODE });
  assert.deepEqual(creationRoute(parent), {
    provider: OPENCODE.provider,
    model: OPENCODE.model,
    reasoningEffort: undefined,
    source: 'request-header',
  });
  assert.equal(creationRoute({ options: { provider: 'x', model: 'y' } }).source, 'options');
  assert.equal(foldSelection([], 0), null);
  assert.deepEqual(foldSelection(makeSession({ seedRoute: OPENCODE }).events, 99), {
    provider: OPENCODE.provider,
    model: OPENCODE.model,
  });
  assert.equal(seededRoute(makeParent({ completed: false })).seeded, false);
});

// ── Part D: continuation gating (send_message, UI prompt, cold resume) ─────────────────

test('D1 send_message to a live child on a checked route is delivered', async () => {
  const service = makeService();
  const child = makeLiveChild(OPENCODE);
  apply(makeContext({ service, agents: { get: (id) => (id === 'child-live' ? child : undefined) } }), { logDecisions: false });
  const sender = { session: { header: { id: 'session-main' } } };
  await service.sendMessage(sender, 'child-live', 'continue', { signal: SIGNAL });
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0].kind, 'sendMessage');
});

test('D2 send_message to a live child whose route was unchecked is rejected and explained', async () => {
  const service = makeService();
  const child = makeLiveChild({ provider: 'ai12mini', model: 'gpt-6.1-sol' });
  apply(makeContext({ service, agents: { get: () => child } }), { logDecisions: false });
  const sender = { session: { header: { id: 'session-main' } } };
  await assert.rejects(
    () => service.sendMessage(sender, 'child-live', 'continue', { signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION'
      && /ai12mini\/gpt-6.1-sol/.test(error.message)
      && /不会静默换模型/.test(error.message),
  );
  assert.equal(service.calls.length, 0, 'the message must not reach the child');
});

test('D3 a child messaging its direct parent is not a delegation and is not gated', async () => {
  const service = makeService();
  apply(makeContext({ service, settings: makeSettings({ allowedModels: [OPENCODE] }) }), { logDecisions: false });
  const sender = { session: { header: { id: 'child-live', parentSession: 'session-parent-0000' } } };
  await service.sendMessage(sender, 'session-parent-0000', 'report', { signal: SIGNAL });
  assert.equal(service.calls.length, 1);
});

test('D4 a cold child resumed on a checked projected route is allowed', async () => {
  const service = makeService();
  const observation = makeColdObservation({ projection: { lastUsed: OPENCODE, next: null } });
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => observation } });
  apply(ctx, { logDecisions: false });
  await service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL });
  assert.equal(service.calls.length, 1);
});

test('D5 a cold child whose descriptor route is unchecked is rejected', async () => {
  const service = makeService();
  const observation = makeColdObservation({
    descriptor: {
      version: 3,
      mode: 'continuable',
      provider: 'spawn',
      label: 'cold',
      agentProvider: 'ai12mini',
      agentModel: 'gpt-6.1-sol',
    },
  });
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => observation } });
  apply(ctx, { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION' && /ai12mini\/gpt-6.1-sol/.test(error.message),
  );
  assert.equal(service.calls.length, 0);
});

test('D6 the persisted projection outranks the descriptor on cold resume', async () => {
  const service = makeService();
  const observation = makeColdObservation({
    // The descriptor recorded a checked route, but the child's own log says it now runs elsewhere.
    projection: { lastUsed: { provider: 'opencode-go', model: 'kimi-k3' }, next: null },
    descriptor: {
      version: 3,
      mode: 'continuable',
      provider: 'spawn',
      label: 'cold',
      agentProvider: OPENCODE.provider,
      agentModel: OPENCODE.model,
    },
  });
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => observation } });
  apply(ctx, { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION' && /opencode-go\/kimi-k3/.test(error.message),
  );
  assert.equal(service.calls.length, 0);
});

test('D7 a cold child without a session query service is rejected, not assumed', async () => {
  const service = makeService();
  apply(makeContext({ service }), { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL }),
    (error) => error.code === 'UNKNOWN_ROUTE' && /无法确认/.test(error.message),
  );
  assert.equal(service.calls.length, 0);
});

test('D8 an unreadable persisted session is rejected', async () => {
  const service = makeService();
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => { throw new Error('torn log'); } } });
  apply(ctx, { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL }),
    (error) => error.code === 'UNKNOWN_ROUTE',
  );
  assert.equal(service.calls.length, 0);
});

test('D9 the UI prompt path is gated the same way', async () => {
  const service = makeService();
  const child = makeLiveChild({ provider: 'ai12mini', model: 'gpt-6.1-sol' });
  apply(makeContext({ service, agents: { get: () => child } }), { logDecisions: false });
  await assert.rejects(
    () => service.prompt({ parentSessionId: 'session-main', childSessionId: 'child-live', content: [], delivery: 'queue' }, SIGNAL),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION',
  );
  assert.equal(service.calls.length, 0);

  const ok = makeService();
  apply(makeContext({ service: ok, agents: { get: () => makeLiveChild(OPENCODE) } }), { logDecisions: false });
  await ok.prompt({ parentSessionId: 'session-main', childSessionId: 'child-live', content: [], delivery: 'queue' }, SIGNAL);
  assert.equal(ok.calls.length, 1);
});

test('D10 the switch off also opts continuations out and is logged', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    apply(makeContext({ service, settings: makeSettings({ enabled: false }), agents: { get: () => makeLiveChild(PARENT_ROUTE) } }), { logFile: log.file });
    await service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-live', 'go', { signal: SIGNAL });
    assert.equal(service.calls.length, 1);
    assert.ok(log.read().some((entry) => entry.event === 'optout' && entry.kind === 'send_message'));
  } finally {
    log.clean();
  }
});

test('D11 a non-continuable target is left to the runtime NOT_RESUMABLE path', async () => {
  const service = makeService();
  const observation = makeColdObservation({
    descriptor: { version: 3, mode: 'one-shot', provider: 'spawn', label: 'once' },
  });
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => observation } });
  apply(ctx, { logDecisions: false });
  await service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL });
  assert.equal(service.calls.length, 1, 'the runtime owns the NOT_RESUMABLE rejection');
});

test('D12 an unreadable route in a live child is rejected', async () => {
  const service = makeService();
  const child = { model: { current: () => undefined } };
  apply(makeContext({ service, agents: { get: () => child } }), { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-live', 'go', { signal: SIGNAL }),
    (error) => error.code === 'UNKNOWN_ROUTE',
  );
  assert.equal(service.calls.length, 0);
});

test('D13 a future descriptor version this gate cannot read is rejected', async () => {
  const service = makeService();
  const observation = makeColdObservation({
    descriptor: {
      version: 4,
      mode: 'continuable',
      provider: 'spawn',
      label: 'cold',
      agentProvider: 'opencode-go',
      agentModel: 'kimi-k3',
    },
  });
  const ctx = makeContext({ service, sessionQuery: { observeSession: async () => observation } });
  apply(ctx, { logDecisions: false });
  await assert.rejects(
    () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-cold', 'wake', { signal: SIGNAL }),
    (error) => error.code === 'UNKNOWN_ROUTE' && /v3/.test(error.message),
  );
  assert.equal(service.calls.length, 0);
});

// ── Part E: lifecycle (single install), fail-safe mount and audit ──────────────────────

test('E1 a mount records its fingerprint and methods; dispose records the unmount', () => {
  const service = makeService();
  const log = tempLog();
  try {
    const dispose = mountAndCapture(service, { config: { logFile: log.file } });
    const mount = log.read().find((entry) => entry.event === 'mount');
    assert.ok(mount, 'the mount must be logged');
    assert.match(mount.fingerprint, /^v1-[0-9a-f]+$/);
    assert.deepEqual(mount.methods, ['startActivation', 'sendMessage', 'prompt']);
    dispose();
    assert.ok(log.read().some((entry) => entry.event === 'unmount'));
  } finally {
    log.clean();
  }
});

test('E2 a service that exposes no raw instance is refused before anything is written', async () => {
  const service = makeService();
  const original = service.startActivation;
  const log = tempLog();
  try {
    // A value that is neither raw (no cordis.original) nor a tracked service: the gate cannot
    // prove which object the host registered, so it must refuse instead of guessing.
    const opaque = new Proxy(service, {
      get(target, property, receiver) {
        if (property === RAW) return undefined;
        return Reflect.get(target, property, receiver);
      },
    });
    const ctx = makeContext();
    ctx.subagents = opaque;
    assert.throws(() => apply(ctx, { logFile: log.file }), (error) => error.code === 'MOUNT_TARGET');
    assert.equal(service.startActivation, original, 'nothing may be written');
    assert.equal(service[Symbol.for('dsh.subagent-model-gate')], undefined);
    const failure = log.read().find((entry) => entry.event === 'mount-failed');
    assert.equal(failure.code, 'MOUNT_TARGET');
    // The undecorated service keeps working: the gate failed, delegation did not.
    const result = await activation(service);
    assert.equal(result.childId, 'child-1');
  } finally {
    log.clean();
  }
});

test('E3 a nested tracing layer is refused instead of decorating the wrong object', () => {
  const service = makeService();
  const original = service.startActivation;
  const log = tempLog();
  try {
    // `ctx.subagents` yields another traceable layer instead of the raw instance: writing through
    // it would land on the real service while the read-back identity check fails. The gate must
    // refuse up front, not half-mount.
    const inner = traceable(service);
    const outer = {
      [RAW]: inner,
      [TRACKER]: {},
      startActivation: original,
      getProvider: service.getProvider,
    };
    const ctx = makeContext();
    ctx.subagents = outer;
    assert.throws(() => apply(ctx, { logFile: log.file }), (error) => error.code === 'MOUNT_TARGET'
      && /cordis-original-is-another-traceable-layer/.test(error.message));
    assert.equal(service.startActivation, original);
    assert.equal(Object.hasOwn(service, Symbol.for('dsh.subagent-model-gate')), false);
    assert.equal(log.read().find((entry) => entry.event === 'mount-failed').code, 'MOUNT_TARGET');
  } finally {
    log.clean();
  }
});

test('E4 a value the host does not resolve back to the wrapper is rolled back, not half-mounted', async () => {
  const service = makeService();
  const original = service.startActivation;
  const log = tempLog();
  try {
    // The write lands on the raw service, but the context still resolves another function for the
    // seam (an intercept layer). The gate must undo its own writes and fail.
    const ctx = makeContext();
    ctx.subagents = new Proxy(service, {
      get(target, property, receiver) {
        if (property === RAW) return target;
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        if (property === 'startActivation') {
          return { value: original, configurable: true, enumerable: true, writable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    assert.throws(() => apply(ctx, { logFile: log.file }), (error) => error.code === 'MOUNT_UNVERIFIED');
    assert.equal(service.startActivation, original, 'the wrapper must be rolled back');
    assert.equal(Object.hasOwn(service, Symbol.for('dsh.subagent-model-gate')), false);
    assert.equal(log.read().find((entry) => entry.event === 'mount-failed').code, 'MOUNT_UNVERIFIED');
    const result = await activation(service);
    assert.equal(result.childId, 'child-1', 'delegation still reaches the runtime');
  } finally {
    log.clean();
  }
});

test('E5 a seam replaced by someone else is reported on dispose and never clobbered', () => {
  const service = makeService();
  const originalStart = service.startActivation;
  const originalPrompt = service.prompt;
  const log = tempLog();
  try {
    const dispose = mountAndCapture(service, { config: { logFile: log.file } });
    const foreign = async function foreignSendMessage() { return 'foreign'; };
    service.sendMessage = foreign;
    dispose();
    assert.equal(service.sendMessage, foreign, 'a foreign wrapper must not be overwritten');
    assert.equal(service.startActivation, originalStart, 'the seams the gate still owned are restored');
    assert.equal(service.prompt, originalPrompt);
    const unmount = log.read().find((entry) => entry.event === 'unmount');
    assert.deepEqual(unmount.overlaid, ['sendMessage']);
  } finally {
    log.clean();
  }
});

test('E6 the prompt section states the rule that runs, with no detached-gate wording', () => {
  const service = makeService();
  const ctx = makeContext({ service });
  let sectionText;
  ctx.systemPrompt = {
    section: ({ text }) => { sectionText = text; return () => {}; },
    getSectionOrder: () => 2800,
  };
  apply(ctx, { logDecisions: false });
  assert.match(sectionText(), /Subagent model gate \(host-enforced/);
  assert.match(sectionText(), /opencode-go\/deepseek-v4.1-flash/);
  assert.doesNotMatch(sectionText(), /DETACHED/);
});

test('E7 a delegation survives an unresolvable ctx.subagents (the gate never reads it at call time)', async () => {
  // The root cause of the previous version: the wrapper read `ctx.subagents` while the gate fiber
  // was failed, so every delegation died with "cannot get required service in inactive context".
  // The wrappers now close over the raw instance captured at mount time.
  const service = makeService();
  const ctx = makeContext({ service });
  apply(ctx, { logDecisions: false });
  Object.defineProperty(ctx, 'subagents', {
    get() { throw new Error('cannot get required service "subagents" in inactive context'); },
  });
  const result = await activation(service);
  assert.equal(result.childId, 'child-1');
  assert.deepEqual(service.calls[0].spec.request.agentOptions, OPENCODE);
});

test('E8 attempt is logged before the runtime starts and activated only after it returns', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    apply(makeContext({ service }), { logFile: log.file });
    await activation(service);
    const events = log.read();
    const attemptIndex = events.findIndex((entry) => entry.event === 'attempt');
    const activatedIndex = events.findIndex((entry) => entry.event === 'activated');
    assert.ok(attemptIndex >= 0 && activatedIndex > attemptIndex, 'attempt must precede activated');
    assert.ok(events[activatedIndex].child, 'the activated line must carry the child id tail');
  } finally {
    log.clean();
  }
});

test('E9 a runtime failure is logged as failed and rethrown', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    service.startActivation = async () => { throw Object.assign(new Error('child creation failed'), { code: 'INTERNAL' }); };
    apply(makeContext({ service }), { logFile: log.file });
    await assert.rejects(() => activation(service), /child creation failed/);
    const events = log.read();
    assert.ok(events.some((entry) => entry.event === 'failed' && entry.code === 'INTERNAL'));
    assert.ok(!events.some((entry) => entry.event === 'activated'));
  } finally {
    log.clean();
  }
});

test('E10 a rejected delegation is recorded and no prompt body reaches the log', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    apply(makeContext({ service }), { logFile: log.file });
    await assert.rejects(
      () => service.startActivation({
        provider: 'spawn',
        label: 'test',
        request: {
          prompt: [{ type: 'text', text: 'SECRET-PROMPT-BODY' }],
          parent: makeParent(),
          agentOptions: { provider: 'ai12mini', model: 'gpt-6.1-sol' },
        },
        delivery: 'parent',
      }),
      (error) => error.code === 'NOT_ALLOWED',
    );
    const raw = fs.readFileSync(log.file, 'utf8');
    assert.ok(raw.includes('"event":"reject"'));
    assert.ok(!raw.includes('SECRET-PROMPT-BODY'), 'the audit log must never contain prompt content');
  } finally {
    log.clean();
  }
});

test('E11 a policy read failure on the continuation path is logged', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    apply(makeContext({ service, settingsMissing: true }), { logFile: log.file });
    await assert.rejects(
      () => service.sendMessage({ session: { header: { id: 'session-main' } } }, 'child-live', 'go', { signal: SIGNAL }),
      (error) => error.code === 'POLICY_UNAVAILABLE',
    );
    assert.ok(log.read().some((entry) => entry.event === 'policy-error' && entry.kind === 'send_message'));
  } finally {
    log.clean();
  }
});

test('E12 the audit log records the seed probe and the current parent route when they differ', async () => {
  const log = tempLog();
  try {
    const service = makeService();
    const parent = makeParent({
      seedRoute: OPENCODE,
      inFlight: { provider: 'opencode-go', model: 'kimi-k3' },
      modelCurrent: { provider: 'opencode-go', model: 'kimi-k3' },
    });
    apply(makeContext({ service }), { logFile: log.file });
    await activation(service, { provider: 'fork', parent });
    const attempt = log.read().find((entry) => entry.event === 'attempt');
    assert.equal(attempt.probe, 'seed');
    assert.equal(attempt.route, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(attempt.currentRoute, 'opencode-go/kimi-k3');
  } finally {
    log.clean();
  }
});

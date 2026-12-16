/**
 * Integration against the REAL host selection service: imports
 * `@deepseek-ai/dsh-tool-subagent/model-selection-settings` (version 0.2.2-rc.1, extracted from
 * the installed app.asar into ./runtime) and drives the gate with
 * `SubagentModelSelectionConfig.prototype.current()` rather than a stub.
 *
 * Skips when ./runtime is absent (extract with maintenance/…/extract-runtime.mjs).
 *
 * Run: node --test test/real-settings.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { apply } from '../index.js';

const ENTRY = new URL('./runtime/node_modules/@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js', import.meta.url);
const available = fs.existsSync(ENTRY);
const skip = available ? false : 'extracted runtime not present (run extract-runtime.mjs)';

const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const API12 = { provider: 'api12', model: 'deepseek-v4.1-flash' };
/** cordis 4.1 exposes the raw service instance under this key; the gate decorates that instance. */
const RAW = Symbol.for('cordis.original');

/**
 * Stand-in for cordis's tracing proxy: a fresh Proxy per read, `cordis.original` returns the raw
 * instance the gate decorates. `test/cordis-mount.test.mjs` runs the same contract on real cordis.
 */
function traceable(service) {
  return new Proxy(service, {
    get(target, property, receiver) {
      if (property === RAW) return target;
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return function traced(...args) {
        return value.apply(target, args);
      };
    },
  });
}

async function loadService() {
  const mod = await import(pathToFileURL(ENTRY.pathname.slice(1)).href);
  return mod.SubagentModelSelectionConfig;
}

/** Build a live-shaped settings service from the real class (config refs stand in for schemastery refs). */
function instantiate(ConfigClass, enabled, allowedModels) {
  const instance = Object.create(ConfigClass.prototype);
  instance.config = {
    enabled: { get: () => enabled },
    allowedModels: { get: () => allowedModels },
  };
  return instance;
}

function makeService() {
  const calls = [];
  return {
    calls,
    getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
    async startActivation(spec) {
      calls.push(spec);
      return { childId: `child-${calls.length}` };
    },
    async sendMessage() {
      return 'message-id';
    },
  };
}

function makeCtx(service, settings) {
  const ctx = {
    subagents: traceable(service),
    __lastDisposer: undefined,
    get: (name) => (name === 'subagentModelSelection' ? settings : undefined),
    effect(callback) {
      const dispose = callback();
      ctx.__lastDisposer = () => dispose?.();
      return ctx.__lastDisposer;
    },
  };
  return ctx;
}

const parent = {
  options: {},
  session: {
    header: { id: 'session-parent-real' },
    requestHeader: () => ({ config: { provider: 'ai12-gemini', model: 'gemini-3.8-flash' } }),
    // Same shape the fork backend seeds: one completed turn whose header names the route.
    snapshotEvents: () => [
      { type: 'turn/start', seq: 0 },
      { type: 'request/header', seq: 1, data: { header: { config: { provider: 'ai12-gemini', model: 'gemini-3.8-flash' } } } },
      { type: 'turn/end', seq: 2 },
    ],
  },
};

function activate(service, agentOptions) {
  return service.startActivation({
    provider: 'spawn',
    request: { prompt: [{ type: 'text', text: 'task' }], parent, ...(agentOptions === undefined ? {} : { agentOptions }) },
    delivery: 'parent',
  });
}

test('real settings: one checked route auto-selects it for an omitted selection', { skip }, async () => {
  const ConfigClass = await loadService();
  const service = makeService();
  apply(makeCtx(service, instantiate(ConfigClass, true, [OPENCODE])), { logDecisions: false });
  await activate(service);
  assert.deepEqual(service.calls[0].request.agentOptions, OPENCODE);
});

test('real settings: two checked routes reject an omitted selection', { skip }, async () => {
  const ConfigClass = await loadService();
  const service = makeService();
  apply(makeCtx(service, instantiate(ConfigClass, true, [OPENCODE, API12])), { logDecisions: false });
  await assert.rejects(() => activate(service), (error) => error.code === 'CHOOSE_EXPLICITLY');
  assert.equal(service.calls.length, 0);
});

test('real settings: zero checked routes surfaces the real configuration error', { skip }, async () => {
  const ConfigClass = await loadService();
  const service = makeService();
  apply(makeCtx(service, instantiate(ConfigClass, true, [])), { logDecisions: false });
  await assert.rejects(
    () => activate(service),
    (error) => error.code === 'CONFIG_ERROR' && error.message.includes('requires at least one allowed model'),
  );
  assert.equal(service.calls.length, 0);
});

test('real settings: an unchecked explicit route is rejected with the real allowed list', { skip }, async () => {
  const ConfigClass = await loadService();
  const service = makeService();
  apply(makeCtx(service, instantiate(ConfigClass, true, [OPENCODE])), { logDecisions: false });
  await assert.rejects(
    () => activate(service, { provider: 'ai12mini', model: 'gpt-6.1-sol' }),
    (error) => error.code === 'NOT_ALLOWED' && error.message.includes('opencode-go/deepseek-v4.1-flash'),
  );
  assert.equal(service.calls.length, 0);
});

test('real settings: the disabled switch leaves the inherited route alone', { skip }, async () => {
  const ConfigClass = await loadService();
  const service = makeService();
  apply(makeCtx(service, instantiate(ConfigClass, false, [])), { logDecisions: false });
  await activate(service);
  assert.equal(service.calls[0].request.agentOptions, undefined, 'no rewriting while the feature is off');
});

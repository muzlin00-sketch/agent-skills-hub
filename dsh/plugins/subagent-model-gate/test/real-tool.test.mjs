/**
 * Real-code integration: mounts the actual `@deepseek-ai/dsh-tool-subagent` 0.2.2-rc.1 `apply()`
 * (extracted from the installed app.asar) on a stand-in host context, then drives the
 * registered `subagent` tool the way the model calls it.
 *
 * This pins the observed defect in the shipped code rather than in a paraphrase of it:
 *   R1  `config.modelSelection` alone decides whether the tool even offers provider/model
 *   R2  omitting provider/model skips the allowlist entirely -> the child inherits the
 *       parent route (this is what 115 of 118 recorded delegations did)
 *   R3  an explicit unchecked route is rejected
 *   R4/R5  explicit routes that pass the check reach the runtime
 *   R7  with the gate mounted on the same context, the same omitted call now reaches the
 *       runtime pinned to the single checked route
 *
 * Skips when ./runtime is absent.
 * Run: node --test test/real-tool.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { apply as applyGate } from '../index.js';

const TOOL = new URL('./runtime/node_modules/@deepseek-ai/dsh-tool-subagent/lib/index.js', import.meta.url);
const CONTROL = new URL('./runtime/node_modules/@deepseek-ai/dsh-tool-subagent-control/lib/index.js', import.meta.url);
const skip = fs.existsSync(TOOL) ? false : 'extracted runtime not present (run extract-runtime.mjs)';
const skipControl = fs.existsSync(CONTROL) ? skip : 'extracted subagent-control not present';

const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const API12 = { provider: 'api12', model: 'deepseek-v4.1-flash' };
const PARENT_ROUTE = { provider: 'ai12-gemini', model: 'gemini-3.8-flash' };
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

async function loadTool() {
  return import(pathToFileURL(TOOL.pathname.slice(1)).href);
}

/** Mount the real model-facing subagent control tools; returns the send_message definition. */
async function mountControl(host) {
  const control = await import(pathToFileURL(CONTROL.pathname.slice(1)).href);
  await control.apply(host.ctx, {});
  const definition = host.tools.find((candidate) => candidate.name === 'send_message');
  assert.ok(definition, 'send_message was not registered');
  return definition;
}

/** Instantiate one real backend provider through its shipped plugin entry point. */
async function loadProvider(packageName, providerName) {
  const moduleUrl = new URL(`./runtime/node_modules/@deepseek-ai/${packageName}/lib/index.js`, import.meta.url);
  const mod = await import(pathToFileURL(moduleUrl.pathname.slice(1)).href);
  let provider;
  mod.apply({ subagents: { registerProvider: (value) => { provider = value; } } }, { providerName });
  return provider;
}

/** Stand-in host: only the members the real tool touches. */
function makeHost({ policy, agentOptions, provider = 'spawn', inheritsParentContext = false } = {}) {
  const activations = [];
  const preflights = [];
  const tools = [];
  const messages = [];
  const liveAgents = new Map();
  const listeners = new Map();
  // One stable provider identity: the real tool re-reads getProvider() after the route preflight.
  const providerObject = {
    name: provider,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    inheritsParentContext,
    prepareContinuable: () => Promise.resolve({}),
  };
  const service = {
    activations,
    messages,
    getProvider: (name) => (name === provider ? providerObject : undefined),
    resolveMaxDepth: () => undefined,
    async startActivation(spec) {
      activations.push(spec);
      return { childId: `child-${activations.length}` };
    },
    async sendMessage(sender, targetId, content, options) {
      messages.push({ sender, targetId, content, options });
      return 'message-id';
    },
  };
  const settings = {
    current: () => ({
      enabled: policy !== undefined,
      allowedModels: policy ?? [],
    }),
  };
  const llm = {
    async resolveCallConfig(config) {
      preflights.push(config);
    },
  };
  const persisted = { observeSession: undefined };
  const ctx = {
    subagents: traceable(service),
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
    sessionProjections: {
      // The real projection reader: undefined means "no recorded policy for this Session".
      register: async () => ({ stateOf: () => policy }),
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
      getSectionOrder: () => 2800,
      getContextOrder: () => 120,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    on(event, listener) { listeners.set(event, listener); return () => {}; },
    effect(callback) { const dispose = callback(); return () => dispose?.(); },
    get(name) {
      if (name === 'subagentModelSelection') return settings;
      if (name === 'llm') return llm;
      if (name === 'agents') return { get: (id) => liveAgents.get(id) };
      if (name === 'sessionQuery') return persisted.observeSession === undefined ? undefined : persisted;
      return undefined;
    },
  };
  const parent = {
    options: {},
    session: {
      header: { id: 'session-parent-real', delegationDepth: 0 },
      requestHeader: () => ({ config: { ...PARENT_ROUTE } }),
      // The real fork seed prefix: one completed turn whose request header owns the route.
      snapshotEvents: () => [
        { type: 'turn/start', seq: 0 },
        { type: 'request/header', seq: 1, data: { header: { config: { ...PARENT_ROUTE } } } },
        { type: 'turn/end', seq: 2 },
      ],
    },
  };
  return { ctx, service, tools, preflights, messages, parent, agentOptions, liveAgents, listeners, persisted };
}

/** Move the parent's completed-turn seed (and live header) to one route. */
function setParentRoute(host, route, { pending = null } = {}) {
  const events = [
    { type: 'turn/start', seq: 0 },
    { type: 'request/header', seq: 1, data: { header: { config: { ...route } } } },
  ];
  if (pending !== null) events.push({ type: 'model/selection', seq: 2, data: { ...pending } });
  events.push({ type: 'turn/end', seq: events.length });
  host.parent.session.snapshotEvents = () => events;
  host.parent.session.requestHeader = () => ({ config: { ...route } });
  return host;
}

const SIGNAL = { throwIfAborted() {}, aborted: false };

async function mountTool(host, config = { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true }) {
  const tool = await loadTool();
  await tool.apply(host.ctx, config);
  const definition = host.tools.find((candidate) => candidate.name === config.toolName);
  assert.ok(definition, `tool ${config.toolName} was not registered`);
  return definition;
}

function parametersOf(definition) {
  return definition.parameters?.properties ?? {};
}

test('R1 without modelSelection the tool never offers provider/model (the profile patch keys were inert)', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  const definition = await mountTool(host, {
    provider: 'spawn',
    toolName: 'subagent',
    modelSelectionSettings: true,
    backgroundMode: 'continuable',
  });
  const parameters = parametersOf(definition);
  assert.equal(parameters.provider, undefined);
  assert.equal(parameters.model, undefined);
  assert.ok(parameters.prompt, 'the tool itself did register');
});

test('R1b with modelSelection the tool offers provider/model', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  const definition = await mountTool(host);
  const parameters = parametersOf(definition);
  assert.ok(parameters.provider, 'provider parameter must exist');
  assert.ok(parameters.model, 'model parameter must exist');
  assert.ok(parameters.reasoning_effort, 'reasoning_effort parameter must exist');
});

test('R2 omitted provider/model skips the allowlist and the child inherits the parent route', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  const definition = await mountTool(host);
  await definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL });
  assert.equal(host.service.activations.length, 1);
  const spec = host.service.activations[0];
  assert.equal(spec.request.agentOptions, undefined, 'the runtime then inherits the parent provider/model');
  assert.equal(host.preflights.length, 0, 'no route preflight runs for an omitted selection');
});

test('R3 an explicit unchecked route is rejected', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  const definition = await mountTool(host);
  await assert.rejects(
    () => definition.execute(
      { description: 'test', prompt: 'do it', provider: 'ai12mini', model: 'gpt-6.1-sol' },
      { agent: host.parent, signal: SIGNAL },
    ),
    (error) => /is not allowed for this Session/.test(error.message),
  );
  assert.equal(host.service.activations.length, 0);
});

test('R4 an explicit checked route passes the allowlist and is preflighted', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE, API12] });
  const definition = await mountTool(host);
  await definition.execute(
    { description: 'test', prompt: 'do it', provider: API12.provider, model: API12.model },
    { agent: host.parent, signal: SIGNAL },
  );
  assert.equal(host.service.activations.length, 1);
  assert.equal(host.service.activations[0].request.agentOptions.provider, API12.provider);
  assert.equal(host.preflights.length, 1);
});

test('R5 with no recorded policy, an explicit route is limited to the parent route', { skip }, async () => {
  const host = makeHost({ policy: undefined });
  const definition = await mountTool(host);
  await assert.rejects(
    () => definition.execute(
      { description: 'test', prompt: 'do it', provider: OPENCODE.provider, model: OPENCODE.model },
      { agent: host.parent, signal: SIGNAL },
    ),
    (error) => /without a recorded model-selection policy/.test(error.message),
  );
});

test('R7 gate + real tool: the same omitted call now reaches the runtime pinned to the checked route', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountTool(host);
  await definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL });
  assert.equal(host.service.activations.length, 1);
  assert.deepEqual(host.service.activations[0].request.agentOptions, OPENCODE);
});

test('R8 gate + real tool: multiple checked routes block the same omitted call', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE, API12] });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountTool(host);
  await assert.rejects(
    () => definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL }),
    (error) => error.code === 'CHOOSE_EXPLICITLY',
  );
  assert.equal(host.service.activations.length, 0);
});

test('R9 gate + real fork tool: an unchecked parent route blocks the fork instead of faking a switch', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE], provider: 'fork', inheritsParentContext: true });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountTool(host, { provider: 'fork', toolName: 'subagent_fork' });
  await assert.rejects(
    () => definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED' && error.message.includes('ai12-gemini/gemini-3.8-flash'),
  );
  assert.equal(host.service.activations.length, 0);
});

test('R10 gate + real fork tool: a checked parent route lets the fork through untouched', { skip }, async () => {
  const host = makeHost({ policy: [OPENCODE], provider: 'fork', inheritsParentContext: true });
  setParentRoute(host, OPENCODE);
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountTool(host, { provider: 'fork', toolName: 'subagent_fork' });
  await definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL });
  assert.equal(host.service.activations.length, 1);
  assert.equal(host.service.activations[0].request.agentOptions, undefined, 'the fork child keeps the parent route');
});

test('R11 gate + real fork tool: a pending seed selection outranks a checked header', { skip }, async () => {
  // The parent's completed-turn seed records an unchecked selection; requestHeader() still names
  // the checked route. The real fork tool must be stopped by the seed fold, not by the header.
  const host = makeHost({ policy: [OPENCODE], provider: 'fork', inheritsParentContext: true });
  setParentRoute(host, PARENT_ROUTE, { pending: { provider: 'opencode-go', model: 'kimi-k3' } });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountTool(host, { provider: 'fork', toolName: 'subagent_fork' });
  await assert.rejects(
    () => definition.execute({ description: 'test', prompt: 'do it' }, { agent: host.parent, signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED' && error.message.includes('opencode-go/kimi-k3'),
  );
  assert.equal(host.service.activations.length, 0);
});

test('R12 gate + real send_message tool: an unchecked live child route rejects the message', { skip: skipControl }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  host.liveAgents.set('child-9', {
    id: 'child-9',
    model: { current: () => ({ provider: 'ai12mini', model: 'gpt-6.1-sol' }) },
  });
  const serviceSendMessage = host.service.sendMessage;
  applyGate(host.ctx, { logDecisions: false });
  assert.notEqual(host.service.sendMessage, serviceSendMessage, 'the gate must decorate sendMessage');
  const definition = await mountControl(host);
  await assert.rejects(
    () => definition.execute({ agent_id: 'child-9', message: 'continue' }, { agent: host.parent, signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION' && /ai12mini\/gpt-6.1-sol/.test(error.message),
  );
  assert.equal(host.messages.length, 0, 'the message must not reach the runtime');
});

test('R13 gate + real send_message tool: a checked live child route is delivered', { skip: skipControl }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  host.liveAgents.set('child-9', { id: 'child-9', model: { current: () => ({ ...OPENCODE }) } });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountControl(host);
  const result = await definition.execute({ agent_id: 'child-9', message: 'continue' }, { agent: host.parent, signal: SIGNAL });
  assert.equal(result.messageId, 'message-id');
  assert.equal(host.messages.length, 1);
});

test('R14 gate + real send_message tool: a cold child whose descriptor route is unchecked is rejected', { skip: skipControl }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  host.persisted.observeSession = async () => ({
    header: { id: 'child-cold', parentSession: 'session-parent-real', origin: 'subagent' },
    inheritedEventCount: 0,
    events: [{
      type: 'subagent/descriptor',
      seq: 0,
      data: {
        version: 3,
        mode: 'continuable',
        provider: 'spawn',
        label: 'cold',
        agentProvider: 'ai12mini',
        agentModel: 'gpt-6.1-sol',
      },
    }],
  });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountControl(host);
  await assert.rejects(
    () => definition.execute({ agent_id: 'child-cold', message: 'wake' }, { agent: host.parent, signal: SIGNAL }),
    (error) => error.code === 'NOT_ALLOWED_CONTINUATION' && /ai12mini\/gpt-6.1-sol/.test(error.message),
  );
  assert.equal(host.messages.length, 0);
});

test('R15 gate + real send_message tool: a cold child on a checked projected route is delivered', { skip: skipControl }, async () => {
  const host = makeHost({ policy: [OPENCODE] });
  host.persisted.observeSession = async () => ({
    header: { id: 'child-cold', parentSession: 'session-parent-real', origin: 'subagent' },
    inheritedEventCount: 0,
    events: [{
      type: 'subagent/descriptor',
      seq: 0,
      data: {
        version: 3,
        mode: 'continuable',
        provider: 'spawn',
        label: 'cold',
        agentProvider: OPENCODE.provider,
        agentModel: OPENCODE.model,
      },
    }],
  });
  applyGate(host.ctx, { logDecisions: false });
  const definition = await mountControl(host);
  const result = await definition.execute({ agent_id: 'child-cold', message: 'wake' }, { agent: host.parent, signal: SIGNAL });
  assert.equal(result.messageId, 'message-id');
  assert.equal(host.messages.length, 1);
});

test('R16 the real in-process backends really declare the capability and seed shape the gate probes', { skip }, async () => {
  const fork = await loadProvider('dsh-subagent-fork-in-process', 'fork');
  assert.equal(fork.inheritsParentContext, true);
  assert.equal(fork.capabilities.agentOptions, true);

  const emptyParent = { session: { snapshotEvents: () => [] } };
  assert.deepEqual(await fork.prepareContinuable({ parent: emptyParent }), {}, 'no completed turn means no seed');

  const events = [
    { type: 'turn/start', seq: 0 },
    { type: 'request/header', seq: 1, data: { header: { config: { ...OPENCODE } } } },
    { type: 'turn/end', seq: 2 },
    { type: 'turn/start', seq: 3 },
    { type: 'tool/call', seq: 4 },
  ];
  const seeded = await fork.prepareContinuable({ parent: { session: { snapshotEvents: () => events } } });
  assert.deepEqual(seeded.seed.map((event) => event.seq), [0, 1, 2], 'the seed ends at the last turn/end');
  assert.equal(seeded.seed.length, 3);

  const spawn = await loadProvider('dsh-subagent-spawn-in-process', 'spawn');
  assert.equal(spawn.inheritsParentContext, false);
  assert.deepEqual(await spawn.prepareContinuable(), {}, 'spawn never seeds parent context');
});

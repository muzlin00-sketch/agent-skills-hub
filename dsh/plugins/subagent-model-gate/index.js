/**
 * dsh-subagent-model-gate — host-side gate that keeps every subagent on a route
 * checked in Plugins → 子智能体 → 模型选择 (the host `subagentModelSelection` service).
 *
 * Why this exists
 * ---------------
 * `@deepseek-ai/dsh-tool-subagent` (0.2.2-rc.1) enforces the checked list only when the
 * model explicitly passes `provider`/`model`/`reasoning_effort`
 * (`assertAllowedModelSelection()` returns early otherwise). Every delegation that omits
 * them inherits the parent session's route, so a child can run on a model that was never
 * checked — and `subagent_fork` / `workflow` cannot pass a route at all.
 *
 * This plugin decorates the seams every backend funnels through:
 *
 *   - `ctx.subagents.startActivation(spec)` — creation. One resolution rule:
 *       explicit route, checked      -> pass through unchanged
 *       explicit route, unchecked    -> reject with the allowed list (never substituted)
 *       provider xor model           -> reject (it would fall back to inheritance)
 *       omitted, exactly 1 checked   -> select that route for the child
 *       omitted, more than 1 checked -> reject and ask for an explicit choice
 *       enabled, 0 checked           -> configuration error
 *       route-locked backend         -> only the inherited route is legitimate, so it must be
 *                                       checked; the gate never pretends to have switched it
 *   - `ctx.subagents.sendMessage(sender, targetId, …)` — model `send_message`.
 *   - `ctx.subagents.prompt(request, …)` — UI/host prompt into a child session (the path that
 *     cold-resumes an evicted child).
 *     Both continuation seams check the route the child will *really* run on and reject when
 *     that route is no longer checked. They never re-resolve or silently switch a child; the
 *     durable descriptor is what cold resume reuses.
 *
 * Route-locked means the backend declares `inheritsParentContext: true` (today: `provider: fork`).
 * Such a child is seeded with the parent's events through the last `turn/end`; the child's
 * `modelSelection` projection is folded over that seed and `pending ?? lastUsed` outranks the
 * creation options at request time. The inherited route is therefore computed from the same
 * completed-turn prefix the seed is built from — *not* from `requestHeader()` alone, which also
 * sees the in-flight turn, and *not* from `parent.model.current()`, which is the parent's current
 * state and can include a selection recorded after the seed boundary.
 *
 * A backend that declares `inheritsParentContext` but has no completed turn produces an empty
 * seed (`prepareContinuable` returns `{}`), so its child is not seeded and the creation options
 * own the route; the gate treats that case as switchable instead of rejecting a route it can
 * actually set.
 *
 * Continuations never start an activation. Gating them needs the route the live or persisted
 * child will use:
 *   - live child  -> `agent.model.current()` (pending ?? lastUsed ?? creation options)
 *   - cold child  -> the persisted `modelSelection` projection, then the descriptor's recorded
 *                    agentProvider/agentModel
 * Unreadable route, missing services and unparseable policy state are rejected, never assumed
 * allowed.
 *
 * How the decoration works (and why it is one install, not a stack)
 * -----------------------------------------------------------------
 * cordis 4.1 hands out `ctx.subagents` through `getTraceable()`: every read builds a *new*
 * tracing Proxy, and every function read is a fresh shadow-method Proxy. Identity through that
 * proxy is therefore never stable, so the gate does not decorate it. It resolves the raw service
 * instance once (`Symbol.for('cordis.original')`, the escape hatch `createTraceable()` exposes),
 * writes own-property wrappers on that instance and verifies — through the context — that the
 * host resolves the wrappers it just wrote.
 *
 * If the raw instance cannot be resolved (a future cordis that dropped the symbol, a nested
 * tracing layer, a non-service value) the gate refuses **before writing anything**: `apply()`
 * throws, the plugin fiber fails visibly (`mount-failed` in the log) and subagent delegation
 * keeps working on the undecorated service. There is no half-mounted state and no silent
 * fail-open.
 *
 * Mount and unmount are driven by cordis itself: `inject = ['subagents']` makes the fiber
 * unload (restoring the original methods) when the service instance goes away and reload (fresh
 * decoration of the new instance) when another one is provided. Nothing here watches for service
 * replacement, counts mounts or takes over an older generation.
 *
 * Every mount, unmount, decision and failure appends one line to `gate.log` (or `config.logFile`);
 * no prompt body or credential is logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'subagent-model-gate';
/**
 * Activation interception needs the subagent runtime. cordis also uses this list to unload and
 * re-apply the gate when the `subagents` implementation instance changes, which is why there is
 * no service watcher in this file.
 */
export const inject = ['subagents'];

/** Marks an instance this module decorated; the value is the live install state. */
const INSTALLED = Symbol.for('dsh.subagent-model-gate');
/** `createTraceable()` returns the underlying value for this key; the only way back to the raw service. */
const RAW = Symbol.for('cordis.original');
/** Owned by every cordis `Service` instance; tells "a service value" from "some random object". */
const TRACKER = Symbol.for('cordis.tracker');
/** The seams every delegation funnels through. */
const GATED = ['startActivation', 'sendMessage', 'prompt'];

const here = path.dirname(fileURLToPath(import.meta.url));

/** Rejection raised before the runtime reserves any child resource. */
class GateError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SubagentModelGateError';
    this.code = code;
  }
}

const routeOf = (route) => `${route.provider}/${route.model}`;
const renderRoutes = (routes) => routes.map(routeOf).join(', ');
const sameRoute = (left, right) => left !== undefined && right !== undefined
  && left.provider === right.provider && left.model === right.model;
/** Name the backend in a rejection so the model can pick the right tool instead. */
const describeBackend = (options) => (options?.backend === undefined ? '该后端' : `后端 "${options.backend}"`);
/** Last 8 characters identify a session in a log line without recording the whole durable id. */
const tailOf = (id) => (typeof id === 'string' ? id.slice(-8) : undefined);
const errorCode = (error) => (typeof error?.code === 'string' ? error.code : undefined);

/** Log-safe error facts: GateError messages are ours; foreign messages may carry provider text. */
function errorFacts(error) {
  const facts = { name: error?.name, gate: error instanceof GateError };
  const code = errorCode(error);
  if (code !== undefined) facts.code = code;
  if (error instanceof GateError) facts.message = String(error.message);
  return facts;
}

/** A plain provider/model selection, or undefined when the value is not one. */
function selectionOf(value) {
  if (value === null || typeof value !== 'object') return undefined;
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') return undefined;
  if (value.provider.length === 0 || value.model.length === 0) return undefined;
  return {
    provider: value.provider,
    model: value.model,
    ...typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {},
  };
}

/** `sameModelSelection` from dsh-agent: absent effort is its own value. */
function sameSelection(left, right) {
  return left === right || (left !== null && right !== null && left !== undefined && right !== undefined
    && left.provider === right.provider && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort);
}

/**
 * Read the checked list from the live host settings.
 * Mirrors `SubagentModelSelectionConfig.current()`: a switched-off feature means the user opted
 * out, while enabled-with-zero or an unreadable/malformed answer is a configuration error.
 * A missing service is NOT an opt-out: the gate cannot know the list and rejects.
 * @returns {{state: 'on', routes: {provider: string, model: string}[]} | {state: 'off'}}
 */
function readPolicy(ctx) {
  const service = ctx.get?.('subagentModelSelection');
  if (service === undefined || service === null || typeof service.current !== 'function') {
    throw new GateError(
      '子代理选模配置错误：宿主没有可用的 subagentModelSelection 服务（设置 → 插件 → 子智能体 → 模型选择）。' +
        '无法确认允许清单，已拒绝本次派发，不会静默继承父会话模型。',
      'POLICY_UNAVAILABLE',
    );
  }
  let current;
  try {
    current = service.current();
  } catch (error) {
    throw new GateError(
      '子代理选模配置错误：读取模型选择失败（' +
        `${error?.message ?? error}）。请在 设置 → 插件 → 子智能体 → 模型选择 里检查勾选；` +
        '在配置可读之前不会放行任何子代理派发。',
      'CONFIG_ERROR',
    );
  }
  if (current === null || typeof current !== 'object' || typeof current.enabled !== 'boolean') {
    throw new GateError(
      '子代理选模配置错误：模型选择服务返回了无法识别的结构（缺少 enabled）。已拒绝本次派发，不会静默放行。',
      'CONFIG_ERROR',
    );
  }
  if (current.enabled === false) return { state: 'off' };
  if (!Array.isArray(current.allowedModels)) {
    throw new GateError(
      '子代理选模配置错误：模型选择服务没有返回 allowedModels 清单。已拒绝本次派发，不会静默放行。',
      'CONFIG_ERROR',
    );
  }
  const routes = current.allowedModels.map((route) => selectionOf(route));
  if (routes.some((route) => route === undefined)) {
    throw new GateError(
      '子代理选模配置错误：勾选清单里有不合法的模型条目（需要 provider 与 model 字符串）。已拒绝本次派发，不会静默放行。',
      'CONFIG_ERROR',
    );
  }
  if (routes.length === 0) {
    throw new GateError(
      '子代理选模配置错误：已开启模型选择，但没有任何勾选的模型。请在 设置 → 插件 → 子智能体 → 模型选择 里勾选至少一个模型。',
      'CONFIG_ERROR',
    );
  }
  return { state: 'on', routes: routes.map(({ provider, model }) => ({ provider, model })) };
}

/**
 * The route a child inherits through its creation options.
 * Same precedence as `parentAgentOptionsForDelegation`: the latest request header owns the
 * route; creation options are the fallback before the first request and for non-route fields.
 */
function creationRoute(parent) {
  let header;
  try {
    header = parent?.session?.requestHeader?.();
  } catch (error) {
    throw new GateError(
      '子代理选模错误：无法读取父会话最近一次的请求头（' + `${error?.message ?? error}` + '），' +
        '因此无法确认子代理会继承哪个路由。已拒绝本次派发。',
      'UNKNOWN_ROUTE',
    );
  }
  const config = header?.config;
  const source = config ?? parent?.options ?? {};
  return {
    provider: source.provider,
    model: source.model,
    reasoningEffort: source.reasoningEffort,
    source: config === undefined ? 'options' : 'request-header',
  };
}

/**
 * Fold the parent's `modelSelection` projection over a prefix — the same fold dsh-agent applies
 * to the child's seeded log, so the result is the route the seeded child will request with.
 * @param events - session events in log order.
 * @param endExclusive - exclusive prefix length; the fork seed is `[0, lastTurnEnd]`.
 * @returns the pending/last-used selection, or null when the prefix records none.
 */
function foldSelection(events, endExclusive) {
  let pending = null;
  let lastUsed = null;
  const end = Math.min(endExclusive, events.length);
  for (let index = 0; index < end; index += 1) {
    const event = events[index];
    if (event?.type === 'model/selection') {
      const selection = selectionOf(event.data);
      if (selection !== undefined && !sameSelection(pending, selection)) pending = selection;
      continue;
    }
    if (event?.type !== 'request/header') continue;
    const header = event.data?.header;
    const config = header?.config;
    if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') continue;
    const selection = selectionOf({
      provider: config.provider,
      model: config.model,
      reasoningEffort: header?.adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort,
    });
    if (selection === undefined) continue;
    lastUsed = selection;
    if (sameSelection(pending, selection)) pending = null;
  }
  return pending ?? lastUsed;
}

/**
 * The route a seeded child really inherits, read from the parent session through the same prefix
 * `dsh-subagent-fork-in-process#completedTurnPrefix` seeds: events through the last `turn/end`.
 * @returns {{seeded: boolean, route: object | null, eventCount: number}}
 */
function seededRoute(parent) {
  const session = parent?.session;
  if (typeof session?.snapshotEvents !== 'function') {
    throw new GateError(
      '子代理选模错误：无法读取父会话的完成轮次（session.snapshotEvents 不可用），' +
        '因此无法确认 route-locked 子代理真正会继承的路由。已拒绝本次派发，不会假装改过模型。',
      'UNKNOWN_ROUTE',
    );
  }
  let events;
  try {
    events = session.snapshotEvents();
  } catch (error) {
    throw new GateError(
      '子代理选模错误：读取父会话事件失败（' + `${error?.message ?? error}` + '），' +
        '无法确认 route-locked 子代理真正会继承的路由。已拒绝本次派发。',
      'UNKNOWN_ROUTE',
    );
  }
  if (!Array.isArray(events)) {
    throw new GateError(
      '子代理选模错误：父会话没有返回事件列表，无法确认 route-locked 子代理真正会继承的路由。已拒绝本次派发。',
      'UNKNOWN_ROUTE',
    );
  }
  let boundary = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/end') {
      boundary = index;
      break;
    }
  }
  if (boundary < 0) return { seeded: false, route: null, eventCount: events.length };
  const route = foldSelection(events, boundary + 1);
  return { seeded: true, route, eventCount: boundary + 1 };
}

/**
 * Resolve one backend's route ownership from its declared capability and the real seed.
 *
 * Takes the service instance, never the gate's own context: reading `ctx.subagents` here would
 * reintroduce the "an inactive fiber cannot resolve its own injected service" failure mode.
 *
 * @param service - the raw `subagents` instance (or any object with `getProvider`).
 * @returns {{routeLocked: boolean, inherited: object, probe: string}}
 * @throws {GateError} BACKEND_UNKNOWN when the backend cannot be identified with certainty,
 *   UNKNOWN_ROUTE when a declared route-locked backend's parent cannot be read.
 */
function probeRouteOwnership(service, backend, parent) {
  if (typeof backend !== 'string' || backend.length === 0) {
    throw new GateError(
      '子代理选模错误：本次激活没有后端名，无法确认它是否会覆盖创建时指定的路由。已拒绝本次派发，不会假装改过模型。',
      'BACKEND_UNKNOWN',
    );
  }
  if (service === null || typeof service !== 'object' || typeof service.getProvider !== 'function') {
    throw new GateError(
      `子代理选模错误：subagents 服务没有 getProvider()，无法确认${describeBackend({ backend })}是否会覆盖创建时的路由。` +
        '已拒绝本次派发，不会假装改过模型。',
      'BACKEND_UNKNOWN',
    );
  }
  let provider;
  try {
    provider = service.getProvider(backend);
  } catch (error) {
    throw new GateError(
      `子代理选模错误：查询${describeBackend({ backend })}的能力失败（${error?.message ?? error}），` +
        '无法确认它是否会覆盖创建时的路由。已拒绝本次派发，不会假装改过模型。',
      'BACKEND_UNKNOWN',
    );
  }
  if (provider === undefined || provider === null) {
    throw new GateError(
      `子代理选模错误：${describeBackend({ backend })}没有注册到 subagents 服务，` +
        '无法确认它是否会覆盖创建时的路由。已拒绝本次派发，不会假装改过模型。',
      'BACKEND_UNKNOWN',
    );
  }
  if (typeof provider.inheritsParentContext !== 'boolean') {
    throw new GateError(
      `子代理选模错误：${describeBackend({ backend })}没有声明 inheritsParentContext，` +
        '无法判断子代理是否会沿用父会话模型并覆盖创建时的路由。已拒绝本次派发，不会假装改过模型。',
      'BACKEND_UNKNOWN',
    );
  }
  if (provider.inheritsParentContext === false) {
    return { routeLocked: false, inherited: creationRoute(parent), probe: 'creation-options' };
  }
  const seed = seededRoute(parent);
  if (!seed.seeded) {
    // No completed turn -> prepareContinuable() returns {}, the child is not seeded, and the
    // creation options are the only route source. The gate can really pin it.
    return { routeLocked: false, inherited: creationRoute(parent), probe: 'empty-seed' };
  }
  if (seed.route === null) {
    // A seed with no recorded selection leaves the child on its creation options.
    return { routeLocked: false, inherited: creationRoute(parent), probe: 'seed-without-selection' };
  }
  return { routeLocked: true, inherited: seed.route, probe: 'seed', seedEvents: seed.eventCount };
}

/**
 * Resolve the child agent options for one activation.
 * Pure: never mutates its inputs and never substitutes an unchecked route.
 * @param policy - result of {@link readPolicy} with `state: 'on'`.
 * @param request - the activation request (`agentOptions` is what the tool asked for).
 * @param parent - the delegating agent.
 * @param options - `routeLocked` plus the inherited route already probed for this activation.
 * @returns {{options: object | undefined, decision: object}}
 */
function resolveChildRoute(policy, request, parent, options = {}) {
  const requested = request.agentOptions;
  const inherited = options.inherited ?? (options.routeLocked === true ? seededRoute(parent).route : creationRoute(parent));
  const hasProvider = requested?.provider !== undefined;
  const hasModel = requested?.model !== undefined;

  if (options.routeLocked === true) {
    // The child will really run on `inherited`, so that — not the request — is what must be checked.
    if (inherited === null || inherited === undefined) {
      throw new GateError(
        `子代理选模错误：${describeBackend(options)} 的子代理会继承父会话上下文，但无法确认它会跑在哪个模型上。` +
          '已拒绝本次派发；请改用 `subagent` 显式指定路由。',
        'UNKNOWN_ROUTE',
      );
    }
    if (hasProvider !== hasModel) {
      throw new GateError(
        '子代理选模错误：provider 与 model 必须同时指定；只给其中一个会退回继承父会话路由，已拒绝本次派发。',
        'INCOMPLETE_ROUTE',
      );
    }
    if (hasProvider && !sameRoute({ provider: requested.provider, model: requested.model }, inherited)) {
      throw new GateError(
        `子代理选模错误：${describeBackend(options)} 会继承父会话上下文，子代理实际沿用父会话路由 "${routeOf(inherited)}"，` +
          `无法改成 "${routeOf({ provider: requested.provider, model: requested.model })}"。已拒绝本次派发，不会静默换模型；` +
          '请改用 `subagent` 显式指定路由。',
        'ROUTE_LOCKED',
      );
    }
    if (!policy.routes.some((allowed) => sameRoute(allowed, inherited))) {
      throw new GateError(
        `子代理选模错误：${describeBackend(options)} 的子代理会继承父会话上下文，实际沿用父会话路由 "${routeOf(inherited)}"，` +
          `它不在勾选清单里（当前允许：${renderRoutes(policy.routes)}）。该后端无法换模型，已拒绝本次派发，` +
          '不会静默换模型；请改用 `subagent` 显式指定路由，或把父会话正在用的模型加入勾选清单。',
        'NOT_ALLOWED',
      );
    }
    return {
      options: requested,
      decision: { kind: 'locked', route: routeOf(inherited), changed: false },
    };
  }

  if (hasProvider || hasModel) {
    if (hasProvider !== hasModel) {
      throw new GateError(
        '子代理选模错误：provider 与 model 必须同时指定；只给其中一个会退回继承父会话路由，已拒绝本次派发。',
        'INCOMPLETE_ROUTE',
      );
    }
    const route = { provider: requested.provider, model: requested.model };
    if (!policy.routes.some((allowed) => sameRoute(allowed, route))) {
      throw new GateError(
        `子代理选模错误：路由 "${routeOf(route)}" 不在勾选清单里（当前允许：${renderRoutes(policy.routes)}）。` +
          '已拒绝本次派发，不会静默换成别的模型。',
        'NOT_ALLOWED',
      );
    }
    return { options: requested, decision: { kind: 'explicit', route: routeOf(route), changed: false } };
  }

  if (policy.routes.length === 1) {
    const [only] = policy.routes;
    const routeChanged = !sameRoute(only, inherited);
    // A route change must not carry the inherited route's effort; the new model owns its default.
    const { reasoningEffort: _inheritedEffort, ...rest } = requested ?? {};
    const options2 = {
      ...(routeChanged ? rest : requested ?? {}),
      provider: only.provider,
      model: only.model,
    };
    const seedless = options.routeLocked === false && options.probe === 'empty-seed';
    return {
      options: options2,
      decision: {
        kind: 'single',
        route: routeOf(only),
        changed: routeChanged,
        inherited: inherited.provider === undefined ? undefined : routeOf(inherited),
        ...seedless ? { seedless: true } : {},
      },
    };
  }

  throw new GateError(
    `子代理选模错误：勾选了 ${policy.routes.length} 个模型（${renderRoutes(policy.routes)}），` +
      '本次派发没有指定 provider/model，无法确定用哪一个。请显式传入 provider 与 model；' +
      '不接受省略后的静默继承父会话路由。',
    'CHOOSE_EXPLICITLY',
  );
}

/** Append one bounded JSON line beside the plugin; never throws into delegation. */
function makeRecorder(config) {
  if (config?.logDecisions === false) return () => {};
  const file = typeof config?.logFile === 'string' && config.logFile.length > 0
    ? config.logFile
    : path.join(here, 'gate.log');
  return (entry) => {
    try {
      try {
        if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.1`);
      } catch {
        /* first write */
      }
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`);
    } catch {
      /* evidence logging must never break a delegation */
    }
  };
}

/** Read one child's persisted continuation facts without importing the runtime packages. */
async function observePersistedChild(ctx, childId, signal) {
  const query = ctx.get?.('sessionQuery');
  if (query === undefined || query === null || typeof query.observeSession !== 'function') {
    return { state: 'unknown', reason: 'sessionQuery 服务不可用' };
  }
  let observation;
  try {
    observation = await query.observeSession(childId, { signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    return { state: 'unknown', reason: `无法读取子代理会话（${errorCode(error) ?? error?.name ?? error}）` };
  }
  const events = observation?.events;
  if (!Array.isArray(events)) return { state: 'unknown', reason: '会话观察没有返回事件列表' };
  const inherited = Number.isInteger(observation.inheritedEventCount) && observation.inheritedEventCount >= 0
    ? observation.inheritedEventCount
    : 0;
  const own = events.slice(inherited);
  const descriptorEvent = own.find((event) => event?.type === 'subagent/descriptor');
  if (descriptorEvent === undefined) return { state: 'not-continuable', reason: '没有 subagent/descriptor' };
  const descriptor = descriptorEvent.data;
  if (descriptor === null || typeof descriptor !== 'object' || typeof descriptor.version !== 'number') {
    return { state: 'not-continuable', reason: 'descriptor 结构不可识别' };
  }
  if (descriptor.version > 3) {
    // A newer runtime could resume this child on a route this gate cannot read; never assume.
    return { state: 'unknown', reason: `descriptor 版本 ${descriptor.version} 比闸门认识的 v3 更新` };
  }
  if (descriptor.version !== 3 || descriptor.mode !== 'continuable') {
    return { state: 'not-continuable', reason: 'descriptor 不是可续聊的当前版本' };
  }
  const projected = observation.projections?.values?.modelSelection;
  const projectedSelection = projected !== null && typeof projected === 'object'
    ? selectionOf(projected.next ?? projected.lastUsed)
    : undefined;
  const declared = typeof descriptor.agentProvider === 'string' && typeof descriptor.agentModel === 'string'
    ? selectionOf({
      provider: descriptor.agentProvider,
      model: descriptor.agentModel,
      reasoningEffort: descriptor.agentReasoningEffort,
    })
    : undefined;
  const route = projectedSelection ?? declared ?? foldSelection(events, events.length);
  if (route === undefined || route === null) {
    return { state: 'unknown', reason: '会话没有记录可用的路由（投影与 descriptor 都为空）' };
  }
  return {
    state: 'cold',
    route,
    source: projectedSelection !== undefined ? 'modelSelection-projection' : declared !== undefined ? 'descriptor' : 'event-fold',
  };
}

/** Resolve the route an existing child will really run on for a continuation. */
async function resolveContinuationRoute(ctx, childId, signal) {
  const agents = ctx.get?.('agents');
  const live = typeof agents?.get === 'function' ? agents.get(childId) : undefined;
  if (live !== undefined && live !== null) {
    let route;
    try {
      route = selectionOf(live.model?.current?.());
    } catch (error) {
      return { state: 'unknown', reason: `读取在端子代理路由失败（${error?.message ?? error}）` };
    }
    if (route === undefined) return { state: 'unknown', reason: '在端子代理没有已解析的路由' };
    return { state: 'live', route, source: 'agent.model.current()' };
  }
  return observePersistedChild(ctx, childId, signal);
}

/**
 * Check one continuation against the live allowlist. The resolved route is never rewritten;
 * an unauthorized route rejects the message with an explanation.
 */
async function guardContinuation(ctx, record, childId, signal, details) {
  let policy;
  try {
    policy = readPolicy(ctx);
  } catch (error) {
    record({ event: 'policy-error', kind: details.kind, child: tailOf(childId), ...errorFacts(error) });
    throw error;
  }
  if (policy.state === 'off') {
    record({ event: 'optout', kind: details.kind, child: tailOf(childId) });
    return;
  }
  let resolved;
  try {
    resolved = await resolveContinuationRoute(ctx, childId, signal);
  } catch (error) {
    record({ event: 'continue-reject', kind: details.kind, child: tailOf(childId), code: errorCode(error) ?? 'UNKNOWN_ROUTE', ...errorFacts(error) });
    throw error;
  }
  if (resolved.state === 'not-continuable') {
    // The runtime rejects this target on its own (NOT_RESUMABLE); it can never run either.
    record({ event: 'continue-skip', kind: details.kind, child: tailOf(childId), reason: resolved.reason });
    return;
  }
  if (resolved.state === 'unknown') {
    const error = new GateError(
      `子代理选模错误：无法确认子代理 "${tailOf(childId)}" 续聊时会跑在哪个模型上（${resolved.reason}）。` +
        '已拒绝本次续聊，不会猜一个路由放行。',
      'UNKNOWN_ROUTE',
    );
    record({ event: 'continue-reject', kind: details.kind, child: tailOf(childId), code: error.code, message: error.message });
    throw error;
  }
  if (!policy.routes.some((allowed) => sameRoute(allowed, resolved.route))) {
    const error = new GateError(
      `子代理选模错误：子代理 "${tailOf(childId)}" 当前实际路由 "${routeOf(resolved.route)}" 已不在勾选清单里` +
        `（当前允许：${renderRoutes(policy.routes)}）。续聊不会静默换模型，已拒绝本次消息；` +
        '请重新勾选该模型，或新建一个跑在已勾选路由上的子代理。',
      'NOT_ALLOWED_CONTINUATION',
    );
    record({
      event: 'continue-reject',
      kind: details.kind,
      child: tailOf(childId),
      code: error.code,
      route: routeOf(resolved.route),
      source: resolved.source,
      ...details.extra,
    });
    throw error;
  }
  record({ event: 'continue', kind: details.kind, child: tailOf(childId), route: routeOf(resolved.route), source: resolved.source, ...details.extra });
}

/** Model-visible statement of the rule that actually runs. */
function promptSectionText(ctx) {
  try {
    const policy = readPolicy(ctx);
    if (policy.state === 'off') {
      return 'Subagent model gate: the host model-selection switch is off, so children inherit the parent route (explicit opt-out).';
    }
    const routes = renderRoutes(policy.routes);
    const guidance = policy.routes.length === 1
      ? `Only one model is checked (${routes}), so an omitted selection is pinned to it.`
      : `${policy.routes.length} models are checked (${routes}), so a delegation that switches models must name provider and model explicitly; an omitted selection is rejected.`;
    return (
      'Subagent model gate (host-enforced, not a suggestion): a child agent may only run on a route checked in Plugins → 子智能体 → 模型选择. ' +
      `\`subagent\` accepts provider+model. \`subagent_fork\` has no provider/model parameters; a fork child really runs on the route recorded in the parent's completed-turn seed (not on the creation options), so a fork is allowed only while that inherited route is checked and is rejected otherwise — use \`subagent\` to run a child on a different checked model. ${guidance} ` +
      'An unchecked route is rejected with the allowed list, and the host never silently substitutes another model. ' +
      '`send_message` and UI prompts into an existing child are checked against the route that child will really run on (live: its current selection; evicted: its persisted selection/descriptor); an unchecked route rejects the message instead of steering or resuming an unauthorized model. ' +
      'The gate cannot intercept a model the user switches manually for an already running session, and a run already in flight finishes on its route. ' +
      'Use `list_subagent_models` to inspect the allowed routes and their reasoning efforts.'
    );
  } catch (error) {
    return `Subagent model gate: configuration error — ${error?.message ?? error}`;
  }
}

function sectionOrder(ctx) {
  try {
    const base = ctx.systemPrompt?.getSectionOrder?.('TOOL_SUBAGENT');
    if (Number.isFinite(base)) return base + 50;
  } catch {
    /* fall through */
  }
  return 2850;
}

/** Stable code fingerprint: two different builds of this file must not look like the same mount. */
function fingerprintOf(sources) {
  let hash = 0x811c9dc5;
  const text = sources.join('\n\u0000\n');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `v1-${hash.toString(16)}`;
}

/** Everything whose source decides behaviour; a change here must change the fingerprint. */
function gateFingerprint() {
  return fingerprintOf([
    String(makeWrappers),
    String(probeRouteOwnership),
    String(foldSelection),
    String(seededRoute),
    String(resolveChildRoute),
    String(readPolicy),
    String(guardContinuation),
    String(decorationTarget),
    String(releaseState),
  ]);
}

/**
 * Recover the raw service instance from whatever `ctx.subagents` handed back.
 * One unwrap only: a deeper layer means the value we would decorate is not the registered
 * instance, and the gate must not guess.
 * @returns {{raw: object} | {reason: string}}
 */
function rawOf(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return { reason: 'value-is-not-an-object' };
  }
  const candidate = value[RAW];
  if (candidate === undefined || candidate === null) {
    return { reason: value[TRACKER] === undefined ? 'no-cordis-original-and-not-a-tracked-service' : 'no-cordis-original' };
  }
  if (typeof candidate !== 'object' && typeof candidate !== 'function') {
    return { reason: 'cordis-original-is-not-an-object' };
  }
  if (candidate[RAW] !== undefined) return { reason: 'cordis-original-is-another-traceable-layer' };
  return { raw: candidate };
}

/**
 * Decide what to decorate, before touching anything.
 * @param value - the value the host hands out as `ctx.subagents`.
 * @returns the raw service instance.
 * @throws {GateError} MOUNT_TARGET / MOUNT_ALREADY_INSTALLED when the instance cannot be proven.
 */
function decorationTarget(value) {
  const resolved = rawOf(value);
  if (resolved.raw === undefined) {
    throw new GateError(
      `子代理选模闸门无法挂载：拿不到 subagents 服务的原始实例（${resolved.reason}）。` +
        '闸门依赖 Symbol.for("cordis.original") 从 cordis 的追踪代理里取回原始服务；' +
        '对方拿不到时它不写入任何方法（子代理派发照常工作），也不会半挂载。请核对 cordis 版本后重启 DSH。',
      'MOUNT_TARGET',
    );
  }
  const raw = resolved.raw;
  if (Object.hasOwn(raw, INSTALLED)) {
    throw new GateError(
      '子代理选模闸门无法挂载：这个 subagents 实例上已经有一个没有卸载的闸门状态。' +
        '闸门不覆盖、不接管，也不写入任何方法；请重启 DSH 让实例重新创建。',
      'MOUNT_ALREADY_INSTALLED',
    );
  }
  if (typeof raw.startActivation !== 'function') {
    throw new GateError(
      '子代理选模闸门无法挂载：原始 subagents 实例上没有 startActivation 方法。' +
        '闸门不写入任何方法，子代理派发照常工作；请核对 dsh-subagent 版本后重启 DSH。',
      'MOUNT_TARGET',
    );
  }
  return raw;
}

/** Restore the slots this install still owns; report the ones something else replaced. */
function releaseState(state) {
  const overlaid = [];
  for (const [key, wrapper] of Object.entries(state.wrappers)) {
    if (wrapper === undefined) continue;
    if (state.service[key] !== wrapper) {
      overlaid.push(key);
      continue;
    }
    if (state.owned[key]) state.service[key] = state.originals[key];
    else delete state.service[key];
  }
  if (state.service[INSTALLED] === state) delete state.service[INSTALLED];
  return overlaid;
}

/**
 * Build the three gated seams for one raw service instance.
 * @param original - the raw methods captured before any write (never read again from the service).
 * @param service - the raw instance, used for provider capability probes.
 * @param record - audit sink.
 */
function makeWrappers(original, service, record, ctx) {
  const gateStartActivation = async function gateStartActivation(spec) {
    let policy;
    try {
      policy = readPolicy(ctx);
    } catch (error) {
      record({ event: 'policy-error', ...errorFacts(error) });
      throw error;
    }
    const parent = spec?.request?.parent;
    if (parent === undefined) {
      record({ event: 'skip', reason: 'no-parent', backend: spec?.provider });
      return original.startActivation.call(service, spec);
    }
    if (policy.state === 'off') {
      record({ event: 'optout', backend: spec?.provider });
      return original.startActivation.call(service, spec);
    }
    let ownership;
    try {
      ownership = probeRouteOwnership(service, spec?.provider, parent);
    } catch (error) {
      record({ event: 'reject', backend: spec?.provider, ...errorFacts(error) });
      throw error;
    }
    let resolved;
    try {
      resolved = resolveChildRoute(policy, spec.request, parent, {
        routeLocked: ownership.routeLocked,
        inherited: ownership.inherited,
        probe: ownership.probe,
        backend: spec?.provider,
      });
    } catch (error) {
      record({ event: 'reject', backend: spec?.provider, probe: ownership.probe, ...errorFacts(error) });
      throw error;
    }
    const attempt = {
      event: 'attempt',
      parent: tailOf(parent?.session?.header?.id),
      backend: spec?.provider,
      probe: ownership.probe,
      ...resolved.decision,
    };
    if (ownership.routeLocked) {
      try {
        const current = selectionOf(parent?.model?.current?.());
        if (current !== undefined && !sameRoute(current, ownership.inherited)) attempt.currentRoute = routeOf(current);
      } catch {
        /* the parent's current state is context, not the inherited route */
      }
    }
    record(attempt);
    const next = resolved.options === spec.request.agentOptions
      ? spec
      : { ...spec, request: { ...spec.request, agentOptions: resolved.options } };
    try {
      const result = await original.startActivation.call(service, next);
      record({ event: 'activated', backend: spec?.provider, child: tailOf(result?.childId) });
      return result;
    } catch (error) {
      record({ event: 'failed', backend: spec?.provider, ...errorFacts(error) });
      throw error;
    }
  };

  const gatedSendMessage = typeof original.sendMessage === 'function'
    ? async function gateSendMessage(sender, targetId, content, options) {
      if (typeof targetId !== 'string' || targetId.length === 0) {
        return original.sendMessage.call(service, sender, targetId, content, options);
      }
      if (sender?.session?.header?.parentSession === targetId) {
        // Child -> direct parent: the parent is not a delegated child route.
        return original.sendMessage.call(service, sender, targetId, content, options);
      }
      await guardContinuation(ctx, record, targetId, options?.signal, { kind: 'send_message' });
      try {
        return await original.sendMessage.call(service, sender, targetId, content, options);
      } catch (error) {
        record({ event: 'continue-failed', kind: 'send_message', child: tailOf(targetId), ...errorFacts(error) });
        throw error;
      }
    }
    : undefined;

  const gatedPrompt = typeof original.prompt === 'function'
    ? async function gatePrompt(request, signal) {
      const childId = request?.childSessionId;
      if (typeof childId !== 'string' || childId.length === 0) {
        return original.prompt.call(service, request, signal);
      }
      await guardContinuation(ctx, record, childId, signal, { kind: 'prompt' });
      try {
        return await original.prompt.call(service, request, signal);
      } catch (error) {
        record({ event: 'continue-failed', kind: 'prompt', child: tailOf(childId), ...errorFacts(error) });
        throw error;
      }
    }
    : undefined;

  return { startActivation: gateStartActivation, sendMessage: gatedSendMessage, prompt: gatedPrompt };
}

/**
 * Decorate one raw service instance atomically: either every seam is written and verified plus
 * the install marker, or nothing is left behind.
 * @throws {GateError} MOUNT_TARGET / MOUNT_UNVERIFIED; the caller records `mount-failed`.
 */
function decorate(ctx, service, record) {
  const raw = decorationTarget(service);
  const originals = {};
  const owned = {};
  for (const key of GATED) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'function') {
      throw new GateError(
        `子代理选模闸门无法挂载：subagents.${key} 不是函数。闸门不写入任何方法，子代理派发照常工作。`,
        'MOUNT_TARGET',
      );
    }
    originals[key] = value;
    owned[key] = Object.hasOwn(raw, key);
  }

  const wrappers = makeWrappers(originals, raw, record, ctx);
  const fingerprint = gateFingerprint();
  const state = { fingerprint, service: raw, originals, owned, wrappers };
  try {
    for (const [key, wrapper] of Object.entries(wrappers)) {
      if (wrapper === undefined) continue;
      raw[key] = wrapper;
      if (raw[key] !== wrapper) {
        throw new GateError(
          `子代理选模闸门无法挂载：写入 subagents.${key} 后读回的不是闸门包装器（实例不可写或存在拦截）。` +
            '闸门已回滚，不会半挂载。',
          'MOUNT_UNVERIFIED',
        );
      }
      if (Reflect.getOwnPropertyDescriptor(service, key)?.value !== wrapper) {
        throw new GateError(
          `子代理选模闸门无法挂载：宿主通过 ctx.subagents 解析到的 ${key} 不是闸门写入的包装器。` +
            '闸门已回滚，不会半挂载。',
          'MOUNT_UNVERIFIED',
        );
      }
    }
    raw[INSTALLED] = state;
  } catch (error) {
    releaseState(state);
    throw error;
  }
  return state;
}

export function apply(ctx, config) {
  const record = makeRecorder(config);
  const service = ctx.subagents;
  if (service === undefined) throw new Error('subagent-model-gate requires the `subagents` service');

  ctx.effect(() => {
    let state;
    try {
      state = decorate(ctx, service, record);
    } catch (error) {
      record({ event: 'mount-failed', ...errorFacts(error) });
      throw error;
    }
    record({ event: 'mount', fingerprint: state.fingerprint, methods: Object.keys(state.wrappers).filter((key) => state.wrappers[key] !== undefined) });

    // Registered only while mounted, so a disposed gate leaves no prompt residue.
    let disposeSection;
    try {
      disposeSection = ctx.systemPrompt?.section?.({
        name: 'tool:subagent-model-gate',
        order: sectionOrder(ctx),
        text: () => promptSectionText(ctx),
      });
    } catch {
      /* prompt guidance is a nicety; enforcement never depends on it */
    }

    return () => {
      try {
        disposeSection?.();
      } catch {
        /* already disposed with the fiber */
      }
      const overlaid = releaseState(state);
      record({ event: 'unmount', ...overlaid.length > 0 ? { overlaid } : {} });
    };
  }, 'subagent-model-gate.install()');
}

export {
  GateError,
  creationRoute,
  seededRoute,
  probeRouteOwnership,
  readPolicy,
  resolveChildRoute,
  resolveContinuationRoute,
  guardContinuation,
  foldSelection,
  routeOf,
  rawOf,
  decorationTarget,
  decorate,
  releaseState,
};

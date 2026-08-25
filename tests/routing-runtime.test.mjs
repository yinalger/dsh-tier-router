import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRoutingRuntime } from '../lib/routing/runtime.js'

function state() {
  return {
    mode: 'auto',
    strong: { provider: 'strong-provider', model: 'strong-model', reasoningEffort: 'max', followSession: false, fallback: [{ provider: 'strong-fallback', model: 'strong-fallback-model', reasoningEffort: 'high' }] },
    cheap: { provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium', followSession: false, fallback: [{ provider: 'cheap-fallback', model: 'cheap-fallback-model', reasoningEffort: 'high' }] },
    subagentPolicy: 'inherit',
    fallbackTtlMs: 300000,
    effortTtlMs: 300000,
    escalateThreshold: 2,
    escalateWindowMs: 60000,
    escalateTtlMs: 180000,
  }
}

function diagnostics() {
  return { headerWrites: 0, fallbacks: 0, effortRaises: 0, escalations: 0, lastHeader: '', lastFallback: '', lastEffort: '', lastEscalation: '' }
}

function agent(id = 'main', origin = '') {
  const writes = []
  const session = {
    id: 'session-' + id,
    header: { origin },
    events: [],
    append(type, data) { writes.push({ type, data }) },
    requestHeader() {
      const latest = writes.filter((entry) => entry.type === 'request/header').at(-1)
      return latest ? latest.data.header : undefined
    },
  }
  return { id, options: { provider: 'user-provider', model: 'user-model', reasoningEffort: 'high' }, session, writes }
}

function agentWithoutEffort(id = 'main', origin = '') {
  const result = agent(id, origin)
  delete result.options.reasoningEffort
  return result
}

function runtime(overrides = {}) {
  const config = state()
  const childRoutes = new Map()
  const diag = diagnostics()
  const routing = createRoutingRuntime({
    state: config,
    llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }, { id: 'high' }, { id: 'max' }] } }) },
    planMode: null,
    agentDefaultModel: { currentSelection: () => ({ provider: 'default-provider', model: 'default-model', reasoningEffort: 'high' }), saveSelection: async () => {} },
    childRoutes,
    diagnostics: diag,
    availableProviders: () => ['strong-provider', 'cheap-provider'],
    ...overrides,
  })
  return { routing, config, childRoutes, diag }
}

test('routing runtime isolates session modes and restores the captured baseline', async () => {
  const { routing } = runtime()
  const main = agent()
  await routing.applyRoute('cheap', false, main)
  assert.equal(routing.sessionMode(main), 'cheap')
  assert.equal(main.options.provider, 'cheap-provider')
  await routing.applyRoute('delegated', false, main)
  assert.equal(routing.sessionMode(main), 'delegated')
  assert.equal(main.options.provider, 'user-provider')
  assert.equal(main.options.model, 'user-model')
})

test('session selection without effort does not add high to delegated baseline or header', async () => {
  const selection = { provider: 'code78', model: 'gpt-5.6-terra' }
  const { routing } = runtime({
    state: { ...state(), strong: { ...state().strong, followSession: true } },
    agentDefaultModel: { currentSelection: () => selection, saveSelection: async () => {} },
  })
  const main = agentWithoutEffort()
  main.options.provider = selection.provider
  main.options.model = selection.model
  main.writes.push({ type: 'request/header', data: { header: { config: { ...selection } } } })

  await routing.applyRoute('delegated', false, main)

  assert.equal(routing.defaultSelectionTarget().reasoningEffort, undefined)
  assert.equal(routing.captureBaseline(main).reasoningEffort, undefined)
  assert.equal(routing.effectiveTarget(main, 'strong').reasoningEffort, undefined)
  const header = main.writes.at(-1).data.header.config
  assert.equal(header.provider, 'code78')
  assert.equal(header.model, 'gpt-5.6-terra')
  assert.equal('reasoningEffort' in header, false)
})

test('explicit session effort remains unchanged in delegated routing', async () => {
  const selection = { provider: 'code78', model: 'gpt-5.6-terra', reasoningEffort: 'off' }
  const { routing } = runtime({
    state: { ...state(), strong: { ...state().strong, followSession: true } },
    llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }) },
    agentDefaultModel: { currentSelection: () => selection, saveSelection: async () => {} },
  })
  const main = agent()
  main.options.provider = selection.provider
  main.options.model = selection.model
  main.options.reasoningEffort = selection.reasoningEffort
  main.writes.push({ type: 'request/header', data: { header: { config: { ...selection } } } })

  await routing.applyRoute('delegated', false, main)

  assert.equal(routing.defaultSelectionTarget().reasoningEffort, 'off')
  assert.equal(routing.captureBaseline(main).reasoningEffort, 'off')
  assert.equal(routing.effectiveTarget(main, 'strong').reasoningEffort, 'off')
  assert.equal(main.options.reasoningEffort, 'off')
  assert.equal(main.writes.at(-1).data.header.config.reasoningEffort, 'off')
})

test('delegated routing removes legacy effort unsupported by the selected model', async () => {
  const { routing } = runtime({
    llm: { resolveModelInfo: async (provider, model) => provider === 'code78' && model === 'gpt-5.6-terra' ? { reasoning: { efforts: [] } } : null },
  })
  const main = agent()
  main.options.provider = 'code78'
  main.options.model = 'gpt-5.6-terra'
  main.writes.push({ type: 'request/header', data: { header: { config: { provider: 'code78', model: 'gpt-5.6-terra', reasoningEffort: 'high' } } } })

  await routing.applyRoute('delegated', false, main)

  assert.equal('reasoningEffort' in main.options, false)
  assert.equal('reasoningEffort' in main.writes.at(-1).data.header.config, false)
})

test('delegated routing preserves effort when model metadata is unavailable', async () => {
  const { routing } = runtime({
    llm: { resolveModelInfo: async () => { throw new Error('unavailable') } },
  })
  const main = agent()
  main.writes.push({ type: 'request/header', data: { header: { config: { provider: 'code78', model: 'gpt-5.6-terra', reasoningEffort: 'high' } } } })

  await routing.applyRoute('delegated', false, main)

  assert.equal(main.options.reasoningEffort, 'high')
  assert.equal(main.writes.at(-1).data.header.config.reasoningEffort, 'high')
})

test('undefined target effort removes stale effort from live options and an existing header', () => {
  const { routing } = runtime()
  const main = agent()
  main.writes.push({ type: 'request/header', data: { header: { config: { provider: 'old-provider', model: 'old-model', reasoningEffort: 'high' } } } })

  routing.applyTarget(main, { tierName: 'delegated', provider: 'code78', model: 'gpt-5.6-terra', reasoningEffort: undefined })

  const config = main.writes.at(-1).data.header.config
  assert.equal(config.provider, 'code78')
  assert.equal(config.model, 'gpt-5.6-terra')
  assert.equal('reasoningEffort' in config, false)
  assert.equal('reasoningEffort' in main.options, false)
})

test('routing runtime applies fallback over an explicit continuable child route', () => {
  const { routing, childRoutes } = runtime()
  const child = agent('child', 'subagent')
  childRoutes.set(child.session.id, { tierName: 'cheap', provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium' })
  assert.equal(routing.resolveTarget(child).provider, 'cheap-provider')
  const outcome = routing.triggerFallback(child, 'cheap', 'unavailable')
  assert.equal(outcome.target.provider, 'cheap-fallback')
  assert.equal(routing.resolveTarget(child).provider, 'cheap-fallback')
})

test('routing runtime escalates after the configured error threshold', async () => {
  const { routing, diag } = runtime()
  const main = agent()
  routing.setSessionMode(main, 'cheap')
  await routing.handleAgentError(main, { code: 'unknown' }, 'first')
  assert.equal(routing.escalationActive(main), false)
  await routing.handleAgentError(main, { code: 'unknown' }, 'second')
  assert.equal(routing.escalationActive(main), true)
  assert.equal(main.options.provider, 'strong-provider')
  assert.equal(diag.escalations, 1)
})

test('routing ownership excludes unmanaged, off, and delegated main sessions', async () => {
  const { routing } = runtime()
  const main = agent('managed-main')
  assert.equal(routing.managesAgent(main), false)
  routing.applyTarget(main, { tierName: 'cheap', provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium' })
  assert.equal(routing.managesAgent(main), true)
  await routing.applyRoute('off', false, main)
  assert.equal(routing.managesAgent(main), false)
  await routing.applyRoute('delegated', false, main)
  assert.equal(routing.managesAgent(main), false)
  const child = agent('managed-child', 'subagent')
  assert.equal(routing.managesAgent(child), true)
})

test('worker descriptor identifies its explicit tier before WeakMap registration', () => {
  const { routing, config } = runtime()
  config.mode = 'strong'
  const child = agent('worker', 'subagent')
  child.options = { provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium' }
  child.session.events.push({ type: 'subagent/descriptor', data: { label: 'tier-worker:cheap: inspect files' } })
  assert.equal(routing.effectiveExecutionTier(child), 'cheap')
  assert.equal(routing.resolveTarget(child).provider, 'cheap-provider')
})

test('recovered tier-delegate descriptor restores its validated role scopes', () => {
  const { routing } = runtime()
  const policy = Buffer.from(JSON.stringify({ readScope: ['src/auth/**'], readScopeDeclared: true, writeScope: ['src/auth/**'] })).toString('base64url')
  const child = agent('recovered-delegate', 'subagent')
  child.options = { provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium', cwd: 'E:/repo' }
  child.session.events.push({ type: 'subagent/descriptor', data: { label: 'tier-delegate:cheap:implementer:patch: update auth [tier-policy=' + policy + ']' } })
  assert.deepEqual(routing.childPolicy(child), {
    role: 'implementer', readOnly: false, readScope: ['src/auth/**'], readScopeDeclared: true, writeScope: ['src/auth/**'],
  })
})

test('explicit cheap children can be manually promoted to strong', async () => {
  const { routing, childRoutes } = runtime()
  const child = agent('delegated', 'subagent')
  childRoutes.set(child.session.id, { tierName: 'cheap', provider: 'cheap-provider', model: 'cheap-model', reasoningEffort: 'medium' })
  assert.equal(routing.effectiveExecutionTier(child), 'cheap')
  await routing.applyRoute('strong', false, child)
  assert.equal(routing.effectiveExecutionTier(child), 'strong')
  assert.equal(routing.resolveTarget(child).provider, 'strong-provider')
  assert.equal(child.options.provider, 'strong-provider')
  await routing.applyRoute('cheap', false, child)
  assert.equal(routing.effectiveExecutionTier(child), 'cheap')
})

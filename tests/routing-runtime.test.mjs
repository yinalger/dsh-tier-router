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

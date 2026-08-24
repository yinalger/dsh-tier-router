import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPeakScheduleRuntime } from '../lib/routing/peak-schedule.js'

function setup(overrides = {}) {
  let now = 1000
  let timerId = 0
  const timers = new Map()
  const state = { peakScheduleEnabled: true, peakScheduleScope: 'routed', peakScheduleProviders: ['deepseek-official'], peakScheduleAction: 'pause', peakScheduleTimezone: 'UTC', peakWindows: [] }
  const diagnostics = { lastRouting: '' }
  const runtime = createPeakScheduleRuntime({
    state,
    scheduledProvider: () => 'deepseek-official',
    managedAgent: () => true,
    diagnostics,
    agentIdentity: (agent) => agent.id + '[test]',
    now: () => now,
    stageAt: () => ({ stage: 'peak', nextTransitionAt: 5000 }),
    setTimer(fn) { timerId += 1; timers.set(timerId, fn); return timerId },
    clearTimer(id) { timers.delete(id) },
    ...overrides,
  })
  return { runtime, state, diagnostics, timers, setNow(value) { now = value } }
}

test('peak runtime bypasses agents outside the scheduled provider', async () => {
  const { runtime } = setup({ scheduledProvider: () => 'other-provider' })
  await runtime.beforeStep({ id: 'main' })
  assert.equal(runtime.waiting({ id: 'main' }), null)
})

test('peak settings changes wake a waiter and recheck pause policy', async () => {
  const { runtime, state, diagnostics, timers } = setup()
  const agent = { id: 'main' }
  const waiting = runtime.beforeStep(agent)
  await Promise.resolve()
  assert.deepEqual(runtime.waiting(agent), { since: 1000, until: 5000 })
  assert.equal(timers.size, 1)
  assert.ok(diagnostics.lastRouting.includes('main[test] until 1970-01-01T00:00:05.000Z'), diagnostics.lastRouting)
  state.peakScheduleAction = 'continue'
  runtime.settingsChanged()
  await waiting
  assert.equal(runtime.waiting(agent), null)
  assert.equal(timers.size, 0)
})

test('peak runtime dispose releases active waiters', async () => {
  const { runtime, timers } = setup()
  const agent = { id: 'main' }
  const waiting = runtime.beforeStep(agent)
  await Promise.resolve()
  assert.equal(timers.size, 1)
  runtime.dispose()
  await waiting
  assert.equal(runtime.waiting(agent), null)
  assert.equal(timers.size, 0)
})

test('peak scope matches relay providers and respects routed ownership', () => {
  let provider = 'relay-a'
  let managed = false
  const { runtime, state } = setup({ scheduledProvider: () => provider, managedAgent: () => managed })
  state.peakScheduleProviders = ['deepseek-official', 'relay-a']
  assert.equal(runtime.appliesTo({ id: 'main' }), false)
  managed = true
  assert.equal(runtime.appliesTo({ id: 'main' }), true)
  provider = 'fixed-price-relay'
  assert.equal(runtime.appliesTo({ id: 'main' }), false)
  state.peakScheduleScope = 'providers'
  provider = 'relay-a'
  managed = false
  assert.equal(runtime.appliesTo({ id: 'main' }), true)
})

test('peak session overrides persist as events and override global scope', () => {
  const { runtime, state } = setup({ managedAgent: () => false })
  const events = []
  const agent = { id: 'main', session: { events, append(type, data) { events.push({ type, data }) } } }
  assert.equal(runtime.appliesTo(agent), false)
  runtime.setSessionMode(agent, 'on')
  assert.equal(runtime.appliesTo(agent), true)
  runtime.setSessionMode(agent, 'off')
  state.peakScheduleScope = 'providers'
  assert.equal(runtime.appliesTo(agent), false)
  const restored = { id: 'restored', session: { events } }
  assert.equal(runtime.sessionMode(restored), 'off')
})

test('peak status degrades to valley when classification fails', () => {
  const { runtime } = setup({ stageAt() { throw new Error('bad timezone') } })
  assert.deepEqual(runtime.status(), { stage: { stage: 'valley', nextTransitionAt: null }, next: 'unavailable' })
})

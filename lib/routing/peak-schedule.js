import { pricingStageAt } from '../pure.js'

export function createPeakScheduleRuntime({ state, scheduledProvider, managedAgent, diagnostics, agentIdentity = (agent) => String(agent && agent.id || '?'), now = () => Date.now(), stageAt = pricingStageAt, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const waits = new WeakMap()
  const wakeups = new Set()
  const sessionModes = new WeakMap()
  let revision = 0
  let disposed = false

  function status() {
    try {
      const current = new Date(now())
      const stage = stageAt(current, state.peakWindows, state.peakScheduleTimezone)
      const next = stage.nextTransitionAt ? new Date(stage.nextTransitionAt).toLocaleString('en-CA', { timeZone: state.peakScheduleTimezone, hour12: false }) : 'unavailable'
      return { stage, next }
    } catch (e) {
      return { stage: { stage: 'valley', nextTransitionAt: null }, next: 'unavailable' }
    }
  }

  function wakeAll() {
    revision += 1
    for (const wake of [...wakeups]) wake()
  }

  function settingsChanged() {
    if (!disposed) wakeAll()
  }

  function waitForRecheck(until, signal) {
    return new Promise(function (resolve) {
      let done = false
      let timer = null
      const wake = function () {
        if (done) return
        done = true
        if (timer !== null) clearTimer(timer)
        wakeups.delete(wake)
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', wake)
        resolve()
      }
      wakeups.add(wake)
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', wake, { once: true })
      timer = setTimer(wake, Math.max(1, until - now()))
    })
  }

  function sessionMode(agent) {
    if (!agent) return 'inherit'
    if (sessionModes.has(agent)) return sessionModes.get(agent)
    try {
      const events = agent.session && agent.session.events
      if (Array.isArray(events)) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const data = events[i] && events[i].type === 'tier/peak-schedule' && events[i].data
          if (data && ['inherit', 'on', 'off'].includes(data.mode)) return data.mode
        }
      }
    } catch (e) {}
    return 'inherit'
  }

  function providerEligible(agent) {
    const provider = scheduledProvider(agent)
    const providers = Array.isArray(state.peakScheduleProviders) ? state.peakScheduleProviders : ['deepseek-official']
    return providers.includes(provider)
  }

  function appliesTo(agent) {
    if (disposed || !state.peakScheduleEnabled || !providerEligible(agent)) return false
    const override = sessionMode(agent)
    if (override === 'off') return false
    if (override === 'on' || state.peakScheduleScope === 'providers') return true
    return typeof managedAgent === 'function' && managedAgent(agent)
  }

  function setSessionMode(agent, mode) {
    if (!agent || !['inherit', 'on', 'off'].includes(mode)) throw new Error('peak schedule mode must be inherit, on, or off')
    sessionModes.set(agent, mode)
    try {
      if (agent.session && typeof agent.session.append === 'function') agent.session.append('tier/peak-schedule', { mode })
    } catch (e) {}
    settingsChanged()
    return mode
  }

  async function beforeStep(agent, signal) {
    if (!appliesTo(agent) || state.peakScheduleAction !== 'pause') return
    while (true) {
      if (disposed || (signal && signal.aborted)) return
      if (!appliesTo(agent) || state.peakScheduleAction !== 'pause') return
      const observedRevision = revision
      const current = status()
      if (current.stage.stage !== 'peak' || !current.stage.nextTransitionAt) return
      waits.set(agent, { since: now(), until: current.stage.nextTransitionAt })
      diagnostics.lastRouting = 'pricing wait: ' + agentIdentity(agent) + ' until ' + new Date(current.stage.nextTransitionAt).toISOString()
      await waitForRecheck(current.stage.nextTransitionAt, signal)
      waits.delete(agent)
      if (disposed || (signal && signal.aborted)) return
      if (observedRevision === revision && now() < current.stage.nextTransitionAt) continue
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    wakeAll()
    wakeups.clear()
  }

  return {
    beforeStep,
    status,
    settingsChanged,
    sessionMode,
    setSessionMode,
    providerEligible,
    appliesTo,
    dispose,
    waiting(agent) { return waits.get(agent) || null },
  }
}

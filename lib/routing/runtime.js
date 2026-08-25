import {
  resolveTierSpec,
  classifyFallback,
  validateReasoningEffort,
  advanceFallback,
  fallbackActive,
  nextEffortStep,
} from '../pure.js'

const ROLE_NAMES = new Set(['explorer', 'implementer', 'analyst', 'verifier'])

function recoveredScopeList(value) {
  if (!Array.isArray(value)) return null
  const scopes = []
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) return null
    const normalized = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) return null
    if (!scopes.includes(normalized)) scopes.push(normalized)
  }
  return scopes
}

function unavailableRecoveredPolicy(role) {
  return {
    role,
    readOnly: role !== 'implementer',
    readScope: [],
    readScopeDeclared: true,
    writeScope: [],
    scopeUnavailable: true,
  }
}

function recoveredDelegationPolicy(label, role) {
  if (!ROLE_NAMES.has(role)) return unavailableRecoveredPolicy(role)
  const match = /\s\[tier-policy=([A-Za-z0-9_-]+)\]$/.exec(label)
  if (!match) return unavailableRecoveredPolicy(role)
  try {
    const raw = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'))
    const readScope = recoveredScopeList(raw && raw.readScope)
    const writeScope = recoveredScopeList(raw && raw.writeScope)
    if (!readScope || !writeScope || typeof raw.readScopeDeclared !== 'boolean') return unavailableRecoveredPolicy(role)
    if (role === 'implementer' ? !writeScope.length : writeScope.length) return unavailableRecoveredPolicy(role)
    return { role, readOnly: role !== 'implementer', readScope, readScopeDeclared: raw.readScopeDeclared, writeScope }
  } catch (e) {
    return unavailableRecoveredPolicy(role)
  }
}

export function createRoutingRuntime({ state, llm, planMode, agentDefaultModel, childRoutes, diagnostics, availableProviders }) {
  const childTiers = new WeakMap()
  const sessionModes = new WeakMap()
  const sessionBaselines = new WeakMap()
  const escalations = new WeakMap()
  const fallbackStates = new WeakMap()
  const cheapEfforts = new WeakMap()
  const childPromotions = new WeakMap()
  const managedAgents = new WeakSet()

  function tierLabel(tier) { return tier.provider + '/' + tier.model + ' (' + tier.reasoningEffort + ')' }

  function agentIdentity(agent) {
    let id = '?'
    let origin = '?'
    try { id = String(agent && agent.id) } catch (e) { id = 'unreadable' }
    try { origin = String(agent && agent.session && agent.session.header && agent.session.header.origin || '') || '(main)' } catch (e) { origin = 'unreadable' }
    return id + '[' + origin + ']'
  }

  function continuableChildRoute(agent) {
    try {
      const id = agent && agent.session && agent.session.id
      if (typeof id === 'string' && childRoutes.has(id)) return childRoutes.get(id)
      const events = agent && agent.session && agent.session.events
      if (!Array.isArray(events)) return null
      for (const event of events) {
        const data = event && event.type === 'subagent/descriptor' && event.data
        const label = data && typeof data.label === 'string' ? data.label : ''
        const delegateMatch = label.match(/^tier-delegate:(cheap|strong):([^:]+):/)
        const workerMatch = label.match(/^tier-worker:(cheap|strong):/)
        const match = delegateMatch || workerMatch
        if (!match) continue
        const tierName = match[1]
        const tier = state[tierName]
        const provider = typeof data.agentProvider === 'string' ? data.agentProvider : (agent.options && agent.options.provider)
        const model = typeof data.agentModel === 'string' ? data.agentModel : (agent.options && agent.options.model)
        if (typeof provider === 'string' && typeof model === 'string') {
          const route = { tierName, provider, model, reasoningEffort: tier.reasoningEffort }
          if (delegateMatch) {
            const role = delegateMatch[2]
            route.policy = recoveredDelegationPolicy(label, role)
          }
          return route
        }
      }
    } catch (e) {}
    return null
  }

  function tierOf(tierName) { return tierName === 'strong' ? state.strong : state.cheap }

  function chainFor(agent, tierName) {
    const tier = tierOf(tierName)
    return (tier && Array.isArray(tier.fallback)) ? tier.fallback : []
  }

  function activeFallbackTarget(agent, tierName) {
    if (!agent || !fallbackStates.has(agent)) return null
    const rec = fallbackStates.get(agent)
    const now = Date.now()
    if (rec.tierName !== tierName || rec.index < 0 || rec.until <= now) {
      fallbackStates.delete(agent)
      return null
    }
    const chain = chainFor(agent, tierName)
    if (rec.index >= chain.length) {
      fallbackStates.delete(agent)
      return null
    }
    return chain[rec.index]
  }

  function explicitContinuableTarget(agent, route) {
    const fallback = activeFallbackTarget(agent, route.tierName)
    if (fallback) return { tierName: route.tierName, provider: fallback.provider, model: fallback.model, reasoningEffort: fallback.reasoningEffort }
    return route
  }

  function isChildAgent(agent) {
    if (!agent) return false
    if (childTiers.has(agent) || continuableChildRoute(agent)) return true
    try { return !!(agent.session && agent.session.header && agent.session.header.origin === 'subagent') } catch (e) { return false }
  }

  function managesAgent(agent) {
    if (!agent || delegatedMain(agent) || effectiveMode(agent) === 'off') return false
    return managedAgents.has(agent) || isChildAgent(agent)
  }

  function childPolicy(agent) {
    const route = continuableChildRoute(agent)
    if (route) return route.policy || null
    // Native subagents are not orchestration roles. They retain the host's
    // sandbox policy and ordinary subagent routing; only tier-owned workers
    // receive deterministic role restrictions.
    return null
  }

  function effectiveMode(agent) {
    if (agent && sessionModes.has(agent)) return sessionModes.get(agent)
    return state.mode
  }

  function delegatedMain(agent) {
    return !!agent && !isChildAgent(agent) && effectiveMode(agent) === 'delegated'
  }

  function planActive(agent) {
    try {
      const events = agent && agent.session && agent.session.events
      if (!events) return false
      let active = false
      for (const event of events) {
        if (event && event.type === 'plan/mode') active = !!(event.data && event.data.active)
      }
      return active
    } catch (e) { return false }
  }

  function setPlanMode(agent, active) {
    if (planMode && agent) {
      try {
        const outcome = planMode.set(agent, active)
        if (outcome) return outcome
      } catch (e) {}
    }
    if (agent && agent.session && typeof agent.session.append === 'function') {
      try {
        agent.session.append('plan/mode', { active })
        return 'committed'
      } catch (e) {}
    }
    return 'unavailable'
  }

  function escalationActive(agent) {
    if (!agent || !escalations.has(agent)) return false
    const record = escalations.get(agent)
    if (record.until > Date.now()) return true
    if (record.until > 0) escalations.delete(agent)
    return false
  }

  function tierNameFor(agent, planActiveOverride) {
    if (agent && childPromotions.get(agent) === 'strong') return 'strong'
    const route = continuableChildRoute(agent)
    return resolveTierSpec({
      explicitTier: route ? route.tierName : (agent && childTiers.has(agent) ? childTiers.get(agent) : undefined),
      sessionMode: agent ? sessionModes.get(agent) : undefined,
      escalated: escalationActive(agent),
      isChild: isChildAgent(agent),
      subagentPolicy: state.subagentPolicy,
      mode: state.mode,
      planActive: planActiveOverride === undefined ? planActive(agent) : planActiveOverride,
    })
  }

  function headerOf(session) {
    try { return session && typeof session.requestHeader === 'function' ? session.requestHeader() : undefined } catch (e) { return undefined }
  }

  function headerConfigOf(session) {
    const header = headerOf(session)
    return header ? header.config : undefined
  }

  function defaultSelectionTarget() {
    try {
      if (agentDefaultModel) {
        const selection = agentDefaultModel.currentSelection()
        if (selection && typeof selection.provider === 'string') return { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort }
      }
    } catch (e) {}
    return null
  }

  function captureBaseline(agent) {
    if (!agent || sessionBaselines.has(agent)) return sessionBaselines.get(agent) || null
    let baseline = null
    try {
      const current = headerConfigOf(agent.session)
      if (current && typeof current.provider === 'string' && typeof current.model === 'string') baseline = { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort }
    } catch (e) {}
    if (!baseline) {
      try {
        const options = agent.options
        if (options && typeof options.provider === 'string' && typeof options.model === 'string') baseline = { provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort }
      } catch (e) {}
    }
    if (!baseline) baseline = defaultSelectionTarget()
    if (baseline) sessionBaselines.set(agent, baseline)
    return baseline
  }

  function ensureHeader(agent, target) {
    if (!agent || !target) return
    try {
      const session = agent.session
      if (!session || typeof session.append !== 'function' || typeof session.requestHeader !== 'function') return
      const currentHeader = headerOf(session)
      const current = currentHeader && currentHeader.config
      if (current && current.provider === target.provider && current.model === target.model && current.reasoningEffort === target.reasoningEffort) return
      const config = { ...(current || {}), provider: target.provider, model: target.model }
      if (target.reasoningEffort === undefined) delete config.reasoningEffort
      else config.reasoningEffort = target.reasoningEffort
      session.append('request/header', {
        header: { config },
        reason: 'change',
      })
      diagnostics.headerWrites += 1
      diagnostics.lastHeader = 'wrote ' + tierLabel(target) + ' for ' + agentIdentity(agent) + ' (was ' + (current ? current.provider + '/' + current.model : 'none') + ')'
    } catch (e) {
      diagnostics.lastHeader = 'header write failed: ' + String(e && e.message || e)
      console.error('tier: header write failed: ' + String(e && e.message || e))
    }
  }

  function applyTarget(agent, target) {
    if (!agent || !target) return
    managedAgents.add(agent)
    captureBaseline(agent)
    try {
      if (agent.options && typeof agent.options === 'object') {
        agent.options.provider = target.provider
        agent.options.model = target.model
        if (target.reasoningEffort === undefined) delete agent.options.reasoningEffort
        else agent.options.reasoningEffort = target.reasoningEffort
      }
    } catch (e) {
      console.error('tier: agent options update failed: ' + String(e && e.message || e))
    }
    ensureHeader(agent, target)
  }

  function triggerFallback(agent, tierName, failureText) {
    const chain = chainFor(agent, tierName)
    if (!Array.isArray(chain) || chain.length === 0) return { exhausted: true }
    let record = fallbackStates.get(agent)
    const now = Date.now()
    if (!record || record.tierName !== tierName || record.index < 0 || record.until <= now) record = { index: -1, until: 0 }
    const next = advanceFallback(record, chain, now, state.fallbackTtlMs)
    if (!next) {
      fallbackStates.delete(agent)
      diagnostics.lastFallback = '#' + (diagnostics.fallbacks + 1) + ' chain exhausted for ' + agentIdentity(agent) + ' (' + tierName + '): ' + failureText
      return { exhausted: true }
    }
    fallbackStates.set(agent, { ...next, tierName })
    diagnostics.fallbacks += 1
    const target = chain[next.index]
    diagnostics.lastFallback = '#' + diagnostics.fallbacks + ' fallback ' + tierName + ' -> ' + target.provider + '/' + target.model + ' (TTL ' + Math.round(state.fallbackTtlMs / 1000) + 's, index ' + next.index + ') for ' + agentIdentity(agent) + ': ' + failureText
    return { target, index: next.index }
  }

  function clearRoutingTransients(agent) {
    if (!agent) return
    fallbackStates.delete(agent)
    cheapEfforts.delete(agent)
  }

  function cheapEffortState(agent) {
    if (!agent || !cheapEfforts.has(agent)) return null
    const record = cheapEfforts.get(agent)
    if (record.until !== 0 && record.until <= Date.now()) {
      cheapEfforts.delete(agent)
      return null
    }
    return record
  }

  function currentCheapEffort(agent) {
    const record = cheapEffortState(agent)
    return record ? record.effort : state.cheap.reasoningEffort
  }

  async function declaredEfforts(provider, model) {
    try {
      if (llm && typeof llm.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(provider, model)
        if (info && info.reasoning && Array.isArray(info.reasoning.efforts)) return info.reasoning.efforts.map(function (effort) { return effort && effort.id }).filter(function (id) { return typeof id === 'string' })
      }
    } catch (e) {}
    return null
  }

  async function normalizeTargetReasoningEffort(target) {
    if (!target || typeof target.provider !== 'string' || typeof target.model !== 'string') return target
    const declared = await declaredEfforts(target.provider, target.model)
    if (declared === null || target.reasoningEffort === undefined || declared.indexOf(target.reasoningEffort) !== -1) return target
    return { ...target, reasoningEffort: undefined }
  }

  async function validateEffortFor(provider, model, effort) {
    const declared = await declaredEfforts(provider, model)
    if (declared === null) return { ok: true, available: [] }
    return validateReasoningEffort(effort, declared)
  }

  async function raiseCheapEffort(agent, reason) {
    if (!agent) return { raised: false, effort: null, message: 'no agent' }
    const current = currentCheapEffort(agent)
    const declared = await declaredEfforts(state.cheap.provider, state.cheap.model)
    const next = nextEffortStep(current, declared)
    if (!next) {
      const ceiling = declared && declared.length ? ' model ' + state.cheap.provider + '/' + state.cheap.model + ' declares only: ' + declared.join(', ') : ' already at max'
      diagnostics.lastEffort = 'effort raise blocked: cheap effort stays ' + current + ' for ' + agentIdentity(agent) + ' (' + reason + ');' + ceiling
      return { raised: false, effort: current, message: 'Cheap tier effort stays ' + current + ';' + ceiling + '.' }
    }
    cheapEfforts.set(agent, { effort: next, until: Date.now() + state.effortTtlMs })
    diagnostics.effortRaises += 1
    diagnostics.lastEffort = '#' + diagnostics.effortRaises + ' cheap effort ' + current + ' -> ' + next + ' (' + reason + ') for ' + agentIdentity(agent)
    return { raised: true, effort: next, message: 'Cheap tier effort raised to ' + next + ' for this session (TTL ' + Math.round(state.effortTtlMs / 1000) + 's).' }
  }

  function strongStandaloneTarget() {
    if (state.strong.followSession) {
      const selection = defaultSelectionTarget()
      if (selection) return selection
    }
    return state.strong
  }

  function effectiveTarget(agent, tierName) {
    const tier = tierOf(tierName)
    const fallback = activeFallbackTarget(agent, tierName)
    if (fallback) return { tierName, provider: fallback.provider, model: fallback.model, reasoningEffort: fallback.reasoningEffort }
    if (tierName === 'strong') {
      if (tier.followSession) {
        const selection = defaultSelectionTarget()
        if (selection) return { tierName, provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort }
      }
      return { tierName, provider: tier.provider, model: tier.model, reasoningEffort: tier.reasoningEffort }
    }
    return { tierName, provider: tier.provider, model: tier.model, reasoningEffort: currentCheapEffort(agent) }
  }

  function resolveTarget(agent, planActiveOverride) {
    if (agent && childPromotions.get(agent) === 'strong') return effectiveTarget(agent, 'strong')
    const route = continuableChildRoute(agent)
    if (route) return explicitContinuableTarget(agent, route)
    const tierName = tierNameFor(agent, planActiveOverride)
    return tierName ? effectiveTarget(agent, tierName) : null
  }

  function scheduledProvider(agent) {
    try {
      if (agent && agent.options && typeof agent.options.provider === 'string') return agent.options.provider
    } catch (e) {}
    const route = continuableChildRoute(agent)
    if (route) return explicitContinuableTarget(agent, route).provider
    const header = headerConfigOf(agent && agent.session)
    return header && typeof header.provider === 'string' ? header.provider : ''
  }

  function effectiveExecutionTier(agent) {
    if (effectiveMode(agent) === 'off' || delegatedMain(agent)) {
      try {
        const selection = agentDefaultModel && agentDefaultModel.currentSelection()
        if (selection && selection.provider === state.cheap.provider && selection.model === state.cheap.model) return 'cheap'
      } catch (e) {}
      return 'strong'
    }
    return tierNameFor(agent) === 'cheap' ? 'cheap' : 'strong'
  }

  async function applyRoute(tier, persist, agent) {
    if (tier === 'auto') {
      if (agent) { sessionModes.set(agent, 'auto'); childPromotions.delete(agent) }
      clearRoutingTransients(agent)
      if (agent && !isChildAgent(agent)) applyTarget(agent, effectiveTarget(agent, planActive(agent) ? 'strong' : 'cheap'))
      return { applied: tier, message: 'Routing mode set to auto for THIS session (plan mode -> strong tier, execution -> cheap tier). Other sessions keep their own mode.' }
    }
    if (tier === 'delegated') {
      if (agent) { sessionModes.set(agent, 'delegated'); childPromotions.delete(agent) }
      clearRoutingTransients(agent)
      if (agent && !isChildAgent(agent)) {
        const selected = captureBaseline(agent) || defaultSelectionTarget()
        const target = await normalizeTargetReasoningEffort(selected)
        if (target) applyTarget(agent, target)
      }
      return { applied: tier, message: 'This session keeps its main agent on the session-selected model; only subagents are tier-routed.' }
    }
    if (tier === 'off') {
      if (agent) { sessionModes.set(agent, 'off'); childPromotions.delete(agent) }
      clearRoutingTransients(agent)
      if (agent && !isChildAgent(agent)) {
        const selected = captureBaseline(agent) || defaultSelectionTarget()
        const target = await normalizeTargetReasoningEffort(selected)
        if (target) applyTarget(agent, target)
      }
      return { applied: tier, message: 'Routing disabled for THIS session; its model returned to the default. Other sessions are unaffected; only explicit commands and tools act here (the high-impact guard still applies while this session\'s default stays the cheap tier).' }
    }
    const target = state[tier]
    if (!target) return { applied: tier, message: 'Unknown tier "' + tier + '". Use strong, cheap, auto, delegated, or off.' }
    if (availableProviders().indexOf(target.provider) === -1) return { applied: tier, message: 'Provider "' + target.provider + '" is not registered. Registered: ' + availableProviders().join(', ') }
    if (agent) {
      sessionModes.set(agent, tier)
      if (isChildAgent(agent) && tier === 'strong') childPromotions.set(agent, 'strong')
      else childPromotions.delete(agent)
    }
    clearRoutingTransients(agent)
    if (agent) applyTarget(agent, effectiveTarget(agent, tier))
    let persisted = ''
    if (persist && agentDefaultModel) {
      try {
        await agentDefaultModel.saveSelection({ provider: target.provider, model: target.model, reasoningEffort: target.reasoningEffort })
        persisted = ' Saved as the session default.'
      } catch (e) {
        persisted = ' Could not persist the session default: ' + String(e && e.message || e)
      }
    }
    return { applied: tier, message: 'This session now routes to the ' + tier + ' tier (' + tierLabel(target) + '). Other sessions keep their own mode.' + persisted }
  }

  async function handleAgentError(agent, failure, failureText) {
    if (!agent || effectiveMode(agent) === 'off' || delegatedMain(agent)) return
    const failedTier = tierNameFor(agent)
    const now = Date.now()
    let record = escalations.get(agent)
    if (!record || now - record.windowStart > state.escalateWindowMs) {
      record = { count: 0, windowStart: now, until: 0 }
      escalations.set(agent, record)
    }
    record.count += 1
    const escalatedNow = record.count >= state.escalateThreshold && record.until < now
    if (escalatedNow) {
      record.until = now + state.escalateTtlMs
      diagnostics.escalations += 1
      diagnostics.lastEscalation = '#' + diagnostics.escalations + ' escalated ' + agentIdentity(agent) + ' for ' + Math.round(state.escalateTtlMs / 1000) + 's after ' + record.count + ' errors'
      applyTarget(agent, effectiveTarget(agent, 'strong'))
    }
    const classification = classifyFallback(failure)
    if (classification !== 'ignore' && !escalatedNow && failedTier === 'cheap') await raiseCheapEffort(agent, 'error retry (' + failureText.slice(0, 60) + ')')
  }

  function fallbackStatus(agent) {
    if (!agent || !fallbackStates.has(agent)) return null
    const record = fallbackStates.get(agent)
    if (!fallbackActive(record, Date.now())) return null
    const chain = record.tierName ? chainFor(agent, record.tierName) : []
    return { ...record, chain, target: chain[record.index] || null }
  }

  return {
    tierLabel,
    agentIdentity,
    continuableChildRoute,
    explicitContinuableTarget,
    isChildAgent,
    childPolicy,
    managesAgent,
    effectiveMode,
    delegatedMain,
    planActive,
    setPlanMode,
    escalationActive,
    tierNameFor,
    resolveTarget,
    headerConfigOf,
    captureBaseline,
    applyTarget,
    defaultSelectionTarget,
    chainFor,
    triggerFallback,
    clearRoutingTransients,
    currentCheapEffort,
    validateEffortFor,
    raiseCheapEffort,
    strongStandaloneTarget,
    effectiveTarget,
    effectiveExecutionTier,
    scheduledProvider,
    applyRoute,
    handleAgentError,
    fallbackStatus,
    setChildTier(agent, tier) { if (agent) childTiers.set(agent, tier) },
    setCheapEffort(agent, effort, until) { if (agent) cheapEfforts.set(agent, { effort, until }) },
    setSessionMode(agent, mode) { if (agent) sessionModes.set(agent, mode) },
    sessionMode(agent) { return agent && sessionModes.has(agent) ? sessionModes.get(agent) : state.mode },
  }
}

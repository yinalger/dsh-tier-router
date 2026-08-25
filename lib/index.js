// dsh-tier-router — Tiered model routing for DeepSeek Harness.
//
// v0.5.1 (tier-router-plus): every tier carries an ordered fallback chain and
// reasoning effort is picked by task intensity — the strong tier follows the
// session model selection by default, the cheap tier starts at medium and can
// raise to high/max (bounded by the model's declared efforts).
//
// Routes model steps by task difficulty: a strong tier (default
// deepseek-v4-pro) handles planning / architecture / review, a cheap tier
// (default deepseek-v4-flash) handles routine implementation. Provides
// plan-mode-aware auto routing, /advisor + tier_advisor consultations,
// tier_review, a deterministic high-impact escalation guard, failure
// auto-escalation, and subagent tiering via tier_worker / subagent policy.
//
// Main sessions are routed by writing the session request/header before each
// step (agent/inbox/inserted + plan/mode events), which is the seam the
// api-proxy selection layer reads. Subagent children are routed directly at
// session request header; subagent children receive their tier directly at
// creation (tier_worker agentOptions), never by rewriting the model-selection
// waterfall. Tier configuration persists in the
// `tier-router` settings namespace; per-session routing modes are transient.

import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { createOrchestrationRuntime } from './orchestration/runtime.js'
import { registerOrchestrationTools } from './orchestration/tools.js'
import { registerRoutingTools } from './tools/routing.js'
import { registerConsultationTools } from './tools/consultation.js'
import { registerWorkerTool } from './tools/worker.js'
import { registerTierCommands } from './commands.js'
import { createRoutingRuntime } from './routing/runtime.js'
import { createPeakScheduleRuntime } from './routing/peak-schedule.js'
import { childPolicyViolation, exactFileTarget } from './safety/child-policy.js'
import { syncInstalledTieredPreset } from './preset-sync.js'
import {
  isHighImpact, classifyFallback, migrateTierConfig,
  DEFAULT_DEEPSEEK_PEAK_WINDOWS, normalizePeakWindows,
} from './pure.js'

export const name = 'tier-routing'

export const Config = z.object({
  hostPresetSync: z.boolean().default(false),
})

const fallbackEntrySchema = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string(),
})

const peakWindowSchema = z.object({
  days: z.array(z.number()).default([1, 2, 3, 4, 5]),
  start: z.string(),
  end: z.string(),
})

const tierSchema = z.object({
  mode: z.union(['auto', 'strong', 'cheap', 'delegated', 'off']).default('auto'),
  strongProvider: z.string().default('deepseek-official'),
  strongModel: z.string().default('deepseek-v4-pro'),
  strongEffort: z.string().default('max'),
  strongFollowSession: z.boolean().default(true),
  strongFallback: z.array(fallbackEntrySchema).default([]),
  cheapProvider: z.string().default('deepseek-official'),
  cheapModel: z.string().default('deepseek-v4-flash'),
  cheapEffort: z.string().default('medium'),
  cheapFollowSession: z.boolean().default(false),
  cheapFallback: z.array(fallbackEntrySchema).default([]),
  subagentPolicy: z.union(['inherit', 'cheap', 'strong']).default('inherit'),
  peakScheduleEnabled: z.boolean().default(false),
  peakScheduleScope: z.union(['routed', 'providers']).default('routed'),
  peakScheduleProviders: z.array(z.string()).default(['deepseek-official']),
  peakScheduleAction: z.union(['pause', 'continue']).default('pause'),
  peakScheduleTimezone: z.string().default('Asia/Shanghai'),
  peakWindows: z.array(peakWindowSchema).default(DEFAULT_DEEPSEEK_PEAK_WINDOWS),
  orchestrationEnabled: z.boolean().default(true),
  orchestrationMaxTasksPerBatch: z.number().default(4),
  orchestrationMaxConcurrentChildren: z.number().default(3),
  orchestrationStrongConcurrency: z.number().default(1),
  orchestrationMaxTokensPerChild: z.number().default(16000),
  orchestrationTaskTimeoutMs: z.number().default(900000),
})

export function apply(ctx, config = {}) {
  if (config.hostPresetSync === true) {
    try {
      const outcome = syncInstalledTieredPreset(fileURLToPath(new URL('../agent-presets/', import.meta.url)))
      if (ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info('tier: preset ' + outcome + ' in DSH discovery root')
    } catch (e) {
      const message = 'tier: preset sync failed: ' + String(e && e.message || e)
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(message)
      else console.error(message)
    }
    return
  }
  const llm = ctx.get('llm')
  if (!llm) {
    console.error('tier: llm service unavailable')
    return
  }
  const commands = ctx.get('commands')
  const tools = ctx.get('tools')
  const planMode = ctx.get('planMode')
  const agentDefaultModel = ctx.get('agentDefaultModel')
  const systemPrompt = ctx.get('systemPrompt')
  const subagents = ctx.get('subagents')
  const agents = ctx.get('agents')
  const settings = ctx.get('settings')
  const jobs = ctx.get('jobs')
  if (jobs && typeof jobs.attachController === 'function') {
    // jobs.start refuses an owner no controller serves; attaching one from
    // the host-scoped context guarantees background tier_worker works even
    // when the composition loads dsh-tool-jobs only under agent scopes.
    try {
      jobs.attachController('tier-worker')
    } catch (e) {
      console.error('tier: jobs controller attach failed (background tier_worker may be refused): ' + String(e && e.message || e))
    }
  }

  const state = {
    strong: migrateTierConfig('strong', null),
    cheap: migrateTierConfig('cheap', null),
    mode: 'auto',
    subagentPolicy: 'inherit',
    escalateThreshold: 2,
    escalateWindowMs: 60000,
    escalateTtlMs: 180000,
    fallbackTtlMs: 300000,
    effortTtlMs: 300000,
    peakScheduleEnabled: false,
    peakScheduleScope: 'routed',
    peakScheduleProviders: ['deepseek-official'],
    peakScheduleAction: 'pause',
    peakScheduleTimezone: 'Asia/Shanghai',
    peakWindows: normalizePeakWindows(DEFAULT_DEEPSEEK_PEAK_WINDOWS),
    orchestrationEnabled: true,
    orchestrationMaxTasksPerBatch: 4,
    orchestrationMaxConcurrentChildren: 3,
    orchestrationStrongConcurrency: 1,
    orchestrationMaxTokensPerChild: 16000,
    orchestrationTaskTimeoutMs: 900000,
  }
  // Orchestration reserves routes before child materialization; routing reads
  // the same registry before the first child request is assembled.
  const continuableChildRoutes = new Map()
  const implementerReadTargets = new WeakMap()
  let peakSchedule = null
  const diag = { requestSteps: 0, guardChecks: 0, guardDenies: 0, headerWrites: 0, inboxSeen: 0, planFlips: 0, errorsSeen: 0, escalations: 0, fallbacks: 0, effortRaises: 0, lastRouting: '', lastGuard: '', lastGuardError: '', lastHeader: '', lastError: '', lastEscalation: '', lastFallback: '', lastEffort: '' }

  function sessionSandboxMode(agent) {
    try {
      const events = agent && agent.session && agent.session.events
      if (!Array.isArray(events)) return undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event && event.type === 'sandbox/mode') return event.data && event.data.mode
      }
    } catch (e) {}
    return undefined
  }

  function hasSandboxDenialContext(exec) {
    return exec && (exec.sandboxDenied === true || exec.sandboxDenial === true || (exec.context && exec.context.sandboxDenied === true))
  }

  function normalizeSandboxArguments(exec) {
    const names = ['bash', 'pwsh', 'read', 'edit', 'write']
    if (!exec || names.indexOf(exec.name) === -1) return { ok: true }
    const args = exec.arguments
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: true }
    const sameMode = args.sandbox_permissions === 'workspace-write'
      && sessionSandboxMode(exec.agent) === 'workspace-write'
      && !hasSandboxDenialContext(exec)
    const emptyJustification = args.sandbox_permissions === undefined && args.justification === ''
    if (!sameMode && !emptyJustification) return { ok: true }
    const fields = sameMode ? ['sandbox_permissions', 'justification'] : ['justification']
    // DSH deliberately freezes ToolExecution.arguments before the pre-execute
    // waterfall.  Do not mutate that snapshot: replace the still-writable
    // execution slot with a new frozen top-level object instead.
    const executionDescriptor = Object.getOwnPropertyDescriptor(exec, 'arguments')
    if (executionDescriptor && executionDescriptor.writable === false) return { ok: false, reason: 'Tool arguments cannot safely replace the invalid sandbox escalation fields.' }
    try {
      const normalized = { ...args }
      for (const field of fields) delete normalized[field]
      exec.arguments = Object.freeze(normalized)
    } catch (e) {
      return { ok: false, reason: 'Tool arguments could not be safely normalized; the call was blocked.' }
    }
    return { ok: true, changed: true }
  }

  function requireImplementerRead(exec, policy) {
    if (!policy || policy.role !== 'implementer' || (exec.name !== 'edit' && exec.name !== 'write')) return null
    const target = exactFileTarget(exec.arguments, exec.agent)
    const observed = implementerReadTargets.get(exec.agent)
    if (!target || !observed || !observed.has(target)) {
      return 'implementer must first call read on this exact file before ' + exec.name + ': ' + String(exec.arguments && exec.arguments.file_path || '(missing file_path)')
    }
    return null
  }

  function rememberImplementerRead(exec, policy) {
    if (!policy || policy.role !== 'implementer' || exec.name !== 'read') return
    const target = exactFileTarget(exec.arguments, exec.agent)
    if (!target) return
    let observed = implementerReadTargets.get(exec.agent)
    if (!observed) {
      observed = new Set()
      implementerReadTargets.set(exec.agent, observed)
    }
    observed.add(target)
  }

  function normalizePeakProviders(value) {
    if (!Array.isArray(value)) return ['deepseek-official']
    return [...new Set(value.filter(function (item) { return typeof item === 'string' && item.trim() }).map(function (item) { return item.trim() }))]
  }

  function boundedInteger(value, fallback, min, max) {
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback
  }

  function applyOrchestrationSettings(raw) {
    state.orchestrationEnabled = raw && raw.orchestrationEnabled !== false
    state.orchestrationMaxTasksPerBatch = boundedInteger(raw && raw.orchestrationMaxTasksPerBatch, 4, 1, 16)
    state.orchestrationMaxConcurrentChildren = boundedInteger(raw && raw.orchestrationMaxConcurrentChildren, 3, 1, 8)
    state.orchestrationStrongConcurrency = boundedInteger(raw && raw.orchestrationStrongConcurrency, 1, 1, state.orchestrationMaxConcurrentChildren)
    state.orchestrationMaxTokensPerChild = boundedInteger(raw && raw.orchestrationMaxTokensPerChild, 16000, 256, 131072)
    state.orchestrationTaskTimeoutMs = boundedInteger(raw && raw.orchestrationTaskTimeoutMs, 900000, 1000, 86400000)
  }

  // ---- durable tier configuration (settings namespace) --------------------
  let settingsScope = null
  if (settings && typeof settings.register === 'function') {
    try {
      settingsScope = settings.register('tier-router', tierSchema)
      const saved = settingsScope.get()
      state.mode = ['auto', 'strong', 'cheap', 'delegated', 'off'].indexOf(saved.mode) !== -1 ? saved.mode : 'auto'
      state.strong = migrateTierConfig('strong', { followSession: saved.strongFollowSession, provider: saved.strongProvider, model: saved.strongModel, reasoningEffort: saved.strongEffort, fallback: saved.strongFallback })
      state.cheap = migrateTierConfig('cheap', { followSession: saved.cheapFollowSession, provider: saved.cheapProvider, model: saved.cheapModel, reasoningEffort: saved.cheapEffort, fallback: saved.cheapFallback })
      state.subagentPolicy = saved.subagentPolicy
      state.peakScheduleEnabled = saved.peakScheduleEnabled === true
      state.peakScheduleScope = saved.peakScheduleScope === 'providers' ? 'providers' : 'routed'
      state.peakScheduleProviders = normalizePeakProviders(saved.peakScheduleProviders)
      state.peakScheduleAction = saved.peakScheduleAction === 'continue' ? 'continue' : 'pause'
      state.peakScheduleTimezone = typeof saved.peakScheduleTimezone === 'string' && saved.peakScheduleTimezone ? saved.peakScheduleTimezone : 'Asia/Shanghai'
      state.peakWindows = normalizePeakWindows(saved.peakWindows)
      applyOrchestrationSettings(saved)
      settingsScope.watch((next) => {
        try {
          state.mode = ['auto', 'strong', 'cheap', 'delegated', 'off'].indexOf(next.mode) !== -1 ? next.mode : 'auto'
          state.strong = migrateTierConfig('strong', { followSession: next.strongFollowSession, provider: next.strongProvider, model: next.strongModel, reasoningEffort: next.strongEffort, fallback: next.strongFallback })
          state.cheap = migrateTierConfig('cheap', { followSession: next.cheapFollowSession, provider: next.cheapProvider, model: next.cheapModel, reasoningEffort: next.cheapEffort, fallback: next.cheapFallback })
          state.subagentPolicy = next.subagentPolicy
          state.peakScheduleEnabled = next.peakScheduleEnabled === true
          state.peakScheduleScope = next.peakScheduleScope === 'providers' ? 'providers' : 'routed'
          state.peakScheduleProviders = normalizePeakProviders(next.peakScheduleProviders)
          state.peakScheduleAction = next.peakScheduleAction === 'continue' ? 'continue' : 'pause'
          state.peakScheduleTimezone = typeof next.peakScheduleTimezone === 'string' && next.peakScheduleTimezone ? next.peakScheduleTimezone : 'Asia/Shanghai'
          state.peakWindows = normalizePeakWindows(next.peakWindows)
          applyOrchestrationSettings(next)
          if (peakSchedule) peakSchedule.settingsChanged()
        } catch (e) {
          console.error('tier: settings watch failed: ' + String(e && e.message || e))
        }
      })
    } catch (e) {
      console.error('tier: settings registration failed, config stays in-memory: ' + String(e && e.message || e))
    }
  }

  async function persistTierConfig() {
    if (!settingsScope) return ''
    try {
      await settingsScope.update({
        mode: state.mode,
        strongProvider: state.strong.provider,
        strongModel: state.strong.model,
        strongEffort: state.strong.reasoningEffort,
        strongFollowSession: state.strong.followSession,
        strongFallback: state.strong.fallback,
        cheapProvider: state.cheap.provider,
        cheapModel: state.cheap.model,
        cheapEffort: state.cheap.reasoningEffort,
        cheapFollowSession: state.cheap.followSession,
        cheapFallback: state.cheap.fallback,
        subagentPolicy: state.subagentPolicy,
        peakScheduleEnabled: state.peakScheduleEnabled,
        peakScheduleScope: state.peakScheduleScope,
        peakScheduleProviders: state.peakScheduleProviders,
        peakScheduleAction: state.peakScheduleAction,
        peakScheduleTimezone: state.peakScheduleTimezone,
        peakWindows: state.peakWindows,
        orchestrationEnabled: state.orchestrationEnabled,
        orchestrationMaxTasksPerBatch: state.orchestrationMaxTasksPerBatch,
        orchestrationMaxConcurrentChildren: state.orchestrationMaxConcurrentChildren,
        orchestrationStrongConcurrency: state.orchestrationStrongConcurrency,
        orchestrationMaxTokensPerChild: state.orchestrationMaxTokensPerChild,
        orchestrationTaskTimeoutMs: state.orchestrationTaskTimeoutMs,
      })
      return ' Saved to tier-router settings.'
    } catch (e) {
      console.error('tier: settings update failed: ' + String(e && e.message || e))
      return ' (settings persist failed: ' + String(e && e.message || e) + ')'
    }
  }

  // ---- registration isolation: a name conflict must not kill the plugin ---
  function safeRegister(label, fn) {
    try {
      fn()
      return true
    } catch (e) {
      console.error('tier: ' + label + ' registration failed (continuing without it): ' + String(e && e.message || e))
      return false
    }
  }

  let providerCache = null
  let providerCacheAt = 0
  function availableProviders() {
    const now = Date.now()
    if (providerCache && now - providerCacheAt < 10000) return providerCache
    try {
      providerCache = (llm.listProviders() || []).map(function (p) { return p.id })
      providerCacheAt = now
    } catch (e) {
      console.error('tier: listProviders failed: ' + String(e && e.message || e))
      providerCache = providerCache || []
    }
    return providerCache
  }

  const orchestration = createOrchestrationRuntime({ state, subagents, childRoutes: continuableChildRoutes })
  const routing = createRoutingRuntime({ state, llm, planMode, agentDefaultModel, childRoutes: continuableChildRoutes, diagnostics: diag, availableProviders })
  const {
    tierLabel, agentIdentity, continuableChildRoute, explicitContinuableTarget, isChildAgent,
    effectiveMode, delegatedMain, planActive, setPlanMode, escalationActive, tierNameFor,
    resolveTarget, headerConfigOf, captureBaseline, applyTarget, defaultSelectionTarget,
    chainFor, triggerFallback, clearRoutingTransients, currentCheapEffort, validateEffortFor,
    raiseCheapEffort, strongStandaloneTarget, effectiveTarget, effectiveExecutionTier, applyRoute,
  } = routing
  peakSchedule = createPeakScheduleRuntime({ state, scheduledProvider: routing.scheduledProvider, managedAgent: routing.managesAgent, diagnostics: diag, agentIdentity })

  const ADVISOR_SYSTEM = [
    'You are the Tier Advisor: the strong-tier consultant for a coding agent that implements work in a cheaper model.',
    'Answer ONE explicit decision question using the provided evidence. Do not implement; do not take over the task.',
    'Return, in order: Recommendation; Decisive evidence; Rejected alternatives; Risks; Implementation constraints; Acceptance criteria; Remaining uncertainty.',
    'If the evidence is insufficient, state the cheapest additional check needed instead of guessing. Be concise.',
  ].join('\n')

  const REVIEW_SYSTEM = [
    'You are the Tier Reviewer: an independent strong-tier reviewer for a coding agent.',
    'Review the provided work state and evidence for correctness, security, data integrity, compatibility, and completeness.',
    'Return, in order: Verdict (APPROVE or NEEDS-CHANGES or BLOCKED); Issues ranked by severity with concrete fixes; Unverified claims; Recommended follow-ups.',
    'Only claim what the evidence supports. Be concise.',
  ].join('\n')

  let msgSeq = 0
  async function streamText(tier, system, userText, signal) {
    if (availableProviders().indexOf(tier.provider) === -1) {
      throw new Error('provider "' + tier.provider + '" is not registered in this process. Registered: ' + availableProviders().join(', '))
    }
    const options = {
      provider: tier.provider,
      model: tier.model,
      reasoningEffort: tier.reasoningEffort,
      system: system,
      messages: [{
        id: 'tier-msg-' + (++msgSeq) + '-' + Date.now(),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: { kind: 'user' },
      }],
      signal: signal,
    }
    let text = ''
    let finish = null
    try {
      for await (const chunk of llm.stream(options)) {
        if (chunk && chunk.type === 'text-delta') text += chunk.text
        else if (chunk && chunk.type === 'finish') finish = chunk.reason
      }
    } catch (e) {
      finish = { kind: 'error', failure: { message: String(e && e.message || e) } }
    }
    if (!finish) finish = { kind: 'error', failure: { message: 'stream ended without a finish chunk' } }
    if (finish.kind === 'stop' && text.trim().length > 0) return { text: text.trim(), ok: true, truncated: false }
    if (finish.kind === 'max-tokens' && text.trim().length > 0) return { text: text.trim() + '\n[truncated by max-tokens]', ok: true, truncated: true }
    if (finish.kind === 'aborted') return { text: 'Call was aborted.', ok: false }
    return { text: 'Call failed: ' + String(finish.failure && finish.failure.message || finish.kind), ok: false }
  }


  async function listModelsText() {
    const lines = []
    for (const provider of availableProviders()) {
      try {
        const models = await llm.listModels(provider)
        lines.push(provider + ': ' + ((models || []).map(function (m) { return m.id }).join(', ') || '(no catalog)'))
      } catch (e) {
        lines.push(provider + ': (listModels failed: ' + String(e && e.message || e) + ')')
      }
    }
    return lines.join('\n')
  }

  function chainText(tier) {
    const chain = tier && tier.fallback
    if (!Array.isArray(chain) || chain.length === 0) return '(none)'
    return chain.map(function (f) { return f.provider + '/' + f.model + '@' + f.reasoningEffort }).join(' -> ')
  }

  function statusText(agent) {
    let sessionDefault = ''
    if (agentDefaultModel) {
      try {
        const sel = agentDefaultModel.currentSelection()
        if (sel && typeof sel.provider === 'string') sessionDefault = 'session default: ' + sel.provider + '/' + sel.model + ' (' + (sel.reasoningEffort || 'default') + ')'
      } catch (e) {}
    }
    return [
      'Tiered model routing',
      '  mode: global=' + state.mode + ', this session=' + (agent ? routing.sessionMode(agent) : 'n/a') + ' (per-session via /tier strong|cheap|auto|delegated|off; escalate: ' + state.escalateThreshold + ' errors / ' + Math.round(state.escalateWindowMs / 1000) + 's window -> ' + Math.round(state.escalateTtlMs / 1000) + 's strong)',
      '  strong: ' + tierLabel(state.strong) + (state.strong.followSession ? ' (follows session selection)' : '') + '; fallback: ' + chainText(state.strong),
      '  cheap:  ' + tierLabel(state.cheap) + '; fallback: ' + chainText(state.cheap),
      '  fallback TTL: ' + Math.round(state.fallbackTtlMs / 1000) + 's; effort TTL: ' + Math.round(state.effortTtlMs / 1000) + 's',
      '  peak scheduling: ' + (state.peakScheduleEnabled ? 'enabled' : 'disabled') + '; scope=' + state.peakScheduleScope + '; providers=' + (state.peakScheduleProviders.join(', ') || '(none)') + '; this session=' + (agent ? peakSchedule.sessionMode(agent) : 'n/a') + '; applies=' + (agent ? peakSchedule.appliesTo(agent) : 'n/a') + '; action=' + state.peakScheduleAction + '; timezone=' + state.peakScheduleTimezone + '; current=' + peakSchedule.status().stage.stage + '; next transition=' + peakSchedule.status().next + '; weekday peak windows=' + state.peakWindows.map(function (w) { return w.start + '-' + w.end }).join(', '),
      '  config persisted: ' + (settingsScope ? 'yes (tier-router settings namespace)' : 'no (settings service unavailable, in-memory only)'),
      '  subagents: ' + state.subagentPolicy,
      '  orchestration: ' + (state.orchestrationEnabled ? 'enabled' : 'disabled') + '; active=' + orchestration.counts().active + '; queued=' + orchestration.counts().queued + '; limits: tasks=' + state.orchestrationMaxTasksPerBatch + ' concurrent=' + state.orchestrationMaxConcurrentChildren + ' strong=' + state.orchestrationStrongConcurrency + ' maxTokens=' + state.orchestrationMaxTokensPerChild + ' timeout=' + Math.round(state.orchestrationTaskTimeoutMs / 1000) + 's; batches=' + orchestration.size(),
      '  subagent providers: ' + (subagents ? subagents.list().join(', ') : 'n/a') + '; background jobs: ' + (jobs ? 'available' : 'unavailable'),
      '  diag: requestSteps=' + diag.requestSteps + ' guardChecks=' + diag.guardChecks + ' guardDenies=' + diag.guardDenies + ' headerWrites=' + diag.headerWrites + ' inboxSeen=' + diag.inboxSeen + ' planFlips=' + diag.planFlips + ' errorsSeen=' + diag.errorsSeen + ' escalations=' + diag.escalations + ' fallbacks=' + diag.fallbacks + ' effortRaises=' + diag.effortRaises,
      diag.lastRouting ? '  lastRouting: ' + diag.lastRouting : '',
      diag.lastGuard ? '  lastGuard: ' + diag.lastGuard : '',
      diag.lastGuardError ? '  lastGuardError: ' + diag.lastGuardError : '',
      diag.lastHeader ? '  lastHeader: ' + diag.lastHeader : '',
      diag.lastError ? '  lastError: ' + diag.lastError : '',
      diag.lastEscalation ? '  lastEscalation: ' + diag.lastEscalation : '',
      diag.lastFallback ? '  lastFallback: ' + diag.lastFallback : '',
      diag.lastEffort ? '  lastEffort: ' + diag.lastEffort : '',
      sessionDefault ? '  ' + sessionDefault : '  session default: unavailable',
      '  providers: ' + availableProviders().join(', '),
    ].join('\n')
  }


  async function applyConfigure(args, agent) {
    const tierName = args.tier === 'strong' ? 'strong' : 'cheap'
    const current = state[tierName]
    if (args.followSession === true && tierName !== 'strong') {
      return { ok: false, message: 'follow-session is only supported for the strong tier.' }
    }
    const provider = args.provider || current.provider
    const model = args.model || current.model
    if (availableProviders().indexOf(provider) === -1) {
      return { ok: false, message: 'Provider "' + provider + '" is not registered. Registered: ' + availableProviders().join(', ') }
    }
    const effort = args.reasoningEffort || current.reasoningEffort
    if (args.reasoningEffort) {
      const check = await validateEffortFor(provider, model, args.reasoningEffort)
      if (!check.ok) {
        return { ok: false, message: 'Rejected effort "' + args.reasoningEffort + '" for ' + provider + '/' + model + ': the model declares only ' + check.available.join(', ') + '.' }
      }
    }
    const next = migrateTierConfig(tierName, {
      followSession: typeof args.followSession === 'boolean' ? args.followSession : current.followSession,
      provider: provider,
      model: model,
      reasoningEffort: effort,
      fallback: Array.isArray(args.fallback) ? args.fallback : current.fallback,
    })
    for (const fb of next.fallback) {
      const check = await validateEffortFor(fb.provider, fb.model, fb.reasoningEffort)
      if (!check.ok) {
        return { ok: false, message: 'Rejected fallback entry ' + fb.provider + '/' + fb.model + ' with effort "' + fb.reasoningEffort + '": the model declares only ' + check.available.join(', ') + '.' }
      }
    }
    const orchestrationSettings = {
      orchestrationEnabled: args.orchestrationEnabled === undefined ? state.orchestrationEnabled : args.orchestrationEnabled,
      orchestrationMaxTasksPerBatch: args.orchestrationMaxTasksPerBatch === undefined ? state.orchestrationMaxTasksPerBatch : args.orchestrationMaxTasksPerBatch,
      orchestrationMaxConcurrentChildren: args.orchestrationMaxConcurrentChildren === undefined ? state.orchestrationMaxConcurrentChildren : args.orchestrationMaxConcurrentChildren,
      orchestrationStrongConcurrency: args.orchestrationStrongConcurrency === undefined ? state.orchestrationStrongConcurrency : args.orchestrationStrongConcurrency,
      orchestrationMaxTokensPerChild: args.orchestrationMaxTokensPerChild === undefined ? state.orchestrationMaxTokensPerChild : args.orchestrationMaxTokensPerChild,
      orchestrationTaskTimeoutMs: args.orchestrationTaskTimeoutMs === undefined ? state.orchestrationTaskTimeoutMs : args.orchestrationTaskTimeoutMs,
    }
    if (typeof orchestrationSettings.orchestrationEnabled !== 'boolean'
      || !Number.isInteger(orchestrationSettings.orchestrationMaxTasksPerBatch) || orchestrationSettings.orchestrationMaxTasksPerBatch < 1 || orchestrationSettings.orchestrationMaxTasksPerBatch > 16
      || !Number.isInteger(orchestrationSettings.orchestrationMaxConcurrentChildren) || orchestrationSettings.orchestrationMaxConcurrentChildren < 1 || orchestrationSettings.orchestrationMaxConcurrentChildren > 8
      || !Number.isInteger(orchestrationSettings.orchestrationStrongConcurrency) || orchestrationSettings.orchestrationStrongConcurrency < 1 || orchestrationSettings.orchestrationStrongConcurrency > orchestrationSettings.orchestrationMaxConcurrentChildren
      || !Number.isInteger(orchestrationSettings.orchestrationMaxTokensPerChild) || orchestrationSettings.orchestrationMaxTokensPerChild < 256 || orchestrationSettings.orchestrationMaxTokensPerChild > 131072
      || !Number.isInteger(orchestrationSettings.orchestrationTaskTimeoutMs) || orchestrationSettings.orchestrationTaskTimeoutMs < 1000 || orchestrationSettings.orchestrationTaskTimeoutMs > 86400000) {
      return { ok: false, message: 'Invalid orchestration limits: tasks 1-16, concurrent 1-8, strong 1-concurrent, maxTokens 256-131072, timeoutMs 1000-86400000.' }
    }
    state[tierName] = next
    applyOrchestrationSettings(orchestrationSettings)
    if (args.subagentPolicy && ['inherit', 'cheap', 'strong'].indexOf(args.subagentPolicy) !== -1) state.subagentPolicy = args.subagentPolicy
    if (agent && !isChildAgent(agent) && (effectiveMode(agent) === tierName || effectiveMode(agent) === 'auto')) applyTarget(agent, effectiveTarget(agent, tierName))
    let persisted = ''
    if (args.sessionOnly !== true) persisted = await persistTierConfig()
    if (args.persist && agentDefaultModel) {
      try {
        await agentDefaultModel.saveSelection({ provider: provider, model: model, reasoningEffort: effort })
        persisted += ' Saved as the session default.'
      } catch (e) {
        persisted += ' Could not persist the session default: ' + String(e && e.message || e)
      }
    }
    return { ok: true, message: 'Configured ' + tierName + ' tier: ' + tierLabel(state[tierName]) + (state[tierName].followSession ? ' (follows session selection)' : '') + '; fallback: ' + chainText(state[tierName]) + '. Subagent policy: ' + state.subagentPolicy + '. Orchestration: ' + (state.orchestrationEnabled ? 'enabled' : 'disabled') + ', tasks=' + state.orchestrationMaxTasksPerBatch + ', concurrent=' + state.orchestrationMaxConcurrentChildren + ', strong=' + state.orchestrationStrongConcurrency + ', maxTokens=' + state.orchestrationMaxTokensPerChild + ', timeout=' + Math.round(state.orchestrationTaskTimeoutMs / 1000) + 's.' + persisted }
  }

  function parseSetArgs(tokens) {
    const out = {}
    let i = 0
    while (i < tokens.length) {
      const tok = tokens[i]
      if (tok === '--fallback') {
        const p = tokens[i + 1]
        const m = tokens[i + 2]
        const e = tokens[i + 3]
        if (!p || !m || !e) throw new Error('usage: --fallback <provider> <model> <effort>')
        if (!out.fallback) out.fallback = []
        out.fallback.push({ provider: p, model: m, reasoningEffort: e })
        i = i + 4
      } else if (tok === 'follow-session' || tok === '--follow-session') {
        out.followSession = true
        i = i + 1
      } else if (out.provider === undefined) {
        out.provider = tok
        i = i + 1
      } else if (out.model === undefined) {
        out.model = tok
        i = i + 1
      } else if (out.effort === undefined) {
        out.effort = tok
        i = i + 1
      } else {
        throw new Error('unexpected argument "' + tok + '" (expected --fallback <provider> <model> <effort> or follow-session)')
      }
    }
    return out
  }

  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => peakSchedule.dispose())

    ctx.on('agent/pre-step', async (payload, next) => {
      try {
        await peakSchedule.beforeStep(payload && payload.agent, payload && payload.signal)
      } catch (e) {
        console.error('tier: peak schedule wait failed: ' + String(e && e.message || e))
      }
      return next()
    })

    ctx.on('agent/inbox/inserted', (payload) => {
      diag.inboxSeen = diag.inboxSeen + 1
      try {
        const agent = payload && payload.agent
        const message = payload && payload.message
        if (!agent || !message) return
        const source = message.source
        if (source && source.kind === 'subagent-settled') {
          orchestration.settle(String(source.senderSessionId || ''), source.summary)
          return
        }
        if (effectiveMode(agent) === 'off') return
        try { if (!source || source.kind !== 'user') return } catch (e) {}
        orchestration.markRunning(agent)
        captureBaseline(agent)
        if (delegatedMain(agent)) {
          const selected = captureBaseline(agent) || defaultSelectionTarget()
          if (selected) applyTarget(agent, selected)
          return
        }
        // Children created by ordinary subagent tools inherit their parent
        // options. Update their options before the first loop request so the
        // configured policy is real routing, not merely guard classification.
        const target = resolveTarget(agent)
        if (target) applyTarget(agent, target)
      } catch (e) {
        console.error('tier: inbox routing failed: ' + String(e && e.message || e))
      }
    })

    ctx.on('session/event', (session, event) => {
      try {
        if (!event || event.type !== 'plan/mode') return
        diag.planFlips = diag.planFlips + 1
        const active = !!(event.data && event.data.active)
        const agent = agents ? agents.get(session.id) : undefined
        if (!agent || isChildAgent(agent)) return
        if (effectiveMode(agent) === 'off') return
        if (delegatedMain(agent)) {
          const selected = captureBaseline(agent) || defaultSelectionTarget()
          if (selected) applyTarget(agent, selected)
          return
        }
        // Use the event's own active flag (the session log may not include
        // this event yet) and let resolveTierSpec honor an explicit
        // per-session mode: a session locked to cheap/strong must NOT follow
        // plan-state flips.
        const target = resolveTarget(agent, active)
        if (target) applyTarget(agent, target)
      } catch (e) {
        console.error('tier: plan-flip routing failed: ' + String(e && e.message || e))
      }
    })

    ctx.on('agent/error', async (payload) => {
      diag.errorsSeen = diag.errorsSeen + 1
      try {
        const agent = payload && payload.agent
        if (!agent) return
        const failure = payload && payload.error
        const failureText = String(failure && (failure.message || failure.code) || failure || 'unknown').slice(0, 140)
        diag.lastError = '#' + diag.errorsSeen + ' ' + agentIdentity(agent) + ': ' + failureText
        await routing.handleAgentError(agent, failure, failureText)
      } catch (e) {
        console.error('tier: error handler failed: ' + String(e && e.message || e))
      }
    })

    ctx.on('agent/request-error', async (payload, next) => {
      try {
        const agent = payload && payload.agent
        const failure = payload && payload.failure
        if (!agent || effectiveMode(agent) === 'off' || delegatedMain(agent)) return next()
        if (classifyFallback(failure) !== 'fallback') return next()
        const tierName = tierNameFor(agent)
        if (!tierName) return next()
        const failureText = String(failure && (failure.message || failure.code) || 'unknown').slice(0, 140)
        const outcome = triggerFallback(agent, tierName, failureText)
        orchestration.recordFallback(agent, outcome)
        if (!outcome || !outcome.target) return next()
        applyTarget(agent, outcome.target)
        return { kind: 'retry' }
      } catch (e) {
        console.error('tier: request-error recovery failed: ' + String(e && e.message || e))
        return next()
      }
    })

    ctx.on('tools/pre-execute', async (exec, next) => {
      diag.guardChecks = diag.guardChecks + 1
      const checkNo = diag.guardChecks
      let guardedChild = false
      try {
        guardedChild = routing.isChildAgent(exec.agent)
        const normalized = normalizeSandboxArguments(exec)
        if (!normalized.ok) {
          diag.guardDenies = diag.guardDenies + 1
          diag.lastGuard = 'check' + checkNo + ': INVALID SANDBOX ARGUMENTS (' + agentIdentity(exec.agent) + ')'
          return { kind: 'deny', reason: normalized.reason }
        }
        const policy = routing.childPolicy(exec.agent)
        const policyHit = childPolicyViolation(policy, exec.name, exec.arguments, exec.agent)
        if (policyHit) {
          diag.guardDenies = diag.guardDenies + 1
          diag.lastGuard = 'check' + checkNo + ': CHILD POLICY DENIED (' + agentIdentity(exec.agent) + ') ' + policyHit.slice(0, 80)
          return { kind: 'deny', reason: policyHit + '. Ask the parent to re-dispatch with an appropriate role or writeScope.' }
        }
        const readRequired = requireImplementerRead(exec, policy)
        if (readRequired) {
          diag.guardDenies = diag.guardDenies + 1
          diag.lastGuard = 'check' + checkNo + ': IMPLEMENTER READ REQUIRED (' + agentIdentity(exec.agent) + ')'
          return { kind: 'deny', reason: readRequired }
        }
        rememberImplementerRead(exec, policy)
        const tier = effectiveExecutionTier(exec.agent)
        if (tier !== 'cheap') { diag.lastGuard = 'check' + checkNo + ': tier=' + tier + ' allow (' + agentIdentity(exec.agent) + ')'; return next() }
        const hit = isHighImpact(exec.name, exec.arguments)
        if (!hit) { diag.lastGuard = 'check' + checkNo + ': tier=cheap, not high-impact (' + agentIdentity(exec.agent) + ')'; return next() }
        diag.guardDenies = diag.guardDenies + 1
        diag.lastGuard = 'check' + checkNo + ': DENIED (' + agentIdentity(exec.agent) + ') ' + hit.slice(0, 60)
        const raised = await raiseCheapEffort(exec.agent, 'high-impact guard deny')
        return {
          kind: 'deny',
          reason: hit + ' — this high-impact action would execute on the cheap tier (' + tierLabel(state.cheap) + '). Escalate first: call tier_route with tier "strong" (or /tier strong), then re-issue the action.' + (raised.raised ? ' Cheap tier effort raised to ' + raised.effort + '.' : ''),
        }
      } catch (e) {
        diag.lastGuardError = 'check' + checkNo + ': ' + String(e && e.message || e)
        console.error('tier: guard failed: ' + String(e && e.message || e))
        if (guardedChild) return { kind: 'deny', reason: 'Subagent safety classification failed; the tool call was denied rather than executed. Ask the parent to inspect tier_status and retry safely.' }
        return next()
      }
    })
  }

  if (tools) {
    registerRoutingTools({ tools, safeRegister, state, routing, statusText, applyRoute, applyConfigure, tierLabel })
    registerConsultationTools({ tools, safeRegister, state, tierLabel, strongStandaloneTarget, streamText, advisorSystem: ADVISOR_SYSTEM, reviewSystem: REVIEW_SYSTEM })
    registerWorkerTool({ tools, safeRegister, state, subagents, jobs, routing, availableProviders, tierLabel })
    registerOrchestrationTools({ tools, safeRegister, runtime: orchestration, state, subagents, availableProviders })
  }

  if (commands) {
    registerTierCommands({ commands, safeRegister, state, routing, diagnostics: diag, statusText, listModelsText, applyConfigure, parseSetArgs, persistTierConfig, streamText, peakSchedule, advisorSystem: ADVISOR_SYSTEM, reviewSystem: REVIEW_SYSTEM })
  }

  if (systemPrompt) {
    safeRegister('prompt section', () => systemPrompt.section({
      name: 'tier-routing',
      order: 120,
      text: function () {
        return [
          '## Tiered model routing',
          'This session uses tiered routing: strong = ' + tierLabel(state.strong) + (state.strong.followSession ? ' (follows your session model selection)' : '') + '; cheap = ' + tierLabel(state.cheap) + '. Fallback chains: strong -> ' + chainText(state.strong) + '; cheap -> ' + chainText(state.cheap) + '. Global routing default: ' + state.mode + ' (a per-session override may apply in this session); subagent policy: ' + state.subagentPolicy + '.',
          '- In auto mode, the session model follows plan state: plan mode runs on the strong tier, execution on the cheap tier (applied when a new message arrives or plan mode flips). In delegated mode, the main agent stays on the session-selected model. It may handle small, single-file, low-risk edits directly; use `tier_delegate` for independent parallel investigation, multi-file or cross-module work, and complex implementation. For a simple single decision, call `tier_advisor`.',
          '- A deterministic guard denies high-impact tool calls (rm -rf, sudo, force push, credential/secret file edits, ...) while the cheap tier executes: call `tier_route` with tier "strong" first, then re-issue the action.',
          '- Repeated model-step errors automatically escalate the session to the strong tier for a few minutes (failure auto-escalation; inactive in off mode).',
          '- Each tier has a fallback chain: if the primary model is unavailable (quota, rate limit, unknown model, credential or 5xx errors), the next chain entry runs the same task, then the tier returns to its primary after ' + Math.round(state.fallbackTtlMs / 1000) + 's. The cheap tier starts at medium reasoning effort and raises itself (to high/max, bounded by what the model declares) when a task proves hard; you may call "tier_escalate_effort" or /tier effort <medium|high|max> to set it explicitly.',
          '- Delegate bounded implementation packets to `tier_worker` (cheap tier by default; use tier "strong" for hard analysis). You may pass outputSchema for structured results, toolFilter to restrict worker tools, maxDepth to cap delegation depth, persona to override the worker persona, and background to run via the jobs service.',
           '- Use `tier_delegate` when independent tasks need parallel investigation or non-overlapping implementation. Select explorer (cheap/read-only), implementer (cheap/scoped writes), analyst (strong/read-only), or verifier (strong/read-only); declare readScope/writeScope, acceptance criteria, and optional maxTokens/timeoutMs. Declared readScope is enforced for local read/search/image tools; verifier inspects existing validation evidence but cannot start shell commands. The batch may queue under configured total/strong concurrency budgets. Use `tier_batch_status` to inspect settlement/fallback state and `tier_batch_cancel` only when owned work should stop. Do not use it for dependent tasks, overlapping writers, or a single decision that `tier_advisor` can answer.',
           '- Delegated implementers have deterministic edit/write-only permissions: do not ask them to run pwsh, bash, shell, or exec_command. The parent owns shell commands and validation. Do not pass `sandbox_permissions: "workspace-write"` when the current session is already workspace-write; that is not an escalation and will be rejected. Never retry a same-mode sandbox escalation.',
           '- Every delegated implementer must first use `read` on the exact `file_path` before `edit` or `write` on that file. Reading a directory or using grep/search does not satisfy this observation requirement.',
           '- For ordinary `bash`, `pwsh`, `read`, `write`, and `edit` calls, omit `sandbox_permissions` and `justification`; these fields are optional escalation fields, not required tool arguments. Add both fields only after the tool result explicitly reports a sandbox denial, retry at most once with a strictly wider sandbox mode, and provide a non-empty one-sentence justification. Never preemptively escalate, retry the same mode, or send either field alone.',
           '- For `edit`, `old_string` must match exactly once. Use a longer unique anchor for one occurrence; use `replace_all: true` only when every occurrence is intended to change. A duplicate-match error is an edit-input problem, not a reason to request sandbox escalation.',
          '- Before committing to an approach, call `tier_advisor` when: requirements stay ambiguous after inspection; the work implicates architecture, security, authentication, data integrity, destructive migration, or compatibility and a decision is needed; several plausible root causes remain after the cheapest checks; two evidence-based attempts failed; or final validation exposes a high-cost unresolved risk. Provide ONE decision question plus the evidence already collected.',
          '- Call `tier_review` before declaring a high-risk task complete: pass the exact change set and validation results.',
          '- Use `tier_route` to switch tiers for a stretch of work; use `tier_configure` to change which provider/model backs each tier; use `tier_status` to inspect routing state.',
          '- Never claim a tier or model ran unless a tool result or step header identifies it.',
        ].join('\n')
      },
    }))
  }

  console.log('tier: active — mode=' + state.mode + ' strong=' + tierLabel(state.strong) + (state.strong.followSession ? ' (followSession)' : '') + ' cheap=' + tierLabel(state.cheap) + ' fallbackTtl=' + Math.round(state.fallbackTtlMs / 1000) + 's subagentPolicy=' + state.subagentPolicy + ' guard=on escalate=on persist=' + (settingsScope ? 'settings' : 'memory'))
}

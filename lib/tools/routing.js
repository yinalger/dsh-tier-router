import { defineTool } from '@deepseek-ai/dsh-tools'

export function registerRoutingTools(deps) {
  const { tools, safeRegister, state, routing, statusText, applyRoute, applyConfigure, tierLabel } = deps
  const { effectiveExecutionTier, delegatedMain, agentIdentity, escalationActive, headerConfigOf, currentCheapEffort, raiseCheapEffort } = routing
    const statusTool = defineTool({
      name: 'tier_status',
      description: 'Report the live routing state of the tiered model routing plugin: mode, tier configuration, persistence state, escalation state, listener counters, the effective tier computed for the calling agent, and any last routing/guard diagnostics.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
          },
        },
        render(args, value) { return [{ type: 'text', text: value.status }] },
      },
      async execute(args, exec) {
        let effective = 'unknown'
        let identity = 'unknown'
        let escalated = false
        try {
          const guardTier = effectiveExecutionTier(exec.agent)
          effective = delegatedMain(exec.agent) ? 'session-default (delegated main; guard class ' + guardTier + ')' : guardTier
          identity = agentIdentity(exec.agent)
          escalated = escalationActive(exec.agent)
        } catch (e) {
          effective = 'error: ' + String(e && e.message || e)
        }
        let headerNow = 'none'
        try { const c = headerConfigOf(exec.agent && exec.agent.session); headerNow = c ? c.provider + '/' + c.model + '/' + (c.reasoningEffort || 'default') : 'none' } catch (e) { headerNow = 'unreadable' }
        let fallbackLine = '  fallback state: main model (no fallback active)'
        let effortLine = '  cheap effort: ' + currentCheapEffort(exec.agent)
        try {
          const fallback = routing.fallbackStatus(exec.agent)
          if (fallback) fallbackLine = '  fallback state: tier=' + (fallback.tierName || '?') + ' index=' + fallback.index + '/' + fallback.chain.length + ' until=' + new Date(fallback.until).toISOString() + ' (target ' + (fallback.target ? fallback.target.provider + '/' + fallback.target.model : '?') + ')'
        } catch (e) {}
        const lines = [
          statusText(exec.agent),
          '  calling agent: ' + identity + (escalated ? ' (ESCALATED to strong)' : ''),
          '  effective tier for calling agent: ' + effective,
          fallbackLine,
          effortLine,
          '  current session header: ' + headerNow,
        ]
        return { status: lines.join('\n') }
      },
    })
    safeRegister('tier_status tool', () => tools.register(statusTool))

    const routeTool = defineTool({
      name: 'tier_route',
      description: 'Set the routing mode for THIS session only (other sessions keep their own mode). strong = ' + tierLabel(state.strong) + ' for hard stretches (architecture, debugging, design); cheap = ' + tierLabel(state.cheap) + ' for routine implementation; auto = strong while plan mode is active and cheap while executing; delegated = keep the main agent on the session-selected model and route only subagents; off = disable per-step routing for this session and return it to its default model.',
      parameters: {
        tier: { type: 'string', required: true, enum: ['strong', 'cheap', 'auto', 'delegated', 'off'], description: 'Routing tier or delegated-only mode to apply to this session.' },
        persist: { type: 'boolean', description: 'Also persist the choice as the session default model selection. Default false.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            applied: { type: 'string', required: true },
            message: { type: 'string', required: true },
          },
        },
        render(args, value) { return [{ type: 'text', text: 'Tier route (' + value.applied + '): ' + value.message }] },
      },
      async execute(args, exec) {
        return applyRoute(args.tier, args.persist === true, exec.agent)
      },
    })
    safeRegister('tier_route tool', () => tools.register(routeTool))

    const configureTool = defineTool({
      name: 'tier_configure',
      description: 'Configure tier provider/model/effort, fallback chains, the ordinary subagent policy, and orchestration admission budgets. Any registered provider and model id work. Efforts are validated against the target model\'s declared reasoning efforts when metadata is available. The configuration persists in the tier-router settings namespace (pass sessionOnly: true for a transient change); persist: true also writes the session default model.',
      parameters: {
        tier: { type: 'string', required: true, enum: ['strong', 'cheap'], description: 'Which tier to configure.' },
        provider: { type: 'string', description: 'Registered provider route, e.g. "deepseek-official". Default keeps the current value.' },
        model: { type: 'string', description: 'Model id for that provider, e.g. "deepseek-v4-flash". Default keeps the current value.' },
        reasoningEffort: { type: 'string', description: 'Reasoning effort for this tier (any string; validated against the model\'s declared efforts). Default keeps the current value.' },
        followSession: { type: 'boolean', description: 'Strong tier only: when true the primary model follows the session model selection; the explicit provider/model/effort remain as the fallback base.' },
        fallback: { type: 'json', description: 'Optional ordered fallback chain: [{ provider, model, reasoningEffort }]. Default keeps the current chain.' },
        subagentPolicy: { type: 'string', enum: ['inherit', 'cheap', 'strong'], description: 'Optional: how all subagent steps route (inherit = same rules as the main agent).' },
        orchestrationEnabled: { type: 'boolean', description: 'Enable or disable tier_delegate batch creation.' },
        orchestrationMaxTasksPerBatch: { type: 'integer', description: 'Maximum task packets per tier_delegate batch, 1-16.' },
        orchestrationMaxConcurrentChildren: { type: 'integer', description: 'Global active continuable child cap, 1-8.' },
        orchestrationStrongConcurrency: { type: 'integer', description: 'Global active strong-tier child cap, 1 through orchestrationMaxConcurrentChildren.' },
        orchestrationMaxTokensPerChild: { type: 'integer', description: 'Per-child model output token cap, 256-131072.' },
        orchestrationTaskTimeoutMs: { type: 'integer', description: 'Per-child timeout before an interrupt is requested, 1000-86400000 milliseconds.' },
        sessionOnly: { type: 'boolean', description: 'Keep the change in-memory only (default false = persist to settings).' },
        persist: { type: 'boolean', description: 'Also save this tier as the session default model selection. Default false.' },

      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            message: { type: 'string', required: true },
          },
        },
        render(args, value) { return [{ type: 'text', text: value.message }] },
      },
      async execute(args, exec) {
        return applyConfigure(args, exec.agent)
      },
    })
    safeRegister('tier_configure tool', () => tools.register(configureTool))

    const escalateEffortTool = defineTool({
      name: 'tier_escalate_effort',
      description: 'Raise the cheap-tier reasoning effort one step for the calling agent (medium -> high -> max, bounded by what the cheap model actually declares). Call when the current task is harder than the cheap tier baseline: more reasoning effort may avoid further failed attempts.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            effort: { type: 'string' },
            message: { type: 'string', required: true },
          },
        },
        render(args, value) { return [{ type: 'text', text: value.message }] },
      },
      async execute(args, exec) {
        const r = await raiseCheapEffort(exec.agent, 'tier_escalate_effort tool')
        return { ok: r.raised, effort: r.effort || undefined, message: r.message }
      },
    })
    safeRegister('tier_escalate_effort tool', () => tools.register(escalateEffortTool))
}

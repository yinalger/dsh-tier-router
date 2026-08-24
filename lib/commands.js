import { EFFORT_LADDER } from './pure.js'

export function registerTierCommands(deps) {
  const {
    commands, safeRegister, state, routing, diagnostics: diag, statusText, listModelsText,
    applyConfigure, parseSetArgs, persistTierConfig, streamText, peakSchedule,
    advisorSystem: ADVISOR_SYSTEM, reviewSystem: REVIEW_SYSTEM,
  } = deps
  const {
    applyRoute, strongStandaloneTarget, validateEffortFor, agentIdentity,
    clearRoutingTransients, setPlanMode, applyTarget, effectiveTarget,
  } = routing
    safeRegister('/advisor command', () => commands.register({
      name: 'advisor',
      description: 'Consult the strong-tier advisor on one hard question',
      input: { hint: 'one decision question, optionally followed by evidence' },
      handler: async (invocation) => {
        const q = String(invocation.rawInput || '').trim()
        if (!q) return { kind: 'success', text: statusText(invocation.agent) }
        try {
          const target = strongStandaloneTarget()
          const result = await streamText(target, ADVISOR_SYSTEM, 'Decision question:\n' + q, invocation.signal)
          return { kind: 'success', text: 'Advisor (' + target.provider + '/' + target.model + '):\n' + result.text }
        } catch (e) {
          return { kind: 'error', text: 'advisor failed: ' + String(e && e.message || e) }
        }
      },
    }))

    safeRegister('/tier command', () => commands.register({
      name: 'tier',
      description: 'Control tiered model routing',
      input: { hint: 'status | strong | cheap | auto | delegated | off | plan | models | set <tier> <provider> <model> [effort] [--fallback <p> <m> <e> ...] | set strong follow-session | effort <medium|high|max> | subagent <inherit|cheap|strong> | review <focus>' },
      handler: async (invocation) => {
        const raw = String(invocation.rawInput || '').trim()
        const parts = raw.split(/\s+/)
        const sub = (parts[0] || 'status').toLowerCase()
        const rest = parts.slice(1)
        const arg = rest.join(' ')
        try {
          if (sub === 'status') return { kind: 'success', text: statusText(invocation.agent) }
          if (sub === 'strong') { const r = await applyRoute('strong', false, invocation.agent); return { kind: 'success', text: r.message } }
          if (sub === 'cheap') { const r = await applyRoute('cheap', false, invocation.agent); return { kind: 'success', text: r.message } }
          if (sub === 'auto') { const r = await applyRoute('auto', false, invocation.agent); return { kind: 'success', text: r.message } }
          if (sub === 'delegated') { const r = await applyRoute('delegated', false, invocation.agent); return { kind: 'success', text: r.message } }
          if (sub === 'off') { const r = await applyRoute('off', false, invocation.agent); return { kind: 'success', text: r.message } }
          if (sub === 'models') { return { kind: 'success', text: 'Registered providers and models:\n' + await listModelsText() } }
          if (sub === 'peak') {
            const peakMode = rest[0] || 'status'
            if (peakMode === 'status') return { kind: 'success', text: 'Peak scheduling: mode=' + peakSchedule.sessionMode(invocation.agent) + '; applies=' + peakSchedule.appliesTo(invocation.agent) + '; providerEligible=' + peakSchedule.providerEligible(invocation.agent) }
            if (['inherit', 'on', 'off'].indexOf(peakMode) === -1) return { kind: 'error', text: 'usage: /tier peak <inherit|on|off|status>' }
            peakSchedule.setSessionMode(invocation.agent, peakMode)
            return { kind: 'success', text: 'Peak scheduling for THIS session set to ' + peakMode + '.' }
          }
          if (sub === 'set') {
            const tier = rest[0]
            if (tier !== 'strong' && tier !== 'cheap') return { kind: 'error', text: 'usage: /tier set <strong|cheap> <provider> <model> [effort] [--fallback <p> <m> <e> ...] | /tier set strong follow-session' }
            let parsed
            try {
              parsed = parseSetArgs(rest.slice(1))
            } catch (e) {
              return { kind: 'error', text: String(e && e.message || e) }
            }
            if (parsed.followSession && parsed.provider) {
              return { kind: 'error', text: 'follow-session cannot be combined with a provider/model; use /tier set strong follow-session' }
            }
            if (!parsed.followSession && (!parsed.provider || !parsed.model)) {
              return { kind: 'error', text: 'usage: /tier set <strong|cheap> <provider> <model> [effort] [--fallback <p> <m> <e> ...] | /tier set strong follow-session' }
            }
            const r = await applyConfigure({ tier: tier, provider: parsed.provider, model: parsed.model, reasoningEffort: parsed.effort, followSession: parsed.followSession, fallback: parsed.fallback, sessionOnly: false, persist: false }, invocation.agent)
            return { kind: r.ok ? 'success' : 'error', text: r.message }
          }
          if (sub === 'effort') {
            const effort = rest[0]
            if (EFFORT_LADDER.indexOf(effort) === -1) return { kind: 'error', text: 'usage: /tier effort <medium|high|max>' }
            const check = await validateEffortFor(state.cheap.provider, state.cheap.model, effort)
            if (!check.ok) return { kind: 'error', text: 'Rejected effort "' + effort + '" for ' + state.cheap.provider + '/' + state.cheap.model + ': the model declares only ' + check.available.join(', ') + '.' }
            routing.setCheapEffort(invocation.agent, effort, 0)
            diag.lastEffort = 'manual cheap effort set to ' + effort + ' for ' + agentIdentity(invocation.agent)
            return { kind: 'success', text: 'Cheap tier effort set to "' + effort + '" for this session (applies while the cheap tier executes).' }
          }
          if (sub === 'subagent') {
            const policy = rest[0]
            if (['inherit', 'cheap', 'strong'].indexOf(policy) === -1) return { kind: 'error', text: 'usage: /tier subagent <inherit|cheap|strong>' }
            state.subagentPolicy = policy
            const saved = await persistTierConfig()
            return { kind: 'success', text: 'Subagent policy set to "' + policy + '".' + saved }
          }
          if (sub === 'plan') {
            routing.setSessionMode(invocation.agent, 'auto')
            clearRoutingTransients(invocation.agent)
            const outcome = setPlanMode(invocation.agent, true)
            applyTarget(invocation.agent, effectiveTarget(invocation.agent, 'strong'))
            return { kind: 'success', text: 'Routing set to auto (strong plans, cheap executes). Strong header applied immediately. Plan mode: ' + outcome + '.' }
          }
          if (sub === 'review') {
            if (!arg) return { kind: 'error', text: 'usage: /tier review <focus to review>' }
            const target = strongStandaloneTarget()
            const result = await streamText(target, REVIEW_SYSTEM, 'Review focus:\n' + arg, invocation.signal)
            return { kind: 'success', text: 'Review (' + target.provider + '/' + target.model + '):\n' + result.text }
          }
          return { kind: 'error', text: 'Unknown subcommand "' + sub + '". Use: status | strong | cheap | auto | delegated | off | plan | models | set | effort | subagent | review' }
        } catch (e) {
          return { kind: 'error', text: 'tier command failed: ' + String(e && e.message || e) }
        }
      },
    }))
}

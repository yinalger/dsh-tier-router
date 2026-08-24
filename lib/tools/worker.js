import { defineTool } from '@deepseek-ai/dsh-tools'

export function registerWorkerTool(deps) {
  const { tools, safeRegister, state, subagents, jobs, routing, availableProviders, tierLabel } = deps
    const workerTool = defineTool({
      name: 'tier_worker',
      description: 'Delegate a bounded task packet to a fresh subagent that runs on a chosen tier: cheap (configured as ' + tierLabel(state.cheap) + ') for routine implementation, or strong (configured as ' + tierLabel(state.strong) + ') for hard analysis. Optional: outputSchema for a structured result, toolFilter to restrict the worker tools, maxDepth to cap delegation depth, persona to override the worker\'s system persona, background to run via the jobs service. Returns the worker\'s final output (or structured result) and stop reason.',
      parameters: {
        task: { type: 'string', required: true, description: 'Complete self-contained task packet for the worker: objective, in-scope/out-of-scope, constraints, expected return.' },
        tier: { type: 'string', enum: ['cheap', 'strong'], description: 'Tier the worker subagent runs on. Default cheap.' },
        provider: { type: 'string', description: 'Subagent provider name. Default: the first registered provider.' },
        outputSchema: { type: 'json', description: 'Optional object-rooted JSON Schema (supported subset) for a structured result; the worker returns a validated value.' },
        toolFilter: { type: 'json', description: 'Optional ToolRestriction object { allow?: string[], deny?: string[] } restricting which tools the worker may call.' },
        maxDepth: { type: 'integer', description: 'Optional absolute delegation-depth cap for the worker and its descendants.' },
        persona: { type: 'string', description: 'Optional per-child persona shadowing the deployment persona for this worker.' },
        background: { type: 'boolean', description: 'Run the worker as a background job instead of blocking. Requires the jobs service.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            output: { type: 'string', required: true },
            structured: { type: 'json' },
            stopReason: { type: 'string', required: true },
            tier: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            background: { type: 'boolean' },
            jobId: { type: 'string' },
          },
        },
        render(args, value) {
          const head = 'Worker (' + value.tier + ' tier, ' + value.provider + '/' + value.model + ', ' + value.stopReason + '):'
          const body = value.structured !== undefined ? 'structured=' + JSON.stringify(value.structured).slice(0, 200) : value.output
          return [{ type: 'text', text: head + '\n' + body }]
        },
      },
      async execute(args, exec) {
        if (!subagents) throw new Error('tier_worker: subagents service is not mounted')
        const names = subagents.list()
        const providerName = args.provider || (names.length > 0 ? names[0] : null)
        if (!providerName) throw new Error('tier_worker: no subagent provider registered')
        const tierName = args.tier === 'strong' ? 'strong' : 'cheap'
        const tier = state[tierName]
        if (availableProviders().indexOf(tier.provider) === -1) {
          throw new Error('tier_worker: provider "' + tier.provider + '" is not registered. Registered: ' + availableProviders().join(', '))
        }
        const parent = exec.agent
        if (!parent) throw new Error('tier_worker: requires a calling agent')
        const request = {
          // The descriptor is attached during child setup, before its first turn.
          // Encoding the tier closes the guard-identification window before start() returns.
          label: 'tier-worker:' + tierName + ': ' + String(args.task).slice(0, 80),
          prompt: [{ type: 'text', text: String(args.task) }],
          parent: parent,
          // Supply the complete route when the child is created instead of
          // rewriting DSH's agent/request waterfall. DSH rc.6's model-selection
          // listener destructures the downstream result without guarding an
          // undefined value, so an extra standing-scope waterfall listener can
          // make an otherwise valid request fail before it reaches the adapter.
          agentOptions: {
            provider: tier.provider,
            model: tier.model,
            reasoningEffort: tier.reasoningEffort,
          },
          signal: exec.signal,
        }
        if (args.outputSchema && typeof args.outputSchema === 'object' && !Array.isArray(args.outputSchema)) request.outputSchema = args.outputSchema
        if (args.toolFilter && typeof args.toolFilter === 'object' && !Array.isArray(args.toolFilter)) request.toolFilter = args.toolFilter
        if (typeof args.maxDepth === 'number' && Number.isInteger(args.maxDepth) && args.maxDepth >= 0) request.maxDepth = args.maxDepth
        if (args.persona && typeof args.persona === 'string') request.persona = args.persona

        const settleRun = async (run) => {
          if (run && run.localAgent && run.localAgent !== parent) routing.setChildTier(run.localAgent, tierName)
          let result = null
          try {
            result = await run.result
          } finally {
            try { await run.dispose() } catch (e) {}
          }
          const out = []
          if (result && Array.isArray(result.output)) {
            for (const block of result.output) {
              if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
            }
          }
          const res = {
            output: out.join('\n').trim(),
            stopReason: result ? String(result.stopReason) : 'unknown',
            tier: tierName,
            provider: tier.provider,
            model: tier.model,
          }
          if (result && result.structured !== undefined) res.structured = result.structured
          return res
        }

        if (args.background === true && jobs) {
          const controller = new AbortController()
          const jobId = jobs.start({
            kind: 'subagent',
            label: String(args.task).slice(0, 100),
            owner: parent,
            run: () => ({
              cancel: (reason) => {
                controller.abort(reason ?? 'tier_worker background job killed')
              },
              // The jobs contract: done resolves to a JobOutcome —
              // { status: 'completed'|'killed'|'failed', detail?, output? } —
              // and must not reject.
              done: (async () => {
                try {
                  const run = await subagents.start(providerName, { ...request, signal: controller.signal })
                  const res = await settleRun(run)
                  return {
                    status: 'completed',
                    detail: 'tier=' + res.tier + ' model=' + res.provider + '/' + res.model + ' stopReason=' + res.stopReason,
                    output: res.structured !== undefined ? 'structured=' + JSON.stringify(res.structured) : res.output,
                  }
                } catch (e) {
                  return {
                    status: controller.signal.aborted ? 'killed' : 'failed',
                    detail: String(e && e.message || e),
                  }
                }
              })(),
            }),
          })
          return {
            output: 'started background worker',
            stopReason: 'background',
            tier: tierName,
            provider: tier.provider,
            model: tier.model,
            background: true,
            jobId: String(jobId),
          }
        }
        if (args.background === true && !jobs) {
          throw new Error('tier_worker: background mode requested but the jobs service is not mounted')
        }

        const run = await subagents.start(providerName, request)
        return settleRun(run)
      },
    })
    safeRegister('tier_worker tool', () => tools.register(workerTool))
}

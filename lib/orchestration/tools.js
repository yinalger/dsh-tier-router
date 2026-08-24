import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateDelegationTasks } from './validation.js'

export function registerOrchestrationTools({ tools, safeRegister, runtime, state, subagents, availableProviders }) {
  if (!tools) return

  const delegateTool = defineTool({
    name: 'tier_delegate',
    description: 'Create a tracked batch of independent, role-based continuable subagents. Roles: explorer (cheap, read-only investigation), implementer (cheap, scoped edits), analyst (strong, read-only complex analysis), verifier (strong, independent validation). Tasks are admitted under configured global/strong concurrency, token, and timeout budgets; queued nodes retain stable child ids. Use tier_batch_status and tier_batch_cancel for lifecycle control.',
    parameters: {
      tasks: { type: 'json', required: true, description: 'Array of independent task packets: { id, role, task, readScope?, writeScope?, tier?: auto|cheap|strong, acceptance?, maxTokens?, timeoutMs?, dependsOn? }. Implementer requires writeScope. A declared readScope is deterministically enforced for local read/search/image tools; omit it only when workspace-wide reading is intended; an explicit empty array disables local reads. Verifier cannot start shell commands. Dependencies are rejected until DAG scheduling exists.' },
      provider: { type: 'string', description: 'Continuable subagent provider name. Defaults to the first registered subagent provider.' },
      maxConcurrency: { type: 'integer', description: 'Optional batch cap from 1 to the configured global child-concurrency limit.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          batchId: { type: 'string', required: true },
          children: { type: 'json', required: true },
          queued: { type: 'json', required: true },
          rejected: { type: 'json', required: true },
        },
      },
      render(args, value) {
        const started = Array.isArray(value.children) ? value.children.length : 0
        const queued = Array.isArray(value.queued) ? value.queued.length : 0
        const rejected = Array.isArray(value.rejected) ? value.rejected.length : 0
        return [{ type: 'text', text: 'Delegation batch ' + value.batchId + ': started ' + started + ', queued ' + queued + (rejected ? ', failed ' + rejected : '') + '.' }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!state.orchestrationEnabled) throw new Error('tier_delegate: orchestration is disabled by settings')
      if (!subagents || typeof subagents.startContinuable !== 'function') throw new Error('tier_delegate: continuable subagents service is not mounted')
      const parent = exec.agent
      if (!parent) throw new Error('tier_delegate: requires a calling agent')
      const taskPackets = validateDelegationTasks(args.tasks, {
        maxTasksPerBatch: state.orchestrationMaxTasksPerBatch,
        maxTokensPerChild: state.orchestrationMaxTokensPerChild,
        taskTimeoutMs: state.orchestrationTaskTimeoutMs,
      })
      const providers = typeof subagents.list === 'function' ? subagents.list() : []
      const providerName = args.provider || (providers.length ? providers[0] : null)
      if (!providerName) throw new Error('tier_delegate: no subagent provider registered')
      if (providers.indexOf(providerName) === -1) throw new Error('tier_delegate: subagent provider "' + providerName + '" is not registered. Registered: ' + providers.join(', '))
      const maxConcurrency = args.maxConcurrency === undefined ? state.orchestrationMaxConcurrentChildren : args.maxConcurrency
      if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > state.orchestrationMaxConcurrentChildren) throw new Error('tier_delegate: maxConcurrency must be an integer from 1 to ' + state.orchestrationMaxConcurrentChildren)
      for (const packet of taskPackets) {
        const modelTier = state[packet.tier]
        if (availableProviders().indexOf(modelTier.provider) === -1) throw new Error('tier_delegate: model provider "' + modelTier.provider + '" for task "' + packet.id + '" is not registered. Registered: ' + availableProviders().join(', '))
      }
      return runtime.createBatch({ parent, provider: providerName, maxConcurrency, tasks: taskPackets })
    },
  })
  safeRegister('tier_delegate tool', () => tools.register(delegateTool))

  const batchStatusTool = defineTool({
    name: 'tier_batch_status',
    description: 'Inspect tracked tier_delegate batches owned by the calling agent. With batchId, returns every node, lifecycle state, model route, timing, fallback count, summary, and error. Without batchId, returns concise snapshots of all batches owned by this agent in the current plugin process.',
    parameters: { batchId: { type: 'string', description: 'Optional batch id returned by tier_delegate.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { batches: { type: 'json', required: true } } },
      render(args, value) {
        const batches = Array.isArray(value.batches) ? value.batches : []
        return [{ type: 'text', text: batches.length ? 'Tracked batches: ' + batches.map(function (batch) { return batch.batchId + ' (' + batch.status + ')' }).join(', ') : 'No tracked delegation batches for this agent.' }]
      },
    },
    async execute(args, exec) {
      const batches = runtime.listOwned(exec.agent, args.batchId)
      if (args.batchId && !batches.length) throw new Error('tier_batch_status: batch "' + args.batchId + '" was not found or is not owned by this agent')
      return { batches }
    },
  })
  safeRegister('tier_batch_status tool', () => tools.register(batchStatusTool))

  const batchCancelTool = defineTool({
    name: 'tier_batch_cancel',
    description: 'Cancel queued or running nodes in one tracked tier_delegate batch owned by the calling agent. Running continuable children receive an asynchronous DSH interrupt request; queued nodes are cancelled without being created.',
    parameters: {
      batchId: { type: 'string', required: true, description: 'Batch id returned by tier_delegate.' },
      taskIds: { type: 'json', description: 'Optional array of task ids. Omit to cancel every unsettled node in the batch.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { batch: { type: 'json', required: true }, cancelled: { type: 'json', required: true } } },
      render(args, value) {
        const count = Array.isArray(value.cancelled) ? value.cancelled.length : 0
        return [{ type: 'text', text: 'Cancellation requested for ' + count + ' node' + (count === 1 ? '' : 's') + ' in ' + args.batchId + '.' }]
      },
    },
    async execute(args, exec) {
      return runtime.cancel({ agent: exec.agent, batchId: args.batchId, taskIds: args.taskIds })
    },
  })
  safeRegister('tier_batch_cancel tool', () => tools.register(batchCancelTool))
}

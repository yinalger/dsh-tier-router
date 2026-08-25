import { randomUUID } from 'node:crypto'
import { ROLE_DEFINITIONS, delegationPrompt } from './roles.js'
import { scopesOverlap } from './validation.js'

function delegationPolicyLabel(packet) {
  const effectiveReadScope = [...new Set([...packet.readScope, ...packet.writeScope])]
  const encoded = Buffer.from(JSON.stringify({
    readScope: effectiveReadScope,
    readScopeDeclared: packet.readScopeDeclared || packet.writeScope.length > 0,
    writeScope: packet.writeScope,
  })).toString('base64url')
  return ' [tier-policy=' + encoded + ']'
}

async function startBounded(items, limit, start) {
  const results = new Array(items.length)
  let nextIndex = 0
  const worker = async function () {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      try {
        results[index] = { ok: true, value: await start(items[index]) }
      } catch (e) {
        results[index] = { ok: false, error: String(e && e.message || e) }
      }
    }
  }
  const workers = []
  for (let i = 0; i < Math.min(limit, items.length); i += 1) workers.push(worker())
  await Promise.all(workers)
  return results
}

function nodeIsActive(node) {
  return node && (node.status === 'starting' || node.status === 'running' || node.status === 'cancel-requested' || (node.status === 'timed-out' && node.materialized))
}

function nodeHoldsWriterScope(node) {
  return node && node.task && node.task.writeScope.length > 0 && (node.status === 'queued' || nodeIsActive(node))
}

export function createOrchestrationRuntime({ state, subagents, childRoutes }) {
  const batches = new Map()
  const nodesByChildId = new Map()
  let batchSequence = 0

  function assertNoActiveWriterConflicts(tasks) {
    for (const task of tasks) {
      if (!task.writeScope.length) continue
      for (const batch of batches.values()) {
        for (const node of batch.nodes) {
          if (!nodeHoldsWriterScope(node)) continue
          for (const requested of task.writeScope) {
            for (const held of node.task.writeScope) {
              if (scopesOverlap(requested, held)) throw new Error('tier_delegate: writeScope conflict between task "' + task.id + '" (' + requested + ') and active batch "' + batch.id + '" task "' + node.task.id + '" (' + held + ')')
            }
          }
        }
      }
    }
  }

  function counts() {
    let active = 0
    let strong = 0
    let queued = 0
    for (const batch of batches.values()) {
      for (const node of batch.nodes) {
        if (node.status === 'queued') queued += 1
        if (nodeIsActive(node)) {
          active += 1
          if (node.tier === 'strong') strong += 1
        }
      }
    }
    return { active, strong, queued }
  }

  function refreshBatchStatus(batch) {
    const active = batch.nodes.filter(nodeIsActive).length
    const queued = batch.nodes.filter(function (node) { return node.status === 'queued' }).length
    const failed = batch.nodes.filter(function (node) { return node.status === 'failed' || node.status === 'timed-out' }).length
    if (active || queued) batch.status = batch.cancelRequested ? 'cancelling' : (queued ? 'queued' : 'running')
    else if (batch.cancelRequested) batch.status = 'cancelled'
    else if (failed) batch.status = failed === batch.nodes.length ? 'failed' : 'partial-failure'
    else batch.status = 'settled'
    batch.updatedAt = Date.now()
  }

  function snapshot(batch) {
    refreshBatchStatus(batch)
    return {
      batchId: batch.id,
      status: batch.status,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      cancelRequested: batch.cancelRequested,
      limits: { maxConcurrent: batch.maxConcurrency, maxStrong: batch.maxStrong, maxTokens: batch.maxTokens, timeoutMs: batch.timeoutMs },
      nodes: batch.nodes.map(function (node) {
        return {
          taskId: node.task.id,
          childId: node.childId,
          role: node.task.role,
          tier: node.tier,
          provider: node.provider,
          model: node.model,
          status: node.status,
          startedAt: node.startedAt || null,
          settledAt: node.settledAt || null,
          timeoutAt: node.timeoutAt || null,
          maxTokens: node.maxTokens,
          timeoutMs: node.timeoutMs,
          summary: node.summary || '',
          error: node.error || '',
          fallbacks: node.fallbacks || 0,
        }
      }),
    }
  }

  function batchOwnedBy(batch, agent) {
    if (!batch || !agent) return false
    if (batch.parent === agent) return true
    try { return batch.parentSessionId === agent.session.id } catch (e) { return false }
  }

  function clearNodeTimeout(node) {
    if (node.timeoutHandle) {
      clearTimeout(node.timeoutHandle)
      node.timeoutHandle = null
    }
  }

  function requestNodeInterrupt(batch, node, reason) {
    if (!subagents || typeof subagents.interrupt !== 'function') return false
    try {
      subagents.interrupt(node.childId, { kind: 'ancestor', agent: batch.parent })
      node.interruptReason = reason
      return true
    } catch (e) {
      node.error = String(e && e.message || e)
      return false
    }
  }

  function abandonNodeStart(node, reason) {
    node.startAbandoned = true
    if (node.controller && !node.controller.signal.aborted) node.controller.abort(reason)
    if (node.startReject) {
      const reject = node.startReject
      node.startReject = null
      reject(new Error(reason))
    }
  }

  function armNodeTimeout(batch, node) {
    clearNodeTimeout(node)
    node.timeoutAt = Date.now() + node.timeoutMs
    node.timeoutHandle = setTimeout(function () {
      if (!nodeIsActive(node)) return
      const wasStarting = node.status === 'starting' && !node.materialized
      node.status = 'timed-out'
      node.error = 'timed out after ' + node.timeoutMs + 'ms; interrupt requested'
      if (wasStarting) abandonNodeStart(node, 'tier_delegate child creation timed out after ' + node.timeoutMs + 'ms')
      else requestNodeInterrupt(batch, node, 'timeout')
      refreshBatchStatus(batch)
      void pump()
    }, node.timeoutMs)
    if (node.timeoutHandle && typeof node.timeoutHandle.unref === 'function') node.timeoutHandle.unref()
  }

  function settle(childId, summary) {
    const node = nodesByChildId.get(childId)
    if (!node) return false
    const batch = batches.get(node.batchId)
    if (!batch) return false
    clearNodeTimeout(node)
    node.materialized = true
    node.settledAt = Date.now()
    node.summary = typeof summary === 'string' ? summary : ''
    if (node.status !== 'timed-out' && node.status !== 'cancel-requested') node.status = 'settled'
    else if (node.status === 'cancel-requested') node.status = 'cancelled'
    refreshBatchStatus(batch)
    void pump()
    return true
  }

  function markRunning(agent) {
    try {
      const node = nodesByChildId.get(agent && agent.session && agent.session.id)
      if (!node || node.status === 'running' || node.status === 'cancel-requested' || node.status === 'cancelled' || node.status === 'timed-out') return
      const batch = batches.get(node.batchId)
      if (!batch || batch.cancelRequested) return
      node.materialized = true
      node.status = 'running'
      node.startedAt = node.startedAt || Date.now()
      armNodeTimeout(batch, node)
      refreshBatchStatus(batch)
    } catch (e) {}
  }

  function recordFallback(agent, outcome) {
    try {
      const node = nodesByChildId.get(agent && agent.session && agent.session.id)
      if (node && outcome && outcome.target) node.fallbacks += 1
    } catch (e) {}
  }

  async function startNode(batch, node) {
    const packet = node.task
    const role = ROLE_DEFINITIONS[packet.role]
    const modelTier = state[packet.tier]
    const route = {
      tierName: packet.tier,
      provider: modelTier.provider,
      model: modelTier.model,
      reasoningEffort: modelTier.reasoningEffort,
      policy: {
        role: packet.role,
        readOnly: packet.role !== 'implementer',
        writeScope: packet.writeScope.slice(),
        readScope: [...new Set([...packet.readScope, ...packet.writeScope])],
        readScopeDeclared: packet.readScopeDeclared || packet.writeScope.length > 0,
      },
    }
    childRoutes.set(node.childId, route)
    node.status = 'starting'
    node.startedAt = Date.now()
    node.materialized = false
    node.startAbandoned = false
    node.controller = new AbortController()
    const startGate = new Promise(function (resolve, reject) { node.startReject = reject })
    armNodeTimeout(batch, node)
    try {
      const startPromise = subagents.startContinuable({
        provider: batch.subagentProvider,
        childId: node.childId,
        // The descriptor is the only durable child metadata exposed after a
        // plugin reload. Persist the validated scopes so a resumed role keeps
        // its original least-privilege policy instead of becoming unusable.
        label: 'tier-delegate:' + packet.tier + ':' + packet.role + ':' + packet.id + ': ' + packet.task.slice(0, 70) + delegationPolicyLabel(packet),
        request: {
          prompt: [{ type: 'text', text: delegationPrompt(packet, role) }],
          parent: batch.parent,
          agentOptions: { provider: modelTier.provider, model: modelTier.model, reasoningEffort: modelTier.reasoningEffort, maxTokens: packet.maxTokens },
          persona: role.persona,
          toolFilter: role.toolFilter,
          maxDepth: 1,
        },
        signal: node.controller.signal,
      }).then(function (started) {
        const resolvedChildId = String(started.childId)
        if (resolvedChildId !== node.childId) {
          childRoutes.delete(node.childId)
          nodesByChildId.delete(node.childId)
          node.childId = resolvedChildId
          childRoutes.set(resolvedChildId, route)
          nodesByChildId.set(resolvedChildId, node)
        }
        childRoutes.set(node.childId, route)
        node.materialized = true
        if (node.startAbandoned) {
          requestNodeInterrupt(batch, node, node.status === 'timed-out' ? 'late creation after timeout' : 'late creation after cancellation')
          return null
        }
        return started
      })
      const started = await Promise.race([startPromise, startGate])
      node.startReject = null
      if (!started || node.status !== 'starting' || batch.cancelRequested) {
        if (started && (node.status === 'cancel-requested' || node.status === 'cancelled' || node.status === 'timed-out' || batch.cancelRequested)) requestNodeInterrupt(batch, node, 'creation completed after terminal state')
      } else {
        node.provider = modelTier.provider
        node.model = modelTier.model
        node.status = 'running'
      }
    } catch (e) {
      node.startReject = null
      childRoutes.delete(node.childId)
      clearNodeTimeout(node)
      if (node.status === 'cancel-requested' && !node.materialized) {
        node.status = 'cancelled'
        node.settledAt = Date.now()
      } else if (node.status !== 'timed-out' && node.status !== 'cancel-requested' && node.status !== 'cancelled') {
        node.status = 'failed'
        node.error = String(e && e.message || e)
        node.settledAt = Date.now()
      }
    }
    refreshBatchStatus(batch)
  }

  async function pump() {
    for (const batch of batches.values()) {
      if (batch.pumping || batch.cancelRequested) continue
      batch.pumping = true
      try {
        while (true) {
          const current = counts()
          let active = current.active
          let strong = current.strong
          let batchActive = batch.nodes.filter(nodeIsActive).length
          const candidates = []
          for (const node of batch.nodes) {
            if (node.status !== 'queued' || active >= state.orchestrationMaxConcurrentChildren || batchActive >= batch.maxConcurrency) continue
            if (node.tier === 'strong' && strong >= state.orchestrationStrongConcurrency) continue
            candidates.push(node)
            active += 1
            batchActive += 1
            if (node.tier === 'strong') strong += 1
          }
          if (!candidates.length) break
          await startBounded(candidates, batch.maxConcurrency, function (node) { return startNode(batch, node) })
        }
      } finally {
        batch.pumping = false
        refreshBatchStatus(batch)
      }
    }
  }

  async function createBatch({ parent, provider, maxConcurrency, tasks }) {
    assertNoActiveWriterConflicts(tasks)
    const batchId = 'tier-batch-' + Date.now().toString(36) + '-' + (++batchSequence).toString(36)
    let parentSessionId = ''
    try { parentSessionId = String(parent.session && parent.session.id || '') } catch (e) {}
    const batch = {
      id: batchId,
      parent,
      parentSessionId,
      subagentProvider: provider,
      maxConcurrency,
      maxStrong: state.orchestrationStrongConcurrency,
      maxTokens: state.orchestrationMaxTokensPerChild,
      timeoutMs: state.orchestrationTaskTimeoutMs,
      controller: new AbortController(),
      signal: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'queued',
      cancelRequested: false,
      pumping: false,
      nodes: tasks.map(function (packet) {
        const modelTier = state[packet.tier]
        return { batchId, task: packet, childId: randomUUID(), tier: packet.tier, provider: modelTier.provider, model: modelTier.model, maxTokens: packet.maxTokens, timeoutMs: packet.timeoutMs, status: 'queued', materialized: false, startAbandoned: false, controller: null, startReject: null, startedAt: null, settledAt: null, timeoutAt: null, timeoutHandle: null, summary: '', error: '', fallbacks: 0 }
      }),
    }
    batch.signal = batch.controller.signal
    batches.set(batchId, batch)
    for (const node of batch.nodes) nodesByChildId.set(node.childId, node)
    await pump()
    const current = snapshot(batch)
    const children = current.nodes.filter(function (node) { return node.status === 'running' || node.status === 'starting' })
    const queued = current.nodes.filter(function (node) { return node.status === 'queued' })
    const rejected = current.nodes.filter(function (node) { return node.status === 'failed' }).map(function (node) { return { taskId: node.taskId, reason: node.error } })
    return { batchId, children, queued, rejected }
  }

  function listOwned(agent, batchId) {
    const owned = []
    for (const batch of batches.values()) {
      if (!batchOwnedBy(batch, agent)) continue
      if (batchId && batchId !== batch.id) continue
      owned.push(snapshot(batch))
    }
    return owned
  }

  async function cancel({ agent, batchId, taskIds }) {
    const batch = batches.get(batchId)
    if (!batch || !batchOwnedBy(batch, agent)) throw new Error('tier_batch_cancel: batch "' + batchId + '" was not found or is not owned by this agent')
    const requested = taskIds === undefined ? null : taskIds
    if (requested !== null && (!Array.isArray(requested) || requested.some(function (id) { return typeof id !== 'string' || !id }))) throw new Error('tier_batch_cancel: taskIds must be an array of non-empty task ids')
    const requestedIds = requested ? new Set(requested) : null
    const nodes = batch.nodes.filter(function (node) { return (!requestedIds || requestedIds.has(node.task.id)) && (node.status === 'queued' || nodeIsActive(node)) })
    if (requestedIds) {
      for (const id of requestedIds) {
        if (!batch.nodes.some(function (node) { return node.task.id === id })) throw new Error('tier_batch_cancel: task "' + id + '" is not in batch "' + batch.id + '"')
      }
    }
    const unsettled = batch.nodes.filter(function (node) { return node.status === 'queued' || nodeIsActive(node) })
    const cancelled = []
    for (const node of nodes) {
      if (node.status === 'queued') {
        node.status = 'cancelled'
        node.settledAt = Date.now()
        node.summary = 'cancelled before child creation'
        cancelled.push({ taskId: node.task.id, childId: node.childId, status: node.status })
        continue
      }
      clearNodeTimeout(node)
      const wasStarting = node.status === 'starting' && !node.materialized
      node.status = 'cancel-requested'
      node.summary = 'interrupt requested by parent'
      if (wasStarting) {
        abandonNodeStart(node, 'tier_delegate child creation cancelled by parent')
        cancelled.push({ taskId: node.task.id, childId: node.childId, status: 'cancel-requested' })
      } else {
        const accepted = requestNodeInterrupt(batch, node, 'batch cancellation')
        cancelled.push({ taskId: node.task.id, childId: node.childId, status: accepted ? 'cancel-requested' : 'interrupt-failed' })
      }
    }
    if (!requestedIds || nodes.length === unsettled.length) {
      batch.cancelRequested = true
      batch.controller.abort('tier_batch_cancel')
    }
    refreshBatchStatus(batch)
    await pump()
    return { batch: snapshot(batch), cancelled }
  }

  return {
    counts,
    size: () => batches.size,
    settle,
    markRunning,
    recordFallback,
    createBatch,
    listOwned,
    cancel,
  }
}

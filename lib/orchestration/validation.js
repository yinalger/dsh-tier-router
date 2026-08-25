import { ROLE_DEFINITIONS } from './roles.js'

function boundedInteger(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

function normalizeScope(scope, field, taskId, pathLike) {
  if (scope === undefined) return []
  if (!Array.isArray(scope)) throw new Error('tier_delegate: task "' + taskId + '" field "' + field + '" must be an array of path scopes')
  const out = []
  for (const raw of scope) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('tier_delegate: task "' + taskId + '" field "' + field + '" contains an invalid path scope')
    const trimmed = raw.trim()
    if (!pathLike) {
      if (out.indexOf(trimmed) === -1) out.push(trimmed)
      continue
    }
    const value = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    const segments = []
    for (const segment of value.split('/')) {
      if (!segment || segment === '.') continue
      if (segment === '..') {
        if (!segments.length || /[\*\?\[\{]/.test(segments[segments.length - 1])) throw new Error('tier_delegate: task "' + taskId + '" field "' + field + '" contains a path scope that escapes or cannot be normalized safely')
        segments.pop()
        continue
      }
      segments.push(segment)
    }
    const normalized = segments.join('/')
    if (!normalized) throw new Error('tier_delegate: task "' + taskId + '" field "' + field + '" contains an empty path scope')
    if (out.indexOf(normalized) === -1) out.push(normalized)
  }
  return out
}

function scopePrefix(scope) {
  const wildcard = scope.search(/[\*\?\[\{]/)
  return (wildcard === -1 ? scope : scope.slice(0, wildcard)).replace(/\/+$/, '')
}

export function scopesOverlap(left, right) {
  const a = scopePrefix(left)
  const b = scopePrefix(right)
  if (!a || !b) return true
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

export function validateDelegationTasks(rawTasks, limits) {
  if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > limits.maxTasksPerBatch) throw new Error('tier_delegate: tasks must contain between 1 and ' + limits.maxTasksPerBatch + ' task packets')
  const ids = new Set()
  const tasks = rawTasks.map(function (raw, index) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('tier_delegate: task at index ' + index + ' must be an object')
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const role = typeof raw.role === 'string' ? raw.role : ''
    const task = typeof raw.task === 'string' ? raw.task.trim() : ''
    if (!id) throw new Error('tier_delegate: every task needs a non-empty id')
    if (ids.has(id)) throw new Error('tier_delegate: duplicate task id "' + id + '"')
    ids.add(id)
    if (!ROLE_DEFINITIONS[role]) throw new Error('tier_delegate: task "' + id + '" has unsupported role "' + role + '"')
    if (!task) throw new Error('tier_delegate: task "' + id + '" needs a non-empty task')
    const tier = raw.tier === undefined || raw.tier === 'auto' ? ROLE_DEFINITIONS[role].tier : raw.tier
    if (tier !== 'cheap' && tier !== 'strong') throw new Error('tier_delegate: task "' + id + '" tier must be auto, cheap, or strong')
    const dependsOn = normalizeScope(raw.dependsOn, 'dependsOn', id, false)
    if (dependsOn.length) throw new Error('tier_delegate: task "' + id + '" declares dependsOn, but automatic DAG scheduling is not available in Phase 1')
    let acceptance
    if (raw.acceptance === undefined) acceptance = []
    else if (typeof raw.acceptance === 'string') {
      if (!raw.acceptance.trim()) throw new Error('tier_delegate: task "' + id + '" field "acceptance" must be an array or a non-empty string')
      acceptance = [raw.acceptance.trim()]
    } else if (Array.isArray(raw.acceptance)) acceptance = normalizeScope(raw.acceptance, 'acceptance', id, false)
    else throw new Error('tier_delegate: task "' + id + '" field "acceptance" must be an array or a non-empty string')
    const readScopeDeclared = raw.readScope !== undefined
    const readScope = normalizeScope(raw.readScope, 'readScope', id, true)
    const writeScope = normalizeScope(raw.writeScope, 'writeScope', id, true)
    if (role === 'implementer' && !writeScope.length) throw new Error('tier_delegate: implementer task "' + id + '" requires a non-empty writeScope')
    if (role !== 'implementer' && writeScope.length) throw new Error('tier_delegate: role "' + role + '" is read-only and cannot declare writeScope')
    const maxTokens = raw.maxTokens === undefined ? limits.maxTokensPerChild : boundedInteger(raw.maxTokens, 0, 256, limits.maxTokensPerChild)
    if (!maxTokens) throw new Error('tier_delegate: task "' + id + '" maxTokens must be an integer from 256 to ' + limits.maxTokensPerChild)
    const timeoutMs = raw.timeoutMs === undefined ? limits.taskTimeoutMs : boundedInteger(raw.timeoutMs, 0, 1000, limits.taskTimeoutMs)
    if (!timeoutMs) throw new Error('tier_delegate: task "' + id + '" timeoutMs must be an integer from 1000 to ' + limits.taskTimeoutMs)
    return { id, role, task, tier, readScope, readScopeDeclared, writeScope, acceptance, maxTokens, timeoutMs }
  })
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      for (const left of tasks[i].writeScope) {
        for (const right of tasks[j].writeScope) {
          if (scopesOverlap(left, right)) throw new Error('tier_delegate: writeScope conflict between tasks "' + tasks[i].id + '" (' + left + ') and "' + tasks[j].id + '" (' + right + ')')
        }
      }
    }
  }
  return tasks
}

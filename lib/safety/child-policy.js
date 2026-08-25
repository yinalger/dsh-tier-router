import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'exec_command', 'shell'])
const DIRECT_WRITE_TOOLS = new Set(['write', 'edit'])
const LOCAL_READ_TOOLS = new Set(['read', 'grep', 'glob', 'read_image', 'describe_image', 'modlens_read_image'])

export const ROLE_READ_TOOLS = [
  'read', 'grep', 'glob', 'read_image', 'describe_image', 'modlens_read_image',
  'web_search', 'job_list', 'job_output', 'list_agents',
  'hindsight_list_knowledge_pages', 'hindsight_read_knowledge_page',
  'hindsight_search_knowledge_pages', 'hindsight_reflect', 'hindsight_sync_status',
  'tier_status', 'tier_advisor', 'tier_review',
]
const ROLE_READ_TOOL_SET = new Set(ROLE_READ_TOOLS)

function normalizePath(value) {
  if (typeof value !== 'string') return ''
  const parts = []
  for (const segment of value.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!parts.length) return ''
      parts.pop()
    } else {
      parts.push(segment)
    }
  }
  return parts.join('/')
}

function relativeTarget(filePath, cwd) {
  const target = normalizePath(filePath)
  if (!target) return ''
  const base = normalizePath(cwd)
  if (!base) return /^[A-Za-z]:|^\//.test(String(filePath)) ? '' : target
  if (target === base) return ''
  if (target.startsWith(base + '/')) return target.slice(base.length + 1)
  return /^[A-Za-z]:|^\//.test(String(filePath)) ? '' : target
}

export function exactFileTarget(args, agent) {
  const cwd = agent && agent.options && agent.options.cwd
  return relativeTarget(args && args.file_path, cwd)
}

function externalReference(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return /^https?:\/\//i.test(text) || /^\[image attachment /i.test(text) || /^!\[[^\]]*\]\(\/describe-image\//i.test(text)
}

function globTarget(args, agent) {
  const cwd = agent && agent.options && agent.options.cwd
  const baseValue = args && typeof args.path === 'string' && args.path.trim() ? args.path : cwd
  const base = relativeTarget(baseValue, cwd)
  const pattern = args && typeof args.pattern === 'string' ? args.pattern.trim().replace(/\\/g, '/') : ''
  if (pattern.split('/').includes('..')) return ''
  const prefix = pattern.replace(/[\*\?\[\{].*$/, '').replace(/\/+$/, '')
  return normalizePath([base, prefix].filter(Boolean).join('/'))
}

function localReadTarget(name, args, agent) {
  if (!LOCAL_READ_TOOLS.has(name)) return null
  const cwd = agent && agent.options && agent.options.cwd
  if (name === 'describe_image') {
    const image = args && args.image
    if (externalReference(image)) return { external: true }
    return { target: relativeTarget(image, cwd) }
  }
  if (name === 'modlens_read_image') {
    const value = args && args.path
    if (externalReference(value)) return { external: true }
    return { target: relativeTarget(value, cwd) }
  }
  if (name === 'read' || name === 'read_image') return { target: relativeTarget(args && args.file_path, cwd) }
  if (name === 'grep') return { target: relativeTarget(args && args.path, cwd) }
  return { target: globTarget(args, agent) }
}

function linkedPathSegment(target, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '(cwd unavailable)'
  let candidate = resolve(cwd)
  for (const segment of String(target || '').split('/').filter(Boolean)) {
    candidate = resolve(candidate, segment)
    try {
      if (lstatSync(candidate).isSymbolicLink()) return candidate
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      return candidate + ' (inspection failed)'
    }
  }
  return null
}

function scopeContains(scope, target) {
  const prefix = String(scope).replace(/[\*\?\[\{].*$/, '').replace(/\/+$/, '')
  return !!prefix && (target === prefix || target.startsWith(prefix + '/'))
}

export function shellMutation(command) {
  const text = typeof command === 'string' ? command : ''
  if (!text) return null
  const patterns = [
    /(^|[^>])>{1,2}(?![>&])/,
    /\b(rm|mv|cp|mkdir|rmdir|touch|truncate|install)\b/i,
    /\bgit\s+(apply|checkout|restore|reset|clean|commit|merge|rebase|cherry-pick)\b/i,
    /\b(sed\s+-i|perl\s+-pi)\b/i,
    /\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item)\b/i,
    /\b(npm|pnpm|yarn)\s+(install|add|remove|update|uninstall)\b/i,
    /\b(pip|cargo)\s+(install|uninstall)\b/i,
  ]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match) return String(match[0]).trim()
  }
  return null
}

export function childPolicyViolation(policy, name, args, agent) {
  if (!policy || typeof policy !== 'object') return null
  const readOnly = policy.readOnly === true
  const writeScope = Array.isArray(policy.writeScope) ? policy.writeScope : []
  const readScope = Array.isArray(policy.readScope) ? policy.readScope : []
  const localRead = localReadTarget(name, args, agent)
  if (localRead && !localRead.external && (policy.readScopeDeclared === true || readScope.length || policy.scopeUnavailable === true)) {
    if (policy.scopeUnavailable === true) return 'local read scope is unavailable for recovered role "' + policy.role + '"; ask the parent to re-dispatch the task'
    const linked = localRead.target && linkedPathSegment(localRead.target, agent && agent.options && agent.options.cwd)
    if (linked) return 'read target traverses a symbolic link or junction that cannot be contained safely: ' + linked
    if (!localRead.target || !readScope.some(function (scope) { return scopeContains(scope, localRead.target) })) {
      return 'read target "' + String(localRead.target || '(workspace-wide or missing)') + '" is outside declared readScope: ' + (readScope.join(', ') || '(none; local reads disabled)')
    }
  }
  if (DIRECT_WRITE_TOOLS.has(name)) {
    if (readOnly) return 'role "' + policy.role + '" is read-only and cannot call ' + name
    const filePath = args && args.file_path
    const cwd = agent && agent.options && agent.options.cwd
    const target = exactFileTarget(args, agent)
    const linked = target && linkedPathSegment(target, cwd)
    if (linked) return 'write target traverses a symbolic link or junction that cannot be contained safely: ' + linked
    if (!target || !writeScope.some(function (scope) { return scopeContains(scope, target) })) {
      return 'write target "' + String(filePath || '(missing)') + '" is outside declared writeScope: ' + (writeScope.join(', ') || '(unavailable)')
    }
    return null
  }
  if (SHELL_TOOLS.has(name)) {
    return 'role "' + policy.role + '" cannot use shell tools because their filesystem effects cannot be verified deterministically'
  }
  if (!ROLE_READ_TOOL_SET.has(name)) {
    return 'tool "' + String(name) + '" is not in the deterministic role allowlist for "' + policy.role + '"'
  }
  return null
}

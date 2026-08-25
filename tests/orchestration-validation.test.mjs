import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scopesOverlap, validateDelegationTasks } from '../lib/orchestration/validation.js'
import { ROLE_DEFINITIONS, delegationPrompt } from '../lib/orchestration/roles.js'

const limits = {
  maxTasksPerBatch: 4,
  maxTokensPerChild: 16000,
  taskTimeoutMs: 900000,
}

test('orchestration validation applies role defaults and canonicalizes path scopes', () => {
  const [task] = validateDelegationTasks([{
    id: 'inspect',
    role: 'explorer',
    task: 'Inspect routing',
    readScope: ['./src/../lib/**'],
    acceptance: ['cite evidence'],
  }], limits)
  assert.equal(task.tier, 'cheap')
  assert.deepEqual(task.readScope, ['lib/**'])
  assert.equal(task.readScopeDeclared, true)
  assert.deepEqual(task.acceptance, ['cite evidence'])
  assert.equal(task.maxTokens, 16000)
  assert.equal(task.timeoutMs, 900000)
})

test('orchestration validation normalizes a non-empty acceptance string', () => {
  const [task] = validateDelegationTasks([{ id: 'inspect', role: 'explorer', task: 'Inspect routing', acceptance: 'cite evidence' }], limits)
  assert.deepEqual(task.acceptance, ['cite evidence'])
})

test('orchestration validation rejects empty or invalid acceptance values clearly', () => {
  assert.throws(() => validateDelegationTasks([{ id: 'empty', role: 'explorer', task: 'Inspect', acceptance: '  ' }], limits), /acceptance.*array or a non-empty string/)
  assert.throws(() => validateDelegationTasks([{ id: 'invalid', role: 'explorer', task: 'Inspect', acceptance: 42 }], limits), /acceptance.*array or a non-empty string/)
})

test('role contracts define distinct methods, stop conditions, and outputs', () => {
  assert.match(ROLE_DEFINITIONS.explorer.persona, /factual map/)
  assert.match(ROLE_DEFINITIONS.explorer.persona, /unknowns/)
  assert.match(ROLE_DEFINITIONS.analyst.persona, /evidence for and against/)
  assert.match(ROLE_DEFINITIONS.analyst.persona, /alternatives/)
  assert.match(ROLE_DEFINITIONS.implementer.persona, /exact writeScope/)
  assert.match(ROLE_DEFINITIONS.implementer.persona, /never claim a check passed unless it ran/)
  assert.match(ROLE_DEFINITIONS.verifier.persona, /Treat upstream summaries as claims/)
  assert.match(ROLE_DEFINITIONS.verifier.persona, /cannot start shell commands/)
  assert.match(ROLE_DEFINITIONS.verifier.persona, /pass-with-risk/)
  for (const definition of Object.values(ROLE_DEFINITIONS)) {
    assert.ok(!definition.toolFilter.allow.includes('tier_route'))
    assert.ok(!definition.toolFilter.allow.includes('tier_escalate_effort'))
  }
})

test('delegation prompt supplies evidence-based defaults when acceptance is omitted', () => {
  const prompt = delegationPrompt({ id: 'inspect', role: 'explorer', task: 'Inspect routing', readScope: ['lib/**'], writeScope: [], acceptance: [] }, ROLE_DEFINITIONS.explorer)
  assert.match(prompt, /complete, partial, or blocked/)
  assert.match(prompt, /Cite evidence for every completion claim/)
  assert.match(prompt, /role-specific fields/)
  assert.match(prompt, /path:line references/)
})

test('orchestration validation rejects canonical writer collisions', () => {
  assert.throws(() => validateDelegationTasks([
    { id: 'one', role: 'implementer', task: 'Change one', writeScope: ['src/../lib/**'] },
    { id: 'two', role: 'implementer', task: 'Change two', writeScope: ['lib/config.js'] },
  ], limits), /writeScope conflict/)
})

test('orchestration scope overlap is conservative for wildcard prefixes', () => {
  assert.equal(scopesOverlap('src/auth/**', 'src/auth/token.js'), true)
  assert.equal(scopesOverlap('src/auth/**', 'src/router.js'), false)
})

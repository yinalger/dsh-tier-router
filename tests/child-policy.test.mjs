import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { childPolicyViolation, shellMutation } from '../lib/safety/child-policy.js'

test('read-only child policy blocks writes, every shell, and unknown tools', () => {
  const policy = { role: 'explorer', readOnly: true, writeScope: [] }
  assert.match(childPolicyViolation(policy, 'write', { file_path: 'src/a.js' }, {}), /read-only/)
  assert.match(childPolicyViolation(policy, 'pwsh', { command: 'Set-Content src/a.js x' }, {}), /cannot use shell/)
  assert.match(childPolicyViolation(policy, 'bash', { command: 'npm test' }, {}), /cannot use shell/)
  assert.match(childPolicyViolation(policy, 'custom_mutator', {}, {}), /not in the deterministic role allowlist/)
  assert.equal(childPolicyViolation(policy, 'read', { file_path: 'src/a.js' }, {}), null)
})

test('implementer policy enforces direct write scope and rejects shell mutations', () => {
  const policy = { role: 'implementer', readOnly: false, writeScope: ['src/auth/**'] }
  const agent = { options: { cwd: 'E:/repo' } }
  assert.equal(childPolicyViolation(policy, 'edit', { file_path: 'src/auth/login.js' }, agent), null)
  assert.equal(childPolicyViolation(policy, 'write', { file_path: 'E:/repo/src/auth/token.js' }, agent), null)
  assert.match(childPolicyViolation(policy, 'edit', { file_path: 'src/admin/root.js' }, agent), /outside declared writeScope/)
  assert.match(childPolicyViolation(policy, 'bash', { command: 'npm test' }, agent), /cannot use shell/)
})

test('declared readScope constrains local reads, searches, globs, and images', () => {
  const policy = { role: 'explorer', readOnly: true, readScope: ['src/auth/**', 'assets/**'], writeScope: [] }
  const agent = { options: { cwd: 'E:/repo' } }
  assert.equal(childPolicyViolation(policy, 'read', { file_path: 'src/auth/login.js' }, agent), null)
  assert.equal(childPolicyViolation(policy, 'read', { file_path: 'E:/repo/src/auth/token.js' }, agent), null)
  assert.match(childPolicyViolation(policy, 'read', { file_path: 'src/admin/root.js' }, agent), /outside declared readScope/)
  assert.equal(childPolicyViolation(policy, 'grep', { pattern: 'token', path: 'src/auth' }, agent), null)
  assert.match(childPolicyViolation(policy, 'grep', { pattern: 'token' }, agent), /workspace-wide or missing/)
  assert.equal(childPolicyViolation(policy, 'glob', { pattern: 'src/auth/**/*.js', path: 'E:/repo' }, agent), null)
  assert.equal(childPolicyViolation(policy, 'glob', { pattern: '*.js', path: 'src/auth' }, agent), null)
  assert.match(childPolicyViolation(policy, 'glob', { pattern: '*.js', path: 'E:/repo' }, agent), /workspace-wide or missing/)
  assert.match(childPolicyViolation(policy, 'glob', { pattern: 'src/auth/**/../../../private/**', path: 'E:/repo' }, agent), /workspace-wide or missing/)
  assert.equal(childPolicyViolation(policy, 'read_image', { file_path: 'assets/diagram.png' }, agent), null)
  assert.match(childPolicyViolation(policy, 'read_image', { file_path: 'private/diagram.png' }, agent), /outside declared readScope/)
  assert.equal(childPolicyViolation(policy, 'describe_image', { image: 'https://example.com/diagram.png' }, agent), null)
  assert.equal(childPolicyViolation(policy, 'describe_image', { image: '![image](/describe-image/raw/sha256:abc?ref=x)' }, agent), null)
  assert.equal(childPolicyViolation(policy, 'describe_image', { image: '[image attachment abc]' }, agent), null)
  assert.match(childPolicyViolation(policy, 'describe_image', { image: 'file:///E:/repo/private/a.png' }, agent), /outside declared readScope/)
  assert.match(childPolicyViolation(policy, 'describe_image', { image: '![image](private/a.png)' }, agent), /outside declared readScope/)
  assert.match(childPolicyViolation(policy, 'describe_image', { image: '![image](/describe-image-not-attachment/a)' }, agent), /outside declared readScope/)
})

test('undeclared readScope stays compatible while unavailable recovered scope fails closed', () => {
  const agent = { options: { cwd: 'E:/repo' } }
  assert.equal(childPolicyViolation({ role: 'explorer', readOnly: true, writeScope: [] }, 'read', { file_path: 'src/a.js' }, agent), null)
  assert.match(childPolicyViolation({ role: 'explorer', readOnly: true, readScope: [], readScopeDeclared: true, writeScope: [] }, 'read', { file_path: 'src/a.js' }, agent), /outside declared readScope/)
  const recovered = { role: 'verifier', readOnly: true, readScope: [], writeScope: [], scopeUnavailable: true }
  assert.match(childPolicyViolation(recovered, 'read', { file_path: 'src/a.js' }, agent), /scope is unavailable/)
  assert.equal(childPolicyViolation(recovered, 'web_search', { queries: ['evidence'] }, agent), null)
  assert.equal(childPolicyViolation(recovered, 'describe_image', { image: 'https://example.com/a.png' }, agent), null)
})

test('scope enforcement rejects symlink or junction traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'tier-policy-'))
  try {
    mkdirSync(join(root, 'src', 'auth'), { recursive: true })
    mkdirSync(join(root, 'private'), { recursive: true })
    writeFileSync(join(root, 'private', 'secret.txt'), 'secret')
    const link = join(root, 'src', 'auth', 'linked-private')
    try {
      symlinkSync(join(root, 'private'), link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) return
      throw error
    }
    const policy = { role: 'explorer', readOnly: true, readScope: ['src/auth/**'], readScopeDeclared: true, writeScope: [] }
    const agent = { options: { cwd: root } }
    assert.match(childPolicyViolation(policy, 'read', { file_path: 'src/auth/linked-private/secret.txt' }, agent), /symbolic link or junction/)
    const implementer = { role: 'implementer', readOnly: false, readScope: ['src/auth/**'], readScopeDeclared: true, writeScope: ['src/auth/**'] }
    assert.match(childPolicyViolation(implementer, 'write', { file_path: 'src/auth/linked-private/new.txt' }, agent), /symbolic link or junction/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('shell mutation classifier covers cross-platform write forms', () => {
  assert.equal(shellMutation('npm test'), null)
  assert.ok(shellMutation('git checkout -- file.js'))
  assert.ok(shellMutation('Add-Content file.txt value'))
  assert.ok(shellMutation('echo value >> file.txt'))
})

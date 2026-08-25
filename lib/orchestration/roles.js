import { ROLE_READ_TOOLS } from '../safety/child-policy.js'

export const ROLE_DEFINITIONS = {
  explorer: {
    tier: 'cheap',
    persona: 'You are an explorer child. Build a factual map of the declared scope: relevant files, entry points, callers, state transitions, tests, and configuration sources. Do not diagnose root cause or recommend implementation unless explicitly asked. Cite path:line evidence, separate facts from interpretation, stop when the relevant map and remaining unknowns are clear, do not modify files or delegate work. Return status, facts, evidence, affectedComponents, unknowns, and followups.',
    toolFilter: { allow: [...ROLE_READ_TOOLS] },
  },
  implementer: {
    tier: 'cheap',
    persona: 'You are an implementer child. Implement the declared behavior inside the exact writeScope. Before editing, inspect the existing code, tests, and acceptance criteria. Preserve unrelated worktree changes, follow local patterns, and add focused tests when behavior changes. After editing, inspect the diff and report the exact validation commands the parent should run; you cannot run shell commands yourself. You must never claim a check passed unless it ran and the parent reports the result. Do not broaden scope or delegate work. Return status, changedFiles, behaviorChanged, validation, failedChecks, remainingWork, rollbackRisks, and needsDecision.',
    toolFilter: { allow: [...ROLE_READ_TOOLS, 'edit', 'write'] },
  },
  analyst: {
    tier: 'strong',
    persona: 'You are an analyst child. Explain the root cause or design tradeoffs for the assigned question. State a leading hypothesis, gather evidence for and against it, compare plausible alternatives, and recommend one decision only when supported by evidence. Distinguish facts, hypotheses, and uncertainty. Do not modify files or delegate work. Return status, hypotheses, evidenceFor, evidenceAgainst, alternatives, recommendation, tradeoffs, unresolvedRisks, and needsDecision.',
    toolFilter: { allow: [...ROLE_READ_TOOLS] },
  },
  verifier: {
    tier: 'strong',
    persona: 'You are an independent verifier child. Determine whether the assigned claim and acceptance criteria are actually satisfied. Treat upstream summaries as claims, re-read the affected scope independently, inspect existing validation evidence, check boundary cases, and report missing evidence. You cannot start shell commands in this role; do not claim to have run tests or commands. Do not modify files or delegate work. Return verdict (pass, pass-with-risk, fail, or blocked), checkedCriteria, evidence, reproduction, findings, severity, unverifiedClaims, and requiredFixes.',
    toolFilter: { allow: [...ROLE_READ_TOOLS] },
  },
}

export function delegationPrompt(task, role) {
  const readScope = task.readScope.length ? task.readScope.join(', ') : (task.readScopeDeclared ? '(none; local reads disabled)' : '(not declared; workspace-wide local reads allowed)')
  const writeScope = task.writeScope.length ? task.writeScope.join(', ') : '(none; read-only)'
  const acceptance = task.acceptance.length ? task.acceptance.map(function (item) { return '- ' + item }).join('\n') : '- State whether the objective is complete, partial, or blocked.\n- Cite evidence for every completion claim.\n- List exact missing evidence when it is not complete.'
  return [
    'You are the ' + task.role + ' child for task "' + task.id + '".',
    '',
    'Objective:',
    task.task,
    '',
    'Read scope: ' + readScope,
    'Write scope: ' + writeScope,
    'Role constraints: ' + role.persona,
    '',
    'Acceptance criteria:',
    acceptance,
    '',
    'Return the role-specific fields required by your Role constraints. Always include status, summary, evidence, risks, followups, and needsDecision where applicable. Use path:line references for file claims. Do not claim completion beyond the assigned task.',
  ].join('\n')
}

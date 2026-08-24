import { defineTool } from '@deepseek-ai/dsh-tools'

export function registerConsultationTools(deps) {
  const { tools, safeRegister, state, tierLabel, strongStandaloneTarget, streamText, advisorSystem: ADVISOR_SYSTEM, reviewSystem: REVIEW_SYSTEM } = deps
    const advisorTool = defineTool({
      name: 'tier_advisor',
      description: 'Consult the strong-tier advisor model (configured as ' + tierLabel(state.strong) + ') on one hard decision before committing to an approach. Use when requirements stay ambiguous after inspection, the work implicates architecture/security/data integrity/compatibility, several root causes remain, two evidence-based attempts failed, or a high-cost judgement is needed. Provide ONE decision question plus evidence already gathered. Returns guidance to apply; implementation stays on the current model.',
      parameters: {
        question: { type: 'string', required: true, description: 'One explicit decision question, e.g. "Can the proposed cache policy expose stale authorization data?"' },
        evidence: { type: 'string', description: 'Relevant facts already collected: file paths, call graphs, outputs, errors, constraints.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            advice: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            tier: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
          },
        },
        render(args, value) {
          const head = value.ok ? 'Advisor (' + value.provider + '/' + value.model + '):' : 'Advisor call failed (' + value.provider + '/' + value.model + '):'
          return [{ type: 'text', text: head + '\n' + value.advice }]
        },
      },
      async execute(args, exec) {
        const target = strongStandaloneTarget()
        const user = 'Decision question:\n' + args.question + (args.evidence ? '\n\nEvidence:\n' + args.evidence : '')
        const result = await streamText(target, ADVISOR_SYSTEM, user, exec.signal)
        return { advice: result.text, ok: result.ok, tier: state.strong.label, provider: target.provider, model: target.model }
      },
    })
    safeRegister('tier_advisor tool', () => tools.register(advisorTool))

    const reviewTool = defineTool({
      name: 'tier_review',
      description: 'Independent strong-tier review (configured as ' + tierLabel(state.strong) + ') before declaring a task complete or merging high-risk changes. Pass the exact change set, validation commands and results, and the review focus. Returns a verdict and issues ranked by severity.',
      parameters: {
        focus: { type: 'string', required: true, description: 'What is being reviewed: the change set, files, and the risk being checked.' },
        evidence: { type: 'string', description: 'Validation results, diffs, command outputs, acceptance criteria.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            verdict: { type: 'string', required: true },
            review: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            tier: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
          },
        },
        render(args, value) {
          const head = value.ok ? 'Review (' + value.provider + '/' + value.model + '): ' + value.verdict : 'Review call failed (' + value.provider + '/' + value.model + '):'
          return [{ type: 'text', text: head + '\n' + value.review }]
        },
      },
      async execute(args, exec) {
        const target = strongStandaloneTarget()
        const user = 'Review focus:\n' + args.focus + (args.evidence ? '\n\nEvidence:\n' + args.evidence : '')
        const result = await streamText(target, REVIEW_SYSTEM, user, exec.signal)
        let verdict = 'FAILED'
        if (result.ok) {
          const first = String(result.text).split('\n')[0] || ''
          const match = first.match(/APPROVE|NEEDS-CHANGES|BLOCKED/i)
          verdict = match ? match[0].toUpperCase() : 'UNPARSED'
        }
        return { verdict: verdict, review: result.text, ok: result.ok, tier: state.strong.label, provider: target.provider, model: target.model }
      },
    })
    safeRegister('tier_review tool', () => tools.register(reviewTool))
}

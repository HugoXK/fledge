import { collapseToLine } from './attribution.js'

export interface AutomationCommentModel {
  label: string
  attempts: Array<{ label: string; status: string }>
}

export interface AutomationCommentInput {
  teamLabel: string
  jobId: string
  trigger: string
  kind: string
  journey: string
  autoMergeEnabled: boolean
  issueUrl?: string
  model: AutomationCommentModel | null
  /** Provider label, region and model, already filtered to the non-empty ones. */
  providerParts: string[]
  jobUrl: string
}

// #1622: this body is posted with the installation token, so every value in it
// is published under the repository owner's identity. The roles come from a
// bridge callback, the model label and each attempt label come from provider
// data, and the provider parts come from the job row — none of them is written
// by a maintainer. Each one is collapsed to a single bounded line here, in one
// place, so a value cannot open a markdown line under that identity.
export function automationCommentBody(input: AutomationCommentInput): string {
  const line = (value: string, max = 120): string => collapseToLine(value, max)
  const teamLabel = line(input.teamLabel)
  const journey = line(input.journey, 2_000)
  const modelLine = input.model === null || input.model.label === ''
    ? []
    : [`- Model: ${line(input.model.label)}${input.model.attempts.length === 0 ? '' : ` (tried ${input.model.attempts.map((entry) => `${line(entry.label)} ${line(entry.status, 40)}`).join(', ')})`}`]
  const providerParts = input.providerParts.map((part) => line(part)).filter((part) => part !== '')
  const providerLine = providerParts.length === 0 ? [] : [`- Provider: ${providerParts.join(' · ')}`]
  return [
    '<details>',
    `<summary>Fledge automation · ${teamLabel} · job <code>${line(input.jobId)}</code> (${line(input.trigger, 40)}, ${line(input.kind, 40)})</summary>`,
    '',
    journey === '' ? `Produced by the ${teamLabel} team.` : `Automated run: ${journey}.`,
    '',
    input.autoMergeEnabled ? 'The maintainer enabled auto-merge for this repository; Fledge may merge only after checks pass and no changes are requested.' : 'Fledge does not merge by default; a human must review and merge.',
    '',
    `- Issue: ${input.issueUrl === undefined ? 'none' : line(input.issueUrl, 500)}`,
    ...modelLine,
    ...providerLine,
    `- Fledge job: ${line(input.jobUrl, 500)}`,
    '</details>',
  ].join('\n')
}

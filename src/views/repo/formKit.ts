// Shared form controls the repository page's cards render. They live here so a
// card that moved into its own module (the settings column, #1226) can render
// the same markup without importing back from `pages.ts` and creating a cycle.
import { escapeHtml, type Viewer } from '../layout.js'
import { icon } from '../icons.js'
import { ITERATION_INTERVALS, REVIEW_INTERVALS, intervalLabel, normalizeInterval } from '../../lib/intervals.js'
import type { Translate } from '../../i18n.js'

export function csrf(viewer: Viewer): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(viewer.csrfToken)}" />`
}

export function commandHidden(fields: { revision: number; idempotencyKey: string } | undefined): string {
  if (fields === undefined) return ''
  return `<input type="hidden" name="expected_revision" value="${fields.revision}" /><input type="hidden" name="idempotency_key" value="${escapeHtml(fields.idempotencyKey)}" />`
}

// #852: a provider can stop offering a model it used to serve, and the row keeps
// the first day it said so. The marker only ever reads that column; a model that
// has answered is never labelled, and nothing here guesses a state.
export function retiredOn(model: { retired_at?: string | null }): string {
  return model.retired_at === null || model.retired_at === undefined ? '' : String(model.retired_at).slice(0, 10)
}

export function retiredMark(model: { retired_at?: string | null }, t: Translate): string {
  return retiredOn(model) === '' ? '' : ` · ${t('已下架', 'retired')}`
}

export function infoTip(text: string): string {
  return `<button type="button" class="info-tip" data-inline-target aria-label="${escapeHtml(text)}" aria-expanded="false" data-tip="${escapeHtml(text)}">${icon('info', 12)}</button>`
}

export function intervalOptions(t: Translate, selected = 1440, values = ITERATION_INTERVALS): string {
  const current = normalizeInterval(selected)
  const list = values.includes(current) ? values : [...values, current].sort((a, b) => a - b)
  return list
    .map((value) => `<option value="${value}"${value === current ? ' selected' : ''}>${escapeHtml(intervalLabel(value, t))}</option>`)
    .join('')
}

export function reviewIntervalOptions(t: Translate, selected = 1440): string {
  return intervalOptions(t, selected, REVIEW_INTERVALS)
}

// #471: one field-error pair for every form that refuses one field. The message
// is rendered by `fieldErrorHtml` and the attributes the control needs come from
// `fieldErrorAttrs`, so the id the control names and the element that carries it
// cannot drift apart. Only the first invalid control asks for focus: HTML gives
// `autofocus` to the first element that has it, and a second one would be dead
// weight that also puts the reader on the wrong field.
export interface FieldError {
  id: string
  text: string
}

export function fieldErrorAttrs(error: FieldError | undefined, focus = false): string {
  if (error === undefined) return ''
  return ` aria-invalid="true" aria-describedby="${escapeHtml(error.id)}"${focus ? ' autofocus data-field-error-focus' : ''}`
}

export function fieldErrorHtml(error: FieldError | undefined): string {
  if (error === undefined) return ''
  return `<span class="field-error" id="${escapeHtml(error.id)}" role="alert">${escapeHtml(error.text)}</span>`
}

export function goalTemplateSelect(t: Translate, target: string): string {
  return `<label>${escapeHtml(t('任务模板', 'Task template'))}
    <select data-goal-template data-goal-target="${escapeHtml(target)}">
      <option value="">${escapeHtml(t('选择一个模板…', 'Choose a template…'))}</option>
      <option value="bug" data-text="Reproduce one concrete, user-visible bug. Write a failing test first, make the smallest correct fix, run the relevant tests, and open one PR. Do not refactor unrelated code.">${escapeHtml(t('修一个可复现 bug', 'Fix a reproducible bug'))}</option>
      <option value="tests" data-text="Add focused tests for one existing module's highest-risk failure path. Write the failing test first, then the smallest fix or test-only change, and open one PR.">${escapeHtml(t('补关键测试', 'Add focused tests'))}</option>
      <option value="docs" data-text="Fix one place where the docs or comments disagree with the code. Verify the code first, make the smallest documentation change, and open one PR. Do not add unproven features.">${escapeHtml(t('修正文档/注释', 'Fix docs or comments'))}</option>
      <option value="deps" data-text="Check one dependency for a real security or compatibility issue. Make the smallest safe upgrade, run the existing tests, record pass/fail, and open one PR. Do not upgrade unrelated packages.">${escapeHtml(t('处理一个依赖问题', 'Handle one dependency issue'))}</option>
    </select>
  </label>`
}

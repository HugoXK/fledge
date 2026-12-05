// The model of the repository page's settings column (#1226). Every field is one
// value the renderer reads; a value the column does not read is not here.
import type { ModelProviderRow, ProviderModelRow, RepoRow } from '../../db.js'
import type { Translate } from '../../i18n.js'
import type { RepoRole } from '../../lib/repoRole.js'
import type { Viewer } from '../layout.js'

export interface BudgetScopeView {
  kind: 'repository' | 'principal'
  label: string
  capCny: number
  spentCny: number
  action: string
  unknownCount: number
}

export interface SettingsCardsModel {
  t: Translate
  repo: RepoRow
  viewer: Viewer
  commands: Record<string, { revision: number; idempotencyKey: string }>
  /** The startup usage line, already rendered by `repoPage`. */
  usageLine: string
  targetBranch: string
  repoRole: RepoRole | null
  allowedRoles: readonly RepoRole[]
  reviewerEnabled: boolean
  canReview: boolean
  githubCanReview: boolean
  canMaintain: boolean
  /** `fieldErrorAttrs(intervalFieldError, intervalFocus)`, computed once by the page. */
  intervalErrorAttrs: string
  /** `fieldErrorHtml(intervalFieldError)`. */
  intervalErrorHtml: string
  /** `fieldErrorAttrs(reviewFieldError, reviewFocus)`. */
  reviewErrorAttrs: string
  /** `fieldErrorHtml(reviewFieldError)`. */
  reviewErrorHtml: string
  policyOff: boolean
  repoSpendCny: number
  repositoryScope: BudgetScopeView
  principalScope: BudgetScopeView
  /** `budgetActionOptions(repositoryScope.action)`, rendered by the page. */
  repositoryBudgetActionOptions: string
  /** `budgetActionOptions(principalScope.action)`. */
  principalBudgetActionOptions: string
  budgetScopeRows: BudgetScopeView[]
  models: Array<ProviderModelRow & { provider_label: string }>
  repoModelIds: Set<string>
  repoDefaultModelId: string
  botModelMap: Map<string, string>
  providers: ModelProviderRow[]
  providerPolicy: Set<string>
  roleMissing: boolean
  advanced: boolean
  playbookText: string
  /** The connection card's "last review" tail, already rendered. */
  reviewStatus: string
  /** The policy-document card, already rendered by `repoPage`. */
  policyCard: string
}

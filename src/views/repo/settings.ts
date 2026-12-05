// The repository page's settings column, rendered from a typed model instead of
// the 43-key inline object `repoPage` carries (#1226). The model holds exactly
// what this column reads: the row, the viewer, the two form-field errors and the
// fragments the page computes before the column is placed (usage line, policy
// card, review status, budget action options). Nothing here reads `input`.
import { escapeHtml, quotaMoney } from '../layout.js'
import { humanTimeShort } from '../../lib/time.js'
import { repoRoleLabel } from '../statusText.js'
import { STAGE_MODES } from '../../lib/stages.js'
import { DISCOVERY_INTERVALS } from '../../lib/intervals.js'
import { commandHidden, csrf, goalTemplateSelect, infoTip, intervalOptions, retiredMark, retiredOn, reviewIntervalOptions } from './formKit.js'
import type { SettingsCardsModel } from './model.js'

export function settingsCards(model: SettingsCardsModel): string {
  const {
    t, repo, viewer, commands, usageLine, targetBranch, repoRole, allowedRoles,
    reviewerEnabled, canReview, githubCanReview, canMaintain,
    intervalErrorAttrs, intervalErrorHtml, reviewErrorAttrs, reviewErrorHtml,
    policyOff, repoSpendCny, repositoryScope, principalScope,
    repositoryBudgetActionOptions, principalBudgetActionOptions, budgetScopeRows,
    models, repoModelIds, repoDefaultModelId, botModelMap, providers, providerPolicy,
    roleMissing, advanced, playbookText, reviewStatus, policyCard,
  } = model
  return `  <section class="cols">
    <div class="card" id="repo-settings">
      <h2>${escapeHtml(t('迭代目标', 'Iteration goal'))}</h2>
      ${usageLine}
      <form method="post" action="/repos/${escapeHtml(repo.id)}/settings" class="form">
        ${csrf(viewer)}
        ${commandHidden(commands.settings)}
        ${goalTemplateSelect(t, 'goal-settings')}
        <textarea id="goal-settings" name="goal" rows="5" placeholder="${escapeHtml(t('这个仓库每次迭代应该关注什么？', 'What should each iteration focus on for this repository?'))}">${escapeHtml(repo.goal)}</textarea>
        <label>${escapeHtml(t('目标分支', 'Target branch'))}${infoTip(t('PR 合入这个分支，Fledge 仍新建工作分支而不直接 push，留空用默认分支。', 'Pull requests target this branch, Fledge still works on its own branch, and blank means the default.'))} <input name="targetBranch" value="${escapeHtml(targetBranch)}" placeholder="main / develop / release/2.x" autocomplete="off" /></label>
        <label>${escapeHtml(t('你的角色', 'Your role'))}${infoTip(t('角色来自你在这个仓库的 GitHub 权限：admin/maintain 可选 maintainer 或 developer，其他只能是 developer。', 'Your role follows your GitHub permission here: admin/maintain pick maintainer or developer, everyone else developer.'))} <select name="repoRole" required>${repoRole === null ? `<option value="" selected disabled>${escapeHtml(t('请选择…', 'Choose…'))}</option>` : ''}${allowedRoles.map((role) => `<option value="${role}"${repoRole === role ? ' selected' : ''}>${escapeHtml(repoRoleLabel(t, role))}</option>`).join('')}</select></label>
        <div class="row" data-auto-group>
          <label class="check"><input type="checkbox" name="auto" value="1" ${repo.auto_iterate === 1 ? 'checked' : ''} /> ${escapeHtml(t('自动迭代', 'Auto-iterate'))}</label>
          <label class="check"><input type="checkbox" name="enabled" value="1" ${repo.enabled === 1 ? 'checked' : ''} /> ${escapeHtml(t('启用', 'Enabled'))}</label>
          <label>${escapeHtml(t('发现间隔', 'Discovery interval'))}${infoTip(t('没有工作项时按此间隔做一次发现（最少 60 分钟、最多开一个 issue），有工作项时按全局最短间隔推进。', 'With no open work one discovery runs per interval (60 min minimum, one issue at most), otherwise the global cooldown.'))} <select name="interval" id="repo-settings-interval"${intervalErrorAttrs}>${intervalOptions(t, Math.max(60, repo.interval_minutes), DISCOVERY_INTERVALS)}</select></label>${intervalErrorHtml}
        </div>
        <div class="row" data-review-group>
          <label class="check"><input type="checkbox" name="review" value="1" ${reviewerEnabled ? 'checked' : ''} ${canReview ? '' : 'disabled'} data-role-can-review="${githubCanReview ? '1' : '0'}" /> ${escapeHtml(t('启用 PR 审核', 'Enable PR reviewer'))}</label>
          <label>${escapeHtml(t('审核间隔', 'Review interval'))} <select name="reviewInterval" id="repo-settings-review-interval" ${canReview ? '' : 'disabled'}${reviewErrorAttrs}>${reviewIntervalOptions(t, repo.review_interval_minutes)}</select></label>${reviewErrorHtml}
        </div>
        <div class="row" data-merge-group>
          <label class="check"><input type="checkbox" name="autoMerge" value="1" ${canMaintain && repo.auto_merge === 1 ? 'checked' : ''} ${canMaintain ? '' : 'disabled'} /> ${escapeHtml(t('允许 maintainer 自动合并 PR', 'Allow maintainer auto-merge'))}${infoTip(t('只有 maintainer 能开启，开启后 Fledge 在检查通过且无 changes requested 时 squash merge。', 'Only a maintainer can enable it, and Fledge then squash-merges once checks pass with no changes requested.'))}</label>
        </div>
        <label class="check"><input type="checkbox" name="planRequired" value="1" ${repo.plan_required === 1 ? 'checked' : ''} /> ${escapeHtml(t('先出计划，批准后执行', 'Plan first; execute only after approval'))}${infoTip(t('开启后“立即运行”先生成计划，maintainer 批准后才写代码。', 'When on, Run now writes a plan and code follows only after a maintainer approves it.'))}</label>
        <details class="advanced-help" data-advanced="repo-settings">
          <summary>${escapeHtml(t('高级：运维设置（路径、阶段门禁、预算、模型）', 'Advanced: operator settings (paths, stage gate, budgets, models)'))}</summary>
        <div class="row">
          <label class="grow">${escapeHtml(policyOff ? t('允许修改路径（当前生效，任务守卫读取）', 'Allowed paths (in force today; the job guard reads these)') : t('允许修改路径（策略文档开启时：仓库未保存文档才回退到这里）', 'Allowed paths (documents on: fallback only while this repository has saved none)'))}${infoTip(t('逗号或换行分隔，批准计划时填入执行 prompt，不是硬性沙箱。', 'Comma or newline separated, filled into the execution prompt at plan approval, and not a hard sandbox.'))} <input name="allowPaths" value="${escapeHtml(repo.allow_paths)}" placeholder="src/, docs/" /></label>
          <label class="grow">${escapeHtml(policyOff ? t('禁止修改路径（当前生效，任务守卫读取）', 'Forbidden paths (in force today; the job guard reads these)') : t('禁止修改路径（策略文档开启时：仓库未保存文档才回退到这里）', 'Forbidden paths (documents on: fallback only while this repository has saved none)'))} <input name="denyPaths" value="${escapeHtml(repo.deny_paths)}" placeholder=".github/, deploy/" /></label>
        </div>
        <p class="fine" data-policy-enforced-line="settings">${escapeHtml(policyOff
          ? t('任务守卫读的是这两个字段；上面“策略文档”卡片保存的行在策略文档未启用时不参与判断。', 'These two fields are what the job guard reads; with the policy documents off, the rows the card above saves take no part.')
          : t('策略文档已启用：上面卡片保存的仓库文档优先，守卫读的是它和你用户默认合并后的结果；只有该仓库还没保存过文档时，这两个字段才作为仓库值回退。', 'The policy documents are on: the repository document saved in the card above wins, and the guard reads it merged with your user default; these two fields are a fallback only while this repository has saved no document.'))}</p>
        <div class="row">
          <label>${escapeHtml(t('合并方式', 'Merge method'))} <select name="mergeMethod">${['squash', 'merge', 'rebase'].map((method) => `<option value="${method}"${(repo.merge_method || 'squash') === method ? ' selected' : ''}>${method}</option>`).join('')}</select></label>
          <label>${escapeHtml(t('团队阶段门禁', 'Team stage gate'))} <select name="stageMode">${STAGE_MODES.map((mode) => `<option value="${mode}"${(repo.stage_mode || 'off') === mode ? ' selected' : ''}>${escapeHtml(mode === 'enforced' ? t('强制', 'Enforced') : mode === 'shadow' ? t('观察', 'Shadow') : t('关闭', 'Off'))}</option>`).join('')}</select></label>
        </div>
        <p class="fine">${escapeHtml(t('强制模式下，实现任务必须带范围、验收标准、失败/通过测试证据和 Dev/Test 分工，审核任务必须带 Reviewer 和评分；否则任务失败且不会自动合并。观察模式只记录不阻断。', 'In enforced mode an implement job needs scope, acceptance criteria, red/green test evidence and Dev/Test roles; a review job needs a Reviewer and a score. Shadow mode records without blocking.'))}</p>
        <div class="row">
          <label class="check"><input type="checkbox" name="requireProtection" value="1" ${repo.require_protection === 1 ? 'checked' : ''} /> ${escapeHtml(t('自动合并前要求 branch protection', 'Require branch protection before auto-merge'))}${infoTip(t('开启后，自动合并前必须先读到 branch protection。', 'When on, auto-merge needs a readable branch protection rule.'))}</label>
        </div>
        <p class="fine">${escapeHtml(t('自动合并要求 branch protection：Fledge 会检查保护规则、required checks 和 required approvals；读不到保护规则时不会自动合并。', 'Auto-merge requires branch protection: Fledge checks the protection rule, required checks and required approvals; if the rule cannot be read, it will not auto-merge.'))}</p>
        <p class="fine">${escapeHtml(t('分支保护', 'Branch protection'))}: <code>${escapeHtml(repo.protection_state ?? 'unknown')}</code>${repo.protection_checked_at === null ? '' : ` · ${escapeHtml(humanTimeShort(repo.protection_checked_at))}`}</p>
        <div class="row">
          <label>${escapeHtml(t('仓库月度预算（元）', 'Monthly repository budget (CNY)'))} <input name="monthlyBudget" type="number" min="0" max="10000" step="0.01" value="${repo.monthly_budget_cny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('单任务预算（元）', 'Per-job budget (CNY)'))} <input name="jobBudget" type="number" min="0" max="10000" step="0.01" value="${repo.job_budget_cny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出单任务预算时', 'When the per-job budget is exceeded'))}${infoTip(t('在任务的下一个检查点生效：此时已经记录了花费，不需要再调用一次模型。', 'Takes effect at the job\'s next checkpoint, where the spend is already recorded and no extra model call is needed.'))}
            <select name="jobBudgetAction">
              <option value="alert" ${repo.job_budget_action === 'alert' ? 'selected' : ''}>${escapeHtml(t('只提醒（默认）', 'Alert only (default)'))}</option>
              <option value="pause" ${repo.job_budget_action === 'pause' ? 'selected' : ''}>${escapeHtml(t('暂停任务，可从断点恢复', 'Pause the job; it can resume from its checkpoint'))}</option>
              <option value="cancel" ${repo.job_budget_action === 'cancel' ? 'selected' : ''}>${escapeHtml(t('取消任务', 'Cancel the job'))}</option>
            </select>
          </label>
        </div>
        <p class="fine">${escapeHtml(t('本月已用', 'Spent this month'))} ${escapeHtml(quotaMoney(repoSpendCny))}${repo.monthly_budget_cny > 0 ? ` / ${escapeHtml(quotaMoney(repo.monthly_budget_cny))}` : ''}</p>
        <div class="row">
          <label>${escapeHtml(t('仓库预算（元）', 'Repository budget (CNY)'))}${infoTip(t('这个仓库最近 30 天所有任务的成本上限，为空或 0 表示不设上限。', 'A cap on this repository\'s spend over the last 30 days, and empty or 0 means no cap.'))} <input name="repoBudget" type="number" min="0" max="10000" step="0.01" value="${repositoryScope.capCny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出仓库预算时', 'When the repository budget is exceeded'))}
            <select name="repoBudgetAction">${repositoryBudgetActionOptions}</select>
          </label>
        </div>
        <div class="row">
          <label>${escapeHtml(t('用户预算（元）', 'User budget (CNY)'))}${infoTip(t('这个仓库的发起人最近 30 天在所有仓库的成本上限，为空或 0 表示不设上限。', 'A cap on what this repository\'s starter spends across all repositories in 30 days, where empty or 0 means no cap.'))} <input name="principalBudget" type="number" min="0" max="10000" step="0.01" value="${principalScope.capCny.toFixed(2)}" /></label>
          <label>${escapeHtml(t('超出用户预算时', 'When the user budget is exceeded'))}
            <select name="principalBudgetAction">${principalBudgetActionOptions}</select>
          </label>
        </div>
        ${budgetScopeRows.length === 0 ? '' : `<div class="table-scroll"><table class="list budget-scopes">
          <caption class="fine">${escapeHtml(t('预算作用域（最近 30 天）', 'Budget scopes (last 30 days)'))}</caption>
          <thead><tr><th>${escapeHtml(t('作用域', 'Scope'))}</th><th>${escapeHtml(t('预算', 'Cap'))}</th><th>${escapeHtml(t('30 天已用', 'Spent (30 days)'))}</th></tr></thead>
          <tbody>${budgetScopeRows.map((row) => `<tr><td>${escapeHtml(row.kind === 'repository' ? t('仓库', 'Repository') : t('用户', 'User'))} ${escapeHtml(row.label)}</td><td>${row.capCny > 0 ? escapeHtml(quotaMoney(row.capCny)) : escapeHtml(t('未设置', 'no cap'))}</td><td>${escapeHtml(quotaMoney(row.spentCny))}</td></tr>`).join('')}</tbody>
        </table></div>`}
        ${budgetScopeRows.filter((row) => row.unknownCount > 0).map((row) => `<p class="fine">${escapeHtml(`${row.label}: ${t(`有 ${row.unknownCount} 次调用无法计价，因此这里的已用金额是下界。`, `${row.unknownCount} calls could not be priced, so this spend is a lower bound.`)}`)}</p>`).join('')}
        <div class="row">
          <label class="grow">${escapeHtml(t('可用模型', 'Available models'))}${infoTip(t('提供方和模型在 Settings 里管理，这里只选这个仓库允许使用的模型。', 'Providers and models live in Settings, and here you only choose the ones this repository may use.'))}
            ${models.length === 0
              ? `<span class="muted">${escapeHtml(t('还没有模型。先到 Settings 添加提供方和模型。', 'No models yet. Add a provider and models in Settings.'))}</span>`
              : `<span class="list">${[...new Set(models.map((model) => model.provider_label))].map((provider) => `<div class="mb-6"><strong>${escapeHtml(provider)}</strong><br />${models.filter((model) => model.provider_label === provider).map((model) => `<label class="check"${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}><input type="checkbox" name="modelIds" value="${escapeHtml(model.id)}" ${repoModelIds.has(model.id) ? 'checked' : ''} /> ${escapeHtml(model.label)}${retiredMark(model, t)} <small class="muted">${escapeHtml(model.model)}</small></label>`).join('')}</div>`).join('')}</span>`}
          </label>
        </div>
        <div class="row">
          <label class="grow">${escapeHtml(t('允许的提供方（可选）', 'Allowed providers (optional)'))}${infoTip(t('只允许这个仓库使用勾选的提供方，不勾表示不限制，提供方在 Settings 里添加。', 'Restrict this repository to the checked providers, none checked means no allowlist, and providers are added in Settings.'))}
            ${providers.length === 0
              ? `<span class="muted">${escapeHtml(t('还没有提供方。先到 Settings 添加。', 'No providers yet. Add one in Settings.'))}</span>`
              : `<span class="list">${providers.map((provider) => `<label class="check"><input type="checkbox" name="allowedProviderIds" value="${escapeHtml(provider.id)}" ${provider.allowed === 1 ? (providerPolicy.has(provider.id) ? 'checked' : '') : 'disabled'} /> ${escapeHtml(provider.label)} <small class="muted">${escapeHtml(provider.region === '' ? t('未标注区域', 'no region') : provider.region)}${provider.allowed === 1 ? '' : ` · ${escapeHtml(t('已停用', 'disabled'))}`}</small>${provider.data_policy_url === '' ? '' : ` · <a class="link" href="${escapeHtml(provider.data_policy_url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(t('数据政策', 'Data policy'))}</a>`}</label>`).join('')}</span>`}
          </label>
          <label>${escapeHtml(t('区域约束（可选）', 'Region constraint (optional)'))} <input name="providerRegion" value="${escapeHtml(repo.required_region ?? '')}" maxlength="80" placeholder="eu" /></label>
        </div>
        <p class="fine">${escapeHtml(t('区域约束比较提供方标注的区域（不区分大小写）；留空表示不限区域。这个策略只作用于当前仓库。', 'The region constraint compares the provider region label case-insensitively; empty allows any region. This policy applies to this repository only.'))}</p>
        <label>${escapeHtml(t('默认模型', 'Default model'))} <select name="defaultModelId"><option value="">${escapeHtml(t('平台默认', 'Platform default'))}</option>${models.map((model) => `<option value="${escapeHtml(model.id)}"${repoDefaultModelId === model.id ? ' selected' : ''}${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}>${escapeHtml(model.provider_label)} · ${escapeHtml(model.label)}${retiredMark(model, t)}${repoModelIds.has(model.id) ? '' : ' *'}</option>`).join('')}</select></label>
        ${models.length === 0 ? '' : `<div class="row bot-models">${([['chief', 'Chief'], ['lead', 'Lead'], ['product', 'Product'], ['test', 'Test'], ['security', 'Security'], ['reviewer', 'Reviewer'], ['dev1', 'Dev-1'], ['dev2', 'Dev-2']] as const).map(([role, label]) => `<label>${escapeHtml(label)} <select name="botModel_${role}"><option value="">${escapeHtml(t('跟随默认', 'Follow default'))}</option>${models.filter((model) => repoModelIds.has(model.id)).map((model) => `<option value="${escapeHtml(model.id)}"${botModelMap.get(role) === model.id ? ' selected' : ''}${retiredOn(model) === '' ? '' : ` data-retired-model="${escapeHtml(model.id)}"`}>${escapeHtml(model.provider_label)} · ${escapeHtml(model.label)}${retiredMark(model, t)}</option>`).join('')}</select></label>`).join('')}</div>
        <p class="fine">${escapeHtml(t('每个 bot 可以单独选择模型；不选则跟随默认。保存选择后，空闲时点击“应用模型并重启工作区”才会生效，Fledge 会通过 DSH 把模型分配给对应 bot。', 'Each bot can choose a model; empty follows the default. After saving, use "Apply models and restart workspace" while idle; Fledge assigns the model through DSH.'))}</p>`}
        </details>
        ${roleMissing ? `<p class="fine">${escapeHtml(t('先选择你的角色，审核和自动合并才会生效。', 'Choose your role before review or auto-merge can take effect.'))}</p>` : !githubCanReview ? `<p class="fine">${escapeHtml(t('你在这个上游没有 admin/maintain 权限，审核角色不可用。', 'You do not have admin/maintain permission on this upstream, so the reviewer role is unavailable.'))}</p>` : !canMaintain ? `<p class="fine">${escapeHtml(t('developer 不能启用 PR 审核或自动合并；切换为 maintainer 后才可用。', 'A developer cannot enable PR review or auto-merge; switch to maintainer first.'))}</p>` : ''}
        ${advanced ? `<details class="fine advanced-help"><summary>${escapeHtml(t('团队与调度规则', 'Team and scheduling rules'))}</summary>
          <p>${escapeHtml(t('保存目标后，团队 playbook 会按新目标更新：总控 → 负责人 → 产品/测试/安全/审核/开发。审核角色只有勾选“启用 PR 审核”后才会参与。', 'Saving the goal updates the team playbook: Chief -> Lead -> Product/Test/Security/Reviewer/Dev. The Reviewer takes part only when "Enable PR reviewer" is checked.'))}</p>
          <p>${escapeHtml(t('间隔是最小运行间隔；上一轮未结束时本轮会跳过。手动运行会重置迭代倒计时，审核任务不会。平台全局同时最多 2 个任务。', 'The interval is a minimum gap; a run is skipped while the previous one is active. A manual run resets the countdown; a review does not. The platform runs at most two jobs at a time.'))}</p>
        </details>` : ''}
        ${playbookText === '' ? '' : `<p class="fine" id="repo-playbook-text">${escapeHtml(t('团队 playbook 文本哈希', 'Team playbook text hash'))} <code>${escapeHtml(playbookText)}</code> <span class="muted">${escapeHtml(t('协议或角色文本一改，下一次渲染就会变；版本号看不出这个差别。', 'An edit to the protocol or a role text moves it on the next render, which a version number cannot show.'))}</span></p>`}
        <button class="btn" type="submit">${escapeHtml(t('保存', 'Save'))}</button>
      </form>
      ${repo.models_dirty === 1 ? `<form method="post" action="/repos/${escapeHtml(repo.id)}/models/apply" class="mt-12">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('应用模型并重启工作区', 'Apply models and restart workspace'))}</button><p class="fine">${escapeHtml(t('有运行中的任务时会拒绝重启。', 'Restart is refused while a job is running.'))}</p></form>` : ''}
    </div>
    <div class="card" id="connection">
      <h2>${escapeHtml(t('连接', 'Connection'))}</h2>
      <p class="muted">${escapeHtml(t('GitHub token 已加密保存；页面不会显示明文。如果仓库或 token 变了，删除后重新添加。', 'The GitHub token is encrypted and never rendered in plain text. If the repository or token changes, delete and add it again.'))}</p>
      <p class="fine">${escapeHtml(t('审核最近运行', 'Last review'))} ${escapeHtml(repo.last_review_at === null ? t('尚未运行', 'Not run yet') : humanTimeShort(repo.last_review_at))}${reviewStatus}</p>
      <div class="row mb-12">
        <form method="post" action="/repos/${escapeHtml(repo.id)}/refresh">${csrf(viewer)}<button class="btn btn-ghost" type="submit">${escapeHtml(t('重新检测上游 / fork', 'Refresh upstream / fork'))}</button></form>
      </div>
      <p class="fine">${escapeHtml(t('平台只通过 GitHub API 读取元数据、创建 fork 和分支/PR；不会 clone 到公共磁盘。', 'The platform only uses the GitHub API to read metadata, create forks and open branches/PRs; it never clones to public disk.'))}</p>
    </div>
    ${policyCard}
  </section>`
}

import type { UserRow } from '../db.js'
import { translator, type Locale } from '../i18n.js'
import { isDensity } from './density.js'
import { escapeHtml } from './layout.js'
import { isTheme } from './theme.js'

/**
 * #1486: the `/settings` appearance card. It edits the **stored** preference
 * (`users.theme` / `users.density`), not this browser's cookie — the two
 * `GET /theme/:mode` links remain the cookie path — so a NULL row shows the
 * compiled default and the form always posts both choices together.
 *
 * The card is a `.sub`, like `#tokens` and `#notifications`: a fifth `card` on
 * this page would break the settings card ceiling (`test/layout.test.ts`), and
 * an inner block paints no box of its own.
 */
export function appearanceCard(input: { locale: Locale; user: UserRow; csrfField: string }): string {
  const t = translator(input.locale)
  const theme = isTheme(input.user.theme) ? input.user.theme : 'system'
  const density = isDensity(input.user.density) ? input.user.density : 'comfortable'
  const radio = (name: 'theme' | 'density', value: string, label: string): string => {
    const checked = value === (name === 'theme' ? theme : density) ? ' checked' : ''
    return `<label class="check"><input type="radio" name="${name}" value="${value}"${checked} /> ${escapeHtml(label)}</label>`
  }
  return `  <section class="sub" id="appearance">
    <h2>${escapeHtml(t('外观', 'Appearance'))}</h2>
    <p class="muted">${escapeHtml(t('这两项保存在账号上，换设备或清掉 cookie 也还是这个选择。', 'Both are stored on your account, so they survive another device or a cleared cookie.'))}</p>
    <form method="post" action="/settings/appearance" class="form">
      ${input.csrfField}
      <div class="row">
        <div role="group" aria-label="${escapeHtml(t('主题', 'Theme'))}">
          <p class="fine">${escapeHtml(t('主题', 'Theme'))}</p>
          ${radio('theme', 'system', t('跟随系统', 'System'))}
          ${radio('theme', 'light', t('浅色', 'Light'))}
          ${radio('theme', 'dark', t('深色', 'Dark'))}
        </div>
        <div role="group" aria-label="${escapeHtml(t('表格密度', 'Table density'))}">
          <p class="fine">${escapeHtml(t('表格密度', 'Table density'))}</p>
          ${radio('density', 'comfortable', t('舒适', 'Comfortable'))}
          ${radio('density', 'compact', t('紧凑', 'Compact'))}
        </div>
      </div>
      <button class="btn" type="submit">${escapeHtml(t('保存外观', 'Save appearance'))}</button>
    </form>
  </section>`
}

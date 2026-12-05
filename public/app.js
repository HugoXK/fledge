(() => {
  const root = document.documentElement
  const current = root.dataset.locale === 'en' ? 'en' : 'zh'
  const syncKey = 'hugoxk-lang-sync'

  try {
    const saved = localStorage.getItem('hugoxk-lang')
    if ((saved === 'en' || saved === 'zh') && saved !== current) {
      if (sessionStorage.getItem(syncKey) !== '1') {
        sessionStorage.setItem(syncKey, '1')
        location.replace(`/lang/${saved}?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`)
        return
      }
    } else {
      sessionStorage.removeItem(syncKey)
    }
  } catch {
    // Storage can be unavailable in private modes; the server-rendered locale still works.
  }

  // The schedule builder shows only the fields the selected mode reads. The
  // server is authoritative; this only removes the noise between choices. With
  // no script every panel stays visible and the server still builds from `mode`.
  document.querySelectorAll('[data-schedule-form]').forEach((form) => {
    const mode = form.querySelector('[data-schedule-mode]')
    if (!mode) return
    const panels = Array.from(form.querySelectorAll('[data-schedule-panel]'))
    const timezone = form.querySelector('[data-schedule-timezone-wrap]')
    const sync = () => {
      for (const panel of panels) panel.hidden = panel.getAttribute('data-schedule-panel') !== mode.value
      if (timezone) timezone.hidden = mode.value === 'interval'
    }
    mode.addEventListener('change', sync)
    sync()
    const zone = form.querySelector('[data-schedule-timezone]')
    if (zone && zone.dataset.auto === '1' && typeof Intl === 'object' && typeof Intl.DateTimeFormat === 'function') {
      try {
        const local = Intl.DateTimeFormat().resolvedOptions().timeZone
        if (local) {
          if (!Array.from(zone.options ?? []).some((option) => option.value === local)) {
            const option = document.createElement('option')
            option.value = local
            option.textContent = local
            zone.append(option)
          }
          zone.value = local
          zone.dataset.auto = '0'
        }
      } catch {
        // Keep the server-rendered default; the preview still works.
      }
    }
  })

  // The sticky header is content-driven: the locale, the wrapping and the
  // reader's default font size all change its height, so the offset typed into
  // app.css is only the no-JS fallback. Let the rendered header win, and observe
  // the element itself: a web font swapping in or a longer nav label can change
  // its height with no resize event at all. Browsers without ResizeObserver keep
  // the resize trigger.
  const header = document.querySelector('.top')
  if (header) {
    const syncHeaderOffset = () => {
      root.style.setProperty('--header-h', `${Math.ceil(header.offsetHeight)}px`)
    }
    syncHeaderOffset()
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(syncHeaderOffset).observe(header)
    } else {
      window.addEventListener('resize', syncHeaderOffset)
    }
  }

  // Below 961px the header is one fixed row and the navigation opens from this
  // toggle (#133's phone band, #233's tablet band). The panel is absolutely
  // positioned, so .top keeps the height the observer above publishes while the
  // menu is open — the sticky offset and the workspace frame must not move when
  // a reader opens the menu.
  const navToggle = document.querySelector('[data-nav-toggle]')
  const navPanel = document.getElementById('main-nav')
  if (header && navToggle && navPanel) {
    const navLinks = () => Array.from(navPanel.querySelectorAll?.('a') ?? [])
    const setNavOpen = (open) => {
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
      if (open) header.setAttribute('data-nav-open', 'true')
      else header.removeAttribute('data-nav-open')
      if (document.body?.style) document.body.style.overflow = open ? 'hidden' : ''
      if (open) {
        const first = navLinks()[0]
        if (first !== undefined) first.focus?.()
      }
    }
    navToggle.addEventListener('click', () => {
      setNavOpen(navToggle.getAttribute('aria-expanded') !== 'true')
    })
    navPanel.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('a') !== null) setNavOpen(false)
    })
    document.addEventListener('keydown', (event) => {
      if (navToggle.getAttribute('aria-expanded') !== 'true') return
      if (event.key === 'Escape') {
        setNavOpen(false)
        navToggle.focus()
        return
      }
      if (event.key !== 'Tab') return
      const links = navLinks()
      if (links.length === 0) return
      const first = links[0]
      const last = links[links.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault?.()
        last.focus?.()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault?.()
        first.focus?.()
      }
    })
    if (typeof window.matchMedia === 'function') {
      // Guarded like the ResizeObserver above: an engine can have matchMedia and
      // only the legacy addListener (Safari <= 13.1), and an unguarded throw here
      // would abort every widget wired after this line.
      // The band must be the one public/app.css collapses in (#233 widened it
      // from the phone's 640px to the tablet's 960px): leaving it hands the
      // navigation back to the wide header, so a panel left open would sit over
      // a header that no longer has a toggle to close it.
      const compact = window.matchMedia('(max-width: 960px)')
      const closeOnWide = () => setNavOpen(false)
      if (typeof compact.addEventListener === 'function') compact.addEventListener('change', closeOnWide)
      else if (typeof compact.addListener === 'function') compact.addListener(closeOnWide)
    }
  }


  document.querySelectorAll('[data-auto-group]').forEach((group) => {
    const toggle = group.querySelector('input[name="auto"]')
    const select = group.querySelector('select[name="interval"]')
    if (!toggle || !select) return
    const sync = () => { select.disabled = !toggle.checked }
    toggle.addEventListener('change', sync)
    sync()
  })

  document.querySelectorAll('[data-review-group]').forEach((group) => {
    const toggle = group.querySelector('input[name="review"]')
    const select = group.querySelector('select[name="reviewInterval"]')
    if (!toggle || !select) return
    const sync = () => { select.disabled = !toggle.checked || toggle.disabled }
    toggle.addEventListener('change', sync)
    sync()
  })

  document.querySelectorAll('form').forEach((form) => {
    const role = form.querySelector('select[name="repoRole"]')
    if (!role) return
    const autoMerge = form.querySelector('input[name="autoMerge"]')
    const review = form.querySelector('input[name="review"]')
    const reviewInterval = form.querySelector('select[name="reviewInterval"]')
    const sync = () => {
      const maintainer = role.value === 'maintainer'
      if (autoMerge) {
        autoMerge.disabled = !maintainer
        if (!maintainer) autoMerge.checked = false
      }
      if (review) {
        const allowed = maintainer && review.dataset.roleCanReview === '1'
        review.disabled = !allowed
        if (!allowed) review.checked = false
        if (reviewInterval) reviewInterval.disabled = !allowed || !review.checked
      }
    }
    role.addEventListener('change', sync)
    if (review) review.addEventListener('change', sync)
    sync()
  })

  document.querySelectorAll('[data-lang-btn]').forEach((el) => {
    el.addEventListener('click', (event) => {
      const next = el.getAttribute('data-lang-btn')
      if (next !== 'zh' && next !== 'en') return
      event.preventDefault()
      try {
        localStorage.setItem('hugoxk-lang', next)
        sessionStorage.removeItem(syncKey)
      } catch {
        // The link still changes the server-rendered locale through the cookie.
      }
      location.href = `/lang/${next}?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`
    })
  })

  document.querySelectorAll('[data-reload]').forEach((button) => {
    button.addEventListener('click', () => location.reload())
  })

  const confirmDialog = document.getElementById('confirm-dialog')
  const confirmMessage = confirmDialog?.querySelector?.('[data-confirm-message]')
  let pendingForm = null
  const submitConfirmed = (form) => {
    form.dataset.confirmed = '1'
    if (typeof form.requestSubmit === 'function') form.requestSubmit()
    else form.submit?.()
  }

  document.addEventListener('submit', (event) => {
    const form = event.target
    if (!(form instanceof HTMLFormElement)) return
    const message = form.dataset.confirm
    if (!message || form.dataset.confirmed === '1') return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!confirmDialog || typeof confirmDialog.showModal !== 'function') {
      if (window.confirm(message)) submitConfirmed(form)
      return
    }
    pendingForm = form
    if (confirmMessage) confirmMessage.textContent = message
    confirmDialog.showModal()
  }, true)
  if (confirmDialog) {
    confirmDialog.addEventListener('close', () => {
      const form = pendingForm
      pendingForm = null
      if (confirmDialog.returnValue === 'confirm' && form !== null) submitConfirmed(form)
    })
  }

  // Native modal dialogs. The add-repository form moved out of a permanent
  // half-width card into one; `#add-repo` stays the deep link used by the empty
  // state, the next action, the setup checklist and the POST /repos error.
  const openDialog = (dialog) => {
    if (!(dialog instanceof HTMLDialogElement) || typeof dialog.showModal !== 'function') return false
    if (!dialog.open) dialog.showModal()
    return true
  }
  const clearDialogHash = (dialog) => {
    if (location.hash === `#${dialog.id}`) history.replaceState(null, '', `${location.pathname}${location.search}`)
  }
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close()
    })
    dialog.addEventListener('close', () => clearDialogHash(dialog))
  })
  document.querySelectorAll('[data-open-dialog]').forEach((button) => {
    button.addEventListener('click', (event) => {
      const dialog = document.getElementById(button.getAttribute('data-open-dialog') ?? '')
      if (dialog === null || !openDialog(dialog)) return
      // The trigger may be an <a href="/settings#feedback">: the href is the
      // no-JavaScript fallback, so the enhancement must stop the navigation.
      event.preventDefault()
      if (location.hash !== `#${dialog.id}`) history.replaceState(null, '', `${location.pathname}${location.search}#${dialog.id}`)
    })
  })
  document.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog')?.close())
  })

  // #1237: the command palette. The entries are rendered by the server per
  // viewer; this script only adds the header trigger, the shortcut, the filter
  // and Enter/Escape. Nothing here writes: every entry is a link to the page
  // whose own button performs the action.
  const palette = document.getElementById('command-palette')
  if (palette !== null) {
    const slot = document.querySelector('[data-palette-slot]')
    const filter = palette.querySelector('[data-command-filter]')
    const list = palette.querySelector('[data-command-list]')
    const count = palette.querySelector('[data-command-count]')
    const empty = palette.querySelector('[data-command-empty]')
    const suffix = palette.getAttribute('data-count-suffix') || 'actions'
    const options = () => Array.from(list ? list.querySelectorAll('[data-command-option]') : [])
    let active = null

    const trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.className = 'palette-trigger'
    trigger.setAttribute('aria-haspopup', 'dialog')
    trigger.setAttribute('aria-controls', 'command-palette')
    trigger.setAttribute('aria-keyshortcuts', 'Control+K Meta+K')
    const label = document.createElement('span')
    label.textContent = palette.getAttribute('data-trigger-label') || ''
    const hint = document.createElement('kbd')
    hint.textContent = 'Ctrl K'
    trigger.append(label, hint)
    slot?.append(trigger)

    const setActive = (option) => {
      active = option
      for (const entry of options()) entry.setAttribute('aria-selected', entry === option ? 'true' : 'false')
      if (filter === null) return
      if (option === null) filter.removeAttribute('aria-activedescendant')
      else filter.setAttribute('aria-activedescendant', option.id)
      option?.scrollIntoView?.({ block: 'nearest' })
    }

    const visible = () => options().filter((option) => option.hidden !== true)

    const applyFilter = () => {
      const query = (filter?.value || '').trim().toLowerCase()
      let shown = 0
      for (const option of options()) {
        const match = query === '' || (option.getAttribute('data-command-label') || '').toLowerCase().includes(query)
        option.hidden = !match
        if (match) shown += 1
        else option.setAttribute('aria-selected', 'false')
      }
      if (count !== null) count.textContent = `${shown} ${suffix}`
      if (empty !== null) empty.hidden = shown !== 0
      setActive(visible()[0] ?? null)
    }

    const open = () => {
      if (filter !== null) filter.value = ''
      applyFilter()
      openDialog(palette)
      filter?.focus?.()
    }

    trigger.addEventListener('click', open)
    // Escape closes the native dialog; the close event is the one place focus
    // returns to the trigger, so a backdrop click restores it the same way.
    palette.addEventListener('close', () => trigger.focus?.())
    filter?.addEventListener('input', applyFilter)
    filter?.addEventListener('keydown', (event) => {
      const entries = visible()
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (entries.length === 0) return
        const step = event.key === 'ArrowDown' ? 1 : -1
        const at = active === null ? -1 : entries.indexOf(active)
        const next = entries[(at + step + entries.length) % entries.length] ?? entries[0]
        if (next === undefined) return
        event.preventDefault()
        setActive(next)
        return
      }
      if (event.key !== 'Enter' || active === null) return
      const link = active.querySelector('a')
      if (link === null) return
      event.preventDefault()
      link.click()
    })
    for (const option of options()) option.addEventListener('pointerenter', () => setActive(option))

    // Cmd+K on macOS, Ctrl+K elsewhere. A keystroke typed into a field belongs
    // to that field, so the shortcut never steals it.
    const editable = (target) => target instanceof Element && (target.closest('input, textarea, select') !== null || target.closest('[contenteditable]') !== null)
    document.addEventListener('keydown', (event) => {
      if (!(event.metaKey || event.ctrlKey) || String(event.key).toLowerCase() !== 'k') return
      if (editable(event.target)) return
      event.preventDefault()
      open()
    })
  }
  const openHashDialog = () => {
    if (location.hash.length <= 1) return
    const dialog = document.getElementById(location.hash.slice(1))
    if (dialog instanceof HTMLDialogElement) openDialog(dialog)
  }
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href="#add-repo"]') : null
    if (link === null) return
    const dialog = document.getElementById('add-repo')
    if (dialog === null) return
    event.preventDefault()
    openDialog(dialog)
    if (location.hash !== '#add-repo') history.replaceState(null, '', `${location.pathname}${location.search}#add-repo`)
  })
  openHashDialog()
  window.addEventListener('hashchange', openHashDialog)

  document.querySelectorAll('table.table-priority').forEach((table) => {
    if (table.querySelector('[data-priority="low"]') === null) return
    const scroll = table.closest('.table-scroll')
    if (!scroll) return
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'table-more btn btn-ghost btn-small'
    button.setAttribute('aria-expanded', 'false')
    // #452: three of these controls sit on one page, so each one has to say
    // which table it opens. The name comes from the table itself, which keeps
    // it translated without a second string table.
    const tableName = table.getAttribute('aria-label') ?? ''
    if (table.id !== '') button.setAttribute('aria-controls', table.id)
    const label = () => {
      const showing = table.getAttribute('data-show-low') === 'true'
      const action = current === 'en'
        ? (showing ? 'Fewer columns' : 'Show all columns')
        : (showing ? '收起全部列' : '显示全部列')
      if (tableName === '') return action
      return current === 'en' ? `${action} — ${tableName}` : `${action}（${tableName}）`
    }
    button.textContent = label()
    table.setAttribute('data-table-ready', 'true')
    button.addEventListener('click', () => {
      const show = table.getAttribute('data-show-low') !== 'true'
      table.setAttribute('data-show-low', show ? 'true' : 'false')
      button.setAttribute('aria-expanded', show ? 'true' : 'false')
      button.textContent = label()
    })
    scroll.before(button)
  })

  const infoTips = Array.from(document.querySelectorAll('.info-tip'))
  const closeInfoTips = (except) => {
    for (const tip of infoTips) {
      if (tip !== except) tip.setAttribute('aria-expanded', 'false')
    }
  }
  for (const tip of infoTips) {
    tip.addEventListener('click', (event) => {
      event.preventDefault()
      const open = tip.getAttribute('aria-expanded') !== 'true'
      closeInfoTips(tip)
      tip.setAttribute('aria-expanded', open ? 'true' : 'false')
    })
  }
  document.addEventListener('click', (event) => {
    const target = event.target
    if (target instanceof Element && target.closest('.info-tip') !== null) return
    closeInfoTips()
  })
  // #472: a dismiss control hides its own message and nothing else. The node
  // stays in the document so a live announcement is not cut off mid-read, and
  // the `hidden` flag is not persisted, so a reload starts from the server's
  // answer rather than from a client-side opinion about it.
  document.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const button = target.closest('[data-dismiss]')
    if (button === null) return
    const message = button.closest('[data-notification]')
    if (message === null) return
    message.hidden = true
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeInfoTips()
  })
  // The stylesheet's hover/focus reveal is the no-JavaScript fallback: without
  // it the hint's text is unreachable. Only once these handlers exist may the
  // explicit `aria-expanded` state take over, so a second tap and Escape really
  // close the hint instead of leaving the CSS reveal in charge (WCAG 1.4.13 d).
  // Set here, not at the top of the file, so a throw in an earlier block leaves
  // the fallback in place rather than making every tip unopenable.
  root.dataset.js = '1'

  document.querySelectorAll('[data-goal-template]').forEach((select) => {
    select.addEventListener('change', () => {
      const target = document.getElementById(select.getAttribute('data-goal-target') || '')
      const option = select.selectedOptions[0]
      if (target && option) target.value = option.getAttribute('data-text') || ''
    })
  })

  const sectionNav = document.querySelector('.section-nav')
  if (sectionNav) {
    // The rule that decides the marker lives in section-nav.js, which the page
    // loads before this script; it publishes itself as window.SectionNav so the
    // dependency is named in both files rather than implied by load order.
    const sectionNavRule = window.SectionNav
    const links = Array.from(sectionNav.querySelectorAll('a'))
    const sections = links
      .map((link) => {
        const id = (link.getAttribute('href') || '').replace(/^#/, '')
        return { link, target: id === '' ? null : document.getElementById(id) }
      })
      .filter((entry) => entry.target !== null)
    const setActive = (id) => {
      for (const entry of sections) entry.link.setAttribute('aria-current', entry.target.id === id ? 'true' : 'false')
    }
    if (sections.length > 0 && sectionNavRule !== undefined) {
      // One rule for the scroll position and for the tap, so the marker cannot
      // disagree with the chip the user just pressed. The band is the bottom of
      // the sticky bar, which is where scroll-margin-top parks an anchored
      // section, so the tapped chip keeps the marker; the last section stays
      // current at the document end even though it never crosses that line.
      // During the smooth scroll the marker follows the viewport through the
      // sections in between, which is this rule working, not a second state.
      const pick = () => {
        // scroll-margin-top is what parks a tapped section and the only place
        // the bar's height is written; read it back so the band cannot disagree
        // with the jump. Every nav target shares the rule.
        const anchorOffset = parseFloat(getComputedStyle(sections[0].target).scrollMarginTop) || 0
        const id = sectionNavRule.currentSection({
          tops: sections.map((entry) => ({ id: entry.target.id, top: entry.target.getBoundingClientRect().top })),
          bandTop: sectionNavRule.scrollBandTop(window.innerHeight, anchorOffset),
          scrollY: window.scrollY,
          scrollHeight: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
          viewportHeight: window.innerHeight,
        })
        if (id !== null) setActive(id)
      }
      for (const entry of sections) entry.link.addEventListener('click', () => setActive(entry.target.id))
      window.addEventListener('scroll', pick, { passive: true })
      pick()
    }
  }

  // #471: the server marks the first invalid field and asks for focus. A browser
  // that ignored the `autofocus` attribute — a control inside a tab that was
  // hidden while the document parsed — gets the same landing here, and a page
  // without a script still has the attribute as its fallback. The move waits for
  // `load`: a focus() during parse is dropped while the document is still
  // becoming active.
  const focusInvalidField = () => {
    const invalidField = document.querySelector('[data-field-error-focus]')
    if (invalidField !== null && typeof invalidField.focus === 'function') invalidField.focus()
  }
  if (document.readyState === 'complete') focusInvalidField()
  else window.addEventListener('load', focusInvalidField)

  document.querySelectorAll('[data-copy]').forEach((el) => {
    el.addEventListener('click', async () => {
      const target = document.querySelector(el.getAttribute('data-copy'))
      if (!target) return
      try {
        await navigator.clipboard.writeText(target.textContent || '')
        el.textContent = current === 'en' ? 'Copied' : '已复制'
        setTimeout(() => { el.textContent = current === 'en' ? 'Copy' : '复制' }, 1500)
      } catch {
        el.textContent = current === 'en' ? 'Copy failed' : '复制失败'
      }
    })
  })
})()

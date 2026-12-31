// Re-authentication prompt for sensitive settings changes (v82 item 6).
// The admin session lives in an HttpOnly cookie the page cannot read, so
// a stolen/left-open session must not be able to silently change secrets:
// sensitive saves ask for the current password and send it as
// `current_password` for the backend to verify. The password is only
// held in this closure until the request is built; never stored.
let pending = null

const TEXT = {
  zh: {
    title: '請確認目前密碼',
    desc: '這是敏感設定變更，請輸入目前的管理員密碼確認。',
    label: '目前密碼',
    confirm: '確認',
    cancel: '取消'
  },
  en: {
    title: 'Confirm current password',
    desc: 'This changes sensitive settings. Enter your current admin password to confirm.',
    label: 'Current password',
    confirm: 'Confirm',
    cancel: 'Cancel'
  },
  ja: {
    title: '現在のパスワードを確認',
    desc: '機密設定の変更です。現在の管理者パスワードを入力してください。',
    label: '現在のパスワード',
    confirm: '確認',
    cancel: 'キャンセル'
  }
}

const pickText = () => {
  try {
    const lang = localStorage.getItem('language_preference') || ''
    if (lang.startsWith('ja')) return TEXT.ja
    if (lang.startsWith('zh')) return TEXT.zh
    if (lang && lang !== 'auto') return TEXT.en
  } catch (_) {}
  return TEXT.zh
}

// Resolves to the entered password, or null if the user cancels.
// Concurrent callers share one prompt.
export const promptCurrentPassword = () => {
  if (pending) return pending
  if (typeof document === 'undefined') return Promise.resolve(null)
  const t = pickText()
  pending = new Promise((resolve) => {
    const previouslyFocused = document.activeElement
    const overlay = document.createElement('div')
    overlay.className = 'modal-overlay active koala-reauth-overlay'
    overlay.innerHTML =
      '<div class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="koala-reauth-title">' +
      '<div class="modal-header"><div class="modal-title" id="koala-reauth-title"></div></div>' +
      '<div class="modal-body"><p class="text-muted text-sm"></p>' +
      '<label class="form-label" for="koala-reauth-password"></label>' +
      '<input id="koala-reauth-password" class="form-input" type="password" ' +
      'autocomplete="current-password"></div>' +
      '<div class="modal-footer flex-justify-end">' +
      '<button type="button" class="btn" data-reauth-cancel></button>' +
      '<button type="button" class="btn btn-primary" data-reauth-confirm></button>' +
      '</div></div>'
    overlay.querySelector('#koala-reauth-title').textContent = t.title
    overlay.querySelector('p').textContent = t.desc
    overlay.querySelector('label').textContent = t.label
    const input = overlay.querySelector('input')
    const confirmBtn = overlay.querySelector('[data-reauth-confirm]')
    const cancelBtn = overlay.querySelector('[data-reauth-cancel]')
    confirmBtn.textContent = t.confirm
    cancelBtn.textContent = t.cancel

    const finish = (value) => {
      document.removeEventListener('keydown', onKey, true)
      overlay.remove()
      pending = null
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus()
      resolve(value)
    }
    const submit = () => {
      if (!input.value) { input.focus(); return }
      finish(input.value)
    }
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(null) }
      else if (event.key === 'Enter' && document.activeElement === input) {
        event.preventDefault(); submit()
      } else if (event.key === 'Tab') {
        // Keep focus inside the dialog.
        const focusables = [input, cancelBtn, confirmBtn]
        const idx = focusables.indexOf(document.activeElement)
        event.preventDefault()
        const next = event.shiftKey
          ? focusables[(idx - 1 + focusables.length) % focusables.length]
          : focusables[(idx + 1) % focusables.length]
        next.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    confirmBtn.addEventListener('click', submit)
    cancelBtn.addEventListener('click', () => finish(null))
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) finish(null)
    })
    document.body.appendChild(overlay)
    input.focus()
  })
  return pending
}

// Settings keys whose change is sensitive enough to require re-auth.
// Appearance/display keys are deliberately absent.
export const SENSITIVE_SETTING_KEYS = [
  'username', 'password', 'jwt_secret', 'app_password',
  'custom_head', 'custom_script', 'theme_url', 'is_public',
  'turnstile_enabled', 'turnstile_login_enabled',
  'turnstile_site_key', 'turnstile_secret_key',
  'cloudflare_account_id', 'cloudflare_token',
  'tg_bot_token', 'tg_chat_id',
  'notification_webhook_url', 'notification_webhook_headers',
  'smtp_host', 'smtp_username', 'smtp_password', 'smtp_from',
  'csp_static', 'csp_api', 'ua'
]

const normalizeSettingValue = (value) => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

// True when any sensitive key differs between the loaded snapshot and
// the payload about to be saved. Echoing back unchanged loaded secrets
// does not prompt; changing (or clearing) one does.
export const sensitiveSettingsChanged = (before, after) => {
  if (!after || typeof after !== 'object') return false
  return SENSITIVE_SETTING_KEYS.some((key) => {
    if (!(key in after)) return false
    const next = normalizeSettingValue(after[key])
    if (!before || typeof before !== 'object' || !(key in before)) {
      // No snapshot (e.g. theme panel): a non-empty sensitive value
      // being written counts as a change worth confirming.
      return next !== ''
    }
    return next !== normalizeSettingValue(before[key])
  })
}

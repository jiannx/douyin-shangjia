(() => {
  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter(id => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.className = 'visually-hidden';
  document.body.append(announcer);

  let announceTimer;
  let announcedField;
  const flagged = new WeakSet();
  const announced = new WeakSet();
  const defaultErrors = new WeakMap();
  const editedRegions = new WeakSet();
  const refreshSelector = '[data-auto-refresh]';

  const announceError = (el) => {
    const error = el.dataset.error ? document.getElementById(el.dataset.error) : null;
    if (!error) return;
    const label = el.labels && el.labels[0] ? `${el.labels[0].textContent.trim()}: ` : '';
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + error.textContent.replace(/\s+/g, ' ').trim();
    }, 500);
  };

  const syncErrorText = (el) => {
    if (!el.dataset.error) return;
    const errorEl = document.getElementById(el.dataset.error);
    if (!errorEl) return;
    if (!defaultErrors.has(errorEl)) defaultErrors.set(errorEl, errorEl.textContent);
    errorEl.textContent = el.validationMessage || defaultErrors.get(errorEl) || '';
  };

  const syncAria = (el, announce = false) => {
    if (!el || !el.matches || !el.matches('input, select, textarea')) return;
    const invalid = el.matches(':user-invalid');
    if (invalid) {
      syncErrorText(el);
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  document.querySelectorAll('input, select, textarea').forEach(el => syncAria(el));

  const createPanel = document.getElementById('create-panel');
  const authBox = document.querySelector('[data-browser-auth-box]');
  if (createPanel && typeof HTMLDialogElement !== 'undefined') {
    const drawer = document.createElement('dialog');
    drawer.className = 'create-drawer';
    drawer.setAttribute('aria-labelledby', 'create-title');
    createPanel.before(drawer);
    drawer.append(createPanel);
    const opener = document.getElementById('open-create');
    const closer = createPanel.querySelector('[data-close-create]');
    opener.hidden = closer.hidden = false;
    opener.addEventListener('click', () => drawer.showModal());
    closer.addEventListener('click', () => drawer.close());
    if (createPanel.hasAttribute('data-show-error')) drawer.showModal();
  }

  const syncCreateGate = () => {
    if (!createPanel || !authBox) return;
    const form = createPanel.querySelector('[data-create-job-form]');
    const missing = [];
    for (const [step, site, label] of [['sourcing', '1688', '1688'], ['draft', 'doudian', '抖店 / 店长搬家']]) {
      if (!form.elements.namedItem(step).checked) continue;
      const badge = authBox.querySelector(`[data-browser-auth-badge="${site}"]`);
      if (authBox.dataset.browserConnected !== 'true' || badge?.dataset.loggedIn !== 'true') missing.push(label);
    }
    const gate = form.querySelector('[data-create-gate]');
    gate.hidden = missing.length === 0;
    form.querySelector('button[type="submit"]').disabled = missing.length > 0;
    gate.querySelector('p').textContent = missing.length ? `创建前请先确认 ${missing.join('、')} 的登录状态。` : '';
  };
  createPanel?.querySelector('[data-check-login]').addEventListener('click', () => {
    createPanel.closest('dialog')?.close();
    authBox?.querySelector('[data-refresh-browser-auth]')?.focus();
  });

  const syncStepForm = (form) => {
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-create-job-form], [data-continue-job-form]')) return;
    if (form.matches('[data-create-job-form]')) syncCreateGate();
    const get = name => form.elements.namedItem(name);
    const sourcing = get('sourcing');
    const enrich = get('enrich');
    const draft = get('draft');
    const margin = get('margin');
    const publishPolicy = form.querySelector('[data-publish-policy]');
    const copySettings = form.querySelector('[data-copy-settings]');
    const topNField = form.querySelector('[data-top-n-field]');
    for (const settings of form.querySelectorAll('[data-step-settings]')) {
      const enabled = get(settings.dataset.stepSettings).checked;
      if (enabled && settings.hidden) settings.open = true;
      settings.hidden = !enabled;
    }
    if (margin && enrich) {
      const enabled = enrich.checked;
      margin.disabled = !enabled;
      margin.required = enabled;
      margin.closest('[data-margin-field]').hidden = !enabled;
    }
    if (publishPolicy && draft) {
      publishPolicy.hidden = !draft.checked;
      publishPolicy.disabled = !draft.checked;
    }
    if (copySettings && draft) {
      copySettings.hidden = !draft.checked;
      copySettings.disabled = !draft.checked;
    }
    if (topNField && draft) {
      topNField.hidden = !draft.checked;
      const input = topNField.querySelector('input');
      if (input) { input.disabled = !draft.checked; input.required = draft.checked; }
    }
  };

  const syncStepForms = (root = document) => root.querySelectorAll('form[data-create-job-form], form[data-continue-job-form]').forEach(syncStepForm);
  syncStepForms();
  window.addEventListener('pageshow', () => syncStepForms());

  const setChecked = (form, name, checked) => {
    const input = form.elements.namedItem(name);
    if (input instanceof HTMLInputElement && !input.disabled) input.checked = checked;
  };

  document.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const form = target.closest('[data-create-job-form], [data-continue-job-form]');
    if (form && target instanceof HTMLInputElement && target.type === 'checkbox') {
      const name = target.name;
      if (form.matches('[data-create-job-form]')) {
        if (target.checked && (name === 'enrich' || name === 'draft')) {
          setChecked(form, 'sourcing', true);
        } else if (!target.checked && name === 'sourcing') {
          setChecked(form, 'enrich', false);
          setChecked(form, 'draft', false);
        }
      } else {
        const price = form.elements.namedItem('price_check');
        if (target.checked && (name === 'draft' || name === 'enrich')) {
          setChecked(form, 'sourcing', true);
        } else if (target.checked && name === 'price_check' && target.dataset.requiresEnrich === 'yes') {
          setChecked(form, 'enrich', true);
          setChecked(form, 'sourcing', true);
        } else if (!target.checked && name === 'sourcing') {
          setChecked(form, 'enrich', false);
          setChecked(form, 'draft', false);
          if (price?.dataset.requiresEnrich === 'yes') setChecked(form, 'price_check', false);
        } else if (!target.checked && name === 'enrich') {
          if (price?.dataset.requiresEnrich === 'yes') setChecked(form, 'price_check', false);
        }
      }
      syncStepForm(form);
    }
    const region = target.closest(refreshSelector);
    if (region && target.closest('form')) editedRegions.add(region);
    const reconcileForm = target.closest('[data-reconcile-mode="matched"]');
    if (reconcileForm && target.matches('[data-reconcile-status]')) {
      const row = target.closest('[data-reconcile-row]');
      const productEl = row?.querySelector('[data-reconcile-product]');
      const detailEl = row?.querySelector('[data-reconcile-detail]');
      productEl?.setCustomValidity('');
      detailEl?.setCustomValidity('');
    }
    syncAria(target, true);
  }, true);

  const validateSalesRange = (form) => {
    const minEl = form.querySelector('input[name="sales_min"]');
    const maxEl = form.querySelector('input[name="sales_max"]');
    if (!minEl || !maxEl) return true;
    maxEl.setCustomValidity('');
    if (minEl.value.trim() !== '' && maxEl.value.trim() !== '') {
      const minVal = Number(minEl.value);
      const maxVal = Number(maxEl.value);
      if (Number.isFinite(minVal) && Number.isFinite(maxVal) && maxVal < minVal) {
        maxEl.setCustomValidity('最高销量不能低于最低销量。');
        return false;
      }
    }
    return true;
  };

  const validateReconcileForm = (form) => {
    if (form.dataset.reconcileMode !== 'matched') return true;
    let ok = true;
    for (const row of form.querySelectorAll('[data-reconcile-row]')) {
      const statusEl = row.querySelector('[data-reconcile-status]');
      const productEl = row.querySelector('[data-reconcile-product]');
      const detailEl = row.querySelector('[data-reconcile-detail]');
      if (!statusEl || !productEl || !detailEl) continue;
      productEl.setCustomValidity('');
      detailEl.setCustomValidity('');
      const status = statusEl.value;
      const product = productEl.value.trim();
      const detail = detailEl.value.trim();
      if (status === 'draft' || status === 'off_shelf') {
        if (!product) {
          productEl.setCustomValidity('选择草稿或下架时请填写抖店商品 ID。');
          ok = false;
        }
      } else if (status === 'failed') {
        if (!detail) {
          detailEl.setCustomValidity('选择复制失败时请填写失败原因。');
          ok = false;
        }
        if (product) {
          productEl.setCustomValidity('复制失败时请留空抖店商品 ID。');
          ok = false;
        }
      }
    }
    return ok;
  };

  document.addEventListener('blur', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const createForm = target.closest('[data-create-job-form]');
    if (createForm && (target.matches('input[name="sales_min"]') || target.matches('input[name="sales_max"]'))) {
      validateSalesRange(createForm);
      const maxEl = createForm.querySelector('input[name="sales_max"]');
      if (maxEl) syncAria(maxEl, target === maxEl);
    }
    const reconcileForm = target.closest('[data-reconcile-mode="matched"]');
    if (reconcileForm) validateReconcileForm(reconcileForm);
    syncAria(target, true);
  }, true);

  document.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const region = target.closest(refreshSelector);
    if (region && target.closest('form')) editedRegions.add(region);
    if (target.matches('input, select, textarea')) {
      target.setCustomValidity('');
    }
    const createForm = target.closest('[data-create-job-form]');
    if (createForm && (target.matches('input[name="sales_min"]') || target.matches('input[name="sales_max"]'))) {
      const maxEl = createForm.querySelector('input[name="sales_max"]');
      if (maxEl) {
        maxEl.setCustomValidity('');
        if (flagged.has(maxEl)) syncAria(maxEl);
      }
    }
    if (target.hasAttribute('aria-invalid')) syncAria(target);
  });

  document.addEventListener('invalid', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const settings = target.closest('details[data-step-settings]');
    if (settings) settings.open = true;
    announced.add(target);
    syncAria(target);
  }, true);

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-submit-lock]')) return;
    if (form.matches('[data-create-job-form]')) {
      if (!form.querySelector('[data-create-gate]').hidden) {
        event.preventDefault();
        return;
      }
      validateSalesRange(form);
    }
    if (form.matches('[data-reconcile-mode="matched"]')) validateReconcileForm(form);
    if (!form.reportValidity()) {
      event.preventDefault();
      return;
    }
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
    }
  });

  window.addEventListener('pageshow', (event) => {
    syncStepForms();
    if (!event.persisted) return;
    document.querySelectorAll('form[data-submit-lock] button[type="submit"]').forEach((btn) => {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    });
    syncCreateGate();
  });

  const showBrowserAuthError = (box, message) => {
    if (!box) return;
    let status = box.querySelector('[data-browser-auth-error]');
    if (!status) {
      status = document.createElement('p');
      status.dataset.browserAuthError = '';
      status.setAttribute('role', 'status');
      status.className = 'small text-danger mb-0 mt-2';
      box.append(status);
    }
    status.textContent = message;
  };

  const renderBrowserAuthStatus = (status) => {
    for (const site of ['1688', 'doudian']) {
      const entry = status?.sites?.[site];
      if (!entry) continue;
      for (const box of document.querySelectorAll('[data-browser-auth-box]')) {
        const badge = box.querySelector(`[data-browser-auth-badge="${site}"]`);
        const reason = box.querySelector(`[data-browser-auth-reason="${site}"]`);
        if (badge) {
          box.dataset.browserConnected = String(status.browserConnected);
          badge.dataset.loggedIn = String(entry.loggedIn);
          badge.textContent = entry.loggedIn ? '已登录' : '未登录';
          badge.className = `badge text-bg-${entry.loggedIn ? 'success' : 'warning'}`;
        }
        if (reason) reason.textContent = entry.reason || '';
      }
    }
  };

  document.addEventListener('click', async (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-refresh-browser-auth]') : null;
    if (!button) return;
    const box = button.closest('[data-browser-auth-box]');
    const wasDisabled = button.disabled;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch('/dashboard/browser-auth', {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || '无法重新检测浏览器登录状态。');
      }
      renderBrowserAuthStatus(await response.json());
      syncCreateGate();
      box?.querySelector('[data-browser-auth-error]')?.remove();
    } catch (error) {
      box.dataset.browserConnected = 'false';
      syncCreateGate();
      showBrowserAuthError(box, error instanceof Error ? error.message : '无法重新检测浏览器登录状态。');
    } finally {
      button.disabled = wasDisabled;
      button.removeAttribute('aria-busy');
    }
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('form[data-open-browser-auth-form]')) return;
    event.preventDefault();
    const box = form.closest('[data-browser-auth-box]');
    const button = form.querySelector('button[type="submit"]');
    const wasDisabled = button?.disabled ?? false;
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    }
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(new FormData(form)),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || '无法在任务 Chrome 中打开登录页面。');
      }
      box?.querySelector('[data-browser-auth-error]')?.remove();
    } catch (error) {
      showBrowserAuthError(box, error instanceof Error ? error.message : '无法在任务 Chrome 中打开登录页面。');
    } finally {
      if (button) {
        button.disabled = wasDisabled;
        button.removeAttribute('aria-busy');
      }
    }
  });

  // POST responses can contain validation errors and unsaved form values.
  const canRefresh = /^\/dashboard\/?$|^\/dashboard\/jobs\/[^/]+\/?$/.test(window.location.pathname);
  if (!canRefresh || !document.querySelector(refreshSelector)) return;

  const available = (region) => !editedRegions.has(region) && !region.contains(document.activeElement) &&
    !region.querySelector('details[open], [aria-busy="true"]');
  let refreshing = false;
  let refreshTimer;

  async function refresh() {
    if (document.hidden || refreshing) return;
    const regions = Array.from(document.querySelectorAll(refreshSelector)).filter(available);
    if (!regions.length) return;
    refreshing = true;
    try {
      const response = await fetch(window.location.href, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      const html = await response.text();
      if (document.hidden) return;
      const template = document.createElement('template');
      template.innerHTML = html;
      for (const next of template.content.querySelectorAll(refreshSelector)) {
        const current = regions.find(region => region.dataset.autoRefresh === next.dataset.autoRefresh);
        if (current && available(current) && current.innerHTML !== next.innerHTML) {
          current.replaceChildren(...next.childNodes);
          syncStepForms(current);
        }
      }
    } catch {
      // Keep the current content during transient network failures.
    } finally {
      refreshing = false;
    }
  }

  function syncRefreshTimer() {
    clearInterval(refreshTimer);
    if (document.hidden) return;
    refreshTimer = setInterval(refresh, 5000);
  }

  document.addEventListener('visibilitychange', () => {
    syncRefreshTimer();
    void refresh();
  });
  syncRefreshTimer();
})();

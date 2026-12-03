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

  const createForm = document.querySelector('[data-create-job-form]');
  if (createForm) {
    const steps = ['sourcing', 'enrich', 'draft'].map(name => createForm.elements.namedItem(name));
    const margin = createForm.elements.namedItem('margin');
    const publishPolicy = createForm.querySelector('[data-publish-policy]');
    const syncFields = () => {
      const enabled = createForm.elements.namedItem('enrich').checked;
      margin.disabled = !enabled;
      margin.required = enabled;
      margin.closest('[data-margin-field]').hidden = !enabled;
      const draftSelected = createForm.elements.namedItem('draft').checked;
      publishPolicy.hidden = !draftSelected;
      publishPolicy.disabled = !draftSelected;
    };
    createForm.addEventListener('change', event => {
      const changed = steps.indexOf(event.target);
      if (changed === -1) return;
      for (const [index, step] of steps.entries()) {
        if (event.target.checked && index < changed) step.checked = true;
        if (!event.target.checked && index > changed) step.checked = false;
      }
      syncFields();
    });
    window.addEventListener('pageshow', syncFields);
    syncFields();
  }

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

  document.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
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

  document.addEventListener('invalid', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    announced.add(target);
    syncAria(target);
  }, true);

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-submit-lock]')) return;
    if (form.matches('[data-create-job-form]')) validateSalesRange(form);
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
    if (!event.persisted) return;
    document.querySelectorAll('form[data-submit-lock] button[type="submit"]').forEach((btn) => {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    });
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

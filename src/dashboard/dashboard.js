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

  const ensureErrorEl = (container, selector, attr) => {
    let el = container.querySelector(selector);
    if (!el) {
      el = document.createElement('div');
      el.className = 'error-msg';
      el.setAttribute('aria-live', 'polite');
      el.setAttribute(attr, '');
      container.append(el);
    }
    return el;
  };

  const revealErrorEl = (el) => {
    if (!(el instanceof Element)) return;
    let d = el.closest('details');
    while (d) {
      d.open = true;
      d = d.parentElement?.closest('details') ?? null;
    }
    el.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const syncTargetShopValidation = (form, reveal = false) => {
    const targetShopsField = form.querySelector('[data-target-shops]');
    const errorEl = targetShopsField?.querySelector('[data-target-shops-error]');
    const draft = form.elements.namedItem('draft');
    const draftChecked = Boolean(draft && draft.checked && !draft.disabled);
    if (!targetShopsField) return true;
    const shopSelect = targetShopsField.querySelector('select[name="target_shop_id"]');
    if (!draftChecked || targetShopsField.dataset.boundShopId) {
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.classList.remove('d-block');
      }
      if (shopSelect) {
        shopSelect.setCustomValidity('');
        shopSelect.setAttribute('aria-invalid', 'false');
      }
      return true;
    }

    const shopCheckboxes = [...targetShopsField.querySelectorAll('input[name="target_shop_ids"]')];
    const selected = [];
    if (shopCheckboxes.length > 0) {
      for (const box of shopCheckboxes) {
        if (!box.checked) continue;
        selected.push({
          id: box.value,
          label: box.dataset.shopLabel || box.value,
          allowPublish: box.dataset.allowPublish !== 'false',
          allowAuto: box.dataset.allowAuto !== 'false',
        });
      }
    } else if (shopSelect) {
      const opt = shopSelect.selectedOptions?.[0];
      if (opt && opt.value) {
        selected.push({
          id: opt.value,
          label: opt.dataset.shopLabel || opt.value,
          allowPublish: opt.dataset.allowPublish !== 'false',
          allowAuto: opt.dataset.allowAuto !== 'false',
        });
      }
    }

    let message = '';
    const policy = form.querySelector('input[name="publish_policy"]:checked')?.value || 'draft_only';
    if (shopCheckboxes.length === 0 && !shopSelect && targetShopsField.dataset.hasPersistedShops === 'true') {
      message = '暂无可用目标店铺，请先在「店铺管理」添加并扫码绑定。';
    } else if ((shopCheckboxes.length > 0 || shopSelect) && selected.length === 0) {
      message = form.matches('[data-continue-job-form]') ? '请选择上架目标店铺。' : '请至少选择一个目标店铺。';
    } else if (policy === 'manual_review' || policy === 'auto') {
      const noPublish = selected.filter(shop => !shop.allowPublish);
      if (noPublish.length) {
        message = `所选店铺「${noPublish.map(shop => shop.label).join('、')}」未开启正式上架权限。`;
      } else if (policy === 'auto') {
        const noAuto = selected.filter(shop => !shop.allowAuto);
        if (noAuto.length) {
          message = `所选店铺「${noAuto.map(shop => shop.label).join('、')}」未开启自动上架权限。`;
        }
      }
    }

    if (message) {
      const targetErr = ensureErrorEl(targetShopsField, '[data-target-shops-error]', 'data-target-shops-error');
      targetErr.textContent = message;
      targetErr.classList.add('d-block');
      if (reveal) revealErrorEl(targetErr);
    } else if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.remove('d-block');
    }
    if (shopSelect) {
      shopSelect.setCustomValidity('');
      shopSelect.setAttribute('aria-invalid', message ? 'true' : 'false');
    }
    return !message;
  };

  const syncAuthGate = (form) => {
    const gate = form.querySelector('[data-create-gate], [data-continue-gate]');
    if (!gate || !authBox) return;
    const missing = [];
    const sourcing = form.elements.namedItem('sourcing');
    const needSourcing1688 = Boolean(sourcing && sourcing.checked && !sourcing.disabled);
    const draft = form.elements.namedItem('draft');
    const draftChecked = Boolean(draft && draft.checked && !draft.disabled);
    const copyMode = form.querySelector('input[name="copy_mode"]:checked')?.value;
    if (needSourcing1688 || (draftChecked && copyMode === 'shop_top_offers')) {
      const badge = authBox.querySelector('[data-browser-auth-badge="1688"]');
      if (authBox.dataset.browserConnected !== 'true' || badge?.dataset.loggedIn !== 'true') missing.push('1688');
    }
    if (draftChecked) {
      const targetShopsField = form.querySelector('[data-target-shops]');
      if (targetShopsField) {
        const boundId = targetShopsField.dataset.boundShopId;
        const selected = [];
        if (boundId) {
          selected.push(boundId);
        } else {
          const shopCheckboxes = [...targetShopsField.querySelectorAll('input[name="target_shop_ids"]')];
          if (shopCheckboxes.length > 0) {
            selected.push(...shopCheckboxes.filter(el => el.checked).map(el => el.value));
          } else {
            const shopSelect = targetShopsField.querySelector('select[name="target_shop_id"]');
            if (shopSelect && shopSelect.value) selected.push(shopSelect.value);
          }
        }
        for (const shopId of selected) {
          const shopBadge = authBox.querySelector(`[data-browser-auth-shop="${CSS.escape(shopId)}"]`);
          if (!shopBadge || shopBadge.dataset.shopConnected !== 'true' || shopBadge.dataset.shopLoggedIn !== 'true') {
            const label = shopBadge?.closest('div')?.querySelector('span')?.textContent?.trim() || shopId;
            missing.push(label);
          }
        }
      } else {
        const badge = authBox.querySelector('[data-browser-auth-badge="doudian"]');
        if (authBox.dataset.browserConnected !== 'true' || badge?.dataset.loggedIn !== 'true') missing.push('抖店 / 店长搬家');
      }
    }
    gate.hidden = missing.length === 0;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = missing.length > 0;
    const prefix = form.matches('[data-continue-job-form]') ? '继续' : '创建';
    gate.querySelector('p').textContent = missing.length ? `${prefix}前请先确认 ${missing.join('、')} 的登录状态。` : '';
  };

  const syncStepForm = (form) => {
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-create-job-form], [data-continue-job-form]')) return;
    const get = name => form.elements.namedItem(name);
    const sourcing = get('sourcing');
    const enrich = get('enrich');
    const draft = get('draft');
    const margin = get('margin');
    const publishPolicy = form.querySelector('[data-publish-policy]');
    const copySettings = form.querySelector('[data-copy-settings]');
    const topNField = form.querySelector('[data-top-n-field]');
    const targetShopsField = form.querySelector('[data-target-shops]');
    const copyMode = form.querySelector('input[name="copy_mode"]:checked')?.value;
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
    if (targetShopsField && draft) {
      targetShopsField.hidden = !draft.checked;
      targetShopsField.disabled = !draft.checked;
    }
    if (topNField && draft) {
      const showTopN = draft.checked && copyMode === 'shop_top_offers';
      topNField.hidden = !showTopN;
      const input = topNField.querySelector('input');
      if (input) {
        input.disabled = !showTopN;
        input.required = showTopN;
        if (!showTopN) {
          input.setCustomValidity('');
          syncAria(input);
        }
      }
    }
    syncTargetShopValidation(form);
    syncAuthGate(form);
  };

  const syncReconcilePublishRow = (row) => {
    if (!(row instanceof Element)) return;
    const decisionEl = row.querySelector('[data-pub-decision]');
    const productEl = row.querySelector('[data-pub-product]');
    const reasonEl = row.querySelector('[data-pub-reason]');
    const evidenceEl = row.querySelector('[data-pub-evidence]');
    if (!decisionEl || !productEl || !reasonEl || !evidenceEl) return;
    productEl.setCustomValidity('');
    reasonEl.setCustomValidity('');
    evidenceEl.setCustomValidity('');
    const decision = decisionEl.value;
    const isPublished = decision === 'published';
    const isFailed = decision === 'failed' || decision === 'failed_retryable';
    const hasDecision = Boolean(decision);
    productEl.disabled = !isPublished;
    productEl.required = isPublished;
    reasonEl.disabled = !isFailed;
    reasonEl.required = isFailed;
    evidenceEl.disabled = !hasDecision;
    evidenceEl.required = hasDecision;
    syncAria(productEl);
    syncAria(reasonEl);
    syncAria(evidenceEl);
  };

  const syncReconcilePublishForms = (root = document) => {
    root.querySelectorAll('form[data-reconcile-publish-form] [data-pub-row]').forEach(syncReconcilePublishRow);
  };

  const syncStepForms = (root = document) => root.querySelectorAll('form[data-create-job-form], form[data-continue-job-form]').forEach(syncStepForm);
  syncStepForms();
  syncReconcilePublishForms();
  window.addEventListener('pageshow', () => {
    syncStepForms();
    syncReconcilePublishForms();
  });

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
    } else if (form && (target instanceof HTMLInputElement && target.type === 'radio' || target instanceof HTMLSelectElement)) {
      syncStepForm(form);
    }
    const shopSettingsForm = target.closest('form[data-shop-settings-form]');
    if (shopSettingsForm && target instanceof HTMLInputElement && target.type === 'checkbox') {
      const pubEl = shopSettingsForm.elements.namedItem('allow_publish');
      const autoEl = shopSettingsForm.elements.namedItem('allow_auto');
      if (target === autoEl && target.checked && pubEl instanceof HTMLInputElement) pubEl.checked = true;
      if (target === pubEl && !target.checked && autoEl instanceof HTMLInputElement) autoEl.checked = false;
    }
    const confirmForm = target.closest('form[data-confirm-publish-form]');
    if (confirmForm && target instanceof HTMLInputElement && target.name === 'approved_item') {
      const err = confirmForm.querySelector('[data-confirm-publish-error]');
      if (err) {
        err.textContent = '';
        err.classList.remove('d-block');
      }
    }
    const pubReconcileForm = target.closest('form[data-reconcile-publish-form]');
    if (pubReconcileForm && target.matches('[data-pub-decision]')) {
      const row = target.closest('[data-pub-row]');
      if (row) syncReconcilePublishRow(row);
      const err = pubReconcileForm.querySelector('[data-reconcile-publish-error]');
      if (err) {
        err.textContent = '';
        err.classList.remove('d-block');
      }
    }
    const region = target.closest(refreshSelector);
    if (region && target.closest('form')) editedRegions.add(region);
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

  const validateReconcilePublishForm = (form, reveal = false) => {
    const err = form.querySelector('[data-reconcile-publish-error]');
    let chosen = 0;
    let ok = true;
    for (const row of form.querySelectorAll('[data-pub-row]')) {
      syncReconcilePublishRow(row);
      const decisionEl = row.querySelector('[data-pub-decision]');
      const productEl = row.querySelector('[data-pub-product]');
      const reasonEl = row.querySelector('[data-pub-reason]');
      const evidenceEl = row.querySelector('[data-pub-evidence]');
      if (!decisionEl || !productEl || !reasonEl || !evidenceEl) continue;
      const decision = decisionEl.value;
      if (!decision) continue;
      chosen += 1;
      if (!evidenceEl.value.trim()) {
        evidenceEl.setCustomValidity('请填写核验依据。');
        ok = false;
      }
      if (decision === 'published' && !productEl.value.trim()) {
        productEl.setCustomValidity('确认为已上架时请填写实际抖店商品 ID。');
        ok = false;
      }
      if ((decision === 'failed' || decision === 'failed_retryable') && !reasonEl.value.trim()) {
        reasonEl.setCustomValidity('确认为失败时请填写未上架原因。');
        ok = false;
      }
    }
    if (chosen === 0) {
      const targetErr = ensureErrorEl(form, '[data-reconcile-publish-error]', 'data-reconcile-publish-error');
      targetErr.textContent = '请至少为一件待核实商品选择对账结论并填写核验依据。';
      targetErr.classList.add('d-block');
      if (reveal) revealErrorEl(targetErr);
      return false;
    }
    if (err) {
      err.textContent = '';
      err.classList.remove('d-block');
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
    const pubReconcileForm = target.closest('form[data-reconcile-publish-form]');
    if (pubReconcileForm && target.matches('[data-pub-product], [data-pub-reason], [data-pub-evidence]')) {
      const row = target.closest('[data-pub-row]');
      if (row) syncReconcilePublishRow(row);
    }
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
    if (form.matches('[data-create-job-form], [data-continue-job-form]')) {
      const gate = form.querySelector('[data-create-gate], [data-continue-gate]');
      if (gate && !gate.hidden) {
        event.preventDefault();
        return;
      }
      if (!syncTargetShopValidation(form, true)) {
        event.preventDefault();
        return;
      }
      if (form.matches('[data-create-job-form]')) validateSalesRange(form);
    }
    if (form.matches('[data-confirm-publish-form]')) {
      const boxes = [...form.querySelectorAll('input[name="approved_item"]')];
      const err = form.querySelector('[data-confirm-publish-error]');
      if (boxes.length > 0 && !boxes.some(box => box.checked)) {
        const targetErr = ensureErrorEl(form, '[data-confirm-publish-error]', 'data-confirm-publish-error');
        targetErr.textContent = '请至少勾选一件要上架的草稿商品。';
        targetErr.classList.add('d-block');
        revealErrorEl(targetErr);
        event.preventDefault();
        return;
      }
      if (err) {
        err.textContent = '';
        err.classList.remove('d-block');
      }
    }
    if (form.matches('[data-reconcile-publish-form]') && !validateReconcilePublishForm(form, true)) {
      form.reportValidity();
      event.preventDefault();
      return;
    }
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
    syncReconcilePublishForms();
    if (!event.persisted) return;
    document.querySelectorAll('form[data-submit-lock] button[type="submit"]').forEach((btn) => {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    });
    syncStepForms();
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
    for (const shop of status?.shops ?? []) {
      for (const box of document.querySelectorAll('[data-browser-auth-box]')) {
        const shopBadge = box.querySelector(`[data-browser-auth-shop="${CSS.escape(shop.shopId)}"]`);
        const shopReason = box.querySelector(`[data-browser-auth-shop-reason="${CSS.escape(shop.shopId)}"]`);
        if (shopBadge) {
          shopBadge.dataset.shopConnected = String(shop.browserConnected);
          shopBadge.dataset.shopLoggedIn = String(shop.loggedIn);
          shopBadge.textContent = shop.browserConnected ? (shop.loggedIn ? '已登录' : '未登录') : '未启动';
          shopBadge.className = `badge text-bg-${shop.loggedIn && shop.browserConnected ? 'success' : 'warning'}`;
        }
        if (shopReason) shopReason.textContent = shop.reason || '';
      }
    }
  };

  const copyTextToClipboard = async (text) => {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fallback below for non-secure origins or collapsed controls.
      }
    }
    const probe = document.createElement('textarea');
    probe.value = text;
    probe.setAttribute('readonly', '');
    probe.style.position = 'fixed';
    probe.style.left = '-9999px';
    document.body.appendChild(probe);
    probe.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    } finally {
      probe.remove();
    }
    return ok;
  };

  document.addEventListener('click', async (event) => {
    const copyBtn = event.target instanceof Element ? event.target.closest('[data-copy-target]') : null;
    if (copyBtn instanceof HTMLButtonElement) {
      const targetId = copyBtn.dataset.copyTarget;
      const sourceEl = targetId ? document.getElementById(targetId) : null;
      const text = sourceEl && 'value' in sourceEl ? String(sourceEl.value) : '';
      const feedback = copyBtn.parentElement?.querySelector('[data-copy-feedback]');
      if (!text) return;
      const ok = await copyTextToClipboard(text);
      if (feedback) {
        feedback.textContent = ok ? '已复制' : '复制失败，请手动选中复制';
        setTimeout(() => {
          feedback.textContent = '';
        }, 2000);
      }
      return;
    }
    const checkLoginBtn = event.target instanceof Element ? event.target.closest('[data-check-login]') : null;
    if (checkLoginBtn) {
      checkLoginBtn.closest('dialog')?.close();
      authBox?.querySelector('[data-refresh-browser-auth]')?.focus();
      return;
    }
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
      syncStepForms();
      box?.querySelector('[data-browser-auth-error]')?.remove();
    } catch (error) {
      if (box) box.dataset.browserConnected = 'false';
      syncStepForms();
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

  function setExpanded(button, expanded) {
    button.setAttribute('aria-expanded', String(expanded));
    button.textContent = expanded ? '收起详情' : '展开详情';
    const row = button.closest('tr');
    row.nextElementSibling.hidden = row.hidden || !expanded;
  }

  function filterProducts(records, requestedPage = 1) {
    const search = records.querySelector('#product-search');
    if (!search) return;
    const query = search.value.trim().toLowerCase();
    const status = records.querySelector('#product-status').value;
    const size = Number(records.querySelector('.product-list').dataset.pageSize);
    const pager = records.querySelector('.product-pages');
    const rows = Array.from(records.querySelectorAll('[data-product-status]'));
    const matches = rows.filter(row => (!status || row.dataset.productStatus === status) &&
      row.dataset.productSearch.toLowerCase().includes(query));
    const pages = Math.max(1, Math.ceil(matches.length / size));
    const page = Math.max(1, Math.min(pages, requestedPage));
    const visible = new Set(matches.slice((page - 1) * size, page * size));
    for (const row of rows) {
      row.hidden = !visible.has(row);
      row.nextElementSibling.hidden = row.hidden || !row.querySelector('[aria-expanded="true"]');
    }
    pager.dataset.page = String(page);
    pager.hidden = pages <= 1;
    pager.querySelector('[role="status"]').textContent = `第 ${page} / ${pages} 页 · 共 ${matches.length} 件`;
    pager.querySelector('#products-prev').disabled = page === 1;
    pager.querySelector('#products-next').disabled = page === pages;
    records.querySelector('#no-products').hidden = matches.length > 0;
  }

  const records = document.querySelector('.detail-records');
  records?.addEventListener('click', event => {
    const pageButton = event.target.closest('.product-pages button');
    if (pageButton) {
      const page = Number(pageButton.closest('nav').dataset.page);
      filterProducts(records, page + (pageButton.id === 'products-next' ? 1 : -1));
      const table = records.querySelector('.product-list .table-responsive');
      table.focus({ preventScroll: true });
      table.scrollIntoView({ block: 'start' });
      return;
    }
    const row = event.target.closest('[data-product-status]');
    if (!row || event.target.closest('a') || window.getSelection()?.toString()) return;
    const button = row.querySelector('[data-product-toggle]');
    setExpanded(button, button.getAttribute('aria-expanded') !== 'true');
  });
  records?.addEventListener('input', event => {
    if (event.target.matches('#product-search, #product-status')) filterProducts(records);
  });

  function transferRecordState(next) {
    const openProducts = new Set(Array.from(records.querySelectorAll('[data-product-toggle][aria-expanded="true"]'),
      button => button.id));
    for (const button of next.querySelectorAll('[data-product-toggle]')) {
      if (openProducts.has(button.id)) setExpanded(button, true);
    }
    const expanded = new Set(Array.from(records.querySelectorAll('details[open][data-record-key]'),
      detail => detail.dataset.recordKey));
    for (const detail of next.querySelectorAll('details[data-record-key]')) {
      detail.open = expanded.has(detail.dataset.recordKey);
    }
    for (const control of records.querySelectorAll('#product-search, #product-status')) {
      const replacement = next.querySelector(`#${control.id}`);
      if (!replacement) continue;
      if (control instanceof HTMLSelectElement && control.value &&
          !Array.from(replacement.options).some(option => option.value === control.value)) {
        replacement.add(new Option(control.value, control.value));
      }
      replacement.value = control.value;
    }
    filterProducts(next, Number(records.querySelector('.product-pages')?.dataset.page ?? 1));
  }

  // POST responses can contain validation errors and unsaved form values.
  const canRefresh = /^\/dashboard\/?$|^\/dashboard\/jobs\/[^/]+\/?$/.test(window.location.pathname);
  if (!canRefresh || !document.querySelector(refreshSelector)) return;

  const available = (region) => !editedRegions.has(region) &&
    (!region.contains(document.activeElement) || (region === records &&
      document.activeElement.matches('[data-product-toggle], details[data-record-key] > summary, .table-responsive'))) &&
    !region.querySelector('details[open]:not([data-record-key]), dialog[open], [aria-busy="true"]');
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
        if (!current?.isConnected || !available(current)) continue;
        if (current === records) transferRecordState(next);
        if (current.innerHTML !== next.innerHTML) {
          const focusId = current.contains(document.activeElement) ? document.activeElement.id : '';
          const focusKey = current === records && document.activeElement.closest('details')?.dataset.recordKey;
          const focusTable = current === records && document.activeElement.closest('.table-responsive')?.ariaLabel;
          const scrollLeft = new Map(Array.from(current.querySelectorAll('.table-responsive'), node => [node.ariaLabel, node.scrollLeft]));
          current.replaceChildren(...next.childNodes);
          current.querySelectorAll('.table-responsive').forEach(node => {
            node.scrollLeft = scrollLeft.get(node.ariaLabel) ?? 0;
          });
          if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
          else if (focusKey) current.querySelector(`details[data-record-key="${CSS.escape(focusKey)}"] > summary`)?.focus({ preventScroll: true });
          else if (focusTable) current.querySelector(`[aria-label="${CSS.escape(focusTable)}"]`)?.focus({ preventScroll: true });
          syncStepForms(current);
          syncReconcilePublishForms(current);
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

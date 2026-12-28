import { icons } from './icons.js';
import {
  getLunchPresetOptions,
  applyLunchPreset,
  detectLunchPreset,
  formatMinutesToChineseDuration,
  buildCustomLunchWindowForMinutes,
} from '../core/calc.js';
import { getIsoWeekday, parseTimeToMinutes } from '../core/date.js';
import {
  blobToJpegDataUrl,
  createJpegShareFileSync,
  prepareShareableJpegFile,
  sendPhotoToFriend,
  savePhotoToDevice,
  hasNativePhotoSaver,
  ensureJpegFilename,
  getPhotoShareUiGuidance,
  getPhotoSavePathLabel,
} from '../core/media-share.js';

const WEEKDAY_NAMES_SHORT = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const WEEKDAY_NAMES_FULL = ['', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

/**
 * Escapes HTML special characters to prevent XSS in template strings.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDuration(minutes = 0) {
  return [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

export function formatChineseWeekday(dateStr, full = false) {
  try {
    const wd = getIsoWeekday(dateStr);
    return full ? WEEKDAY_NAMES_FULL[wd] || '' : WEEKDAY_NAMES_SHORT[wd] || '';
  } catch {
    return '';
  }
}

/**
 * Converts internal candidate source codes into plain Chinese labels (zero technical jargon).
 */
export function formatCandidateSourcesLabel(sources = [], options = {}) {
  const list = Array.isArray(sources) ? sources.map((s) => String(s).toUpperCase()) : [];
  const isSecondary = Boolean(options?.isSecondary);
  const hasWatermarkMeta = list.includes('PHOTO_META');
  const hasWatermarkText = list.includes('OCR');
  const hasExif = list.includes('EXIF');

  if ((hasWatermarkMeta || hasWatermarkText) && hasExif) {
    return '水印 + 照片时间';
  }
  if (hasWatermarkMeta) {
    return '水印记录';
  }
  if (hasWatermarkText) {
    return '水印识别';
  }
  if (hasExif) {
    return isSecondary ? '照片拍摄时间（备选）' : '照片拍摄时间';
  }
  if (list.includes('FILENAME')) {
    return '文件名时间';
  }
  return '本地识别';
}

/**
 * Formats integer minutes concisely in Chinese ('X小时Y分', '4小时', '45分', '0小时')
 * for badges, calendar cells, and cards.
 */
export function formatMinutesBrief(mins) {
  return formatMinutesToChineseDuration(mins);
}

/**
 * Formats bytes into human-readable string (B / KB / MB).
 */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Formats bytes specifically in MB with 2 decimals (e.g., '0.00 MB').
 */
export function formatMegabytes(bytes) {
  const safe = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

let toastContainerEl = null;
let activeToastEl = null;
let toastHoldTimerId = null;
let toastRemoveTimerId = null;
let lastTriggerOriginX = null;

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (typeof ev.clientX === 'number' && window.innerWidth > 0) {
        const pct = Math.max(15, Math.min(85, Math.round((ev.clientX / window.innerWidth) * 100)));
        lastTriggerOriginX = `${pct}%`;
      }
    },
    { passive: true, capture: true },
  );
}

const TOAST_FADE_MS = 240;

function clearToastTimers() {
  if (toastHoldTimerId !== null) {
    window.clearTimeout(toastHoldTimerId);
    toastHoldTimerId = null;
  }
  if (toastRemoveTimerId !== null) {
    window.clearTimeout(toastRemoveTimerId);
    toastRemoveTimerId = null;
  }
}

function ensureToastContainer() {
  if (toastContainerEl && document.body.contains(toastContainerEl)) {
    return toastContainerEl;
  }
  toastContainerEl = document.querySelector('.toast-container');
  if (!toastContainerEl) {
    toastContainerEl = document.createElement('div');
    toastContainerEl.className = 'toast-container';
    toastContainerEl.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastContainerEl);
  }
  return toastContainerEl;
}

/**
 * Displays a single non-stacking toast notification that gently fades out over time.
 * Re-triggering `showToast` or tapping the toast immediately re-shows it at full opacity
 * and restarts the slow fade-out timer (never floods the screen on repeated clicks).
 */
export function showToast(msg, type = 'info', durationMs = 2400) {
  const container = ensureToastContainer();
  const safeHoldMs = Math.max(900, Number.isFinite(durationMs) ? durationMs : 2400);

  clearToastTimers();

  const scheduleSlowFade = (el) => {
    clearToastTimers();
    toastHoldTimerId = window.setTimeout(() => {
      if (activeToastEl !== el) return;
      el.classList.add('toast-leaving');
      toastRemoveTimerId = window.setTimeout(() => {
        if (activeToastEl === el) {
          el.remove();
          activeToastEl = null;
        }
        toastRemoveTimerId = null;
      }, TOAST_FADE_MS);
      toastHoldTimerId = null;
    }, safeHoldMs);
  };

  if (!activeToastEl || !container.contains(activeToastEl)) {
    container.innerHTML = '';
    activeToastEl = document.createElement('div');
    activeToastEl.dataset.testid = 'app-toast';
    activeToastEl.addEventListener('click', () => {
      if (!activeToastEl) return;
      // Clicking the fading toast brings it back to full opacity and restarts the slow fade
      activeToastEl.classList.remove('toast-leaving');
      activeToastEl.classList.remove('toast-replay');
      void activeToastEl.offsetWidth;
      activeToastEl.classList.add('toast-replay');
      scheduleSlowFade(activeToastEl);
    });
    container.appendChild(activeToastEl);
  }

  activeToastEl.className = `toast toast-${type}`;
  activeToastEl.textContent = String(msg ?? '');
  // Force clean replay of entrance/full opacity when re-triggered
  void activeToastEl.offsetWidth;
  activeToastEl.classList.add('toast-replay');

  scheduleSlowFade(activeToastEl);
  return activeToastEl;
}

/**
 * Reliably toggles element visibility even when CSS classes set display:flex/grid.
 */
export function setVisible(el, visible) {
  if (!el) return;
  el.hidden = !visible;
  el.style.display = visible ? '' : 'none';
}

/**
 * Opens a centered confirmation modal dialog. Resolves true on confirm, false on cancel.
 */
export function openConfirmDialog({
  title = '请确认',
  message = '',
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    modal.innerHTML = `
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(message)}</p>
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary" data-action="cancel">${escapeHtml(cancelText)}</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm">${escapeHtml(confirmText)}</button>
      </div>
    `;

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      resolve(result);
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        finish(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        finish(false);
      }
    });

    modal.querySelector('[data-action="cancel"]').addEventListener('click', () => finish(false));
    modal.querySelector('[data-action="confirm"]').addEventListener('click', () => finish(true));
  });
}

/**
 * Opens a modal with custom choice buttons (e.g. 2-choice clock-out dialog).
 * Resolves to the chosen choice.value, or null if dismissed.
 */
export function openChoiceDialog({
  title = '请选择',
  message = '',
  choices = [],
  cancelText = '取消',
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const titleEl = document.createElement('h3');
    titleEl.textContent = title;
    modal.appendChild(titleEl);

    if (message) {
      const msgEl = document.createElement('p');
      msgEl.textContent = message;
      modal.appendChild(msgEl);
    }

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.flexDirection = 'column';
    actions.style.gap = '8px';

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      resolve(value);
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        finish(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);

    for (const choice of choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const variant = choice.danger
        ? 'btn-danger'
        : choice.primary
          ? 'btn-primary'
          : 'btn-secondary';
      btn.className = `btn ${variant} btn-block`;
      btn.textContent = choice.label;
      if (choice.dataTestId) {
        btn.dataset.testid = choice.dataTestId;
      }
      btn.addEventListener('click', () => finish(choice.value));
      actions.appendChild(btn);
    }

    if (cancelText) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-block';
      cancelBtn.textContent = cancelText;
      cancelBtn.addEventListener('click', () => finish(null));
      actions.appendChild(cancelBtn);
    }

    modal.appendChild(actions);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        finish(null);
      }
    });
  });
}

/**
 * Opens a bottom/full-height sheet drawer.
 * Returns { backdropEl, sheetEl, bodyEl, footerEl, close() }.
 */
export function openSheet({ title = '', bodyEl = null, footerEl = null, onClose = null, beforeClose = null } = {}) {
  const backdropEl = document.createElement('div');
  backdropEl.className = 'sheet-backdrop';

  const sheetEl = document.createElement('div');
  sheetEl.className = 'sheet';
  if (lastTriggerOriginX) {
    sheetEl.style.setProperty('--sheet-origin-x', lastTriggerOriginX);
  }
  sheetEl.setAttribute('role', 'dialog');
  sheetEl.setAttribute('aria-modal', 'true');

  const headerEl = document.createElement('div');
  headerEl.className = 'sheet-header';

  const titleEl = document.createElement('h2');
  titleEl.className = 'sheet-title';
  titleEl.textContent = title;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost btn-sm sheet-close-btn';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.innerHTML = icons.close;

  headerEl.appendChild(titleEl);
  headerEl.appendChild(closeBtn);
  sheetEl.appendChild(headerEl);

  const bodyWrapper = document.createElement('div');
  bodyWrapper.className = 'sheet-body';
  if (bodyEl) {
    bodyWrapper.appendChild(bodyEl);
  }
  sheetEl.appendChild(bodyWrapper);

  let footerWrapper = null;
  if (footerEl) {
    footerWrapper = document.createElement('div');
    footerWrapper.className = 'sheet-footer';
    footerWrapper.appendChild(footerEl);
    sheetEl.appendChild(footerWrapper);
  }

  backdropEl.appendChild(sheetEl);
  document.body.appendChild(backdropEl);

  let closed = false;
  let confirmingClose = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeyDown);
    backdropEl.remove();
    if (typeof onClose === 'function') {
      try {
        onClose();
      } catch (err) {
        console.error(err);
      }
    }
  };

  const requestUserClose = async () => {
    if (closed || confirmingClose) return;
    if (typeof beforeClose === 'function') {
      confirmingClose = true;
      try {
        const allow = await beforeClose();
        if (allow === false) {
          return;
        }
      } finally {
        confirmingClose = false;
      }
    }
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (backdropEl.inert) return;
      backdropEl.inert = true;
      sheetEl.animate([{ transform: 'none' }, { transform: 'translateY(42px) scale(.98)' }], 225);
      await backdropEl.animate([{ opacity: 1 }, { opacity: 0 }], 225).finished.catch(() => {});
    }
    close();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape' && !document.querySelector('.modal-backdrop') &&
        Array.from(document.querySelectorAll('.sheet-backdrop')).at(-1) === backdropEl) {
      requestUserClose();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  closeBtn.addEventListener('click', requestUserClose);
  backdropEl.addEventListener('click', (ev) => {
    if (ev.target === backdropEl) {
      requestUserClose();
    }
  });

  return {
    backdropEl,
    sheetEl,
    bodyEl: bodyWrapper,
    footerEl: footerWrapper,
    setTitle(nextTitle) {
      titleEl.textContent = nextTitle;
    },
    close,
  };
}

function formatShortHourPoint(hhmm) {
  if (typeof hhmm !== 'string' || !hhmm.includes(':')) return String(hhmm || '');
  const [hStr, mStr] = hhmm.split(':');
  const h = Number.parseInt(hStr, 10);
  const m = Number.parseInt(mStr, 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  return m === 0 ? String(h) : `${h}:${mStr}`;
}

function getLunchWindowDurationMinutes(snapshot) {
  if (!snapshot || !snapshot.lunchEnabled) return 0;
  const s = parseTimeToMinutes(snapshot.lunchStart);
  const e = parseTimeToMinutes(snapshot.lunchEnd);
  if (s === null || e === null || s === e) return 0;
  return e > s ? e - s : e + 1440 - s;
}

/**
 * Renders the 1-row lunch preset capsule bar (and optional custom time/minutes pickers).
 * Changing a preset only emits a new ruleSnapshot via onChange; never mutates global settings.
 */
export function renderLunchPresetBar({
  ruleSnapshot,
  baseLunchStart = '12:00',
  onChange,
  compact = false,
  allowCustom = !compact,
  forceCustomOpen = false,
  showCustomMinutes = false,
  shiftSegments = [],
  labelText = '午休：',
} = {}) {
  const container = document.createElement('div');
  container.className = compact ? 'lunch-bar lunch-bar-compact' : 'lunch-bar';

  let currentSnapshot = ruleSnapshot;
  let customOpen =
    Boolean(forceCustomOpen) || detectLunchPreset(currentSnapshot, baseLunchStart) === 'custom';

  const renderInner = () => {
    container.innerHTML = '';
    const activeKey = customOpen ? 'custom' : detectLunchPreset(currentSnapshot, baseLunchStart);
    const options = getLunchPresetOptions(baseLunchStart);

    if (labelText) {
      const labelSpan = document.createElement('span');
      labelSpan.className = 'lunch-bar-label';
      labelSpan.textContent = labelText.replace(/[：:]\s*$/, '');
      container.appendChild(labelSpan);
    }

    const row = document.createElement('div');
    row.className = 'pill-group';

    for (const opt of options) {
      if (opt.key === 'custom' && !allowCustom) {
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pill${activeKey === opt.key ? ' active' : ''}`;
      btn.dataset.lunchPreset = opt.key;
      if (compact) {
        if (opt.key === 'none') {
          btn.textContent = '不扣';
        } else if (opt.key === 'custom') {
          btn.textContent = '自定义';
        } else {
          const shortRange = `${formatShortHourPoint(opt.lunchStart)}-${formatShortHourPoint(opt.lunchEnd)}`;
          btn.textContent = `${opt.key}(${shortRange})`;
        }
      } else {
        btn.textContent = opt.label;
      }

      btn.addEventListener('click', () => {
        if (opt.key === 'custom') {
          customOpen = true;
          const next = applyLunchPreset(
            currentSnapshot,
            {
              preset: 'custom',
              lunchStart: currentSnapshot.lunchStart || baseLunchStart,
              lunchEnd: currentSnapshot.lunchEnd || '13:00',
            },
            baseLunchStart,
          );
          currentSnapshot = next;
          renderInner();
          if (typeof onChange === 'function') {
            onChange(next, 'custom');
          }
          return;
        }
        customOpen = false;
        const next = applyLunchPreset(currentSnapshot, opt.key, baseLunchStart);
        currentSnapshot = next;
        renderInner();
        if (typeof onChange === 'function') {
          onChange(next, opt.key);
        }
      });

      row.appendChild(btn);
    }

    container.appendChild(row);

    if (allowCustom && activeKey === 'custom') {
      const customWrap = document.createElement('div');
      customWrap.style.display = 'flex';
      customWrap.style.flexDirection = 'column';
      customWrap.style.gap = '8px';
      customWrap.style.marginTop = '4px';
      customWrap.dataset.testid = 'lunch-custom-editor';

      const customRow = document.createElement('div');
      customRow.style.display = 'flex';
      customRow.style.alignItems = 'center';
      customRow.style.gap = '8px';

      const startInput = document.createElement('input');
      startInput.type = 'time';
      startInput.className = 'input';
      startInput.style.minHeight = '44px';
      startInput.value = currentSnapshot.lunchStart;
      startInput.setAttribute('aria-label', '午休开始时间');
      startInput.dataset.testid = 'lunch-custom-start';

      const sep = document.createElement('span');
      sep.textContent = '至';

      const endInput = document.createElement('input');
      endInput.type = 'time';
      endInput.className = 'input';
      endInput.style.minHeight = '44px';
      endInput.value = currentSnapshot.lunchEnd;
      endInput.setAttribute('aria-label', '午休结束时间');
      endInput.dataset.testid = 'lunch-custom-end';

      const applyCustomRange = () => {
        const s = startInput.value;
        const e = endInput.value;
        if (parseTimeToMinutes(s) === null || parseTimeToMinutes(e) === null) {
          return;
        }
        const next = applyLunchPreset(
          currentSnapshot,
          { preset: 'custom', lunchStart: s, lunchEnd: e },
          baseLunchStart,
        );
        currentSnapshot = next;
        if (typeof onChange === 'function') {
          onChange(next, 'custom');
        }
      };

      startInput.addEventListener('change', applyCustomRange);
      endInput.addEventListener('change', applyCustomRange);

      customRow.appendChild(startInput);
      customRow.appendChild(sep);
      customRow.appendChild(endInput);
      customWrap.appendChild(customRow);

      if (showCustomMinutes) {
        const minsRow = document.createElement('div');
        minsRow.style.display = 'flex';
        minsRow.style.alignItems = 'center';
        minsRow.style.gap = '8px';

        const minsLabel = document.createElement('span');
        minsLabel.style.fontSize = '12.5px';
        minsLabel.style.color = 'var(--ink-muted)';
        minsLabel.textContent = '或扣除分钟：';

        const minsInput = document.createElement('input');
        minsInput.type = 'number';
        minsInput.className = 'input';
        minsInput.style.maxWidth = '96px';
        minsInput.style.minHeight = '44px';
        minsInput.min = '0';
        minsInput.max = '1439';
        minsInput.step = '5';
        minsInput.value = String(getLunchWindowDurationMinutes(currentSnapshot));
        minsInput.setAttribute('aria-label', '自定义午休扣除分钟数');
        minsInput.dataset.testid = 'lunch-custom-minutes';

        const unitSpan = document.createElement('span');
        unitSpan.style.fontSize = '12.5px';
        unitSpan.style.color = 'var(--ink-muted)';
        unitSpan.textContent = '分钟';

        const applyMinsBtn = document.createElement('button');
        applyMinsBtn.type = 'button';
        applyMinsBtn.className = 'btn btn-secondary btn-sm';
        applyMinsBtn.style.minHeight = '44px';
        applyMinsBtn.dataset.testid = 'btn-apply-custom-lunch-minutes';
        applyMinsBtn.textContent = '应用';

        const applyCustomMins = () => {
          const rawVal = Number.parseInt(minsInput.value, 10);
          if (!Number.isSafeInteger(rawVal) || rawVal < 0 || rawVal >= 1440) {
            showToast('扣除分钟数需为 0 至 1439 的整数', 'warning');
            return;
          }
          const win = buildCustomLunchWindowForMinutes(rawVal, {
            baseLunchStart,
            shiftSegments,
          });
          const next = win.lunchEnabled
            ? applyLunchPreset(
                currentSnapshot,
                { preset: 'custom', lunchStart: win.lunchStart, lunchEnd: win.lunchEnd },
                baseLunchStart,
              )
            : applyLunchPreset(currentSnapshot, 'none', baseLunchStart);
          currentSnapshot = next;
          startInput.value = next.lunchStart;
          endInput.value = next.lunchEnd;
          if (typeof onChange === 'function') {
            onChange(next, win.lunchEnabled ? 'custom' : 'none');
          }
        };

        minsInput.addEventListener('change', applyCustomMins);
        applyMinsBtn.addEventListener('click', applyCustomMins);

        minsRow.appendChild(minsLabel);
        minsRow.appendChild(minsInput);
        minsRow.appendChild(unitSpan);
        minsRow.appendChild(applyMinsBtn);
        customWrap.appendChild(minsRow);
      }

      container.appendChild(customWrap);
    }
  };

  renderInner();

  return {
    el: container,
    update(nextSnapshot) {
      currentSnapshot = nextSnapshot;
      customOpen =
        Boolean(forceCustomOpen) || detectLunchPreset(currentSnapshot, baseLunchStart) === 'custom';
      renderInner();
    },
  };
}

/**
 * Triggers a local file download without any network call.
 */
export function downloadTextFile(content, filename, mime = 'text/plain;charset=utf-8') {
  const fileBlob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(fileBlob);
  const a = document.createElement('a');
  a.href = url;
  a.setAttribute('download', filename);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
  window.setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 60000);
}

/**
 * Opens a compact modal dialog prompting for a short password / passcode (e.g. hidden settings entry).
 * Returns entered string (trimmed) or null if cancelled.
 */
export function openPasswordPromptDialog({
  title = '请输入密码',
  message = '',
  placeholder = '请输入密码',
  confirmText = '确认',
  cancelText = '取消',
  inputTestId = 'hidden-entry-password-input',
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
      <h3>${escapeHtml(title)}</h3>
      ${message ? `<p>${escapeHtml(message)}</p>` : ''}
      <input type="password" inputmode="numeric" autocomplete="off" class="input" placeholder="${escapeHtml(placeholder)}" data-testid="${escapeHtml(inputTestId)}" />
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary" data-action="cancel">${escapeHtml(cancelText)}</button>
        <button type="button" class="btn btn-primary" data-action="confirm" data-testid="btn-password-confirm">${escapeHtml(confirmText)}</button>
      </div>
    `;

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const inputEl = modal.querySelector(`[data-testid="${inputTestId}"]`);

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      resolve(val);
    };

    const submit = () => {
      finish(String(inputEl?.value ?? '').trim());
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') finish(null);
      if (ev.key === 'Enter') submit();
    };
    document.addEventListener('keydown', onKeyDown);

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) finish(null);
    });
    modal.querySelector('[data-action="cancel"]').addEventListener('click', () => finish(null));
    modal.querySelector('[data-action="confirm"]').addEventListener('click', submit);
    window.setTimeout(() => inputEl?.focus?.(), 30);
  });
}

/**
 * Opens a full-viewport photo lightbox rendering an unobstructed `<img>` with
 * `data:image/jpeg;base64,...` (natural aspect ratio, centered fit), supporting:
 * - Pinch-to-zoom, double-tap / double-click zoom toggle, drag-to-pan, wheel zoom, and +/- buttons
 * - Min scale = 1 (fit screen), Max scale >= 1:1 original pixel size (min 3x)
 * - Repeatable 「发送给朋友 / 分享图片」 button with identical standard effect on every click
 */
export function openPhotoViewer({
  url = null,
  blob = null,
  filename = null,
  width = 0,
  height = 0,
  byteSize = 0,
  title = '照片预览',
  subtitle = '',
  highlightNotice = '',
  onEdit = null,
  onDelete = null,
} = {}) {
  let closed = false;
  let sending = false;
  let saving = false;
  const shareFilename = ensureJpegFilename(filename || 'work_photo.jpg');
  let currentBlob = blob || null;
  let preparedJpegFile = currentBlob ? createJpegShareFileSync(currentBlob, shareFilename) : null;
  const hasPhotoSource = Boolean(currentBlob || url);
  const nativeSaverAvailable = hasNativePhotoSaver();
  const guidance = getPhotoShareUiGuidance();

  // Zoom & pan state (scale=1 fits screen cleanly; maxScale >= original natural pixels)
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let naturalW = width || 0;
  let naturalH = height || 0;
  let imgEl = null;

  const backdrop = document.createElement('div');
  backdrop.className = 'photo-lightbox-backdrop';
  backdrop.dataset.testid = 'photo-viewer-modal';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  const initialBytes = byteSize || currentBlob?.size || 0;
  const initialSpecParts = [];
  if (width > 0 && height > 0) initialSpecParts.push(`${width}×${height}`);
  if (initialBytes > 0) initialSpecParts.push(formatBytes(initialBytes));

  backdrop.innerHTML = `
    <div class="photo-lightbox-stage" data-role="photo-viewer-stage" data-testid="photo-viewer-stage">
      ${
        hasPhotoSource
          ? '<div class="photo-placeholder photo-lightbox-placeholder">正在加载…</div>'
          : '<div class="photo-placeholder photo-lightbox-placeholder">照片不可用</div>'
      }
    </div>
    <div class="photo-lightbox-bottom">
      ${
        hasPhotoSource
          ? `
            <div class="photo-lightbox-actions">
              <button type="button" class="btn btn-primary btn-sm" data-action="share" data-testid="photo-viewer-share-btn">${escapeHtml(guidance.shareButtonLabel || '分享图片')}</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="download" data-testid="photo-viewer-download-btn">${escapeHtml(guidance.downloadButtonLabel || '保存到相册')}</button>
              ${onEdit ? '<button type="button" class="btn btn-secondary btn-sm" data-action="edit" data-testid="photo-viewer-edit-btn">编辑信息</button>' : ''}
              ${onDelete ? '<button type="button" class="btn btn-danger btn-sm" data-action="delete">删除</button>' : ''}
            </div>
            <div class="photo-lightbox-path-hint" data-testid="photo-viewer-save-path">当前保存路径：${escapeHtml(getPhotoSavePathLabel())}</div>
          `
          : `
            <div class="photo-lightbox-actions">
              ${onEdit ? '<button type="button" class="btn btn-secondary btn-sm" data-action="edit" data-testid="photo-viewer-edit-btn">编辑信息</button>' : ''}
              ${onDelete ? '<button type="button" class="btn btn-danger btn-sm" data-action="delete">删除</button>' : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-action="close-bottom">关闭</button>
            </div>
          `
      }
    </div>
  `;

  document.body.appendChild(backdrop);

  const stageEl = backdrop.querySelector('[data-role="photo-viewer-stage"]');

  const getMaxScale = () => {
    if (!imgEl || !stageEl) return 4;
    const baseW = imgEl.offsetWidth || stageEl.clientWidth || 1;
    const baseH = imgEl.offsetHeight || stageEl.clientHeight || 1;
    const ratioW = naturalW > 0 ? naturalW / baseW : 1;
    const ratioH = naturalH > 0 ? naturalH / baseH : 1;
    return Math.max(3, Math.ceil(Math.max(ratioW, ratioH) * 10) / 10);
  };

  const clampPan = () => {
    if (!imgEl || !stageEl || scale <= 1.001) {
      tx = 0;
      ty = 0;
      return;
    }
    const baseW = imgEl.offsetWidth || stageEl.clientWidth || 1;
    const baseH = imgEl.offsetHeight || stageEl.clientHeight || 1;
    const stageW = stageEl.clientWidth || 1;
    const stageH = stageEl.clientHeight || 1;
    const maxTx = Math.max(0, (baseW * scale - stageW) / 2);
    const maxTy = Math.max(0, (baseH * scale - stageH) / 2);
    tx = Math.max(-maxTx, Math.min(maxTx, tx));
    ty = Math.max(-maxTy, Math.min(maxTy, ty));
  };

  const applyTransform = () => {
    if (!imgEl) return;
    const maxS = getMaxScale();
    scale = Math.max(1, Math.min(maxS, scale));
    clampPan();
    imgEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    imgEl.dataset.zoomScale = scale.toFixed(2);
    if (stageEl) {
      stageEl.classList.toggle('photo-lightbox-zoomed', scale > 1.01);
    }
  };

  const setZoomTo = (nextScale, focalClientX = null, focalClientY = null) => {
    if (!imgEl || !stageEl) return;
    const prevScale = scale;
    const maxS = getMaxScale();
    const clampedNext = Math.max(1, Math.min(maxS, nextScale));
    if (focalClientX !== null && focalClientY !== null && clampedNext > 1 && prevScale > 0) {
      const rect = stageEl.getBoundingClientRect();
      const offsetX = focalClientX - (rect.left + rect.width / 2);
      const offsetY = focalClientY - (rect.top + rect.height / 2);
      const ratio = clampedNext / prevScale;
      tx = offsetX - (offsetX - tx) * ratio;
      ty = offsetY - (offsetY - ty) * ratio;
    }
    scale = clampedNext;
    if (scale <= 1.01) {
      scale = 1;
      tx = 0;
      ty = 0;
    }
    applyTransform();
  };

  const toggleDoubleZoom = (clientX = null, clientY = null) => {
    if (scale > 1.05) {
      setZoomTo(1);
    } else {
      const maxS = getMaxScale();
      const target = Math.min(maxS, Math.max(2, maxS >= 2.5 ? 2.5 : maxS));
      setZoomTo(target, clientX, clientY);
    }
  };

  // Touch pinch-to-zoom, drag-to-pan, double-tap zoom, and single-tap to close
  let pinchStartDist = 0;
  let pinchStartScale = 1;
  let dragActive = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginTx = 0;
  let dragOriginTy = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchMoved = false;
  let touchPinched = false;
  let suppressClickUntil = 0;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let singleTapCloseTimer = null;

  const clearSingleTapTimer = () => {
    if (singleTapCloseTimer !== null) {
      window.clearTimeout(singleTapCloseTimer);
      singleTapCloseTimer = null;
    }
  };

  const scheduleSingleTapClose = () => {
    clearSingleTapTimer();
    singleTapCloseTimer = window.setTimeout(() => {
      singleTapCloseTimer = null;
      if (!closed) {
        close();
      }
    }, 220);
  };

  if (stageEl) {
    stageEl.addEventListener(
      'touchstart',
      (ev) => {
        if (ev.touches.length === 2) {
          if (!imgEl) return;
          ev.preventDefault();
          clearSingleTapTimer();
          dragActive = false;
          touchPinched = true;
          touchMoved = true;
          const dx = ev.touches[0].clientX - ev.touches[1].clientX;
          const dy = ev.touches[0].clientY - ev.touches[1].clientY;
          pinchStartDist = Math.hypot(dx, dy) || 1;
          pinchStartScale = scale;
        } else if (ev.touches.length === 1) {
          const touch = ev.touches[0];
          touchStartX = touch.clientX;
          touchStartY = touch.clientY;
          touchMoved = false;
          touchPinched = false;
          const now = Date.now();
          if (
            imgEl &&
            now - lastTapAt < 260 &&
            Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 36
          ) {
            ev.preventDefault();
            clearSingleTapTimer();
            lastTapAt = 0;
            suppressClickUntil = now + 450;
            toggleDoubleZoom(touch.clientX, touch.clientY);
            return;
          }
          lastTapAt = now;
          lastTapX = touch.clientX;
          lastTapY = touch.clientY;

          if (imgEl && scale > 1.01) {
            dragActive = true;
            dragStartX = touch.clientX;
            dragStartY = touch.clientY;
            dragOriginTx = tx;
            dragOriginTy = ty;
          }
        }
      },
      { passive: false },
    );

    stageEl.addEventListener(
      'touchmove',
      (ev) => {
        if (!imgEl) return;
        if (ev.touches.length === 2 && pinchStartDist > 0) {
          ev.preventDefault();
          touchMoved = true;
          touchPinched = true;
          const dx = ev.touches[0].clientX - ev.touches[1].clientX;
          const dy = ev.touches[0].clientY - ev.touches[1].clientY;
          const dist = Math.hypot(dx, dy);
          const midX = (ev.touches[0].clientX + ev.touches[1].clientX) / 2;
          const midY = (ev.touches[0].clientY + ev.touches[1].clientY) / 2;
          setZoomTo(pinchStartScale * (dist / pinchStartDist), midX, midY);
        } else if (ev.touches.length === 1) {
          const moveDist = Math.hypot(
            ev.touches[0].clientX - touchStartX,
            ev.touches[0].clientY - touchStartY,
          );
          if (moveDist > 8) {
            touchMoved = true;
          }
          if (dragActive && scale > 1.01) {
            ev.preventDefault();
            tx = dragOriginTx + (ev.touches[0].clientX - dragStartX);
            ty = dragOriginTy + (ev.touches[0].clientY - dragStartY);
            applyTransform();
          }
        }
      },
      { passive: false },
    );

    stageEl.addEventListener('touchend', (ev) => {
      if (ev.touches.length < 2) {
        pinchStartDist = 0;
      }
      if (ev.touches.length === 0) {
        dragActive = false;
        const wasCleanTap = !touchMoved && !touchPinched && Date.now() >= suppressClickUntil;
        if (wasCleanTap) {
          suppressClickUntil = Date.now() + 450;
          scheduleSingleTapClose();
        }
      }
    });

    // Desktop click to close (delayed slightly to allow dblclick zoom), drag-pan & wheel zoom
    stageEl.addEventListener('click', (ev) => {
      if (Date.now() < suppressClickUntil) return;
      if (dragMoved) {
        dragMoved = false;
        return;
      }
      ev.preventDefault();
      scheduleSingleTapClose();
    });

    stageEl.addEventListener('dblclick', (ev) => {
      if (!imgEl) return;
      ev.preventDefault();
      clearSingleTapTimer();
      suppressClickUntil = Date.now() + 300;
      toggleDoubleZoom(ev.clientX, ev.clientY);
    });

    stageEl.addEventListener('mousedown', (ev) => {
      dragMoved = false;
      if (!imgEl || scale <= 1.01 || ev.button !== 0) return;
      ev.preventDefault();
      dragActive = true;
      dragStartX = ev.clientX;
      dragStartY = ev.clientY;
      dragOriginTx = tx;
      dragOriginTy = ty;
    });

    stageEl.addEventListener(
      'wheel',
      (ev) => {
        if (!imgEl) return;
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.25 : 0.8;
        setZoomTo(scale * factor, ev.clientX, ev.clientY);
      },
      { passive: false },
    );
  }

  const onWindowMouseMove = (ev) => {
    if (!dragActive || !imgEl || scale <= 1.01) return;
    const dx = ev.clientX - dragStartX;
    const dy = ev.clientY - dragStartY;
    if (Math.hypot(dx, dy) > 6) {
      dragMoved = true;
    }
    tx = dragOriginTx + dx;
    ty = dragOriginTy + dy;
    applyTransform();
  };
  const onWindowMouseUp = () => {
    dragActive = false;
  };
  window.addEventListener('mousemove', onWindowMouseMove);
  window.addEventListener('mouseup', onWindowMouseUp);

  const renderDataUrlImage = (dataUrl) => {
    if (closed || !stageEl) return;
    if (!dataUrl) {
      stageEl.innerHTML = '<div class="photo-placeholder photo-lightbox-placeholder">照片不可用</div>';
      return;
    }
    const img = document.createElement('img');
    img.alt = title;
    img.className = 'photo-lightbox-img';
    img.dataset.testid = 'photo-viewer-img';
    img.dataset.zoomScale = '1.00';
    img.draggable = false;
    img.onload = () => {
      naturalW = img.naturalWidth || width;
      naturalH = img.naturalHeight || height;
      applyTransform();
    };
    img.src = dataUrl;
    imgEl = img;
    stageEl.innerHTML = '';
    stageEl.appendChild(img);
  };

  const cacheShareFile = (targetBlob) => {
    if (!targetBlob) return;
    currentBlob = targetBlob;
    if (!preparedJpegFile) {
      preparedJpegFile = createJpegShareFileSync(targetBlob, shareFilename);
    }
    prepareShareableJpegFile(targetBlob, shareFilename)
      .then((file) => {
        if (!closed && file) {
          preparedJpegFile = file;
        }
      })
      .catch(() => {});
  };

  if (hasPhotoSource) {
    if (typeof url === 'string' && /^data:image\/jpeg;base64,/i.test(url)) {
      renderDataUrlImage(url);
      if (currentBlob) {
        cacheShareFile(currentBlob);
      } else {
        fetch(url)
          .then((res) => res.blob())
          .then((fetchedBlob) => {
            if (!closed && fetchedBlob) {
              cacheShareFile(fetchedBlob);
            }
          })
          .catch(() => {});
      }
    } else if (currentBlob) {
      cacheShareFile(currentBlob);
      blobToJpegDataUrl(currentBlob)
        .then((dataUrl) => renderDataUrlImage(dataUrl))
        .catch(() => renderDataUrlImage(null));
    } else if (typeof url === 'string' && url) {
      fetch(url)
        .then((res) => res.blob())
        .then(async (fetchedBlob) => {
          if (closed || !fetchedBlob) return;
          cacheShareFile(fetchedBlob);
          const dataUrl = await blobToJpegDataUrl(fetchedBlob);
          renderDataUrlImage(dataUrl);
        })
        .catch(() => renderDataUrlImage(null));
    }
  }

  const close = () => {
    if (closed) return;
    closed = true;
    clearSingleTapTimer();
    window.removeEventListener('mousemove', onWindowMouseMove);
    window.removeEventListener('mouseup', onWindowMouseUp);
    document.removeEventListener('keydown', onKeyDown);
    if (imgEl) {
      imgEl.src = '';
      imgEl = null;
    }
    if (stageEl) {
      stageEl.querySelectorAll('img').forEach((img) => {
        img.src = '';
      });
    }
    preparedJpegFile = null;
    currentBlob = null;
    backdrop.remove();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      close();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  backdrop.querySelector('[data-action="close-bottom"]')?.addEventListener('click', close);

  const shareBtn = backdrop.querySelector('[data-action="share"]');
  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      if (sending || closed) return;
      sending = true;
      try {
        const res = await sendPhotoToFriend({
          blob: currentBlob,
          preparedFile: preparedJpegFile,
          filename: shareFilename,
        });
        if (closed) return;
        if (res.ok) {
          if (res.message) showToast(res.message, 'success', 3200);
        } else if (!res.cancelled && res.message) {
          showToast(res.message, 'info', 3600);
        }
      } finally {
        sending = false;
      }
    });
  }

  const downloadBtn = backdrop.querySelector('[data-action="download"]');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', async () => {
      if (saving || closed) return;
      saving = true;
      try {
        const res = await savePhotoToDevice(currentBlob, {
          filename: shareFilename,
          preparedFile: preparedJpegFile,
        });
        if (!closed && !res.cancelled && res.message) {
          showToast(res.message, res.ok ? 'success' : 'error', 3600);
        }
      } finally {
        saving = false;
      }
    });
  }

  const editBtn = backdrop.querySelector('[data-action="edit"]');
  if (editBtn && typeof onEdit === 'function') {
    editBtn.addEventListener('click', async () => {
      close();
      await onEdit();
    });
  }

  const delBtn = backdrop.querySelector('[data-action="delete"]');
  if (delBtn && typeof onDelete === 'function') {
    delBtn.addEventListener('click', async () => {
      const ok = await openConfirmDialog({
        title: '删除照片',
        message: '确定要删除这张照片吗？工时记录会保留。',
        confirmText: '确认删除',
        danger: true,
      });
      if (!ok) return;
      close();
      await onDelete();
    });
  }

  return { close };
}

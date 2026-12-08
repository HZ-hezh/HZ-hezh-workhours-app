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

/**
 * Formats an ISO weekday (1..7) for a YYYY-MM-DD date string into Chinese.
 */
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
 * Displays a transient toast notification at the top/bottom overlay.
 */
export function showToast(msg, type = 'info', durationMs = 2800) {
  const container = ensureToastContainer();
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = String(msg ?? '');
  container.appendChild(toast);

  const timer = window.setTimeout(() => {
    toast.classList.add('toast-leaving');
    window.setTimeout(() => {
      toast.remove();
    }, 220);
  }, durationMs);

  toast.addEventListener('click', () => {
    window.clearTimeout(timer);
    toast.remove();
  });

  return toast;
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
  closeBtn.textContent = '关闭';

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
    close();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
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
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
}

/**
 * Opens a full-size photo preview modal rendering an unobstructed `<img>` with
 * `data:image/jpeg;base64,...` (never `blob:` URLs), displaying actual W×H · KB specs
 * and platform-tailored WeChat / iOS / Android guidance so photos always send as image bubbles.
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

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.dataset.testid = 'photo-viewer-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  const initialBytes = byteSize || currentBlob?.size || 0;
  const initialSpecParts = [];
  if (width > 0 && height > 0) initialSpecParts.push(`${width}×${height}`);
  if (initialBytes > 0) initialSpecParts.push(formatBytes(initialBytes));

  const stageHtml = `
    <div class="photo-viewer-stage" data-role="photo-viewer-stage">
      ${
        hasPhotoSource
          ? '<div class="photo-placeholder">正在加载高清图片…</div>'
          : '<div class="photo-placeholder">照片文件已清理或不可用</div>'
      }
    </div>
    ${
      hasPhotoSource
        ? `<div class="photo-spec-meta" data-role="photo-viewer-spec" data-testid="photo-viewer-spec"${initialSpecParts.length ? '' : ' hidden style="display:none;"'}>${escapeHtml(initialSpecParts.join(' · '))}</div>`
        : ''
    }
  `;

  const headerHtml = `
    <h3>${escapeHtml(title)}</h3>
    ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}
  `;

  const guidanceHtml = hasPhotoSource
    ? `
      <div class="photo-share-highlight" data-testid="photo-viewer-longpress-hint">${escapeHtml(guidance.highlightHint)}</div>
      ${
        guidance.warningHint
          ? `<div class="photo-share-warning" data-testid="photo-viewer-share-warning">${escapeHtml(guidance.warningHint)}</div>`
          : ''
      }
    `
    : '';

  const mediaButtons = [];
  if (hasPhotoSource) {
    mediaButtons.push(
      `<button type="button" class="btn btn-primary btn-block" data-action="share" data-testid="photo-viewer-share-btn">${escapeHtml(guidance.shareButtonLabel || '发送给朋友 / 分享图片')}</button>`,
    );
  }
  if (hasPhotoSource && (nativeSaverAvailable || guidance.showDownloadButton)) {
    const dlClass = nativeSaverAvailable
      ? 'btn-secondary'
      : guidance.downloadButtonVariant === 'ghost'
        ? 'btn-ghost'
        : 'btn-secondary';
    const dlLabel = nativeSaverAvailable
      ? '保存到系统相册'
      : guidance.downloadButtonLabel || '保存图片';
    mediaButtons.push(
      `<button type="button" class="btn ${dlClass} btn-block" data-action="download" data-testid="photo-viewer-download-btn">${escapeHtml(dlLabel)}</button>`,
    );
  }

  const mediaActionsHtml =
    mediaButtons.length > 0
      ? `<div class="photo-viewer-media-actions" data-role="photo-viewer-media-actions">${mediaButtons.join('')}</div>`
      : '';

  modal.innerHTML = guidance.imageFirst
    ? `
      ${stageHtml}
      ${guidanceHtml}
      ${headerHtml}
      ${mediaActionsHtml}
      <div class="modal-actions">
        ${onDelete ? '<button type="button" class="btn btn-danger btn-sm" data-action="delete">删除照片</button>' : ''}
        <button type="button" class="btn btn-secondary btn-sm" data-action="close">关闭</button>
      </div>
    `
    : `
      ${headerHtml}
      ${stageHtml}
      ${guidanceHtml}
      ${mediaActionsHtml}
      <div class="modal-actions">
        ${onDelete ? '<button type="button" class="btn btn-danger btn-sm" data-action="delete">删除照片</button>' : ''}
        <button type="button" class="btn btn-secondary btn-sm" data-action="close">关闭</button>
      </div>
    `;

  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);

  const stageEl = modal.querySelector('[data-role="photo-viewer-stage"]');
  const specEl = modal.querySelector('[data-role="photo-viewer-spec"]');
  const hintEl = modal.querySelector('[data-testid="photo-viewer-longpress-hint"]');

  const updateSpecMeta = (w, h, bytes) => {
    if (closed || !specEl) return;
    const parts = [];
    if (w > 0 && h > 0) parts.push(`${w}×${h}`);
    if (bytes > 0) parts.push(formatBytes(bytes));
    if (parts.length > 0) {
      specEl.textContent = parts.join(' · ');
      setVisible(specEl, true);
    }
  };

  const renderDataUrlImage = (dataUrl) => {
    if (closed || !stageEl) return;
    if (!dataUrl) {
      stageEl.innerHTML = '<div class="photo-placeholder">照片文件已清理或不可用</div>';
      return;
    }
    const img = document.createElement('img');
    img.alt = title;
    img.className = 'photo-preview photo-viewer-img';
    img.dataset.testid = 'photo-viewer-img';
    img.onload = () => {
      const natW = img.naturalWidth || width;
      const natH = img.naturalHeight || height;
      const sz = currentBlob?.size || byteSize || 0;
      updateSpecMeta(natW, natH, sz);
    };
    img.src = dataUrl;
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
              updateSpecMeta(width, height, fetchedBlob.size);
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
    if (stageEl) {
      stageEl.querySelectorAll('img').forEach((img) => {
        img.src = '';
      });
    }
    preparedJpegFile = null;
    currentBlob = null;
    document.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      close();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) {
      close();
    }
  });
  modal.querySelector('[data-action="close"]').addEventListener('click', close);

  const shareBtn = modal.querySelector('[data-action="share"]');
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
          showToast(res.message, 'success', 3600);
        } else if (!res.cancelled) {
          if (res.reason === 'fallback_longpress' && stageEl) {
            stageEl.classList.remove('photo-viewer-stage-highlight');
            void stageEl.offsetWidth;
            stageEl.classList.add('photo-viewer-stage-highlight');
            stageEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
            if (hintEl) {
              hintEl.textContent = res.message;
            }
          }
          showToast(res.message, 'info', 4200);
        }
      } finally {
        sending = false;
      }
    });
  }

  const downloadBtn = modal.querySelector('[data-action="download"]');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', async () => {
      if (saving || closed) return;
      saving = true;
      try {
        const res = await savePhotoToDevice(currentBlob, { filename: shareFilename });
        if (!closed) {
          showToast(res.message, res.ok ? 'success' : 'error', 4200);
        }
      } finally {
        saving = false;
      }
    });
  }

  const delBtn = modal.querySelector('[data-action="delete"]');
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

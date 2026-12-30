import { icons } from './icons.js';
import {
  isValidDateString,
  parseTimeToMinutes,
} from '../core/date.js';
import {
  DEFAULT_RULE_SNAPSHOT,
  formatMinutesToChineseDuration,
} from '../core/calc.js';
import {
  CONFLICT_POLICIES,
  ITEM_ROLES,
  collectPlanPhotoHashSources,
  extractBatchDaySegments,
  mergeBatchItemsIntoPlan,
  removeBatchItem,
  setBatchDayLocation,
  setBatchDayLunchPreset,
  setBatchItemRole,
  toggleBatchDayTwoSegments,
  setBatchDayConflictPolicy,
  applyOvernightMerge,
  updateBatchItemFields,
} from '../core/batch.js';
import {
  parseBatchPhotosSerial,
  terminateIdleOcrWorkers,
  UNRECOGNIZED_TIME_MESSAGE,
} from '../core/photo-parse.js';
import {
  buildWatermarkPhotoFilename,
  savePhotoToDevice,
  getPhotoSavePathLabel,
} from '../core/media-share.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openSheet,
  openConfirmDialog,
  openPhotoViewer,
  renderLunchPresetBar,
  formatCandidateSourcesLabel,
  formatChineseWeekday,
} from './components.js';

const PENDING_REASON_TEXT = {
  abnormal_date: '识别到异常日期（未来或过旧年份），请核对照片并手动选定归档日期后点击「确认归档」',
  date_conflict: '水印识别日期与照片拍摄日期不一致，请核对后选定归档日期并点击「确认归档」',
  conflict: '识别到多个候选日期，请选定归档日期与时间后点击「确认归档」',
  missing_date: '未识别到拍摄日期，请手动选择日期与时间后点击「确认归档」',
};

const CONFLICT_POLICY_OPTIONS = [
  { value: CONFLICT_POLICIES.APPEND_ATTACHMENTS, label: '仅追加为附件（默认）' },
  { value: CONFLICT_POLICIES.OVERWRITE, label: '覆盖当日记录' },
  { value: CONFLICT_POLICIES.SKIP, label: '跳过当日' },
];

function formatLocationSourcesLabel(sources = []) {
  const list = Array.isArray(sources) ? sources.map((s) => String(s).toUpperCase()) : [];
  if (list.includes('PHOTO_META')) return '水印记录';
  if (list.includes('WATERMARK_OCR')) return '水印识别';
  if (list.includes('EXIF_GPS')) return '常用地点匹配';
  if (list.includes('OFFLINE_GEO')) return '照片坐标地区';
  if (list.includes('REVERSE_GEO')) return '定位地址解析';
  if (list.includes('EXIF')) return '照片信息';
  if (list.includes('OCR')) return '文字识别';
  return '本地识别';
}

/**
 * Opens the local serial batch photo import sheet.
 * Reuses single-photo time/date/location recognition (watermark OCR + offline EXIF GPS),
 * auto-archives photos by date with photo-by-photo display, flags unrecognized photos for
 * explicit confirm-archive adjustment without blocking other photos, allows re-assigning
 * any archived photo's workDate in preview, preserves incremental re-uploads, intercepts
 * duplicates strictly by active DB contentHash + current pending queue with explicit conflict
 * source and one-click force-import override, and provides corner delete icons on every photo.
 */
export function openBatchImportFlow(store) {
  store.beginDraft('batch-import');

  let closed = false;
  let parsing = false;
  let committing = false;
  let committed = false;
  let abortController = null;
  let plan = null;
  let removal = null;
  const foldedDates = new Set();
  const expandedSettings = new Set();
  const expandedPhotoActions = new Set();
  let ocrWarning = '';
  let lastInterceptedDuplicates = [];
  const customLunchOpenDates = new Set();
  // Holds unconfirmed pending item date/time edits until user clicks 「确认归档」
  const pendingDrafts = new Map();

  // Map itemId -> objectURL for thumbnails; revoked per-item on delete or all on close
  const thumbUrls = new Map();

  const revokeThumb = (itemId) => {
    const url = thumbUrls.get(itemId);
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
      thumbUrls.delete(itemId);
    }
  };

  const revokeAllThumbs = () => {
    for (const url of thumbUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    thumbUrls.clear();
  };

  const getThumbUrl = (item) => {
    if (thumbUrls.has(item.id)) {
      return thumbUrls.get(item.id);
    }
    const blob = item.photoData?.blob || item.blob || null;
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    thumbUrls.set(item.id, url);
    return url;
  };

  /**
   * Collect existing photo hashes and conflict labels from IndexedDB and the current preview.
   */
  const collectFreshExistingHashState = async () => {
    const hashes = new Set();
    const hashSources = new Map();

    if (typeof store.getActivePhotoHashes === 'function') {
      const dbActive = await store.getActivePhotoHashes();
      for (const h of dbActive.hashes || []) {
        hashes.add(h);
      }
      if (dbActive.hashSources instanceof Map) {
        for (const [h, meta] of dbActive.hashSources.entries()) {
          hashes.add(h);
          if (!hashSources.has(h)) {
            hashSources.set(h, meta);
          }
        }
      }
    } else {
      const state = store.getState();
      if ((state.records || []).length > 0) {
        for (const p of state.photos || []) {
          if (!p || p.cleaned || p.missingFile) continue;
          const h = p.contentHash || p.blobHash || null;
          if (h) {
            hashes.add(h);
            if (!hashSources.has(h)) {
              hashSources.set(h, {
                source: 'db',
                workDate: p.workDate || '',
                photoId: p.id,
              });
            }
          }
        }
      }
    }

    const planSources = collectPlanPhotoHashSources(plan);
    for (const [h, meta] of planSources.entries()) {
      hashes.add(h);
      if (!hashSources.has(h)) {
        hashSources.set(h, meta);
      }
    }

    return { hashes, hashSources };
  };

  const bodyEl = document.createElement('div');

  // Top file selector & progress box
  const topBox = document.createElement('div');
  topBox.className = 'batch-import-source';
  topBox.innerHTML = `
    <label class="batch-file-picker">
      <span aria-hidden="true">＋</span><span>添加照片</span>
      <input type="file" accept="image/*" multiple aria-label="添加照片" data-testid="batch-file-input" />
    </label>
    <div data-role="progress-box" hidden style="display:none;flex-direction:column;gap:8px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;">
        <span data-role="progress-text">准备解析…</span>
        <button type="button" class="btn btn-danger btn-sm" data-role="cancel-parse">取消</button>
      </div>
      <div class="progress-bar">
        <div class="progress-fill" data-role="progress-fill" style="width: 0%"></div>
      </div>
    </div>
    <div class="photo-dup-warning" data-role="dup-warning" data-testid="batch-dup-warning" hidden style="display:none;"></div>
    <div class="batch-overnight-banner" data-role="ocr-warning" hidden style="display:none;"></div>
  `;
  bodyEl.appendChild(topBox);

  const contentBox = document.createElement('div');
  contentBox.style.display = 'flex';
  contentBox.style.flexDirection = 'column';
  contentBox.style.gap = '14px';
  bodyEl.appendChild(contentBox);

  // Footer
  const commitBtn = document.createElement('button');
  commitBtn.type = 'button';
  commitBtn.className = 'btn btn-primary btn-block';
  commitBtn.dataset.testid = 'batch-commit-btn';
  commitBtn.textContent = '一键确认入库';
  commitBtn.disabled = true;

  const fileInput = topBox.querySelector('[data-testid="batch-file-input"]');
  const footer = document.createElement('div');
  footer.className = 'batch-footer';
  footer.innerHTML = '<div class="batch-undo" hidden><span>照片已移除</span><button type="button">撤销</button></div>';
  footer.append(commitBtn);
  const undo = footer.firstElementChild;
  undo.querySelector('button').onclick = () => {
    if (!removal || plan !== removal.after || parsing || committing) return;
    plan = removal.before;
    if (removal.draft) pendingDrafts.set(removal.id, removal.draft);
    lastInterceptedDuplicates = removal.duplicates;
    removal = null;
    renderPlan();
  };
  const progressBox = topBox.querySelector('[data-role="progress-box"]');
  const progressText = topBox.querySelector('[data-role="progress-text"]');
  const progressFill = topBox.querySelector('[data-role="progress-fill"]');
  const cancelParseBtn = topBox.querySelector('[data-role="cancel-parse"]');
  const dupWarningEl = topBox.querySelector('[data-role="dup-warning"]');
  const ocrWarningEl = topBox.querySelector('[data-role="ocr-warning"]');

  const sheet = openSheet({
    title: '一键批量导图',
    bodyEl,
    footerEl: footer,
    beforeClose: async () => {
      if (committing) return false;
      if (committed) return true;
      const pendingCount = plan?.pendingItems?.length || 0;
      const groupedCount = (plan?.dayGroups || []).reduce((acc, g) => acc + (g.items?.length || 0), 0);
      if (parsing || pendingCount + groupedCount > 0) {
        return openConfirmDialog({
          title: '放弃未入库的批量导入？',
          message: parsing
            ? '照片正在解析中，关闭后将取消本次解析并清空已选照片。确定关闭吗？'
            : `还有 ${pendingCount + groupedCount} 张照片尚未点击「一键确认入库」，关闭后将清空本次选择。确定关闭吗？`,
          confirmText: '放弃并关闭',
          cancelText: '继续编辑',
          danger: true,
        });
      }
      return true;
    },
    onClose: () => {
      if (closed) return;
      closed = true;
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      if (fileInput) {
        fileInput.value = '';
      }
      plan = null;
      lastInterceptedDuplicates = [];
      ocrWarning = '';
      customLunchOpenDates.clear();
      expandedPhotoActions.clear();
      pendingDrafts.clear();
      revokeAllThumbs();
      terminateIdleOcrWorkers().catch(() => {});
      store.endDraft('batch-import');
    },
  });
  sheet.sheetEl.classList.add('batch-import-sheet');
  sheet.sheetEl.querySelector('.sheet-close-btn').before(topBox.querySelector('.batch-file-picker'));

  function handleRemoveItem(itemId) {
    if (!plan) return;
    try {
      const before = plan;
      const nextPlan = removeBatchItem(plan, itemId);
      const isEmpty =
        (nextPlan.pendingItems?.length || 0) === 0 && (nextPlan.dayGroups?.length || 0) === 0;
      plan = isEmpty ? null : nextPlan;
      removal = { before, after: plan, id: itemId,
        draft: pendingDrafts.get(itemId), duplicates: lastInterceptedDuplicates };
      pendingDrafts.delete(itemId);
      lastInterceptedDuplicates = [];
      if (fileInput) {
        fileInput.value = '';
      }
      revokeThumb(itemId);
      renderPlan();
    } catch (err) {
      showToast(err?.message || '删除照片失败', 'error');
    }
  }

  function handleInlineFieldUpdate(itemId, patch) {
    if (!plan) return;
    try {
      plan = updateBatchItemFields(plan, itemId, patch);
      pendingDrafts.delete(itemId);
      renderPlan();
    } catch (err) {
      showToast(err?.message || '更新照片信息失败', 'error');
    }
  }

  function updateCommitButtonState() {
    if (removal && plan !== removal.after) removal = null;
    undo.hidden = !removal || parsing || committing;
    contentBox.inert = committing;
    fileInput.disabled = parsing || committing;
    if (committing) {
      commitBtn.disabled = true;
      return;
    }
    const activeDays = (plan?.dayGroups || []).filter(group => group.conflictPolicy !== CONFLICT_POLICIES.SKIP);
    const photoCount = activeDays.reduce((sum, group) => sum + group.items.length, 0);
    const pendingCount = plan?.pendingItems?.length || 0;
    commitBtn.disabled = parsing || !activeDays.length;
    commitBtn.innerHTML = `确认入库<span>${activeDays.length} 天 · ${photoCount} 张${pendingCount ? ` · ${pendingCount} 张待核对` : ''}</span>`;
  }

  function renderDupWarningBanner() {
    if (!Array.isArray(lastInterceptedDuplicates) || lastInterceptedDuplicates.length === 0) {
      if (dupWarningEl.childNodes.length > 0) {
        dupWarningEl.innerHTML = '';
      }
      setVisible(dupWarningEl, false);
      return;
    }

    const linesHtml = lastInterceptedDuplicates
      .map((d) => {
        const name = escapeHtml(d.fileName || '未命名照片');
        const detail = escapeHtml(d.conflictDetail || '与已有照片内容完全相同');
        return `<div class="photo-dup-item">• <strong>${name}</strong>：${detail}</div>`;
      })
      .join('');

    const hasForceFiles = lastInterceptedDuplicates.some((d) => Boolean(d.file));
    dupWarningEl.innerHTML = `
      <div class="photo-dup-row">
        <div class="photo-dup-text">
          <div class="photo-dup-title">已拦截 ${lastInterceptedDuplicates.length} 张重复照片</div>
          ${linesHtml}
        </div>
        ${
          hasForceFiles
            ? `<button type="button" class="btn btn-secondary btn-sm photo-dup-force-btn" data-action="force-import-duplicates" data-testid="btn-force-import-duplicates">忽略重复，仍要导入</button>`
            : ''
        }
      </div>
    `;
    const forceBtn = dupWarningEl.querySelector('[data-action="force-import-duplicates"]');
    if (forceBtn) {
      forceBtn.addEventListener('click', () => {
        if (parsing || committing) return;
        const filesToForce = lastInterceptedDuplicates.map((d) => d.file).filter(Boolean);
        lastInterceptedDuplicates = [];
        renderDupWarningBanner();
        if (filesToForce.length > 0) {
          parseFilesIntoPlan(filesToForce, { skipDuplicateCheck: true });
        }
      });
    }
    setVisible(dupWarningEl, true);
  }

  function renderPlan() {
    contentBox.innerHTML = '';

    renderDupWarningBanner();

    if (ocrWarning) {
      ocrWarningEl.textContent = ocrWarning;
      setVisible(ocrWarningEl, true);
    } else {
      setVisible(ocrWarningEl, false);
    }

    if (!plan) {
      contentBox.innerHTML = '<p class="batch-empty">点击「添加照片」开始导入</p>';
      updateCommitButtonState();
      return;
    }

    if (plan.pendingItems.length === 0 && plan.dayGroups.length === 0) {
      contentBox.innerHTML = `
        <div class="empty-state">
          <p>暂无待导入的照片，请继续选择图片。</p>
        </div>
      `;
      updateCommitButtonState();
      return;
    }

    // 1. Lightweight adjustment area ONLY for photos missing a shooting date (manual confirm archive)
    if (plan.pendingItems.length > 0) {
      const pendingSection = document.createElement('section');
      pendingSection.className = 'batch-section';
      pendingSection.dataset.testid = 'batch-pending-section';

      const heading = document.createElement('h3');
      heading.className = 'batch-section-heading';
      heading.textContent = `待微调（${plan.pendingItems.length} 张 · 需核对归档日期）`;
      pendingSection.appendChild(heading);

      const subHint = document.createElement('div');
      subHint.className = 'settings-hint';
      subHint.textContent =
        '选择归档日期并核对时间后，点击「确认归档」归入对应日期，不影响下方其他已识别照片入库。';
      pendingSection.appendChild(subHint);

      for (const item of plan.pendingItems) {
        const card = document.createElement('div');
        card.className = 'batch-pending-card';
        card.dataset.itemId = item.id;
        card.dataset.testid = 'batch-pending-item';

        const thumbUrl = getThumbUrl(item);
        const itemBlob = item.photoData?.blob || item.blob || null;
        const anomalyReasonLabel =
          item.dateAnomaly?.reason === 'future_date'
            ? '未来年份'
            : item.dateAnomaly?.reason === 'too_old'
              ? '过旧年份'
              : '异常日期';
        const reasonText = item.dateAnomaly?.value
          ? `识别到异常日期 ${item.dateAnomaly.value}（${anomalyReasonLabel}），已拦截自动归档，请核对后选择正确日期`
          : PENDING_REASON_TEXT[item.pendingReason] ||
            '未识别到拍摄日期，请手动选择日期与时间后点击「确认归档」';
        const hasValidTime = parseTimeToMinutes(item.time) !== null;
        const preferredCandidateTime =
          Array.isArray(item.timeCandidates) &&
          item.timeCandidates.length > 0 &&
          parseTimeToMinutes(item.timeCandidates[0]?.value) !== null
            ? item.timeCandidates[0].value
            : null;
        const defaultTimeVal = hasValidTime ? item.time : preferredCandidateTime || '';
        const draft = pendingDrafts.get(item.id) || {};
        const currentDateVal =
          draft.workDate !== undefined
            ? draft.workDate
            : isValidDateString(item.workDate)
              ? item.workDate
              : '';
        const currentTimeVal = draft.time !== undefined ? draft.time : defaultTimeVal;
        const displayHasValidTime = parseTimeToMinutes(defaultTimeVal) !== null;

        const header = document.createElement('div');
        header.className = 'batch-item-row batch-pending-header';
        header.innerHTML = `
          <div class="photo-thumb" style="cursor:pointer;" data-action="view-thumb">
            ${
              thumbUrl
                ? `<img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.fileName || '照片')}" loading="lazy" decoding="async" />`
                : `<div class="photo-placeholder" style="min-height:0;padding:4px;">无图</div>`
            }
          </div>
          <div class="batch-pending-meta">
            <strong class="batch-pending-filename">${escapeHtml(item.fileName || '未命名照片')}</strong>
            <div class="batch-adjust-warn">${escapeHtml(reasonText)}</div>
            <div style="font-size:12.5px;color:${displayHasValidTime ? 'var(--ink-muted)' : 'var(--amber)'};">
              ${displayHasValidTime ? `识别时间：${escapeHtml(defaultTimeVal)}` : escapeHtml(UNRECOGNIZED_TIME_MESSAGE)}
            </div>
            ${
              item.locationName
                ? `<div><span class="tag ${item.locationSource === 'gps' ? 'tag-gps' : 'tag-manual'}">地点：${escapeHtml(item.locationName)}</span></div>`
                : item.locationStatus
                  ? `<div style="font-size:12px;color:var(--ink-muted);">${escapeHtml(item.locationStatus)}</div>`
                  : ''
            }
            <details class="batch-pending-more">
              <summary>照片选项</summary>
              ${itemBlob ? `<button type="button" class="btn btn-secondary btn-sm" data-action="save-batch-photo" data-testid="btn-save-batch-photo" title="${escapeHtml(getPhotoSavePathLabel())}">保存到相册</button>` : ''}
              <button type="button" class="btn btn-ghost btn-sm" data-action="delete-batch-photo" data-testid="delete-batch-photo">移除照片</button>
            </details>
          </div>
        `;

        const thumbEl = header.querySelector('[data-action="view-thumb"]');
        if (thumbEl && (itemBlob || thumbUrl)) {
          thumbEl.addEventListener('click', () => {
            openPhotoViewer({
              url: thumbUrl,
              blob: itemBlob,
              filename: buildWatermarkPhotoFilename({
                workDate: currentDateVal || item.workDate || '',
                timeStr: currentTimeVal || defaultTimeVal || '',
              }),
              title: item.fileName || '照片预览',
            });
          });
        }

        const pendingSaveBtn = header.querySelector('[data-action="save-batch-photo"]');
        if (pendingSaveBtn && itemBlob) {
          pendingSaveBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            if (pendingSaveBtn.disabled) return;
            pendingSaveBtn.disabled = true;
            try {
              const targetDate = currentDateVal || item.workDate || '';
              const targetTime = currentTimeVal || defaultTimeVal || '';
              const res = await savePhotoToDevice(itemBlob, {
                filename: buildWatermarkPhotoFilename({ workDate: targetDate, timeStr: targetTime }),
                workDate: targetDate,
              });
              if (!closed && !res.cancelled && res.message) {
                showToast(res.message, res.ok ? 'success' : 'error', 3400);
              }
            } finally {
              pendingSaveBtn.disabled = false;
            }
          });
        }

        header.querySelector('[data-action="delete-batch-photo"]').addEventListener('click', (ev) => {
          ev.stopPropagation();
          handleRemoveItem(item.id);
        });

        card.appendChild(header);

        // Candidate date chips -> populate dateInp only (no auto-archive until clicking 「确认归档」)
        const dateChipButtons = [];
        if (Array.isArray(item.dateCandidates) && item.dateCandidates.length > 0) {
          const candLabel = document.createElement('div');
          candLabel.style.fontSize = '12px';
          candLabel.style.fontWeight = '600';
          candLabel.textContent = '候选日期（点击填入）：';
          card.appendChild(candLabel);

          const chips = document.createElement('div');
          chips.className = 'candidate-chips';
          for (const c of item.dateCandidates) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `pill${currentDateVal === c.value ? ' active' : ''}`;
            chip.dataset.candDate = c.value;
            if (c.isAnomaly) {
              chip.dataset.anomaly = 'true';
            }
            const srcLabel = formatCandidateSourcesLabel(c.sources, { isSecondary: Boolean(c.isSecondary) });
            chip.textContent = c.isAnomaly
              ? `${c.value} · ${srcLabel}（日期异常）`
              : `${c.value} · ${srcLabel}`;
            dateChipButtons.push(chip);
            chips.appendChild(chip);
          }
          card.appendChild(chips);
        }

        // Manual date/time inputs: strict 2-col minmax(0,1fr) grid (<360px single col) + clear empty date placeholder
        const manualRow = document.createElement('div');
        manualRow.className = 'batch-pending-datetime-grid';
        manualRow.innerHTML = `
          <div class="form-row">
            <label class="form-label" style="font-size:12px;">归档日期</label>
            <div class="date-input-wrap" data-empty="${currentDateVal ? 'false' : 'true'}">
              <input type="date" class="input" value="${escapeHtml(currentDateVal)}" aria-label="归档日期" data-role="pending-date" data-testid="pending-date-input" />
              <span class="date-placeholder-label" aria-hidden="true">请选择日期</span>
            </div>
          </div>
          <div class="form-row">
            <label class="form-label" style="font-size:12px;">拍摄时间（可选）</label>
            <input type="time" class="input" value="${escapeHtml(currentTimeVal)}" aria-label="拍摄时间" data-role="pending-time" data-testid="pending-time-input" />
          </div>
        `;
        const dateWrap = manualRow.querySelector('.date-input-wrap');
        const dateInp = manualRow.querySelector('[data-role="pending-date"]');
        const timeInp = manualRow.querySelector('[data-role="pending-time"]');
        if (currentTimeVal) {
          timeInp.value = currentTimeVal;
        }
        card.appendChild(manualRow);

        const confirmArchiveBtn = document.createElement('button');
        confirmArchiveBtn.type = 'button';
        confirmArchiveBtn.className = 'btn btn-primary btn-sm btn-block';
        confirmArchiveBtn.dataset.action = 'confirm-pending-archive';
        confirmArchiveBtn.dataset.testid = 'btn-confirm-pending-archive';
        confirmArchiveBtn.textContent = '确认归档';
        confirmArchiveBtn.disabled = !isValidDateString(dateInp.value);

        const syncPendingDraftUi = () => {
          const dVal = dateInp.value;
          const tVal = timeInp.value;
          if (dateWrap) {
            dateWrap.dataset.empty = dVal ? 'false' : 'true';
          }
          pendingDrafts.set(item.id, { workDate: dVal, time: tVal });
          confirmArchiveBtn.disabled = !isValidDateString(dVal);
          for (const btn of dateChipButtons) {
            btn.classList.toggle('active', btn.dataset.candDate === dVal);
          }
        };

        for (const chip of dateChipButtons) {
          chip.addEventListener('click', () => {
            dateInp.value = chip.dataset.candDate || '';
            syncPendingDraftUi();
          });
        }

        dateInp.addEventListener('input', syncPendingDraftUi);
        dateInp.addEventListener('change', syncPendingDraftUi);
        timeInp.addEventListener('input', syncPendingDraftUi);
        timeInp.addEventListener('change', syncPendingDraftUi);

        confirmArchiveBtn.addEventListener('click', () => {
          const pickedDate = dateInp.value;
          const pickedTime = timeInp.value;
          if (!isValidDateString(pickedDate)) {
            showToast('请先选择有效的归档日期', 'warning');
            return;
          }
          if (pickedTime && parseTimeToMinutes(pickedTime) === null) {
            showToast('请输入有效的拍摄时间', 'warning');
            return;
          }
          handleInlineFieldUpdate(item.id, {
            workDate: pickedDate,
            time: pickedTime || null,
          });
        });

        card.appendChild(confirmArchiveBtn);
        pendingSection.appendChild(card);
      }

      contentBox.appendChild(pendingSection);
    }

    // 2. Auto-Archived Per-Day Group Cards (photo-by-photo display)
    if (plan.dayGroups.length > 0) {
      const daysSection = document.createElement('section');
      daysSection.className = 'batch-section';
      daysSection.dataset.testid = 'batch-days-section';

      for (const group of plan.dayGroups) {
        const day = document.createElement('details');
        day.className = 'batch-day';
        day.open = !foldedDates.has(group.workDate);
        day.ontoggle = () => {
          if (!day.isConnected) return;
          if (day.open) foldedDates.delete(group.workDate);
          else foldedDates.add(group.workDate);
        };
        const card = document.createElement('div');
        card.className = 'batch-card';
        card.dataset.workDate = group.workDate;

        const hasShiftRole = group.items.some(
          (i) =>
            i.role === ITEM_ROLES.CLOCK_IN ||
            i.role === ITEM_ROLES.CLOCK_OUT ||
            i.role === ITEM_ROLES.SEG2_CLOCK_IN ||
            i.role === ITEM_ROLES.SEG2_CLOCK_OUT,
        );
        const previewLabel = group.previewCalc
          ? `预计 ${formatMinutesToChineseDuration(group.previewCalc.totalMinutes)}`
          : hasShiftRole
            ? '单卡待补'
            : '仅附件';

        const cardHead = document.createElement('summary');
        cardHead.className = 'batch-day-heading';
        const [year, month, date] = group.workDate.split('-');
        const dateLabel = store.getState().todayDate?.startsWith(year) ? `${Number(month)}月${Number(date)}日` : group.workDate;
        cardHead.setAttribute('aria-label', `${group.workDate}，${group.items.length} 张`);
        cardHead.innerHTML = `
          <strong>${escapeHtml(dateLabel)}</strong>
          <small>${escapeHtml(formatChineseWeekday(group.workDate))} ${icons.next}</small>
          <span data-testid="batch-day-total">${group.conflictPolicy === CONFLICT_POLICIES.SKIP ? '已跳过' : escapeHtml(previewLabel)}</span>`;
        day.append(cardHead, card);

        const daySettings = document.createElement('details');
        daySettings.className = 'batch-day-settings';
        daySettings.open = expandedSettings.has(group.workDate);
        daySettings.ontoggle = () => {
          if (!daySettings.isConnected) return;
          if (daySettings.open) expandedSettings.add(group.workDate);
          else expandedSettings.delete(group.workDate);
        };
        daySettings.innerHTML = '<summary>工时与午休设置</summary>';
        if (!group.scheduledWorkday || group.splitTwoSegments) {
          const note = document.createElement('small');
          note.textContent = [!group.scheduledWorkday && '非应出勤', group.splitTwoSegments && '两段上班'].filter(Boolean).join(' · ');
          daySettings.append(note);
        }

        // Explicit lunch deduction & regular/overtime breakdown (Req 2)
        if (group.previewCalc) {
          const breakdownEl = document.createElement('div');
          breakdownEl.style.fontSize = '12.5px';
          breakdownEl.style.color = 'var(--ink-muted)';
          breakdownEl.dataset.testid = 'batch-day-breakdown';
          const segText =
            Array.isArray(group.previewSegments) && group.previewSegments.length > 1
              ? ` · 共 ${group.previewSegments.length} 段`
              : '';
          const lunchText =
            group.previewCalc.lunchDeductedMinutes > 0
              ? `午休扣除 ${formatMinutesToChineseDuration(group.previewCalc.lunchDeductedMinutes)}`
              : '不扣午休';
          breakdownEl.textContent = `正常 ${formatMinutesToChineseDuration(group.previewCalc.regularMinutes)} · 加班 ${formatMinutesToChineseDuration(group.previewCalc.overtimeMinutes)} · ${lunchText}${segText}`;
          daySettings.appendChild(breakdownEl);
        }

        // Segment overlap error banner (Req 8)
        if (group.segmentOverlapError) {
          const overlapEl = document.createElement('div');
          overlapEl.className = 'photo-dup-warning';
          overlapEl.dataset.testid = 'batch-segment-overlap-error';
          overlapEl.textContent = group.segmentOverlapError;
          card.appendChild(overlapEl);
        }

        // Overnight merge suggestion banner
        if (group.overnightSuggestion) {
          const sug = group.overnightSuggestion;
          const banner = document.createElement('div');
          banner.className = 'batch-overnight-banner';
          banner.innerHTML = `
            <span>疑似跨夜下班（${escapeHtml(sug.itemTime)}）</span>
            <button type="button" class="btn btn-primary btn-sm" data-action="merge-overnight">${escapeHtml(sug.buttonText)}</button>
          `;
          banner.querySelector('[data-action="merge-overnight"]').addEventListener('click', () => {
            try {
              plan = applyOvernightMerge(plan, group.workDate, sug.itemId, sug.targetDate);
              renderPlan();
              showToast(`已归入 ${sug.targetDate} 作为跨夜下班`, 'success');
            } catch (err) {
              showToast(err?.message || '跨夜合并失败', 'error');
            }
          });
          card.appendChild(banner);
        }

        // Existing record conflict policy selector (default: append_attachments)
        const options = document.createElement('div');
        options.className = 'batch-day-options';
        const place = document.createElement('details');
        place.className = 'batch-place';
        place.innerHTML = `<summary>${icons.pin}<span>${escapeHtml(group.locationName || '添加地点')}</span>${icons.next}</summary>`;
        options.append(place);
        if (group.hasExistingRecord) {
          const hasOvernightItem = group.items.some((it) => it.isOvernightMerged);
          const conflictRow = document.createElement('div');
          conflictRow.innerHTML = `
            <select class="select" data-role="conflict-policy" aria-label="当日冲突处理方式">
              ${CONFLICT_POLICY_OPTIONS.map(
                (opt) =>
                  `<option value="${escapeHtml(opt.value)}"${group.conflictPolicy === opt.value ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`,
              ).join('')}
            </select>
            ${
              hasOvernightItem && group.conflictPolicy === CONFLICT_POLICIES.APPEND_ATTACHMENTS
                ? '<div class="settings-hint">若需将跨夜卡写入该日下班时间，可切换为「覆盖当日记录」（会保留原上班时间）。</div>'
                : ''
            }
          `;
          const sel = conflictRow.querySelector('[data-role="conflict-policy"]');
          sel.addEventListener('change', () => {
            try {
              plan = setBatchDayConflictPolicy(plan, group.workDate, sel.value);
              renderPlan();
            } catch (err) {
              showToast(err?.message || '切换策略失败', 'error');
            }
          });
          conflictRow.className = 'batch-conflict';
          options.appendChild(conflictRow);
        }

        // Editable per-day recognized location row + candidate chips
        const locRow = document.createElement('div');
        locRow.className = 'form-row';
        const locSourceTag =
          group.locationSource === 'gps' && group.locationName
            ? '<span class="tag tag-gps">定位识别</span>'
            : group.locationName
              ? '<span class="tag tag-manual">已识别/填写</span>'
              : '<span class="tag tag-empty">未填写</span>';
        locRow.innerHTML = `
          <label class="form-label">
            <span>打卡地点</span>
            ${locSourceTag}
          </label>
          <input type="text" class="input" placeholder="自动识别定位地址或手动填写（可留空）" value="${escapeHtml(group.locationName || '')}" data-role="batch-day-location" data-testid="batch-day-location" />
        `;
        const locInp = locRow.querySelector('[data-role="batch-day-location"]');
        locInp.addEventListener('input', () => {
          const val = locInp.value;
          try {
            plan = setBatchDayLocation(
              plan,
              group.workDate,
              val,
              val.trim() ? 'manual' : 'empty',
            );
            updateCommitButtonState();
          } catch {
            // ignore transient edit errors
          }
        });
        locInp.addEventListener('change', () => {
          const val = locInp.value;
          try {
            plan = setBatchDayLocation(
              plan,
              group.workDate,
              val,
              val.trim() ? 'manual' : 'empty',
            );
            place.querySelector('summary span').textContent = val.trim() || '添加地点';
            const tag = locRow.querySelector('.tag');
            tag.className = val.trim() ? 'tag tag-manual' : 'tag tag-empty';
            tag.textContent = val.trim() ? '手动填写' : '未填写';
            updateCommitButtonState();
          } catch (err) {
            showToast(err?.message || '更新地点失败', 'error');
          }
        });

        if (Array.isArray(group.locationCandidates) && group.locationCandidates.length > 0) {
          const locChips = document.createElement('div');
          locChips.className = 'candidate-chips';
          for (const cand of group.locationCandidates) {
            const candVal = typeof cand === 'string' ? cand : cand?.value;
            const candSources = typeof cand === 'string' ? [] : cand?.sources || [];
            if (!candVal) continue;
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `pill${group.locationName === candVal ? ' active' : ''}`;
            chip.textContent =
              candSources.length > 0
                ? `${candVal} · ${formatLocationSourcesLabel(candSources)}`
                : candVal;
            chip.addEventListener('click', () => {
              const src =
                candSources.includes('EXIF_GPS') || candSources.includes('REVERSE_GEO')
                  ? 'gps'
                  : 'manual';
              plan = setBatchDayLocation(plan, group.workDate, candVal, src);
              renderPlan();
            });
            locChips.appendChild(chip);
          }
          locRow.appendChild(locChips);
        }
        place.appendChild(locRow);
        if (!group.hasExistingRecord) {
          const mode = document.createElement('small');
          mode.textContent = hasShiftRole ? '按照片生成打卡' : '仅附件';
          options.append(mode);
        }
        card.appendChild(options);

        // Compact lunch preset pills + optional manual 2-segment split button (Req 2 & 8)
        if (
          group.conflictPolicy === CONFLICT_POLICIES.CREATE ||
          group.conflictPolicy === CONFLICT_POLICIES.OVERWRITE
        ) {
          const lunchBar = renderLunchPresetBar({
            ruleSnapshot: group.ruleSnapshot,
            baseLunchStart: plan.baseLunchStart,
            compact: true,
            allowCustom: true,
            forceCustomOpen: customLunchOpenDates.has(group.workDate),
            showCustomMinutes: true,
            shiftSegments: extractBatchDaySegments(group, plan.existingByDate),
            onChange: (nextSnapshot, key) => {
              try {
                if (key === 'custom') {
                  customLunchOpenDates.add(group.workDate);
                  plan = setBatchDayLunchPreset(plan, group.workDate, {
                    preset: 'custom',
                    lunchStart: nextSnapshot.lunchStart,
                    lunchEnd: nextSnapshot.lunchEnd,
                  });
                } else {
                  customLunchOpenDates.delete(group.workDate);
                  plan = setBatchDayLunchPreset(plan, group.workDate, key);
                }
                renderPlan();
              } catch (err) {
                showToast(err?.message || '更新午休失败', 'error');
              }
            },
          });
          daySettings.appendChild(lunchBar.el);

          const timedCount = group.items.filter(
            (it) => parseTimeToMinutes(it.time) !== null,
          ).length;
          if (timedCount >= 4 || group.splitTwoSegments) {
            const splitBtn = document.createElement('button');
            splitBtn.type = 'button';
            splitBtn.className = 'btn btn-secondary btn-sm btn-block';
            splitBtn.dataset.testid = 'btn-toggle-two-segments';
            splitBtn.textContent = group.splitTwoSegments
              ? '合并为一段上班'
              : '拆分为两段上班（当日有 4 张及以上带时间照片）';
            splitBtn.addEventListener('click', () => {
              try {
                plan = toggleBatchDayTwoSegments(plan, group.workDate);
                renderPlan();
              } catch (err) {
                showToast(err?.message || '切换两段上班失败', 'error');
              }
            });
            daySettings.appendChild(splitBtn);
          }
        }

        // Photo-by-photo display within this day group
        const itemsWrap = document.createElement('div');

        for (const item of group.items) {
          const row = document.createElement('div');
          row.className = 'batch-item-row';
          row.dataset.itemId = item.id;
          const thumbUrl = getThumbUrl(item);
          const itemBlob = item.photoData?.blob || item.blob || null;
          const hasValidTime = parseTimeToMinutes(item.time) !== null;
          const hasMultiTimes = Array.isArray(item.timeCandidates) && item.timeCandidates.length > 1;
          const showTimeCandidates = !hasValidTime || hasMultiTimes;

          const roleButtonsHtml = group.splitTwoSegments
            ? `
                <button type="button" class="pill${item.role === ITEM_ROLES.CLOCK_IN ? ' active' : ''}" data-role-val="${ITEM_ROLES.CLOCK_IN}"${!hasValidTime ? ' disabled' : ''}>1段上</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.CLOCK_OUT ? ' active' : ''}" data-role-val="${ITEM_ROLES.CLOCK_OUT}"${!hasValidTime ? ' disabled' : ''}>1段下</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.SEG2_CLOCK_IN ? ' active' : ''}" data-role-val="${ITEM_ROLES.SEG2_CLOCK_IN}"${!hasValidTime ? ' disabled' : ''}>2段上</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.SEG2_CLOCK_OUT ? ' active' : ''}" data-role-val="${ITEM_ROLES.SEG2_CLOCK_OUT}"${!hasValidTime ? ' disabled' : ''}>2段下</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.ATTACHMENT ? ' active' : ''}" data-role-val="${ITEM_ROLES.ATTACHMENT}">附件</button>
              `
            : `
                <button type="button" class="pill${item.role === ITEM_ROLES.CLOCK_IN ? ' active' : ''}" data-role-val="${ITEM_ROLES.CLOCK_IN}"${!hasValidTime ? ' disabled' : ''}>上班</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.CLOCK_OUT ? ' active' : ''}" data-role-val="${ITEM_ROLES.CLOCK_OUT}"${!hasValidTime ? ' disabled' : ''}>下班</button>
                <button type="button" class="pill${item.role === ITEM_ROLES.ATTACHMENT ? ' active' : ''}" data-role-val="${ITEM_ROLES.ATTACHMENT}">附件</button>
              `;

          const expanded = expandedPhotoActions.has(item.id);
          const actionsId = 'batch-actions-' + item.id;
          row.classList.add('batch-photo-entry');
          row.innerHTML = `
            <button type="button" class="photo-thumb" data-action="view-thumb" aria-label="预览 ${escapeHtml(item.fileName || '照片')}">
              ${thumbUrl ? `<img src="${escapeHtml(thumbUrl)}" alt="" loading="lazy" decoding="async" />` : icons.photo}
            </button>
            <label class="batch-photo-time">
              <strong data-role="batch-item-time">${escapeHtml(hasValidTime ? item.time : '待填时间')}</strong>
              <input type="time" value="${escapeHtml(hasValidTime ? item.time : '')}" aria-label="手动调整拍摄时间" data-role="item-time-adjust" data-testid="batch-item-time-input" />
            </label>
            <div class="pill-group batch-photo-roles${group.splitTwoSegments ? ' split-roles' : ''}">${roleButtonsHtml}</div>
            <button type="button" class="btn btn-ghost batch-photo-toggle" aria-label="照片选项" aria-controls="${escapeHtml(actionsId)}" aria-expanded="${expanded}">⋯</button>
            <div id="${escapeHtml(actionsId)}" class="batch-photo-actions"${expanded ? '' : ' hidden'}>
                <small>${escapeHtml(item.fileName || '相册图片')}${item.isOvernightMerged ? ' · 次日跨夜' : ''}</small>
                <label>归档日期 <input type="date" class="input batch-item-date-input" value="${escapeHtml(group.workDate)}" aria-label="修改照片归档日期" data-role="batch-item-date" data-testid="batch-item-date-input" /></label>
                ${itemBlob ? `<button type="button" class="btn btn-secondary btn-sm" data-action="save-batch-photo" data-testid="btn-save-batch-photo" title="${escapeHtml(getPhotoSavePathLabel())}">保存到相册</button>` : ''}
                <button type="button" class="btn btn-ghost btn-sm" data-action="delete-batch-photo" data-testid="delete-batch-photo">移除照片</button>
                ${item.locationName || item.locationStatus ? `<small>${escapeHtml(item.locationName || item.locationStatus)}</small>` : ''}
            </div>
            ${!hasValidTime ? `<div class="batch-adjust-warn" data-testid="batch-item-time-unrecognized">${escapeHtml(UNRECOGNIZED_TIME_MESSAGE)}</div>` : ''}
          `;

          const photoActions = row.querySelector('.batch-photo-actions');
          const photoToggle = row.querySelector('.batch-photo-toggle');
          photoToggle.addEventListener('click', () => {
            const willExpand = photoActions.hidden;
            if (willExpand) expandedPhotoActions.add(item.id);
            else expandedPhotoActions.delete(item.id);
            photoActions.hidden = !willExpand;
            photoToggle.setAttribute('aria-expanded', String(willExpand));
          });

          const itemDateInp = row.querySelector('[data-role="batch-item-date"]');
          if (itemDateInp) {
            itemDateInp.addEventListener('change', () => {
              const nextDate = itemDateInp.value;
              if (!isValidDateString(nextDate)) {
                itemDateInp.value = group.workDate;
                return;
              }
              if (nextDate === group.workDate) return;
              handleInlineFieldUpdate(item.id, { workDate: nextDate });
              showToast(`已改归档至 ${nextDate}，预览工时已更新`, 'success', 2400);
            });
          }

          const thumbEl = row.querySelector('[data-action="view-thumb"]');
          if (thumbEl && (itemBlob || thumbUrl)) {
            thumbEl.addEventListener('click', () => {
              openPhotoViewer({
                url: thumbUrl,
                blob: itemBlob,
                filename: buildWatermarkPhotoFilename({
                  workDate: group.workDate,
                  timeStr: item.time || '',
                }),
                title: `${group.workDate} ${item.time || ''}`,
              });
            });
          }

          const groupSaveBtn = row.querySelector('[data-action="save-batch-photo"]');
          if (groupSaveBtn && itemBlob) {
            groupSaveBtn.addEventListener('click', async (ev) => {
              ev.stopPropagation();
              if (groupSaveBtn.disabled) return;
              groupSaveBtn.disabled = true;
              try {
                const res = await savePhotoToDevice(itemBlob, {
                  filename: buildWatermarkPhotoFilename({
                    workDate: group.workDate,
                    timeStr: item.time || '',
                  }),
                  workDate: group.workDate,
                });
                if (!closed && !res.cancelled && res.message) {
                  showToast(res.message, res.ok ? 'success' : 'error', 3400);
                }
              } finally {
                groupSaveBtn.disabled = false;
              }
            });
          }

          row.querySelector('[data-action="delete-batch-photo"]').addEventListener('click', (ev) => {
            ev.stopPropagation();
            handleRemoveItem(item.id);
          });

          const timeEditInp = row.querySelector('[data-role="item-time-adjust"]');
          timeEditInp.addEventListener('change', () => {
            const value = timeEditInp.value;
            if (!value || parseTimeToMinutes(value) !== null) {
              handleInlineFieldUpdate(item.id, { time: value || null });
            }
          });
          if (showTimeCandidates && item.timeCandidates?.length) {
            const candidates = document.createElement('div');
            candidates.className = 'candidate-chips';
            for (const candidate of item.timeCandidates) {
              const chip = document.createElement('button');
              chip.type = 'button';
              chip.className = `pill${item.time === candidate.value ? ' active' : ''}`;
              chip.textContent = `${candidate.value} · ${formatCandidateSourcesLabel(candidate.sources, { isSecondary: Boolean(candidate.isSecondary) })}`;
              chip.onclick = () => handleInlineFieldUpdate(item.id, { time: candidate.value });
              candidates.append(chip);
            }
            photoActions.append(candidates);
          }

          row.querySelectorAll('[data-role-val]').forEach((btn) => {
            btn.setAttribute('aria-pressed', String(btn.dataset.roleVal === item.role));
            btn.addEventListener('click', () => {
              const nextRole = btn.dataset.roleVal;
              if (nextRole === item.role) return;
              try {
                plan = setBatchItemRole(plan, group.workDate, item.id, nextRole);
                renderPlan();
              } catch (err) {
                showToast(err?.message || '角色切换失败', 'error');
              }
            });
          });

          itemsWrap.appendChild(row);
        }

        card.appendChild(itemsWrap);
        if (daySettings.children.length > 1) card.appendChild(daySettings);
        daysSection.appendChild(day);
      }

      contentBox.appendChild(daysSection);
    }

    updateCommitButtonState();
  }

  cancelParseBtn.addEventListener('click', () => {
    if (abortController) {
      abortController.abort();
    }
    terminateIdleOcrWorkers().catch(() => {});
  });

  async function parseFilesIntoPlan(files, { skipDuplicateCheck = false } = {}) {
    if (closed || parsing || committing || !Array.isArray(files) || files.length === 0) return;

    ocrWarning = '';
    if (!skipDuplicateCheck) {
      lastInterceptedDuplicates = [];
    }
    parsing = true;
    updateCommitButtonState();

    abortController = new AbortController();
    setVisible(progressBox, true);
    progressBox.style.display = 'flex';
    progressText.textContent = `正在解析第 0 / ${files.length} 张…`;
    progressFill.style.width = '0%';
    renderDupWarningBanner();
    setVisible(ocrWarningEl, false);
    if (!plan) {
      renderPlan();
    }

    try {
      const preState = store.getState();
      const { hashes: existingHashes, hashSources: existingHashSources } = skipDuplicateCheck
        ? { hashes: new Set(), hashSources: new Map() }
        : await collectFreshExistingHashState();
      if (closed) return;

      const effectiveNowMs = typeof store.getNowMs === 'function' ? store.getNowMs() : Date.now();
      const result = await parseBatchPhotosSerial(files, {
        signal: abortController.signal,
        savedLocations: preState.locations || [],
        existingHashes,
        existingHashSources,
        skipDuplicateCheck,
        reuseWorkers: true,
        nowMs: effectiveNowMs,
        onProgress: ({ index, total, fileName }) => {
          if (closed) return;
          const pct = total > 0 ? Math.round((index / total) * 100) : 0;
          progressText.textContent = `正在解析第 ${index} / ${total} 张：${fileName || ''}`;
          progressFill.style.width = `${pct}%`;
        },
      });

      if (closed) return;

      parsing = false;
      abortController = null;
      setVisible(progressBox, false);

      if (result.ocrFailed && result.errorMessage) {
        ocrWarning = result.errorMessage;
      }

      // Duplicate photo interception warning banner with explicit conflict source + one-click override
      if (Array.isArray(result.duplicates) && result.duplicates.length > 0) {
        lastInterceptedDuplicates = result.duplicates;
        const first = result.duplicates[0];
        const toastSummary =
          result.duplicates.length === 1
            ? `已拦截 ${first.fileName || '照片'}（${first.conflictDetail || '重复照片'}），可点「忽略重复，仍要导入」放行`
            : `已拦截 ${result.duplicates.length} 张重复照片，可查看冲突来源或点「忽略重复，仍要导入」`;
        showToast(toastSummary, 'warning', 4500);
      }

      const state = store.getState();
      const defaultRuleSnapshot =
        state.settings?.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT;

      const readableItems = result.items.filter(item => Boolean(item.photoData?.blob));
      if (readableItems.length !== result.items.length) {
        const names = result.items.filter(item => !item.photoData?.blob).map(item => item.fileName);
        const shown = names.slice(0, 3).join('、');
        const suffix = names.length > 3 ? '等 ' + names.length + ' 张' : '';
        ocrWarning = [ocrWarning, '无法读取 ' + shown + suffix + '，请重新选择原图。这些照片未加入待入库列表。']
          .filter(Boolean).join(' ');
      }
      if (readableItems.length > 0) {
        const items = skipDuplicateCheck
          ? readableItems.map(item => ({ ...item, allowDuplicate: true }))
          : readableItems;
        plan = mergeBatchItemsIntoPlan(plan, items, {
          existingByDate: state.recordsByDate || {},
          dayOverrides: state.dayOverrides || {},
          defaultRuleSnapshot,
          weekendWorkMode: state.settings?.weekendWorkMode || 'overtime',
          baseLunchStart: defaultRuleSnapshot.lunchStart || '12:00',
          autoArchiveDateOnly: true,
          nowMs: effectiveNowMs,
        });
      }

      if (result.cancelled) {
        showToast(
          readableItems.length > 0
            ? '已取消，保留已解析的 ' + readableItems.length + ' 张照片'
            : '已取消本次批量解析',
          'info',
        );
      } else if (skipDuplicateCheck && readableItems.length > 0) {
        showToast('已忽略重复并加入 ' + readableItems.length + ' 张照片', 'success', 3200);
      }

      renderPlan();
    } catch (err) {
      if (closed) return;
      parsing = false;
      abortController = null;
      setVisible(progressBox, false);
      showToast(err?.message || '批量解析失败', 'error');
      renderPlan();
    }
  }

  // Incremental merge (preserves existing photos & edits, auto-archives dated photos)
  fileInput.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (files.length === 0) return;
    await parseFilesIntoPlan(files, { skipDuplicateCheck: false });
  });

  commitBtn.addEventListener('click', async () => {
    if (committing || parsing || !plan || store.getState().saving) return;

    const overlapGroup = plan.dayGroups.find(
      (g) => g.conflictPolicy !== CONFLICT_POLICIES.SKIP && Boolean(g.segmentOverlapError),
    );
    if (overlapGroup) {
      showToast(`${overlapGroup.workDate}：${overlapGroup.segmentOverlapError}`, 'error', 4200);
      return;
    }

    const activeDayCount = plan.dayGroups.filter(
      (g) => g.conflictPolicy !== CONFLICT_POLICIES.SKIP,
    ).length;

    committing = true;
    updateCommitButtonState();

    try {
      if (plan.pendingItems.length > 0) {
        const proceed = await openConfirmDialog({
          title: '部分照片未识别拍摄日期',
          message: `还有 ${plan.pendingItems.length} 张照片未选归档日期。继续入库将正常保存已归档的 ${activeDayCount} 天照片，未归档照片会被跳过。确定继续吗？`,
          confirmText: '跳过未归档并入库',
          cancelText: '返回微调',
        });
        if (!proceed) return;
      }
      if (closed) return;
      commitBtn.textContent = '正在入库…';
      const summary = await store.commitBatchPlan(plan);
      committed = true;
      const parts = [];
      if (summary.createdDays > 0) parts.push(`新增 ${summary.createdDays} 天`);
      if (summary.overwrittenDays > 0) parts.push(`覆盖 ${summary.overwrittenDays} 天`);
      if (summary.appendedDays > 0) parts.push(`追加附件 ${summary.appendedDays} 天`);
      if (summary.savedPhotos > 0) parts.push(`保存 ${summary.savedPhotos} 张照片`);
      const successMessage = parts.length > 0 ? '批量入库完成：' + parts.join('，') : '已完成批量导入';
      showToast(
        summary.needsRefresh ? successMessage + '。请刷新页面查看最新记录。' : successMessage,
        'success',
        3500,
      );
      sheet.close();
    } catch (err) {
      showToast(err?.message || '批量入库失败', 'error', 3600);
    } finally {
      committing = false;
      if (!closed) updateCommitButtonState();
    }
  });

  renderPlan();
  return sheet;
}

import { formatLocalDate, formatLocalTime, MS_PER_DAY } from '../core/date.js';
import { formatMinutesToChineseDuration } from '../core/calc.js';
import { isIosDevice } from '../core/media-share.js';
import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  getActiveSegment,
  getActivePreviewCalc,
} from '../core/status.js';
import {
  escapeHtml,
  showToast,
  openSheet,
  openConfirmDialog,
  formatChineseWeekday,
} from './components.js';
import {
  openClockInFlow,
  openAddSegmentFlow,
  openClockOutFlow,
  openCompOffFlow,
} from './clock-flow.js';
import { openBatchImportFlow } from './batch-flow.js';

const BACKUP_REMINDER_DAYS = 30;
let iosA2hsDismissed = false;
let homeLiveTickTimerId = null;

function clearHomeLiveTimer() {
  if (homeLiveTickTimerId !== null) {
    window.clearInterval(homeLiveTickTimerId);
    homeLiveTickTimerId = null;
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLiveTimeWithSeconds(dateObj) {
  return `${pad2(dateObj.getHours())}:${pad2(dateObj.getMinutes())}:${pad2(dateObj.getSeconds())}`;
}

function formatActiveDurationWithSeconds(totalMinutes, nowMs) {
  const safeMins = Number.isFinite(totalMinutes) && totalMinutes > 0 ? Math.floor(totalMinutes) : 0;
  const secs = new Date(nowMs).getSeconds();
  const h = Math.floor(safeMins / 60);
  const m = safeMins % 60;
  if (h > 0) {
    return `${h}小时${m}分${pad2(secs)}秒`;
  }
  return `${m}分${pad2(secs)}秒`;
}

function isStandalonePwaMode() {
  if (typeof window === 'undefined') return false;
  if (window.navigator?.standalone === true) return true;
  try {
    return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
  } catch {
    return false;
  }
}

function getLiveNowMs(store, state) {
  if (typeof store?.getNowMs === 'function') {
    return store.getNowMs();
  }
  return state?.nowMs || Date.now();
}

function formatShortChineseDate(dateStr) {
  if (typeof dateStr !== 'string' || dateStr.length < 10) return dateStr || '';
  const m = Number(dateStr.slice(5, 7));
  const d = Number(dateStr.slice(8, 10));
  return `${m}月${d}日`;
}

/**
 * Opens the multi-active shift conflict resolution sheet.
 * Never auto-closes shifts: lets the user settle or mark missing one by one.
 */
function openConflictRepairSheet(store) {
  let sheet = null;
  let unsubscribe = null;

  const bodyEl = document.createElement('div');
  bodyEl.style.display = 'flex';
  bodyEl.style.flexDirection = 'column';
  bodyEl.style.gap = '12px';

  const renderList = () => {
    const state = store.getState();
    const activeRecords = state.activeScan?.activeRecords || [];

    if (activeRecords.length <= 1) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <p>班次冲突已解决，可正常打卡。</p>
        </div>
      `;
      return;
    }

    bodyEl.innerHTML = `
      <div class="settings-hint">检测到 ${activeRecords.length} 个进行中班次，请逐条处理：</div>
    `;

    const listEl = document.createElement('div');
    listEl.style.display = 'flex';
    listEl.style.flexDirection = 'column';
    listEl.style.gap = '10px';

    const nowMs = getLiveNowMs(store, state);

    for (const rec of activeRecords) {
      const card = document.createElement('div');
      card.className = 'settings-card';
      const preview = getActivePreviewCalc(rec, nowMs);
      const previewText = preview
        ? `预计 ${formatMinutesToChineseDuration(preview.totalMinutes)}`
        : '进行中';

      card.innerHTML = `
        <div>
          <strong>${escapeHtml(rec.workDate)} ${escapeHtml(formatChineseWeekday(rec.workDate))}</strong>
          <div style="font-size:13px;color:var(--ink-muted);margin-top:4px;">上班 ${escapeHtml(rec.clockIn || '--:--')} · ${escapeHtml(previewText)}${rec.locationName ? ` · ${escapeHtml(rec.locationName)}` : ''}</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <button type="button" class="btn btn-primary btn-sm" data-action="settle">补打下班</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="missing">标为缺卡</button>
        </div>
      `;

      card.querySelector('[data-action="settle"]').addEventListener('click', () => {
        sheet?.close();
        openClockOutFlow(store, { targetRecord: rec });
      });

      card.querySelector('[data-action="missing"]').addEventListener('click', async () => {
        const ok = await openConfirmDialog({
          title: '标为缺卡',
          message: `确定将 ${rec.workDate}（上班 ${rec.clockIn}）标为缺卡吗？`,
          confirmText: '确认标缺卡',
          danger: true,
        });
        if (!ok) return;
        try {
          await store.markManualMissing(rec.workDate);
          showToast(`已将 ${rec.workDate} 标为缺卡`, 'success');
        } catch (err) {
          showToast(err?.message || '操作失败', 'error');
        }
      });

      listEl.appendChild(card);
    }

    bodyEl.appendChild(listEl);
  };

  renderList();
  unsubscribe = store.subscribe(renderList);

  sheet = openSheet({
    title: '班次冲突修复',
    bodyEl,
    onClose: () => {
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    },
  });

  return sheet;
}

/**
 * Renders the Home (打卡) tab with a crisp utilitarian focal card, clear primary/secondary hierarchy,
 * flat 3-column metrics ledger, and compact tool row.
 */
export function renderHomeTab(containerEl, store) {
  clearHomeLiveTimer();
  const state = store.getState();
  const nowMs = getLiveNowMs(store, state);
  const nowDateObj = new Date(nowMs);
  const todayDate = formatLocalDate(nowDateObj);
  const nowTimeWithSecStr = formatLiveTimeWithSeconds(nowDateObj);
  const stats = state.stats || {
    today: { totalMinutes: 0 },
    week: { totalMinutes: 0 },
    month: { totalMinutes: 0 },
  };
  const activeScan = state.activeScan || {
    activeRecords: [],
    activeCount: 0,
    hasConflict: false,
  };
  const activeRecords = activeScan.activeRecords || [];
  const activeCount = activeScan.activeCount || 0;
  const hasConflict = Boolean(activeScan.hasConflict);
  const todayRecord = state.recordsByDate?.[todayDate] || null;
  const todayStatus = todayRecord ? deriveRecordStatus(todayRecord, nowMs) : null;
  const canAddTodaySegment =
    activeCount === 0 && !hasConflict && todayStatus === RECORD_STATUS.COMPLETE;

  containerEl.innerHTML = '';

  // 0a. Non-standalone iOS prompt to add to Home Screen
  if (!iosA2hsDismissed && isIosDevice() && !isStandalonePwaMode()) {
    const iosBanner = document.createElement('section');
    iosBanner.className = 'home-tip-banner';
    iosBanner.dataset.testid = 'ios-a2hs-banner';
    iosBanner.innerHTML = `
      <span class="home-tip-text">点底部分享 →「添加到主屏幕」，避免数据被清理。</span>
      <button type="button" class="btn btn-ghost btn-sm home-tip-close" data-action="dismiss-a2hs" aria-label="忽略提示">知道了</button>
    `;
    iosBanner.querySelector('[data-action="dismiss-a2hs"]').addEventListener('click', () => {
      iosA2hsDismissed = true;
      iosBanner.remove();
    });
    containerEl.appendChild(iosBanner);
  }

  // 0b. Over-30-day backup reminder
  const allRecords = Array.isArray(state.records) ? state.records : [];
  const lastBackupAt = typeof state.lastBackupAt === 'number' ? state.lastBackupAt : null;
  let backupOverdue = false;
  if (allRecords.length > 0) {
    if (lastBackupAt !== null) {
      backupOverdue = nowMs - lastBackupAt > BACKUP_REMINDER_DAYS * MS_PER_DAY;
    } else {
      const oldestCreated = allRecords.reduce((min, r) => {
        const ts = typeof r?.createdAt === 'number' ? r.createdAt : Infinity;
        return ts < min ? ts : min;
      }, Infinity);
      backupOverdue = Number.isFinite(oldestCreated) && nowMs - oldestCreated > BACKUP_REMINDER_DAYS * MS_PER_DAY;
    }
  }
  if (backupOverdue) {
    const backupBanner = document.createElement('section');
    backupBanner.className = 'home-tip-banner home-tip-banner-warn';
    backupBanner.dataset.testid = 'backup-overdue-banner';
    backupBanner.innerHTML = `
      <span class="home-tip-text">已超 30 天未备份，建议导出 JSON 备份。</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="goto-backup">去备份</button>
    `;
    backupBanner.querySelector('[data-action="goto-backup"]').addEventListener('click', () => {
      document.querySelector('[data-tab="settings"]')?.click();
    });
    containerEl.appendChild(backupBanner);
  }

  // 1. Multi-active conflict banner (only when > 1 active shifts)
  if (hasConflict) {
    const conflictBanner = document.createElement('section');
    conflictBanner.className = 'conflict-banner';
    conflictBanner.dataset.testid = 'conflict-banner';
    conflictBanner.innerHTML = `
      <div>
        <strong>检测到 ${activeCount} 个进行中班次</strong>
        <p style="margin-top:4px;">请先处理冲突后再开启新班。</p>
      </div>
      <button type="button" class="btn btn-danger btn-sm" data-action="repair-conflict">班次冲突修复</button>
    `;
    conflictBanner.querySelector('[data-action="repair-conflict"]').addEventListener('click', () => {
      openConflictRepairSheet(store);
    });
    containerEl.appendChild(conflictBanner);
  }

  // 2. Primary Attendance Desk (Hero Card: clear status + focal clock/shift + primary CTA)
  const heroCard = document.createElement('section');
  heroCard.className = 'home-hero';

  const dateCaption = `${formatShortChineseDate(todayDate)} ${formatChineseWeekday(todayDate)}`;
  let liveTargetEl = null;
  let liveActiveRec = null;

  if (activeCount === 1) {
    const activeRec = activeRecords[0];
    liveActiveRec = activeRec;
    const preview = getActivePreviewCalc(activeRec, nowMs);
    const previewDuration = formatActiveDurationWithSeconds(
      preview ? preview.totalMinutes : 0,
      nowMs,
    );
    const isOvernightFromYesterday = activeRec.workDate !== todayDate;
    const segs = getRecordSegments(activeRec);
    const activeSeg = getActiveSegment(activeRec);
    const isMultiSeg = segs.length > 1;
    const displayClockIn = activeSeg?.clockIn || activeRec.clockIn || '--:--';
    const shiftStatusLabel = isOvernightFromYesterday
      ? '跨夜进行中'
      : isMultiSeg
        ? `第${segs.length}段进行中`
        : '班次进行中';

    const activePanel = document.createElement('div');
    activePanel.className = 'home-hero-body';
    activePanel.dataset.testid = 'active-shift-card';
    activePanel.innerHTML = `
      <div class="home-hero-top">
        <span class="home-hero-date">${escapeHtml(dateCaption)}</span>
        <span class="home-status-pill home-status-active"><span class="home-live-dot"></span>${escapeHtml(shiftStatusLabel)}</span>
      </div>
      <div class="home-hero-figure" data-testid="active-preview-hours">预计 ${escapeHtml(previewDuration)}</div>
      <div class="home-hero-meta">
        <span>上班 ${escapeHtml(isOvernightFromYesterday ? `${formatShortChineseDate(activeRec.workDate)} ` : '')}${escapeHtml(displayClockIn)}</span>
        ${activeRec.locationName ? `<span>· ${escapeHtml(activeRec.locationName)}</span>` : ''}
      </div>
    `;
    liveTargetEl = activePanel.querySelector('[data-testid="active-preview-hours"]');
    heroCard.appendChild(activePanel);
  } else {
    let statusBadgeText = '未打卡';
    let statusBadgeClass = 'home-status-idle';
    let metaHtml = '';

    if (todayStatus === RECORD_STATUS.COMPLETE) {
      statusBadgeText = '今日已打卡';
      statusBadgeClass = 'home-status-done';
      const segs = getRecordSegments(todayRecord);
      const segSummary = segs
        .filter((s) => s.clockIn && s.clockOut)
        .map((s) => `${s.clockIn}–${s.clockOut}`)
        .join(' / ');
      metaHtml = `
        <div class="home-hero-meta">
          <span>${escapeHtml(segSummary || '已完成')}</span>
          ${todayRecord?.locationName ? `<span>· ${escapeHtml(todayRecord.locationName)}</span>` : ''}
        </div>
      `;
    } else if (todayStatus === RECORD_STATUS.NO_WORK) {
      statusBadgeText = '今日调休';
      statusBadgeClass = 'home-status-rest';
    } else if (todayStatus === RECORD_STATUS.MISSING) {
      statusBadgeText = '今日缺卡';
      statusBadgeClass = 'home-status-warn';
    } else if (state.settings?.lastLocationName) {
      metaHtml = `<div class="home-hero-meta"><span>常用地点：${escapeHtml(state.settings.lastLocationName)}</span></div>`;
    }

    const idlePanel = document.createElement('div');
    idlePanel.className = 'home-hero-body';
    idlePanel.innerHTML = `
      <div class="home-hero-top">
        <span class="home-hero-date">${escapeHtml(dateCaption)}</span>
        <span class="home-status-pill ${statusBadgeClass}">${escapeHtml(statusBadgeText)}</span>
      </div>
      <div class="home-hero-clock" data-testid="home-live-clock">${escapeHtml(nowTimeWithSecStr)}</div>
      ${metaHtml}
    `;
    liveTargetEl = idlePanel.querySelector('[data-testid="home-live-clock"]');
    heroCard.appendChild(idlePanel);
  }

  const todaySettledRow = document.createElement('div');
  todaySettledRow.className = 'home-hero-today-row';
  todaySettledRow.innerHTML = `
    <span class="home-hero-today-label">今日已结算</span>
    <strong class="home-hero-today-value" data-testid="stat-today">${escapeHtml(formatMinutesToChineseDuration(stats.today?.totalMinutes ?? 0))}</strong>
  `;
  heroCard.appendChild(todaySettledRow);

  // 3. Equal-Weight Formal Metrics Cards (本周 / 本月) + isolated active preview subtitle
  const initialActivePreviewMins =
    activeCount === 1
      ? (getActivePreviewCalc(activeRecords[0], nowMs)?.totalMinutes ?? 0)
      : 0;
  const activeSubText =
    activeCount === 1
      ? `含今日进行中约 +${formatMinutesToChineseDuration(initialActivePreviewMins)}`
      : '';

  const statsGrid = document.createElement('section');
  statsGrid.className = 'home-metrics-grid';
  statsGrid.setAttribute('aria-label', '工时统计');
  statsGrid.innerHTML = `
    <div class="home-metric-card">
      <span class="home-metric-label">本周</span>
      <strong class="home-metric-value" data-testid="stat-week">${escapeHtml(formatMinutesToChineseDuration(stats.week?.totalMinutes ?? 0))}</strong>
      ${activeCount === 1 ? `<div class="home-metric-sub" data-role="week-active-sub">${escapeHtml(activeSubText)}</div>` : ''}
    </div>
    <div class="home-metric-card">
      <span class="home-metric-label">本月</span>
      <strong class="home-metric-value" data-testid="stat-month">${escapeHtml(formatMinutesToChineseDuration(stats.month?.totalMinutes ?? 0))}</strong>
      ${activeCount === 1 ? `<div class="home-metric-sub" data-role="month-active-sub">${escapeHtml(activeSubText)}</div>` : ''}
    </div>
  `;
  const weekSubEl = statsGrid.querySelector('[data-role="week-active-sub"]');
  const monthSubEl = statsGrid.querySelector('[data-role="month-active-sub"]');

  // Lightweight 1-second live tick updating ONLY text nodes (auto-stops when leaving Home tab)
  if (liveTargetEl && typeof window !== 'undefined') {
    let lastSubText = activeSubText;
    homeLiveTickTimerId = window.setInterval(() => {
      if (!document.body.contains(liveTargetEl)) {
        clearHomeLiveTimer();
        return;
      }
      const tickMs = getLiveNowMs(store, store.getState());
      if (liveActiveRec) {
        const nextPreview = getActivePreviewCalc(liveActiveRec, tickMs);
        const nextMins = nextPreview ? nextPreview.totalMinutes : 0;
        const nextText = formatActiveDurationWithSeconds(nextMins, tickMs);
        liveTargetEl.textContent = `预计 ${nextText}`;

        const nextSub = `含今日进行中约 +${formatMinutesToChineseDuration(nextMins)}`;
        if (nextSub !== lastSubText) {
          lastSubText = nextSub;
          if (weekSubEl) weekSubEl.textContent = nextSub;
          if (monthSubEl) monthSubEl.textContent = nextSub;
        }
      } else {
        liveTargetEl.textContent = formatLiveTimeWithSeconds(new Date(tickMs));
      }
    }, 1000);
  }

  // Primary & Secondary Action Stack (placed in bottom thumb-zone dock for one-handed reach)
  const actionsWrap = document.createElement('section');
  actionsWrap.className = 'home-action-dock home-hero-actions';
  actionsWrap.setAttribute('aria-label', '快捷打卡操作');

  if (hasConflict) {
    const repairBtn = document.createElement('button');
    repairBtn.type = 'button';
    repairBtn.className = 'btn btn-danger btn-block home-cta-primary';
    repairBtn.textContent = '修复班次冲突';
    repairBtn.addEventListener('click', () => openConflictRepairSheet(store));
    actionsWrap.appendChild(repairBtn);
  } else if (activeCount === 1) {
    const activeRec = activeRecords[0];

    const clockOutBtn = document.createElement('button');
    clockOutBtn.type = 'button';
    clockOutBtn.className = 'btn btn-primary btn-block home-cta-primary';
    clockOutBtn.dataset.testid = 'btn-clock-out';
    clockOutBtn.textContent = '下班打卡';
    clockOutBtn.addEventListener('click', () => {
      openClockOutFlow(store, { targetRecord: activeRec });
    });

    const missingAndNewBtn = document.createElement('button');
    missingAndNewBtn.type = 'button';
    missingAndNewBtn.className = 'btn btn-ghost btn-block home-cta-subtle';
    missingAndNewBtn.dataset.testid = 'btn-missing-and-new';
    missingAndNewBtn.textContent = '标缺卡并开启新班';
    missingAndNewBtn.addEventListener('click', async () => {
      const ok = await openConfirmDialog({
        title: '标缺卡并开启新班',
        message: `将 ${activeRec.workDate}（上班 ${activeRec.clockIn}）标为缺卡，并立即开启新班？`,
        confirmText: '确认并开启',
      });
      if (!ok) return;
      try {
        await store.markManualMissing(activeRec.workDate);
        openClockInFlow(store);
      } catch (err) {
        showToast(err?.message || '操作失败', 'error');
      }
    });

    actionsWrap.appendChild(clockOutBtn);
    actionsWrap.appendChild(missingAndNewBtn);
  } else {
    const clockInBtn = document.createElement('button');
    clockInBtn.type = 'button';
    clockInBtn.className = 'btn btn-primary btn-block home-cta-primary';
    clockInBtn.dataset.testid = 'btn-clock-in';
    clockInBtn.textContent = '上班打卡';
    clockInBtn.addEventListener('click', () => openClockInFlow(store));

    const secondaryRow = document.createElement('div');
    secondaryRow.className = 'home-cta-secondary-row';

    const clockOutBtn = document.createElement('button');
    clockOutBtn.type = 'button';
    clockOutBtn.className = 'btn btn-secondary home-cta-secondary';
    clockOutBtn.dataset.testid = 'btn-clock-out';
    clockOutBtn.textContent = '下班打卡';
    clockOutBtn.addEventListener('click', () => openClockOutFlow(store));
    secondaryRow.appendChild(clockOutBtn);

    if (canAddTodaySegment) {
      const addSegBtn = document.createElement('button');
      addSegBtn.type = 'button';
      addSegBtn.className = 'btn btn-secondary home-cta-secondary';
      addSegBtn.dataset.testid = 'btn-add-segment';
      addSegBtn.textContent = '+ 再加一段';
      addSegBtn.addEventListener('click', () => {
        openAddSegmentFlow(store, { targetRecord: todayRecord });
      });
      secondaryRow.appendChild(addSegBtn);
    }

    actionsWrap.appendChild(clockInBtn);
    actionsWrap.appendChild(secondaryRow);
  }

  // Hierarchy: Hero > Primary Punch Actions > Week/Month Formal Metrics > Grouped Tools
  containerEl.appendChild(heroCard);
  containerEl.appendChild(actionsWrap);
  containerEl.appendChild(statsGrid);

  // 4. iOS Settings Grouped Utility List (调休 / 批量导图)
  const chevronSvg = `
    <svg class="home-tool-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6"></polyline>
    </svg>
  `;

  const quickActions = document.createElement('section');
  quickActions.className = 'home-tools-bar';
  quickActions.setAttribute('aria-label', '快捷工具');

  const compOffBtn = document.createElement('button');
  compOffBtn.type = 'button';
  compOffBtn.className = 'home-tool-btn';
  compOffBtn.dataset.testid = 'btn-comp-off';
  compOffBtn.innerHTML = `
    <svg class="home-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="18" rx="2"></rect>
      <line x1="16" y1="2" x2="16" y2="6"></line>
      <line x1="8" y1="2" x2="8" y2="6"></line>
      <line x1="3" y1="10" x2="21" y2="10"></line>
    </svg>
    <span class="home-tool-label">调休</span>
    ${chevronSvg}
  `;
  compOffBtn.addEventListener('click', () => openCompOffFlow(store));

  const batchBtn = document.createElement('button');
  batchBtn.type = 'button';
  batchBtn.className = 'home-tool-btn';
  batchBtn.dataset.testid = 'btn-batch-import';
  batchBtn.innerHTML = `
    <svg class="home-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2"></rect>
      <circle cx="8.5" cy="10.5" r="1.5"></circle>
      <path d="M21 15l-5-5L5 19"></path>
    </svg>
    <span class="home-tool-label">批量导图</span>
    ${chevronSvg}
  `;
  batchBtn.addEventListener('click', () => openBatchImportFlow(store));

  quickActions.appendChild(compOffBtn);
  quickActions.appendChild(batchBtn);
  containerEl.appendChild(quickActions);
}

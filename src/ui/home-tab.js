import { formatLocalDate, MS_PER_DAY } from '../core/date.js';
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
          <p>班次冲突已解决，现在可以正常打卡。</p>
        </div>
      `;
      return;
    }

    bodyEl.innerHTML = `
      <div class="settings-hint">检测到 ${activeRecords.length} 条进行中班次，系统不会自动关闭任何班次。请逐条补打下班或标为缺卡：</div>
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
        ? `进行中 · 预计 ${formatMinutesToChineseDuration(preview.totalMinutes)}`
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
          message: `确定将 ${rec.workDate}（上班 ${rec.clockIn}）标为缺卡吗？原上班时间会保留，后续可在日历补录。`,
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
 * Renders the ultra-minimal Home (打卡) tab directly into containerEl (.app-main).
 */
export function renderHomeTab(containerEl, store) {
  const state = store.getState();
  const nowMs = getLiveNowMs(store, state);
  const todayDate = formatLocalDate(new Date(nowMs));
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

  containerEl.innerHTML = '';

  // 0a. Non-standalone iOS prompt to add to Home Screen (prevents iOS 7-day Safari storage eviction)
  if (!iosA2hsDismissed && isIosDevice() && !isStandalonePwaMode()) {
    const iosBanner = document.createElement('section');
    iosBanner.className = 'home-tip-banner';
    iosBanner.dataset.testid = 'ios-a2hs-banner';
    iosBanner.innerHTML = `
      <span class="home-tip-text">iPhone 网页模式可能被系统清理缓存，建议点底部分享 →「添加到主屏幕」持久保存工时数据。</span>
      <button type="button" class="btn btn-ghost btn-sm home-tip-close" data-action="dismiss-a2hs" aria-label="忽略提示">知道了</button>
    `;
    iosBanner.querySelector('[data-action="dismiss-a2hs"]').addEventListener('click', () => {
      iosA2hsDismissed = true;
      iosBanner.remove();
    });
    containerEl.appendChild(iosBanner);
  }

  // 0b. Over-30-day backup reminder when user has saved records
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
      <span class="home-tip-text">已超过 30 天未导出 JSON 备份，建议前往「设置」导出一次备份以防数据丢失。</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="goto-backup">去备份</button>
    `;
    backupBanner.querySelector('[data-action="goto-backup"]').addEventListener('click', () => {
      document.querySelector('[data-tab="settings"]')?.click();
    });
    containerEl.appendChild(backupBanner);
  }

  // 1. Compact 1-line live stats bar (ONLY formal complete hours!)
  const statsBar = document.createElement('section');
  statsBar.className = 'stats-strip';
  statsBar.setAttribute('aria-label', '工时统计');
  statsBar.innerHTML = `
    <div class="stat-item">
      <span class="stat-label">今日</span>
      <strong class="stat-value" data-testid="stat-today">${escapeHtml(formatMinutesToChineseDuration(stats.today?.totalMinutes ?? 0))}</strong>
    </div>
    <div class="stat-item">
      <span class="stat-label">本周</span>
      <strong class="stat-value" data-testid="stat-week">${escapeHtml(formatMinutesToChineseDuration(stats.week?.totalMinutes ?? 0))}</strong>
    </div>
    <div class="stat-item">
      <span class="stat-label">本月</span>
      <strong class="stat-value" data-testid="stat-month">${escapeHtml(formatMinutesToChineseDuration(stats.month?.totalMinutes ?? 0))}</strong>
    </div>
  `;
  containerEl.appendChild(statsBar);

  // 2. Multi-active conflict banner (> 1 active shifts)
  if (hasConflict) {
    const conflictBanner = document.createElement('section');
    conflictBanner.className = 'conflict-banner';
    conflictBanner.dataset.testid = 'conflict-banner';
    conflictBanner.innerHTML = `
      <div>
        <strong>检测到 ${activeCount} 个进行中班次</strong>
        <p style="margin-top:4px;">为避免工时错乱，系统不会自动关闭任何班次，请先修复后再开启新班。</p>
      </div>
      <button type="button" class="btn btn-danger btn-sm" data-action="repair-conflict">班次冲突修复</button>
    `;
    conflictBanner.querySelector('[data-action="repair-conflict"]').addEventListener('click', () => {
      openConflictRepairSheet(store);
    });
    containerEl.appendChild(conflictBanner);
  }

  // 3. Single Active Shift Card (ONLY visible when 1 active shift exists, incl. overnight)
  if (activeCount === 1) {
    const activeRec = activeRecords[0];
    const preview = getActivePreviewCalc(activeRec, nowMs);
    const previewDuration = formatMinutesToChineseDuration(preview ? preview.totalMinutes : 0);
    const isOvernightFromYesterday = activeRec.workDate !== todayDate;
    const segs = getRecordSegments(activeRec);
    const activeSeg = getActiveSegment(activeRec);
    const isMultiSeg = segs.length > 1;
    const displayClockIn = activeSeg?.clockIn || activeRec.clockIn || '--:--';

    const activeCard = document.createElement('section');
    activeCard.className = 'active-card';
    activeCard.dataset.testid = 'active-shift-card';
    activeCard.innerHTML = `
      <div class="active-card-head">
        <span>${
          isOvernightFromYesterday
            ? '跨夜班次进行中'
            : isMultiSeg
              ? `第 ${segs.length} 段班次进行中`
              : '当前班次进行中'
        }</span>
        ${isMultiSeg ? `<span class="tag tag-gps">当日共 ${segs.length} 段</span>` : ''}
      </div>
      <div class="active-preview" data-testid="active-preview-hours">进行中 · 预计 ${escapeHtml(previewDuration)}</div>
      <div class="active-meta">
        <span>${isMultiSeg ? '本段上班' : '上班'}：${escapeHtml(activeRec.workDate)} ${escapeHtml(formatChineseWeekday(activeRec.workDate))} ${escapeHtml(displayClockIn)}</span>
        ${activeRec.locationName ? `<span>地点：${escapeHtml(activeRec.locationName)}</span>` : ''}
      </div>
    `;

    containerEl.appendChild(activeCard);
  }

  // 4. Two prominent primary buttons
  const primaryActions = document.createElement('section');
  primaryActions.className = 'primary-actions';

  if (hasConflict) {
    const repairBtn = document.createElement('button');
    repairBtn.type = 'button';
    repairBtn.className = 'btn btn-danger btn-block';
    repairBtn.style.minHeight = '64px';
    repairBtn.textContent = '先处理班次冲突修复';
    repairBtn.addEventListener('click', () => openConflictRepairSheet(store));
    primaryActions.appendChild(repairBtn);
  } else if (activeCount === 1) {
    const activeRec = activeRecords[0];

    const clockOutBtn = document.createElement('button');
    clockOutBtn.type = 'button';
    clockOutBtn.className = 'btn-clock-out btn-primary';
    clockOutBtn.dataset.testid = 'btn-clock-out';
    clockOutBtn.innerHTML = `
      <span>下班打卡</span>
      <small>结束当前班次</small>
    `;
    clockOutBtn.addEventListener('click', () => {
      openClockOutFlow(store, { targetRecord: activeRec });
    });

    const missingAndNewBtn = document.createElement('button');
    missingAndNewBtn.type = 'button';
    missingAndNewBtn.className = 'btn btn-secondary';
    missingAndNewBtn.style.minHeight = '82px';
    missingAndNewBtn.style.borderRadius = 'var(--radius-lg)';
    missingAndNewBtn.style.flexDirection = 'column';
    missingAndNewBtn.style.gap = '4px';
    missingAndNewBtn.dataset.testid = 'btn-missing-and-new';
    missingAndNewBtn.innerHTML = `
      <span>标缺卡并开启新班</span>
      <small style="font-size:12px;font-weight:500;color:var(--ink-muted);">忘记打上个下班卡</small>
    `;
    missingAndNewBtn.addEventListener('click', async () => {
      const ok = await openConfirmDialog({
        title: '标缺卡并开启新班',
        message: `将 ${activeRec.workDate}（上班 ${activeRec.clockIn}）标记为缺卡，然后立即开启新上班打卡？`,
        confirmText: '确认并开启新班',
      });
      if (!ok) return;
      try {
        await store.markManualMissing(activeRec.workDate);
        openClockInFlow(store);
      } catch (err) {
        showToast(err?.message || '操作失败', 'error');
      }
    });

    primaryActions.appendChild(clockOutBtn);
    primaryActions.appendChild(missingAndNewBtn);
  } else {
    const clockInBtn = document.createElement('button');
    clockInBtn.type = 'button';
    clockInBtn.className = 'btn-clock-in';
    clockInBtn.dataset.testid = 'btn-clock-in';
    clockInBtn.innerHTML = `
      <span>上班打卡</span>
      <small>拍照或直接记上班</small>
    `;
    clockInBtn.addEventListener('click', () => openClockInFlow(store));

    const clockOutBtn = document.createElement('button');
    clockOutBtn.type = 'button';
    clockOutBtn.className = 'btn-clock-out';
    clockOutBtn.dataset.testid = 'btn-clock-out';
    clockOutBtn.innerHTML = `
      <span>下班打卡</span>
      <small>补录上班或记下班</small>
    `;
    clockOutBtn.addEventListener('click', () => openClockOutFlow(store));

    primaryActions.appendChild(clockInBtn);
    primaryActions.appendChild(clockOutBtn);
  }

  containerEl.appendChild(primaryActions);

  // 4.5 Lightweight '+ 再加一段' entry ONLY when 0 shifts are active AND today's shift is already complete
  const todayRecord = state.recordsByDate?.[todayDate] || null;
  const canAddTodaySegment =
    activeCount === 0 &&
    !hasConflict &&
    Boolean(todayRecord) &&
    deriveRecordStatus(todayRecord, nowMs) === RECORD_STATUS.COMPLETE;

  if (canAddTodaySegment) {
    const segCount = getRecordSegments(todayRecord).length;
    const addSegBtn = document.createElement('button');
    addSegBtn.type = 'button';
    addSegBtn.className = 'btn btn-secondary btn-block';
    addSegBtn.dataset.testid = 'btn-add-segment';
    addSegBtn.textContent = `+ 再加一段（今日已完成 ${segCount} 段）`;
    addSegBtn.addEventListener('click', () => {
      openAddSegmentFlow(store, { targetRecord: todayRecord });
    });
    containerEl.appendChild(addSegBtn);
  }

  // 5. Two lightweight quick entries: 调休 + 一键批量导图 (always visible)
  const quickActions = document.createElement('section');
  quickActions.className = 'quick-actions';

  const compOffBtn = document.createElement('button');
  compOffBtn.type = 'button';
  compOffBtn.className = 'btn-quick';
  compOffBtn.dataset.testid = 'btn-comp-off';
  compOffBtn.textContent = '调休';
  compOffBtn.addEventListener('click', () => openCompOffFlow(store));
  quickActions.appendChild(compOffBtn);

  const batchBtn = document.createElement('button');
  batchBtn.type = 'button';
  batchBtn.className = 'btn-quick';
  batchBtn.dataset.testid = 'btn-batch-import';
  batchBtn.textContent = '一键批量导图';
  batchBtn.addEventListener('click', () => openBatchImportFlow(store));
  quickActions.appendChild(batchBtn);

  containerEl.appendChild(quickActions);
}

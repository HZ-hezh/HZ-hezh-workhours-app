import { icons } from './icons.js';
import { formatLocalDate, formatLocalTime, getWeekRange, MS_PER_DAY } from '../core/date.js';
import { formatMinutesToChineseDuration } from '../core/calc.js';
import { isIosDevice } from '../core/media-share.js';
import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  getActiveSegment,
  getActivePreviewCalc,
  summarizeWorkRecords,
} from '../core/status.js';
import {
  formatDuration,
  escapeHtml,
  showToast,
  openSheet,
  openConfirmDialog,
  formatChineseWeekday,
} from './components.js';

let loading = false;
async function openTool(load, name, ...args) {
  if (loading) return;
  loading = true;
  const home = document.querySelector('.punch-face');
  try {
    const tool = await load();
    if (home?.closest('.app-shell > .page-content') && !document.querySelector('.sheet-backdrop, .modal-backdrop')) {
      return await tool[name](...args);
    }
  } catch (err) {
    console.error('Failed to open home tool', name, err);
    showToast('页面加载失败，请刷新后重试', 'error');
  } finally {
    loading = false;
  }
}

const loadClockFlow = () => import('./clock-flow.js');
const openClockInFlow = (...args) => openTool(loadClockFlow, 'openClockInFlow', ...args);
const openClockOutFlow = (...args) => openTool(loadClockFlow, 'openClockOutFlow', ...args);
const openAddSegmentFlow = (...args) => openTool(loadClockFlow, 'openAddSegmentFlow', ...args);
const openDayDetailDrawer = (...args) => openTool(() => import('./calendar-tab.js'), 'openDayDetailDrawer', ...args);

const BACKUP_REMINDER_DAYS = 30;
let iosA2hsDismissed = false;
let homeLiveTickTimerId = null;

function clearHomeLiveTimer() {
  if (homeLiveTickTimerId !== null) {
    window.clearInterval(homeLiveTickTimerId);
    homeLiveTickTimerId = null;
  }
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

export function renderHomeTab(containerEl, store) {
  clearHomeLiveTimer();
  const state = store.getState();
  const nowMs = getLiveNowMs(store, state);
  const nowDateObj = new Date(nowMs);
  const todayDate = formatLocalDate(nowDateObj);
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

  const record = activeCount === 1 ? activeRecords[0] : todayRecord;
  const working = activeCount === 1;
  const complete = todayStatus === RECORD_STATUS.COMPLETE && !working;
  const segments = record ? getRecordSegments(record) : [];
  const last = segments.at(-1);
  const pending = segments.flatMap((s,i) => s.deferredOut ? [i+1] : []);
  const time = working ? getActiveSegment(record)?.clockIn : last?.clockOut || last?.clockIn;
  const location = record?.locationName || state.settings?.lastLocationName;
  let status = '今日未打卡';
  if (hasConflict) status = '修复班次冲突';
  else if (working) status = record.workDate === todayDate ? '上班已打卡 · 工作中' : '跨夜班次 · 工作中';
  else if (complete) status = '下班已打卡 · 已结束';
  else if (todayStatus === RECORD_STATUS.NO_WORK) status = '今日调休';
  else if (todayStatus === RECORD_STATUS.MISSING) status = '今日缺卡';

  if (!hasConflict && working && segments.length > 1) status = '第 ' + segments.length + ' 段工作中';
  if (!hasConflict && pending.length) status = (working ? '第 ' + segments.length + ' 段工作中' : '已下班') +
    ' · 第 ' + pending.join('、') + ' 段待补下班';

  containerEl.closest('.app-shell').dataset.mode = working ? '1' : complete ? '2' : '0';
  const face = document.createElement('section');
  face.className = 'punch-face';
  const value = time || formatLocalTime(nowDateObj);
  const [hour, minute] = value.split(':');
  const digits = `<span>${escapeHtml(hour)}</span><span class="punch-time-separator">:</span><span>${escapeHtml(minute)}</span>`;
  face.innerHTML = `
    <div class="punch-date">${nowDateObj.getMonth() + 1} 月 ${nowDateObj.getDate()} 日　${formatChineseWeekday(todayDate, true)}</div>
    <div class="punch-time" data-testid="home-live-clock" data-text="${escapeHtml(value)}"><span>${digits}</span><span class="punch-reflection" aria-hidden="true">${digits}</span></div>
    <button class="punch-status" data-testid="${working ? 'active-shift-card' : 'punch-status'}">${status}</button>
    <button class="punch-place">${icons.pin}<span>${escapeHtml(location || '添加地点')}</span></button>
    <div class="punch-stats">
      ${[['today', '今日'], ['week', '本周'], ['month', '本月']].map(([key, label]) => `
        <button data-period="${key}"><small>${label}工时</small>
          <b data-testid="stat-${key}">${formatDuration(stats[key]?.totalMinutes)}</b>
        </button>`).join('')}
    </div>`;
  containerEl.append(face);
  const clockDisplay = face.querySelector('.punch-time');
  if (!time) {
    homeLiveTickTimerId = window.setInterval(() => {
      if (!clockDisplay.isConnected) return clearHomeLiveTimer();
      const current = formatLocalTime(new Date(getLiveNowMs(store, store.getState())));
      if (clockDisplay.dataset.text !== current) {
        const [nextHour, nextMinute] = current.split(':');
        clockDisplay.dataset.text = current;
        for (const row of clockDisplay.children) {
          row.firstElementChild.textContent = nextHour;
          row.lastElementChild.textContent = nextMinute;
        }
      }
    }, 1000);
  }
  face.querySelector('.punch-status').onclick = () => {
    if (hasConflict) return openConflictRepairSheet(store);
    if (pending.length && !working) return openDayDetailDrawer(store, record.workDate);
    const body = document.createElement('div');
    body.className = 'punch-options';
    const action = (text, fn, id) => {
      const button = document.createElement('button');
      button.className = 'btn btn-secondary';
      button.textContent = text;
      button.dataset.testid = id;
      button.onclick = () => { sheet.close(); fn(); };
      body.append(button);
    };
    if (pending.length) action('补第 ' + pending[0] + ' 段下班', () => openDayDetailDrawer(store, record.workDate), 'btn-repair-out');
    if (working) {
      const preview = getActivePreviewCalc(record, getLiveNowMs(store, store.getState()));
      body.prepend(`${record.workDate}　预计 ${formatMinutesToChineseDuration(preview?.totalMinutes || 0)}`);
      action('下班打卡', () => openClockOutFlow(store), 'btn-clock-out');
      if (record.workDate === todayDate) {
        action('第 ' + (segments.length + 1) + ' 段上班', () => openAddSegmentFlow(store, { targetRecord: record }), 'btn-missing-and-new');
      } else action('标缺卡并开启新班', async () => {
        if (!await openConfirmDialog({
          title: '标缺卡并开启新班',
          message: `将 ${record.workDate}（上班 ${record.clockIn}）标为缺卡，并立即开启新班？`,
          confirmText: '确认并开启',
        })) return;
        try {
          await store.markManualMissing(record.workDate);
          openClockInFlow(store);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }, 'btn-missing-and-new');
    } else if (complete) {
      action('第 ' + (segments.length + 1) + ' 段打卡', () => openAddSegmentFlow(store), 'btn-add-segment');
    } else {
      action('上班打卡', () => openClockInFlow(store), 'btn-clock-in');
      action('下班打卡', () => openClockOutFlow(store), 'btn-clock-out');
    }
    const sheet = openSheet({ title: status, bodyEl: body });
  };
  face.querySelector('.punch-place').onclick = () => {
    if (record) return openDayDetailDrawer(store, record.workDate);
    const body = document.createElement('div');
    body.className = 'punch-options';
    body.innerHTML = `<input class="input" aria-label="地点" placeholder="填写地点" value="${escapeHtml(location || '')}">
      <button class="btn btn-primary">保存地点</button>`;
    const input = body.querySelector('input');
    const sheet = openSheet({ title: '打卡地点', bodyEl: body });
    for (const loc of state.locations || []) {
      const option = document.createElement('button');
      option.className = 'btn btn-ghost';
      option.textContent = loc.name;
      option.onclick = () => { input.value = loc.name; };
      input.after(option);
    }
    body.querySelector('.btn-primary').onclick = async () => {
      try {
        await store.updateSettings({ lastLocationName: input.value.trim() });
        sheet.close();
      } catch (err) { showToast(err.message, 'error'); }
    };
  };
  face.querySelector('[data-period="today"]').onclick = () => openDayDetailDrawer(store, todayDate);
  face.querySelector('[data-period="month"]').onclick = () =>
    openTool(() => import('./timesheet-sheet.js'), 'openMonthlyTimesheetSheet', { store, initialMonth: todayDate.slice(0, 7) });
  face.querySelector('[data-period="week"]').onclick = () => {
    const { start, end } = getWeekRange(todayDate);
    const body = document.createElement('div');
    body.className = 'punch-options';
    const sheet = openSheet({ title: `本周工时 · ${formatDuration(stats.week?.totalMinutes)}`, bodyEl: body });
    for (const day of allRecords.filter((r) => r.workDate >= start && r.workDate <= end)) {
      const button = document.createElement('button');
      button.className = 'btn btn-secondary';
      button.textContent = `${day.workDate}　${formatDuration(summarizeWorkRecords([day], nowMs).totalMinutes)}`;
      button.onclick = () => { sheet.close(); openDayDetailDrawer(store, day.workDate); };
      body.append(button);
    }
    if (!body.children.length) body.textContent = '暂无记录';
  };

  const tools = document.createElement('section');
  tools.className = 'punch-tools';
  tools.innerHTML = `
    <button class="glass-pill" data-testid="btn-comp-off">${icons.moon}调休</button>
    <button class="glass-pill" data-testid="btn-batch-import">${icons.photo}批量导图</button>`;
  tools.firstElementChild.onclick = () => openTool(loadClockFlow, 'openCompOffFlow', store);
  tools.lastElementChild.onclick = () => openTool(() => import('./batch-flow.js'), 'openBatchImportFlow', store);
  if (working && !hasConflict && record.workDate === todayDate) {
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'glass-pill punch-next-action';
    next.dataset.testid = 'btn-next-segment';
    next.textContent = '第 ' + (segments.length + 1) + ' 段打卡';
    next.onclick = () => openAddSegmentFlow(store, { targetRecord: record });
    tools.prepend(next);
  }
  containerEl.append(tools);
}

export function punchToday(store) {
  const state = store.getState();
  if (state.activeScan?.hasConflict) return openConflictRepairSheet(store);
  if (state.activeScan?.activeCount === 1) return openClockOutFlow(store);
  const now = getLiveNowMs(store, state);
  const record = state.recordsByDate?.[formatLocalDate(new Date(now))];
  if (record && (deriveRecordStatus(record, now) === RECORD_STATUS.COMPLETE || (getRecordSegments(record).at(-1)?.clockOut && getRecordSegments(record).some(s => s.deferredOut)))) {
    return openAddSegmentFlow(store, { targetRecord: record });
  }
  return openClockInFlow(store);
}

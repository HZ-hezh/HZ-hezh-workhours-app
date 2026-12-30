import { icons } from './icons.js';
import {
  formatLocalDate,
  validatePlausibleWorkDate,
  parseTimeToMinutes,
  computeCleanupCutoffDate,
} from '../core/date.js';
import {
  DEFAULT_RULE_SNAPSHOT,
  createRuleSnapshot,
} from '../core/calc.js';
import { CSV_PRECISION_NOTE } from '../core/export.js';
import {
  getStorageQuotaEstimate,
  getActiveProfile,
} from '../core/storage.js';
import { requestBrowserPosition, DEFAULT_GEOFENCE_RADIUS } from '../core/location.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openConfirmDialog,
  openSheet,
  openPasswordPromptDialog,
  renderLunchPresetBar,
  downloadTextFile,
  formatBytes,
  formatMegabytes,
} from './components.js';
import { pwaInstallController } from '../core/pwa-install.js';
import { openMonthlyTimesheetSheet } from './timesheet-sheet.js';

/**
 * Clears ONLY static Cache Storage entries and Service Worker registrations.
 * Strictly NEVER touches IndexedDB (records, settings, locations, photos remain intact).
 */
export async function clearPwaStaticCaches({
  cachesObj = typeof window !== 'undefined' ? window.caches : undefined,
  serviceWorkerObj = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
} = {}) {
  let deletedCaches = 0;
  let unregisteredWorkers = 0;

  if (cachesObj && typeof cachesObj.keys === 'function' && typeof cachesObj.delete === 'function') {
    const keys = await cachesObj.keys();
    await Promise.all(
      keys.map(async (key) => {
        const ok = await cachesObj.delete(key);
        if (ok) deletedCaches += 1;
      }),
    );
  }

  if (serviceWorkerObj && typeof serviceWorkerObj.getRegistrations === 'function') {
    const regs = await serviceWorkerObj.getRegistrations();
    await Promise.all(
      regs.map(async (reg) => {
        const ok = await reg.unregister();
        if (ok) unregisteredWorkers += 1;
      }),
    );
  }

  return { deletedCaches, unregisteredWorkers };
}

/**
 * Detects whether any global work-hour rule field changed compared to saved settings.
 */
export function hasGlobalWorkRuleChanged(
  prevSettings = {},
  nextRule = DEFAULT_RULE_SNAPSHOT,
  { defaultClockIn, defaultClockOut, weekendWorkMode } = {},
) {
  const prevRule = createRuleSnapshot(prevSettings.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT);
  const nextSnap = createRuleSnapshot(nextRule || DEFAULT_RULE_SNAPSHOT);
  const prevWeekend = prevSettings.weekendWorkMode === 'normal' ? 'normal' : 'overtime';
  const nextWeekend = weekendWorkMode === 'normal' ? 'normal' : 'overtime';

  if (prevWeekend !== nextWeekend) return true;
  if (defaultClockIn && prevSettings.defaultClockIn !== defaultClockIn) return true;
  if (defaultClockOut && prevSettings.defaultClockOut !== defaultClockOut) return true;
  if (prevRule.dayMode !== nextSnap.dayMode) return true;
  if (prevRule.lunchEnabled !== nextSnap.lunchEnabled) return true;
  if (prevRule.lunchStart !== nextSnap.lunchStart) return true;
  if (prevRule.lunchEnd !== nextSnap.lunchEnd) return true;
  if (prevRule.regularLimitMinutes !== nextSnap.regularLimitMinutes) return true;
  if (Boolean(prevRule.overtimeOutsideStandard) !== Boolean(nextSnap.overtimeOutsideStandard)) {
    return true;
  }
  if (prevRule.standardWorkStart !== nextSnap.standardWorkStart) return true;
  if (prevRule.standardWorkEnd !== nextSnap.standardWorkEnd) return true;
  if (Boolean(prevRule.clampEarlyClockIn) !== Boolean(nextSnap.clampEarlyClockIn)) {
    return true;
  }
  if ((prevRule.clockOutRounding || 'none') !== (nextSnap.clockOutRounding || 'none')) {
    return true;
  }
  if (
    JSON.stringify(prevRule.customOvertimeWindows || []) !==
    JSON.stringify(nextSnap.customOvertimeWindows || [])
  ) {
    return true;
  }
  return false;
}

const DEFAULT_MODE_OPTIONS = [
  { key: 'normal', label: '正常计工' },
  { key: 'overtime_all', label: '全天加班' },
  { key: 'custom_overtime', label: '指定加班窗' },
];

// Keep UI selections across re-renders
const settingsUiState = {
  csvScope: 'month', // 'month' | 'all'
  csvMonth: '',
  csvMonthEdited: false,
  lastTodayMonth: '',
  cleanupMonths: 3,
  lastRestoreError: '',
  watermarkTimeSwitchUnlocked: false,
};

let versionTapCount = 0;
let versionLastTapMs = 0;

function getLiveNowMs(store) {
  return typeof store?.getNowMs === 'function' ? store.getNowMs() : Date.now();
}

/**
 * Maps raw English backup validator errors into deduplicated plain Chinese reasons
 * with zero technical tokens leaking into visible UI.
 */
export function formatRestoreErrorsChinese(errors) {
  const fallbackMsg = '备份文件内容校验未通过，已拒绝导入并保留原有记录。';
  const list = Array.isArray(errors) ? errors : errors ? [errors] : [];
  if (list.length === 0) {
    return fallbackMsg;
  }

  const reasons = new Set();
  for (const raw of list) {
    const text = typeof raw === 'string' ? raw : String(raw ?? '');
    if (/invalid json/i.test(text)) {
      reasons.add('备份文件不是有效的 JSON 格式，请确认文件完整。');
    } else if (/schemaVersion/i.test(text)) {
      reasons.add('备份文件版本不受支持或高于当前应用版本，已拒绝导入并保留原数据。');
    } else if (/duplicate\s+workDate/i.test(text)) {
      reasons.add('备份文件中包含重复日期的班次记录，已拒绝导入并保留原数据。');
    } else if (/\b(?:NaN|Infinity)\b|invalid number/i.test(text)) {
      reasons.add('备份文件中包含无效数值，已拒绝导入并保留原数据。');
    } else if (/workDate|clockIn|clockOut|time/i.test(text)) {
      reasons.add('备份文件中包含非法日期或时间格式，已拒绝导入并保留原数据。');
    } else if (/ruleSnapshot|settings|location|dayOverrides/i.test(text)) {
      reasons.add('备份文件中的规则、地点或设置字段格式有误，已拒绝导入并保留原数据。');
    } else {
      reasons.add(fallbackMsg);
    }
  }

  return reasons.size > 0 ? Array.from(reasons).join('') : fallbackMsg;
}

/**
 * Picks the default CSV export month while preventing out-of-range future/old
 * anomaly months (e.g. 2086-12) from hijacking the default selection.
 * Abnormal months stay visible inside `availableMonths` for manual inspection/export.
 */
export function selectDefaultCsvMonth(
  availableMonths,
  monthCountMap,
  currentAppMonth,
  nowMs = Date.now(),
) {
  const safeList = Array.isArray(availableMonths) ? availableMonths : [];
  const plausibleMonths = safeList.filter(
    (ym) =>
      typeof ym === 'string' &&
      /^\d{4}-\d{2}$/.test(ym) &&
      validatePlausibleWorkDate(`${ym}-01`, nowMs).plausible,
  );
  const latestPlausibleWithRecords = plausibleMonths.find(
    (m) => (monthCountMap?.get(m) || 0) > 0,
  );
  return latestPlausibleWithRecords || currentAppMonth;
}

/**
 * Renders the Settings Tab (设置): active user profile switcher, global defaults,
 * day overrides, locations, CSV export, JSON backup/restore, monthly photo cleanup,
 * storage quota check, privacy notice, and build version (3-tap hidden entry).
 */
export function renderSettingsTab(containerEl, store) {
  const state = store.getState();
  const settings = state.settings || {};
  const locations = Array.isArray(state.locations) ? state.locations : [];
  const photoStats = state.photoStats || { totalBytes: 0, photoCount: 0 };

  const defaultRule = createRuleSnapshot(settings.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT);
  const initialNowDate = new Date(getLiveNowMs(store));
  const currentAppMonth = formatLocalDate(initialNowDate).slice(0, 7);
  if (
    !settingsUiState.csvMonth ||
    (!settingsUiState.csvMonthEdited && settingsUiState.lastTodayMonth !== currentAppMonth)
  ) {
    settingsUiState.csvMonth = currentAppMonth;
  }
  settingsUiState.lastTodayMonth = currentAppMonth;

  containerEl.innerHTML = '';

  // =========================================================================
  // 0. Active Person Profile Card (多人使用数据隔离)
  // =========================================================================
  const activeProfile = getActiveProfile();
  if (activeProfile) {
    const profileSec = document.createElement('section');
    profileSec.className = 'profile-hero';
    const profileCard = document.createElement('div');
    profileCard.innerHTML = `
      <span class="profile-avatar" aria-hidden="true">${icons.person}</span>
      <div class="profile-summary">
        <strong data-testid="settings-active-profile-name">${escapeHtml(activeProfile.name)}</strong>
        <small>当前打卡人 · ${escapeHtml(settings.defaultClockIn || '08:00')}–${escapeHtml(settings.defaultClockOut || '17:00')}</small>
      </div>
      <button type="button" data-testid="btn-settings-switch-profile" aria-label="管理打卡人">管理 ${icons.next}</button>`;
    profileCard.querySelector('[data-testid="btn-settings-switch-profile"]').addEventListener('click', () => {
      window.__openProfileSwitcher?.();
    });
    profileSec.appendChild(profileCard);
    containerEl.appendChild(profileSec);
  }

  // =========================================================================
  // 1. Global Defaults (全局默认设置 & 上下班工时取整规则)
  // =========================================================================
  function buildGlobal({ lunchOnly = false } = {}) {
    let draftRuleSnapshot = defaultRule;
    let draftLunchStart = defaultRule.lunchStart || '12:00';
    const overtimeOutsideEnabled = draftRuleSnapshot.overtimeOutsideStandard !== false;
    const clampEarlyEnabled = draftRuleSnapshot.clampEarlyClockIn === true;
    const clockOutRoundingVal = draftRuleSnapshot.clockOutRounding || 'none';
    const weekendWorkMode = settings.weekendWorkMode === 'normal' ? 'normal' : 'overtime';

    const globalCard = document.createElement('div');
    globalCard.className = 'settings-card defaults-form';
    globalCard.innerHTML = lunchOnly ? `
      <div class="form-row">
        <label class="form-label" for="set-lunch-start">默认午休开始</label>
        <input id="set-lunch-start" type="time" class="input" value="${escapeHtml(draftLunchStart)}" />
      </div>
      <div class="form-row" data-role="global-lunch-wrap"></div>
      <div class="form-row">
        <span class="form-label">默认计工模式</span>
        <div class="pill-group" data-role="global-mode-pills"></div>
      </div>
      <div class="form-row" data-role="global-custom-ot-wrap" hidden style="display:none;"></div>
    ` : `
      <div class="form-row">
        <label class="form-label" for="set-worker">默认打卡人</label>
        <input id="set-worker" type="text" class="input" placeholder="选填" value="${escapeHtml(settings.workerName || '')}" />
      </div>
      <div class="form-row-inline">
        <div class="form-row">
          <label class="form-label" for="set-clock-in">默认上班时间</label>
          <input id="set-clock-in" type="time" class="input" value="${escapeHtml(settings.defaultClockIn || '08:00')}" />
        </div>
        <div class="form-row">
          <label class="form-label" for="set-clock-out">默认下班时间</label>
          <input id="set-clock-out" type="time" class="input" value="${escapeHtml(settings.defaultClockOut || '17:00')}" />
        </div>
      </div>
      <div class="settings-row">
        <label for="set-clamp-early-in">早到按默认上班时间起算</label>
        <input id="set-clamp-early-in" type="checkbox" data-testid="toggle-clamp-early-clock-in"${clampEarlyEnabled ? ' checked' : ''} />
      </div>
      <div class="form-row">
        <label class="form-label" for="set-clock-out-rounding">下班时间四舍五入</label>
        <select id="set-clock-out-rounding" class="select" data-testid="select-clock-out-rounding" aria-label="下班时间四舍五入">
          <option value="none"${clockOutRoundingVal === 'none' ? ' selected' : ''}>关闭（按实际分钟）</option>
          <option value="half_hour"${clockOutRoundingVal === 'half_hour' ? ' selected' : ''}>半小时（满15分进半小时）</option>
          <option value="one_hour"${clockOutRoundingVal === 'one_hour' ? ' selected' : ''}>1小时（满30分进1小时）</option>
        </select>
      </div>
      <div class="settings-row">
        <label for="set-ot-outside-std">超过默认下班时间算加班</label>
        <input id="set-ot-outside-std" type="checkbox" data-testid="toggle-overtime-outside-standard"${overtimeOutsideEnabled ? ' checked' : ''} />
      </div>
      <div class="form-row">
        <label class="form-label" for="set-weekend-mode">周末上班计薪</label>
        <select id="set-weekend-mode" class="select" data-testid="select-weekend-work-mode" aria-label="周末上班计薪方式">
          <option value="overtime"${weekendWorkMode === 'overtime' ? ' selected' : ''}>算加班</option>
          <option value="normal"${weekendWorkMode === 'normal' ? ' selected' : ''}>算正常班</option>
        </select>
      </div>
      <div class="form-row">
        <label class="form-label" for="set-std-hours">每日标准工时（小时）</label>
        <input id="set-std-hours" type="number" class="input" min="0" max="24" step="0.5" value="${escapeHtml(String((draftRuleSnapshot.regularLimitMinutes || 480) / 60))}" />
      </div>

    `;
    globalCard.insertAdjacentHTML('beforeend', `
      <div class="settings-save-actions">
        <button type="button" class="btn btn-primary" data-testid="save-global-settings">保存（以后生效）</button>
        <button type="button" class="btn btn-secondary" data-testid="save-global-settings-sync-all">保存并全部生效</button>
      </div>
    `);

    const workerInput = globalCard.querySelector('#set-worker');
    const clockInInput = globalCard.querySelector('#set-clock-in');
    const clockOutInput = globalCard.querySelector('#set-clock-out');
    const clampEarlyCheckbox = globalCard.querySelector('#set-clamp-early-in');
    const clockOutRoundingSelect = globalCard.querySelector('#set-clock-out-rounding');
    const otOutsideStdCheckbox = globalCard.querySelector('#set-ot-outside-std');
    const weekendModeSelect = globalCard.querySelector('#set-weekend-mode');
    const stdHoursInput = globalCard.querySelector('#set-std-hours');
    const lunchStartInput = globalCard.querySelector('#set-lunch-start');
    const globalLunchWrap = globalCard.querySelector('[data-role="global-lunch-wrap"]');
    const globalModePills = globalCard.querySelector('[data-role="global-mode-pills"]');
    const globalCustomOtWrap = globalCard.querySelector('[data-role="global-custom-ot-wrap"]');
    const saveGlobalBtn = globalCard.querySelector('[data-testid="save-global-settings"]');
    const saveGlobalAllBtn = globalCard.querySelector('[data-testid="save-global-settings-sync-all"]');

    clampEarlyCheckbox?.addEventListener('change', () => {
      draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
        clampEarlyClockIn: clampEarlyCheckbox.checked,
        standardWorkStart: clockInInput.value || '08:00',
      });
    });

    clockOutRoundingSelect?.addEventListener('change', () => {
      draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
        clockOutRounding: clockOutRoundingSelect.value || 'none',
      });
    });

    otOutsideStdCheckbox?.addEventListener('change', () => {
      draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
        overtimeOutsideStandard: otOutsideStdCheckbox.checked,
        standardWorkStart: clockInInput.value || '08:00',
        standardWorkEnd: clockOutInput.value || '17:00',
      });
    });

    const renderGlobalLunchBar = () => {
      globalLunchWrap.innerHTML = '';
      const bar = renderLunchPresetBar({
        ruleSnapshot: draftRuleSnapshot,
        baseLunchStart: draftLunchStart,
        onChange: (nextSnap) => {
          draftRuleSnapshot = nextSnap;
          if (nextSnap.lunchEnabled && nextSnap.lunchStart !== draftLunchStart) {
            draftLunchStart = nextSnap.lunchStart;
            lunchStartInput.value = draftLunchStart;
          }
        },
      });
      globalLunchWrap.appendChild(bar.el);
    };

    const renderGlobalCustomOtEditor = () => {
      globalCustomOtWrap.innerHTML = '';
      if (draftRuleSnapshot.dayMode !== 'custom_overtime') {
        setVisible(globalCustomOtWrap, false);
        return;
      }
      setVisible(globalCustomOtWrap, true);

      const hint = document.createElement('div');
      hint.className = 'settings-hint';
      hint.textContent = '设定固定加班时段（如 18:00–20:00），落在该时段内的出勤计加班，其余计正常工时。';
      globalCustomOtWrap.appendChild(hint);

      const head = document.createElement('div');
      head.className = 'form-label';
      head.innerHTML = `
        <span>指定加班时段</span>
        <button type="button" class="btn btn-secondary btn-sm" style="min-height:40px;padding:4px 10px;" data-action="add-global-ot-win" data-testid="btn-add-global-ot-win">+ 添加时段</button>
      `;
      head.querySelector('[data-action="add-global-ot-win"]').addEventListener('click', () => {
        draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
          customOvertimeWindows: [
            ...(draftRuleSnapshot.customOvertimeWindows || []),
            { start: '18:00', end: '20:00' },
          ],
        });
        renderGlobalCustomOtEditor();
      });
      globalCustomOtWrap.appendChild(head);

      const windows = Array.isArray(draftRuleSnapshot.customOvertimeWindows)
        ? draftRuleSnapshot.customOvertimeWindows
        : [];

      windows.forEach((win, idx) => {
        const row = document.createElement('div');
        row.className = 'custom-ot-row';
        row.dataset.testid = `global-ot-window-${idx}`;

        const sInp = document.createElement('input');
        sInp.type = 'time';
        sInp.className = 'input';
        sInp.style.minHeight = '44px';
        sInp.value = win.start;
        sInp.setAttribute('aria-label', '加班开始时间');

        const sep = document.createElement('span');
        sep.style.fontSize = '13px';
        sep.style.color = 'var(--ink-muted)';
        sep.style.flexShrink = '0';
        sep.textContent = '至';

        const eInp = document.createElement('input');
        eInp.type = 'time';
        eInp.className = 'input';
        eInp.style.minHeight = '44px';
        eInp.value = win.end;
        eInp.setAttribute('aria-label', '加班结束时间');

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost btn-sm';
        delBtn.style.minHeight = '44px';
        delBtn.style.padding = '4px 10px';
        delBtn.textContent = '删';

        const onWinChange = () => {
          if (parseTimeToMinutes(sInp.value) === null || parseTimeToMinutes(eInp.value) === null) {
            return;
          }
          const nextWins = (draftRuleSnapshot.customOvertimeWindows || []).map((w, i) =>
            i === idx ? { start: sInp.value, end: eInp.value } : { ...w },
          );
          draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
            customOvertimeWindows: nextWins,
          });
        };

        sInp.addEventListener('change', onWinChange);
        eInp.addEventListener('change', onWinChange);
        delBtn.addEventListener('click', () => {
          const nextWins = (draftRuleSnapshot.customOvertimeWindows || []).filter((_, i) => i !== idx);
          draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
            customOvertimeWindows: nextWins,
          });
          renderGlobalCustomOtEditor();
        });

        row.appendChild(sInp);
        row.appendChild(sep);
        row.appendChild(eInp);
        row.appendChild(delBtn);
        globalCustomOtWrap.appendChild(row);
      });
    };

    const renderGlobalModePills = () => {
      globalModePills.innerHTML = '';
      for (const opt of DEFAULT_MODE_OPTIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `pill${draftRuleSnapshot.dayMode === opt.key ? ' active' : ''}`;
        btn.dataset.modeKey = opt.key;
        btn.textContent = opt.label;
        btn.addEventListener('click', () => {
          draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
            dayMode: opt.key,
            customOvertimeWindows:
              opt.key === 'custom_overtime' && draftRuleSnapshot.customOvertimeWindows.length === 0
                ? [{ start: '18:00', end: '20:00' }]
                : draftRuleSnapshot.customOvertimeWindows,
          });
          renderGlobalModePills();
          renderGlobalCustomOtEditor();
        });
        globalModePills.appendChild(btn);
      }
    };

    lunchStartInput?.addEventListener('change', () => {
      if (parseTimeToMinutes(lunchStartInput.value) === null) return;
      draftLunchStart = lunchStartInput.value;
      const oldStart = parseTimeToMinutes(draftRuleSnapshot.lunchStart) ?? 720;
      const oldEnd = parseTimeToMinutes(draftRuleSnapshot.lunchEnd) ?? 780;
      const dur = oldEnd >= oldStart ? oldEnd - oldStart : oldEnd + 1440 - oldStart;
      const nextStart = parseTimeToMinutes(draftLunchStart);
      const nextEnd = (nextStart + (dur || 60)) % 1440;
      const hh = String(Math.floor(nextEnd / 60)).padStart(2, '0');
      const mm = String(nextEnd % 60).padStart(2, '0');
      draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
        lunchStart: draftLunchStart,
        lunchEnd: `${hh}:${mm}`,
      });
      renderGlobalLunchBar();
    });

    if (lunchOnly) {
      renderGlobalLunchBar();
      renderGlobalModePills();
      renderGlobalCustomOtEditor();
    }

    const handleSaveGlobalSettings = async ({ forceSyncAll = false } = {}) => {
      if (store.getState().saving) return;

      const cIn = clockInInput?.value ?? settings.defaultClockIn ?? '08:00';
      const cOut = clockOutInput?.value ?? settings.defaultClockOut ?? '17:00';
      if (parseTimeToMinutes(cIn) === null || parseTimeToMinutes(cOut) === null) {
        showToast('默认上下班时间格式无效', 'error');
        return;
      }

      const stdHours = Number(stdHoursInput?.value ?? draftRuleSnapshot.regularLimitMinutes / 60);
      if (!Number.isFinite(stdHours) || stdHours < 0 || stdHours > 24) {
        showToast('每日标准工时需在 0 至 24 小时之间', 'error');
        return;
      }
      const regularLimitMinutes = Math.round(stdHours * 60);

      if (
        lunchOnly && draftRuleSnapshot.dayMode === 'custom_overtime' &&
        (!Array.isArray(draftRuleSnapshot.customOvertimeWindows) ||
          draftRuleSnapshot.customOvertimeWindows.length === 0)
      ) {
        showToast('请至少添加 1 个指定加班时段', 'warning');
        return;
      }

      const nextWeekendMode = weekendModeSelect?.value === 'normal' ? 'normal' : 'overtime';
      const nextRule = lunchOnly ? draftRuleSnapshot : createRuleSnapshot(draftRuleSnapshot, {
        regularLimitMinutes,
        overtimeOutsideStandard: otOutsideStdCheckbox.checked,
        standardWorkStart: cIn,
        standardWorkEnd: cOut,
        clampEarlyClockIn: clampEarlyCheckbox.checked,
        clockOutRounding: clockOutRoundingSelect.value || 'none',
      });

      const latestState = store.getState();
      const existingRecordsCount = Array.isArray(latestState.records) ? latestState.records.length : 0;
      let syncHistoryRecords = false;

      if (forceSyncAll) {
        if (existingRecordsCount > 0) {
          const ok = await openConfirmDialog({
            title: '保存并全部生效',
            message: `确定将当前全局规则同步应用到全部 ${existingRecordsCount} 条历史记录并重算工时吗？（不删除任何打卡记录和照片）`,
            confirmText: '确认全部生效',
          });
          if (!ok) return;
          syncHistoryRecords = true;
        }
      }

      try {
        saveGlobalBtn.disabled = true;
        saveGlobalAllBtn.disabled = true;
        const settingsPayload = lunchOnly ? { defaultRuleSnapshot: nextRule } : {
          workerName: workerInput.value.trim(),
          defaultClockIn: cIn,
          defaultClockOut: cOut,
          remindBeforeMinutes: settings.remindBeforeMinutes ?? 10,
          weekendWorkMode: nextWeekendMode,
          defaultRuleSnapshot: nextRule,
        };
        if (syncHistoryRecords) {
          const res = await store.updateSettingsWithHistorySync(settingsPayload, {
            syncHistoryRecords: true,
          });
          showToast(`已全部生效，同步重算 ${res.updatedHistoryCount} 条历史记录`, 'success', 3600);
        } else {
          await store.updateSettings(settingsPayload);
          showToast(
            forceSyncAll ? '全局设置已保存（暂无历史记录）' : '全局设置已保存，以后新记录生效',
            'success',
          );
        }
      } catch {
        showToast('保存设置失败，请稍后重试', 'error');
      } finally {
        saveGlobalBtn.disabled = false;
        saveGlobalAllBtn.disabled = false;
      }
    };

    saveGlobalBtn.addEventListener('click', () => handleSaveGlobalSettings({ forceSyncAll: false }));
    saveGlobalAllBtn.addEventListener('click', () => handleSaveGlobalSettings({ forceSyncAll: true }));
    return globalCard;
  }

  // =========================================================================
  // 3. Saved Locations Manager (常用地点 — 支持手动添加与可选绑定当前定位)
  // =========================================================================
  function buildLoc() {
    const locCard = document.createElement('div');
    locCard.className = 'settings-card';

    let pendingManualCoords = null;
    const manualAddForm = document.createElement('div');
    manualAddForm.className = 'form-row';
    manualAddForm.dataset.testid = 'manual-location-form';
    manualAddForm.innerHTML = `
      <label class="form-label" for="set-manual-loc-name">手动添加常用地点</label>
      <div style="display:flex;gap:8px;align-items:stretch;">
        <input id="set-manual-loc-name" type="text" class="input" placeholder="如：宁波鄞州工地" data-testid="input-manual-location-name" style="flex:1;" />
        <button type="button" class="btn btn-primary btn-sm" data-testid="btn-add-manual-location" style="white-space:nowrap;">手动添加</button>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="font-size:12px;color:var(--ink-muted);" data-role="manual-gps-status">未绑定定位（仅作快捷地点）</span>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-secondary btn-sm" data-testid="btn-bind-current-gps" style="min-height:44px;padding:4px 12px;font-size:13px;">绑定当前定位</button>
          <button type="button" class="btn btn-ghost btn-sm" data-role="btn-clear-manual-gps" hidden style="display:none;min-height:44px;padding:4px 10px;font-size:13px;">清除坐标</button>
        </div>
      </div>
    `;

    const manualNameInp = manualAddForm.querySelector('[data-testid="input-manual-location-name"]');
    const manualAddBtn = manualAddForm.querySelector('[data-testid="btn-add-manual-location"]');
    const bindGpsBtn = manualAddForm.querySelector('[data-testid="btn-bind-current-gps"]');
    const clearGpsBtn = manualAddForm.querySelector('[data-role="btn-clear-manual-gps"]');
    const manualGpsStatusEl = manualAddForm.querySelector('[data-role="manual-gps-status"]');

    const updateManualGpsStatus = (msg) => {
      if (pendingManualCoords) {
        manualGpsStatusEl.textContent =
          msg || `已绑定当前坐标：${pendingManualCoords.lat.toFixed(4)}, ${pendingManualCoords.lng.toFixed(4)}`;
        setVisible(clearGpsBtn, true);
      } else {
        manualGpsStatusEl.textContent = msg || '未绑定定位（仅作快捷地点）';
        setVisible(clearGpsBtn, false);
      }
    };

    bindGpsBtn.addEventListener('click', async () => {
      bindGpsBtn.disabled = true;
      manualGpsStatusEl.textContent = '正在获取当前定位…';
      try {
        const gpsRes = await requestBrowserPosition({ timeoutMs: 4500 });
        if (!document.body.contains(manualGpsStatusEl)) return;
        if (gpsRes?.ok && gpsRes.coords) {
          pendingManualCoords = { lat: gpsRes.coords.lat, lng: gpsRes.coords.lng };
          updateManualGpsStatus();
          showToast('已获取当前坐标，点「手动添加」保存', 'success');
        } else {
          const reasonHint =
            gpsRes?.reason === 'denied'
              ? '定位权限已拒绝，仍可直接添加名称'
              : '暂未获取到当前定位，仍可直接添加名称';
          pendingManualCoords = null;
          updateManualGpsStatus(reasonHint);
          showToast(reasonHint, 'info');
        }
      } catch {
        pendingManualCoords = null;
        updateManualGpsStatus('获取定位失败，仍可直接添加名称');
      } finally {
        bindGpsBtn.disabled = false;
      }
    });

    clearGpsBtn.addEventListener('click', () => {
      pendingManualCoords = null;
      updateManualGpsStatus();
    });

    manualAddBtn.addEventListener('click', async () => {
      if (store.getState().saving) return;
      const trimmedName = manualNameInp.value.trim();
      if (!trimmedName) {
        showToast('请输入常用地点名称', 'warning');
        manualNameInp.focus();
        return;
      }

      const nowMs = getLiveNowMs(store);
      const existingIdx = locations.findIndex(
        (item) => typeof item?.name === 'string' && item.name.trim() === trimmedName,
      );

      let nextLocations;
      if (existingIdx !== -1) {
        nextLocations = locations.map((item, idx) =>
          idx === existingIdx
            ? {
                ...item,
                name: trimmedName,
                ...(pendingManualCoords
                  ? { lat: pendingManualCoords.lat, lng: pendingManualCoords.lng }
                  : {}),
                lastUsedAt: nowMs,
              }
            : item,
        );
      } else {
        const rand = Math.random().toString(36).slice(2, 8);
        nextLocations = [
          {
            id: `loc_${nowMs}_${rand}`,
            name: trimmedName,
            lat: pendingManualCoords ? pendingManualCoords.lat : null,
            lng: pendingManualCoords ? pendingManualCoords.lng : null,
            radius: DEFAULT_GEOFENCE_RADIUS,
            lastUsedAt: nowMs,
          },
          ...locations,
        ];
      }

      try {
        manualAddBtn.disabled = true;
        await store.saveLocations(nextLocations);
        showToast(
          existingIdx !== -1
            ? `已更新常用地点「${trimmedName}」`
            : `已添加常用地点「${trimmedName}」`,
          'success',
        );
      } catch {
        showToast('添加常用地点失败，请稍后重试', 'error');
      } finally {
        manualAddBtn.disabled = false;
      }
    });

    locCard.appendChild(manualAddForm);

    const locListWrap = document.createElement('div');
    locListWrap.style.borderTop = '1px solid var(--border)';
    locListWrap.style.paddingTop = '8px';

    if (locations.length === 0) {
      locListWrap.innerHTML = `<div class="empty-state">暂无常用地点，可在上方手动添加，或打卡确认时自动记住。</div>`;
    } else {
      for (const loc of locations) {
        const hasCoords =
          typeof loc.lat === 'number' &&
          Number.isFinite(loc.lat) &&
          typeof loc.lng === 'number' &&
          Number.isFinite(loc.lng);
        const row = document.createElement('div');
        row.className = 'list-row';
        row.style.flexWrap = 'wrap';
        row.innerHTML = `
          <div style="flex:1 1 160px;">
            <strong>${escapeHtml(loc.name)}</strong>
            <div style="font-size:12px;color:var(--ink-muted);">${
              hasCoords ? `坐标 ${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}` : '手动添加（未绑定定位）'
            }</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${
              hasCoords
                ? `<input type="number" class="input" style="width:88px;min-height:44px;padding:4px 8px;" min="50" max="5000" step="50" value="${escapeHtml(String(loc.radius || 300))}" aria-label="匹配半径（米）" data-role="loc-radius" />
                   <span style="font-size:12px;color:var(--ink-muted);">米</span>
                   <button type="button" class="btn btn-secondary btn-sm" data-action="save-radius">保存</button>`
                : ''
            }
            <button type="button" class="btn btn-ghost btn-sm" data-action="del-loc">删除</button>
          </div>
        `;

        const saveRadiusBtn = row.querySelector('[data-action="save-radius"]');
        const radiusInp = row.querySelector('[data-role="loc-radius"]');
        if (saveRadiusBtn && radiusInp) {
          saveRadiusBtn.addEventListener('click', async () => {
            const nextRadius = Number(radiusInp.value);
            if (!Number.isFinite(nextRadius) || nextRadius <= 0) {
              showToast('匹配半径需大于 0 米', 'error');
              return;
            }
            try {
              const updated = locations.map((item) =>
                item.id === loc.id ? { ...item, radius: Math.round(nextRadius) } : item,
              );
              await store.saveLocations(updated);
              showToast(`已更新「${loc.name}」匹配半径为 ${Math.round(nextRadius)} 米`, 'success');
            } catch {
              showToast('更新地点失败，请稍后重试', 'error');
            }
          });
        }

        row.querySelector('[data-action="del-loc"]').addEventListener('click', async () => {
          const ok = await openConfirmDialog({
            title: '删除常用地点',
            message: `确定删除常用地点「${loc.name}」吗？历史打卡记录中的地点文字不会受影响。`,
            confirmText: '确认删除',
            danger: true,
          });
          if (!ok) return;
          try {
            const updated = locations.filter((item) => item.id !== loc.id);
            await store.saveLocations(updated);
            showToast(`已删除常用地点「${loc.name}」`, 'success');
          } catch {
            showToast('删除地点失败，请稍后重试', 'error');
          }
        });

        locListWrap.appendChild(row);
      }
    }

    locCard.appendChild(locListWrap);
    return locCard;
  }

  // =========================================================================
  // 4. Data Export & Backup (CSV / JSON 备份恢复)
  // =========================================================================
  function buildExport() {
    // Collect all months that actually have saved records (+ current month) so iOS/mobile always picks accurately
    const allRecords = Array.isArray(state.records) ? state.records : [];
    const monthCountMap = new Map();
    for (const rec of allRecords) {
      if (typeof rec?.workDate === 'string' && rec.workDate.length >= 7) {
        const ym = rec.workDate.slice(0, 7);
        monthCountMap.set(ym, (monthCountMap.get(ym) || 0) + 1);
      }
    }
    if (!monthCountMap.has(currentAppMonth)) {
      monthCountMap.set(currentAppMonth, 0);
    }
    const availableMonths = Array.from(monthCountMap.keys()).sort((a, b) => (a < b ? 1 : -1));
    if (!settingsUiState.csvMonthEdited || !monthCountMap.has(settingsUiState.csvMonth)) {
      settingsUiState.csvMonth = selectDefaultCsvMonth(
        availableMonths,
        monthCountMap,
        currentAppMonth,
        getLiveNowMs(store),
      );
    }

    const exportCard = document.createElement('div');
    exportCard.className = 'settings-card';
    exportCard.innerHTML = `
      <div class="form-row">
        <span class="form-label">导出工时表格（CSV）</span>
        <div class="form-row-inline">
          <select class="select" data-role="csv-scope" aria-label="CSV 导出范围">
            <option value="month"${settingsUiState.csvScope === 'month' ? ' selected' : ''}>按月份导出</option>
            <option value="all"${settingsUiState.csvScope === 'all' ? ' selected' : ''}>导出全部记录</option>
          </select>
          <select class="select" data-role="csv-month" data-testid="csv-month-select" aria-label="选择导出月份"${settingsUiState.csvScope === 'all' ? ' disabled' : ''}>
            ${availableMonths
              .map((ym) => {
                const cnt = monthCountMap.get(ym) || 0;
                return `<option value="${escapeHtml(ym)}"${settingsUiState.csvMonth === ym ? ' selected' : ''}>${escapeHtml(ym)}（${cnt}条）</option>`;
              })
              .join('')}
          </select>
        </div>
        <button type="button" class="btn btn-secondary btn-block" data-testid="btn-export-csv">导出工时表格（CSV）</button>
        <button type="button" class="btn btn-ghost btn-block ts-settings-btn" data-testid="btn-settings-timesheet">查看/分享月度工时表（PNG）</button>
        <div class="settings-hint">${escapeHtml(CSV_PRECISION_NOTE)}</div>
      </div>

      <div class="form-row" style="padding-top:8px;border-top:1px solid var(--border);">
        <span class="form-label">记录备份（不含照片）</span>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <button type="button" class="btn btn-secondary btn-sm" data-testid="btn-export-json">导出备份</button>
          <label class="btn btn-secondary btn-sm" style="position:relative;overflow:hidden;">
            <span>恢复备份</span>
            <input type="file" accept=".json,application/json" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;" data-testid="restore-backup-input" />
          </label>
        </div>
        <div class="conflict-banner" data-role="restore-error-box"${settingsUiState.lastRestoreError ? '' : ' hidden style="display:none;"'}>
          <strong>恢复失败（原数据未改动）</strong>
          <span data-role="restore-error-text">${escapeHtml(settingsUiState.lastRestoreError)}</span>
        </div>
      </div>
    `;

    const csvScopeSel = exportCard.querySelector('[data-role="csv-scope"]');
    const csvMonthSel = exportCard.querySelector('[data-role="csv-month"]');

    csvScopeSel.addEventListener('change', () => {
      settingsUiState.csvScope = csvScopeSel.value;
      csvMonthSel.disabled = settingsUiState.csvScope === 'all';
    });

    csvMonthSel.addEventListener('change', () => {
      if (csvMonthSel.value) {
        settingsUiState.csvMonth = csvMonthSel.value;
        settingsUiState.csvMonthEdited = true;
      }
    });

    exportCard.querySelector('[data-testid="btn-export-csv"]').addEventListener('click', () => {
      try {
        const liveScope = csvScopeSel.value === 'all' ? 'all' : csvMonthSel.value || settingsUiState.csvMonth;
        settingsUiState.csvScope = csvScopeSel.value;
        if (liveScope !== 'all') {
          settingsUiState.csvMonth = liveScope;
        }
        const { csv, filename, count } = store.exportCsv(liveScope);
        if (count === 0) {
          showToast(
            liveScope === 'all' ? '暂无可导出的打卡记录' : `${liveScope} 暂无打卡记录，请切换月份`,
            'warning',
            3000,
          );
          return;
        }
        downloadTextFile(csv, filename, 'text/csv;charset=utf-8');
        showToast(`已导出工时表格（共 ${count} 条记录，原记录均完整保留）`, 'success');
      } catch {
        showToast('导出表格失败，请稍后重试', 'error');
      }
    });

    exportCard.querySelector('[data-testid="btn-settings-timesheet"]').addEventListener('click', () => {
      const selectedMonth = csvMonthSel.value || settingsUiState.csvMonth || currentAppMonth;
      openMonthlyTimesheetSheet({ store, initialMonth: selectedMonth });
    });

    exportCard.querySelector('[data-testid="btn-export-json"]').addEventListener('click', async () => {
      try {
        const { json, filename } = await store.exportBackupJson();
        downloadTextFile(json, filename, 'application/json;charset=utf-8');
        showToast('已导出 JSON 记录备份（不含照片）', 'success');
      } catch {
        showToast('导出备份失败，请稍后重试', 'error');
      }
    });

    const restoreInput = exportCard.querySelector('[data-testid="restore-backup-input"]');
    const restoreErrorBox = exportCard.querySelector('[data-role="restore-error-box"]');
    const restoreErrorText = exportCard.querySelector('[data-role="restore-error-text"]');

    restoreInput.addEventListener('change', async (ev) => {
      const file = ev.target.files?.[0];
      ev.target.value = '';
      if (!file) return;

      const ok = await openConfirmDialog({
        title: '恢复备份（覆盖当前记录）',
        message:
          '此操作将先校验备份文件，校验通过后覆盖当前的工时记录、全局设置、调休安排和常用地点（已保存照片不会被删除）。确定继续吗？',
        confirmText: '确认覆盖恢复',
        danger: true,
      });
      if (!ok) return;

      try {
        const text = await file.text();
        const res = await store.restoreBackupJson(text);
        if (!res.ok) {
          const msg = formatRestoreErrorsChinese(res.errors);
          settingsUiState.lastRestoreError = msg;
          restoreErrorText.textContent = msg;
          setVisible(restoreErrorBox, true);
          showToast('备份文件无效，已拒绝恢复，原数据保持不变', 'error', 4000);
          return;
        }

        settingsUiState.lastRestoreError = '';
        setVisible(restoreErrorBox, false);
        showToast(`备份恢复成功：已导入 ${res.restoredCount} 条记录`, 'success', 3500);
      } catch {
        const msg = '读取或恢复备份文件失败，已拒绝导入并保留原数据。';
        settingsUiState.lastRestoreError = msg;
        restoreErrorText.textContent = msg;
        setVisible(restoreErrorBox, true);
        showToast(msg, 'error', 4000);
      }
    });
    return exportCard;
  }

  // =========================================================================
  // 5. Storage & Monthly Photo Cleanup (存储与按月清理旧照片)
  // =========================================================================
  function buildStorage() {
    const safeNMonths =
      Number.isSafeInteger(settingsUiState.cleanupMonths) && settingsUiState.cleanupMonths >= 1
        ? settingsUiState.cleanupMonths
        : 3;
    const initialCutoff = computeCleanupCutoffDate(new Date(getLiveNowMs(store)), safeNMonths);

    const storageCard = document.createElement('div');
    storageCard.className = 'settings-card';
    storageCard.innerHTML = `
      <div class="settings-row">
        <span style="font-size:14px;font-weight:600;" data-testid="photo-storage-stats">在册照片：${escapeHtml(formatMegabytes(photoStats.totalBytes))}（${photoStats.photoCount} 张）</span>
      </div>
      <div class="settings-hint" data-role="storage-quota-hint" hidden style="display:none;"></div>
      <div class="form-row" style="padding-top:6px;border-top:1px solid var(--border);">
        <label class="form-label" for="set-cleanup-months">按月清理旧照片</label>
        <div style="display:flex;align-items:center;gap:8px;">
          <input id="set-cleanup-months" type="number" class="input" style="max-width:92px;" min="1" max="120" step="1" value="${safeNMonths}" data-testid="cleanup-months-input" />
          <span style="font-size:14px;white-space:nowrap;">个月前</span>
          <button type="button" class="btn btn-danger btn-sm" style="margin-left:auto;" data-testid="btn-cleanup-photos">清理旧照片</button>
        </div>
        <div class="settings-hint" data-role="cleanup-cutoff-preview">清理 ${escapeHtml(initialCutoff)} 之前的照片，保留工时记录</div>
      </div>
      <div class="form-row" style="padding-top:8px;border-top:1px solid var(--border);">
        <button type="button" class="btn btn-secondary btn-block" data-testid="btn-clear-cache">清除页面缓存</button>
      </div>
    `;

    const quotaHintEl = storageCard.querySelector('[data-role="storage-quota-hint"]');
    getStorageQuotaEstimate().then((est) => {
      if (!document.body.contains(quotaHintEl)) return;
      if (est.supported && est.quota > 0) {
        const pct = Math.min(100, Math.round(est.ratio * 100));
        quotaHintEl.textContent = est.nearFull
          ? `警告：本机可用存储空间已用 ${pct}%（${formatMegabytes(est.usage)} / ${formatMegabytes(est.quota)}），建议尽快清理旧照片并导出备份。`
          : `本机可用存储空间参考：已用 ${formatMegabytes(est.usage)} / 约 ${formatMegabytes(est.quota)}（${pct}%）`;
        if (est.nearFull) {
          quotaHintEl.style.color = 'var(--red)';
          quotaHintEl.style.fontWeight = '600';
        }
        setVisible(quotaHintEl, true);
      }
    });

    const cleanupMonthsInp = storageCard.querySelector('#set-cleanup-months');
    const cutoffPreviewEl = storageCard.querySelector('[data-role="cleanup-cutoff-preview"]');
    const cleanupBtn = storageCard.querySelector('[data-testid="btn-cleanup-photos"]');
    const clearCacheBtn = storageCard.querySelector('[data-testid="btn-clear-cache"]');

    const updateCutoffPreview = () => {
      const n = Number.parseInt(cleanupMonthsInp.value, 10);
      if (!Number.isSafeInteger(n) || n < 1) {
        cutoffPreviewEl.textContent = '请输入大于等于 1 的整数月数';
        cleanupBtn.disabled = true;
        return null;
      }
      settingsUiState.cleanupMonths = n;
      const cutoff = computeCleanupCutoffDate(new Date(getLiveNowMs(store)), n);
      cutoffPreviewEl.textContent = `清理 ${cutoff} 之前的照片，保留全部工时记录`;
      cleanupBtn.disabled = false;
      return { n, cutoff };
    };

    cleanupMonthsInp.addEventListener('input', updateCutoffPreview);
    cleanupMonthsInp.addEventListener('change', updateCutoffPreview);

    cleanupBtn.addEventListener('click', async () => {
      const parsed = updateCutoffPreview();
      if (!parsed) return;

      const ok = await openConfirmDialog({
        title: '按月清理旧照片',
        message: `确定清理 ${parsed.cutoff} 之前的全部在册照片文件吗？照片文件清理后不可恢复，但全部工时记录会完整保留。`,
        confirmText: '确认清理',
        danger: true,
      });
      if (!ok) return;

      try {
        const result = await store.cleanupOldPhotos(parsed.n);
        showToast(
          result.cleanedCount > 0
            ? `已清理 ${result.cleanedCount} 张旧照片，释放 ${formatBytes(result.freedBytes)}，全部工时记录已保留`
            : `${result.cutoffDate} 之前没有可清理的在册照片`,
          'success',
          3600,
        );
      } catch {
        showToast('清理旧照片失败，请稍后重试', 'error');
      }
    });

    clearCacheBtn.addEventListener('click', async () => {
      const ok = await openConfirmDialog({
        title: '清除缓存',
        message: '仅清页面缓存，不会删除工时记录和照片。清理后建议重新加载页面，确定继续吗？',
        confirmText: '确认清除',
        cancelText: '取消',
      });
      if (!ok) return;

      try {
        clearCacheBtn.disabled = true;
        await clearPwaStaticCaches();
        const shouldReload = await openConfirmDialog({
          title: '页面缓存已清除',
          message: '已清理离线页面缓存，工时记录、设置、地点和照片均完好保留。是否立即重新加载页面？',
          confirmText: '立即重新加载',
          cancelText: '稍后刷新',
        });
        if (shouldReload) {
          window.location.reload();
        } else {
          showToast('页面缓存已清除，请手动重新加载页面', 'success', 3600);
        }
      } catch {
        showToast('清除页面缓存失败，请稍后重试', 'error');
      } finally {
        clearCacheBtn.disabled = false;
      }
    });
    return storageCard;
  }

  // Build only the requested form, using the current saved values on each open.
  const present = (title, build) => {
    const section = build();
    let unsubscribe;
    const sheet = openSheet({ title, bodyEl: section, onClose: () => unsubscribe?.() });
    // Discard the old form once its saved data has been reloaded.
    unsubscribe = store.subscribe(() => {
      const latest = store.getState();
      if (latest.settings !== state.settings || latest.locations !== state.locations ||
          latest.photoStats !== state.photoStats) sheet.close();
    });
  };
  const group = (title, items) => {
    const block = document.createElement('section');
    block.className = 'settings-group';
    block.innerHTML = `<h2>${title}</h2><div></div>`;
    for (const [icon, label, value, action] of items) {
      const button = document.createElement('button');
      button.innerHTML = `${icons[icon]}${label}<small>${escapeHtml(value)}</small>${icons.next}`;
      button.onclick = action;
      block.lastChild.append(button);
    }
    containerEl.append(block);
  };
  group('日常打卡', [
    ['clock', '上下班与工时', `${defaultRule.regularLimitMinutes / 60} 小时`, () => present('上下班与工时', buildGlobal)],
    ['moon', '午休与加班', defaultRule.lunchEnabled ? (defaultRule.lunchStart || '12:00') : '不扣除', () => present('午休与加班', () => buildGlobal({ lunchOnly: true }))],
    ['pin', '常用地点', `${locations.length} 个`, () => present('常用地点', buildLoc)],
  ]);
  group('数据管理', [
    ['cal', '数据导出与备份', 'CSV / PNG / JSON', () => present('数据导出与备份', buildExport)],
    ['gear', '存储与清理', '照片与缓存', () => present('存储与清理', buildStorage)],
  ]);
  group('应用', [
    ['pin', '隐私与离线说明', '', () => present('隐私与离线说明', () => privacySec)],
  ]);

  // =========================================================================
  // 6. Privacy & Offline Statement (Honest & Accurate)
  // =========================================================================
  const privacySec = document.createElement('section');
  privacySec.className = 'settings-section';
  privacySec.innerHTML = `

    <div class="privacy-box" data-testid="privacy-notice">安装后核心打卡、工时结算与照片识图不依赖网络；仅在联网解析实时定位或照片坐标的中文地址时查询公开地图地址服务，其余记录与照片均仅保存在本机，仅在用户主动导出（CSV/JSON）或调用系统分享时离开本机。</div>
  `;

  // =========================================================================
  // 6.5 Install App Card (PWA — hidden when already standalone / installed)
  // =========================================================================
  const installState = pwaInstallController.getState();
  if (!installState.isStandalone && installState.mode !== 'installed') {
    const installSec = document.createElement('section');
    installSec.className = 'settings-section';
    installSec.dataset.testid = 'pwa-install-section';
    installSec.innerHTML = `<h2>安装应用</h2>`;

    const installCard = document.createElement('div');
    installCard.className = 'settings-card pwa-install-card';
    installCard.dataset.testid = 'pwa-install-card';

    if (installState.mode === 'prompt') {
      installCard.innerHTML = `
        <div class="pwa-install-desc">将「打卡记工时」安装到手机桌面，全屏独立打开，离线也能正常打卡与查工时。</div>
        <button type="button" class="pwa-install-btn" data-testid="btn-pwa-install">安装到桌面</button>
      `;
      const installBtn = installCard.querySelector('[data-testid="btn-pwa-install"]');
      installBtn.addEventListener('click', async () => {
        if (installBtn.disabled) return;
        installBtn.disabled = true;
        try {
          const res = await pwaInstallController.promptInstall();
          if (res.outcome === 'accepted') {
            showToast('已安装', 'success', 2800);
          } else {
            showToast('已取消', 'info', 2400);
          }
        } finally {
          installBtn.disabled = false;
        }
      });
    } else if (installState.mode === 'ios_guide') {
      installCard.innerHTML = `
        <div class="pwa-install-desc">iPhone 安装到主屏幕步骤：</div>
        <ol class="pwa-install-steps" data-testid="pwa-ios-guide">
          <li>点底部分享</li>
          <li>添加到主屏幕</li>
          <li>点击右上角「添加」</li>
        </ol>
        <div class="pwa-install-note">安装完成后可像原生 App 一样从桌面直接打开，离线也能正常使用。</div>
      `;
    } else {
      installCard.innerHTML = `
        <div class="pwa-install-desc" data-testid="pwa-install-unsupported">当前浏览器不支持一键安装，请用 Chrome / Safari 打开</div>
      `;
    }

    installSec.appendChild(installCard);
    containerEl.appendChild(installSec);
  }

  // =========================================================================
  // 7. Hidden Camera Watermark Time Switch (unlocked by 3-tap version + password 000)
  // =========================================================================
  if (settingsUiState.watermarkTimeSwitchUnlocked) {
    const hiddenSec = document.createElement('section');
    hiddenSec.className = 'settings-section';
    hiddenSec.dataset.testid = 'hidden-watermark-time-section';
    hiddenSec.innerHTML = `<h2>高级设置</h2>`;

    const hiddenCard = document.createElement('div');
    hiddenCard.className = 'settings-card';
    const allowWmEdit = Boolean(settings.allowClockTimeEdit);
    hiddenCard.innerHTML = `
      <div class="settings-row">
        <label for="set-allow-camera-wm-time" style="font-size:14px;font-weight:600;">允许在相机里修改水印时间</label>
        <input id="set-allow-camera-wm-time" type="checkbox" style="width:20px;height:20px;" data-testid="toggle-allow-camera-watermark-time"${allowWmEdit ? ' checked' : ''} />
      </div>
      <div class="settings-hint">打开后，在实时相机页可直接修改本次拍照的水印时间，水印立即同步更新；不影响工时计算和已保存打卡记录的时间。</div>
    `;
    const wmToggle = hiddenCard.querySelector('#set-allow-camera-wm-time');
    wmToggle.addEventListener('change', async () => {
      if (store.getState().saving) {
        wmToggle.checked = !wmToggle.checked;
        return;
      }
      const nextVal = wmToggle.checked;
      try {
        await store.updateSettings({ allowClockTimeEdit: nextVal });
        showToast(
          nextVal
            ? '已开启：可在实时相机里修改水印时间'
            : '已关闭：实时相机水印锁定实时时间',
          'success',
        );
      } catch {
        wmToggle.checked = !nextVal;
        showToast('保存开关失败，请稍后重试', 'error');
      }
    });

    hiddenSec.appendChild(hiddenCard);
    containerEl.appendChild(hiddenSec);
  }

  // =========================================================================
  // 8. Build Version Indicator (3-tap -> password 000 unlocks hidden switch)
  // =========================================================================
  const buildVersion =
    typeof __APP_BUILD_VERSION__ === 'string' && __APP_BUILD_VERSION__.trim()
      ? __APP_BUILD_VERSION__.trim()
      : 'dev';
  const versionFooter = document.createElement('div');
  versionFooter.className = 'app-version-footer';
  versionFooter.dataset.testid = 'app-build-version';
  versionFooter.textContent = `当前版本：${buildVersion}`;
  versionFooter.style.cursor = 'pointer';
  versionFooter.addEventListener('click', async () => {
    const now = Date.now();
    if (now - versionLastTapMs > 2500) {
      versionTapCount = 0;
    }
    versionLastTapMs = now;
    versionTapCount += 1;
    if (versionTapCount < 3) {
      return;
    }
    versionTapCount = 0;
    if (settingsUiState.watermarkTimeSwitchUnlocked) {
      return;
    }
    const pwd = await openPasswordPromptDialog({
      title: '隐藏入口验证',
      message: '请输入密码以显示相机水印时间开关',
      placeholder: '请输入密码',
      confirmText: '确认',
      inputTestId: 'hidden-entry-password-input',
    });
    if (pwd === null) {
      return;
    }
    if (pwd === '000') {
      settingsUiState.watermarkTimeSwitchUnlocked = true;
      renderSettingsTab(containerEl, store);
      const unlockedEl = containerEl.querySelector('[data-testid="hidden-watermark-time-section"]');
      unlockedEl?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      showToast('已显示「允许在相机里修改水印时间」开关', 'success', 2800);
    } else {
      showToast('密码不对', 'error', 2600);
    }
  });
  containerEl.appendChild(versionFooter);
}

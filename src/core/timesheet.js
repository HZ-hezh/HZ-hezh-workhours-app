/**
 * Monthly timesheet whitelist projection & dynamic pagination engine.
 * Strictly reuses calc.js / status.js / date.js without altering core calculation logic.
 * Privacy whitelist: exposes ONLY workerName, month, daily date/weekday/times/regular/overtime/status,
 * monthly totals, and page numbers. Never passes through locationName, GPS, photos, notes, or ruleSnapshot.
 */

import {
  daysInMonth,
  formatLocalDate,
  getIsoWeekday,
  isScheduledWorkday,
} from './date.js';
import { formatMinutesToChineseDuration } from './calc.js';
import {
  RECORD_STATUS,
  calcRecordWorkHours,
  deriveRecordStatus,
  getRecordSegments,
  summarizeWorkRecords,
} from './status.js';

const WEEKDAY_LABELS = ['', '一', '二', '三', '四', '五', '六', '日'];
const MONTH_RE = /^(\d{4})-(\d{2})$/;

export const TIMESHEET_LAYOUT = Object.freeze({
  width: 750,
  height: 1060,
  scale: 2,
  padX: 36,
  padY: 36,
  headerHeight: 112,
  summaryHeight: 108,
  tableHeaderHeight: 44,
  footerHeight: 48,
  rowHeight: 42,
  multiSegBaseHeight: 26,
  multiSegLineHeight: 18,
  headerGap: 16,
  summaryGap: 12,
  footerGap: 12,
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

function normalizeMonth(month, nowMs) {
  if (typeof month === 'string' && MONTH_RE.test(month)) {
    const [, yStr, mStr] = MONTH_RE.exec(month);
    const m = Number(mStr);
    if (m >= 1 && m <= 12) {
      return `${yStr}-${mStr}`;
    }
  }
  return formatLocalDate(new Date(nowMs)).slice(0, 7);
}

function formatDurationCell(minutes) {
  return minutes > 0 ? formatMinutesToChineseDuration(minutes) : '—';
}

function buildTimeLines(segments, status) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return ['—'];
  }
  if (status === RECORD_STATUS.COMPLETE) {
    return segments.map((seg) => `${seg.clockIn ?? '缺'}–${seg.clockOut ?? '缺'}`);
  }
  if (status === RECORD_STATUS.ACTIVE) {
    return segments.map((seg) => {
      if (seg.clockIn && seg.clockOut) {
        return `${seg.clockIn}–${seg.clockOut}`;
      }
      if (seg.clockIn && !seg.clockOut) {
        return `${seg.clockIn}–进行中`;
      }
      return '—';
    });
  }
  if (status === RECORD_STATUS.MISSING) {
    const lines = segments
      .filter((seg) => seg && (seg.clockIn || seg.clockOut))
      .map((seg) => `${seg.clockIn ?? '缺'}–${seg.clockOut ?? '缺'}`);
    return lines.length > 0 ? lines : ['—'];
  }
  return ['—'];
}

/**
 * Computes pixel height for a single timesheet row in logical canvas coordinates.
 */
export function getTimesheetRowHeight(row, layoutConfig = TIMESHEET_LAYOUT) {
  const segCount = Math.max(
    Array.isArray(row?.timeLines) ? row.timeLines.length : 1,
    Number(row?.segmentCount) || 1,
  );
  if (segCount >= 2) {
    return layoutConfig.multiSegBaseHeight + segCount * layoutConfig.multiSegLineHeight;
  }
  return layoutConfig.rowHeight;
}

/**
 * Dynamically paginates rows without clipping or dropping any row.
 * Page 1 reserves space for header + summary + table header + footer;
 * Page 2+ omits summary card so more rows fit cleanly.
 */
export function paginateTimesheetRows(rows, layoutConfig = TIMESHEET_LAYOUT) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const cfg = { ...TIMESHEET_LAYOUT, ...layoutConfig };

  const fixedBase =
    cfg.padY * 2 +
    cfg.headerHeight +
    cfg.headerGap +
    cfg.tableHeaderHeight +
    cfg.footerGap +
    cfg.footerHeight;

  const firstPageMaxBody = Math.max(
    cfg.rowHeight,
    cfg.height - fixedBase - cfg.summaryHeight - cfg.summaryGap,
  );
  const nextPageMaxBody = Math.max(cfg.rowHeight, cfg.height - fixedBase);

  const rawPages = [];
  let currentRows = [];
  let usedHeight = 0;
  let maxBody = firstPageMaxBody;

  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    const rowHeight = getTimesheetRowHeight(row, cfg);
    if (currentRows.length > 0 && usedHeight + rowHeight > maxBody) {
      rawPages.push(currentRows);
      currentRows = [];
      usedHeight = 0;
      maxBody = nextPageMaxBody;
    }
    currentRows.push({ ...row, rowHeight });
    usedHeight += rowHeight;
  }

  if (currentRows.length > 0 || rawPages.length === 0) {
    rawPages.push(currentRows);
  }

  const totalPages = rawPages.length;
  return rawPages.map((pageRows, idx) => ({
    pageNumber: idx + 1,
    totalPages,
    pageLabel: `第 ${idx + 1} / ${totalPages} 页`,
    showSummary: idx === 0,
    rows: pageRows,
  }));
}

/**
 * Builds the privacy-whitelisted monthly timesheet model aligned with CSV / summarizeWorkRecords.
 */
export function buildMonthlyTimesheetModel({
  records = [],
  month,
  workerName = '',
  nowMs = Date.now(),
  dayOverrides = {},
  layoutConfig = TIMESHEET_LAYOUT,
} = {}) {
  const safeMonth = normalizeMonth(month, nowMs);
  const [yearStr, monthStr] = safeMonth.split('-');
  const year = Number(yearStr);
  const monthNum = Number(monthStr);
  const totalDays = daysInMonth(year, monthNum);

  const safeRecords = Array.isArray(records) ? records : [];
  const monthRecords = safeRecords.filter(
    (rec) => rec && typeof rec.workDate === 'string' && rec.workDate.startsWith(safeMonth),
  );

  const recordByDate = new Map();
  let fallbackWorkerName = '';
  for (let i = 0; i < monthRecords.length; i += 1) {
    const rec = monthRecords[i];
    if (!recordByDate.has(rec.workDate)) {
      recordByDate.set(rec.workDate, rec);
    }
    if (!fallbackWorkerName && typeof rec.workerName === 'string' && rec.workerName.trim()) {
      fallbackWorkerName = rec.workerName.trim();
    }
  }

  const cleanWorkerName = String(workerName || '').trim() || fallbackWorkerName || '未填写';
  const rawSummary = summarizeWorkRecords(monthRecords, nowMs);

  const summary = {
    completeDays: rawSummary.completeDays,
    missingDays: rawSummary.missingDays,
    activeDays: rawSummary.activeDays,
    noWorkDays: rawSummary.noWorkDays,
    totalMinutes: rawSummary.totalMinutes,
    regularMinutes: rawSummary.regularMinutes,
    overtimeMinutes: rawSummary.overtimeMinutes,
    totalText: formatMinutesToChineseDuration(rawSummary.totalMinutes),
    regularText: formatMinutesToChineseDuration(rawSummary.regularMinutes),
    overtimeText: formatMinutesToChineseDuration(rawSummary.overtimeMinutes),
  };

  const rows = [];
  for (let day = 1; day <= totalDays; day += 1) {
    const dateStr = `${safeMonth}-${pad2(day)}`;
    const isoWd = getIsoWeekday(dateStr);
    const weekday = WEEKDAY_LABELS[isoWd];
    const dateLabel = `${pad2(monthNum)}-${pad2(day)} 周${weekday}`;
    const rec = recordByDate.get(dateStr) || null;

    if (!rec) {
      const scheduled = isScheduledWorkday(dateStr, dayOverrides);
      rows.push({
        date: dateStr,
        weekday,
        dateLabel,
        timeLines: ['—'],
        segmentCount: 1,
        regularMinutes: 0,
        overtimeMinutes: 0,
        totalMinutes: 0,
        regularText: '—',
        overtimeText: '—',
        status: 'none',
        statusLabel: scheduled ? '未记录' : '休',
        statusTone: 'rest',
      });
      continue;
    }

    const status = deriveRecordStatus(rec, nowMs);
    const segments = getRecordSegments(rec);
    const timeLines = buildTimeLines(segments, status);

    if (status === RECORD_STATUS.COMPLETE) {
      const calc = calcRecordWorkHours(rec);
      const isOvertime =
        calc.overtimeMinutes > 0 || rec.ruleSnapshot?.dayMode === 'overtime_all';
      const statusLabel = isOvertime ? '加班' : calc.isEarlyLeave ? '早退' : '正常';
      const statusTone = isOvertime || calc.isEarlyLeave ? 'amber' : 'green';
      rows.push({
        date: dateStr,
        weekday,
        dateLabel,
        timeLines,
        segmentCount: Math.max(1, timeLines.length),
        regularMinutes: calc.regularMinutes,
        overtimeMinutes: calc.overtimeMinutes,
        totalMinutes: calc.totalMinutes,
        regularText: formatDurationCell(calc.regularMinutes),
        overtimeText: formatDurationCell(calc.overtimeMinutes),
        status,
        statusLabel,
        statusTone,
      });
      continue;
    }

    if (status === RECORD_STATUS.MISSING) {
      rows.push({
        date: dateStr,
        weekday,
        dateLabel,
        timeLines,
        segmentCount: Math.max(1, timeLines.length),
        regularMinutes: 0,
        overtimeMinutes: 0,
        totalMinutes: 0,
        regularText: '—',
        overtimeText: '—',
        status,
        statusLabel: '缺卡',
        statusTone: 'red',
      });
      continue;
    }

    if (status === RECORD_STATUS.ACTIVE) {
      rows.push({
        date: dateStr,
        weekday,
        dateLabel,
        timeLines,
        segmentCount: Math.max(1, timeLines.length),
        regularMinutes: 0,
        overtimeMinutes: 0,
        totalMinutes: 0,
        regularText: '—',
        overtimeText: '—',
        status,
        statusLabel: '未结算',
        statusTone: 'green',
      });
      continue;
    }

    rows.push({
      date: dateStr,
      weekday,
      dateLabel,
      timeLines: ['—'],
      segmentCount: 1,
      regularMinutes: 0,
      overtimeMinutes: 0,
      totalMinutes: 0,
      regularText: '—',
      overtimeText: '—',
      status: RECORD_STATUS.NO_WORK,
      statusLabel: '调休/没活',
      statusTone: 'indigo',
    });
  }

  const pages = paginateTimesheetRows(rows, layoutConfig);

  return {
    workerName: cleanWorkerName,
    month: safeMonth,
    monthTitle: `${yearStr}年${monthStr}月`,
    summary,
    rows,
    pages,
  };
}

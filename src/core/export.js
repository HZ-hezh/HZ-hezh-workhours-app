import {
  isValidTimestampMs,
} from './validate.js';
import {
  formatMinutesToHours,
} from './calc.js';
import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  calcRecordWorkHours,
} from './status.js';

export const CSV_HEADERS = Object.freeze([
  '日期',
  '日期类型',
  '出勤状态',
  '打卡人',
  '上班时间',
  '下班时间',
  '午休分钟',
  '打卡地点',
  '总分钟',
  '正常分钟',
  '加班分钟',
  '总工时(h)',
  '正常工时(h)',
  '加班工时(h)',
  '备注',
]);

export const CSV_PRECISION_NOTE = '三个分钟列是准确值，小时列仅为两位小数展示';

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const CSV_NEEDS_QUOTING_RE = /[",\r\n]/;

export function sanitizeCsvFormula(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  return FORMULA_TRIGGER_RE.test(str) ? `'${str}` : str;
}

export function escapeCsvField(value, { protectFormula = false } = {}) {
  const raw = value === null || value === undefined ? '' : String(value);
  const text = protectFormula ? sanitizeCsvFormula(raw) : raw;
  if (CSV_NEEDS_QUOTING_RE.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function getDayTypeLabel(record) {
  const dayMode = record.ruleSnapshot?.dayMode;
  if (dayMode === 'overtime_all') {
    return record.scheduledWorkday ? '全天加班' : '周末/节假日加班';
  }
  if (dayMode === 'custom_overtime') {
    return '调休/指定加班';
  }
  return record.scheduledWorkday ? '工作日' : '休息日';
}

function getAttendanceStatusLabel(status, calc) {
  if (status === RECORD_STATUS.COMPLETE) {
    return calc && calc.isEarlyLeave ? '提前下班' : '正常出勤';
  }
  if (status === RECORD_STATUS.NO_WORK) {
    return '到场没活';
  }
  if (status === RECORD_STATUS.ACTIVE) {
    return '进行中';
  }
  return '缺卡';
}

export function exportRecordsToCsv(records, { nowMs = Date.now() } = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs: ${nowMs}`);
  }

  const sorted = [...records].sort((a, b) => {
    const dateA = String(a?.workDate ?? '');
    const dateB = String(b?.workDate ?? '');
    if (dateA < dateB) return -1;
    if (dateA > dateB) return 1;
    return 0;
  });

  const seenDates = new Set();
  for (const record of sorted) {
    if (!record || typeof record !== 'object' || typeof record.workDate !== 'string') {
      throw new TypeError('Each record must be an object with a workDate');
    }
    if (seenDates.has(record.workDate)) {
      throw new Error(`Duplicate workDate in CSV export: ${record.workDate}`);
    }
    seenDates.add(record.workDate);
  }

  const lines = [CSV_HEADERS.map((h) => escapeCsvField(h)).join(',')];

  for (const record of sorted) {
    const status = deriveRecordStatus(record, nowMs);
    const calc =
      status === RECORD_STATUS.COMPLETE ? calcRecordWorkHours(record) : null;

    const lunchMinutes = calc ? calc.lunchDeductedMinutes : 0;
    const totalMinutes = calc ? calc.totalMinutes : 0;
    const regularMinutes = calc ? calc.regularMinutes : 0;
    const overtimeMinutes = calc ? calc.overtimeMinutes : 0;

    const segments = getRecordSegments(record);
    const isMultiSegment = segments.length >= 2;
    const clockInCell = isMultiSegment
      ? segments.map((s) => `${s.clockIn ?? ''}-${s.clockOut ?? ''}`).join('; ')
      : (record.clockIn ?? '');
    const clockOutCell = isMultiSegment
      ? (segments[segments.length - 1]?.clockOut ?? '')
      : (record.clockOut ?? '');

    const row = [
      escapeCsvField(record.workDate),
      escapeCsvField(getDayTypeLabel(record)),
      escapeCsvField(getAttendanceStatusLabel(status, calc)),
      escapeCsvField(record.workerName ?? '', { protectFormula: true }),
      escapeCsvField(clockInCell),
      escapeCsvField(clockOutCell),
      escapeCsvField(lunchMinutes),
      escapeCsvField(record.locationName ?? '', { protectFormula: true }),
      escapeCsvField(totalMinutes),
      escapeCsvField(regularMinutes),
      escapeCsvField(overtimeMinutes),
      escapeCsvField(formatMinutesToHours(totalMinutes)),
      escapeCsvField(formatMinutesToHours(regularMinutes)),
      escapeCsvField(formatMinutesToHours(overtimeMinutes)),
      escapeCsvField(record.note ?? '', { protectFormula: true }),
    ];

    lines.push(row.join(','));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

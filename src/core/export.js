import {
  MS_PER_MINUTE,
  formatLocalDate,
  addDays,
  parseTimeToMinutes,
  buildLocalMinuteTimestamp,
  formatUtcIcsTimestamp,
  isScheduledWorkday,
} from './date.js';
import {
  isValidInteger,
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

const UTF8_ENCODER = new TextEncoder();
const ICS_MAX_LINE_OCTETS = 75;
const REMINDER_EVENT_DURATION_MINUTES = 15;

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

export function escapeIcsText(text) {
  if (text === null || text === undefined) {
    return '';
  }
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function foldIcsLine(line) {
  const str = String(line ?? '');
  if (UTF8_ENCODER.encode(str).length <= ICS_MAX_LINE_OCTETS) {
    return str;
  }

  const chunks = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of str) {
    const chBytes = UTF8_ENCODER.encode(ch).length;
    if (currentBytes > 0 && currentBytes + chBytes > ICS_MAX_LINE_OCTETS) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks.join('\r\n');
}

export function computeScheduledReminders({
  nowMs = Date.now(),
  days = 14,
  clockInTime = '08:00',
  clockOutTime = '17:00',
  remindBeforeMinutes = 10,
  dayOverrides = {},
  clockInSummary = '上班打卡提醒',
  clockOutSummary = '下班打卡提醒',
} = {}) {
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs: ${nowMs}`);
  }
  if (!isValidInteger(days) || days < 1) {
    throw new RangeError(`days must be a positive integer: ${days}`);
  }

  const clockInMin = parseTimeToMinutes(clockInTime);
  if (clockInMin === null) {
    throw new RangeError(`Invalid clockInTime: ${clockInTime}`);
  }
  const clockOutMin = parseTimeToMinutes(clockOutTime);
  if (clockOutMin === null) {
    throw new RangeError(`Invalid clockOutTime: ${clockOutTime}`);
  }
  if (
    !isValidInteger(remindBeforeMinutes) ||
    remindBeforeMinutes < 0 ||
    remindBeforeMinutes > 1440
  ) {
    throw new RangeError(`Invalid remindBeforeMinutes: ${remindBeforeMinutes}`);
  }
  if (dayOverrides !== undefined && (dayOverrides === null || typeof dayOverrides !== 'object' || Array.isArray(dayOverrides))) {
    throw new TypeError('dayOverrides must be a plain object');
  }

  const todayDate = formatLocalDate(new Date(nowMs));
  const endDate = addDays(todayDate, days - 1);
  const events = [];
  let lastScheduledDate = null;

  for (let offset = 0; offset < days; offset += 1) {
    const workDate = addDays(todayDate, offset);
    if (!isScheduledWorkday(workDate, dayOverrides)) {
      continue;
    }

    const inStartMs = buildLocalMinuteTimestamp(workDate, clockInTime);
    if (inStartMs > nowMs) {
      events.push({
        workDate,
        type: 'clock_in',
        uid: `workhours-${workDate}-clock-in@local`,
        startMs: inStartMs,
        endMs: inStartMs + REMINDER_EVENT_DURATION_MINUTES * MS_PER_MINUTE,
        triggerMs: inStartMs - remindBeforeMinutes * MS_PER_MINUTE,
        remindBeforeMinutes,
        summary: String(clockInSummary),
      });
      lastScheduledDate = workDate;
    }

    const outDate = clockOutMin < clockInMin ? addDays(workDate, 1) : workDate;
    const outStartMs = buildLocalMinuteTimestamp(outDate, clockOutTime);
    if (outStartMs > nowMs) {
      events.push({
        workDate,
        type: 'clock_out',
        uid: `workhours-${workDate}-clock-out@local`,
        startMs: outStartMs,
        endMs: outStartMs + REMINDER_EVENT_DURATION_MINUTES * MS_PER_MINUTE,
        triggerMs: outStartMs - remindBeforeMinutes * MS_PER_MINUTE,
        remindBeforeMinutes,
        summary: String(clockOutSummary),
      });
      lastScheduledDate = workDate;
    }
  }

  return {
    events,
    startDate: todayDate,
    endDate,
    lastScheduledDate,
  };
}

export function exportRemindersToIcs(options = {}) {
  const effectiveNowMs = options.nowMs ?? Date.now();
  const { events } = computeScheduledReminders({
    ...options,
    nowMs: effectiveNowMs,
  });

  const dtstamp = formatUtcIcsTimestamp(effectiveNowMs);
  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//WorkHours App//Local Reminders//ZH',
    'CALSCALE:GREGORIAN',
  ];

  for (const event of events) {
    const escapedSummary = escapeIcsText(event.summary);
    rawLines.push('BEGIN:VEVENT');
    rawLines.push(`UID:${event.uid}`);
    rawLines.push(`DTSTAMP:${dtstamp}`);
    rawLines.push(`DTSTART:${formatUtcIcsTimestamp(event.startMs)}`);
    rawLines.push(`DTEND:${formatUtcIcsTimestamp(event.endMs)}`);
    rawLines.push(`SUMMARY:${escapedSummary}`);

    const eventDescription =
      event.type === 'clock_in'
        ? (options.clockInDescription ?? options.description)
        : (options.clockOutDescription ?? options.description);
    if (
      eventDescription !== undefined &&
      eventDescription !== null &&
      String(eventDescription).length > 0
    ) {
      rawLines.push(`DESCRIPTION:${escapeIcsText(eventDescription)}`);
    }

    rawLines.push('BEGIN:VALARM');
    rawLines.push('ACTION:DISPLAY');
    rawLines.push(`DESCRIPTION:${escapedSummary}`);
    rawLines.push(`TRIGGER:-PT${event.remindBeforeMinutes}M`);
    rawLines.push('END:VALARM');
    rawLines.push('END:VEVENT');
  }

  rawLines.push('END:VCALENDAR');

  return `${rawLines.map((line) => foldIcsLine(line)).join('\r\n')}\r\n`;
}

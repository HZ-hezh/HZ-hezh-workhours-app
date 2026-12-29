/**
 * Pure local-date and time utilities for the workhours core engine.
 * Never uses Date.prototype.toISOString() for local date formatting.
 */

export const MS_PER_MINUTE = 60000;
export const MS_PER_DAY = 86400000;
export const MINUTES_PER_DAY = 1440;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad4(n) {
  return String(n).padStart(4, '0');
}

function formatYmd(year, month, day) {
  if (
    !Number.isSafeInteger(year) ||
    year < 0 ||
    year > 9999 ||
    !Number.isSafeInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isSafeInteger(day) ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    throw new RangeError(`Invalid calendar date: ${year}-${month}-${day}`);
  }
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function makeUtcDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (year >= 0 && year < 100) {
    d.setUTCFullYear(year, month - 1, day);
  }
  return d;
}

/**
 * Returns true if year is a safe integer Gregorian leap year.
 */
export function isLeapYear(year) {
  if (!Number.isSafeInteger(year)) {
    return false;
  }
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Returns the number of calendar days in the given year and month (1..12).
 */
export function daysInMonth(year, month) {
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid year or month: ${year}-${month}`);
  }
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return DAYS_IN_MONTH[month];
}

/**
 * Strictly parses 'YYYY-MM-DD' into { year, month, day }, or returns null if invalid.
 */
export function parseLocalDate(dateStr) {
  if (typeof dateStr !== 'string') {
    return null;
  }
  const match = DATE_RE.exec(dateStr);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return null;
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return null;
  }
  return { year, month, day };
}

/**
 * Returns true iff dateStr is a strictly valid 'YYYY-MM-DD' calendar date.
 */
export function isValidDateString(dateStr) {
  return parseLocalDate(dateStr) !== null;
}

/**
 * Formats a valid Date (using local getters, never toISOString) or { year, month, day } as 'YYYY-MM-DD'.
 */
export function formatLocalDate(date) {
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) {
      throw new RangeError('Invalid Date');
    }
    return formatYmd(date.getFullYear(), date.getMonth() + 1, date.getDate());
  }
  if (date !== null && typeof date === 'object' && !Array.isArray(date)) {
    return formatYmd(date.year, date.month, date.day);
  }
  throw new RangeError('Expected a valid Date or { year, month, day } object');
}

/**
 * Formats a UTC epoch ms timestamp into local 'YYYY-MM-DD' at a fixed UTC offset in minutes.
 * Example: offsetMinutes = 480 for UTC+08:00.
 */
export function formatLocalDateWithOffset(ms, offsetMinutes) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`Invalid timestamp ms: ${ms}`);
  }
  if (typeof offsetMinutes !== 'number' || !Number.isFinite(offsetMinutes)) {
    throw new RangeError(`Invalid offsetMinutes: ${offsetMinutes}`);
  }
  const shifted = new Date(ms + offsetMinutes * MS_PER_MINUTE);
  if (Number.isNaN(shifted.getTime())) {
    throw new RangeError('Shifted timestamp is out of Date range');
  }
  return formatYmd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

/**
 * Formats a valid Date into local 'HH:MM' using local getters.
 */
export function formatLocalTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError('Invalid Date');
  }
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Strictly parses 'HH:MM' (00:00..23:59) into integer minutes (0..1439), or returns null.
 */
export function parseTimeToMinutes(timeStr) {
  if (typeof timeStr !== 'string') {
    return null;
  }
  const match = TIME_RE.exec(timeStr);
  if (!match) {
    return null;
  }
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

/**
 * Formats an integer minute-of-day (0..1439) into 'HH:MM'.
 */
export function formatMinutesToTime(minutes) {
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes >= MINUTES_PER_DAY) {
    throw new RangeError(`Minutes must be a safe integer in [0, 1439], got: ${minutes}`);
  }
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  return `${pad2(hh)}:${pad2(mm)}`;
}

/**
 * Adds deltaDays (safe integer) to a valid 'YYYY-MM-DD' date string using UTC calendar arithmetic (DST-immune).
 */
export function addDays(dateStr, deltaDays) {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string: ${dateStr}`);
  }
  if (!Number.isSafeInteger(deltaDays)) {
    throw new RangeError(`deltaDays must be a safe integer, got: ${deltaDays}`);
  }
  const d = makeUtcDate(parsed.year, parsed.month, parsed.day + deltaDays);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError(`Resulting date out of range for ${dateStr} + ${deltaDays}`);
  }
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Returns the signed integer day difference (dateStrB - dateStrA) via UTC calendar arithmetic.
 */
export function diffDays(dateStrA, dateStrB) {
  const parsedA = parseLocalDate(dateStrA);
  if (!parsedA) {
    throw new RangeError(`Invalid dateStrA: ${dateStrA}`);
  }
  const parsedB = parseLocalDate(dateStrB);
  if (!parsedB) {
    throw new RangeError(`Invalid dateStrB: ${dateStrB}`);
  }
  const msA = makeUtcDate(parsedA.year, parsedA.month, parsedA.day).getTime();
  const msB = makeUtcDate(parsedB.year, parsedB.month, parsedB.day).getTime();
  const diff = Math.round((msB - msA) / MS_PER_DAY);
  return diff === 0 ? 0 : diff;
}

/**
 * Returns ISO-8601 weekday for dateStr: 1 (Monday) through 7 (Sunday).
 */
export function getIsoWeekday(dateStr) {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) {
    throw new RangeError(`Invalid date string: ${dateStr}`);
  }
  const utcDay = makeUtcDate(parsed.year, parsed.month, parsed.day).getUTCDay();
  return utcDay === 0 ? 7 : utcDay;
}

/**
 * Returns true for Saturday (6) or Sunday (7), else false.
 */
export function isWeekend(dateStr) {
  const wd = getIsoWeekday(dateStr);
  return wd === 6 || wd === 7;
}

/**
 * Returns the Monday-to-Sunday week range { start, end } containing dateStr.
 */
export function getWeekRange(dateStr) {
  const wd = getIsoWeekday(dateStr);
  return {
    start: addDays(dateStr, 1 - wd),
    end: addDays(dateStr, 7 - wd),
  };
}

/**
 * Computes the 1st day of (current natural month - nMonths) as 'YYYY-MM-DD'.
 */
export function computeCleanupCutoffDate(nowDateOrStr, nMonths) {
  if (!Number.isSafeInteger(nMonths) || nMonths < 1) {
    throw new RangeError(`nMonths must be a safe integer >= 1, got: ${nMonths}`);
  }
  let year;
  let month;
  if (typeof nowDateOrStr === 'string') {
    const parsed = parseLocalDate(nowDateOrStr);
    if (!parsed) {
      throw new RangeError(`Invalid date string: ${nowDateOrStr}`);
    }
    year = parsed.year;
    month = parsed.month;
  } else if (nowDateOrStr instanceof Date) {
    if (Number.isNaN(nowDateOrStr.getTime())) {
      throw new RangeError('Invalid Date');
    }
    year = nowDateOrStr.getFullYear();
    month = nowDateOrStr.getMonth() + 1;
  } else {
    throw new RangeError('nowDateOrStr must be a valid Date or YYYY-MM-DD string');
  }

  const totalMonths = year * 12 + (month - 1) - nMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  return formatYmd(targetYear, targetMonth, 1);
}

/**
 * Builds a local-time epoch ms timestamp for dateStr + timeStr with seconds=0 and ms=0.
 */
export function buildLocalMinuteTimestamp(dateStr, timeStr) {
  const parsedDate = parseLocalDate(dateStr);
  if (!parsedDate) {
    throw new RangeError(`Invalid date string: ${dateStr}`);
  }
  const totalMinutes = parseTimeToMinutes(timeStr);
  if (totalMinutes === null) {
    throw new RangeError(`Invalid time string: ${timeStr}`);
  }
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  const d = new Date(parsedDate.year, parsedDate.month - 1, parsedDate.day, hour, minute, 0, 0);
  if (parsedDate.year >= 0 && parsedDate.year < 100) {
    d.setFullYear(parsedDate.year, parsedDate.month - 1, parsedDate.day);
  }
  const ms = d.getTime();
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Timestamp out of range for ${dateStr} ${timeStr}`);
  }
  return ms;
}

/**
 * Floors a finite epoch ms timestamp down to the start of its minute.
 */
export function floorTimestampToMinute(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`Expected finite timestamp ms, got: ${ms}`);
  }
  const floored = Math.floor(ms / MS_PER_MINUTE) * MS_PER_MINUTE;
  return floored === 0 ? 0 : floored;
}

/**
 * Formats a valid Date or finite ms timestamp as UTC ICS format 'YYYYMMDDTHHMMSSZ'.
 */
export function formatUtcIcsTimestamp(dateOrMs) {
  let d;
  if (dateOrMs instanceof Date) {
    if (Number.isNaN(dateOrMs.getTime())) {
      throw new RangeError('Invalid Date');
    }
    d = dateOrMs;
  } else if (typeof dateOrMs === 'number' && Number.isFinite(dateOrMs)) {
    d = new Date(dateOrMs);
    if (Number.isNaN(d.getTime())) {
      throw new RangeError(`Timestamp out of Date range: ${dateOrMs}`);
    }
  } else {
    throw new RangeError('Expected valid Date or finite timestamp ms');
  }
  const year = d.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw new RangeError(`Year out of range for ICS timestamp: ${year}`);
  }
  return (
    `${pad4(year)}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

/**
 * Returns whether dateStr is a scheduled workday, respecting boolean own properties in dayOverrides.
 */
export function isScheduledWorkday(dateStr, dayOverrides = {}) {
  if (!isValidDateString(dateStr)) {
    throw new RangeError(`Invalid date string: ${dateStr}`);
  }
  if (
    dayOverrides !== null &&
    typeof dayOverrides === 'object' &&
    Object.prototype.hasOwnProperty.call(dayOverrides, dateStr) &&
    typeof dayOverrides[dateStr] === 'boolean'
  ) {
    return dayOverrides[dateStr];
  }
  return !isWeekend(dateStr);
}

export const MIN_PLAUSIBLE_WORK_DATE = '2015-01-01';
export const MAX_FUTURE_WORK_DATE_DAYS = 1;

/**
 * Validates whether a YYYY-MM-DD date string falls within a plausible workdate range:
 * [2015-01-01, nowDate + 1 day] (allowing +1 day for cross-timezone / early-morning drift).
 * Never rewrites or guesses the year.
 */
export function validatePlausibleWorkDate(dateStr, nowMs = Date.now()) {
  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayDate = formatLocalDate(new Date(safeNowMs));
  const maxDate = addDays(todayDate, MAX_FUTURE_WORK_DATE_DAYS);

  if (typeof dateStr !== 'string' || !isValidDateString(dateStr.trim())) {
    return {
      plausible: false,
      reason: 'invalid',
      minDate: MIN_PLAUSIBLE_WORK_DATE,
      maxDate,
    };
  }
  const clean = dateStr.trim();
  if (clean < MIN_PLAUSIBLE_WORK_DATE) {
    return {
      plausible: false,
      reason: 'too_old',
      minDate: MIN_PLAUSIBLE_WORK_DATE,
      maxDate,
    };
  }
  if (clean > maxDate) {
    return {
      plausible: false,
      reason: 'future_date',
      minDate: MIN_PLAUSIBLE_WORK_DATE,
      maxDate,
    };
  }
  return {
    plausible: true,
    reason: null,
    minDate: MIN_PLAUSIBLE_WORK_DATE,
    maxDate,
  };
}

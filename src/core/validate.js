/**
 * Strict schema and domain validators for workhours records, rules, locations, and backups.
 */

import {
  MS_PER_MINUTE,
  MS_PER_DAY,
  MINUTES_PER_DAY,
  isValidDateString,
  parseTimeToMinutes,
} from './date.js';

export const SCHEMA_VERSION = 2;
export const CALC_VERSION = 1;
export const DAY_MODES = Object.freeze(['normal', 'overtime_all', 'custom_overtime']);
export const LOCATION_SOURCES = Object.freeze(['gps', 'last', 'manual', 'empty']);
export const PHOTO_STATES = Object.freeze([
  'present',
  'missing_photo',
  'cleaned',
  'restored_no_photo',
]);
export const WEEKEND_WORK_MODES = Object.freeze(['overtime', 'normal']);
export const CLOCK_OUT_ROUNDING_MODES = Object.freeze(['none', 'half_hour', 'one_hour']);

const MAX_SHIFT_DURATION_MS = MS_PER_DAY + 3600000;
const EVENING_WRAP_MIN = 1080; // 18:00
const MORNING_WRAP_MAX = 480; // 08:00

/**
 * Returns true for plain objects (Object.prototype or null prototype), excluding null and arrays.
 */
export function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns true iff v is a finite safe integer number.
 */
export function isValidInteger(v) {
  return typeof v === 'number' && Number.isSafeInteger(v);
}

/**
 * Returns true iff v is a valid safe integer millisecond timestamp.
 */
export function isValidTimestampMs(v) {
  return isValidInteger(v);
}

/**
 * Returns true iff v is a valid millisecond timestamp aligned to an exact minute boundary.
 */
export function isMinuteAlignedTimestamp(v) {
  return isValidTimestampMs(v) && v % MS_PER_MINUTE === 0;
}

/**
 * Recursively detects NaN, Infinity, or -Infinity anywhere in primitives, arrays, or objects.
 */
export function containsInvalidNumber(value, seen = new Set()) {
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (value instanceof Date) {
    return !Number.isFinite(value.getTime());
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsInvalidNumber(value[i], seen)) {
        return true;
      }
    }
    return false;
  }
  if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      if (containsInvalidNumber(k, seen) || containsInvalidNumber(v, seen)) {
        return true;
      }
    }
    return false;
  }
  if (value instanceof Set) {
    for (const item of value.values()) {
      if (containsInvalidNumber(item, seen)) {
        return true;
      }
    }
    return false;
  }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      return false;
    }
    for (let i = 0; i < value.length; i++) {
      const elem = value[i];
      if (typeof elem === 'number' && !Number.isFinite(elem)) {
        return true;
      }
    }
    return false;
  }

  for (const key of Object.keys(value)) {
    if (containsInvalidNumber(value[key], seen)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a { start, end } time window where both fields are valid 'HH:MM' strings.
 */
export function validateTimeWindow(win) {
  const errors = [];
  if (!isPlainObject(win)) {
    return { valid: false, errors: ['Time window must be a plain object'] };
  }
  if (containsInvalidNumber(win)) {
    errors.push('Time window contains invalid number (NaN/Infinity)');
  }
  if (parseTimeToMinutes(win.start) === null) {
    errors.push(`Invalid time window start: ${String(win.start)}`);
  }
  if (parseTimeToMinutes(win.end) === null) {
    errors.push(`Invalid time window end: ${String(win.end)}`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a ruleSnapshot object used for daily workhour calculation.
 */
export function validateRuleSnapshot(snapshot) {
  const errors = [];
  if (!isPlainObject(snapshot)) {
    return { valid: false, errors: ['ruleSnapshot must be a plain object'] };
  }
  if (containsInvalidNumber(snapshot)) {
    errors.push('ruleSnapshot contains invalid number (NaN/Infinity)');
  }
  if (typeof snapshot.dayMode !== 'string' || !DAY_MODES.includes(snapshot.dayMode)) {
    errors.push(`Invalid ruleSnapshot.dayMode: ${String(snapshot.dayMode)}`);
  }
  if (typeof snapshot.lunchEnabled !== 'boolean') {
    errors.push('ruleSnapshot.lunchEnabled must be a boolean');
  }
  if (parseTimeToMinutes(snapshot.lunchStart) === null) {
    errors.push(`Invalid ruleSnapshot.lunchStart: ${String(snapshot.lunchStart)}`);
  }
  if (parseTimeToMinutes(snapshot.lunchEnd) === null) {
    errors.push(`Invalid ruleSnapshot.lunchEnd: ${String(snapshot.lunchEnd)}`);
  }
  if (
    !isValidInteger(snapshot.regularLimitMinutes) ||
    snapshot.regularLimitMinutes < 0 ||
    snapshot.regularLimitMinutes > MINUTES_PER_DAY
  ) {
    errors.push(
      `ruleSnapshot.regularLimitMinutes must be a safe integer in [0, ${MINUTES_PER_DAY}]`,
    );
  }
  if (!Array.isArray(snapshot.customOvertimeWindows)) {
    errors.push('ruleSnapshot.customOvertimeWindows must be an array');
  } else {
    for (let i = 0; i < snapshot.customOvertimeWindows.length; i++) {
      const winRes = validateTimeWindow(snapshot.customOvertimeWindows[i]);
      if (!winRes.valid) {
        for (const err of winRes.errors) {
          errors.push(`customOvertimeWindows[${i}]: ${err}`);
        }
      }
    }
  }
  if (
    snapshot.overtimeOutsideStandard !== undefined &&
    typeof snapshot.overtimeOutsideStandard !== 'boolean'
  ) {
    errors.push('ruleSnapshot.overtimeOutsideStandard must be a boolean when defined');
  }
  if (
    snapshot.standardWorkStart !== undefined &&
    parseTimeToMinutes(snapshot.standardWorkStart) === null
  ) {
    errors.push(`Invalid ruleSnapshot.standardWorkStart: ${String(snapshot.standardWorkStart)}`);
  }
  if (
    snapshot.standardWorkEnd !== undefined &&
    parseTimeToMinutes(snapshot.standardWorkEnd) === null
  ) {
    errors.push(`Invalid ruleSnapshot.standardWorkEnd: ${String(snapshot.standardWorkEnd)}`);
  }
  if (
    snapshot.clampEarlyClockIn !== undefined &&
    typeof snapshot.clampEarlyClockIn !== 'boolean'
  ) {
    errors.push('ruleSnapshot.clampEarlyClockIn must be a boolean when defined');
  }
  if (
    snapshot.clockOutRounding !== undefined &&
    (typeof snapshot.clockOutRounding !== 'string' ||
      !CLOCK_OUT_ROUNDING_MODES.includes(snapshot.clockOutRounding))
  ) {
    errors.push(`Invalid ruleSnapshot.clockOutRounding: ${String(snapshot.clockOutRounding)}`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a dayOverrides map: keys must be valid 'YYYY-MM-DD' strings, values strictly booleans.
 */
export function validateDayOverrides(dayOverrides) {
  const errors = [];
  if (!isPlainObject(dayOverrides)) {
    return { valid: false, errors: ['dayOverrides must be a plain object'] };
  }
  for (const [key, val] of Object.entries(dayOverrides)) {
    if (!isValidDateString(key)) {
      errors.push(`Invalid dayOverrides date key: ${key}`);
    }
    if (typeof val !== 'boolean') {
      errors.push(`dayOverrides["${key}"] must be a boolean`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a dayNotes map: keys must be valid 'YYYY-MM-DD' strings, values strictly strings.
 */
export function validateDayNotes(dayNotes) {
  const errors = [];
  if (!isPlainObject(dayNotes)) {
    return { valid: false, errors: ['dayNotes must be a plain object'] };
  }
  for (const [key, val] of Object.entries(dayNotes)) {
    if (!isValidDateString(key)) {
      errors.push(`Invalid dayNotes date key: ${key}`);
    }
    if (typeof val !== 'string') {
      errors.push(`dayNotes["${key}"] must be a string`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Projects an ordered list of shift segments onto a continuous integer-minute timeline
 * anchored to workDate 00:00 (0..2879), validating strict non-overlap, chronological order,
 * and overnight continuity (< 24h total day span).
 */
export function resolveSegmentTimeline(segments) {
  const errors = [];
  const intervals = [];

  if (!Array.isArray(segments)) {
    return { valid: false, errors: ['segments must be an array'], intervals: [] };
  }
  if (segments.length === 0) {
    return { valid: true, errors: [], intervals: [] };
  }

  let firstStart = null;
  let prevEnd = -1;
  let openFound = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!isPlainObject(seg)) {
      errors.push(`segments[${i}] must be a plain object`);
      continue;
    }

    if (openFound) {
      errors.push(`segments[${i}] cannot follow an open segment without clockOut`);
    }

    const sMin = seg.clockIn === null ? null : parseTimeToMinutes(seg.clockIn);
    const eMin = seg.clockOut === null ? null : parseTimeToMinutes(seg.clockOut);

    if (seg.clockIn !== null && sMin === null) {
      errors.push(`Invalid segments[${i}].clockIn: ${String(seg.clockIn)}`);
      continue;
    }
    if (seg.clockOut !== null && eMin === null) {
      errors.push(`Invalid segments[${i}].clockOut: ${String(seg.clockOut)}`);
      continue;
    }
    if (sMin === null && eMin === null) {
      errors.push(`segments[${i}] must have at least clockIn or clockOut`);
      continue;
    }

    // Single missing-clock-in segment (clockOut-only missing shift)
    if (sMin === null && eMin !== null) {
      if (segments.length > 1) {
        errors.push(`segments[${i}] with null clockIn is only allowed as a single segment`);
      }
      intervals.push({
        index: i,
        startMin: null,
        endMin: eMin,
        startDayOffset: 0,
        endDayOffset: 0,
        isCrossMidnight: false,
        isZeroDuration: false,
        isOpen: false,
      });
      prevEnd = eMin;
      continue;
    }

    let start;
    let startDayOffset = 0;
    if (i === 0) {
      start = sMin;
      firstStart = start;
    } else if (sMin >= prevEnd) {
      start = sMin;
      startDayOffset = 0;
    } else if (
      prevEnd >= EVENING_WRAP_MIN &&
      sMin < MORNING_WRAP_MAX &&
      sMin + MINUTES_PER_DAY >= prevEnd
    ) {
      start = sMin + MINUTES_PER_DAY;
      startDayOffset = 1;
    } else {
      errors.push(
        `segments[${i}] (${seg.clockIn}) overlaps or precedes previous segment ending at minute ${prevEnd}`,
      );
      continue;
    }

    if (eMin === null) {
      // A deliberately deferred clock-out reserves the start, never an invented end.
      openFound = seg.deferredOut !== true;
      prevEnd = start;
      if (firstStart !== null && start - firstStart >= MINUTES_PER_DAY) {
        errors.push(`segments[${i}] start exceeds 24-hour day span`);
      }
      intervals.push({
        index: i,
        startMin: start,
        endMin: null,
        startDayOffset,
        endDayOffset: null,
        isCrossMidnight: startDayOffset > 0,
        isZeroDuration: false,
        isOpen: true,
      });
      continue;
    }

    let end;
    let endDayOffset;
    if (startDayOffset === 1) {
      end = eMin + MINUTES_PER_DAY;
      endDayOffset = 1;
      if (end < start) {
        errors.push(`segments[${i}] overnight clockOut (${seg.clockOut}) cannot precede clockIn (${seg.clockIn})`);
        continue;
      }
    } else if (eMin === sMin) {
      end = start;
      endDayOffset = 0;
    } else if (eMin < sMin) {
      end = eMin + MINUTES_PER_DAY;
      endDayOffset = 1;
    } else {
      end = eMin;
      endDayOffset = 0;
    }

    if (firstStart !== null && end - firstStart >= MINUTES_PER_DAY) {
      errors.push(`segments[${i}] total multi-segment day span must be < 24 hours`);
      continue;
    }
    if (prevEnd >= 0 && start < prevEnd) {
      errors.push(`segments[${i}] overlaps previous segment`);
      continue;
    }

    prevEnd = end;
    intervals.push({
      index: i,
      startMin: start,
      endMin: end,
      startDayOffset,
      endDayOffset,
      isCrossMidnight: endDayOffset > 0,
      isZeroDuration: end === start,
      isOpen: false,
    });
  }

  return { valid: errors.length === 0, errors, intervals };
}

/**
 * Validates a single shift segment object.
 */
export function validateSegment(seg, index = 0) {
  const errors = [];
  if (!isPlainObject(seg)) {
    return { valid: false, errors: [`segments[${index}] must be a plain object`] };
  }
  if (containsInvalidNumber(seg)) {
    errors.push(`segments[${index}] contains invalid number (NaN/Infinity)`);
  }
  if (typeof seg.id !== 'string' || seg.id.trim().length === 0) {
    errors.push(`segments[${index}].id must be a non-empty string`);
  }

  if (seg.clockIn === null) {
    if (seg.clockInAt !== null) {
      errors.push(`segments[${index}].clockInAt must be null when clockIn is null`);
    }
  } else {
    if (parseTimeToMinutes(seg.clockIn) === null) {
      errors.push(`Invalid segments[${index}].clockIn: ${String(seg.clockIn)}`);
    }
    if (!isMinuteAlignedTimestamp(seg.clockInAt)) {
      errors.push(
        `segments[${index}].clockInAt must be a minute-aligned timestamp when clockIn is non-null`,
      );
    }
  }

  if (seg.clockOut === null) {
    if (seg.clockOutAt !== null) {
      errors.push(`segments[${index}].clockOutAt must be null when clockOut is null`);
    }
  } else {
    if (parseTimeToMinutes(seg.clockOut) === null) {
      errors.push(`Invalid segments[${index}].clockOut: ${String(seg.clockOut)}`);
    }
    if (!isMinuteAlignedTimestamp(seg.clockOutAt)) {
      errors.push(
        `segments[${index}].clockOutAt must be a minute-aligned timestamp when clockOut is non-null`,
      );
    }
  }

  if (
    seg.clockInAt !== null &&
    seg.clockOutAt !== null &&
    isValidTimestampMs(seg.clockInAt) &&
    isValidTimestampMs(seg.clockOutAt)
  ) {
    if (seg.clockOutAt < seg.clockInAt) {
      errors.push(`segments[${index}].clockOutAt must be >= clockInAt`);
    } else if (seg.clockOutAt - seg.clockInAt >= MAX_SHIFT_DURATION_MS) {
      errors.push(`segments[${index}] duration must be < 25 hours`);
    }
  }

  if (
    seg.inPhotoId !== undefined &&
    seg.inPhotoId !== null &&
    (typeof seg.inPhotoId !== 'string' || seg.inPhotoId.trim().length === 0)
  ) {
    errors.push(`segments[${index}].inPhotoId must be null or a non-empty string`);
  }
  if (
    seg.outPhotoId !== undefined &&
    seg.outPhotoId !== null &&
    (typeof seg.outPhotoId !== 'string' || seg.outPhotoId.trim().length === 0)
  ) {
    errors.push(`segments[${index}].outPhotoId must be null or a non-empty string`);
  }
  if (
    seg.inPhotoState !== undefined &&
    seg.inPhotoState !== null &&
    (typeof seg.inPhotoState !== 'string' || !PHOTO_STATES.includes(seg.inPhotoState))
  ) {
    errors.push(`Invalid segments[${index}].inPhotoState: ${String(seg.inPhotoState)}`);
  }
  if (
    seg.outPhotoState !== undefined &&
    seg.outPhotoState !== null &&
    (typeof seg.outPhotoState !== 'string' || !PHOTO_STATES.includes(seg.outPhotoState))
  ) {
    errors.push(`Invalid segments[${index}].outPhotoState: ${String(seg.outPhotoState)}`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates an entire record.segments array (unique ids, valid slots, non-overlapping timeline).
 */
export function validateSegments(segments) {
  const errors = [];
  if (!Array.isArray(segments)) {
    return { valid: false, errors: ['record.segments must be an array'] };
  }

  const seenIds = new Set();
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const segRes = validateSegment(seg, i);
    if (!segRes.valid) {
      for (const err of segRes.errors) {
        errors.push(err);
      }
    }
    if (isPlainObject(seg) && typeof seg.id === 'string' && seg.id.trim().length > 0) {
      if (seenIds.has(seg.id)) {
        errors.push(`Duplicate segment id: ${seg.id}`);
      } else {
        seenIds.add(seg.id);
      }
    }
  }

  const timeline = resolveSegmentTimeline(segments);
  if (!timeline.valid) {
    for (const err of timeline.errors) {
      errors.push(err);
    }
  }

  // Verify consecutive segment timestamps do not overlap
  for (let i = 1; i < segments.length; i += 1) {
    const prev = segments[i - 1];
    const curr = segments[i];
    if (
      isPlainObject(prev) &&
      isPlainObject(curr) &&
      isValidTimestampMs(prev.clockOutAt) &&
      isValidTimestampMs(curr.clockInAt) &&
      curr.clockInAt < prev.clockOutAt
    ) {
      errors.push(`segments[${i}].clockInAt cannot be earlier than segments[${i - 1}].clockOutAt`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates a daily attendance record (supports both v1 single-segment and v2 segments[]).
 */
export function validateRecord(record) {
  const errors = [];
  if (!isPlainObject(record)) {
    return { valid: false, errors: ['record must be a plain object'] };
  }
  if (containsInvalidNumber(record)) {
    errors.push('record contains invalid number (NaN/Infinity)');
  }
  if (!isValidDateString(record.workDate)) {
    errors.push(`Invalid record.workDate: ${String(record.workDate)}`);
  }

  if (record.clockIn === null) {
    if (record.clockInAt !== null) {
      errors.push('record.clockInAt must be null when clockIn is null');
    }
  } else {
    if (parseTimeToMinutes(record.clockIn) === null) {
      errors.push(`Invalid record.clockIn: ${String(record.clockIn)}`);
    }
    if (!isMinuteAlignedTimestamp(record.clockInAt)) {
      errors.push('record.clockInAt must be a minute-aligned timestamp when clockIn is non-null');
    }
  }

  if (record.clockOut === null) {
    if (record.clockOutAt !== null) {
      errors.push('record.clockOutAt must be null when clockOut is null');
    }
  } else {
    if (parseTimeToMinutes(record.clockOut) === null) {
      errors.push(`Invalid record.clockOut: ${String(record.clockOut)}`);
    }
    if (!isMinuteAlignedTimestamp(record.clockOutAt)) {
      errors.push('record.clockOutAt must be a minute-aligned timestamp when clockOut is non-null');
    }
  }

  if (
    record.clockInAt !== null &&
    record.clockOutAt !== null &&
    isValidTimestampMs(record.clockInAt) &&
    isValidTimestampMs(record.clockOutAt)
  ) {
    if (record.clockOutAt < record.clockInAt) {
      errors.push('record.clockOutAt must be >= record.clockInAt');
    } else if (record.clockOutAt - record.clockInAt >= MAX_SHIFT_DURATION_MS) {
      errors.push('record shift duration must be < 25 hours (MS_PER_DAY + 3600000)');
    }
  }

  if (record.segments !== undefined) {
    const segsRes = validateSegments(record.segments);
    if (!segsRes.valid) {
      for (const err of segsRes.errors) {
        errors.push(`segments: ${err}`);
      }
    }
  }

  if (typeof record.scheduledWorkday !== 'boolean') {
    errors.push('record.scheduledWorkday must be a boolean');
  }
  if (typeof record.manualMissing !== 'boolean') {
    errors.push('record.manualMissing must be a boolean');
  }
  if (typeof record.noWork !== 'boolean') {
    errors.push('record.noWork must be a boolean');
  }

  const ruleRes = validateRuleSnapshot(record.ruleSnapshot);
  if (!ruleRes.valid) {
    for (const err of ruleRes.errors) {
      errors.push(`ruleSnapshot: ${err}`);
    }
  }

  if (record.calcVersion !== CALC_VERSION) {
    errors.push(`record.calcVersion must strictly equal ${CALC_VERSION}`);
  }

  if (record.workerName !== undefined && typeof record.workerName !== 'string') {
    errors.push('record.workerName must be a string when defined');
  }
  if (record.locationName !== undefined && typeof record.locationName !== 'string') {
    errors.push('record.locationName must be a string when defined');
  }
  if (record.note !== undefined && typeof record.note !== 'string') {
    errors.push('record.note must be a string when defined');
  }
  if (
    record.locationSource !== undefined &&
    (typeof record.locationSource !== 'string' ||
      !LOCATION_SOURCES.includes(record.locationSource))
  ) {
    errors.push(`Invalid record.locationSource: ${String(record.locationSource)}`);
  }
  if (record.createdAt !== undefined && !isValidTimestampMs(record.createdAt)) {
    errors.push('record.createdAt must be a valid timestamp ms when defined');
  }
  if (record.updatedAt !== undefined && !isValidTimestampMs(record.updatedAt)) {
    errors.push('record.updatedAt must be a valid timestamp ms when defined');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates a saved work location entry.
 */
export function validateLocation(loc) {
  const errors = [];
  if (!isPlainObject(loc)) {
    return { valid: false, errors: ['location must be a plain object'] };
  }
  if (containsInvalidNumber(loc)) {
    errors.push('location contains invalid number (NaN/Infinity)');
  }
  if (typeof loc.id !== 'string' || loc.id.trim().length === 0) {
    errors.push('location.id must be a non-empty string');
  }
  if (typeof loc.name !== 'string') {
    errors.push('location.name must be a string');
  }
  const latIsNull = loc.lat === null;
  const lngIsNull = loc.lng === null;
  if (latIsNull !== lngIsNull) {
    errors.push('location.lat and location.lng must either both be null or both be finite numbers');
  } else if (!latIsNull && !lngIsNull) {
    if (typeof loc.lat !== 'number' || !Number.isFinite(loc.lat) || loc.lat < -90 || loc.lat > 90) {
      errors.push('location.lat must be a finite number in [-90, 90]');
    }
    if (
      typeof loc.lng !== 'number' ||
      !Number.isFinite(loc.lng) ||
      loc.lng < -180 ||
      loc.lng > 180
    ) {
      errors.push('location.lng must be a finite number in [-180, 180]');
    }
  }
  if (typeof loc.radius !== 'number' || !Number.isFinite(loc.radius) || loc.radius <= 0) {
    errors.push('location.radius must be a finite number > 0');
  }
  if (!isValidTimestampMs(loc.lastUsedAt)) {
    errors.push('location.lastUsedAt must be a valid timestamp ms');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a full backup payload object.
 */
export function validateBackupPayload(payload, options = {}) {
  const { maxSchemaVersion = SCHEMA_VERSION } = options ?? {};
  const errors = [];

  if (!isPlainObject(payload)) {
    return { valid: false, errors: ['Backup payload must be a plain object'] };
  }
  if (containsInvalidNumber(payload)) {
    errors.push('Backup payload contains invalid number (NaN/Infinity)');
  }
  if (
    !isValidInteger(maxSchemaVersion) ||
    maxSchemaVersion < 1 ||
    !isValidInteger(payload.schemaVersion) ||
    payload.schemaVersion < 1 ||
    payload.schemaVersion > maxSchemaVersion
  ) {
    errors.push(
      `Unsupported or invalid schemaVersion: ${String(payload.schemaVersion)} (expected integer in [1, ${maxSchemaVersion}])`,
    );
  }

  if (!Array.isArray(payload.records)) {
    errors.push('Backup payload.records must be an array');
  } else {
    const seenWorkDates = new Set();
    for (let i = 0; i < payload.records.length; i++) {
      const rec = payload.records[i];
      const recRes = validateRecord(rec);
      if (!recRes.valid) {
        for (const err of recRes.errors) {
          errors.push(`records[${i}]: ${err}`);
        }
      }
      if (isPlainObject(rec) && typeof rec.workDate === 'string' && isValidDateString(rec.workDate)) {
        if (seenWorkDates.has(rec.workDate)) {
          errors.push(`Duplicate workDate in records: ${rec.workDate}`);
        } else {
          seenWorkDates.add(rec.workDate);
        }
      }
    }
  }

  if (payload.dayOverrides !== undefined) {
    const ovRes = validateDayOverrides(payload.dayOverrides);
    if (!ovRes.valid) {
      for (const err of ovRes.errors) {
        errors.push(`dayOverrides: ${err}`);
      }
    }
  }

  if (payload.dayNotes !== undefined) {
    const notesRes = validateDayNotes(payload.dayNotes);
    if (!notesRes.valid) {
      for (const err of notesRes.errors) {
        errors.push(`dayNotes: ${err}`);
      }
    }
  }

  if (payload.locations !== undefined) {
    if (!Array.isArray(payload.locations)) {
      errors.push('Backup payload.locations must be an array when defined');
    } else {
      for (let i = 0; i < payload.locations.length; i++) {
        const locRes = validateLocation(payload.locations[i]);
        if (!locRes.valid) {
          for (const err of locRes.errors) {
            errors.push(`locations[${i}]: ${err}`);
          }
        }
      }
    }
  }

  if (payload.settings !== undefined) {
    if (!isPlainObject(payload.settings)) {
      errors.push('Backup payload.settings must be a plain object when defined');
    } else {
      const s = payload.settings;
      if (s.defaultRuleSnapshot !== undefined) {
        const drRes = validateRuleSnapshot(s.defaultRuleSnapshot);
        if (!drRes.valid) {
          for (const err of drRes.errors) {
            errors.push(`settings.defaultRuleSnapshot: ${err}`);
          }
        }
      }
      if (s.dayOverrides !== undefined) {
        const sdRes = validateDayOverrides(s.dayOverrides);
        if (!sdRes.valid) {
          for (const err of sdRes.errors) {
            errors.push(`settings.dayOverrides: ${err}`);
          }
        }
      }
      if (
        s.remindBeforeMinutes !== undefined &&
        (!isValidInteger(s.remindBeforeMinutes) ||
          s.remindBeforeMinutes < 0 ||
          s.remindBeforeMinutes > MINUTES_PER_DAY)
      ) {
        errors.push(
          `settings.remindBeforeMinutes must be a safe integer in [0, ${MINUTES_PER_DAY}]`,
        );
      }
      if (s.defaultClockIn !== undefined && parseTimeToMinutes(s.defaultClockIn) === null) {
        errors.push(`Invalid settings.defaultClockIn: ${String(s.defaultClockIn)}`);
      }
      if (s.defaultClockOut !== undefined && parseTimeToMinutes(s.defaultClockOut) === null) {
        errors.push(`Invalid settings.defaultClockOut: ${String(s.defaultClockOut)}`);
      }
      if (s.clockOffsetMs !== undefined && !isValidInteger(s.clockOffsetMs)) {
        errors.push('settings.clockOffsetMs must be a safe integer when defined');
      }
      if (
        s.allowClockTimeEdit !== undefined &&
        typeof s.allowClockTimeEdit !== 'boolean'
      ) {
        errors.push('settings.allowClockTimeEdit must be a boolean when defined');
      }
      if (
        s.weekendWorkMode !== undefined &&
        (typeof s.weekendWorkMode !== 'string' || !WEEKEND_WORK_MODES.includes(s.weekendWorkMode))
      ) {
        errors.push(`Invalid settings.weekendWorkMode: ${String(s.weekendWorkMode)}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Parses JSON text (if string) and validates the resulting backup payload.
 */
export function parseAndValidateBackupJson(jsonTextOrObj, options) {
  let parsed = jsonTextOrObj;
  if (typeof jsonTextOrObj === 'string') {
    try {
      parsed = JSON.parse(jsonTextOrObj);
    } catch (err) {
      return {
        valid: false,
        data: null,
        errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }
  const result = validateBackupPayload(parsed, options);
  if (!result.valid) {
    return { valid: false, data: null, errors: result.errors };
  }
  return { valid: true, data: parsed, errors: [] };
}

function deepCloneData(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepCloneData(item));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepCloneData(v);
    }
    return out;
  }
  return structuredClone(value);
}

function deriveMigratedPhotoSlot({
  hasTime,
  existingPhotoId = null,
  existingState = null,
  matchedPhoto = null,
  localAvailablePhotoIds = null,
  fromBackupRestore = false,
}) {
  if (!hasTime) {
    return { photoId: null, photoState: null };
  }

  // Backup restore mode: never false-alarm missing_photo when photo blobs weren't included in JSON
  if (fromBackupRestore) {
    if (existingState === 'cleaned') {
      return { photoId: existingPhotoId ?? null, photoState: 'cleaned' };
    }
    if (
      existingPhotoId &&
      localAvailablePhotoIds instanceof Set &&
      localAvailablePhotoIds.has(existingPhotoId)
    ) {
      return { photoId: existingPhotoId, photoState: 'present' };
    }
    if (existingState === 'missing_photo' && !existingPhotoId) {
      return { photoId: null, photoState: 'missing_photo' };
    }
    return { photoId: null, photoState: 'restored_no_photo' };
  }

  if (existingPhotoId) {
    if (matchedPhoto?.cleaned || existingState === 'cleaned') {
      return { photoId: existingPhotoId, photoState: 'cleaned' };
    }
    if (existingState === 'restored_no_photo') {
      return { photoId: existingPhotoId, photoState: 'restored_no_photo' };
    }
    if (localAvailablePhotoIds instanceof Set) {
      if (localAvailablePhotoIds.has(existingPhotoId)) {
        return { photoId: existingPhotoId, photoState: 'present' };
      }
      return { photoId: null, photoState: 'missing_photo' };
    }
    return {
      photoId: existingPhotoId,
      photoState: PHOTO_STATES.includes(existingState) ? existingState : 'present',
    };
  }

  if (matchedPhoto) {
    if (matchedPhoto.cleaned) {
      return { photoId: matchedPhoto.id, photoState: 'cleaned' };
    }
    if (matchedPhoto.missingFile) {
      return { photoId: matchedPhoto.id, photoState: 'restored_no_photo' };
    }
    return { photoId: matchedPhoto.id, photoState: 'present' };
  }

  if (PHOTO_STATES.includes(existingState) && existingState !== 'present') {
    return { photoId: null, photoState: existingState };
  }
  return { photoId: null, photoState: 'missing_photo' };
}

/**
 * Losslessly migrates a legacy v1 single-segment record (or normalizes a v2 record)
 * into schemaVersion 2 shape with `segments[]`, without mutating the input.
 */
export function migrateRecordToV2(record, options = {}) {
  if (!isPlainObject(record)) {
    throw new TypeError('record must be a plain object');
  }
  const {
    dayPhotos = [],
    localAvailablePhotoIds = null,
    fromBackupRestore = false,
  } = options ?? {};

  const cloned = deepCloneData(record);
  const photoList = Array.isArray(dayPhotos) ? dayPhotos : [];
  const photosById = new Map();
  for (const p of photoList) {
    if (p && typeof p.id === 'string') {
      photosById.set(p.id, p);
    }
  }

  if (Array.isArray(cloned.segments)) {
    const normalizedSegments = cloned.segments.map((seg, idx) => {
      const id =
        typeof seg.id === 'string' && seg.id.trim().length > 0 ? seg.id.trim() : `seg_${idx + 1}`;
      const inMeta = seg.inPhotoId ? photosById.get(seg.inPhotoId) ?? null : null;
      const outMeta = seg.outPhotoId ? photosById.get(seg.outPhotoId) ?? null : null;
      const inSlot = deriveMigratedPhotoSlot({
        hasTime: seg.clockIn !== null && seg.clockIn !== undefined,
        existingPhotoId: seg.inPhotoId ?? null,
        existingState: seg.inPhotoState ?? null,
        matchedPhoto: inMeta,
        localAvailablePhotoIds,
        fromBackupRestore,
      });
      const outSlot = deriveMigratedPhotoSlot({
        hasTime: seg.clockOut !== null && seg.clockOut !== undefined,
        existingPhotoId: seg.outPhotoId ?? null,
        existingState: seg.outPhotoState ?? null,
        matchedPhoto: outMeta,
        localAvailablePhotoIds,
        fromBackupRestore,
      });
      return {
        id,
        clockIn: seg.clockIn ?? null,
        clockInAt: seg.clockInAt ?? null,
        clockOut: seg.clockOut ?? null,
        ...(seg.deferredOut === true && !seg.clockOut ? { deferredOut: true } : {}),
        clockOutAt: seg.clockOutAt ?? null,
        inPhotoId: inSlot.photoId,
        outPhotoId: outSlot.photoId,
        inPhotoState: inSlot.photoState,
        outPhotoState: outSlot.photoState,
      };
    });

    cloned.segments = normalizedSegments;
    if (normalizedSegments.length > 0) {
      cloned.clockIn = normalizedSegments[0].clockIn;
      cloned.clockInAt = normalizedSegments[0].clockInAt;
      cloned.clockOut = normalizedSegments[normalizedSegments.length - 1].clockOut;
      cloned.clockOutAt = normalizedSegments[normalizedSegments.length - 1].clockOutAt;
    } else {
      cloned.clockIn = null;
      cloned.clockInAt = null;
      cloned.clockOut = null;
      cloned.clockOutAt = null;
    }
    return cloned;
  }

  // Legacy v1 single-segment record -> lossless migration to segments[]
  const hasClockIn = cloned.clockIn !== null && cloned.clockIn !== undefined;
  const hasClockOut = cloned.clockOut !== null && cloned.clockOut !== undefined;

  if (!hasClockIn && !hasClockOut) {
    cloned.segments = [];
    return cloned;
  }

  const matchedInPhoto =
    photoList.find((p) => p && p.purpose === 'clock_in' && !p.cleaned && !p.missingFile) ??
    photoList.find((p) => p && p.purpose === 'clock_in') ??
    null;
  const matchedOutPhoto =
    photoList.find((p) => p && p.purpose === 'clock_out' && !p.cleaned && !p.missingFile) ??
    photoList.find((p) => p && p.purpose === 'clock_out') ??
    null;

  const inSlot = deriveMigratedPhotoSlot({
    hasTime: hasClockIn,
    matchedPhoto: matchedInPhoto,
    localAvailablePhotoIds,
    fromBackupRestore,
  });
  const outSlot = deriveMigratedPhotoSlot({
    hasTime: hasClockOut,
    matchedPhoto: matchedOutPhoto,
    localAvailablePhotoIds,
    fromBackupRestore,
  });

  cloned.segments = [
    {
      id: 'seg_1',
      clockIn: hasClockIn ? cloned.clockIn : null,
      clockInAt: hasClockIn ? (cloned.clockInAt ?? null) : null,
      clockOut: hasClockOut ? cloned.clockOut : null,
      clockOutAt: hasClockOut ? (cloned.clockOutAt ?? null) : null,
      inPhotoId: inSlot.photoId,
      outPhotoId: outSlot.photoId,
      inPhotoState: inSlot.photoState,
      outPhotoState: outSlot.photoState,
    },
  ];
  return cloned;
}

/**
 * Migrates a validated v1 or v2 backup payload to schemaVersion 2 without mutating input.
 */
export function migrateBackupPayloadToV2(payload, options = {}) {
  const { localAvailablePhotoIds = null } = options ?? {};
  const cloned = deepCloneData(payload);
  cloned.schemaVersion = SCHEMA_VERSION;
  cloned.records = Array.isArray(cloned.records)
    ? cloned.records.map((rec) =>
        migrateRecordToV2(rec, {
          localAvailablePhotoIds,
          fromBackupRestore: true,
        }),
      )
    : [];
  if (cloned.dayNotes === undefined) {
    cloned.dayNotes = {};
  }
  return cloned;
}

/**
 * Atomically replaces store data from a backup JSON string or object.
 * Supports v1 and v2 backups (auto-migrating v1 records losslessly to v2 segments[]).
 * If validation fails, returns { ok: false, store: currentStore, errors } without mutating currentStore.
 * If valid, returns a deep-cloned next store while preserving non-backup store fields (e.g. photos/files).
 */
export function atomicReplaceStoreFromBackup(currentStore, jsonTextOrObj, options) {
  const parsedRes = parseAndValidateBackupJson(jsonTextOrObj, options);
  if (!parsedRes.valid) {
    return { ok: false, store: currentStore, errors: parsedRes.errors };
  }

  const migratedBackup = migrateBackupPayloadToV2(parsedRes.data);
  const nextStore = isPlainObject(currentStore) ? deepCloneData(currentStore) : {};

  nextStore.schemaVersion = SCHEMA_VERSION;
  nextStore.records = migratedBackup.records;
  if (migratedBackup.dayOverrides !== undefined) {
    nextStore.dayOverrides = migratedBackup.dayOverrides;
  }
  if (parsedRes.data.dayNotes !== undefined) {
    nextStore.dayNotes = migratedBackup.dayNotes;
  }
  if (migratedBackup.locations !== undefined) {
    nextStore.locations = migratedBackup.locations;
  }
  if (migratedBackup.settings !== undefined) {
    nextStore.settings = migratedBackup.settings;
  }

  return { ok: true, store: nextStore, errors: [] };
}

/**
 * Throws an Error with joined validation errors if result.valid is not true.
 */
export function assertValid(result, context = 'Validation') {
  if (!result || result.valid !== true) {
    const detail = Array.isArray(result?.errors)
      ? result.errors.join('; ')
      : 'Unknown validation error';
    throw new Error(`${context}: ${detail}`);
  }
}

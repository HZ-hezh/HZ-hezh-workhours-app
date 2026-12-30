/**
 * Shift status state machine, record normalization (v2 segments[]), time-edit transitions,
 * active shift scanner, photo-state inspection, summary aggregation, and calendar day display rules.
 */

import {
  MS_PER_DAY,
  isValidDateString,
  formatLocalTime,
  parseTimeToMinutes,
  addDays,
  buildLocalMinuteTimestamp,
  floorTimestampToMinute,
} from './date.js';
import {
  CALC_VERSION,
  PHOTO_STATES,
  isValidTimestampMs,
  validateRuleSnapshot,
  validateRecord,
  resolveSegmentTimeline,
  assertValid,
} from './validate.js';
import {
  createRuleSnapshot,
  calcWorkHours,
  summarizeMinutes,
} from './calc.js';

export const RECORD_STATUS = Object.freeze({
  COMPLETE: 'complete',
  ACTIVE: 'active',
  MISSING: 'missing',
  NO_WORK: 'no_work',
});

const ALLOWED_EDIT_FIELDS = Object.freeze([
  'clockIn',
  'clockOut',
  'segments',
  'noWork',
  'manualMissing',
  'ruleSnapshot',
  'scheduledWorkday',
  'workerName',
  'locationName',
  'locationSource',
  'note',
  'updatedAt',
]);

function isPlainObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePhotoStateForSlot(hasTime, photoId, explicitState) {
  if (!hasTime) {
    return { photoId: null, photoState: null };
  }
  const cleanId =
    typeof photoId === 'string' && photoId.trim().length > 0 ? photoId.trim() : null;
  if (explicitState === 'cleaned') {
    return { photoId: cleanId, photoState: 'cleaned' };
  }
  if (explicitState === 'restored_no_photo') {
    return { photoId: cleanId, photoState: 'restored_no_photo' };
  }
  if (cleanId) {
    return { photoId: cleanId, photoState: 'present' };
  }
  if (typeof explicitState === 'string' && PHOTO_STATES.includes(explicitState) && explicitState !== 'present') {
    return { photoId: null, photoState: explicitState };
  }
  return { photoId: null, photoState: 'missing_photo' };
}

/**
 * Returns the canonical segments array for a record (reading record.segments when present,
 * or synthesizing a 1-element view from legacy v1 clockIn/clockOut without mutating record).
 */
export function getRecordSegments(record) {
  if (!isPlainObjectLike(record)) {
    return [];
  }
  if (Array.isArray(record.segments)) {
    return record.segments;
  }
  const hasIn = record.clockIn !== null && record.clockIn !== undefined;
  const hasOut = record.clockOut !== null && record.clockOut !== undefined;
  if (!hasIn && !hasOut) {
    return [];
  }
  return [
    {
      id: 'seg_1',
      clockIn: hasIn ? record.clockIn : null,
      clockInAt: hasIn ? (record.clockInAt ?? null) : null,
      clockOut: hasOut ? record.clockOut : null,
      clockOutAt: hasOut ? (record.clockOutAt ?? null) : null,
      inPhotoId: null,
      outPhotoId: null,
      inPhotoState: hasIn ? 'missing_photo' : null,
      outPhotoState: hasOut ? 'missing_photo' : null,
    },
  ];
}

/**
 * Returns the open (active/unclosed) segment of a record if one exists, otherwise null.
 */
export function getActiveSegment(record) {
  const segments = getRecordSegments(record);
  if (segments.length === 0) {
    return null;
  }
  const last = segments[segments.length - 1];
  if (
    last &&
    last.clockIn !== null &&
    parseTimeToMinutes(last.clockIn) !== null &&
    last.clockOut === null
  ) {
    return last;
  }
  return null;
}

/**
 * Runs whole-day calcWorkHours for either single-segment or multi-segment complete records.
 */
export function calcRecordWorkHours(record) {
  const segments = getRecordSegments(record);
  if (segments.length > 0) {
    return calcWorkHours({
      segments: segments.map((s) => ({ clockIn: s.clockIn, clockOut: s.clockOut })),
      ruleSnapshot: record.ruleSnapshot,
    });
  }
  return calcWorkHours({
    clockIn: record.clockIn,
    clockOut: record.clockOut,
    ruleSnapshot: record.ruleSnapshot,
  });
}

function buildPhotoLookupMap(photosOrMap) {
  if (!photosOrMap) {
    return null;
  }
  if (photosOrMap instanceof Map) {
    return photosOrMap;
  }
  const map = new Map();
  if (Array.isArray(photosOrMap)) {
    for (let i = 0; i < photosOrMap.length; i += 1) {
      const p = photosOrMap[i];
      if (p && typeof p.id === 'string') {
        map.set(p.id, p);
      }
    }
    return map;
  }
  if (isPlainObjectLike(photosOrMap)) {
    for (const [k, v] of Object.entries(photosOrMap)) {
      if (v && typeof v === 'object') {
        map.set(k, v);
      }
    }
    return map;
  }
  return null;
}

/**
 * Inspects all punched segment slots of a record to classify photo states:
 * - 'present': local photo blob registered and available
 * - 'missing_photo': never taken or manually deleted (triggers calendar/detail 缺照 indicator)
 * - 'cleaned': removed by monthly cleanup (NEVER false-alarms as 缺照)
 * - 'restored_no_photo': restored from JSON backup without photo blobs (NEVER false-alarms as 缺照)
 */
export function getRecordPhotoSummary(record, photosOrMap = null) {
  const empty = {
    missingCount: 0,
    hasMissingPhoto: false,
    cleanedCount: 0,
    restoredNoPhotoCount: 0,
    slots: [],
  };
  if (!isPlainObjectLike(record) || record.noWork === true) {
    return empty;
  }

  const segments = getRecordSegments(record);
  if (segments.length === 0) {
    return empty;
  }

  const photoMap = buildPhotoLookupMap(photosOrMap);
  const slots = [];
  let missingCount = 0;
  let cleanedCount = 0;
  let restoredNoPhotoCount = 0;

  const resolveSlotState = (photoId, rawState) => {
    const meta = photoMap && photoId ? photoMap.get(photoId) ?? null : null;
    if (rawState === 'cleaned' || meta?.cleaned === true) {
      return 'cleaned';
    }
    if (rawState === 'restored_no_photo' || meta?.missingFile === true) {
      return 'restored_no_photo';
    }
    if (photoId) {
      if (photoMap) {
        return meta && !meta.cleaned && !meta.missingFile ? 'present' : 'missing_photo';
      }
      return rawState === 'missing_photo' ? 'missing_photo' : 'present';
    }
    if (rawState === 'present') {
      return 'missing_photo';
    }
    return 'missing_photo';
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;

    if (seg.clockIn !== null && parseTimeToMinutes(seg.clockIn) !== null) {
      const state = resolveSlotState(seg.inPhotoId ?? null, seg.inPhotoState ?? null);
      if (state === 'missing_photo') missingCount += 1;
      else if (state === 'cleaned') cleanedCount += 1;
      else if (state === 'restored_no_photo') restoredNoPhotoCount += 1;
      slots.push({
        segmentId: seg.id || `seg_${i + 1}`,
        segmentIndex: i,
        slot: 'in',
        time: seg.clockIn,
        photoId: seg.inPhotoId ?? null,
        state,
      });
    }

    if (seg.clockOut !== null && parseTimeToMinutes(seg.clockOut) !== null) {
      const state = resolveSlotState(seg.outPhotoId ?? null, seg.outPhotoState ?? null);
      if (state === 'missing_photo') missingCount += 1;
      else if (state === 'cleaned') cleanedCount += 1;
      else if (state === 'restored_no_photo') restoredNoPhotoCount += 1;
      slots.push({
        segmentId: seg.id || `seg_${i + 1}`,
        segmentIndex: i,
        slot: 'out',
        time: seg.clockOut,
        photoId: seg.outPhotoId ?? null,
        state,
      });
    }
  }

  return {
    missingCount,
    hasMissingPhoto: missingCount > 0,
    cleanedCount,
    restoredNoPhotoCount,
    slots,
  };
}

/**
 * Derives shift status strictly following the 5-step priority order without mutating record:
 * 1. Valid record with >=1 segment where every segment has both clockIn and clockOut -> 'complete'
 * 2. record.noWork === true -> 'no_work'
 * 3. record.manualMissing === true -> 'missing'
 * 4. Open last segment with valid clockIn, null clockOut, valid clockInAt, 0 <= (nowMs - clockInAt) < MS_PER_DAY
 *    (and each prior segment complete or deliberately deferred) -> 'active'
 * 5. Fallback -> 'missing'
 */
export function deriveRecordStatus(record, nowMs) {
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs timestamp: ${String(nowMs)}`);
  }
  if (!isPlainObjectLike(record)) {
    throw new TypeError('record must be a plain object');
  }

  const segments = getRecordSegments(record);
  const allSegmentsComplete =
    segments.length > 0 &&
    segments.every((seg) => seg && seg.clockIn !== null && seg.clockOut !== null);

  // 1. Complete
  if (allSegmentsComplete && validateRecord(record).valid) {
    return RECORD_STATUS.COMPLETE;
  }

  // 2. On-site no-work / comp-off rest (0 minutes, neither active nor missing)
  if (record.noWork === true) {
    return RECORD_STATUS.NO_WORK;
  }

  // 3. Manually marked missing
  if (record.manualMissing === true) {
    return RECORD_STATUS.MISSING;
  }

  // 4. Active shift (strictly < 24h from active segment's clockInAt)
  if (segments.length > 0) {
    const priorResolved = segments
      .slice(0, -1)
      .every((seg) => seg && seg.clockIn !== null && (seg.clockOut !== null || seg.deferredOut === true));
    const lastSeg = segments[segments.length - 1];
    if (
      priorResolved &&
      lastSeg &&
      lastSeg.clockIn !== null &&
      parseTimeToMinutes(lastSeg.clockIn) !== null &&
      lastSeg.clockOut === null &&
      isValidTimestampMs(lastSeg.clockInAt)
    ) {
      const elapsed = nowMs - lastSeg.clockInAt;
      if (elapsed >= 0 && elapsed < MS_PER_DAY) {
        return RECORD_STATUS.ACTIVE;
      }
    }
  }

  // 5. Fallback missing (preserves original data)
  return RECORD_STATUS.MISSING;
}

/**
 * Normalizes and validates a record prior to saving without mutating input:
 * - Deep-clones ruleSnapshot
 * - Normalizes canonical v2 segments[] (computing minute-zeroed clockInAt/clockOutAt across day+1 continuity)
 * - Syncs top-level clockIn/clockInAt/clockOut/clockOutAt for compatibility
 * - Auto-clears manualMissing and noWork when all segments are complete
 * - Clears manualMissing when noWork === true and no open/complete clockOut exists
 * - Enforces strict record validation via validateRecord + assertValid
 */
export function normalizeRecordOnSave(record) {
  if (!isPlainObjectLike(record)) {
    throw new TypeError('record must be a plain object');
  }

  const { workDate } = record;
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }

  assertValid(validateRuleSnapshot(record.ruleSnapshot), 'Invalid ruleSnapshot');
  const ruleSnapshot = createRuleSnapshot(record.ruleSnapshot);

  let rawSegments;
  if (Array.isArray(record.segments)) {
    rawSegments = record.segments.map((seg, idx) => ({
      id: typeof seg?.id === 'string' && seg.id.trim().length > 0 ? seg.id.trim() : `seg_${idx + 1}`,
      clockIn: seg?.clockIn ?? null,
      clockOut: seg?.clockOut ?? null,
      deferredOut: seg?.deferredOut === true,
      inPhotoId: seg?.inPhotoId ?? null,
      outPhotoId: seg?.outPhotoId ?? null,
      inPhotoState: seg?.inPhotoState ?? null,
      outPhotoState: seg?.outPhotoState ?? null,
    }));
  } else {
    const rawIn = record.clockIn ?? null;
    const rawOut = record.clockOut ?? null;
    if (rawIn === null && rawOut === null) {
      rawSegments = [];
    } else {
      rawSegments = [
        {
          id: 'seg_1',
          clockIn: rawIn,
          clockOut: rawOut,
          inPhotoId: null,
          outPhotoId: null,
          inPhotoState: rawIn !== null ? 'missing_photo' : null,
          outPhotoState: rawOut !== null ? 'missing_photo' : null,
        },
      ];
    }
  }

  // Validate individual segment times & non-overlapping timeline
  const timeline = resolveSegmentTimeline(rawSegments);
  if (!timeline.valid) {
    throw new RangeError(`Invalid segments: ${timeline.errors.join('; ')}`);
  }

  const normalizedSegments = rawSegments.map((seg, idx) => {
    const entry = timeline.intervals[idx];
    const clockIn = seg.clockIn;
    const clockOut = seg.clockOut;

    const clockInAt =
      clockIn !== null
        ? buildLocalMinuteTimestamp(
            entry.startDayOffset > 0 ? addDays(workDate, entry.startDayOffset) : workDate,
            clockIn,
          )
        : null;

    const clockOutAt =
      clockOut !== null
        ? buildLocalMinuteTimestamp(
            entry.endDayOffset > 0 ? addDays(workDate, entry.endDayOffset) : workDate,
            clockOut,
          )
        : null;

    const inSlot = normalizePhotoStateForSlot(
      clockIn !== null,
      seg.inPhotoId,
      seg.inPhotoState,
    );
    const outSlot = normalizePhotoStateForSlot(
      clockOut !== null,
      seg.outPhotoId,
      seg.outPhotoState,
    );

    return {
      id: seg.id,
      clockIn,
      clockInAt,
      clockOut,
      clockOutAt,
      ...(seg.deferredOut && !clockOut && idx < rawSegments.length - 1 ? { deferredOut: true } : {}),
      inPhotoId: inSlot.photoId,
      outPhotoId: outSlot.photoId,
      inPhotoState: inSlot.photoState,
      outPhotoState: outSlot.photoState,
    };
  });

  const clockIn = normalizedSegments.length > 0 ? normalizedSegments[0].clockIn : null;
  const clockInAt = normalizedSegments.length > 0 ? normalizedSegments[0].clockInAt : null;
  const clockOut =
    normalizedSegments.length > 0
      ? normalizedSegments[normalizedSegments.length - 1].clockOut
      : null;
  const clockOutAt =
    normalizedSegments.length > 0
      ? normalizedSegments[normalizedSegments.length - 1].clockOutAt
      : null;

  const allComplete =
    normalizedSegments.length > 0 &&
    normalizedSegments.every((s) => s.clockIn !== null && s.clockOut !== null);

  let manualMissing = record.manualMissing;
  let noWork = record.noWork;

  if (allComplete) {
    manualMissing = false;
    noWork = false;
  } else if (noWork === true && clockOut === null) {
    manualMissing = false;
  }

  const normalized = {
    ...record,
    workDate,
    clockIn,
    clockInAt,
    clockOut,
    clockOutAt,
    segments: normalizedSegments,
    manualMissing,
    noWork,
    ruleSnapshot,
    calcVersion: CALC_VERSION,
  };

  assertValid(validateRecord(normalized), 'Invalid record');
  return normalized;
}

/**
 * Applies an allowed time/segments/metadata edit patch to a record while preserving workDate,
 * normalizing timestamps and flags, and returning { record, status, calc }.
 */
export function applyTimeEdit(record, patch = {}, nowMs = Date.now()) {
  if (!isPlainObjectLike(record)) {
    throw new TypeError('record must be a plain object');
  }
  if (!isPlainObjectLike(patch)) {
    throw new TypeError('patch must be a plain object');
  }
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs timestamp: ${String(nowMs)}`);
  }
  if (patch.workDate !== undefined && patch.workDate !== record.workDate) {
    throw new RangeError(
      `Cannot change workDate via applyTimeEdit (${String(record.workDate)} -> ${String(patch.workDate)})`,
    );
  }

  const candidate = { ...record };

  for (let i = 0; i < ALLOWED_EDIT_FIELDS.length; i++) {
    const field = ALLOWED_EDIT_FIELDS[i];
    if (Object.prototype.hasOwnProperty.call(patch, field) && patch[field] !== undefined) {
      candidate[field] = patch[field];
    }
  }

  // Keep segments synchronized when caller edits legacy single-segment clockIn / clockOut
  // without explicitly passing patch.segments.
  const hasExplicitSegmentsPatch =
    Object.prototype.hasOwnProperty.call(patch, 'segments') && patch.segments !== undefined;
  const hasLegacyTimePatch =
    Object.prototype.hasOwnProperty.call(patch, 'clockIn') ||
    Object.prototype.hasOwnProperty.call(patch, 'clockOut');

  if (!hasExplicitSegmentsPatch) {
    if (patch.noWork === true && patch.clockOut === undefined) {
      candidate.clockOut = null;
      candidate.clockOutAt = null;
      candidate.manualMissing = false;
      const existingSegs = getRecordSegments(record);
      if (existingSegs.length > 0 && existingSegs[0].clockIn !== null) {
        candidate.segments = [
          {
            ...existingSegs[0],
            clockOut: null,
            clockOutAt: null,
            outPhotoId: null,
            outPhotoState: null,
          },
        ];
      } else {
        candidate.segments = [];
      }
    } else if (hasLegacyTimePatch) {
      const existingSegs = getRecordSegments(record);
      const baseSeg = existingSegs[0] ?? {
        id: 'seg_1',
        clockIn: null,
        clockInAt: null,
        clockOut: null,
        clockOutAt: null,
        inPhotoId: null,
        outPhotoId: null,
        inPhotoState: null,
        outPhotoState: null,
      };
      const nextIn =
        Object.prototype.hasOwnProperty.call(patch, 'clockIn') && patch.clockIn !== undefined
          ? patch.clockIn
          : baseSeg.clockIn;
      const nextOut =
        Object.prototype.hasOwnProperty.call(patch, 'clockOut') && patch.clockOut !== undefined
          ? patch.clockOut
          : baseSeg.clockOut;

      if (nextIn === null && nextOut === null) {
        candidate.segments = [];
      } else {
        candidate.segments = [
          {
            ...baseSeg,
            clockIn: nextIn,
            clockOut: nextOut,
            inPhotoId: nextIn === null ? null : baseSeg.inPhotoId ?? null,
            outPhotoId: nextOut === null ? null : baseSeg.outPhotoId ?? null,
            inPhotoState: nextIn === null ? null : baseSeg.inPhotoState ?? null,
            outPhotoState: nextOut === null ? null : baseSeg.outPhotoState ?? null,
          },
        ];
      }
    }
  } else if (patch.noWork === true && Array.isArray(candidate.segments)) {
    candidate.manualMissing = false;
  }

  const normalized = normalizeRecordOnSave(candidate);
  const status = deriveRecordStatus(normalized, nowMs);
  const calc =
    status === RECORD_STATUS.COMPLETE ? calcRecordWorkHours(normalized) : null;

  return { record: normalized, status, calc };
}

/**
 * Scans all records to identify active shifts, conflict state, per-date statuses, and counts.
 * Never auto-closes or mutates any record.
 */
export function scanActiveShifts(records, nowMs = Date.now()) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs timestamp: ${String(nowMs)}`);
  }

  const activeRecords = [];
  const statusByDate = {};
  const counts = {
    complete: 0,
    active: 0,
    missing: 0,
    no_work: 0,
  };

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const status = deriveRecordStatus(record, nowMs);
    statusByDate[record.workDate] = status;
    counts[status] += 1;
    if (status === RECORD_STATUS.ACTIVE) {
      activeRecords.push(record);
    }
  }

  activeRecords.sort((a, b) => {
    const aSeg = getActiveSegment(a);
    const bSeg = getActiveSegment(b);
    const aAt = aSeg?.clockInAt ?? a.clockInAt ?? 0;
    const bAt = bSeg?.clockInAt ?? b.clockInAt ?? 0;
    if (aAt !== bAt) {
      return aAt - bAt;
    }
    if (a.workDate < b.workDate) return -1;
    if (a.workDate > b.workDate) return 1;
    return 0;
  });

  const activeCount = activeRecords.length;

  return {
    activeRecords,
    activeCount,
    hasConflict: activeCount > 1,
    statusByDate,
    counts,
  };
}

/**
 * Computes a non-persistent live preview calculation for an active shift (single or multi-segment) at nowMs.
 * Returns null if record is not active. Never mutates or writes clockOut on record.
 */
export function getActivePreviewCalc(record, nowMs = Date.now()) {
  const status = deriveRecordStatus(record, nowMs);
  if (status !== RECORD_STATUS.ACTIVE) {
    return null;
  }

  const flooredNowMs = floorTimestampToMinute(nowMs);
  const previewClockOut = formatLocalTime(new Date(flooredNowMs));
  const segments = getRecordSegments(record);

  if (segments.length <= 1) {
    return calcWorkHours({
      clockIn: segments[0]?.clockIn ?? record.clockIn,
      clockOut: previewClockOut,
      ruleSnapshot: record.ruleSnapshot,
    });
  }

  const previewSegments = segments.map((seg, idx) =>
    idx === segments.length - 1
      ? { clockIn: seg.clockIn, clockOut: previewClockOut }
      : { clockIn: seg.clockIn, clockOut: seg.clockOut },
  );

  try {
    return calcWorkHours({
      segments: previewSegments,
      ruleSnapshot: record.ruleSnapshot,
    });
  } catch {
    const openSeg = segments[segments.length - 1];
    return calcWorkHours({
      clockIn: openSeg.clockIn,
      clockOut: previewClockOut,
      ruleSnapshot: record.ruleSnapshot,
    });
  }
}

/**
 * Summarizes work records strictly counting only 'complete' shifts in minute/hour totals.
 * 'missing', 'no_work', and 'active' shifts contribute 0 formal minutes.
 */
export function summarizeWorkRecords(records, nowMs = Date.now()) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (!isValidTimestampMs(nowMs)) {
    throw new RangeError(`Invalid nowMs timestamp: ${String(nowMs)}`);
  }

  const completeCalcs = [];
  let completeDays = 0;
  let missingDays = 0;
  let noWorkDays = 0;
  let activeDays = 0;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const status = deriveRecordStatus(record, nowMs);

    if (status === RECORD_STATUS.COMPLETE) {
      completeDays += 1;
      completeCalcs.push(calcRecordWorkHours(record));
    } else if (status === RECORD_STATUS.MISSING) {
      missingDays += 1;
    } else if (status === RECORD_STATUS.NO_WORK) {
      noWorkDays += 1;
    } else if (status === RECORD_STATUS.ACTIVE) {
      activeDays += 1;
    }
  }

  const summary = summarizeMinutes(completeCalcs);

  return {
    totalMinutes: summary.totalMinutes,
    regularMinutes: summary.regularMinutes,
    overtimeMinutes: summary.overtimeMinutes,
    lunchDeductedMinutes: summary.lunchDeductedMinutes,
    totalHours: summary.totalHours,
    regularHours: summary.regularHours,
    overtimeHours: summary.overtimeHours,
    completeDays,
    missingDays,
    noWorkDays,
    activeDays,
  };
}

/**
 * Computes calendar cell display badge, color, status, and formal minutes
 * according to priority: missing (red/缺) > complete (yellow/加 or green/班) > no_work (slate/空) > active (green/班, 0 min).
 */
export function getCalendarDayDisplay(record, options = {}) {
  const {
    nowMs = Date.now(),
    scheduledWorkday = true,
    weekendNormalWorkday = false,
  } = options ?? {};

  if (record === null || record === undefined) {
    if (weekendNormalWorkday) {
      return {
        status: null,
        badge: '班',
        color: 'green',
        minutes: 0,
      };
    }
    return {
      status: null,
      badge: scheduledWorkday ? '' : '休',
      color: scheduledWorkday ? 'none' : 'rest',
      minutes: 0,
    };
  }

  const status = deriveRecordStatus(record, nowMs);

  // 1. Missing
  if (status === RECORD_STATUS.MISSING) {
    return {
      status,
      badge: '缺',
      color: 'red',
      minutes: 0,
    };
  }

  // 2. Complete
  if (status === RECORD_STATUS.COMPLETE) {
    const calc = calcRecordWorkHours(record);
    const isOvertimeDisplay =
      calc.overtimeMinutes > 0 ||
      record.ruleSnapshot.dayMode === 'overtime_all' ||
      (!record.scheduledWorkday && record.ruleSnapshot.dayMode !== 'normal');

    return {
      status,
      badge: isOvertimeDisplay ? '加' : '班',
      color: isOvertimeDisplay ? 'yellow' : 'green',
      minutes: calc.totalMinutes,
    };
  }

  // 3. On-site no-work
  if (status === RECORD_STATUS.NO_WORK) {
    return {
      status,
      badge: '空',
      color: 'slate',
      minutes: 0,
    };
  }

  // 4. Active (formal minutes remain 0 while active)
  return {
    status,
    badge: '班',
    color: 'green',
    minutes: 0,
  };
}

const SLOT_PURPOSE_KEYS = Object.freeze(['clock_in', 'clock_out', 'makeup']);

function normalizeDraftTime(val) {
  return typeof val === 'string' && parseTimeToMinutes(val) !== null ? val : null;
}

function getComparableDraftSegments(draftSegments) {
  const clean = [];
  for (let i = 0; i < draftSegments.length; i += 1) {
    const seg = draftSegments[i];
    if (!seg) continue;
    const clockIn = normalizeDraftTime(seg.clockIn);
    const clockOut = normalizeDraftTime(seg.clockOut);
    if (clockIn === null && clockOut === null) continue;
    clean.push({
      id: typeof seg.id === 'string' && seg.id.trim().length > 0 ? seg.id.trim() : `seg_${i + 1}`,
      clockIn,
      clockOut,
    });
  }
  return clean;
}

export function hasUnsavedSegmentChanges(draftSegments, draftNoWork, liveRecord, liveSegs) {
  if (Boolean(draftNoWork) !== Boolean(liveRecord.noWork)) {
    return true;
  }
  const cleanDraft = getComparableDraftSegments(draftSegments);
  if (cleanDraft.length !== liveSegs.length) {
    return true;
  }
  for (let i = 0; i < liveSegs.length; i += 1) {
    const dSeg = cleanDraft[i];
    const lSeg = liveSegs[i];
    const lId = typeof lSeg?.id === 'string' && lSeg.id.trim().length > 0 ? lSeg.id.trim() : `seg_${i + 1}`;
    const lIn = normalizeDraftTime(lSeg?.clockIn);
    const lOut = normalizeDraftTime(lSeg?.clockOut);
    if (dSeg.id !== lId || dSeg.clockIn !== lIn || dSeg.clockOut !== lOut) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronizes persisted slot photo metadata into draft segments strictly by segment.id.
 * Never borrows another segment's photos by array index when a draft segment has a stable id
 * that does not exist in liveSegments. Index fallback is kept ONLY for legacy id-less segments.
 */
export function syncDraftSegmentsWithLivePhotos(draftSegments = [], liveSegments = []) {
  if (!Array.isArray(draftSegments)) {
    return [];
  }
  if (!Array.isArray(liveSegments) || liveSegments.length === 0) {
    return draftSegments;
  }

  const liveById = new Map();
  for (let i = 0; i < liveSegments.length; i += 1) {
    const s = liveSegments[i];
    if (s && typeof s.id === 'string' && s.id.trim().length > 0) {
      liveById.set(s.id.trim(), s);
    }
  }

  const claimedIds = new Set();
  for (let i = 0; i < draftSegments.length; i += 1) {
    const seg = draftSegments[i];
    const segId = typeof seg?.id === 'string' && seg.id.trim().length > 0 ? seg.id.trim() : null;
    if (segId && liveById.has(segId)) {
      claimedIds.add(segId);
    }
  }

  return draftSegments.map((seg, idx) => {
    if (!seg) return seg;
    const segId = typeof seg.id === 'string' && seg.id.trim().length > 0 ? seg.id.trim() : null;
    let matched = null;
    if (segId) {
      matched = liveById.get(segId) || null;
    } else {
      const idxCandidate = liveSegments[idx] || null;
      const candId =
        idxCandidate && typeof idxCandidate.id === 'string' && idxCandidate.id.trim().length > 0
          ? idxCandidate.id.trim()
          : null;
      if (idxCandidate && (!candId || !claimedIds.has(candId))) {
        matched = idxCandidate;
      }
    }
    if (!matched) return seg;
    return {
      ...seg,
      inPhotoId: matched.inPhotoId ?? null,
      outPhotoId: matched.outPhotoId ?? null,
      inPhotoState: matched.inPhotoState ?? null,
      outPhotoState: matched.outPhotoState ?? null,
    };
  });
}

/**
 * Pure decision function for Day Detail photo attachment / patch flows.
 * Returns one of:
 * - { action: 'attachment', targetDate, purpose }
 * - { action: 'need_save_first', targetDate, reason }
 * - { action: 'bind', targetDate, candidate }
 * - { action: 'need_confirm_replace', targetDate, candidate, reason }
 * - { action: 'need_pick_segment', targetDate, candidates }
 *
 * Guarantees:
 * - Shift-slot purposes ('clock_in', 'clock_out', 'makeup') never silently downgrade to attachments.
 * - Unsaved shifts or unsaved segment changes never silently bind to another segment.
 * - Multiple eligible candidates never auto-pick index 0.
 * - Occupied / cleaned / restored_no_photo slots always require explicit confirmation.
 */
export function resolveDayPhotoAttachPlan({
  purposeKey,
  workDate,
  targetDate = workDate,
  liveRecord = null,
  photosById = null,
  draftSegments = null,
  draftNoWork = false,
  explicitSegmentId = null,
  explicitSlot = null,
} = {}) {
  const effectiveTargetDate = targetDate || workDate;
  const hasExplicitTarget = explicitSegmentId !== null && explicitSegmentId !== undefined;
  const isSlotPurpose = SLOT_PURPOSE_KEYS.includes(purposeKey);

  // Ordinary attachments (field / midway / etc.) stay unbound unless caller targets an explicit slot
  if (!hasExplicitTarget && !isSlotPurpose) {
    return {
      action: 'attachment',
      targetDate: effectiveTargetDate,
      purpose: purposeKey,
    };
  }

  const liveSegs = liveRecord ? getRecordSegments(liveRecord) : [];

  // 1. Explicit segment slot patch entry (must strictly match persisted segment.id)
  if (hasExplicitTarget) {
    const cleanSegId = typeof explicitSegmentId === 'string' ? explicitSegmentId.trim() : '';
    if (explicitSlot !== 'in' && explicitSlot !== 'out') {
      return {
        action: 'need_save_first',
        targetDate: effectiveTargetDate,
        reason: 'invalid_slot',
      };
    }
    if (!liveRecord || liveRecord.noWork === true || liveSegs.length === 0 || !cleanSegId) {
      return {
        action: 'need_save_first',
        targetDate: effectiveTargetDate,
        reason: 'segment_not_persisted',
      };
    }
    const segIdx = liveSegs.findIndex((s) => s && s.id === cleanSegId);
    if (segIdx === -1) {
      return {
        action: 'need_save_first',
        targetDate: effectiveTargetDate,
        reason: 'segment_not_persisted',
      };
    }
    const seg = liveSegs[segIdx];
    const slotTime = explicitSlot === 'in' ? seg.clockIn : seg.clockOut;
    if (parseTimeToMinutes(slotTime) === null) {
      return {
        action: 'need_save_first',
        targetDate: effectiveTargetDate,
        reason: 'slot_time_missing',
      };
    }
    const summary = getRecordPhotoSummary(liveRecord, photosById);
    const slotSummary = summary.slots.find(
      (s) => s.segmentId === cleanSegId && s.slot === explicitSlot,
    );
    const existingPhotoId =
      slotSummary?.photoId ??
      (explicitSlot === 'in' ? (seg.inPhotoId ?? null) : (seg.outPhotoId ?? null));
    const state = slotSummary?.state ?? (existingPhotoId ? 'present' : 'missing_photo');
    const candidate = {
      segmentId: cleanSegId,
      segmentIndex: segIdx,
      slot: explicitSlot,
      clockIn: seg.clockIn ?? null,
      clockOut: seg.clockOut ?? null,
      existingPhotoId: existingPhotoId ?? null,
      state,
    };
    if (state === 'missing_photo' && !candidate.existingPhotoId) {
      return { action: 'bind', targetDate: effectiveTargetDate, candidate };
    }
    return {
      action: 'need_confirm_replace',
      targetDate: effectiveTargetDate,
      candidate,
      reason: state,
    };
  }

  // 2. Bottom general attach entry for clock_in / clock_out / makeup
  if (!liveRecord || liveRecord.noWork === true || liveSegs.length === 0) {
    return {
      action: 'need_save_first',
      targetDate: effectiveTargetDate,
      reason: effectiveTargetDate !== workDate ? 'target_date_no_saved_record' : 'no_saved_record',
    };
  }

  // Block unsaved segment/time changes on current opened date (note/location-only edits remain allowed)
  if (
    effectiveTargetDate === workDate &&
    Array.isArray(draftSegments) &&
    hasUnsavedSegmentChanges(draftSegments, draftNoWork, liveRecord, liveSegs)
  ) {
    return {
      action: 'need_save_first',
      targetDate: effectiveTargetDate,
      reason: 'unsaved_segment_changes',
    };
  }

  const summary = getRecordPhotoSummary(liveRecord, photosById);
  const candidates = summary.slots
    .filter((s) => {
      if (purposeKey === 'clock_in') return s.slot === 'in';
      if (purposeKey === 'clock_out') return s.slot === 'out';
      return s.slot === 'in' || s.slot === 'out';
    })
    .map((s) => {
      const seg = liveSegs[s.segmentIndex] || liveSegs.find((item) => item?.id === s.segmentId) || null;
      return {
        segmentId: s.segmentId,
        segmentIndex: s.segmentIndex,
        slot: s.slot,
        clockIn: seg?.clockIn ?? null,
        clockOut: seg?.clockOut ?? null,
        existingPhotoId: s.photoId ?? null,
        state: s.state,
      };
    });

  if (candidates.length === 0) {
    return {
      action: 'need_save_first',
      targetDate: effectiveTargetDate,
      reason: 'no_eligible_slot',
    };
  }

  if (candidates.length === 1) {
    const candidate = candidates[0];
    if (candidate.state === 'missing_photo' && !candidate.existingPhotoId) {
      return { action: 'bind', targetDate: effectiveTargetDate, candidate };
    }
    return {
      action: 'need_confirm_replace',
      targetDate: effectiveTargetDate,
      candidate,
      reason: candidate.state,
    };
  }

  return {
    action: 'need_pick_segment',
    targetDate: effectiveTargetDate,
    candidates,
  };
}

/**
 * Pure in-memory preview for editing a photo's time and optionally syncing it
 * onto a specific persisted segment slot. Never mutates targetRecord.
 */
export function previewPhotoEditWorkHours({
  targetRecord,
  targetSegmentId = null,
  targetSlot = null,
  nextTakenTime = null,
  nowMs = Date.now(),
} = {}) {
  const effectiveNow = isValidTimestampMs(nowMs) ? nowMs : Date.now();
  const liveSegs = targetRecord ? getRecordSegments(targetRecord) : [];
  if (!isPlainObjectLike(targetRecord) || targetRecord.noWork === true || liveSegs.length === 0) {
    return {
      valid: false,
      errors: ['目标日期暂无有效班次记录'],
      before: null,
      after: null,
      diffMinutes: null,
    };
  }
  if (targetSlot !== 'in' && targetSlot !== 'out') {
    return {
      valid: false,
      errors: ['必须明确指定上班或下班槽位'],
      before: null,
      after: null,
      diffMinutes: null,
    };
  }

  let targetIdx = -1;
  const cleanSegId =
    typeof targetSegmentId === 'string' && targetSegmentId.trim().length > 0
      ? targetSegmentId.trim()
      : '';
  if (cleanSegId) {
    targetIdx = liveSegs.findIndex((s) => s && s.id === cleanSegId);
    if (targetIdx === -1) {
      return {
        valid: false,
        errors: [`未找到目标班次段：${cleanSegId}`],
        before: null,
        after: null,
        diffMinutes: null,
      };
    }
  } else if (liveSegs.length === 1) {
    targetIdx = 0;
  } else {
    return {
      valid: false,
      errors: ['必须明确指定目标班次段'],
      before: null,
      after: null,
      diffMinutes: null,
    };
  }

  const targetSeg = liveSegs[targetIdx];
  const beforeStatus = deriveRecordStatus(targetRecord, effectiveNow);
  let beforeCalc = null;
  if (beforeStatus === RECORD_STATUS.COMPLETE) {
    try {
      beforeCalc = calcRecordWorkHours(targetRecord);
    } catch {
      beforeCalc = null;
    }
  }
  const beforeTimeline = resolveSegmentTimeline(liveSegs);
  const before = {
    status: beforeStatus,
    totalMinutes: beforeCalc?.totalMinutes ?? null,
    regularMinutes: beforeCalc?.regularMinutes ?? null,
    overtimeMinutes: beforeCalc?.overtimeMinutes ?? null,
    lunchDeductedMinutes: beforeCalc?.lunchDeductedMinutes ?? null,
    slotTime: targetSlot === 'in' ? (targetSeg.clockIn ?? null) : (targetSeg.clockOut ?? null),
    isCrossMidnight: Boolean(
      beforeTimeline.valid && beforeTimeline.intervals[targetIdx]?.isCrossMidnight,
    ),
  };

  const cleanTime = typeof nextTakenTime === 'string' ? nextTakenTime.trim() : '';
  if (!cleanTime || parseTimeToMinutes(cleanTime) === null) {
    return {
      valid: false,
      errors: ['请输入有效的拍照时间（HH:MM）'],
      before,
      after: null,
      diffMinutes: null,
    };
  }

  const nextSegments = liveSegs.map((seg, idx) => {
    const cloned = { ...seg };
    if (idx === targetIdx) {
      if (targetSlot === 'in') {
        cloned.clockIn = cleanTime;
      } else {
        cloned.clockOut = cleanTime;
      }
    }
    return cloned;
  });

  const timeline = resolveSegmentTimeline(nextSegments);
  if (!timeline.valid) {
    return {
      valid: false,
      errors: [...timeline.errors],
      before,
      after: null,
      diffMinutes: null,
    };
  }

  let edited;
  try {
    edited = applyTimeEdit(
      targetRecord,
      { segments: nextSegments, updatedAt: effectiveNow },
      effectiveNow,
    );
  } catch (err) {
    return {
      valid: false,
      errors: [err?.message || '工时校验失败'],
      before,
      after: null,
      diffMinutes: null,
    };
  }

  const after = {
    status: edited.status,
    totalMinutes: edited.calc?.totalMinutes ?? null,
    regularMinutes: edited.calc?.regularMinutes ?? null,
    overtimeMinutes: edited.calc?.overtimeMinutes ?? null,
    lunchDeductedMinutes: edited.calc?.lunchDeductedMinutes ?? null,
    slotTime: cleanTime,
    isCrossMidnight: Boolean(timeline.intervals[targetIdx]?.isCrossMidnight),
    record: edited.record,
  };
  const diffMinutes =
    before.totalMinutes !== null && after.totalMinutes !== null
      ? after.totalMinutes - before.totalMinutes
      : null;

  return {
    valid: true,
    errors: [],
    before,
    after,
    diffMinutes,
  };
}

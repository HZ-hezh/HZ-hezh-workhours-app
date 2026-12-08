/**
 * Core integer-minute work-hours calculation engine.
 * All internal duration arithmetic uses exact integer minutes from 00:00 of workDate.
 */

import {
  MINUTES_PER_DAY,
  isValidDateString,
  isWeekend,
  parseTimeToMinutes,
  formatMinutesToTime,
} from './date.js';
import {
  CALC_VERSION,
  isValidInteger,
  validateRuleSnapshot,
  resolveSegmentTimeline,
  assertValid,
} from './validate.js';

export const DEFAULT_RULE_SNAPSHOT = Object.freeze({
  dayMode: 'normal',
  lunchEnabled: true,
  lunchStart: '12:00',
  lunchEnd: '13:00',
  regularLimitMinutes: 480,
  customOvertimeWindows: Object.freeze([]),
  overtimeOutsideStandard: false,
  standardWorkStart: '08:00',
  standardWorkEnd: '17:00',
  clampEarlyClockIn: false,
  clockOutRounding: 'none',
});

function isPlainObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sumIntervalMinutes(intervals) {
  let total = 0;
  for (let i = 0; i < intervals.length; i++) {
    total += intervals[i][1] - intervals[i][0];
  }
  return total;
}

/**
 * Rounds an integer clock-out minute mark (supports overnight outMin >= 1440):
 * - 'none': exact minute
 * - 'half_hour': Math.floor((outMin + 15) / 30) * 30
 * - 'one_hour': Math.floor((outMin + 30) / 60) * 60
 */
export function roundClockOutMinutes(outMin, mode = 'none') {
  if (!isValidInteger(outMin)) {
    throw new RangeError(`outMin must be a safe integer, got: ${String(outMin)}`);
  }
  if (mode === 'half_hour') {
    return Math.floor((outMin + 15) / 30) * 30;
  }
  if (mode === 'one_hour') {
    return Math.floor((outMin + 30) / 60) * 60;
  }
  return outMin;
}

/**
 * Merges overrides onto baseSettings, deep-clones customOvertimeWindows,
 * validates the resulting ruleSnapshot, and returns a brand-new plain object.
 */
export function createRuleSnapshot(baseSettings = DEFAULT_RULE_SNAPSHOT, overrides = {}) {
  if (!isPlainObjectLike(baseSettings)) {
    throw new TypeError('baseSettings must be a plain object');
  }
  if (!isPlainObjectLike(overrides)) {
    throw new TypeError('overrides must be a plain object');
  }

  const merged = {
    ...DEFAULT_RULE_SNAPSHOT,
    ...baseSettings,
    ...overrides,
  };

  const customOvertimeWindows = Array.isArray(merged.customOvertimeWindows)
    ? merged.customOvertimeWindows.map((win) =>
        isPlainObjectLike(win) ? { ...win } : win,
      )
    : merged.customOvertimeWindows;

  const overtimeOutsideStandard =
    overrides.overtimeOutsideStandard !== undefined
      ? overrides.overtimeOutsideStandard
      : baseSettings.overtimeOutsideStandard !== undefined
        ? baseSettings.overtimeOutsideStandard
        : DEFAULT_RULE_SNAPSHOT.overtimeOutsideStandard;

  const standardWorkStart =
    overrides.standardWorkStart !== undefined
      ? overrides.standardWorkStart
      : baseSettings.standardWorkStart !== undefined
        ? baseSettings.standardWorkStart
        : DEFAULT_RULE_SNAPSHOT.standardWorkStart;

  const standardWorkEnd =
    overrides.standardWorkEnd !== undefined
      ? overrides.standardWorkEnd
      : baseSettings.standardWorkEnd !== undefined
        ? baseSettings.standardWorkEnd
        : DEFAULT_RULE_SNAPSHOT.standardWorkEnd;

  const clampEarlyClockIn =
    overrides.clampEarlyClockIn !== undefined
      ? overrides.clampEarlyClockIn
      : baseSettings.clampEarlyClockIn !== undefined
        ? baseSettings.clampEarlyClockIn
        : DEFAULT_RULE_SNAPSHOT.clampEarlyClockIn;

  const clockOutRounding =
    overrides.clockOutRounding !== undefined
      ? overrides.clockOutRounding
      : baseSettings.clockOutRounding !== undefined
        ? baseSettings.clockOutRounding
        : DEFAULT_RULE_SNAPSHOT.clockOutRounding;

  const snapshot = {
    dayMode: merged.dayMode,
    lunchEnabled: merged.lunchEnabled,
    lunchStart: merged.lunchStart,
    lunchEnd: merged.lunchEnd,
    regularLimitMinutes: merged.regularLimitMinutes,
    customOvertimeWindows,
    overtimeOutsideStandard,
    standardWorkStart,
    standardWorkEnd,
    clampEarlyClockIn,
    clockOutRounding,
  };

  assertValid(validateRuleSnapshot(snapshot), 'Invalid ruleSnapshot');
  return snapshot;
}

/**
 * Unified ruleSnapshot generator for a given workDate across single-shift, multi-segment,
 * and batch import flows. Respects explicit dayOverrides first, then weekendWorkMode
 * ('overtime' default | 'normal') for un-overridden weekends, and preserves lunch & standard window settings.
 */
export function resolveRuleSnapshotForDate(
  workDate,
  {
    defaultRuleSnapshot = DEFAULT_RULE_SNAPSHOT,
    dayOverrides = {},
    weekendWorkMode = 'overtime',
    existingRuleSnapshot = null,
    useExistingRule = false,
  } = {},
) {
  if (useExistingRule && existingRuleSnapshot) {
    return createRuleSnapshot(existingRuleSnapshot);
  }
  const base = createRuleSnapshot(defaultRuleSnapshot ?? DEFAULT_RULE_SNAPSHOT);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }

  let dayMode = base.dayMode;
  const hasExplicitOverride =
    dayOverrides !== null &&
    typeof dayOverrides === 'object' &&
    Object.prototype.hasOwnProperty.call(dayOverrides, workDate) &&
    typeof dayOverrides[workDate] === 'boolean';

  if (hasExplicitOverride) {
    dayMode = dayOverrides[workDate] ? base.dayMode : 'overtime_all';
  } else if (isWeekend(workDate)) {
    dayMode = weekendWorkMode === 'normal' ? base.dayMode : 'overtime_all';
  }

  return createRuleSnapshot(base, { dayMode });
}

/**
 * Returns quick-select lunch preset options anchored to baseLunchStart ('HH:MM').
 */
export function getLunchPresetOptions(baseLunchStart = '12:00') {
  const startMin = parseTimeToMinutes(baseLunchStart);
  if (startMin === null) {
    throw new RangeError(`Invalid baseLunchStart: ${String(baseLunchStart)}`);
  }

  const end1h = formatMinutesToTime((startMin + 60) % MINUTES_PER_DAY);
  const end2h = formatMinutesToTime((startMin + 120) % MINUTES_PER_DAY);

  return [
    {
      key: 'none',
      label: '不扣',
      lunchEnabled: false,
      lunchStart: baseLunchStart,
      lunchEnd: end1h,
    },
    {
      key: '1h',
      label: `1h (${baseLunchStart}-${end1h})`,
      lunchEnabled: true,
      lunchStart: baseLunchStart,
      lunchEnd: end1h,
    },
    {
      key: '2h',
      label: `2h (${baseLunchStart}-${end2h})`,
      lunchEnabled: true,
      lunchStart: baseLunchStart,
      lunchEnd: end2h,
    },
    {
      key: 'custom',
      label: '自定义',
      lunchEnabled: true,
    },
  ];
}

/**
 * Immutably applies a lunch preset ('none' | '1h' | '2h' | { preset: 'custom', lunchStart, lunchEnd })
 * to a ruleSnapshot and returns a new validated ruleSnapshot.
 */
export function applyLunchPreset(ruleSnapshot, preset, baseLunchStart) {
  assertValid(validateRuleSnapshot(ruleSnapshot), 'Invalid ruleSnapshot');

  const base = baseLunchStart ?? ruleSnapshot.lunchStart ?? '12:00';
  const baseMin = parseTimeToMinutes(base);
  if (baseMin === null) {
    throw new RangeError(`Invalid baseLunchStart: ${String(base)}`);
  }

  let key;
  let customStart;
  let customEnd;

  if (typeof preset === 'string') {
    key = preset;
  } else if (isPlainObjectLike(preset)) {
    key = preset.preset ?? preset.key;
    customStart = preset.lunchStart;
    customEnd = preset.lunchEnd;
  } else {
    throw new RangeError(`Unknown lunch preset: ${String(preset)}`);
  }

  if (key === 'none') {
    return createRuleSnapshot(ruleSnapshot, {
      lunchEnabled: false,
    });
  }
  if (key === '1h') {
    return createRuleSnapshot(ruleSnapshot, {
      lunchEnabled: true,
      lunchStart: base,
      lunchEnd: formatMinutesToTime((baseMin + 60) % MINUTES_PER_DAY),
    });
  }
  if (key === '2h') {
    return createRuleSnapshot(ruleSnapshot, {
      lunchEnabled: true,
      lunchStart: base,
      lunchEnd: formatMinutesToTime((baseMin + 120) % MINUTES_PER_DAY),
    });
  }
  if (key === 'custom' && isPlainObjectLike(preset)) {
    return createRuleSnapshot(ruleSnapshot, {
      lunchEnabled: true,
      lunchStart: customStart !== undefined ? customStart : ruleSnapshot.lunchStart,
      lunchEnd: customEnd !== undefined ? customEnd : ruleSnapshot.lunchEnd,
    });
  }

  throw new RangeError(`Unknown lunch preset: ${String(key)}`);
}

/**
 * Detects which lunch preset key ('none' | '1h' | '2h' | 'custom') matches ruleSnapshot.
 */
export function detectLunchPreset(ruleSnapshot, baseLunchStart) {
  assertValid(validateRuleSnapshot(ruleSnapshot), 'Invalid ruleSnapshot');

  if (!ruleSnapshot.lunchEnabled) {
    return 'none';
  }

  const base = baseLunchStart ?? ruleSnapshot.lunchStart;
  const baseMin = parseTimeToMinutes(base);
  if (baseMin === null) {
    throw new RangeError(`Invalid baseLunchStart: ${String(base)}`);
  }

  if (ruleSnapshot.lunchStart === base) {
    const end1h = formatMinutesToTime((baseMin + 60) % MINUTES_PER_DAY);
    if (ruleSnapshot.lunchEnd === end1h) {
      return '1h';
    }
    const end2h = formatMinutesToTime((baseMin + 120) % MINUTES_PER_DAY);
    if (ruleSnapshot.lunchEnd === end2h) {
      return '2h';
    }
  }

  return 'custom';
}

/**
 * Sorts integer [start, end] intervals (e > s) by start asc then end asc,
 * merging overlapping or touching intervals (next[0] <= cur[1]).
 */
export function mergeIntervals(intervals) {
  if (!Array.isArray(intervals)) {
    throw new TypeError('intervals must be an array');
  }

  const valid = [];
  for (let i = 0; i < intervals.length; i++) {
    const item = intervals[i];
    if (!Array.isArray(item) || item.length !== 2) {
      throw new RangeError(`Interval at index ${i} must be a [start, end] pair`);
    }
    const [s, e] = item;
    if (!isValidInteger(s) || !isValidInteger(e)) {
      throw new RangeError(`Interval at index ${i} must contain safe integers`);
    }
    if (e > s) {
      valid.push([s, e]);
    }
  }

  if (valid.length === 0) {
    return [];
  }

  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    const cur = merged[merged.length - 1];
    if (s <= cur[1]) {
      if (e > cur[1]) {
        cur[1] = e;
      }
    } else {
      merged.push([s, e]);
    }
  }

  return merged;
}

/**
 * Projects a daily [startMin, endMin] window onto Day 0 and Day +1 integer timelines.
 * Returns [] if startMin === endMin (0-minute invalid window).
 * Only when endMin < startMin is endMin advanced by 1440.
 */
export function projectWindowIntervals(startMin, endMin) {
  if (
    !isValidInteger(startMin) ||
    startMin < 0 ||
    startMin >= MINUTES_PER_DAY ||
    !isValidInteger(endMin) ||
    endMin < 0 ||
    endMin >= MINUTES_PER_DAY
  ) {
    throw new RangeError(
      `Window minutes must be safe integers in [0, ${MINUTES_PER_DAY - 1}], got: [${startMin}, ${endMin}]`,
    );
  }

  if (endMin === startMin) {
    return [];
  }

  const adjustedEnd = endMin < startMin ? endMin + MINUTES_PER_DAY : endMin;
  return [
    [startMin, adjustedEnd],
    [startMin + MINUTES_PER_DAY, adjustedEnd + MINUTES_PER_DAY],
  ];
}

/**
 * Subtracts merged cutIntervals from merged baseIntervals.
 * Returns { intervals, deductedMinutes }.
 */
export function subtractIntervals(baseIntervals, cutIntervals) {
  const bases = mergeIntervals(baseIntervals);
  const cuts = mergeIntervals(cutIntervals);

  if (bases.length === 0) {
    return { intervals: [], deductedMinutes: 0 };
  }
  if (cuts.length === 0) {
    return {
      intervals: bases.map(([s, e]) => [s, e]),
      deductedMinutes: 0,
    };
  }

  const result = [];
  let deductedMinutes = 0;

  for (let i = 0; i < bases.length; i++) {
    const [bStart, bEnd] = bases[i];
    let cursor = bStart;

    for (let j = 0; j < cuts.length; j++) {
      const [cStart, cEnd] = cuts[j];
      if (cEnd <= cursor) {
        continue;
      }
      if (cStart >= bEnd) {
        break;
      }

      const overlapStart = Math.max(cursor, cStart);
      const overlapEnd = Math.min(bEnd, cEnd);
      if (overlapEnd > overlapStart) {
        deductedMinutes += overlapEnd - overlapStart;
      }

      if (cStart > cursor) {
        result.push([cursor, cStart]);
      }

      cursor = Math.max(cursor, cEnd);
      if (cursor >= bEnd) {
        break;
      }
    }

    if (cursor < bEnd) {
      result.push([cursor, bEnd]);
    }
  }

  return { intervals: result, deductedMinutes };
}

/**
 * Intersects merged intervalsA and merged intervalsB.
 * Returns { intervals, overlapMinutes }.
 */
export function intersectIntervals(intervalsA, intervalsB) {
  const listA = mergeIntervals(intervalsA);
  const listB = mergeIntervals(intervalsB);

  const intervals = [];
  let overlapMinutes = 0;
  let i = 0;
  let j = 0;

  while (i < listA.length && j < listB.length) {
    const [aStart, aEnd] = listA[i];
    const [bStart, bEnd] = listB[j];
    const start = Math.max(aStart, bStart);
    const end = Math.min(aEnd, bEnd);

    if (start < end) {
      intervals.push([start, end]);
      overlapMinutes += end - start;
    }

    if (aEnd < bEnd) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return { intervals, overlapMinutes };
}

/**
 * Calculates daily work hours in integer minutes using the 4-step locked order:
 * 1. Lunch deduction (applied ONCE across all segments on the day timeline)
 * 2. overtime_all mode
 * 3. custom_overtime designated windows (or outside-standard window) intersected with effective intervals
 * 4. regularLimitMinutes cap applied ONCE on remaining whole-day minutes
 *
 * Accepts either `{ clockIn, clockOut, ruleSnapshot }` (single segment) or
 * `{ segments: [{ clockIn, clockOut }, ...], ruleSnapshot }` (multi-segment whole-day).
 */
export function calcWorkHours(params) {
  if (!isPlainObjectLike(params)) {
    throw new TypeError(
      'calcWorkHours expects an options object { clockIn, clockOut, ruleSnapshot } or { segments, ruleSnapshot }',
    );
  }

  const { clockIn, clockOut, segments, ruleSnapshot } = params;
  assertValid(validateRuleSnapshot(ruleSnapshot), 'Invalid ruleSnapshot');

  let rawIntervals = [];
  let isCrossMidnight = false;

  if (segments !== undefined) {
    if (!Array.isArray(segments)) {
      throw new TypeError('segments must be an array when provided');
    }
    if (segments.length === 0) {
      return {
        totalMinutes: 0,
        regularMinutes: 0,
        overtimeMinutes: 0,
        lunchDeductedMinutes: 0,
        designatedOvertimeMinutes: 0,
        isZeroDuration: true,
        isEarlyLeave: false,
        isCrossMidnight: false,
        effectiveIntervals: [],
        calcVersion: CALC_VERSION,
      };
    }

    const timeline = resolveSegmentTimeline(segments);
    if (!timeline.valid) {
      throw new RangeError(`Invalid segments: ${timeline.errors.join('; ')}`);
    }

    for (let i = 0; i < timeline.intervals.length; i += 1) {
      const entry = timeline.intervals[i];
      if (entry.startMin === null || entry.endMin === null || entry.isOpen) {
        throw new RangeError(`segments[${i}] must have both valid clockIn and clockOut`);
      }
      if (entry.isCrossMidnight) {
        isCrossMidnight = true;
      }
      if (entry.endMin > entry.startMin) {
        rawIntervals.push([entry.startMin, entry.endMin]);
      }
    }

    if (rawIntervals.length === 0) {
      return {
        totalMinutes: 0,
        regularMinutes: 0,
        overtimeMinutes: 0,
        lunchDeductedMinutes: 0,
        designatedOvertimeMinutes: 0,
        isZeroDuration: true,
        isEarlyLeave: false,
        isCrossMidnight: false,
        effectiveIntervals: [],
        calcVersion: CALC_VERSION,
      };
    }
  } else {
    const startMin = parseTimeToMinutes(clockIn);
    if (startMin === null) {
      throw new RangeError(`Invalid clockIn time: ${String(clockIn)}`);
    }
    const rawEndMin = parseTimeToMinutes(clockOut);
    if (rawEndMin === null) {
      throw new RangeError(`Invalid clockOut time: ${String(clockOut)}`);
    }

    if (startMin === rawEndMin) {
      return {
        totalMinutes: 0,
        regularMinutes: 0,
        overtimeMinutes: 0,
        lunchDeductedMinutes: 0,
        designatedOvertimeMinutes: 0,
        isZeroDuration: true,
        isEarlyLeave: false,
        isCrossMidnight: false,
        effectiveIntervals: [],
        calcVersion: CALC_VERSION,
      };
    }

    isCrossMidnight = rawEndMin < startMin;
    const endMin = isCrossMidnight ? rawEndMin + MINUTES_PER_DAY : rawEndMin;
    rawIntervals = [[startMin, endMin]];
  }

  // Step 0: Apply optional clock-in early clamp & clock-out rounding in strict integer minutes
  const clampEarly = ruleSnapshot.clampEarlyClockIn === true;
  const stdStartForClamp = clampEarly
    ? parseTimeToMinutes(ruleSnapshot.standardWorkStart)
    : null;
  const roundingMode = ruleSnapshot.clockOutRounding || 'none';

  if (clampEarly || roundingMode !== 'none') {
    const adjustedIntervals = [];
    for (let i = 0; i < rawIntervals.length; i += 1) {
      const [segStart, segEnd] = rawIntervals[i];
      let effectiveIn = segStart;
      if (clampEarly && stdStartForClamp !== null && effectiveIn < stdStartForClamp) {
        effectiveIn = stdStartForClamp;
      }
      const effectiveOut = roundClockOutMinutes(segEnd, roundingMode);
      if (effectiveOut > effectiveIn) {
        adjustedIntervals.push([effectiveIn, effectiveOut]);
      }
    }
    // Merge to prevent double-counting if rounding pushes one segment's end into the next segment's start
    rawIntervals = mergeIntervals(adjustedIntervals);

    if (rawIntervals.length === 0) {
      return {
        totalMinutes: 0,
        regularMinutes: 0,
        overtimeMinutes: 0,
        lunchDeductedMinutes: 0,
        designatedOvertimeMinutes: 0,
        isZeroDuration: true,
        isEarlyLeave: false,
        isCrossMidnight,
        effectiveIntervals: [],
        calcVersion: CALC_VERSION,
      };
    }
  }

  // Step 1: Lunch deduction ONCE across all non-overlapping daily intervals
  let effectiveIntervals = rawIntervals;
  let lunchDeductedMinutes = 0;

  if (ruleSnapshot.lunchEnabled) {
    const lunchStartMin = parseTimeToMinutes(ruleSnapshot.lunchStart);
    const lunchEndMin = parseTimeToMinutes(ruleSnapshot.lunchEnd);
    const lunchProjected = projectWindowIntervals(lunchStartMin, lunchEndMin);
    if (lunchProjected.length > 0) {
      const subtracted = subtractIntervals(effectiveIntervals, lunchProjected);
      effectiveIntervals = subtracted.intervals;
      lunchDeductedMinutes = subtracted.deductedMinutes;
    }
  }

  const totalMinutes = sumIntervalMinutes(effectiveIntervals);

  let regularMinutes = 0;
  let overtimeMinutes = 0;
  let designatedOvertimeMinutes = 0;

  // Step 2 / 3 / 4: Split regular vs overtime minutes ONCE across whole day
  if (ruleSnapshot.dayMode === 'overtime_all') {
    regularMinutes = 0;
    overtimeMinutes = totalMinutes;
    designatedOvertimeMinutes = 0;
  } else if (ruleSnapshot.dayMode === 'custom_overtime') {
    const projectedCustom = [];
    for (let i = 0; i < ruleSnapshot.customOvertimeWindows.length; i++) {
      const win = ruleSnapshot.customOvertimeWindows[i];
      const winStart = parseTimeToMinutes(win.start);
      const winEnd = parseTimeToMinutes(win.end);
      const windows = projectWindowIntervals(winStart, winEnd);
      for (let j = 0; j < windows.length; j++) {
        projectedCustom.push(windows[j]);
      }
    }

    const mergedCustom = mergeIntervals(projectedCustom);
    const { overlapMinutes } = intersectIntervals(effectiveIntervals, mergedCustom);
    designatedOvertimeMinutes = overlapMinutes;

    const remaining = totalMinutes - designatedOvertimeMinutes;
    regularMinutes = Math.min(remaining, ruleSnapshot.regularLimitMinutes);
    overtimeMinutes =
      designatedOvertimeMinutes + Math.max(0, remaining - ruleSnapshot.regularLimitMinutes);
  } else {
    // dayMode === 'normal'
    const stdStartMin =
      ruleSnapshot.overtimeOutsideStandard === true
        ? parseTimeToMinutes(ruleSnapshot.standardWorkStart)
        : null;
    const stdEndMin =
      ruleSnapshot.overtimeOutsideStandard === true
        ? parseTimeToMinutes(ruleSnapshot.standardWorkEnd)
        : null;

    if (
      ruleSnapshot.overtimeOutsideStandard === true &&
      stdStartMin !== null &&
      stdEndMin !== null &&
      stdStartMin !== stdEndMin
    ) {
      const mergedStandard = mergeIntervals(projectWindowIntervals(stdStartMin, stdEndMin));
      const { overlapMinutes: inStandardMinutes } = intersectIntervals(
        effectiveIntervals,
        mergedStandard,
      );
      const outsideStandardMinutes = totalMinutes - inStandardMinutes;
      designatedOvertimeMinutes = outsideStandardMinutes;
      regularMinutes = Math.min(inStandardMinutes, ruleSnapshot.regularLimitMinutes);
      overtimeMinutes =
        outsideStandardMinutes +
        Math.max(0, inStandardMinutes - ruleSnapshot.regularLimitMinutes);
    } else {
      designatedOvertimeMinutes = 0;
      regularMinutes = Math.min(totalMinutes, ruleSnapshot.regularLimitMinutes);
      overtimeMinutes = Math.max(0, totalMinutes - ruleSnapshot.regularLimitMinutes);
    }
  }

  const isEarlyLeave =
    ruleSnapshot.dayMode === 'normal' &&
    totalMinutes > 0 &&
    totalMinutes < ruleSnapshot.regularLimitMinutes &&
    overtimeMinutes === 0;

  return {
    totalMinutes,
    regularMinutes,
    overtimeMinutes,
    lunchDeductedMinutes,
    designatedOvertimeMinutes,
    isZeroDuration: false,
    isEarlyLeave,
    isCrossMidnight,
    effectiveIntervals,
    calcVersion: CALC_VERSION,
  };
}

/**
 * Formats non-negative safe integer minutes into a 2-decimal-place hours string.
 */
export function formatMinutesToHours(minutes) {
  if (!isValidInteger(minutes) || minutes < 0) {
    throw new RangeError(`Minutes must be a non-negative safe integer, got: ${String(minutes)}`);
  }
  return (minutes / 60).toFixed(2);
}

/**
 * Formats integer minutes into intuitive Chinese duration ('X小时Y分', '4小时', '45分', '0小时')
 * for UI display so decimals are never misread as minutes.
 */
export function formatMinutesToChineseDuration(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
    return '0小时';
  }
  const rounded = Math.round(minutes);
  const hours = Math.floor(rounded / 60);
  const mins = rounded % 60;
  if (hours === 0) {
    return `${mins}分`;
  }
  if (mins === 0) {
    return `${hours}小时`;
  }
  return `${hours}小时${mins}分`;
}

/**
 * Builds a ruleSnapshot lunch window ({ lunchEnabled, lunchStart, lunchEnd })
 * that deducts the requested integer minutes cleanly without altering ruleSnapshot schema.
 * Anchors at baseLunchStart when it overlaps the shift fully, or inside the first shift segment otherwise.
 */
export function buildCustomLunchWindowForMinutes(
  deductMinutes,
  { baseLunchStart = '12:00', shiftSegments = [] } = {},
) {
  const mins = Math.round(Number(deductMinutes));
  if (!Number.isFinite(mins) || mins < 0 || mins >= MINUTES_PER_DAY) {
    throw new RangeError(`Custom lunch deduction minutes must be in [0, ${MINUTES_PER_DAY - 1}]`);
  }
  const baseMin = parseTimeToMinutes(baseLunchStart);
  if (baseMin === null) {
    throw new RangeError(`Invalid baseLunchStart: ${String(baseLunchStart)}`);
  }
  if (mins === 0) {
    return {
      lunchEnabled: false,
      lunchStart: baseLunchStart,
      lunchEnd: formatMinutesToTime((baseMin + 60) % MINUTES_PER_DAY),
    };
  }

  let anchorMin = baseMin;
  if (Array.isArray(shiftSegments) && shiftSegments.length > 0) {
    const completeSegs = shiftSegments.filter(
      (s) => s && parseTimeToMinutes(s.clockIn) !== null && parseTimeToMinutes(s.clockOut) !== null,
    );
    if (completeSegs.length > 0) {
      const timeline = resolveSegmentTimeline(completeSegs);
      if (timeline.valid && timeline.intervals.length > 0) {
        const rawIntervals = timeline.intervals
          .filter((it) => it.startMin !== null && it.endMin !== null && it.endMin > it.startMin)
          .map((it) => [it.startMin, it.endMin]);
        const baseProjected = projectWindowIntervals(baseMin, (baseMin + mins) % MINUTES_PER_DAY);
        const baseCheck = subtractIntervals(rawIntervals, baseProjected);
        if (baseCheck.deductedMinutes < mins && rawIntervals.length > 0) {
          const [firstStart, firstEnd] = rawIntervals[0];
          const preferred = Math.max(firstStart, Math.min(baseMin, firstEnd - mins));
          anchorMin = (preferred >= firstStart ? preferred : firstStart) % MINUTES_PER_DAY;
        }
      }
    }
  }

  return {
    lunchEnabled: true,
    lunchStart: formatMinutesToTime(anchorMin),
    lunchEnd: formatMinutesToTime((anchorMin + mins) % MINUTES_PER_DAY),
  };
}

/**
 * Sums integer minute totals across calcResults first, formatting hours ONCE at the end.
 */
export function summarizeMinutes(calcResults) {
  if (!Array.isArray(calcResults)) {
    throw new TypeError('calcResults must be an array');
  }

  let totalMinutes = 0;
  let regularMinutes = 0;
  let overtimeMinutes = 0;
  let lunchDeductedMinutes = 0;

  for (let i = 0; i < calcResults.length; i++) {
    const item = calcResults[i];
    if (!isPlainObjectLike(item)) {
      throw new TypeError(`calcResults[${i}] must be an object`);
    }
    const lunch = item.lunchDeductedMinutes ?? 0;
    if (
      !isValidInteger(item.totalMinutes) ||
      item.totalMinutes < 0 ||
      !isValidInteger(item.regularMinutes) ||
      item.regularMinutes < 0 ||
      !isValidInteger(item.overtimeMinutes) ||
      item.overtimeMinutes < 0 ||
      !isValidInteger(lunch) ||
      lunch < 0
    ) {
      throw new RangeError(`calcResults[${i}] contains invalid minute values`);
    }

    totalMinutes += item.totalMinutes;
    regularMinutes += item.regularMinutes;
    overtimeMinutes += item.overtimeMinutes;
    lunchDeductedMinutes += lunch;
  }

  return {
    totalMinutes,
    regularMinutes,
    overtimeMinutes,
    lunchDeductedMinutes,
    totalHours: formatMinutesToHours(totalMinutes),
    regularHours: formatMinutesToHours(regularMinutes),
    overtimeHours: formatMinutesToHours(overtimeMinutes),
    count: calcResults.length,
  };
}

/**
 * Returns a new record updated with a deep-cloned globalRuleSnapshot and current CALC_VERSION.
 * Does not mutate input record or globalRuleSnapshot.
 */
export function recalculateRecordWithGlobalRule(record, globalRuleSnapshot) {
  if (!isPlainObjectLike(record)) {
    throw new TypeError('record must be a plain object');
  }

  assertValid(validateRuleSnapshot(globalRuleSnapshot), 'Invalid globalRuleSnapshot');
  const clonedSnapshot = createRuleSnapshot(globalRuleSnapshot);

  return {
    ...record,
    ruleSnapshot: clonedSnapshot,
    calcVersion: CALC_VERSION,
  };
}

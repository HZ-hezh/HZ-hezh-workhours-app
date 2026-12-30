import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  MS_PER_MINUTE,
  MS_PER_DAY,
  MINUTES_PER_DAY,
  isLeapYear,
  daysInMonth,
  parseLocalDate,
  isValidDateString,
  formatLocalDate,
  formatLocalDateWithOffset,
  formatLocalTime,
  parseTimeToMinutes,
  formatMinutesToTime,
  addDays,
  diffDays,
  getIsoWeekday,
  isWeekend,
  getWeekRange,
  computeCleanupCutoffDate,
  buildLocalMinuteTimestamp,
  floorTimestampToMinute,
  formatUtcIcsTimestamp,
  isScheduledWorkday,
} from '../src/core/date.js';

import {
  SCHEMA_VERSION,
  CALC_VERSION,
  DAY_MODES,
  LOCATION_SOURCES,
  PHOTO_STATES,
  WEEKEND_WORK_MODES,
  isPlainObject,
  isValidInteger,
  isValidTimestampMs,
  isMinuteAlignedTimestamp,
  containsInvalidNumber,
  validateTimeWindow,
  validateRuleSnapshot,
  validateDayOverrides,
  validateDayNotes,
  resolveSegmentTimeline,
  validateRecord,
  validateLocation,
  migrateRecordToV2,
  migrateBackupPayloadToV2,
  validateBackupPayload,
  parseAndValidateBackupJson,
  atomicReplaceStoreFromBackup,
  assertValid,
} from '../src/core/validate.js';

import {
  DEFAULT_RULE_SNAPSHOT,
  roundClockOutMinutes,
  createRuleSnapshot,
  resolveRuleSnapshotForDate,
  getLunchPresetOptions,
  applyLunchPreset,
  detectLunchPreset,
  mergeIntervals,
  projectWindowIntervals,
  subtractIntervals,
  intersectIntervals,
  calcWorkHours,
  formatMinutesToHours,
  formatMinutesToChineseDuration,
  buildCustomLunchWindowForMinutes,
  summarizeMinutes,
  recalculateRecordWithGlobalRule,
} from '../src/core/calc.js';

import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  getRecordPhotoSummary,
  normalizeRecordOnSave,
  applyTimeEdit,
  scanActiveShifts,
  getActivePreviewCalc,
  summarizeWorkRecords,
  getCalendarDayDisplay,
  syncDraftSegmentsWithLivePhotos,
  resolveDayPhotoAttachPlan,
} from '../src/core/status.js';

import {
  CONFLICT_POLICIES,
  ITEM_ROLES,
  buildBatchImportPlan,
  setBatchDayLunchPreset,
  setBatchItemRole,
  toggleBatchDayTwoSegments,
  setBatchDayConflictPolicy,
  setBatchDayLocation,
  applyOvernightMerge,
  resolvePendingBatchItem,
  mergeBatchItemsIntoPlan,
  removeBatchItem,
  updateBatchItemFields,
} from '../src/core/batch.js';

import { resolveGalleryPhotoTakenTime } from '../src/ui/clock-flow.js';
import { selectDefaultCsvMonth } from '../src/ui/settings-tab.js';

import {
  CSV_HEADERS,
  CSV_PRECISION_NOTE,
  sanitizeCsvFormula,
  escapeCsvField,
  exportRecordsToCsv,
} from '../src/core/export.js';

import {
  TIMESHEET_LAYOUT,
  buildMonthlyTimesheetModel,
  getTimesheetRowHeight,
  paginateTimesheetRows,
} from '../src/core/timesheet.js';

import {
  ensurePngFilename,
  createPngShareFileSync,
  sharePngFiles,
} from '../src/core/media-share.js';

function makeRecord(overrides = {}) {
  const workDate = overrides.workDate ?? '2026-05-11';
  const clockIn = overrides.clockIn !== undefined ? overrides.clockIn : '08:00';
  const clockOut = overrides.clockOut !== undefined ? overrides.clockOut : '17:00';
  const clockInAt =
    overrides.clockInAt !== undefined
      ? overrides.clockInAt
      : clockIn !== null
        ? buildLocalMinuteTimestamp(workDate, clockIn)
        : null;
  const clockOutAt =
    overrides.clockOutAt !== undefined
      ? overrides.clockOutAt
      : clockOut !== null
        ? buildLocalMinuteTimestamp(
            clockIn !== null && parseTimeToMinutes(clockOut) < parseTimeToMinutes(clockIn)
              ? addDays(workDate, 1)
              : workDate,
            clockOut,
          )
        : null;

  return {
    workDate,
    clockIn,
    clockInAt,
    clockOut,
    clockOutAt,
    scheduledWorkday: true,
    manualMissing: false,
    noWork: false,
    ruleSnapshot: createRuleSnapshot(),
    calcVersion: CALC_VERSION,
    ...overrides,
  };
}

/**
 * Minimal RFC 4180 CSV parser supporting CRLF, quoted fields, doubled quotes, and embedded CRLF/LF.
 */
function parseRfc4180Csv(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && body[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error('Unterminated quoted CSV field');
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe('1. Normal shift 08:00-17:00 with lunch 12:00-13:00', () => {
  it('computes 480 total, 480 regular, 0 overtime, 60 lunch deducted, isEarlyLeave false', () => {
    const res = calcWorkHours({
      clockIn: '08:00',
      clockOut: '17:00',
      ruleSnapshot: createRuleSnapshot(),
    });

    assert.equal(res.totalMinutes, 480);
    assert.equal(res.regularMinutes, 480);
    assert.equal(res.overtimeMinutes, 0);
    assert.equal(res.lunchDeductedMinutes, 60);
    assert.equal(res.designatedOvertimeMinutes, 0);
    assert.equal(res.isEarlyLeave, false);
    assert.equal(res.isZeroDuration, false);
    assert.equal(res.isCrossMidnight, false);
    assert.equal(res.calcVersion, CALC_VERSION);
    assert.deepEqual(res.effectiveIntervals, [
      [480, 720],
      [780, 1020],
    ]);
    assert.equal(formatMinutesToHours(res.totalMinutes), '8.00');
  });
});

describe('2. Overnight shift 20:00-02:00 and cross-month / cross-year / leap day boundaries', () => {
  it('calculates 20:00-02:00 with daytime lunch 12:00-13:00 as 360 total, 360 regular, 0 overtime', () => {
    const res = calcWorkHours({
      clockIn: '20:00',
      clockOut: '02:00',
      ruleSnapshot: createRuleSnapshot(),
    });

    assert.equal(res.totalMinutes, 360);
    assert.equal(res.regularMinutes, 360);
    assert.equal(res.overtimeMinutes, 0);
    assert.equal(res.lunchDeductedMinutes, 0);
    assert.equal(res.isCrossMidnight, true);
    assert.equal(res.isZeroDuration, false);
    assert.equal(res.isEarlyLeave, true);
    assert.deepEqual(res.effectiveIntervals, [[1200, 1560]]);
  });

  it('attributes overnight shift to start workDate across month, year, and leap day boundaries', () => {
    assert.equal(isLeapYear(2028), true);
    assert.equal(isLeapYear(2026), false);
    assert.equal(isLeapYear(2000), true);
    assert.equal(isLeapYear(1900), false);
    assert.equal(daysInMonth(2028, 2), 29);
    assert.equal(daysInMonth(2026, 2), 28);

    const cases = [
      { startDate: '2026-01-31', expectedNext: '2026-02-01' },
      { startDate: '2026-12-31', expectedNext: '2027-01-01' },
      { startDate: '2028-02-28', expectedNext: '2028-02-29' },
      { startDate: '2028-02-29', expectedNext: '2028-03-01' },
    ];

    for (const { startDate, expectedNext } of cases) {
      assert.equal(addDays(startDate, 1), expectedNext);
      assert.equal(diffDays(startDate, expectedNext), 1);

      const normalized = normalizeRecordOnSave(
        makeRecord({
          workDate: startDate,
          clockIn: '20:00',
          clockOut: '02:00',
        }),
      );
      assert.equal(normalized.workDate, startDate);
      assert.equal(normalized.clockInAt, buildLocalMinuteTimestamp(startDate, '20:00'));
      assert.equal(normalized.clockOutAt, buildLocalMinuteTimestamp(expectedNext, '02:00'));

      const initial = normalizeRecordOnSave(
        makeRecord({
          workDate: startDate,
          clockIn: '20:00',
          clockOut: null,
          clockOutAt: null,
        }),
      );
      const edited = applyTimeEdit(
        initial,
        { clockOut: '02:00' },
        buildLocalMinuteTimestamp(expectedNext, '03:00'),
      );
      assert.equal(edited.record.workDate, startDate);
      assert.equal(edited.record.clockInAt, buildLocalMinuteTimestamp(startDate, '20:00'));
      assert.equal(edited.record.clockOutAt, buildLocalMinuteTimestamp(expectedNext, '02:00'));
      assert.equal(edited.status, RECORD_STATUS.COMPLETE);
      assert.equal(edited.calc.totalMinutes, 360);
      assert.equal(edited.calc.regularMinutes, 360);
      assert.equal(edited.calc.overtimeMinutes, 0);
    }
  });
});

describe('3. Partial lunch overlap and full lunch coverage', () => {
  it('deducts exact 30 min overlap for 08:00-12:30 with lunch 12:00-13:00 -> total 240', () => {
    const res = calcWorkHours({
      clockIn: '08:00',
      clockOut: '12:30',
      ruleSnapshot: createRuleSnapshot(),
    });
    assert.equal(res.lunchDeductedMinutes, 30);
    assert.equal(res.totalMinutes, 240);
    assert.equal(res.regularMinutes, 240);
    assert.equal(res.overtimeMinutes, 0);
    assert.deepEqual(res.effectiveIntervals, [[480, 720]]);
  });

  it('deducts exact 30 min overlap for 12:30-17:00 with lunch 12:00-13:00 -> total 240', () => {
    const res = calcWorkHours({
      clockIn: '12:30',
      clockOut: '17:00',
      ruleSnapshot: createRuleSnapshot(),
    });
    assert.equal(res.lunchDeductedMinutes, 30);
    assert.equal(res.totalMinutes, 240);
    assert.equal(res.regularMinutes, 240);
    assert.equal(res.overtimeMinutes, 0);
  });

  it('yields 0 total, 0 regular, 0 overtime when lunch covers entire shift 12:00-13:00', () => {
    const res = calcWorkHours({
      clockIn: '12:00',
      clockOut: '13:00',
      ruleSnapshot: createRuleSnapshot(),
    });
    assert.equal(res.lunchDeductedMinutes, 60);
    assert.equal(res.totalMinutes, 0);
    assert.equal(res.regularMinutes, 0);
    assert.equal(res.overtimeMinutes, 0);
    assert.equal(res.isZeroDuration, false);
    assert.equal(res.isEarlyLeave, false);
    assert.deepEqual(res.effectiveIntervals, []);

    const inner = calcWorkHours({
      clockIn: '12:15',
      clockOut: '12:45',
      ruleSnapshot: createRuleSnapshot(),
    });
    assert.equal(inner.lunchDeductedMinutes, 30);
    assert.equal(inner.totalMinutes, 0);
    assert.equal(inner.regularMinutes, 0);
    assert.equal(inner.overtimeMinutes, 0);
  });
});

describe('4. Overnight lunch deduction', () => {
  it('deducts overnight lunch 22:00-02:00 (240 min) from shift 20:00-04:00 -> total 240, regular 240, overtime 0', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      lunchEnabled: true,
      lunchStart: '22:00',
      lunchEnd: '02:00',
    });
    const res = calcWorkHours({
      clockIn: '20:00',
      clockOut: '04:00',
      ruleSnapshot: rule,
    });

    assert.equal(res.lunchDeductedMinutes, 240);
    assert.equal(res.totalMinutes, 240);
    assert.equal(res.regularMinutes, 240);
    assert.equal(res.overtimeMinutes, 0);
    assert.equal(res.isCrossMidnight, true);
    assert.deepEqual(res.effectiveIntervals, [
      [1200, 1320],
      [1560, 1680],
    ]);
  });
});

describe('5. Weekend / all-day overtime (overtime_all)', () => {
  it('counts all 480 net minutes of 09:00-18:00 (lunch 12:00-13:00) as overtime with regular 0', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'overtime_all',
    });
    const res = calcWorkHours({
      clockIn: '09:00',
      clockOut: '18:00',
      ruleSnapshot: rule,
    });

    assert.equal(res.lunchDeductedMinutes, 60);
    assert.equal(res.totalMinutes, 480);
    assert.equal(res.regularMinutes, 0);
    assert.equal(res.overtimeMinutes, 480);
    assert.equal(res.isEarlyLeave, false);
  });

  it('never flags isEarlyLeave in overtime_all mode even for short shifts', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'overtime_all',
    });
    const res = calcWorkHours({
      clockIn: '09:00',
      clockOut: '11:00',
      ruleSnapshot: rule,
    });
    assert.equal(res.totalMinutes, 120);
    assert.equal(res.regularMinutes, 0);
    assert.equal(res.overtimeMinutes, 120);
    assert.equal(res.isEarlyLeave, false);
  });
});

describe('6. Custom overtime window not crossing lunch', () => {
  it('08:00-19:00 + 08:00-10:00 -> total 600, regular 480, overtime 120; 08:00-20:00 -> total 660, regular 480, overtime 180', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [{ start: '08:00', end: '10:00' }],
    });

    const shift19 = calcWorkHours({
      clockIn: '08:00',
      clockOut: '19:00',
      ruleSnapshot: rule,
    });
    assert.equal(shift19.lunchDeductedMinutes, 60);
    assert.equal(shift19.totalMinutes, 600);
    assert.equal(shift19.regularMinutes, 480);
    assert.equal(shift19.overtimeMinutes, 120);
    assert.equal(shift19.designatedOvertimeMinutes, 120);
    assert.equal(shift19.isEarlyLeave, false);

    const shift20 = calcWorkHours({
      clockIn: '08:00',
      clockOut: '20:00',
      ruleSnapshot: rule,
    });
    assert.equal(shift20.lunchDeductedMinutes, 60);
    assert.equal(shift20.totalMinutes, 660);
    assert.equal(shift20.regularMinutes, 480);
    assert.equal(shift20.overtimeMinutes, 180);
    assert.equal(shift20.designatedOvertimeMinutes, 120);
    assert.equal(shift20.isEarlyLeave, false);
  });
});

describe('7. Custom overtime window crossing lunch', () => {
  it('08:00-18:00 with lunch 12:00-13:00 and window 11:00-14:00 -> total 540, regular 420, overtime 120', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [{ start: '11:00', end: '14:00' }],
    });

    const res = calcWorkHours({
      clockIn: '08:00',
      clockOut: '18:00',
      ruleSnapshot: rule,
    });
    assert.equal(res.lunchDeductedMinutes, 60);
    assert.equal(res.totalMinutes, 540);
    assert.equal(res.designatedOvertimeMinutes, 120);
    assert.equal(res.regularMinutes, 420);
    assert.equal(res.overtimeMinutes, 120);
    assert.equal(res.isEarlyLeave, false);
  });
});

describe('8. Night shift with overnight, early-morning, overlapping, and full-coverage overtime windows', () => {
  it('20:00-02:00 with overnight window 22:00-02:00 -> regular 120, overtime 240', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [{ start: '22:00', end: '02:00' }],
    });
    const res = calcWorkHours({ clockIn: '20:00', clockOut: '02:00', ruleSnapshot: rule });
    assert.equal(res.totalMinutes, 360);
    assert.equal(res.regularMinutes, 120);
    assert.equal(res.overtimeMinutes, 240);
    assert.equal(res.designatedOvertimeMinutes, 240);
  });

  it('20:00-02:00 with early-morning window 00:00-02:00 -> regular 240, overtime 120', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [{ start: '00:00', end: '02:00' }],
    });
    const res = calcWorkHours({ clockIn: '20:00', clockOut: '02:00', ruleSnapshot: rule });
    assert.equal(res.totalMinutes, 360);
    assert.equal(res.regularMinutes, 240);
    assert.equal(res.overtimeMinutes, 120);
    assert.equal(res.designatedOvertimeMinutes, 120);
  });

  it('20:00-04:00 with overlapping windows 22:00-02:00 & 00:00-02:00 -> overtime 240 without double counting', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [
        { start: '22:00', end: '02:00' },
        { start: '00:00', end: '02:00' },
      ],
    });
    const res = calcWorkHours({ clockIn: '20:00', clockOut: '04:00', ruleSnapshot: rule });
    assert.equal(res.totalMinutes, 480);
    assert.equal(res.regularMinutes, 240);
    assert.equal(res.overtimeMinutes, 240);
    assert.equal(res.designatedOvertimeMinutes, 240);
  });

  it('window covering full effective interval -> regular 0 and overtime === totalMinutes', () => {
    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      customOvertimeWindows: [{ start: '19:00', end: '03:00' }],
    });
    const res = calcWorkHours({ clockIn: '20:00', clockOut: '02:00', ruleSnapshot: rule });
    assert.equal(res.totalMinutes, 360);
    assert.equal(res.regularMinutes, 0);
    assert.equal(res.overtimeMinutes, res.totalMinutes);
    assert.equal(res.designatedOvertimeMinutes, 360);
  });

  it('interval helpers merge, subtract, and intersect accurately', () => {
    assert.deepEqual(mergeIntervals([[10, 20], [5, 10], [25, 30], [15, 22]]), [
      [5, 22],
      [25, 30],
    ]);
    assert.deepEqual(subtractIntervals([[0, 100]], [[20, 40], [30, 50]]), {
      intervals: [
        [0, 20],
        [50, 100],
      ],
      deductedMinutes: 30,
    });
    assert.deepEqual(intersectIntervals([[0, 60], [80, 120]], [[30, 100]]), {
      intervals: [
        [30, 60],
        [80, 100],
      ],
      overlapMinutes: 50,
    });
  });
});

describe('9. Equal start/end guardrails', () => {
  it('treats 08:00-08:00 shift as 0 minutes with isZeroDuration true', () => {
    const res = calcWorkHours({
      clockIn: '08:00',
      clockOut: '08:00',
      ruleSnapshot: createRuleSnapshot(),
    });
    assert.equal(res.totalMinutes, 0);
    assert.equal(res.regularMinutes, 0);
    assert.equal(res.overtimeMinutes, 0);
    assert.equal(res.lunchDeductedMinutes, 0);
    assert.equal(res.isZeroDuration, true);
    assert.equal(res.isEarlyLeave, false);
    assert.equal(res.isCrossMidnight, false);
    assert.deepEqual(res.effectiveIntervals, []);
  });

  it('ignores equal start/end overtime window 08:00-08:00 and lunch 12:00-12:00 -> 540 total, 480 regular, 60 overtime', () => {
    assert.deepEqual(projectWindowIntervals(480, 480), []);
    assert.deepEqual(projectWindowIntervals(720, 720), []);

    const rule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      dayMode: 'custom_overtime',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '12:00',
      customOvertimeWindows: [{ start: '08:00', end: '08:00' }],
    });
    const res = calcWorkHours({
      clockIn: '08:00',
      clockOut: '17:00',
      ruleSnapshot: rule,
    });
    assert.equal(res.lunchDeductedMinutes, 0);
    assert.equal(res.designatedOvertimeMinutes, 0);
    assert.equal(res.totalMinutes, 540);
    assert.equal(res.regularMinutes, 480);
    assert.equal(res.overtimeMinutes, 60);
    assert.equal(res.isZeroDuration, false);
    assert.equal(res.isEarlyLeave, false);
  });
});

describe('10. Lunch 1h / 2h / none quick presets and early-leave boundaries', () => {
  it('applies 2h (12:00-14:00) and none presets cleanly without mutating original snapshot', () => {
    const options = getLunchPresetOptions('12:00');
    assert.ok(options);

    const base1h = createRuleSnapshot();
    assert.equal(detectLunchPreset(base1h, '12:00'), '1h');

    const rule2h = applyLunchPreset(base1h, '2h', '12:00');
    assert.equal(base1h.lunchEnd, '13:00', 'original ruleSnapshot must not be mutated');
    assert.equal(rule2h.lunchEnabled, true);
    assert.equal(rule2h.lunchStart, '12:00');
    assert.equal(rule2h.lunchEnd, '14:00');
    assert.equal(detectLunchPreset(rule2h, '12:00'), '2h');

    const fullDay2h = calcWorkHours({ clockIn: '08:00', clockOut: '17:00', ruleSnapshot: rule2h });
    assert.equal(fullDay2h.lunchDeductedMinutes, 120);
    assert.equal(fullDay2h.totalMinutes, 420);
    assert.equal(fullDay2h.regularMinutes, 420);
    assert.equal(fullDay2h.overtimeMinutes, 0);
    assert.equal(fullDay2h.isEarlyLeave, true);

    const early11 = calcWorkHours({ clockIn: '08:00', clockOut: '11:00', ruleSnapshot: rule2h });
    assert.equal(early11.lunchDeductedMinutes, 0);
    assert.equal(early11.totalMinutes, 180);
    assert.equal(early11.regularMinutes, 180);
    assert.equal(early11.overtimeMinutes, 0);
    assert.equal(early11.isEarlyLeave, true);

    const early13 = calcWorkHours({ clockIn: '08:00', clockOut: '13:00', ruleSnapshot: rule2h });
    assert.equal(early13.lunchDeductedMinutes, 60);
    assert.equal(early13.totalMinutes, 240);
    assert.equal(early13.regularMinutes, 240);
    assert.equal(early13.overtimeMinutes, 0);
    assert.equal(early13.isEarlyLeave, true);

    const ruleNone = applyLunchPreset(base1h, 'none', '12:00');
    assert.equal(ruleNone.lunchEnabled, false);
    assert.equal(detectLunchPreset(ruleNone, '12:00'), 'none');

    const fullDayNone = calcWorkHours({
      clockIn: '08:00',
      clockOut: '17:00',
      ruleSnapshot: ruleNone,
    });
    assert.equal(fullDayNone.lunchDeductedMinutes, 0);
    assert.equal(fullDayNone.totalMinutes, 540);
    assert.equal(fullDayNone.regularMinutes, 480);
    assert.equal(fullDayNone.overtimeMinutes, 60);
    assert.equal(fullDayNone.isEarlyLeave, false);

    const backTo1h = applyLunchPreset(rule2h, '1h', '12:00');
    assert.equal(backTo1h.lunchEnabled, true);
    assert.equal(backTo1h.lunchStart, '12:00');
    assert.equal(backTo1h.lunchEnd, '13:00');
    assert.equal(detectLunchPreset(backTo1h, '12:00'), '1h');

    const customRule = createRuleSnapshot(base1h, { lunchStart: '12:00', lunchEnd: '13:30' });
    assert.equal(detectLunchPreset(customRule, '12:00'), 'custom');

    assert.throws(() => applyLunchPreset(base1h, '3h', '12:00'));
  });
});

describe('11. Integer-minute aggregation, local date, week range, cleanup cutoff, and ruleSnapshot isolation', () => {
  it('sums integer minutes before formatting hours: 3 days * 1 min -> 3 min and "0.05" h (not "0.06")', () => {
    const rule = createRuleSnapshot();
    const c1 = calcWorkHours({ clockIn: '08:00', clockOut: '08:01', ruleSnapshot: rule });
    const c2 = calcWorkHours({ clockIn: '08:00', clockOut: '08:01', ruleSnapshot: rule });
    const c3 = calcWorkHours({ clockIn: '08:00', clockOut: '08:01', ruleSnapshot: rule });

    const summary = summarizeMinutes([c1, c2, c3]);
    assert.equal(summary.count, 3);
    assert.equal(summary.totalMinutes, 3);
    assert.equal(summary.regularMinutes, 3);
    assert.equal(summary.overtimeMinutes, 0);
    assert.equal(summary.totalHours, '0.05');
    assert.equal(summary.regularHours, '0.05');
    assert.equal(summary.overtimeHours, '0.00');

    const records = [
      makeRecord({ workDate: '2026-05-11', clockIn: '08:00', clockOut: '08:01' }),
      makeRecord({ workDate: '2026-05-12', clockIn: '08:00', clockOut: '08:01' }),
      makeRecord({ workDate: '2026-05-13', clockIn: '08:00', clockOut: '08:01' }),
    ];
    const recSummary = summarizeWorkRecords(records, buildLocalMinuteTimestamp('2026-05-14', '10:00'));
    assert.equal(recSummary.totalMinutes, 3);
    assert.equal(recSummary.totalHours, '0.05');
    assert.equal(recSummary.completeDays, 3);
  });

  it('returns local date 2026-05-10 for UTC+8 00:30 via both formatLocalDateWithOffset and formatLocalDate in TZ=Asia/Shanghai', () => {
    const shanghaiMidnight30Ms = Date.parse('2026-05-10T00:30:00+08:00');
    assert.equal(formatLocalDateWithOffset(shanghaiMidnight30Ms, 480), '2026-05-10');

    const dateModuleUrl = pathToFileURL(path.resolve('src/core/date.js')).href;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { formatLocalDate, formatLocalTime } from ${JSON.stringify(dateModuleUrl)}; ` +
          `const d = new Date('2026-05-10T00:30:00+08:00'); ` +
          `console.log(formatLocalDate(d) + ' ' + formatLocalTime(d));`,
      ],
      {
        env: { ...process.env, TZ: 'Asia/Shanghai' },
        encoding: 'utf8',
      },
    ).trim();
    assert.equal(output, '2026-05-10 00:30');

    if (process.env.TZ === 'Asia/Shanghai') {
      assert.equal(formatLocalDate(new Date('2026-05-10T00:30:00+08:00')), '2026-05-10');
    }
  });

  it('places Sunday inside the Mon-Sun week ending on that Sunday (getWeekRange)', () => {
    assert.equal(getIsoWeekday('2026-05-04'), 1);
    assert.equal(getIsoWeekday('2026-05-09'), 6);
    assert.equal(getIsoWeekday('2026-05-10'), 7);
    assert.equal(isWeekend('2026-05-08'), false);
    assert.equal(isWeekend('2026-05-09'), true);
    assert.equal(isWeekend('2026-05-10'), true);

    assert.deepEqual(getWeekRange('2026-05-10'), { start: '2026-05-04', end: '2026-05-10' });
    assert.deepEqual(getWeekRange('2026-05-04'), { start: '2026-05-04', end: '2026-05-10' });
    assert.deepEqual(getWeekRange('2026-05-07'), { start: '2026-05-04', end: '2026-05-10' });
    assert.deepEqual(getWeekRange('2026-01-04'), { start: '2025-12-29', end: '2026-01-04' });
  });

  it('isolates existing record ruleSnapshot from global settings mutations and updates only via recalculateRecordWithGlobalRule', () => {
    const globalSettings = {
      dayMode: 'custom_overtime',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      regularLimitMinutes: 480,
      customOvertimeWindows: [{ start: '18:00', end: '20:00' }],
    };

    const saved = normalizeRecordOnSave(
      makeRecord({
        ruleSnapshot: createRuleSnapshot(globalSettings),
      }),
    );

    globalSettings.lunchEnd = '14:00';
    globalSettings.regularLimitMinutes = 420;
    globalSettings.customOvertimeWindows[0].end = '21:00';
    globalSettings.customOvertimeWindows.push({ start: '21:00', end: '22:00' });

    assert.equal(saved.ruleSnapshot.lunchEnd, '13:00');
    assert.equal(saved.ruleSnapshot.regularLimitMinutes, 480);
    assert.deepEqual(saved.ruleSnapshot.customOvertimeWindows, [{ start: '18:00', end: '20:00' }]);

    const updated = recalculateRecordWithGlobalRule(saved, globalSettings);
    assert.notEqual(updated, saved);
    assert.equal(saved.ruleSnapshot.lunchEnd, '13:00', 'original record must stay untouched');
    assert.equal(updated.ruleSnapshot.lunchEnd, '14:00');
    assert.equal(updated.ruleSnapshot.regularLimitMinutes, 420);
    assert.equal(updated.ruleSnapshot.customOvertimeWindows.length, 2);

    globalSettings.customOvertimeWindows[0].end = '23:00';
    assert.equal(
      updated.ruleSnapshot.customOvertimeWindows[0].end,
      '21:00',
      'recalculated record ruleSnapshot must be deep-cloned',
    );
  });

  it('computes natural month cleanup cutoff date for N >= 1 integer and rejects invalid N', () => {
    assert.equal(computeCleanupCutoffDate('2026-03-15', 1), '2026-02-01');
    assert.equal(computeCleanupCutoffDate('2026-03-15', 3), '2025-12-01');
    assert.equal(computeCleanupCutoffDate('2026-01-31', 1), '2025-12-01');
    assert.equal(computeCleanupCutoffDate('2026-03-15', 14), '2025-01-01');
    assert.equal(computeCleanupCutoffDate(new Date(2026, 2, 15), 1), '2026-02-01');

    for (const badN of [0, -1, 1.5, NaN, Infinity, '1', null]) {
      assert.throws(() => computeCleanupCutoffDate('2026-03-15', badN));
    }
  });
});

describe('12. Invalid input rejection across date.js, validate.js, and calc.js', () => {
  it('rejects invalid times, calendar dates, non-integer minutes, NaN, Infinity, and wrong types', () => {
    for (const badTime of ['24:00', '08:60', '8:00', '08:00:00', '-01:00', '', null, 480]) {
      assert.equal(parseTimeToMinutes(badTime), null, `expected null for time ${String(badTime)}`);
    }

    for (const badDate of [
      '2026-02-30',
      '2025-02-29',
      '2026-13-01',
      '2026-00-10',
      '2026-04-31',
      '2026-2-5',
      '',
      null,
      20260510,
    ]) {
      assert.equal(parseLocalDate(badDate), null, `expected null for date ${String(badDate)}`);
      assert.equal(isValidDateString(badDate), false);
    }

    for (const badMin of [-1, 1440, 480.5, NaN, Infinity, -Infinity, '480']) {
      assert.throws(() => formatMinutesToTime(badMin));
    }
    assert.throws(() => formatLocalDate(new Date('invalid')));
    assert.throws(() => buildLocalMinuteTimestamp('2026-02-30', '08:00'));
    assert.throws(() => buildLocalMinuteTimestamp('2026-05-11', '24:00'));

    assert.equal(containsInvalidNumber(NaN), true);
    assert.equal(containsInvalidNumber(Infinity), true);
    assert.equal(containsInvalidNumber(-Infinity), true);
    assert.equal(containsInvalidNumber({ a: [1, { b: NaN }] }), true);
    assert.equal(containsInvalidNumber({ a: [1, 'ok', null] }), false);

    assert.equal(validateTimeWindow({ start: '24:00', end: '10:00' }).valid, false);
    assert.equal(validateTimeWindow({ start: '08:60', end: '10:00' }).valid, false);
    assert.equal(validateTimeWindow(null).valid, false);

    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, regularLimitMinutes: 480.5 }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, regularLimitMinutes: NaN }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, regularLimitMinutes: Infinity }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, dayMode: 'weekend' }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, lunchEnabled: 'true' }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...DEFAULT_RULE_SNAPSHOT, lunchStart: '24:00' }).valid,
      false,
    );

    assert.equal(validateRecord({ ...makeRecord(), workDate: '2026-02-30' }).valid, false);
    assert.equal(validateRecord({ ...makeRecord(), workDate: '2025-02-29' }).valid, false);
    assert.equal(validateRecord({ ...makeRecord(), clockIn: '24:00' }).valid, false);
    assert.equal(validateRecord({ ...makeRecord(), clockOut: '08:60' }).valid, false);
    assert.equal(
      validateRecord(makeRecord({ clockInAt: buildLocalMinuteTimestamp('2026-05-11', '08:00') + 1000 }))
        .valid,
      false,
    );
    assert.equal(validateRecord(makeRecord({ clockInAt: NaN })).valid, false);
    assert.equal(validateRecord(makeRecord({ clockInAt: Infinity })).valid, false);
    assert.equal(validateRecord(makeRecord({ scheduledWorkday: 1 })).valid, false);
    assert.equal(validateRecord(makeRecord({ calcVersion: 2 })).valid, false);
    assert.equal(
      validateRecord(makeRecord({ clockIn: null, clockInAt: buildLocalMinuteTimestamp('2026-05-11', '08:00') }))
        .valid,
      false,
    );
    assert.equal(validateDayOverrides({ '2026-02-30': true }).valid, false);
    assert.equal(validateDayOverrides({ '2026-05-11': 'yes' }).valid, false);
    assert.equal(
      validateLocation({ id: 'loc', name: 'A', lat: 95, lng: 120, radius: 100, lastUsedAt: 0 }).valid,
      false,
    );
    assert.equal(
      validateLocation({ id: 'loc', name: 'A', lat: 30, lng: 120, radius: 0, lastUsedAt: 0 }).valid,
      false,
    );

    assert.equal(
      parseAndValidateBackupJson('{"schemaVersion":1,"records":[],"bad":NaN}').valid,
      false,
    );

    const validRule = createRuleSnapshot();
    assert.throws(() => calcWorkHours({ clockIn: '24:00', clockOut: '17:00', ruleSnapshot: validRule }));
    assert.throws(() => calcWorkHours({ clockIn: '08:00', clockOut: '08:60', ruleSnapshot: validRule }));
    assert.throws(() =>
      calcWorkHours({
        clockIn: '08:00',
        clockOut: '17:00',
        ruleSnapshot: { ...DEFAULT_RULE_SNAPSHOT, regularLimitMinutes: 480.5 },
      }),
    );
    assert.throws(() =>
      calcWorkHours({
        clockIn: '08:00',
        clockOut: '17:00',
        ruleSnapshot: { ...DEFAULT_RULE_SNAPSHOT, regularLimitMinutes: NaN },
      }),
    );
    assert.throws(() => formatMinutesToHours(480.5));
    assert.throws(() => formatMinutesToHours(NaN));
    assert.throws(() => formatMinutesToHours(Infinity));
    assert.throws(() => formatMinutesToHours(-1));
    assert.throws(() => assertValid({ valid: false, errors: ['bad input'] }, 'Test'));
  });
});

describe('13. State machine (noWork & manualMissing) and active shift conflict detection', () => {
  it('keeps a deferred first clock-out through reload and closes only the latest segment', () => {
    const workDate = '2026-05-11';
    const now = buildLocalMinuteTimestamp(workDate, '18:00');
    const first = { id: 'seg_1', clockIn: '08:00', clockOut: null, deferredOut: true };
    const second = { id: 'seg_2', clockIn: '14:00', clockOut: null };
    const record = normalizeRecordOnSave(makeRecord({ workDate, segments: [first, second] }));
    const loaded = migrateRecordToV2(record);
    assert.equal(deriveRecordStatus(loaded, now), RECORD_STATUS.ACTIVE);
    const closed = normalizeRecordOnSave({ ...loaded, segments: [
      loaded.segments[0], { ...second, clockOut: '18:00' },
    ] });
    assert.equal(closed.segments[0].clockOut, null);
    assert.equal(deriveRecordStatus(closed, now), RECORD_STATUS.MISSING);
    const fixed = normalizeRecordOnSave({ ...closed, segments: [
      { ...first, clockOut: '12:00' }, closed.segments[1],
    ] });
    assert.equal(fixed.segments[0].deferredOut, undefined);
    assert.equal(deriveRecordStatus(fixed, now), RECORD_STATUS.COMPLETE);
  });

  it('requires explicit deferral and rejects reversed starts and overlapping repairs', () => {
    const first = { clockIn: '08:00', clockOut: null };
    const second = { clockIn: '14:00', clockOut: null };
    assert.equal(resolveSegmentTimeline([first, second]).valid, false);
    first.deferredOut = true;
    assert.equal(resolveSegmentTimeline([first, { ...second, clockIn: '07:00' }]).valid, false);
    assert.equal(resolveSegmentTimeline([{ ...first, clockOut: '15:00' }, second]).valid, false);
  });

  it('enforces exact 24h boundary [0, 86400000) for active vs missing', () => {
    const t0 = buildLocalMinuteTimestamp('2026-05-11', '08:00');
    const rec = makeRecord({
      workDate: '2026-05-11',
      clockIn: '08:00',
      clockInAt: t0,
      clockOut: null,
      clockOutAt: null,
    });

    assert.equal(deriveRecordStatus(rec, t0), RECORD_STATUS.ACTIVE);
    assert.equal(deriveRecordStatus(rec, t0 + MS_PER_DAY - 1), RECORD_STATUS.ACTIVE);
    assert.equal(deriveRecordStatus(rec, t0 + MS_PER_DAY), RECORD_STATUS.MISSING);
    assert.equal(deriveRecordStatus(rec, t0 + MS_PER_DAY + 1), RECORD_STATUS.MISSING);
    assert.equal(deriveRecordStatus(rec, t0 - 1), RECORD_STATUS.MISSING);
  });

  it('handles manualMissing and noWork states, 0-minute aggregation, calendar display, and auto-clear on completion', () => {
    const t0 = buildLocalMinuteTimestamp('2026-05-11', '08:00');
    const nowWithin24h = t0 + 2 * 60 * MS_PER_MINUTE;

    const manualMissRec = makeRecord({
      workDate: '2026-05-11',
      clockIn: '08:00',
      clockInAt: t0,
      clockOut: null,
      clockOutAt: null,
      manualMissing: true,
      noWork: false,
    });
    assert.equal(deriveRecordStatus(manualMissRec, nowWithin24h), RECORD_STATUS.MISSING);
    assert.deepEqual(
      getCalendarDayDisplay(manualMissRec, { nowMs: nowWithin24h, scheduledWorkday: true }),
      { status: RECORD_STATUS.MISSING, badge: '缺', color: 'red', minutes: 0 },
    );

    const noWorkRec = makeRecord({
      workDate: '2026-05-12',
      clockIn: '08:00',
      clockInAt: buildLocalMinuteTimestamp('2026-05-12', '08:00'),
      clockOut: null,
      clockOutAt: null,
      manualMissing: false,
      noWork: true,
    });
    const nowDay2 = buildLocalMinuteTimestamp('2026-05-12', '10:00');
    assert.equal(deriveRecordStatus(noWorkRec, nowDay2), RECORD_STATUS.NO_WORK);
    assert.deepEqual(
      getCalendarDayDisplay(noWorkRec, { nowMs: nowDay2, scheduledWorkday: true }),
      { status: RECORD_STATUS.NO_WORK, badge: '空', color: 'slate', minutes: 0 },
    );

    const summary = summarizeWorkRecords([manualMissRec, noWorkRec], nowDay2);
    assert.equal(summary.totalMinutes, 0);
    assert.equal(summary.regularMinutes, 0);
    assert.equal(summary.overtimeMinutes, 0);
    assert.equal(summary.completeDays, 0);
    assert.equal(summary.missingDays, 1);
    assert.equal(summary.noWorkDays, 1);
    assert.equal(summary.activeDays, 0);

    const fixedFromMissing = applyTimeEdit(manualMissRec, { clockOut: '17:00' }, nowWithin24h);
    assert.equal(fixedFromMissing.record.manualMissing, false);
    assert.equal(fixedFromMissing.record.noWork, false);
    assert.equal(fixedFromMissing.status, RECORD_STATUS.COMPLETE);
    assert.equal(fixedFromMissing.calc.totalMinutes, 480);

    const fixedFromNoWork = applyTimeEdit(noWorkRec, { clockOut: '17:00' }, nowDay2);
    assert.equal(fixedFromNoWork.record.manualMissing, false);
    assert.equal(fixedFromNoWork.record.noWork, false);
    assert.equal(fixedFromNoWork.status, RECORD_STATUS.COMPLETE);
    assert.equal(fixedFromNoWork.calc.totalMinutes, 480);

    const normalizedBothFlags = normalizeRecordOnSave(
      makeRecord({
        clockIn: '08:00',
        clockOut: '17:00',
        manualMissing: true,
        noWork: true,
      }),
    );
    assert.equal(normalizedBothFlags.manualMissing, false);
    assert.equal(normalizedBothFlags.noWork, false);
    assert.equal(deriveRecordStatus(normalizedBothFlags, nowDay2), RECORD_STATUS.COMPLETE);

    assert.deepEqual(
      getCalendarDayDisplay(null, { nowMs: nowDay2, scheduledWorkday: false }),
      { status: null, badge: '休', color: 'rest', minutes: 0 },
    );
    assert.deepEqual(
      getCalendarDayDisplay(fixedFromMissing.record, { nowMs: nowWithin24h, scheduledWorkday: true }),
      { status: RECORD_STATUS.COMPLETE, badge: '班', color: 'green', minutes: 480 },
    );
    const otRecord = makeRecord({ clockIn: '08:00', clockOut: '18:00' });
    assert.deepEqual(
      getCalendarDayDisplay(otRecord, { nowMs: nowWithin24h, scheduledWorkday: true }),
      { status: RECORD_STATUS.COMPLETE, badge: '加', color: 'yellow', minutes: 540 },
    );
  });

  it('detects 2 concurrent active shifts without auto-closing either and computes non-mutating active preview', () => {
    const shiftA = makeRecord({
      workDate: '2026-05-10',
      clockIn: '20:00',
      clockOut: null,
      clockOutAt: null,
    });
    const shiftB = makeRecord({
      workDate: '2026-05-11',
      clockIn: '08:00',
      clockOut: null,
      clockOutAt: null,
    });
    const nowMs = buildLocalMinuteTimestamp('2026-05-11', '10:30');

    const scan = scanActiveShifts([shiftB, shiftA], nowMs);
    assert.equal(scan.hasConflict, true);
    assert.equal(scan.activeCount, 2);
    assert.equal(scan.activeRecords.length, 2);
    assert.equal(scan.activeRecords[0].workDate, '2026-05-10');
    assert.equal(scan.activeRecords[1].workDate, '2026-05-11');
    assert.equal(shiftA.clockOut, null, 'active shift A must NOT be auto-closed');
    assert.equal(shiftB.clockOut, null, 'active shift B must NOT be auto-closed');
    assert.equal(shiftA.manualMissing, false);
    assert.equal(shiftB.manualMissing, false);

    const preview = getActivePreviewCalc(shiftB, nowMs);
    assert.ok(preview);
    assert.equal(preview.totalMinutes, 150);
    assert.equal(shiftB.clockOut, null, 'preview must not mutate record.clockOut');
    assert.equal(shiftB.clockOutAt, null);

    assert.deepEqual(
      getCalendarDayDisplay(shiftB, { nowMs, scheduledWorkday: true }),
      { status: RECORD_STATUS.ACTIVE, badge: '班', color: 'green', minutes: 0 },
    );
  });
});

describe('14. Edit time linkage (applyTimeEdit)', () => {
  it('keeps stored workDate unchanged when editing clockIn and generates minute-zeroed clockInAt / next-day clockOutAt', () => {
    const initial = normalizeRecordOnSave(
      makeRecord({
        workDate: '2026-05-11',
        clockIn: '08:00',
        clockOut: '17:00',
      }),
    );
    const nowMs = buildLocalMinuteTimestamp('2026-05-12', '09:00');

    const editedIn = applyTimeEdit(initial, { clockIn: '09:15' }, nowMs);
    assert.equal(editedIn.record.workDate, '2026-05-11');
    assert.equal(editedIn.record.clockIn, '09:15');
    assert.equal(editedIn.record.clockInAt, buildLocalMinuteTimestamp('2026-05-11', '09:15'));
    assert.equal(isMinuteAlignedTimestamp(editedIn.record.clockInAt), true);
    assert.equal(new Date(editedIn.record.clockInAt).getSeconds(), 0);
    assert.equal(new Date(editedIn.record.clockInAt).getMilliseconds(), 0);
    assert.equal(editedIn.status, RECORD_STATUS.COMPLETE);
    assert.equal(editedIn.calc.totalMinutes, 405);

    const editedOutCrossMidnight = applyTimeEdit(editedIn.record, { clockOut: '02:30' }, nowMs);
    assert.equal(editedOutCrossMidnight.record.workDate, '2026-05-11');
    assert.equal(editedOutCrossMidnight.record.clockOut, '02:30');
    assert.equal(
      editedOutCrossMidnight.record.clockOutAt,
      buildLocalMinuteTimestamp('2026-05-12', '02:30'),
    );
    assert.equal(isMinuteAlignedTimestamp(editedOutCrossMidnight.record.clockOutAt), true);
    assert.equal(new Date(editedOutCrossMidnight.record.clockOutAt).getSeconds(), 0);
    assert.equal(new Date(editedOutCrossMidnight.record.clockOutAt).getMilliseconds(), 0);
    assert.equal(editedOutCrossMidnight.status, RECORD_STATUS.COMPLETE);
    assert.equal(editedOutCrossMidnight.calc.isCrossMidnight, true);
    assert.equal(editedOutCrossMidnight.calc.totalMinutes, 975);

    assert.throws(() => applyTimeEdit(initial, { workDate: '2026-05-12' }, nowMs));

    const switchedNoWork = applyTimeEdit(initial, { noWork: true }, nowMs);
    assert.equal(switchedNoWork.record.noWork, true);
    assert.equal(switchedNoWork.record.clockOut, null);
    assert.equal(switchedNoWork.record.clockOutAt, null);
    assert.equal(switchedNoWork.record.manualMissing, false);
    assert.equal(switchedNoWork.status, RECORD_STATUS.NO_WORK);
    assert.equal(switchedNoWork.calc, null);
  });

  it('bidirectionally recalculates clockOutAt when editing clockIn on a complete shift (same-day -> cross-midnight -> same-day)', () => {
    const rec = normalizeRecordOnSave(
      makeRecord({
        workDate: '2026-05-11',
        clockIn: '08:00',
        clockOut: '17:00',
      }),
    );
    assert.equal(rec.clockInAt, buildLocalMinuteTimestamp('2026-05-11', '08:00'));
    assert.equal(rec.clockOutAt, buildLocalMinuteTimestamp('2026-05-11', '17:00'));

    const nowMs = buildLocalMinuteTimestamp('2026-05-13', '09:00');

    // Moving clockIn past clockOut ('20:00' > '17:00') automatically pushes clockOutAt to next day
    const toCross = applyTimeEdit(rec, { clockIn: '20:00' }, nowMs);
    assert.equal(toCross.record.workDate, '2026-05-11');
    assert.equal(toCross.record.clockIn, '20:00');
    assert.equal(toCross.record.clockOut, '17:00');
    assert.equal(toCross.record.clockInAt, buildLocalMinuteTimestamp('2026-05-11', '20:00'));
    assert.equal(toCross.record.clockOutAt, buildLocalMinuteTimestamp('2026-05-12', '17:00'));
    assert.equal(isMinuteAlignedTimestamp(toCross.record.clockInAt), true);
    assert.equal(isMinuteAlignedTimestamp(toCross.record.clockOutAt), true);
    assert.equal(new Date(toCross.record.clockInAt).getSeconds(), 0);
    assert.equal(new Date(toCross.record.clockInAt).getMilliseconds(), 0);
    assert.equal(new Date(toCross.record.clockOutAt).getSeconds(), 0);
    assert.equal(new Date(toCross.record.clockOutAt).getMilliseconds(), 0);
    assert.equal(toCross.status, RECORD_STATUS.COMPLETE);
    assert.equal(toCross.calc.isCrossMidnight, true);

    // Moving clockIn back <= clockOut ('09:00' <= '17:00') automatically pulls clockOutAt back to same day
    const backToSameDay = applyTimeEdit(toCross.record, { clockIn: '09:00' }, nowMs);
    assert.equal(backToSameDay.record.workDate, '2026-05-11');
    assert.equal(backToSameDay.record.clockIn, '09:00');
    assert.equal(backToSameDay.record.clockOut, '17:00');
    assert.equal(backToSameDay.record.clockInAt, buildLocalMinuteTimestamp('2026-05-11', '09:00'));
    assert.equal(backToSameDay.record.clockOutAt, buildLocalMinuteTimestamp('2026-05-11', '17:00'));
    assert.equal(isMinuteAlignedTimestamp(backToSameDay.record.clockInAt), true);
    assert.equal(isMinuteAlignedTimestamp(backToSameDay.record.clockOutAt), true);
    assert.equal(new Date(backToSameDay.record.clockInAt).getSeconds(), 0);
    assert.equal(new Date(backToSameDay.record.clockInAt).getMilliseconds(), 0);
    assert.equal(new Date(backToSameDay.record.clockOutAt).getSeconds(), 0);
    assert.equal(new Date(backToSameDay.record.clockOutAt).getMilliseconds(), 0);
    assert.equal(backToSameDay.status, RECORD_STATUS.COMPLETE);
    assert.equal(backToSameDay.calc.isCrossMidnight, false);
  });
});

describe('15. Batch import auto-grouping, pairing, lunch preset, overnight suggestion, conflicts, and pending items', () => {
  it('groups cross-day photos, pairs 2 and 3 photos, recalculates single-day lunch preset, suggests and merges overnight, handles existing records & pending items', () => {
    const existingByDate = {
      '2026-05-13': makeRecord({ workDate: '2026-05-13', clockIn: '08:00', clockOut: '17:00' }),
    };

    const items = [
      // 2026-05-11: 2 photos -> clock_in + clock_out
      { id: 'p1', fileName: 'a1.jpg', workDate: '2026-05-11', time: '17:00' },
      { id: 'p2', fileName: 'a2.jpg', workDate: '2026-05-11', time: '08:00' },
      // 2026-05-12: 3 photos -> earliest clock_in, middle attachment, latest clock_out
      { id: 'p3', fileName: 'b1.jpg', workDate: '2026-05-12', time: '12:15' },
      { id: 'p4', fileName: 'b2.jpg', workDate: '2026-05-12', time: '08:00' },
      { id: 'p5', fileName: 'b3.jpg', workDate: '2026-05-12', time: '17:30' },
      // 2026-05-13: existing main shift -> default append_attachments
      { id: 'p6', fileName: 'c1.jpg', workDate: '2026-05-13', time: '08:05' },
      // 2026-05-14 evening (>= 18:00) + 2026-05-15 early morning (<= 08:00) -> suspected overnight
      { id: 'p7', fileName: 'd1.jpg', workDate: '2026-05-14', time: '20:00' },
      { id: 'p8', fileName: 'e1.jpg', workDate: '2026-05-15', time: '02:00' },
      // Pending items: missing date, missing time, conflict
      { id: 'u1', fileName: 'u1.jpg', workDate: null, time: '09:00', dateCandidates: ['2026-05-11'] },
      { id: 'u2', fileName: 'u2.jpg', workDate: '2026-05-11', time: null, timeCandidates: [] },
      { id: 'u3', fileName: 'u3.jpg', workDate: '2026-05-11', time: '10:00', hasConflict: true },
    ];

    const plan = buildBatchImportPlan(items, { existingByDate });

    // Cross-day grouping sorted ascending
    assert.deepEqual(
      plan.dayGroups.map((g) => g.workDate),
      ['2026-05-11', '2026-05-12', '2026-05-13', '2026-05-14', '2026-05-15'],
    );

    // 2 photos on 2026-05-11 -> clock_in + clock_out
    const g11 = plan.dayGroups.find((g) => g.workDate === '2026-05-11');
    assert.deepEqual(
      g11.items.map((i) => [i.id, i.role]),
      [
        ['p2', ITEM_ROLES.CLOCK_IN],
        ['p1', ITEM_ROLES.CLOCK_OUT],
      ],
    );
    assert.equal(g11.previewCalc.totalMinutes, 480);
    assert.equal(g11.lunchPreset, '1h');
    assert.equal(g11.conflictPolicy, CONFLICT_POLICIES.CREATE);

    // 3 photos on 2026-05-12 -> earliest clock_in, middle attachment, latest clock_out
    const g12 = plan.dayGroups.find((g) => g.workDate === '2026-05-12');
    assert.deepEqual(
      g12.items.map((i) => [i.id, i.role]),
      [
        ['p4', ITEM_ROLES.CLOCK_IN],
        ['p3', ITEM_ROLES.ATTACHMENT],
        ['p5', ITEM_ROLES.CLOCK_OUT],
      ],
    );
    assert.equal(g12.previewCalc.totalMinutes, 510);

    // Per-day lunch preset switch recalculates ONLY that day
    const plan2h = setBatchDayLunchPreset(plan, '2026-05-11', '2h');
    assert.equal(
      plan.dayGroups.find((g) => g.workDate === '2026-05-11').previewCalc.totalMinutes,
      480,
      'original plan must remain immutable',
    );
    assert.equal(plan2h.dayGroups.find((g) => g.workDate === '2026-05-11').lunchPreset, '2h');
    assert.equal(
      plan2h.dayGroups.find((g) => g.workDate === '2026-05-11').previewCalc.totalMinutes,
      420,
    );
    assert.equal(plan2h.dayGroups.find((g) => g.workDate === '2026-05-12').lunchPreset, '1h');
    assert.equal(
      plan2h.dayGroups.find((g) => g.workDate === '2026-05-12').previewCalc.totalMinutes,
      510,
    );

    const planNone = setBatchDayLunchPreset(plan2h, '2026-05-11', 'none');
    assert.equal(planNone.dayGroups.find((g) => g.workDate === '2026-05-11').lunchPreset, 'none');
    assert.equal(
      planNone.dayGroups.find((g) => g.workDate === '2026-05-11').previewCalc.totalMinutes,
      540,
    );

    // Manual role switching demotes previous holder to attachment
    const roleChanged = setBatchItemRole(plan, '2026-05-12', 'p3', ITEM_ROLES.CLOCK_OUT);
    const g12Changed = roleChanged.dayGroups.find((g) => g.workDate === '2026-05-12');
    assert.equal(g12Changed.items.find((i) => i.id === 'p3').role, ITEM_ROLES.CLOCK_OUT);
    assert.equal(g12Changed.items.find((i) => i.id === 'p5').role, ITEM_ROLES.ATTACHMENT);
    assert.equal(g12Changed.previewCalc.totalMinutes, 240);

    // Existing main shift defaults to append_attachments and can switch to overwrite / skip
    const g13 = plan.dayGroups.find((g) => g.workDate === '2026-05-13');
    assert.equal(g13.hasExistingRecord, true);
    assert.equal(g13.conflictPolicy, CONFLICT_POLICIES.APPEND_ATTACHMENTS);
    const planOverwrite = setBatchDayConflictPolicy(plan, '2026-05-13', CONFLICT_POLICIES.OVERWRITE);
    assert.equal(
      planOverwrite.dayGroups.find((g) => g.workDate === '2026-05-13').conflictPolicy,
      CONFLICT_POLICIES.OVERWRITE,
    );
    const planSkip = setBatchDayConflictPolicy(planOverwrite, '2026-05-13', CONFLICT_POLICIES.SKIP);
    assert.equal(
      planSkip.dayGroups.find((g) => g.workDate === '2026-05-13').conflictPolicy,
      CONFLICT_POLICIES.SKIP,
    );

    // Suspected overnight suggestion on 2026-05-15 (NOT silently merged)
    const g14 = plan.dayGroups.find((g) => g.workDate === '2026-05-14');
    const g15 = plan.dayGroups.find((g) => g.workDate === '2026-05-15');
    assert.equal(g14.items.length, 1);
    assert.equal(g14.previewCalc, null);
    assert.ok(g15.overnightSuggestion, 'next-day card must show overnight suggestion');
    assert.equal(g15.overnightSuggestion.targetDate, '2026-05-14');
    assert.equal(g15.overnightSuggestion.itemId, 'p8');
    assert.equal(g15.overnightSuggestion.itemTime, '02:00');

    // Explicit applyOvernightMerge merges cleanly and calculates cross-midnight hours
    const mergedPlan = applyOvernightMerge(plan, '2026-05-15', 'p8', '2026-05-14');
    assert.equal(mergedPlan.dayGroups.find((g) => g.workDate === '2026-05-15'), undefined);
    const g14Merged = mergedPlan.dayGroups.find((g) => g.workDate === '2026-05-14');
    const mergedOutItem = g14Merged.items.find((i) => i.id === 'p8');
    assert.equal(mergedOutItem.role, ITEM_ROLES.CLOCK_OUT);
    assert.equal(mergedOutItem.isOvernightMerged, true);
    assert.equal(g14Merged.previewCalc.totalMinutes, 360);
    assert.equal(g14Merged.previewCalc.isCrossMidnight, true);

    // Pending items partitioning & resolving as attachment even without time
    assert.equal(plan.pendingItems.length, 3);
    assert.equal(plan.pendingItems.find((i) => i.id === 'u1').pendingReason, 'missing_date');
    assert.equal(plan.pendingItems.find((i) => i.id === 'u2').pendingReason, 'missing_time');
    assert.equal(plan.pendingItems.find((i) => i.id === 'u3').pendingReason, 'conflict');

    const resolvedAttach = resolvePendingBatchItem(plan, 'u2', {
      workDate: '2026-05-11',
      time: null,
      asAttachment: true,
    });
    assert.equal(resolvedAttach.pendingItems.find((i) => i.id === 'u2'), undefined);
    const g11WithAttach = resolvedAttach.dayGroups.find((g) => g.workDate === '2026-05-11');
    const attachedU2 = g11WithAttach.items.find((i) => i.id === 'u2');
    assert.ok(attachedU2);
    assert.equal(attachedU2.role, ITEM_ROLES.ATTACHMENT);
    assert.equal(g11WithAttach.previewCalc.totalMinutes, 480);

    const resolvedNormal = resolvePendingBatchItem(resolvedAttach, 'u1', {
      workDate: '2026-05-16',
      time: '09:00',
      asAttachment: false,
    });
    assert.equal(resolvedNormal.pendingItems.find((i) => i.id === 'u1'), undefined);
    assert.ok(resolvedNormal.dayGroups.find((g) => g.workDate === '2026-05-16'));
  });

  it('suggests and merges early-morning photo into an unclosed late-evening record from existingByDate', () => {
    const existingByDate = {
      '2026-05-14': makeRecord({
        workDate: '2026-05-14',
        clockIn: '20:00',
        clockOut: null,
        clockOutAt: null,
      }),
    };
    const plan = buildBatchImportPlan(
      [{ id: 'm1', fileName: 'early.jpg', workDate: '2026-05-15', time: '02:00' }],
      { existingByDate },
    );

    const g15 = plan.dayGroups.find((g) => g.workDate === '2026-05-15');
    assert.ok(g15.overnightSuggestion);
    assert.equal(g15.overnightSuggestion.targetDate, '2026-05-14');
    assert.equal(g15.overnightSuggestion.itemId, 'm1');

    const merged = applyOvernightMerge(plan, '2026-05-15', 'm1', '2026-05-14');
    assert.equal(merged.dayGroups.find((g) => g.workDate === '2026-05-15'), undefined);
    const g14 = merged.dayGroups.find((g) => g.workDate === '2026-05-14');
    assert.ok(g14);
    assert.equal(g14.hasExistingRecord, true);
    assert.equal(g14.items[0].role, ITEM_ROLES.CLOCK_OUT);
    assert.equal(g14.items[0].isOvernightMerged, true);
    assert.equal(g14.previewCalc.totalMinutes, 360);
    assert.equal(g14.previewCalc.isCrossMidnight, true);
  });
});

describe('16. JSON overwrite restore validation and atomic rollback safety', () => {
  it('rejects unknown/higher schemaVersion, invalid records, NaN, and duplicate workDate while keeping currentStore untouched', () => {
    const existingStore = {
      schemaVersion: SCHEMA_VERSION,
      records: [makeRecord({ workDate: '2026-05-11', note: 'keep-me' })],
      dayOverrides: { '2026-05-01': false },
      locations: [
        {
          id: 'loc-1',
          name: '东区工地',
          lat: 31.2304,
          lng: 121.4737,
          radius: 300,
          lastUsedAt: buildLocalMinuteTimestamp('2026-05-11', '08:00'),
        },
      ],
      settings: { defaultRuleSnapshot: createRuleSnapshot() },
    };
    const snapshotBefore = structuredClone(existingStore);

    for (const badVersion of [SCHEMA_VERSION + 1, 99, 0, -1, '1', 1.5, null, undefined]) {
      const payload = { schemaVersion: badVersion, records: [] };
      const v = validateBackupPayload(payload);
      assert.equal(v.valid, false, `expected schemaVersion ${String(badVersion)} to fail`);
      const res = atomicReplaceStoreFromBackup(existingStore, payload);
      assert.equal(res.ok, false);
      assert.equal(res.store, existingStore);
    }

    // Invalid record inside otherwise valid package
    const badRecordPackage = {
      schemaVersion: 1,
      records: [
        makeRecord({ workDate: '2026-05-11' }),
        makeRecord({ workDate: '2026-02-30', clockInAt: 0, clockOutAt: 60000 }),
      ],
    };
    const resBadRec = atomicReplaceStoreFromBackup(existingStore, badRecordPackage);
    assert.equal(resBadRec.ok, false);
    assert.equal(resBadRec.store, existingStore);

    // NaN in JSON text and in object
    const resNanJson = atomicReplaceStoreFromBackup(
      existingStore,
      '{"schemaVersion":1,"records":[{"workDate":"2026-05-11","clockInAt":NaN}]}',
    );
    assert.equal(resNanJson.ok, false);
    assert.equal(resNanJson.store, existingStore);

    const resNanObj = atomicReplaceStoreFromBackup(existingStore, {
      schemaVersion: 1,
      records: [makeRecord({ workDate: '2026-05-11', clockInAt: NaN })],
    });
    assert.equal(resNanObj.ok, false);
    assert.equal(resNanObj.store, existingStore);

    // Duplicate workDate
    const dupPackage = {
      schemaVersion: 1,
      records: [
        makeRecord({ workDate: '2026-05-11', clockIn: '08:00', clockOut: '17:00' }),
        makeRecord({ workDate: '2026-05-11', clockIn: '09:00', clockOut: '18:00' }),
      ],
    };
    const resDup = atomicReplaceStoreFromBackup(existingStore, dupPackage);
    assert.equal(resDup.ok, false);
    assert.equal(resDup.store, existingStore);

    assert.deepEqual(existingStore, snapshotBefore, 'currentStore must remain completely unchanged');

    // Valid backup succeeds and returns deep-cloned next store
    const validBackup = {
      schemaVersion: 1,
      records: [
        makeRecord({ workDate: '2026-05-12', clockIn: '08:00', clockOut: '17:00', note: 'restored' }),
      ],
      dayOverrides: { '2026-05-09': true },
      locations: existingStore.locations,
      settings: {
        defaultRuleSnapshot: createRuleSnapshot(),
        remindBeforeMinutes: 15,
        defaultClockIn: '08:00',
        defaultClockOut: '17:00',
      },
    };
    const resOk = atomicReplaceStoreFromBackup(existingStore, JSON.stringify(validBackup));
    assert.equal(resOk.ok, true);
    assert.deepEqual(resOk.errors, []);
    assert.equal(resOk.store.records.length, 1);
    assert.equal(resOk.store.records[0].workDate, '2026-05-12');
    assert.deepEqual(existingStore, snapshotBefore, 'original store still untouched after valid replace');
  });
});

describe('17. CSV format, headers, RFC 4180 escaping, formula injection protection, and exact columns', () => {
  it('exports UTF-8 BOM + CRLF CSV with 15 exact headers, RFC 4180 quoting, formula sanitization, and all attendance states', () => {
    const nowMs = buildLocalMinuteTimestamp('2026-05-16', '10:00');
    const records = [
      // Normal complete with 20 min OT to verify independent rounding: 500 min -> 8.33h, 480 -> 8.00h, 20 -> 0.33h
      makeRecord({
        workDate: '2026-05-11',
        clockIn: '08:00',
        clockOut: '17:20',
        workerName: '=SUM(A1:A2)',
        locationName: 'A区, "二号门"',
        note: '+1+1',
      }),
      // Early leave (提前下班) with '-' and '@' formula prefixes
      makeRecord({
        workDate: '2026-05-12',
        clockIn: '08:00',
        clockOut: '16:00',
        workerName: '-cmd',
        locationName: '@evil',
        note: '普通备注,带逗号',
      }),
      // No work (到场没活) with tab & CR prefixes
      makeRecord({
        workDate: '2026-05-13',
        clockIn: '08:00',
        clockOut: null,
        clockOutAt: null,
        noWork: true,
        workerName: '\tTAB_INJECT',
        locationName: '工地B',
        note: '\rCR_INJECT',
      }),
      // Missing (缺卡)
      makeRecord({
        workDate: '2026-05-14',
        clockIn: '08:00',
        clockOut: null,
        clockOutAt: null,
        manualMissing: true,
        workerName: '张三',
        locationName: '工地C',
        note: '忘打下班卡',
      }),
      // Active (进行中)
      makeRecord({
        workDate: '2026-05-16',
        clockIn: '08:00',
        clockOut: null,
        clockOutAt: null,
        workerName: '李四',
        locationName: '工地D',
        note: '',
      }),
    ];

    assert.equal(CSV_HEADERS.length, 15);
    assert.ok(CSV_PRECISION_NOTE.includes('分钟'));

    // Direct helper checks for all 6 dangerous formula prefixes
    for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
      const sanitized = sanitizeCsvFormula(`${prefix}PAYLOAD`);
      assert.equal(sanitized, `'${prefix}PAYLOAD`, `prefix ${JSON.stringify(prefix)} must be neutralized`);
    }
    assert.equal(escapeCsvField('a,"b"', { protectFormula: true }), '"a,""b"""');

    const csv = exportRecordsToCsv(records, { nowMs });

    // UTF-8 BOM
    assert.equal(csv.startsWith('\uFEFF'), true);

    // Verify RFC 4180 parse roundtrip and strict CRLF line separators (excluding quoted embedded \r from note)
    const parsedRows = parseRfc4180Csv(csv);
    assert.equal(parsedRows.length, 6, '1 header + 5 data rows');

    const expectedHeaders = [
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
    ];
    assert.deepEqual(parsedRows[0], expectedHeaders);

    // Check CRLF on a clean CSV without embedded \r in notes
    const cleanCsv = exportRecordsToCsv([records[0], records[1], records[3]], { nowMs });
    assert.equal(cleanCsv.includes('\r\n'), true);
    assert.equal(cleanCsv.replace(/\r\n/g, '').includes('\n'), false, 'zero bare LF allowed');
    assert.equal(cleanCsv.replace(/\r\n/g, '').includes('\r'), false, 'zero bare CR allowed');

    // Row 1: 2026-05-11 正常出勤 + formula protection + RFC 4180 quotes/commas + minutes/hours
    const row1 = parsedRows[1];
    assert.equal(row1[0], '2026-05-11');
    assert.equal(row1[2], '正常出勤');
    assert.equal(row1[3], "'=SUM(A1:A2)");
    assert.equal(row1[4], '08:00');
    assert.equal(row1[5], '17:20');
    assert.equal(row1[6], '60');
    assert.equal(row1[7], 'A区, "二号门"');
    assert.equal(row1[8], '500');
    assert.equal(row1[9], '480');
    assert.equal(row1[10], '20');
    assert.equal(row1[11], '8.33');
    assert.equal(row1[12], '8.00');
    assert.equal(row1[13], '0.33');
    assert.equal(row1[14], "'+1+1");

    // Row 2: 2026-05-12 提前下班 + '-' and '@' protection
    const row2 = parsedRows[2];
    assert.equal(row2[0], '2026-05-12');
    assert.equal(row2[2], '提前下班');
    assert.equal(row2[3], "'-cmd");
    assert.equal(row2[7], "'@evil");
    assert.equal(row2[8], '420');
    assert.equal(row2[11], '7.00');

    // Row 3: 2026-05-13 到场没活 + \t and \r protection
    const row3 = parsedRows[3];
    assert.equal(row3[0], '2026-05-13');
    assert.equal(row3[2], '到场没活');
    assert.equal(row3[3], "'\tTAB_INJECT");
    assert.equal(row3[8], '0');
    assert.equal(row3[9], '0');
    assert.equal(row3[10], '0');
    assert.equal(row3[11], '0.00');
    assert.equal(row3[14], "'\rCR_INJECT");

    // Row 4: 2026-05-14 缺卡
    const row4 = parsedRows[4];
    assert.equal(row4[0], '2026-05-14');
    assert.equal(row4[2], '缺卡');
    assert.equal(row4[8], '0');

    // Row 5: 2026-05-16 进行中
    const row5 = parsedRows[5];
    assert.equal(row5[0], '2026-05-16');
    assert.equal(row5[2], '进行中');
    assert.equal(row5[8], '0');
  });
});

describe('18. Clock-in early clamp & clock-out rounding rules (clampEarlyClockIn / clockOutRounding)', () => {
  it('clamps early clock-in to standardWorkStart when enabled, preserves exact start when disabled, and never returns negative minutes', () => {
    const clampedRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      clampEarlyClockIn: true,
      clockOutRounding: 'none',
    });
    const unclampedRule = createRuleSnapshot(clampedRule, {
      clampEarlyClockIn: false,
    });

    // 07:42 -> 17:00 with clampEarlyClockIn: true counts from 08:00 (8h = 480m)
    const clamped = calcWorkHours({ clockIn: '07:42', clockOut: '17:00', ruleSnapshot: clampedRule });
    assert.equal(clamped.totalMinutes, 480);
    assert.equal(clamped.regularMinutes, 480);
    assert.equal(clamped.overtimeMinutes, 0);

    // 07:42 -> 17:00 with clampEarlyClockIn: false counts exact 07:42..17:00 minus 1h lunch = 498m
    const unclamped = calcWorkHours({ clockIn: '07:42', clockOut: '17:00', ruleSnapshot: unclampedRule });
    assert.equal(unclamped.totalMinutes, 498);

    // Clock-out BEFORE standardWorkStart (07:10 -> 07:50) yields 0 minutes, NEVER negative
    const beforeStart = calcWorkHours({ clockIn: '07:10', clockOut: '07:50', ruleSnapshot: clampedRule });
    assert.equal(beforeStart.totalMinutes, 0);
    assert.equal(beforeStart.regularMinutes, 0);
    assert.equal(beforeStart.overtimeMinutes, 0);
    assert.equal(beforeStart.isZeroDuration, true);
  });

  it('rounds clock-out strictly in integer minutes for half_hour (14/15, 44/45) and one_hour (29/30) boundaries', () => {
    const halfRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      clockOutRounding: 'half_hour',
    });
    const hourRule = createRuleSnapshot(halfRule, {
      clockOutRounding: 'one_hour',
    });

    // half_hour: 17:14 -> 17:00 (480m), 17:15 -> 17:30 (510m), 17:44 -> 17:30 (510m), 17:45 -> 18:00 (540m)
    assert.equal(roundClockOutMinutes(17 * 60 + 14, 'half_hour'), 17 * 60);
    assert.equal(roundClockOutMinutes(17 * 60 + 15, 'half_hour'), 17 * 60 + 30);
    assert.equal(roundClockOutMinutes(17 * 60 + 44, 'half_hour'), 17 * 60 + 30);
    assert.equal(roundClockOutMinutes(17 * 60 + 45, 'half_hour'), 18 * 60);

    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:14', ruleSnapshot: halfRule }).totalMinutes, 480);
    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:15', ruleSnapshot: halfRule }).totalMinutes, 510);
    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:44', ruleSnapshot: halfRule }).totalMinutes, 510);
    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:45', ruleSnapshot: halfRule }).totalMinutes, 540);

    // one_hour: 17:29 -> 17:00 (480m), 17:30 -> 18:00 (540m)
    assert.equal(roundClockOutMinutes(17 * 60 + 29, 'one_hour'), 17 * 60);
    assert.equal(roundClockOutMinutes(17 * 60 + 30, 'one_hour'), 18 * 60);

    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:29', ruleSnapshot: hourRule }).totalMinutes, 480);
    assert.equal(calcWorkHours({ clockIn: '08:00', clockOut: '17:30', ruleSnapshot: hourRule }).totalMinutes, 540);
  });

  it('supports overnight shifts (outMin >= 1440), multi-segment non-double-counting, and backward-compatible legacy snapshots', () => {
    const overnightHalfRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      lunchEnabled: false,
      clockOutRounding: 'half_hour',
    });
    const overnightHourRule = createRuleSnapshot(overnightHalfRule, {
      clockOutRounding: 'one_hour',
    });

    // Overnight 22:00 -> 06:14 (next day 1814m -> rounds down to 1800m = 06:00 -> 480m)
    assert.equal(
      calcWorkHours({ clockIn: '22:00', clockOut: '06:14', ruleSnapshot: overnightHalfRule }).totalMinutes,
      480,
    );
    // Overnight 22:00 -> 06:15 (next day 1815m -> rounds up to 1830m = 06:30 -> 510m)
    assert.equal(
      calcWorkHours({ clockIn: '22:00', clockOut: '06:15', ruleSnapshot: overnightHalfRule }).totalMinutes,
      510,
    );
    // Overnight 22:00 -> 06:30 with one_hour (1830m -> rounds up to 1860m = 07:00 -> 540m)
    assert.equal(
      calcWorkHours({ clockIn: '22:00', clockOut: '06:30', ruleSnapshot: overnightHourRule }).totalMinutes,
      540,
    );

    // Multi-segment safeguard: seg1 08:00-11:45 rounds to 12:00, seg2 11:55-15:00 -> merged to 08:00-15:00 (420m, zero double-count)
    const multiSeg = calcWorkHours({
      segments: [
        { clockIn: '08:00', clockOut: '11:45' },
        { clockIn: '11:55', clockOut: '15:00' },
      ],
      ruleSnapshot: overnightHalfRule,
    });
    assert.equal(multiSeg.totalMinutes, 420);

    // Legacy ruleSnapshot missing clampEarlyClockIn & clockOutRounding stays valid and defaults to false / 'none'
    const legacySnapshot = {
      dayMode: 'normal',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      regularLimitMinutes: 480,
      customOvertimeWindows: [],
      overtimeOutsideStandard: false,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    };
    assert.equal(validateRuleSnapshot(legacySnapshot).valid, true);
    const legacyCalc = calcWorkHours({ clockIn: '07:42', clockOut: '17:15', ruleSnapshot: legacySnapshot });
    assert.equal(legacyCalc.totalMinutes, 513);

    // Invalid rounding mode or non-boolean clampEarlyClockIn rejected cleanly
    assert.equal(validateRuleSnapshot({ ...legacySnapshot, clampEarlyClockIn: 'yes' }).valid, false);
    assert.equal(validateRuleSnapshot({ ...legacySnapshot, clockOutRounding: 'quarter' }).valid, false);
  });
});

describe('19. Overtime outside standard working window (overtimeOutsideStandard, Req 9)', () => {
  const stdRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
    dayMode: 'normal',
    lunchEnabled: true,
    lunchStart: '12:00',
    lunchEnd: '13:00',
    regularLimitMinutes: 480,
    overtimeOutsideStandard: true,
    standardWorkStart: '08:00',
    standardWorkEnd: '17:00',
  });

  it('splits 16:00-20:00 into 240 total, 60 regular (1.00h), 180 overtime (3.00h), isEarlyLeave false', () => {
    const res = calcWorkHours({
      clockIn: '16:00',
      clockOut: '20:00',
      ruleSnapshot: stdRule,
    });
    assert.equal(res.totalMinutes, 240);
    assert.equal(res.regularMinutes, 60);
    assert.equal(res.overtimeMinutes, 180);
    assert.equal(res.designatedOvertimeMinutes, 180);
    assert.equal(res.lunchDeductedMinutes, 0);
    assert.equal(res.isEarlyLeave, false);
    assert.equal(formatMinutesToHours(res.totalMinutes), '4.00');
    assert.equal(formatMinutesToHours(res.regularMinutes), '1.00');
    assert.equal(formatMinutesToHours(res.overtimeMinutes), '3.00');
  });

  it('handles 08:00-17:00, 08:00-20:00, 18:00-21:00, and 08:00-11:00 with 2h lunch accurately', () => {
    const normalDay = calcWorkHours({
      clockIn: '08:00',
      clockOut: '17:00',
      ruleSnapshot: stdRule,
    });
    assert.equal(normalDay.totalMinutes, 480);
    assert.equal(normalDay.regularMinutes, 480);
    assert.equal(normalDay.overtimeMinutes, 0);
    assert.equal(normalDay.lunchDeductedMinutes, 60);
    assert.equal(normalDay.isEarlyLeave, false);

    const longDay = calcWorkHours({
      clockIn: '08:00',
      clockOut: '20:00',
      ruleSnapshot: stdRule,
    });
    assert.equal(longDay.totalMinutes, 660);
    assert.equal(longDay.regularMinutes, 480);
    assert.equal(longDay.overtimeMinutes, 180);
    assert.equal(longDay.lunchDeductedMinutes, 60);
    assert.equal(longDay.isEarlyLeave, false);

    const eveningOnly = calcWorkHours({
      clockIn: '18:00',
      clockOut: '21:00',
      ruleSnapshot: stdRule,
    });
    assert.equal(eveningOnly.totalMinutes, 180);
    assert.equal(eveningOnly.regularMinutes, 0);
    assert.equal(eveningOnly.overtimeMinutes, 180);
    assert.equal(eveningOnly.lunchDeductedMinutes, 0);
    assert.equal(eveningOnly.isEarlyLeave, false);

    const stdRule2hLunch = applyLunchPreset(stdRule, '2h', '12:00');
    assert.equal(stdRule2hLunch.overtimeOutsideStandard, true);
    assert.equal(stdRule2hLunch.standardWorkStart, '08:00');
    assert.equal(stdRule2hLunch.standardWorkEnd, '17:00');

    const earlyMorning = calcWorkHours({
      clockIn: '08:00',
      clockOut: '11:00',
      ruleSnapshot: stdRule2hLunch,
    });
    assert.equal(earlyMorning.totalMinutes, 180);
    assert.equal(earlyMorning.regularMinutes, 180);
    assert.equal(earlyMorning.overtimeMinutes, 0);
    assert.equal(earlyMorning.lunchDeductedMinutes, 0);
    assert.equal(earlyMorning.isEarlyLeave, true);
  });

  it('validates optional overtimeOutsideStandard, standardWorkStart/End, and settings.clockOffsetMs cleanly', () => {
    assert.equal(validateRuleSnapshot(stdRule).valid, true);
    assert.equal(
      validateRuleSnapshot({ ...stdRule, overtimeOutsideStandard: 'yes' }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...stdRule, standardWorkStart: '25:00' }).valid,
      false,
    );
    assert.equal(
      validateRuleSnapshot({ ...stdRule, standardWorkEnd: '17:99' }).valid,
      false,
    );

    // Omitted fields remain 100% backward-compatible for legacy backups
    const legacyRule = {
      dayMode: 'normal',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      regularLimitMinutes: 480,
      customOvertimeWindows: [],
    };
    assert.equal(validateRuleSnapshot(legacyRule).valid, true);

    assert.equal(
      validateBackupPayload({
        schemaVersion: 1,
        records: [],
        settings: { clockOffsetMs: 3600000 },
      }).valid,
      true,
    );
    assert.equal(
      validateBackupPayload({
        schemaVersion: 1,
        records: [],
        settings: { clockOffsetMs: 12.5 },
      }).valid,
      false,
    );
  });
});

describe('20. Batch incremental merge, per-day location editing, and item deletion (Req 5/6/7)', () => {
  it('mergeBatchItemsIntoPlan preserves prior days & user edits while appending new photos and pending items', () => {
    const existingByDate = {
      '2026-05-15': makeRecord({ workDate: '2026-05-15', clockIn: '08:00', clockOut: '17:00' }),
    };

    // Merging into null delegates cleanly to buildBatchImportPlan
    const initialPlan = mergeBatchItemsIntoPlan(
      null,
      [
        {
          id: 'b1',
          fileName: 'day12_in.jpg',
          workDate: '2026-05-12',
          time: '08:00',
          locationName: '东区工地',
          locationSource: 'manual',
        },
        {
          id: 'b2',
          fileName: 'day15_in.jpg',
          workDate: '2026-05-15',
          time: '08:05',
        },
        {
          id: 'u1',
          fileName: 'pending1.jpg',
          workDate: null,
          time: '09:00',
        },
      ],
      { existingByDate },
    );

    // Apply user edits on initial plan before second upload
    let editedPlan = setBatchDayLunchPreset(initialPlan, '2026-05-12', '2h');
    editedPlan = setBatchDayLocation(editedPlan, '2026-05-12', '用户自定义工地', 'manual');
    editedPlan = setBatchDayConflictPolicy(editedPlan, '2026-05-15', CONFLICT_POLICIES.OVERWRITE);
    const editedSnapshot = structuredClone(editedPlan);

    // Second upload appends clock-out for 2026-05-12, a new date 2026-05-13 with GPS location, and another pending photo
    const mergedPlan = mergeBatchItemsIntoPlan(editedPlan, [
      {
        id: 'b3',
        fileName: 'day12_out.jpg',
        workDate: '2026-05-12',
        time: '18:00',
        locationName: '不应覆盖用户地点',
        locationSource: 'manual',
      },
      {
        id: 'b4',
        fileName: 'day13_in.jpg',
        workDate: '2026-05-13',
        time: '08:30',
        locationName: '浦东项目部',
        locationSource: 'gps',
        exifCoords: { lat: 31.2304, lng: 121.4737, accuracy: 10 },
      },
      {
        id: 'u2',
        fileName: 'pending2.jpg',
        workDate: '2026-05-13',
        time: null,
      },
    ]);

    // Input plan must never be mutated
    assert.deepEqual(editedPlan, editedSnapshot);

    assert.deepEqual(
      mergedPlan.dayGroups.map((g) => g.workDate),
      ['2026-05-12', '2026-05-13', '2026-05-15'],
    );
    assert.deepEqual(
      mergedPlan.pendingItems.map((i) => i.id),
      ['u1', 'u2'],
    );

    // 2026-05-12 kept b1, appended b3, preserved 2h lunch preset AND user-edited location
    const g12 = mergedPlan.dayGroups.find((g) => g.workDate === '2026-05-12');
    assert.deepEqual(
      g12.items.map((i) => [i.id, i.role]),
      [
        ['b1', ITEM_ROLES.CLOCK_IN],
        ['b3', ITEM_ROLES.CLOCK_OUT],
      ],
    );
    assert.equal(g12.lunchPreset, '2h');
    assert.equal(g12.previewCalc.totalMinutes, 480); // 08:00-18:00 minus 2h lunch = 8h
    assert.equal(g12.locationName, '用户自定义工地');
    assert.equal(g12.locationEditedByUser, true);

    // 2026-05-13 adopted recognized GPS location + coords
    const g13 = mergedPlan.dayGroups.find((g) => g.workDate === '2026-05-13');
    assert.equal(g13.locationName, '浦东项目部');
    assert.equal(g13.locationSource, 'gps');
    assert.deepEqual(g13.exifCoords, { lat: 31.2304, lng: 121.4737, accuracy: 10 });

    // 2026-05-15 preserved OVERWRITE conflictPolicy
    const g15 = mergedPlan.dayGroups.find((g) => g.workDate === '2026-05-15');
    assert.equal(g15.conflictPolicy, CONFLICT_POLICIES.OVERWRITE);
  });

  it('setBatchDayLocation updates per-day location immutably and supports clearing to empty', () => {
    const plan = buildBatchImportPlan([
      { id: 'loc1', fileName: 'a.jpg', workDate: '2026-05-18', time: '08:00' },
    ]);
    const before = structuredClone(plan);

    const withLoc = setBatchDayLocation(plan, '2026-05-18', '  南区一号楼  ', 'gps');
    assert.deepEqual(plan, before, 'original plan must stay immutable');
    const g1 = withLoc.dayGroups.find((g) => g.workDate === '2026-05-18');
    assert.equal(g1.locationName, '南区一号楼');
    assert.equal(g1.locationSource, 'gps');
    assert.equal(g1.locationEditedByUser, true);

    const cleared = setBatchDayLocation(withLoc, '2026-05-18', '   ');
    const g2 = cleared.dayGroups.find((g) => g.workDate === '2026-05-18');
    assert.equal(g2.locationName, '');
    assert.equal(g2.locationSource, 'empty');
    assert.equal(g2.locationEditedByUser, true);
  });

  it('removeBatchItem removes items from pendingItems and dayGroups, drops empty groups, and repairs roles & previewCalc', () => {
    const plan = buildBatchImportPlan([
      { id: 'd1', fileName: 'd1.jpg', workDate: '2026-05-20', time: '08:00' },
      { id: 'd2', fileName: 'd2.jpg', workDate: '2026-05-20', time: '12:30' },
      { id: 'd3', fileName: 'd3.jpg', workDate: '2026-05-20', time: '17:00' },
      { id: 's1', fileName: 's1.jpg', workDate: '2026-05-21', time: '09:00' },
      { id: 'p1', fileName: 'p1.jpg', workDate: null, time: '10:00' },
    ]);
    const before = structuredClone(plan);

    // Remove pending item
    const afterPending = removeBatchItem(plan, 'p1');
    assert.deepEqual(plan, before, 'original plan must remain immutable');
    assert.equal(afterPending.pendingItems.length, 0);
    assert.equal(afterPending.dayGroups.length, 2);

    // Remove clock_out d3 from 2026-05-20 -> d2 automatically becomes new clock_out and previewCalc updates
    const afterD3 = removeBatchItem(afterPending, 'd3');
    const g20 = afterD3.dayGroups.find((g) => g.workDate === '2026-05-20');
    assert.deepEqual(
      g20.items.map((i) => [i.id, i.role]),
      [
        ['d1', ITEM_ROLES.CLOCK_IN],
        ['d2', ITEM_ROLES.CLOCK_OUT],
      ],
    );
    assert.equal(g20.previewCalc.totalMinutes, 240); // 08:00-12:30 minus 30m lunch overlap

    // Remove sole item s1 from 2026-05-21 -> entire 2026-05-21 day group is dropped cleanly
    const afterS1 = removeBatchItem(afterD3, 's1');
    assert.deepEqual(
      afterS1.dayGroups.map((g) => g.workDate),
      ['2026-05-20'],
    );

    // Removing unknown item id is a safe no-op returning the same plan
    assert.equal(removeBatchItem(afterS1, 'non-existent'), afterS1);
  });

  it('autoArchiveDateOnly archives dated photos directly and updateBatchItemFields updates date/time inline', () => {
    const plan = buildBatchImportPlan(
      [
        {
          id: 'p-dated-timed',
          fileName: 'a.jpg',
          workDate: '2026-05-22',
          time: '08:00',
          locationName: '北京市朝阳区建国路88号',
          locationSource: 'gps',
          locationCandidates: [{ value: '北京市朝阳区建国路88号', sources: ['REVERSE_GEO'] }],
        },
        {
          id: 'p-dated-notime',
          fileName: 'b.jpg',
          workDate: '2026-05-22',
          time: null,
        },
        {
          id: 'p-nodate',
          fileName: 'c.jpg',
          workDate: null,
          time: '17:30',
        },
      ],
      { autoArchiveDateOnly: true },
    );

    // Dated photo without time auto-archives into 2026-05-22 with needsTimeAdjust=true (does NOT block!)
    assert.equal(plan.dayGroups.length, 1);
    assert.equal(plan.dayGroups[0].workDate, '2026-05-22');
    assert.equal(plan.dayGroups[0].locationName, '北京市朝阳区建国路88号');
    assert.equal(plan.dayGroups[0].locationSource, 'gps');
    assert.equal(plan.dayGroups[0].items.length, 2);
    const noTimeItem = plan.dayGroups[0].items.find((i) => i.id === 'p-dated-notime');
    assert.equal(noTimeItem.role, ITEM_ROLES.ATTACHMENT);
    assert.equal(noTimeItem.needsTimeAdjust, true);

    // Only the undated photo sits in pendingItems for inline date picking
    assert.deepEqual(
      plan.pendingItems.map((i) => i.id),
      ['p-nodate'],
    );

    // Inline time edit on p-dated-notime immediately pairs 08:00-18:00 (540m w/ 1h lunch)
    const afterTimeAdjust = updateBatchItemFields(plan, 'p-dated-notime', { time: '18:00' });
    const g22 = afterTimeAdjust.dayGroups.find((g) => g.workDate === '2026-05-22');
    assert.equal(g22.previewCalc.totalMinutes, 540);
    assert.equal(g22.items.find((i) => i.id === 'p-dated-notime').role, ITEM_ROLES.CLOCK_OUT);
    assert.equal(g22.items.find((i) => i.id === 'p-dated-notime').needsTimeAdjust, false);

    // Inline date edit on undated p-nodate immediately auto-archives it into 2026-05-23 with ZERO confirm buttons
    const afterDateAdjust = updateBatchItemFields(afterTimeAdjust, 'p-nodate', {
      workDate: '2026-05-23',
    });
    assert.equal(afterDateAdjust.pendingItems.length, 0);
    assert.deepEqual(
      afterDateAdjust.dayGroups.map((g) => g.workDate),
      ['2026-05-22', '2026-05-23'],
    );
    const g23 = afterDateAdjust.dayGroups.find((g) => g.workDate === '2026-05-23');
    assert.equal(g23.items[0].time, '17:30');
    assert.equal(g23.items[0].role, ITEM_ROLES.CLOCK_IN);
  });

  it('redline: 16:00-20:00 with app default standard window 08:00-17:00 yields 1h regular (60m) + 3h overtime (180m)', () => {
    const appDefaultRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });
    const res = calcWorkHours({
      clockIn: '16:00',
      clockOut: '20:00',
      ruleSnapshot: appDefaultRule,
    });
    assert.equal(res.totalMinutes, 240);
    assert.equal(res.regularMinutes, 60);
    assert.equal(res.overtimeMinutes, 180);
    assert.equal(res.isEarlyLeave, false);
  });
});

describe('21. v2 Multi-segment whole-day calculation, overlap rejection, and overnight continuity', () => {
  const stdRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
    dayMode: 'normal',
    lunchEnabled: true,
    lunchStart: '12:00',
    lunchEnd: '13:00',
    regularLimitMinutes: 480,
    overtimeOutsideStandard: true,
    standardWorkStart: '08:00',
    standardWorkEnd: '17:00',
  });

  it('deducts lunch ONCE across two segments spanning lunch (08:00-12:30 + 12:45-17:00)', () => {
    const res = calcWorkHours({
      segments: [
        { clockIn: '08:00', clockOut: '12:30' },
        { clockIn: '12:45', clockOut: '17:00' },
      ],
      ruleSnapshot: stdRule,
    });
    // Raw: 270 + 255 = 525m; lunch overlap: [12:00,12:30]=30m + [12:45,13:00]=15m = 45m -> total 480m
    assert.equal(res.lunchDeductedMinutes, 45);
    assert.equal(res.totalMinutes, 480);
    assert.equal(res.regularMinutes, 480);
    assert.equal(res.overtimeMinutes, 0);
  });

  it('applies single whole-day 8h cap & standard window for day+evening segments (08:00-17:00 + 19:00-22:00)', () => {
    const res = calcWorkHours({
      segments: [
        { clockIn: '08:00', clockOut: '17:00' },
        { clockIn: '19:00', clockOut: '22:00' },
      ],
      ruleSnapshot: stdRule,
    });
    assert.equal(res.lunchDeductedMinutes, 60);
    assert.equal(res.totalMinutes, 660);
    assert.equal(res.regularMinutes, 480);
    assert.equal(res.overtimeMinutes, 180);
    assert.equal(res.isCrossMidnight, false);
  });

  it('supports overnight 2nd segment (08:00-17:00 + 19:00-01:00) and rejects overlapping segments', () => {
    const overnight = calcWorkHours({
      segments: [
        { clockIn: '08:00', clockOut: '17:00' },
        { clockIn: '19:00', clockOut: '01:00' },
      ],
      ruleSnapshot: stdRule,
    });
    assert.equal(overnight.lunchDeductedMinutes, 60);
    assert.equal(overnight.totalMinutes, 840);
    assert.equal(overnight.regularMinutes, 480);
    assert.equal(overnight.overtimeMinutes, 360);
    assert.equal(overnight.isCrossMidnight, true);

    const overlapCheck = resolveSegmentTimeline([
      { id: 'seg_1', clockIn: '08:00', clockOut: '17:00' },
      { id: 'seg_2', clockIn: '16:00', clockOut: '19:00' },
    ]);
    assert.equal(overlapCheck.valid, false);
    assert.throws(() => {
      calcWorkHours({
        segments: [
          { clockIn: '08:00', clockOut: '17:00' },
          { clockIn: '16:00', clockOut: '19:00' },
        ],
        ruleSnapshot: stdRule,
      });
    });
  });
});

describe('22. v2 Schema v1->v2 migration, dayNotes, weekendWorkMode, and v3 rejection', () => {
  it('migrates legacy v1 records and backup payloads losslessly to v2 and rejects schemaVersion > 2', () => {
    assert.equal(SCHEMA_VERSION, 2);
    assert.deepEqual(WEEKEND_WORK_MODES, ['overtime', 'normal']);

    const v1Record = makeRecord({ workDate: '2026-05-11', clockIn: '08:00', clockOut: '17:00' });
    const migrated = migrateRecordToV2(v1Record, {
      dayPhotos: [
        { id: 'p-in', purpose: 'clock_in', cleaned: false },
        { id: 'p-out', purpose: 'clock_out', cleaned: true },
      ],
    });
    assert.equal(migrated.segments.length, 1);
    assert.equal(migrated.segments[0].clockIn, '08:00');
    assert.equal(migrated.segments[0].clockOut, '17:00');
    assert.equal(migrated.segments[0].inPhotoId, 'p-in');
    assert.equal(migrated.segments[0].inPhotoState, 'present');
    assert.equal(migrated.segments[0].outPhotoId, 'p-out');
    assert.equal(migrated.segments[0].outPhotoState, 'cleaned');

    // v1 JSON backup migrates cleanly to v2
    const v1Payload = {
      schemaVersion: 1,
      records: [v1Record],
      dayOverrides: { '2026-05-01': false },
      locations: [],
      settings: { defaultRuleSnapshot: createRuleSnapshot() },
    };
    const migratedBackup = migrateBackupPayloadToV2(v1Payload);
    assert.equal(migratedBackup.schemaVersion, 2);
    assert.equal(migratedBackup.records[0].segments.length, 1);
    assert.deepEqual(migratedBackup.dayNotes, {});

    // v2 JSON backup preserves dayNotes, allowClockTimeEdit, and weekendWorkMode
    const v2Payload = {
      schemaVersion: 2,
      records: [migrated],
      dayOverrides: {},
      dayNotes: { '2026-05-16': '年假', '2026-05-17': '下雨休' },
      locations: [],
      settings: {
        defaultRuleSnapshot: createRuleSnapshot(),
        allowClockTimeEdit: true,
        weekendWorkMode: 'normal',
      },
    };
    assert.equal(validateDayNotes(v2Payload.dayNotes).valid, true);
    assert.equal(validateDayNotes({ 'bad-date': 'x' }).valid, false);
    const replaced = atomicReplaceStoreFromBackup(
      { schemaVersion: 2, records: [], dayOverrides: {}, dayNotes: {}, locations: [], settings: {} },
      JSON.stringify(v2Payload),
    );
    assert.equal(replaced.ok, true);
    assert.equal(replaced.store.schemaVersion, 2);
    assert.deepEqual(replaced.store.dayNotes, { '2026-05-16': '年假', '2026-05-17': '下雨休' });
    assert.equal(replaced.store.settings.allowClockTimeEdit, true);
    assert.equal(replaced.store.settings.weekendWorkMode, 'normal');

    // Reject schemaVersion 3
    assert.equal(validateBackupPayload({ schemaVersion: 3, records: [] }).valid, false);
  });

  it('resolves weekendWorkMode (overtime vs normal) with dayOverrides precedence and accurate calendar badges', () => {
    const satDate = '2026-05-16'; // Saturday
    const baseRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });

    const satOvertimeRule = resolveRuleSnapshotForDate(satDate, {
      defaultRuleSnapshot: baseRule,
      dayOverrides: {},
      weekendWorkMode: 'overtime',
    });
    assert.equal(satOvertimeRule.dayMode, 'overtime_all');

    const satNormalRule = resolveRuleSnapshotForDate(satDate, {
      defaultRuleSnapshot: baseRule,
      dayOverrides: {},
      weekendWorkMode: 'normal',
    });
    assert.equal(satNormalRule.dayMode, 'normal');

    // Explicit dayOverrides: false (holiday) still forces overtime_all even if weekendWorkMode is 'normal'
    const satExplicitHoliday = resolveRuleSnapshotForDate(satDate, {
      defaultRuleSnapshot: baseRule,
      dayOverrides: { [satDate]: false },
      weekendWorkMode: 'normal',
    });
    assert.equal(satExplicitHoliday.dayMode, 'overtime_all');

    // Calendar badge for Saturday normal-mode shift (08:00-17:00, 0 OT) -> green '班'
    const satNormalRec = normalizeRecordOnSave(
      makeRecord({
        workDate: satDate,
        clockIn: '08:00',
        clockOut: '17:00',
        scheduledWorkday: false,
        ruleSnapshot: satNormalRule,
      }),
    );
    const disp = getCalendarDayDisplay(satNormalRec, {
      nowMs: buildLocalMinuteTimestamp('2026-05-18', '10:00'),
      scheduledWorkday: false,
    });
    assert.deepEqual(disp, {
      status: RECORD_STATUS.COMPLETE,
      badge: '班',
      color: 'green',
      minutes: 480,
    });
  });
});

describe('23. v2 Shift photo binding states (missing_photo vs cleaned vs restored_no_photo)', () => {
  it('flags ONLY missing_photo as hasMissingPhoto and never false-alarms cleaned or restored_no_photo', () => {
    assert.deepEqual(PHOTO_STATES, ['present', 'missing_photo', 'cleaned', 'restored_no_photo']);

    const presentRec = makeRecord({
      workDate: '2026-05-11',
      segments: [
        {
          id: 'seg_1',
          clockIn: '08:00',
          clockOut: '17:00',
          inPhotoId: 'p1',
          outPhotoId: 'p2',
          inPhotoState: 'present',
          outPhotoState: 'present',
        },
      ],
    });
    const photosById = {
      p1: { id: 'p1', cleaned: false, missingFile: false },
      p2: { id: 'p2', cleaned: false, missingFile: false },
    };
    assert.equal(getRecordPhotoSummary(presentRec, photosById).hasMissingPhoto, false);

    // Deleted photo -> missing_photo -> hasMissingPhoto === true
    const missingRec = makeRecord({
      workDate: '2026-05-11',
      segments: [
        {
          id: 'seg_1',
          clockIn: '08:00',
          clockOut: '17:00',
          inPhotoId: null,
          outPhotoId: 'p2',
          inPhotoState: 'missing_photo',
          outPhotoState: 'present',
        },
      ],
    });
    const missingSummary = getRecordPhotoSummary(missingRec, photosById);
    assert.equal(missingSummary.hasMissingPhoto, true);
    assert.equal(missingSummary.missingCount, 1);
    const missingSlots = missingSummary.slots.filter((s) => s.state === 'missing_photo');
    assert.equal(missingSlots.length, 1);
    assert.equal(missingSlots[0].slot, 'in');

    // Monthly cleaned photo -> cleaned -> hasMissingPhoto === false
    const cleanedRec = makeRecord({
      workDate: '2026-01-11',
      segments: [
        {
          id: 'seg_1',
          clockIn: '08:00',
          clockOut: '17:00',
          inPhotoId: 'p-clean',
          outPhotoId: 'p-clean',
          inPhotoState: 'cleaned',
          outPhotoState: 'cleaned',
        },
      ],
    });
    const cleanedSummary = getRecordPhotoSummary(cleanedRec, {
      'p-clean': { id: 'p-clean', cleaned: true },
    });
    assert.equal(cleanedSummary.hasMissingPhoto, false);
    assert.equal(cleanedSummary.cleanedCount, 2);

    // Restored JSON without local photo -> restored_no_photo -> hasMissingPhoto === false
    const restoredRec = makeRecord({
      workDate: '2026-02-11',
      segments: [
        {
          id: 'seg_1',
          clockIn: '08:00',
          clockOut: '17:00',
          inPhotoId: 'p-missing-remote',
          outPhotoId: 'p-missing-remote-2',
          inPhotoState: 'restored_no_photo',
          outPhotoState: 'restored_no_photo',
        },
      ],
    });
    const restoredSummary = getRecordPhotoSummary(restoredRec, {});
    assert.equal(restoredSummary.hasMissingPhoto, false);
    assert.equal(restoredSummary.restoredNoPhotoCount, 2);
  });
});

describe('24. v2 Multi-segment CSV export and batch 2-segment split + lunch consistency', () => {
  it('exports multi-segment days as 1 row per day joined with "; " while keeping single-segment identical', () => {
    const nowMs = buildLocalMinuteTimestamp('2026-05-20', '10:00');
    const multiRec = normalizeRecordOnSave(
      makeRecord({
        workDate: '2026-05-12',
        segments: [
          { id: 'seg_1', clockIn: '08:00', clockOut: '17:00' },
          { id: 'seg_2', clockIn: '19:00', clockOut: '22:00' },
        ],
        ruleSnapshot: createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
          overtimeOutsideStandard: true,
          standardWorkStart: '08:00',
          standardWorkEnd: '17:00',
        }),
      }),
    );

    const csv = exportRecordsToCsv([multiRec], { nowMs });
    const rows = parseRfc4180Csv(csv);
    assert.equal(rows.length, 2, '1 header + 1 row for multi-segment day');
    assert.equal(rows[1][0], '2026-05-12');
    assert.equal(rows[1][4], '08:00-17:00; 19:00-22:00');
    assert.equal(rows[1][5], '22:00');
    assert.equal(rows[1][6], '60');
    assert.equal(rows[1][8], '660');
    assert.equal(rows[1][9], '480');
    assert.equal(rows[1][10], '180');
  });

  it('toggles batch day with >=4 photos between 1-segment default and 2-segment whole-day calculation', () => {
    const baseRule = createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });
    const plan = buildBatchImportPlan(
      [
        { id: 'p1', fileName: '1.jpg', workDate: '2026-05-13', time: '08:00' },
        { id: 'p2', fileName: '2.jpg', workDate: '2026-05-13', time: '12:30' },
        { id: 'p3', fileName: '3.jpg', workDate: '2026-05-13', time: '14:00' },
        { id: 'p4', fileName: '4.jpg', workDate: '2026-05-13', time: '18:00' },
      ],
      { defaultRuleSnapshot: baseRule },
    );

    // Default stays 1-segment (earliest=clock_in, latest=clock_out, middle=attachment)
    const gDefault = plan.dayGroups[0];
    assert.equal(gDefault.splitTwoSegments, false);
    assert.equal(gDefault.previewCalc.lunchDeductedMinutes, 60);
    assert.equal(gDefault.previewCalc.totalMinutes, 540); // 08:00-18:00 minus 1h lunch

    // Toggle to 2-segment split: [08:00-12:30] + [14:00-18:00]
    const splitPlan = toggleBatchDayTwoSegments(plan, '2026-05-13', true);
    const gSplit = splitPlan.dayGroups[0];
    assert.equal(gSplit.splitTwoSegments, true);
    assert.deepEqual(
      gSplit.items.map((i) => i.role),
      [
        ITEM_ROLES.CLOCK_IN,
        ITEM_ROLES.CLOCK_OUT,
        ITEM_ROLES.SEG2_CLOCK_IN,
        ITEM_ROLES.SEG2_CLOCK_OUT,
      ],
    );
    // [08:00-12:30]=270m - 30m lunch overlap = 240m; [14:00-18:00]=240m (180m in std + 60m after 17:00) -> total 480m, regular 420m, OT 60m
    assert.equal(gSplit.previewCalc.lunchDeductedMinutes, 30);
    assert.equal(gSplit.previewCalc.totalMinutes, 480);
    assert.equal(gSplit.previewCalc.regularMinutes, 420);
    assert.equal(gSplit.previewCalc.overtimeMinutes, 60);

    // Toggle back to 1-segment
    const mergedBack = toggleBatchDayTwoSegments(splitPlan, '2026-05-13', false);
    assert.equal(mergedBack.dayGroups[0].splitTwoSegments, false);
    assert.equal(mergedBack.dayGroups[0].previewCalc.totalMinutes, 540);
  });
});

describe('Batch photo role retention', () => {
  it('preserves a manually assigned slot and attachment when adding photos to the date', () => {
    const workDate = '2026-12-20';
    const plan = buildBatchImportPlan([
      { id: 'early', workDate, time: '07:30' },
      { id: 'actual-in', workDate, time: '08:00' },
      { id: 'out', workDate, time: '17:30' },
    ], { nowMs: Date.UTC(2026, 11, 29) });
    const edited = setBatchItemRole(plan, workDate, 'actual-in', ITEM_ROLES.CLOCK_IN);
    const next = mergeBatchItemsIntoPlan(edited, [
      { id: 'added', workDate, time: '07:00' },
    ], { nowMs: Date.UTC(2026, 11, 29) });
    const items = next.dayGroups[0].items;
    assert.equal(items.find(item => item.id === 'actual-in').role, ITEM_ROLES.CLOCK_IN);
    assert.equal(items.find(item => item.id === 'early').role, ITEM_ROLES.ATTACHMENT);
    assert.equal(items.find(item => item.id === 'added').role, ITEM_ROLES.ATTACHMENT);
    assert.equal(items.filter(item => item.role === ITEM_ROLES.CLOCK_IN).length, 1);
  });
});

describe('25. Chinese duration formatting and batch custom lunch deduction', () => {
  it('formats minutes into X小时Y分 while keeping CSV export 2-decimal hours unchanged', () => {
    assert.equal(formatMinutesToChineseDuration(0), '0小时');
    assert.equal(formatMinutesToChineseDuration(45), '45分');
    assert.equal(formatMinutesToChineseDuration(111), '1小时51分');
    assert.equal(formatMinutesToChineseDuration(240), '4小时');
    assert.equal(formatMinutesToChineseDuration(351), '5小时51分');
    assert.equal(formatMinutesToHours(111), '1.85');
    assert.equal(formatMinutesToHours(351), '5.85');
  });

  it('computes custom lunch windows for arbitrary deduction minutes and recalculates batch day immediately', () => {
    const plan = buildBatchImportPlan([
      { id: 'c1', fileName: '1.jpg', workDate: '2026-05-14', time: '08:00' },
      { id: 'c2', fileName: '2.jpg', workDate: '2026-05-14', time: '17:00' },
    ]);

    // 90 minutes custom lunch anchored at 12:00-13:30 -> 540 - 90 = 450m (7小时30分)
    const win90 = buildCustomLunchWindowForMinutes(90, {
      baseLunchStart: '12:00',
      shiftSegments: [{ clockIn: '08:00', clockOut: '17:00' }],
    });
    assert.equal(win90.lunchEnabled, true);
    assert.equal(win90.lunchStart, '12:00');
    assert.equal(win90.lunchEnd, '13:30');

    const updatedPlan = setBatchDayLunchPreset(plan, '2026-05-14', {
      preset: 'custom',
      lunchStart: win90.lunchStart,
      lunchEnd: win90.lunchEnd,
    });
    assert.equal(updatedPlan.dayGroups[0].lunchPreset, 'custom');
    assert.equal(updatedPlan.dayGroups[0].previewCalc.lunchDeductedMinutes, 90);
    assert.equal(updatedPlan.dayGroups[0].previewCalc.totalMinutes, 450);

    // Evening shift 16:00-20:00 with 30m custom deduction anchors inside shift -> deducts exact 30m
    const winEvening = buildCustomLunchWindowForMinutes(30, {
      baseLunchStart: '12:00',
      shiftSegments: [{ clockIn: '16:00', clockOut: '20:00' }],
    });
    const eveningCalc = calcWorkHours({
      clockIn: '16:00',
      clockOut: '20:00',
      ruleSnapshot: createRuleSnapshot(DEFAULT_RULE_SNAPSHOT, {
        lunchEnabled: winEvening.lunchEnabled,
        lunchStart: winEvening.lunchStart,
        lunchEnd: winEvening.lunchEnd,
      }),
    });
    assert.equal(eveningCalc.lunchDeductedMinutes, 30);
    assert.equal(eveningCalc.totalMinutes, 210);
    assert.equal(formatMinutesToChineseDuration(eveningCalc.totalMinutes), '3小时30分');

    // 0 minutes disables lunch deduction cleanly
    const win0 = buildCustomLunchWindowForMinutes(0, { baseLunchStart: '12:00' });
    assert.equal(win0.lunchEnabled, false);
  });
});

describe('26. Calendar weekend normal workday badge (班 vs 休) without affecting 缺/加/调', () => {
  it('shows 班 for empty weekend when weekendNormalWorkday is true, keeps 休 for rest weekends, and preserves 缺/加/调', () => {
    const nowMs = buildLocalMinuteTimestamp('2026-05-16', '10:00');
    assert.deepEqual(
      getCalendarDayDisplay(null, { nowMs, scheduledWorkday: true, weekendNormalWorkday: true }),
      { status: null, badge: '班', color: 'green', minutes: 0 },
    );
    assert.deepEqual(
      getCalendarDayDisplay(null, { nowMs, scheduledWorkday: false, weekendNormalWorkday: false }),
      { status: null, badge: '休', color: 'rest', minutes: 0 },
    );
    assert.deepEqual(
      getCalendarDayDisplay(null, { nowMs, scheduledWorkday: true, weekendNormalWorkday: false }),
      { status: null, badge: '', color: 'none', minutes: 0 },
    );
    // Existing records keep 缺 / 加 unchanged even when weekendNormalWorkday is true
    const otRec = makeRecord({ workDate: '2026-05-16', clockIn: '08:00', clockOut: '19:00' });
    assert.equal(
      getCalendarDayDisplay(otRec, { nowMs, scheduledWorkday: true, weekendNormalWorkday: true }).badge,
      '加',
    );
    const missingRec = makeRecord({
      workDate: '2026-05-16',
      clockIn: '08:00',
      clockOut: null,
      clockOutAt: null,
      manualMissing: true,
    });
    assert.equal(
      getCalendarDayDisplay(missingRec, { nowMs, scheduledWorkday: true, weekendNormalWorkday: true }).badge,
      '缺',
    );
  });
});

describe('S2 Day Detail photo attach plan & segment photo sync', () => {
  function seg(overrides = {}) {
    return {
      id: 'seg_1',
      clockIn: '08:00',
      clockOut: '17:00',
      inPhotoId: null,
      outPhotoId: null,
      inPhotoState: 'missing_photo',
      outPhotoState: 'missing_photo',
      ...overrides,
    };
  }

  function recWithSegs(workDate, segments, extra = {}) {
    return makeRecord({
      workDate,
      clockIn: segments[0]?.clockIn ?? null,
      clockOut: segments[segments.length - 1]?.clockOut ?? null,
      segments,
      ...extra,
    });
  }

  it('single missing slot binds directly for clock_in and clock_out', () => {
    const rec = recWithSegs('2026-12-01', [seg()]);
    const inPlan = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-01',
      liveRecord: rec,
      draftSegments: [seg()],
    });
    assert.equal(inPlan.action, 'bind');
    assert.equal(inPlan.candidate.segmentId, 'seg_1');
    assert.equal(inPlan.candidate.slot, 'in');
    assert.equal(inPlan.candidate.existingPhotoId, null);

    const outPlan = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_out',
      workDate: '2026-12-01',
      liveRecord: rec,
      draftSegments: [seg()],
    });
    assert.equal(outPlan.action, 'bind');
    assert.equal(outPlan.candidate.slot, 'out');
  });

  it('blocks slot purposes when no saved record exists (same-day and cross-date)', () => {
    const sameDay = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-02',
      liveRecord: null,
      draftSegments: [seg({ clockIn: '08:00', clockOut: '17:00' })],
    });
    assert.equal(sameDay.action, 'need_save_first');
    assert.equal(sameDay.reason, 'no_saved_record');

    const crossDay = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-05',
      targetDate: '2026-12-06',
      liveRecord: null,
      draftSegments: [seg()],
    });
    assert.equal(crossDay.action, 'need_save_first');
    assert.equal(crossDay.reason, 'target_date_no_saved_record');
  });

  it('blocks unsaved segment additions/time edits but allows note-only drafts', () => {
    const live = recWithSegs('2026-12-04', [
      seg({ clockOut: '12:00', inPhotoId: 'p1', outPhotoId: 'p2', inPhotoState: 'present', outPhotoState: 'present' }),
    ]);
    const addedDraft = [
      seg({ clockOut: '12:00', inPhotoId: 'p1', outPhotoId: 'p2', inPhotoState: 'present', outPhotoState: 'present' }),
      seg({ id: 'seg_2', clockIn: '13:00', clockOut: '17:00', inPhotoState: null, outPhotoState: null }),
    ];
    const blocked = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-04',
      liveRecord: live,
      draftSegments: addedDraft,
    });
    assert.equal(blocked.action, 'need_save_first');
    assert.equal(blocked.reason, 'unsaved_segment_changes');

    const timeEdited = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-04',
      liveRecord: live,
      draftSegments: [seg({ clockOut: '12:30' })],
    });
    assert.equal(timeEdited.action, 'need_save_first');
    assert.equal(timeEdited.reason, 'unsaved_segment_changes');

    const noteOnly = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-04',
      liveRecord: live,
      photosById: { p1: { id: 'p1' }, p2: { id: 'p2' } },
      draftSegments: [seg({ clockOut: '12:00' })],
    });
    assert.equal(noteOnly.action, 'need_confirm_replace');
    assert.equal(noteOnly.candidate.existingPhotoId, 'p1');
  });

  it('requires explicit segment pick for multi-segment ambiguity (both missing or mixed)', () => {
    const bothMissing = recWithSegs('2026-12-08', [
      seg({ id: 'seg_1', clockIn: '08:00', clockOut: '12:00' }),
      seg({ id: 'seg_2', clockIn: '13:00', clockOut: '17:00' }),
    ]);
    const planBoth = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-08',
      liveRecord: bothMissing,
      draftSegments: bothMissing.segments,
    });
    assert.equal(planBoth.action, 'need_pick_segment');
    assert.deepEqual(
      planBoth.candidates.map((c) => c.segmentId),
      ['seg_1', 'seg_2'],
    );

    const mixed = recWithSegs('2026-12-08', [
      seg({ id: 'seg_1', clockIn: '08:00', clockOut: '12:00', inPhotoId: 'p1', inPhotoState: 'present' }),
      seg({ id: 'seg_2', clockIn: '13:00', clockOut: '17:00' }),
    ]);
    const planMixed = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-08',
      liveRecord: mixed,
      photosById: { p1: { id: 'p1' } },
      draftSegments: mixed.segments,
    });
    assert.equal(planMixed.action, 'need_pick_segment');
    assert.equal(planMixed.candidates.length, 2);
  });

  it('resolves cross-date target using target record rather than source draft', () => {
    const targetRec = recWithSegs('2026-12-06', [seg({ id: 'seg_1', clockIn: '08:10', clockOut: '17:10' })]);
    const plan = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-05',
      targetDate: '2026-12-06',
      liveRecord: targetRec,
      draftSegments: [seg({ id: 'draft_only', clockIn: '09:00', clockOut: '18:00' })],
    });
    assert.equal(plan.action, 'bind');
    assert.equal(plan.targetDate, '2026-12-06');
    assert.equal(plan.candidate.segmentId, 'seg_1');
    assert.equal(plan.candidate.clockIn, '08:10');
  });

  it('handles explicit segmentId strictly without fallback to index 0', () => {
    const live = recWithSegs('2026-12-09', [
      seg({ id: 'seg_1', clockIn: '08:00', clockOut: '10:00' }),
      seg({ id: 'seg_2', clockIn: '11:00', clockOut: null }),
    ]);
    const ok = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-09',
      liveRecord: live,
      explicitSegmentId: 'seg_2',
      explicitSlot: 'in',
    });
    assert.equal(ok.action, 'bind');
    assert.equal(ok.candidate.segmentId, 'seg_2');

    const missingSeg = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-09',
      liveRecord: live,
      explicitSegmentId: 'seg_99',
      explicitSlot: 'in',
    });
    assert.equal(missingSeg.action, 'need_save_first');
    assert.equal(missingSeg.reason, 'segment_not_persisted');

    const noTime = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_out',
      workDate: '2026-12-09',
      liveRecord: live,
      explicitSegmentId: 'seg_2',
      explicitSlot: 'out',
    });
    assert.equal(noTime.action, 'need_save_first');
    assert.equal(noTime.reason, 'slot_time_missing');
  });

  it('keeps ordinary attachments unbound and protects cleaned / restored_no_photo slots', () => {
    for (const purposeKey of ['field', 'midway']) {
      const att = resolveDayPhotoAttachPlan({
        purposeKey,
        workDate: '2026-12-02',
        liveRecord: null,
        draftSegments: [seg()],
      });
      assert.equal(att.action, 'attachment');
      assert.equal(att.purpose, purposeKey);
    }

    const cleanedRec = recWithSegs('2026-12-10', [
      seg({ inPhotoId: 'old_c', inPhotoState: 'cleaned' }),
    ]);
    const cleanedPlan = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-10',
      liveRecord: cleanedRec,
      photosById: { old_c: { id: 'old_c', cleaned: true } },
    });
    assert.equal(cleanedPlan.action, 'need_confirm_replace');
    assert.equal(cleanedPlan.reason, 'cleaned');
    assert.equal(cleanedPlan.candidate.existingPhotoId, 'old_c');

    const restoredRec = recWithSegs('2026-12-10', [
      seg({ inPhotoId: 'old_r', inPhotoState: 'restored_no_photo' }),
    ]);
    const restoredPlan = resolveDayPhotoAttachPlan({
      purposeKey: 'clock_in',
      workDate: '2026-12-10',
      liveRecord: restoredRec,
      photosById: { old_r: { id: 'old_r', missingFile: true } },
    });
    assert.equal(restoredPlan.action, 'need_confirm_replace');
    assert.equal(restoredPlan.reason, 'restored_no_photo');
    assert.equal(restoredPlan.candidate.existingPhotoId, 'old_r');
  });

  it('syncDraftSegmentsWithLivePhotos never borrows by index for stable unmatched ids', () => {
    const liveSegs = [
      seg({ id: 'seg_1', inPhotoId: 'p1', outPhotoId: 'p2', inPhotoState: 'present', outPhotoState: 'present' }),
      seg({ id: 'seg_2', inPhotoId: 'p3', outPhotoId: 'p4', inPhotoState: 'present', outPhotoState: 'present' }),
    ];
    const draftSegs = [
      seg({ id: 'seg_2', inPhotoId: null, outPhotoId: null, inPhotoState: null, outPhotoState: null }),
      seg({ id: 'seg_3', clockIn: '13:00', clockOut: '17:00', inPhotoId: null, outPhotoId: null, inPhotoState: null, outPhotoState: null }),
    ];
    const synced = syncDraftSegmentsWithLivePhotos(draftSegs, liveSegs);
    assert.equal(synced[0].inPhotoId, 'p3');
    assert.equal(synced[0].outPhotoId, 'p4');
    assert.equal(synced[1].inPhotoId, null);
    assert.equal(synced[1].outPhotoId, null);

    // Legacy id-less segment keeps minimal index compatibility when unclaimed
    const legacySynced = syncDraftSegmentsWithLivePhotos(
      [{ id: '', clockIn: '08:00', clockOut: '12:00', inPhotoId: null, outPhotoId: null }],
      [seg({ id: 'seg_1', inPhotoId: 'legacy_p1', inPhotoState: 'present' })],
    );
    assert.equal(legacySynced[0].inPhotoId, 'legacy_p1');
  });
});

describe('S3-B Batch pending guard, gallery takenTime sync, default CSV month & lossless export', () => {
  const fixedNowMs = new Date(2026, 11, 20, 10, 0, 0).getTime(); // 2026-12-20 local

  it('sends anomalous 2086-12-10 and OCR/EXIF date mismatch items to pendingItems even when autoArchiveDateOnly=true', () => {
    const plan = buildBatchImportPlan(
      [
        { id: 'ok', fileName: 'ok.jpg', workDate: '2026-12-10', time: '07:56' },
        {
          id: 'anom_flagged',
          fileName: 'anom.jpg',
          workDate: null,
          time: '17:03',
          dateAnomaly: { value: '2086-12-10', reason: 'future_date' },
          dateConflictReason: 'abnormal_date',
          dateCandidates: [
            { value: '2026-12-10', sources: ['EXIF'] },
            { value: '2086-12-10', sources: ['OCR'], isAnomaly: true, anomalyReason: 'future_date' },
          ],
        },
        {
          id: 'anom_raw',
          fileName: 'raw_2086.jpg',
          workDate: '2086-12-10',
          time: '17:03',
        },
        {
          id: 'mismatch',
          fileName: 'mismatch.jpg',
          workDate: null,
          time: '08:00',
          dateConflictReason: 'ocr_exif_date_mismatch',
          dateCandidates: [
            { value: '2026-12-09', sources: ['EXIF'] },
            { value: '2026-12-10', sources: ['OCR'] },
          ],
        },
      ],
      { autoArchiveDateOnly: true, nowMs: fixedNowMs },
    );

    assert.deepEqual(
      plan.dayGroups.map((g) => g.workDate),
      ['2026-12-10'],
    );
    assert.equal(plan.dayGroups.find((g) => g.workDate === '2086-12-10'), undefined);
    assert.equal(plan.pendingItems.length, 3);
    assert.equal(plan.pendingItems.find((i) => i.id === 'anom_flagged').pendingReason, 'abnormal_date');
    assert.equal(plan.pendingItems.find((i) => i.id === 'anom_raw').pendingReason, 'abnormal_date');
    assert.equal(plan.pendingItems.find((i) => i.id === 'mismatch').pendingReason, 'date_conflict');

    // Incremental merge keeps the same guard
    const merged = mergeBatchItemsIntoPlan(
      plan,
      [{ id: 'anom_merge', fileName: 'm_2086.jpg', workDate: '2086-12-10', time: '17:03' }],
      { autoArchiveDateOnly: true, nowMs: fixedNowMs },
    );
    assert.equal(merged.dayGroups.find((g) => g.workDate === '2086-12-10'), undefined);
    assert.equal(merged.pendingItems.find((i) => i.id === 'anom_merge').pendingReason, 'abnormal_date');

    // Manual confirmation moves item cleanly into 2026-12-10 and clears review flags
    const resolved = updateBatchItemFields(merged, 'anom_flagged', {
      workDate: '2026-12-10',
      time: '17:03',
    });
    assert.equal(resolved.pendingItems.find((i) => i.id === 'anom_flagged'), undefined);
    const g10 = resolved.dayGroups.find((g) => g.workDate === '2026-12-10');
    assert.ok(g10);
    const moved = g10.items.find((i) => i.id === 'anom_flagged');
    assert.equal(moved.dateConfirmedByUser, true);
    assert.equal(moved.dateAnomaly, null);
    assert.equal(moved.dateConflictReason, null);
    assert.equal(g10.items.find((i) => i.id === 'anom_flagged').role, 'clock_out');
  });

  it('resolveGalleryPhotoTakenTime keeps user-corrected time in sync with record clockOut', () => {
    assert.equal(
      resolveGalleryPhotoTakenTime({
        parsedTime: '03:19',
        activeTime: '17:36',
        userEditedTime: true,
      }),
      '17:36',
    );
    assert.equal(
      resolveGalleryPhotoTakenTime({
        parsedTime: '17:36',
        activeTime: '17:36',
        userEditedTime: false,
      }),
      '17:36',
    );
    assert.equal(
      resolveGalleryPhotoTakenTime({
        parsedTime: null,
        activeTime: '17:36',
        userEditedTime: false,
      }),
      '17:36',
    );
  });

  it('selectDefaultCsvMonth skips anomalous future months while keeping them selectable', () => {
    const counts = new Map([
      ['2086-12', 1],
      ['2026-12', 0],
      ['2026-11', 5],
    ]);
    const available = ['2086-12', '2026-12', '2026-11'];
    assert.equal(
      selectDefaultCsvMonth(available, counts, '2026-12', fixedNowMs),
      '2026-11',
    );
    assert.ok(available.includes('2086-12'));

    const onlyFuture = new Map([
      ['2086-12', 1],
      ['2026-12', 0],
    ]);
    assert.equal(
      selectDefaultCsvMonth(['2086-12', '2026-12'], onlyFuture, '2026-12', fixedNowMs),
      '2026-12',
    );
  });

  it('exportRecordsToCsv preserves historical anomalous 2086-12-10 missing record verbatim without hiding', () => {
    const legacyAnom = makeRecord({
      workDate: '2086-12-10',
      clockIn: '17:03',
      clockOut: null,
      manualMissing: true,
    });
    const normal = makeRecord({
      workDate: '2026-12-10',
      clockIn: '07:56',
      clockOut: '17:03',
    });
    const csv = exportRecordsToCsv([normal, legacyAnom], { nowMs: fixedNowMs });
    assert.ok(csv.includes('2026-12-10,工作日,正常出勤'));
    assert.ok(csv.includes('2086-12-10,工作日,缺卡'));
    assert.ok(csv.includes('17:03,,0,'));
  });
});

// ============================================================================
// R1: Monthly Timesheet Model, Privacy Whitelist, Pagination & PNG Share
// ============================================================================
describe('R1 Monthly Timesheet & PNG Share', () => {
  const fixedNowMs = buildLocalMinuteTimestamp('2026-12-20', '12:00');

  it('aligns totals 100% with summarizeWorkRecords and exportRecordsToCsv using Chinese duration format', () => {
    const records = [
      makeRecord({ workDate: '2026-12-01', clockIn: '08:00', clockOut: '17:00', workerName: '张三' }),
      makeRecord({ workDate: '2026-12-02', clockIn: '08:00', clockOut: '19:30', workerName: '张三' }),
      makeRecord({ workDate: '2026-12-03', clockIn: '08:00', clockOut: null, manualMissing: true, workerName: '张三' }),
      makeRecord({
        workDate: '2026-12-04',
        clockIn: null,
        clockInAt: null,
        clockOut: null,
        clockOutAt: null,
        noWork: true,
        workerName: '张三',
      }),
      makeRecord({
        workDate: '2026-12-20',
        clockIn: '08:00',
        clockOut: null,
        clockOutAt: null,
        manualMissing: false,
        workerName: '张三',
      }),
    ];

    const model = buildMonthlyTimesheetModel({
      records,
      month: '2026-12',
      workerName: '张三',
      nowMs: fixedNowMs,
    });
    const expected = summarizeWorkRecords(records, fixedNowMs);

    assert.equal(model.summary.totalMinutes, expected.totalMinutes);
    assert.equal(model.summary.regularMinutes, expected.regularMinutes);
    assert.equal(model.summary.overtimeMinutes, expected.overtimeMinutes);
    assert.equal(model.summary.completeDays, expected.completeDays);
    assert.equal(model.summary.missingDays, 1);
    assert.equal(model.summary.noWorkDays, 1);
    assert.equal(model.summary.activeDays, 1);

    // Cross-check against CSV exported integer minutes
    const csvRows = parseRfc4180Csv(exportRecordsToCsv(records, { nowMs: fixedNowMs })).slice(1);
    const csvTotal = csvRows.reduce((s, r) => s + Number(r[8]), 0);
    const csvReg = csvRows.reduce((s, r) => s + Number(r[9]), 0);
    const csvOt = csvRows.reduce((s, r) => s + Number(r[10]), 0);
    assert.equal(model.summary.totalMinutes, csvTotal);
    assert.equal(model.summary.regularMinutes, csvReg);
    assert.equal(model.summary.overtimeMinutes, csvOt);

    // Non-complete days contribute 0 minutes and render '—'
    for (const dateStr of ['2026-12-03', '2026-12-04', '2026-12-20', '2026-12-05']) {
      const row = model.rows.find((r) => r.date === dateStr);
      assert.equal(row.totalMinutes, 0);
      assert.equal(row.regularText, '—');
      assert.equal(row.overtimeText, '—');
    }

    // Chinese duration only (no 'h'/'m')
    const durationSamples = [
      model.summary.totalText,
      model.summary.regularText,
      model.summary.overtimeText,
      ...model.rows.flatMap((r) => [r.regularText, r.overtimeText]).filter((t) => t !== '—'),
    ];
    for (const text of durationSamples) {
      assert.match(text, /^(?:\d+小时(?:\d+分)?|\d+分)$/);
      assert.ok(!/[hm]/i.test(text), `Unexpected h/m unit in ${text}`);
    }
  });

  it('strictly strips privacy fields (locationName, GPS, photos, note, dayNotes, ruleSnapshot)', () => {
    const secretRecord = makeRecord({
      workDate: '2026-12-08',
      workerName: '李四',
      locationName: '隐私工地_东三环88号',
      lat: 39.912345,
      lng: 116.456789,
      gps: { lat: 39.91, lng: 116.45 },
      note: '秘密备注内容不应出现',
      photos: [{ id: 'p_secret_1', dataUrl: 'data:image/jpeg;base64,AAAA' }],
      photoIds: ['p_secret_1'],
    });

    const model = buildMonthlyTimesheetModel({
      records: [secretRecord],
      month: '2026-12',
      workerName: '李四',
      dayNotes: { '2026-12-08': '当日私密备忘录' },
      nowMs: fixedNowMs,
    });

    const serialized = JSON.stringify(model);
    for (const forbidden of [
      '隐私工地_东三环88号',
      '39.912345',
      '116.456789',
      '秘密备注内容不应出现',
      '当日私密备忘录',
      'p_secret_1',
      'locationName',
      'ruleSnapshot',
      'dayNotes',
      'photoIds',
      '"photos"',
      '"note"',
      '"gps"',
    ]) {
      assert.ok(!serialized.includes(forbidden), `Leaked forbidden field/value: ${forbidden}`);
    }
  });

  it('dynamically paginates 28/30/31-day months with multi-segment shifts without losing or clipping rows', () => {
    const multiSegRecord = makeRecord({
      workDate: '2026-02-10',
      segments: [
        {
          id: 's1',
          clockIn: '08:00',
          clockInAt: buildLocalMinuteTimestamp('2026-02-10', '08:00'),
          clockOut: '11:30',
          clockOutAt: buildLocalMinuteTimestamp('2026-02-10', '11:30'),
        },
        {
          id: 's2',
          clockIn: '13:00',
          clockInAt: buildLocalMinuteTimestamp('2026-02-10', '13:00'),
          clockOut: '17:00',
          clockOutAt: buildLocalMinuteTimestamp('2026-02-10', '17:00'),
        },
        {
          id: 's3',
          clockIn: '18:30',
          clockInAt: buildLocalMinuteTimestamp('2026-02-10', '18:30'),
          clockOut: '21:00',
          clockOutAt: buildLocalMinuteTimestamp('2026-02-10', '21:00'),
        },
      ],
    });

    for (const [ym, expectedDays] of [
      ['2026-02', 28],
      ['2026-04', 30],
      ['2026-12', 31],
    ]) {
      const model = buildMonthlyTimesheetModel({
        records: ym === '2026-02' ? [multiSegRecord] : [],
        month: ym,
        nowMs: fixedNowMs,
      });

      const flattened = model.pages.flatMap((p) => p.rows);
      assert.equal(flattened.length, expectedDays);
      assert.deepEqual(
        flattened.map((r) => r.date),
        model.rows.map((r) => r.date),
      );

      for (let i = 0; i < model.pages.length; i += 1) {
        const page = model.pages[i];
        assert.equal(page.pageNumber, i + 1);
        assert.equal(page.totalPages, model.pages.length);
        assert.equal(page.pageLabel, `第 ${i + 1} / ${model.pages.length} 页`);
        assert.equal(page.showSummary, i === 0);

        const used = page.rows.reduce((sum, r) => sum + r.rowHeight, 0);
        const fixed =
          TIMESHEET_LAYOUT.padY * 2 +
          TIMESHEET_LAYOUT.headerHeight +
          TIMESHEET_LAYOUT.headerGap +
          TIMESHEET_LAYOUT.tableHeaderHeight +
          TIMESHEET_LAYOUT.footerGap +
          TIMESHEET_LAYOUT.footerHeight +
          (page.showSummary ? TIMESHEET_LAYOUT.summaryHeight + TIMESHEET_LAYOUT.summaryGap : 0);
        assert.ok(used <= TIMESHEET_LAYOUT.height - fixed, `Page ${i + 1} overflowed canvas height`);
      }

      if (ym === '2026-02') {
        const segRow = flattened.find((r) => r.date === '2026-02-10');
        assert.equal(segRow.segmentCount, 3);
        assert.equal(getTimesheetRowHeight(segRow), 26 + 3 * 18);
      }
    }

    // Empty rows still produce one valid page
    const emptyPages = paginateTimesheetRows([]);
    assert.equal(emptyPages.length, 1);
    assert.equal(emptyPages[0].pageLabel, '第 1 / 1 页');
  });

  it('handles PNG share success, silent AbortError cancel, partial multi-page fallback, and download fallback', async () => {
    assert.equal(ensurePngFilename('月度工时表 2026-12.jpg'), '2026-12.png');
    const blob1 = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const blob2 = new Blob([new Uint8Array([137, 80, 78, 71, 13])], { type: 'image/png' });
    const file1 = createPngShareFileSync(blob1, 'timesheet_202612_p1.png');
    const file2 = createPngShareFileSync(blob2, 'timesheet_202612_p2.png');
    assert.equal(file1.type, 'image/png');
    assert.equal(file1.name, 'timesheet_202612_p1.png');

    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;

    const setNavigator = (mockNav) => {
      Object.defineProperty(globalThis, 'navigator', {
        value: mockNav,
        configurable: true,
        writable: true,
      });
    };

    try {
      // 1. Web Share succeeds passing strictly { files }
      let sharedPayload = null;
      setNavigator({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
        canShare: () => true,
        share: async (payload) => {
          sharedPayload = payload;
        },
      });
      const okRes = await sharePngFiles([file1, file2]);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.method, 'share');
      assert.deepEqual(Object.keys(sharedPayload), ['files']);
      assert.equal(sharedPayload.files.length, 2);
      assert.equal(sharedPayload.files[0].type, 'image/png');
      assert.ok(sharedPayload.files[0].name.endsWith('.png'));

      // 2. AbortError cancels silently with empty message
      setNavigator({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
        canShare: () => true,
        share: async () => {
          const err = new Error('User cancelled');
          err.name = 'AbortError';
          throw err;
        },
      });
      const cancelRes = await sharePngFiles([file1]);
      assert.equal(cancelRes.ok, false);
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.reason, 'cancelled');
      assert.equal(cancelRes.message, '');

      // 3. Multi-file canShare=false falls back to current single page
      let partialPayload = null;
      setNavigator({
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        canShare: (data) => Array.isArray(data?.files) && data.files.length === 1,
        share: async (payload) => {
          partialPayload = payload;
        },
      });
      const partialRes = await sharePngFiles([file1, file2], { currentPageIndex: 1 });
      assert.equal(partialRes.ok, true);
      assert.equal(partialRes.partialPage, true);
      assert.equal(partialRes.sharedPageIndex, 1);
      assert.equal(partialPayload.files.length, 1);
      assert.equal(partialPayload.files[0].name, 'timesheet_202612_p2.png');

      // 4. canShare=false falls back to PNG download with .png filename & image/png MIME
      const downloads = [];
      const createdUrls = [];
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: {
          body: {
            appendChild: () => {},
            removeChild: () => {},
          },
          createElement: () => {
            const el = {
              href: '',
              download: '',
              style: {},
              click() {
                downloads.push({ href: this.href, download: this.download });
              },
            };
            return el;
          },
        },
      });
      URL.createObjectURL = (b) => {
        createdUrls.push({ type: b.type, name: b.name });
        return `blob:mock-${createdUrls.length}`;
      };
      URL.revokeObjectURL = () => {};

      setNavigator({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        canShare: () => false,
        share: async () => {
          throw new Error('should not be called');
        },
      });
      const dlRes = await sharePngFiles([file1]);
      assert.equal(dlRes.ok, true);
      assert.equal(dlRes.method, 'download');
      assert.equal(downloads.length, 1);
      assert.equal(downloads[0].download, 'timesheet_202612_p1.png');
      assert.equal(createdUrls[0].type, 'image/png');
    } finally {
      if (origNavDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavDesc);
      }
      if (origDocDesc) {
        Object.defineProperty(globalThis, 'document', origDocDesc);
      } else {
        delete globalThis.document;
      }
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });
});


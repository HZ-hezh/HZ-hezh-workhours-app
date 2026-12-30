import {
  isValidDateString,
  validatePlausibleWorkDate,
  parseTimeToMinutes,
  addDays,
  isScheduledWorkday,
} from './date.js';
import {
  DEFAULT_RULE_SNAPSHOT,
  createRuleSnapshot,
  resolveRuleSnapshotForDate,
  applyLunchPreset,
  detectLunchPreset,
  calcWorkHours,
} from './calc.js';

export const CONFLICT_POLICIES = Object.freeze({
  CREATE: 'create',
  APPEND_ATTACHMENTS: 'append_attachments',
  OVERWRITE: 'overwrite',
  SKIP: 'skip',
});

export const ITEM_ROLES = Object.freeze({
  CLOCK_IN: 'clock_in',
  CLOCK_OUT: 'clock_out',
  SEG2_CLOCK_IN: 'seg2_clock_in',
  SEG2_CLOCK_OUT: 'seg2_clock_out',
  ATTACHMENT: 'attachment',
});

const VALID_CONFLICT_POLICIES = new Set(Object.values(CONFLICT_POLICIES));
const VALID_ITEM_ROLES = new Set(Object.values(ITEM_ROLES));
const UNIQUE_SLOT_ROLES = new Set([
  ITEM_ROLES.CLOCK_IN,
  ITEM_ROLES.CLOCK_OUT,
  ITEM_ROLES.SEG2_CLOCK_IN,
  ITEM_ROLES.SEG2_CLOCK_OUT,
]);
const VALID_LOCATION_SOURCES = new Set(['gps', 'last', 'manual', 'empty']);

const EARLY_MORNING_MAX_MINUTES = 480; // 08:00
const LATE_EVENING_MIN_MINUTES = 1080; // 18:00
const MINUTES_PER_DAY = 1440;

function cloneCandidate(cand) {
  if (cand && typeof cand === 'object') {
    return {
      ...cand,
      sources: Array.isArray(cand.sources) ? [...cand.sources] : [],
    };
  }
  return cand;
}

function cloneItem(item, overrides = {}) {
  const next = { ...item, ...overrides };
  if (Array.isArray(next.dateCandidates)) {
    next.dateCandidates = next.dateCandidates.map(cloneCandidate);
  }
  if (Array.isArray(next.timeCandidates)) {
    next.timeCandidates = next.timeCandidates.map(cloneCandidate);
  }
  if (Array.isArray(next.locationCandidates)) {
    next.locationCandidates = next.locationCandidates.map(cloneCandidate);
  }
  if (next.exifCoords && typeof next.exifCoords === 'object') {
    next.exifCoords = { ...next.exifCoords };
  }
  if (next.photoMeta && typeof next.photoMeta === 'object' && !Array.isArray(next.photoMeta)) {
    next.photoMeta = { ...next.photoMeta };
  }
  if (next.dateAnomaly && typeof next.dateAnomaly === 'object' && !Array.isArray(next.dateAnomaly)) {
    next.dateAnomaly = { ...next.dateAnomaly };
  }
  return next;
}

function normalizeLocationName(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '未填写') {
    return '';
  }
  return trimmed;
}

function normalizeLocationSource(name, source) {
  if (!name) {
    return 'empty';
  }
  if (typeof source === 'string' && VALID_LOCATION_SOURCES.has(source) && source !== 'empty') {
    return source;
  }
  return 'manual';
}

function mergeGroupLocationCandidates(existingCandidates = [], items = []) {
  const byKey = new Map();

  const addCandidate = (value, sources) => {
    const cleanVal = normalizeLocationName(value);
    if (!cleanVal) {
      return;
    }
    const key = cleanVal.toLowerCase();
    const normalizedSources = Array.isArray(sources)
      ? sources.filter((s) => typeof s === 'string' && s.trim())
      : [];
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { value: cleanVal, sources: [...new Set(normalizedSources)] });
    } else {
      for (const s of normalizedSources) {
        if (!existing.sources.includes(s)) {
          existing.sources.push(s);
        }
      }
    }
  };

  if (Array.isArray(existingCandidates)) {
    for (const cand of existingCandidates) {
      if (typeof cand === 'string') {
        addCandidate(cand, []);
      } else if (cand && typeof cand === 'object') {
        addCandidate(cand.value, cand.sources);
      }
    }
  }

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (Array.isArray(item.locationCandidates)) {
      for (const cand of item.locationCandidates) {
        if (typeof cand === 'string') {
          addCandidate(cand, []);
        } else if (cand && typeof cand === 'object') {
          addCandidate(cand.value, cand.sources);
        }
      }
    }
    const itemLocName = normalizeLocationName(item.locationName);
    if (itemLocName) {
      const inferredSource = item.locationSource === 'gps' ? 'EXIF_GPS' : 'PHOTO_META';
      addCandidate(itemLocName, [inferredSource]);
    }
  }

  return Array.from(byKey.values());
}

function deriveDayLocationFromItems(items = []) {
  const locationCandidates = mergeGroupLocationCandidates([], items);
  let locationName = '';
  let locationSource = 'empty';
  let exifCoords = null;

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (!locationName) {
      const cleanName = normalizeLocationName(item.locationName);
      if (cleanName) {
        locationName = cleanName;
        locationSource = normalizeLocationSource(cleanName, item.locationSource);
      }
    }
    if (!exifCoords && item.exifCoords && typeof item.exifCoords === 'object') {
      exifCoords = { ...item.exifCoords };
    }
  }

  if (!locationName && locationCandidates.length > 0) {
    locationName = locationCandidates[0].value;
    locationSource =
      locationCandidates[0].sources.includes('EXIF_GPS') ||
      locationCandidates[0].sources.includes('OFFLINE_GEO') ||
      locationCandidates[0].sources.includes('REVERSE_GEO')
        ? 'gps'
        : 'manual';
  }

  return {
    locationName,
    locationSource,
    locationCandidates,
    exifCoords,
  };
}

function getPendingReason(item, { autoArchiveDateOnly = false, nowMs = Date.now() } = {}) {
  if (item.dateConfirmedByUser !== true) {
    if (item.dateAnomaly || item.dateConflictReason === 'abnormal_date') {
      return 'abnormal_date';
    }
    if (item.dateConflictReason === 'ocr_exif_date_mismatch') {
      return 'date_conflict';
    }
    if (
      isValidDateString(item.workDate) &&
      !validatePlausibleWorkDate(item.workDate, nowMs).plausible
    ) {
      return 'abnormal_date';
    }
  }
  if (autoArchiveDateOnly) {
    if (!isValidDateString(item.workDate)) {
      return Array.isArray(item.dateCandidates) && item.dateCandidates.length > 1
        ? 'conflict'
        : 'missing_date';
    }
    return null;
  }
  if (item.hasConflict === true) {
    return 'conflict';
  }
  if (!isValidDateString(item.workDate)) {
    return 'missing_date';
  }
  if (parseTimeToMinutes(item.time) === null) {
    return 'missing_time';
  }
  return null;
}

function getItemSortKey(item) {
  const mins = parseTimeToMinutes(item.time);
  if (mins === null) {
    return Number.POSITIVE_INFINITY;
  }
  return item.isOvernightMerged ? mins + MINUTES_PER_DAY : mins;
}

function compareItemsByTimeAndId(a, b) {
  const keyA = getItemSortKey(a);
  const keyB = getItemSortKey(b);
  if (keyA !== keyB) {
    return keyA - keyB;
  }
  const idA = String(a.id ?? '');
  const idB = String(b.id ?? '');
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

function autoAssignRolesForItems(items) {
  const timed = [];
  const untimed = [];

  for (const item of items) {
    if (parseTimeToMinutes(item.time) === null) {
      untimed.push(cloneItem(item, { role: ITEM_ROLES.ATTACHMENT }));
    } else {
      timed.push(cloneItem(item));
    }
  }

  timed.sort(compareItemsByTimeAndId);
  untimed.sort(compareItemsByTimeAndId);

  if (timed.length === 1) {
    timed[0] = cloneItem(timed[0], {
      role: timed[0].isOvernightMerged ? ITEM_ROLES.CLOCK_OUT : ITEM_ROLES.CLOCK_IN,
    });
  } else if (timed.length >= 2) {
    for (let i = 0; i < timed.length; i += 1) {
      let role = ITEM_ROLES.ATTACHMENT;
      if (i === 0) {
        role = ITEM_ROLES.CLOCK_IN;
      } else if (i === timed.length - 1) {
        role = ITEM_ROLES.CLOCK_OUT;
      }
      timed[i] = cloneItem(timed[i], { role });
    }
  }

  return [...timed, ...untimed];
}

function assignTwoSegmentRolesForItems(items) {
  const timed = [];
  const untimed = [];

  for (const item of items) {
    if (parseTimeToMinutes(item.time) === null) {
      untimed.push(cloneItem(item, { role: ITEM_ROLES.ATTACHMENT }));
    } else {
      timed.push(cloneItem(item));
    }
  }

  timed.sort(compareItemsByTimeAndId);
  untimed.sort(compareItemsByTimeAndId);

  if (timed.length < 4) {
    return null;
  }

  // Split at the widest interior break gap (for 4 items, splitIdx === 1 -> [0,1] and [2,3])
  let bestSplitIdx = 1;
  let bestGap = -1;
  for (let k = 1; k <= timed.length - 3; k += 1) {
    const gap = getItemSortKey(timed[k + 1]) - getItemSortKey(timed[k]);
    if (gap > bestGap) {
      bestGap = gap;
      bestSplitIdx = k;
    }
  }

  for (let i = 0; i < timed.length; i += 1) {
    let role = ITEM_ROLES.ATTACHMENT;
    if (i === 0) {
      role = ITEM_ROLES.CLOCK_IN;
    } else if (i === bestSplitIdx) {
      role = ITEM_ROLES.CLOCK_OUT;
    } else if (i === bestSplitIdx + 1) {
      role = ITEM_ROLES.SEG2_CLOCK_IN;
    } else if (i === timed.length - 1) {
      role = ITEM_ROLES.SEG2_CLOCK_OUT;
    }
    timed[i] = cloneItem(timed[i], { role });
  }

  return [...timed, ...untimed];
}

/**
 * Extracts shift segment definitions from a batch day group (1 segment by default,
 * or 2 segments when splitTwoSegments is enabled).
 */
export function extractBatchDaySegments(group, existingByDate) {
  const items = Array.isArray(group?.items) ? group.items : [];
  const seg1InItem = items.find(
    (it) => it.role === ITEM_ROLES.CLOCK_IN && parseTimeToMinutes(it.time) !== null,
  );
  const seg1OutItem = items.find(
    (it) => it.role === ITEM_ROLES.CLOCK_OUT && parseTimeToMinutes(it.time) !== null,
  );
  const seg2InItem = items.find(
    (it) => it.role === ITEM_ROLES.SEG2_CLOCK_IN && parseTimeToMinutes(it.time) !== null,
  );
  const seg2OutItem = items.find(
    (it) => it.role === ITEM_ROLES.SEG2_CLOCK_OUT && parseTimeToMinutes(it.time) !== null,
  );

  const segments = [];

  let seg1In = seg1InItem ? seg1InItem.time : null;
  const seg1Out = seg1OutItem ? seg1OutItem.time : null;

  // Preserve existing clockIn when an overnight clock_out was merged onto an existing record
  if (!seg1InItem && seg1OutItem && seg1OutItem.isOvernightMerged && existingByDate) {
    const existing = existingByDate[group.workDate];
    if (existing && parseTimeToMinutes(existing.clockIn) !== null) {
      seg1In = existing.clockIn;
    }
  }

  if (seg1In !== null || seg1Out !== null) {
    segments.push({
      id: 'seg_1',
      clockIn: seg1In,
      clockOut: seg1Out,
      inItemId: seg1InItem?.id ?? null,
      outItemId: seg1OutItem?.id ?? null,
    });
  }

  if (seg2InItem || seg2OutItem) {
    segments.push({
      id: 'seg_2',
      clockIn: seg2InItem ? seg2InItem.time : null,
      clockOut: seg2OutItem ? seg2OutItem.time : null,
      inItemId: seg2InItem?.id ?? null,
      outItemId: seg2OutItem?.id ?? null,
    });
  }

  return segments;
}

function computePreviewState(group, existingByDate) {
  const segments = extractBatchDaySegments(group, existingByDate);
  const completeSegments = segments.filter((s) => s.clockIn !== null && s.clockOut !== null);

  if (completeSegments.length === 0) {
    return { previewCalc: null, segmentOverlapError: null };
  }

  try {
    const previewCalc =
      completeSegments.length === 1
        ? calcWorkHours({
            clockIn: completeSegments[0].clockIn,
            clockOut: completeSegments[0].clockOut,
            ruleSnapshot: group.ruleSnapshot,
          })
        : calcWorkHours({
            segments: completeSegments.map((s) => ({
              clockIn: s.clockIn,
              clockOut: s.clockOut,
            })),
            ruleSnapshot: group.ruleSnapshot,
          });
    return { previewCalc, segmentOverlapError: null };
  } catch {
    return {
      previewCalc: null,
      segmentOverlapError: '两段班次时间存在重叠或顺序错误，请调整照片角色',
    };
  }
}

function createDayGroup(
  workDate,
  items,
  {
    existingByDate,
    defaultRuleSnapshot,
    dayOverrides,
    weekendWorkMode = 'overtime',
    baseLunchStart,
    useExistingRule = false,
  },
) {
  const scheduledWorkday = isScheduledWorkday(workDate, dayOverrides);
  const existing = existingByDate ? existingByDate[workDate] : undefined;
  const hasExistingRecord = Boolean(existing);

  const ruleSnapshot = resolveRuleSnapshotForDate(workDate, {
    defaultRuleSnapshot,
    dayOverrides,
    weekendWorkMode,
    existingRuleSnapshot: existing?.ruleSnapshot ?? null,
    useExistingRule,
  });

  const lunchPreset = detectLunchPreset(ruleSnapshot, baseLunchStart);
  const conflictPolicy = hasExistingRecord
    ? CONFLICT_POLICIES.APPEND_ATTACHMENTS
    : CONFLICT_POLICIES.CREATE;

  const derivedLocation = deriveDayLocationFromItems(items);

  const group = {
    workDate,
    scheduledWorkday,
    ruleSnapshot,
    lunchPreset,
    items,
    splitTwoSegments: false,
    segmentOverlapError: null,
    hasExistingRecord,
    conflictPolicy,
    locationName: derivedLocation.locationName,
    locationSource: derivedLocation.locationSource,
    locationCandidates: derivedLocation.locationCandidates,
    exifCoords: derivedLocation.exifCoords,
    locationEditedByUser: false,
    previewCalc: null,
    overnightSuggestion: null,
  };

  const preview = computePreviewState(group, existingByDate);
  group.previewCalc = preview.previewCalc;
  group.segmentOverlapError = preview.segmentOverlapError;
  return group;
}

function attachOvernightSuggestions(dayGroups, existingByDate) {
  const groupByDate = new Map();
  for (const group of dayGroups) {
    groupByDate.set(group.workDate, group);
  }

  return dayGroups.map((curr) => {
    const prevDate = addDays(curr.workDate, -1);

    const earlyCandidates = curr.items
      .filter((it) => {
        if (it.isOvernightMerged) return false;
        const mins = parseTimeToMinutes(it.time);
        return mins !== null && mins <= EARLY_MORNING_MAX_MINUTES;
      })
      .sort(compareItemsByTimeAndId);

    const earlyItem = earlyCandidates[0] ?? null;
    if (!earlyItem) {
      return { ...curr, overnightSuggestion: null };
    }

    const prevGroup = groupByDate.get(prevDate);
    const prevAlreadyHasOvernightOut = Boolean(
      prevGroup &&
        prevGroup.items.some(
          (it) => it.isOvernightMerged && it.role === ITEM_ROLES.CLOCK_OUT,
        ),
    );

    let prevHasLateCard = false;
    if (!prevAlreadyHasOvernightOut) {
      if (prevGroup) {
        prevHasLateCard = prevGroup.items.some((it) => {
          if (it.isOvernightMerged) return false;
          const mins = parseTimeToMinutes(it.time);
          return mins !== null && mins >= LATE_EVENING_MIN_MINUTES;
        });
      }
      if (!prevHasLateCard && existingByDate && existingByDate[prevDate]) {
        const ex = existingByDate[prevDate];
        const exInMin =
          ex && typeof ex.clockIn === 'string' ? parseTimeToMinutes(ex.clockIn) : null;
        const hasNoClockOut =
          ex && (ex.clockOut === null || ex.clockOut === undefined || ex.clockOut === '');
        if (exInMin !== null && exInMin >= LATE_EVENING_MIN_MINUTES && hasNoClockOut) {
          prevHasLateCard = true;
        }
      }
    }

    if (!prevHasLateCard) {
      return { ...curr, overnightSuggestion: null };
    }

    const targetLabel = prevDate.slice(5);
    return {
      ...curr,
      overnightSuggestion: {
        targetDate: prevDate,
        targetLabel,
        buttonText: `归入 ${targetLabel} 作为跨夜下班`,
        itemId: earlyItem.id,
        itemTime: earlyItem.time,
      },
    };
  });
}

function sortDayGroups(dayGroups) {
  return [...dayGroups].sort((a, b) => {
    if (a.workDate < b.workDate) return -1;
    if (a.workDate > b.workDate) return 1;
    return 0;
  });
}

function assertValidPlan(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.dayGroups) || !Array.isArray(plan.pendingItems)) {
    throw new TypeError('Invalid batch import plan');
  }
}

function reassignItemsForGroup(items, splitTwoSegments) {
  const twoSegments = splitTwoSegments ? assignTwoSegmentRolesForItems(items) : null;
  const manualRoles = new Map();
  for (const item of items) {
    if (!item.roleManuallyAssigned) continue;
    if (item.role === ITEM_ROLES.ATTACHMENT ||
        (parseTimeToMinutes(item.time) !== null &&
          (twoSegments || (item.role !== ITEM_ROLES.SEG2_CLOCK_IN && item.role !== ITEM_ROLES.SEG2_CLOCK_OUT)))) {
      manualRoles.set(item.id, item.role);
    }
  }
  const claimedSlots = new Set([...manualRoles.values()].filter(role => UNIQUE_SLOT_ROLES.has(role)));
  const assigned = (twoSegments || autoAssignRolesForItems(items)).map(item => {
    const manual = manualRoles.get(item.id);
    return {
      ...item,
      role: manual ?? (claimedSlots.has(item.role) ? ITEM_ROLES.ATTACHMENT : item.role),
      roleManuallyAssigned: Boolean(manual),
    };
  });
  return { items: assigned, splitTwoSegments: Boolean(twoSegments) };
}

export function buildBatchImportPlan(items, options = {}) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }

  const existingByDate =
    options.existingByDate && typeof options.existingByDate === 'object'
      ? { ...options.existingByDate }
      : {};
  const dayOverrides =
    options.dayOverrides && typeof options.dayOverrides === 'object'
      ? { ...options.dayOverrides }
      : {};
  const weekendWorkMode = options.weekendWorkMode === 'normal' ? 'normal' : 'overtime';
  const defaultRuleSnapshot = createRuleSnapshot(
    options.defaultRuleSnapshot ?? DEFAULT_RULE_SNAPSHOT,
  );
  const baseLunchStart = options.baseLunchStart ?? defaultRuleSnapshot.lunchStart ?? '12:00';
  if (parseTimeToMinutes(baseLunchStart) === null) {
    throw new RangeError(`Invalid baseLunchStart: ${baseLunchStart}`);
  }

  const autoArchiveDateOnly = Boolean(options.autoArchiveDateOnly);
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const pendingItems = [];
  const groupedItems = new Map();

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new TypeError('Each batch item must be an object');
    }

    const pendingReason = getPendingReason(rawItem, { autoArchiveDateOnly, nowMs });
    if (pendingReason !== null) {
      pendingItems.push(cloneItem(rawItem, { pendingReason }));
      continue;
    }

    const dateKey = rawItem.workDate;
    if (!groupedItems.has(dateKey)) {
      groupedItems.set(dateKey, []);
    }
    groupedItems.get(dateKey).push(
      cloneItem(rawItem, {
        isOvernightMerged: false,
        needsTimeAdjust: parseTimeToMinutes(rawItem.time) === null,
      }),
    );
  }

  const sortedDates = Array.from(groupedItems.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const rawGroups = sortedDates.map((workDate) => {
    const assigned = autoAssignRolesForItems(groupedItems.get(workDate));
    return createDayGroup(workDate, assigned, {
      existingByDate,
      defaultRuleSnapshot,
      dayOverrides,
      weekendWorkMode,
      baseLunchStart,
    });
  });

  const dayGroups = attachOvernightSuggestions(rawGroups, existingByDate);

  return {
    dayGroups,
    pendingItems,
    baseLunchStart,
    existingByDate,
    defaultRuleSnapshot,
    dayOverrides,
    weekendWorkMode,
    autoArchiveDateOnly,
  };
}

export function setBatchDayLunchPreset(plan, workDate, preset) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }

  let found = false;
  const nextDayGroups = plan.dayGroups.map((group) => {
    if (group.workDate !== workDate) {
      return group;
    }
    found = true;
    const ruleSnapshot = applyLunchPreset(group.ruleSnapshot, preset, plan.baseLunchStart);
    const lunchPreset = detectLunchPreset(ruleSnapshot, plan.baseLunchStart);
    const updated = {
      ...group,
      ruleSnapshot,
      lunchPreset,
    };
    const preview = computePreviewState(updated, plan.existingByDate);
    updated.previewCalc = preview.previewCalc;
    updated.segmentOverlapError = preview.segmentOverlapError;
    return updated;
  });

  if (!found) {
    throw new Error(`Day group not found: ${workDate}`);
  }

  return {
    ...plan,
    dayGroups: nextDayGroups,
  };
}

/**
 * Toggles manual 2-segment split mode on a batch day group.
 * Default is single-segment pairing (earliest=clock_in, latest=clock_out, middle=attachment).
 * Enabling split requires >= 4 timed photos on that date; disabling restores default single-segment pairing.
 */
export function toggleBatchDayTwoSegments(plan, workDate, forceEnabled) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }

  let found = false;
  const nextDayGroups = plan.dayGroups.map((group) => {
    if (group.workDate !== workDate) {
      return group;
    }
    found = true;
    const nextEnabled =
      typeof forceEnabled === 'boolean' ? forceEnabled : !Boolean(group.splitTwoSegments);

    let nextItems;
    if (nextEnabled) {
      const assignedTwo = assignTwoSegmentRolesForItems(group.items);
      if (!assignedTwo) {
        throw new RangeError('至少需要 4 张带时间的照片才能拆分为两段上班');
      }
      nextItems = assignedTwo;
    } else {
      nextItems = autoAssignRolesForItems(group.items);
    }

    const updated = {
      ...group,
      splitTwoSegments: nextEnabled,
      items: nextItems.map(item => ({ ...item, roleManuallyAssigned: false })),
    };
    const preview = computePreviewState(updated, plan.existingByDate);
    updated.previewCalc = preview.previewCalc;
    updated.segmentOverlapError = preview.segmentOverlapError;
    return updated;
  });

  if (!found) {
    throw new Error(`Day group not found: ${workDate}`);
  }

  return {
    ...plan,
    dayGroups: attachOvernightSuggestions(nextDayGroups, plan.existingByDate),
  };
}

export function setBatchItemRole(plan, workDate, itemId, newRole) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }
  if (!VALID_ITEM_ROLES.has(newRole)) {
    throw new RangeError(`Invalid item role: ${newRole}`);
  }

  let groupFound = false;
  const updatedGroups = plan.dayGroups.map((group) => {
    if (group.workDate !== workDate) {
      return group;
    }
    groupFound = true;

    const targetItem = group.items.find((it) => it.id === itemId);
    if (!targetItem) {
      throw new Error(`Item not found in ${workDate}: ${itemId}`);
    }
    if (UNIQUE_SLOT_ROLES.has(newRole) && parseTimeToMinutes(targetItem.time) === null) {
      throw new RangeError(`Cannot assign role "${newRole}" to item without valid time`);
    }

    const nextItems = group.items.map((it) => {
      if (it.id === itemId) {
        return cloneItem(it, { role: newRole, roleManuallyAssigned: true });
      }
      if (UNIQUE_SLOT_ROLES.has(newRole) && it.role === newRole) {
        return cloneItem(it, { role: ITEM_ROLES.ATTACHMENT, roleManuallyAssigned: true });
      }
      return it;
    });

    const hasSeg2 = nextItems.some(
      (it) => it.role === ITEM_ROLES.SEG2_CLOCK_IN || it.role === ITEM_ROLES.SEG2_CLOCK_OUT,
    );

    const updated = {
      ...group,
      splitTwoSegments: hasSeg2 ? true : Boolean(group.splitTwoSegments),
      items: nextItems,
    };
    const preview = computePreviewState(updated, plan.existingByDate);
    updated.previewCalc = preview.previewCalc;
    updated.segmentOverlapError = preview.segmentOverlapError;
    return updated;
  });

  if (!groupFound) {
    throw new Error(`Day group not found: ${workDate}`);
  }

  return {
    ...plan,
    dayGroups: attachOvernightSuggestions(updatedGroups, plan.existingByDate),
  };
}

export function setBatchDayConflictPolicy(plan, workDate, policy) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }
  if (!VALID_CONFLICT_POLICIES.has(policy)) {
    throw new RangeError(`Invalid conflict policy: ${policy}`);
  }

  let found = false;
  const nextDayGroups = plan.dayGroups.map((group) => {
    if (group.workDate !== workDate) {
      return group;
    }
    found = true;

    if (group.hasExistingRecord && policy === CONFLICT_POLICIES.CREATE) {
      throw new RangeError('Cannot set conflict policy to "create" when an existing record exists');
    }
    if (
      !group.hasExistingRecord &&
      policy !== CONFLICT_POLICIES.CREATE &&
      policy !== CONFLICT_POLICIES.SKIP
    ) {
      throw new RangeError(`Conflict policy "${policy}" requires an existing record`);
    }

    return {
      ...group,
      conflictPolicy: policy,
    };
  });

  if (!found) {
    throw new Error(`Day group not found: ${workDate}`);
  }

  return {
    ...plan,
    dayGroups: nextDayGroups,
  };
}

function refreshGroupLocationFields(
  group,
  nextItems,
  { adoptIfEmpty = false, preserveExifCoords = true } = {},
) {
  const derived = deriveDayLocationFromItems(nextItems);
  const existingName = normalizeLocationName(group.locationName);
  const edited = Boolean(group.locationEditedByUser);

  let locationName = existingName;
  let locationSource = existingName
    ? normalizeLocationSource(existingName, group.locationSource)
    : 'empty';

  if (adoptIfEmpty && !edited && !existingName && derived.locationName) {
    locationName = derived.locationName;
    locationSource = derived.locationSource;
  }

  const exifCoords = preserveExifCoords
    ? group.exifCoords
      ? { ...group.exifCoords }
      : derived.exifCoords
    : derived.exifCoords;

  return {
    locationName,
    locationSource,
    locationCandidates: derived.locationCandidates,
    exifCoords,
    locationEditedByUser: edited,
  };
}

export function applyOvernightMerge(plan, fromDate, itemId, targetDate) {
  assertValidPlan(plan);
  if (!isValidDateString(fromDate)) {
    throw new RangeError(`Invalid fromDate: ${fromDate}`);
  }
  if (!isValidDateString(targetDate)) {
    throw new RangeError(`Invalid targetDate: ${targetDate}`);
  }
  if (targetDate !== addDays(fromDate, -1)) {
    throw new RangeError(`targetDate (${targetDate}) must be the day before fromDate (${fromDate})`);
  }

  const fromGroup = plan.dayGroups.find((g) => g.workDate === fromDate);
  if (!fromGroup) {
    throw new Error(`Source day group not found: ${fromDate}`);
  }

  const sourceItem = fromGroup.items.find((it) => it.id === itemId);
  if (!sourceItem) {
    throw new Error(`Item not found in ${fromDate}: ${itemId}`);
  }
  if (parseTimeToMinutes(sourceItem.time) === null) {
    throw new RangeError(`Cannot merge item without valid time: ${itemId}`);
  }

  const existingTargetGroup = plan.dayGroups.find((g) => g.workDate === targetDate);
  const hasExistingTargetRecord = Boolean(plan.existingByDate && plan.existingByDate[targetDate]);
  if (!existingTargetGroup && !hasExistingTargetRecord) {
    throw new Error(`Target date not found in dayGroups or existingByDate: ${targetDate}`);
  }

  const mergedItem = cloneItem(sourceItem, {
    workDate: targetDate,
    originalWorkDate: sourceItem.originalWorkDate ?? fromDate,
    role: ITEM_ROLES.CLOCK_OUT,
    roleManuallyAssigned: true,
    isOvernightMerged: true,
  });

  const nextGroups = [];

  for (const group of plan.dayGroups) {
    if (group.workDate === fromDate) {
      const remaining = group.items.filter((it) => it.id !== itemId);
      if (remaining.length > 0) {
        const reassigned = reassignItemsForGroup(remaining, Boolean(group.splitTwoSegments));
        const updatedFrom = {
          ...group,
          items: reassigned.items,
          splitTwoSegments: reassigned.splitTwoSegments,
          ...refreshGroupLocationFields(group, reassigned.items, {
            adoptIfEmpty: false,
            preserveExifCoords: false,
          }),
        };
        const preview = computePreviewState(updatedFrom, plan.existingByDate);
        updatedFrom.previewCalc = preview.previewCalc;
        updatedFrom.segmentOverlapError = preview.segmentOverlapError;
        nextGroups.push(updatedFrom);
      }
      continue;
    }

    if (group.workDate === targetDate) {
      const demoted = group.items.map((it) =>
        it.role === ITEM_ROLES.CLOCK_OUT
          ? cloneItem(it, { role: ITEM_ROLES.ATTACHMENT })
          : cloneItem(it),
      );
      const nextTargetItems = [...demoted, mergedItem].sort(compareItemsByTimeAndId);
      const updatedTarget = {
        ...group,
        items: nextTargetItems,
        ...refreshGroupLocationFields(group, nextTargetItems, {
          adoptIfEmpty: true,
          preserveExifCoords: true,
        }),
      };
      const preview = computePreviewState(updatedTarget, plan.existingByDate);
      updatedTarget.previewCalc = preview.previewCalc;
      updatedTarget.segmentOverlapError = preview.segmentOverlapError;
      nextGroups.push(updatedTarget);
      continue;
    }

    nextGroups.push(group);
  }

  if (!existingTargetGroup) {
    const newTargetGroup = createDayGroup(targetDate, [mergedItem], {
      existingByDate: plan.existingByDate,
      defaultRuleSnapshot: plan.defaultRuleSnapshot,
      dayOverrides: plan.dayOverrides,
      weekendWorkMode: plan.weekendWorkMode,
      baseLunchStart: plan.baseLunchStart,
      useExistingRule: true,
    });
    nextGroups.push(newTargetGroup);
  }

  const sorted = sortDayGroups(nextGroups);
  return {
    ...plan,
    dayGroups: attachOvernightSuggestions(sorted, plan.existingByDate),
  };
}

export function resolvePendingBatchItem(
  plan,
  itemId,
  { workDate, time = null, asAttachment = false } = {},
) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }

  const pendingIndex = plan.pendingItems.findIndex((it) => it.id === itemId);
  if (pendingIndex === -1) {
    throw new Error(`Pending item not found: ${itemId}`);
  }

  const normalizedTime = time === undefined ? null : time;
  if (asAttachment) {
    if (normalizedTime !== null && parseTimeToMinutes(normalizedTime) === null) {
      throw new RangeError(`Invalid time: ${normalizedTime}`);
    }
  } else if (parseTimeToMinutes(normalizedTime) === null) {
    throw new RangeError(`Valid time is required unless asAttachment is true: ${normalizedTime}`);
  }

  const pendingItem = plan.pendingItems[pendingIndex];
  const { pendingReason: _removedReason, ...restItem } = pendingItem;
  const resolvedItem = cloneItem(restItem, {
    workDate,
    time: normalizedTime,
    hasConflict: false,
    dateAnomaly: null,
    dateConflictReason: null,
    needsDateReview: false,
    dateConfirmedByUser: true,
    isOvernightMerged: false,
    role: asAttachment ? ITEM_ROLES.ATTACHMENT : ITEM_ROLES.CLOCK_IN,
  });

  const nextPendingItems = [
    ...plan.pendingItems.slice(0, pendingIndex),
    ...plan.pendingItems.slice(pendingIndex + 1),
  ];

  const existingGroup = plan.dayGroups.find((g) => g.workDate === workDate);
  let nextGroups;

  if (existingGroup) {
    nextGroups = plan.dayGroups.map((group) => {
      if (group.workDate !== workDate) {
        return group;
      }
      const combined = [...group.items.map((it) => cloneItem(it)), resolvedItem];
      const reassigned = asAttachment
        ? { items: combined.sort(compareItemsByTimeAndId), splitTwoSegments: Boolean(group.splitTwoSegments) }
        : reassignItemsForGroup(combined, Boolean(group.splitTwoSegments));
      const updated = {
        ...group,
        items: reassigned.items,
        splitTwoSegments: reassigned.splitTwoSegments,
        ...refreshGroupLocationFields(group, reassigned.items, {
          adoptIfEmpty: true,
          preserveExifCoords: true,
        }),
      };
      const preview = computePreviewState(updated, plan.existingByDate);
      updated.previewCalc = preview.previewCalc;
      updated.segmentOverlapError = preview.segmentOverlapError;
      return updated;
    });
  } else {
    const initialItems = asAttachment
      ? [resolvedItem]
      : autoAssignRolesForItems([resolvedItem]);
    const newGroup = createDayGroup(workDate, initialItems, {
      existingByDate: plan.existingByDate,
      defaultRuleSnapshot: plan.defaultRuleSnapshot,
      dayOverrides: plan.dayOverrides,
      weekendWorkMode: plan.weekendWorkMode,
      baseLunchStart: plan.baseLunchStart,
    });
    nextGroups = sortDayGroups([...plan.dayGroups, newGroup]);
  }

  return {
    ...plan,
    pendingItems: nextPendingItems,
    dayGroups: attachOvernightSuggestions(nextGroups, plan.existingByDate),
  };
}

/**
 * Immutably updates a day group's locationName and locationSource and marks it user-edited
 * so subsequent incremental merges never overwrite the user's choice.
 */
export function setBatchDayLocation(plan, workDate, locationName, locationSource) {
  assertValidPlan(plan);
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${workDate}`);
  }

  const trimmedName = typeof locationName === 'string' ? locationName.trim() : '';
  const nextSource = trimmedName
    ? normalizeLocationSource(trimmedName, locationSource)
    : 'empty';

  let found = false;
  const nextDayGroups = plan.dayGroups.map((group) => {
    if (group.workDate !== workDate) {
      return group;
    }
    found = true;
    return {
      ...group,
      locationName: trimmedName,
      locationSource: nextSource,
      locationEditedByUser: true,
    };
  });

  if (!found) {
    throw new Error(`Day group not found: ${workDate}`);
  }

  return {
    ...plan,
    dayGroups: nextDayGroups,
  };
}

/**
 * Immutably merges newly parsed batch items into an existing batch plan without losing
 * previously imported photos or user edits (lunchPreset, ruleSnapshot, conflictPolicy,
 * locationName/locationEditedByUser, already-merged overnight items, splitTwoSegments).
 * If existingPlan is null/undefined, delegates directly to buildBatchImportPlan.
 */
export function mergeBatchItemsIntoPlan(existingPlan, newItems, options = {}) {
  if (!Array.isArray(newItems)) {
    throw new TypeError('newItems must be an array');
  }

  if (!existingPlan) {
    return buildBatchImportPlan(newItems, options);
  }

  assertValidPlan(existingPlan);

  const existingByDate =
    options.existingByDate && typeof options.existingByDate === 'object'
      ? { ...options.existingByDate }
      : existingPlan.existingByDate && typeof existingPlan.existingByDate === 'object'
        ? { ...existingPlan.existingByDate }
        : {};
  const dayOverrides =
    options.dayOverrides && typeof options.dayOverrides === 'object'
      ? { ...options.dayOverrides }
      : existingPlan.dayOverrides && typeof existingPlan.dayOverrides === 'object'
        ? { ...existingPlan.dayOverrides }
        : {};
  const weekendWorkMode =
    options.weekendWorkMode !== undefined
      ? options.weekendWorkMode === 'normal'
        ? 'normal'
        : 'overtime'
      : existingPlan.weekendWorkMode === 'normal'
        ? 'normal'
        : 'overtime';
  const defaultRuleSnapshot = createRuleSnapshot(
    options.defaultRuleSnapshot ?? existingPlan.defaultRuleSnapshot ?? DEFAULT_RULE_SNAPSHOT,
  );
  const baseLunchStart =
    options.baseLunchStart ?? existingPlan.baseLunchStart ?? defaultRuleSnapshot.lunchStart ?? '12:00';
  if (parseTimeToMinutes(baseLunchStart) === null) {
    throw new RangeError(`Invalid baseLunchStart: ${baseLunchStart}`);
  }

  const autoArchiveDateOnly =
    options.autoArchiveDateOnly !== undefined
      ? Boolean(options.autoArchiveDateOnly)
      : Boolean(existingPlan.autoArchiveDateOnly);
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const appendedPending = [];
  const newGroupedByDate = new Map();

  for (const rawItem of newItems) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new TypeError('Each batch item must be an object');
    }
    const pendingReason = getPendingReason(rawItem, { autoArchiveDateOnly, nowMs });
    if (pendingReason !== null) {
      appendedPending.push(cloneItem(rawItem, { pendingReason }));
      continue;
    }
    const dateKey = rawItem.workDate;
    if (!newGroupedByDate.has(dateKey)) {
      newGroupedByDate.set(dateKey, []);
    }
    newGroupedByDate.get(dateKey).push(
      cloneItem(rawItem, {
        isOvernightMerged: false,
        needsTimeAdjust: parseTimeToMinutes(rawItem.time) === null,
      }),
    );
  }

  const existingDates = new Set();
  const nextGroups = [];

  for (const group of existingPlan.dayGroups) {
    existingDates.add(group.workDate);
    if (!newGroupedByDate.has(group.workDate)) {
      nextGroups.push(group);
      continue;
    }

    const added = newGroupedByDate.get(group.workDate);
    const combined = [...group.items.map((it) => cloneItem(it)), ...added];
    const reassigned = reassignItemsForGroup(combined, Boolean(group.splitTwoSegments));
    const updatedGroup = {
      ...group,
      items: reassigned.items,
      splitTwoSegments: reassigned.splitTwoSegments,
      ...refreshGroupLocationFields(group, reassigned.items, {
        adoptIfEmpty: true,
        preserveExifCoords: true,
      }),
    };
    const preview = computePreviewState(updatedGroup, existingByDate);
    updatedGroup.previewCalc = preview.previewCalc;
    updatedGroup.segmentOverlapError = preview.segmentOverlapError;
    nextGroups.push(updatedGroup);
  }

  for (const [workDate, addedItems] of newGroupedByDate.entries()) {
    if (existingDates.has(workDate)) {
      continue;
    }
    const assigned = autoAssignRolesForItems(addedItems);
    const newGroup = createDayGroup(workDate, assigned, {
      existingByDate,
      defaultRuleSnapshot,
      dayOverrides,
      weekendWorkMode,
      baseLunchStart,
    });
    nextGroups.push(newGroup);
  }

  const sortedGroups = sortDayGroups(nextGroups);
  const dayGroups = attachOvernightSuggestions(sortedGroups, existingByDate);

  return {
    ...existingPlan,
    dayGroups,
    pendingItems: [...existingPlan.pendingItems, ...appendedPending],
    baseLunchStart,
    existingByDate,
    defaultRuleSnapshot,
    dayOverrides,
    weekendWorkMode,
    autoArchiveDateOnly,
  };
}

/**
 * Immutably removes a single batch item (from either pendingItems or any dayGroup).
 * Drops any dayGroup that becomes empty, cleanly re-assigns roles & previewCalc for
 * affected non-empty groups, and recomputes overnightSuggestion across remaining groups.
 */
export function removeBatchItem(plan, itemId) {
  assertValidPlan(plan);

  const pendingIndex = plan.pendingItems.findIndex((it) => it.id === itemId);
  if (pendingIndex !== -1) {
    return {
      ...plan,
      pendingItems: [
        ...plan.pendingItems.slice(0, pendingIndex),
        ...plan.pendingItems.slice(pendingIndex + 1),
      ],
    };
  }

  let found = false;
  const nextGroups = [];

  for (const group of plan.dayGroups) {
    if (!group.items.some((it) => it.id === itemId)) {
      nextGroups.push(group);
      continue;
    }
    found = true;
    const remaining = group.items.filter((it) => it.id !== itemId);
    if (remaining.length === 0) {
      continue;
    }
    const reassigned = reassignItemsForGroup(remaining, Boolean(group.splitTwoSegments));
    const updatedGroup = {
      ...group,
      items: reassigned.items,
      splitTwoSegments: reassigned.splitTwoSegments,
      ...refreshGroupLocationFields(group, reassigned.items, {
        adoptIfEmpty: false,
        preserveExifCoords: false,
      }),
    };
    const preview = computePreviewState(updatedGroup, plan.existingByDate);
    updatedGroup.previewCalc = preview.previewCalc;
    updatedGroup.segmentOverlapError = preview.segmentOverlapError;
    nextGroups.push(updatedGroup);
  }

  if (!found) {
    return plan;
  }

  return {
    ...plan,
    dayGroups: attachOvernightSuggestions(nextGroups, plan.existingByDate),
  };
}

/**
 * Inline fine-tuning for any single photo in either pendingItems or dayGroups:
 * updating workDate automatically moves/archives the item into that date's group
 * (no extra confirmation buttons needed); updating time immediately re-pairs and recalculates.
 */
export function updateBatchItemFields(
  plan,
  itemId,
  { workDate, time, locationName, locationSource } = {},
) {
  assertValidPlan(plan);

  // Locate item in pendingItems or dayGroups
  let sourceItem = null;
  let sourceDate = null;
  const pendingIndex = plan.pendingItems.findIndex((it) => it.id === itemId);
  if (pendingIndex !== -1) {
    sourceItem = plan.pendingItems[pendingIndex];
  } else {
    for (const g of plan.dayGroups) {
      const hit = g.items.find((it) => it.id === itemId);
      if (hit) {
        sourceItem = hit;
        sourceDate = g.workDate;
        break;
      }
    }
  }

  if (!sourceItem) {
    throw new Error(`Batch item not found: ${itemId}`);
  }

  const nextWorkDate =
    workDate !== undefined
      ? workDate && isValidDateString(workDate)
        ? workDate
        : null
      : sourceItem.workDate;

  let nextTime = sourceItem.time ?? null;
  if (time !== undefined) {
    if (time === null || time === '') {
      nextTime = null;
    } else if (parseTimeToMinutes(time) !== null) {
      nextTime = time;
    } else {
      throw new RangeError(`Invalid time: ${String(time)}`);
    }
  }

  const nextLocationName =
    locationName !== undefined ? normalizeLocationName(locationName) : sourceItem.locationName;
  const nextLocationSource =
    locationName !== undefined
      ? normalizeLocationSource(nextLocationName, locationSource)
      : sourceItem.locationSource;

  const dateConfirmed =
    workDate !== undefined && isValidDateString(nextWorkDate)
      ? true
      : Boolean(sourceItem.dateConfirmedByUser);

  const { pendingReason: _removedReason, ...restSource } = sourceItem;
  const updatedItem = cloneItem(restSource, {
    workDate: nextWorkDate,
    time: nextTime,
    locationName: nextLocationName,
    locationSource: nextLocationSource,
    hasConflict: false,
    ...(dateConfirmed
      ? {
          dateAnomaly: null,
          dateConflictReason: null,
          needsDateReview: false,
          dateConfirmedByUser: true,
        }
      : {}),
    isOvernightMerged: sourceDate && nextWorkDate === sourceDate ? Boolean(sourceItem.isOvernightMerged) : false,
    roleManuallyAssigned: sourceDate === nextWorkDate && Boolean(sourceItem.roleManuallyAssigned),
    needsTimeAdjust: parseTimeToMinutes(nextTime) === null,
  });

  // Case A: Still no valid workDate -> keep/update inside pendingItems
  if (!isValidDateString(nextWorkDate)) {
    const reason = getPendingReason(updatedItem, { autoArchiveDateOnly: true }) || 'missing_date';
    const pendingClone = cloneItem(updatedItem, { pendingReason: reason });
    if (pendingIndex !== -1) {
      const nextPending = plan.pendingItems.map((it, idx) =>
        idx === pendingIndex ? pendingClone : it,
      );
      return { ...plan, pendingItems: nextPending };
    }
    const stripped = removeBatchItem(plan, itemId);
    return {
      ...stripped,
      pendingItems: [...stripped.pendingItems, pendingClone],
    };
  }

  // Case B: Item stays in the same dayGroup -> update in place and re-pair cleanly
  if (sourceDate === nextWorkDate) {
    const nextGroups = plan.dayGroups.map((group) => {
      if (group.workDate !== nextWorkDate) {
        return group;
      }
      const replaced = group.items.map((it) => (it.id === itemId ? updatedItem : cloneItem(it)));
      const reassigned = reassignItemsForGroup(replaced, Boolean(group.splitTwoSegments));
      const updatedGroup = {
        ...group,
        items: reassigned.items,
        splitTwoSegments: reassigned.splitTwoSegments,
        ...refreshGroupLocationFields(group, reassigned.items, {
          adoptIfEmpty: true,
          preserveExifCoords: true,
        }),
      };
      const preview = computePreviewState(updatedGroup, plan.existingByDate);
      updatedGroup.previewCalc = preview.previewCalc;
      updatedGroup.segmentOverlapError = preview.segmentOverlapError;
      return updatedGroup;
    });
    return {
      ...plan,
      dayGroups: attachOvernightSuggestions(nextGroups, plan.existingByDate),
    };
  }

  // Case C: Moving from pendingItems or another dayGroup into nextWorkDate -> remove then merge cleanly!
  const withoutItem = removeBatchItem(plan, itemId);
  return mergeBatchItemsIntoPlan(withoutItem, [updatedItem], {
    autoArchiveDateOnly: true,
  });
}

/**
 * Collects active raw `contentHash` values currently present in a batch plan
 * (across both `pendingItems` and `dayGroups`). Returns an empty Set when plan is null/empty.
 */
export function collectPlanPhotoHashes(plan) {
  return new Set(collectPlanPhotoHashSources(plan).keys());
}

/**
 * Collects a Map of `contentHash -> { source: 'plan', fileName, workDate }` for all items
 * currently present in a batch plan so duplicate banners can identify exact conflict sources.
 */
export function collectPlanPhotoHashSources(plan) {
  const sources = new Map();
  if (!plan || typeof plan !== 'object') {
    return sources;
  }
  for (const item of plan.pendingItems || []) {
    if (typeof item?.contentHash === 'string' && item.contentHash.trim()) {
      const h = item.contentHash.trim();
      if (!sources.has(h)) {
        sources.set(h, {
          source: 'plan',
          fileName: item.fileName || '未命名照片',
          workDate: null,
        });
      }
    }
  }
  for (const group of plan.dayGroups || []) {
    for (const item of group?.items || []) {
      if (typeof item?.contentHash === 'string' && item.contentHash.trim()) {
        const h = item.contentHash.trim();
        if (!sources.has(h)) {
          sources.set(h, {
            source: 'plan',
            fileName: item.fileName || '未命名照片',
            workDate: group?.workDate || null,
          });
        }
      }
    }
  }
  return sources;
}

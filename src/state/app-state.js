/**
 * Central reactive application state store for the workhours app.
 * Manages IndexedDB synchronization, active shift scanning, formal stats, draft/PWA update guard,
 * anti-double-submit protection, and all UI actions.
 */

import {
  isValidDateString,
  formatLocalDate,
  formatLocalTime,
  getWeekRange,
  floorTimestampToMinute,
  isScheduledWorkday,
  parseTimeToMinutes,
} from '../core/date.js';
import { CALC_VERSION, validateDayOverrides, assertValid } from '../core/validate.js';
import {
  createRuleSnapshot,
  resolveRuleSnapshotForDate,
  recalculateRecordWithGlobalRule,
} from '../core/calc.js';
import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  applyTimeEdit,
  scanActiveShifts,
  summarizeWorkRecords,
} from '../core/status.js';
import {
  exportRecordsToCsv,
} from '../core/export.js';
import {
  DEFAULT_SETTINGS,
  loadAllState,
  recordLastBackupAt,
  getPhotoBlobUrl,
  saveShiftTransaction,
  attachPhotoToSegmentSlotTransaction,
  updatePhotoPurposeTransaction,
  updatePhotoMetadataTransaction,
  saveDayNoteTransaction,
  addAttachmentPhotoTransaction,
  deletePhotoTransaction,
  deleteDayTransaction,
  saveSettingsAndOverrides,
  saveSettingsAndSyncHistoryTransaction,
  saveLocationsList,
  findDuplicatePhoto as findDuplicatePhotoInList,
  getActivePhotoHashes as getActivePhotoHashesFromDb,
  computeRegisteredPhotoStats,
  cleanupPhotosOlderThanMonths,
  exportBackupJsonString,
  restoreBackupJsonOverwrite,
  commitBatchPlanTransaction,
} from '../core/storage.js';

function indexRecordsByDate(records) {
  const map = {};
  for (let i = 0; i < records.length; i += 1) {
    map[records[i].workDate] = records[i];
  }
  return map;
}

function indexPhotosByDate(photos) {
  const map = {};
  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    if (!map[p.workDate]) {
      map[p.workDate] = [];
    }
    map[p.workDate].push(p);
  }
  return map;
}

function indexPhotosById(photos) {
  const map = {};
  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    if (p && typeof p.id === 'string') {
      map[p.id] = p;
    }
  }
  return map;
}

function computeDerivedFields(records, photos, nowMs) {
  const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : Date.now();
  const todayDate = formatLocalDate(new Date(effectiveNow));
  const weekRange = getWeekRange(todayDate);
  const monthPrefix = todayDate.slice(0, 7);

  const activeScan = scanActiveShifts(records, effectiveNow);

  const todayRecords = [];
  const weekRecords = [];
  const monthRecords = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (rec.workDate === todayDate) {
      todayRecords.push(rec);
    }
    if (rec.workDate >= weekRange.start && rec.workDate <= weekRange.end) {
      weekRecords.push(rec);
    }
    if (rec.workDate.slice(0, 7) === monthPrefix) {
      monthRecords.push(rec);
    }
  }

  const stats = {
    today: summarizeWorkRecords(todayRecords, effectiveNow),
    week: summarizeWorkRecords(weekRecords, effectiveNow),
    month: summarizeWorkRecords(monthRecords, effectiveNow),
    weekRange,
    monthPrefix,
  };

  const photoStats = computeRegisteredPhotoStats(photos);

  return {
    nowMs: effectiveNow,
    todayDate,
    activeScan,
    activeRecords: activeScan.activeRecords,
    activeCount: activeScan.activeCount,
    hasActiveConflict: activeScan.hasConflict,
    statusByDate: activeScan.statusByDate,
    stats,
    photoStats,
  };
}

/**
 * Creates the central reactive application store.
 */
export function createAppStore() {
  const listeners = new Set();
  const activeDraftKeys = new Set();
  let applyPwaUpdateFn = null;
  let pwaBannerDismissed = false;
  let lifecycleBound = false;
  let refreshIntervalId = null;
  let initPromise = null;

  const initialNow = Date.now();
  const initialDerived = computeDerivedFields([], [], initialNow);

  let state = {
    initialized: false,
    loading: false,
    saving: false,
    records: [],
    recordsByDate: {},
    photos: [],
    photosByDate: {},
    photosById: {},
    locations: [],
    settings: {
      ...DEFAULT_SETTINGS,
      defaultRuleSnapshot: createRuleSnapshot(DEFAULT_SETTINGS.defaultRuleSnapshot),
    },
    dayOverrides: {},
    dayNotes: {},
    lastBackupAt: null,
    ...initialDerived,
    hasPendingDraft: false,
    activeDraftKeys: [],
    pwaUpdateReady: false,
    showPwaUpdateBanner: false,
  };

  function getNowMs() {
    const offset = Number.isSafeInteger(state.settings?.clockOffsetMs)
      ? state.settings.clockOffsetMs
      : 0;
    return Date.now() + offset;
  }

  function notify() {
    for (const listener of listeners) {
      listener(state);
    }
  }

  function setState(patch) {
    state = {
      ...state,
      ...patch,
    };
    notify();
    return state;
  }

  async function withSaveLock(actionFn) {
    if (state.saving) {
      const err = new Error('正在保存中，请稍候');
      err.code = 'SAVE_IN_PROGRESS';
      throw err;
    }
    setState({ saving: true });
    try {
      return await actionFn();
    } finally {
      setState({ saving: false });
    }
  }

  function refreshDerivedState(nowMs) {
    const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
    const derived = computeDerivedFields(state.records, state.photos, effectiveNow);
    return setState(derived);
  }

  async function reloadFromDb(nowMs) {
    const loaded = await loadAllState();
    const recordsByDate = indexRecordsByDate(loaded.records);
    const photosByDate = indexPhotosByDate(loaded.photos);
    const photosById = indexPhotosById(loaded.photos);
    const loadedOffset = Number.isSafeInteger(loaded.settings?.clockOffsetMs)
      ? loaded.settings.clockOffsetMs
      : 0;
    const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : Date.now() + loadedOffset;
    const derived = computeDerivedFields(loaded.records, loaded.photos, effectiveNow);

    return setState({
      records: loaded.records,
      recordsByDate,
      photos: loaded.photos,
      photosByDate,
      photosById,
      locations: loaded.locations,
      settings: loaded.settings,
      dayOverrides: loaded.dayOverrides,
      dayNotes: loaded.dayNotes || {},
      lastBackupAt: loaded.lastBackupAt ?? null,
      ...derived,
    });
  }

  const handlePageShow = () => {
    store.refreshDerivedState();
  };

  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      store.refreshDerivedState();
    }
  };

  function bindLifecycleListeners() {
    if (lifecycleBound) {
      return;
    }
    lifecycleBound = true;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pageshow', handlePageShow);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof setInterval === 'function') {
      refreshIntervalId = setInterval(() => {
        store.refreshDerivedState();
      }, 60000);
    }
  }

  function destroy() {
    if (!lifecycleBound) {
      return;
    }
    lifecycleBound = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pageshow', handlePageShow);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (refreshIntervalId !== null) {
      clearInterval(refreshIntervalId);
      refreshIntervalId = null;
    }
  }

  async function init() {
    if (state.initialized) {
      return state;
    }
    if (initPromise) {
      return initPromise;
    }
    setState({ loading: true });
    initPromise = (async () => {
      try {
        await reloadFromDb();
        bindLifecycleListeners();
        return setState({ initialized: true, loading: false });
      } catch (err) {
        setState({ loading: false });
        throw err;
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('subscribe listener must be a function');
    }
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function beginDraft(key = 'default') {
    const normalizedKey = String(key || 'default');
    activeDraftKeys.add(normalizedKey);
    const hasPendingDraft = activeDraftKeys.size > 0;
    setState({
      hasPendingDraft,
      activeDraftKeys: Array.from(activeDraftKeys),
      showPwaUpdateBanner: hasPendingDraft ? false : state.showPwaUpdateBanner,
    });
  }

  function endDraft(key = 'default') {
    const normalizedKey = String(key || 'default');
    const wasPending = activeDraftKeys.size > 0;
    activeDraftKeys.delete(normalizedKey);
    const hasPendingDraft = activeDraftKeys.size > 0;
    const shouldRevealBanner =
      wasPending && !hasPendingDraft && state.pwaUpdateReady && !pwaBannerDismissed;

    setState({
      hasPendingDraft,
      activeDraftKeys: Array.from(activeDraftKeys),
      showPwaUpdateBanner: shouldRevealBanner ? true : state.showPwaUpdateBanner,
    });
  }

  function notifyPwaUpdateAvailable(applyUpdateFn) {
    applyPwaUpdateFn = typeof applyUpdateFn === 'function' ? applyUpdateFn : null;
    pwaBannerDismissed = false;
    const hasPendingDraft = activeDraftKeys.size > 0;
    setState({
      pwaUpdateReady: true,
      showPwaUpdateBanner: !hasPendingDraft,
    });
  }

  async function triggerPwaUpdate() {
    setState({ showPwaUpdateBanner: false });
    if (typeof applyPwaUpdateFn === 'function') {
      return applyPwaUpdateFn(true);
    }
    return undefined;
  }

  function dismissPwaUpdateBanner() {
    pwaBannerDismissed = true;
    setState({ showPwaUpdateBanner: false });
  }

  async function clockIn({
    workDate,
    clockIn: clockInInput,
    workerName,
    locationName,
    locationSource,
    coords = null,
    photo = null,
    note = '',
    ruleSnapshot = null,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const targetWorkDate = workDate || formatLocalDate(new Date(effectiveNow));
      const clockInTime =
        clockInInput || formatLocalTime(new Date(floorTimestampToMinute(effectiveNow)));

      const scheduledWorkday = isScheduledWorkday(targetWorkDate, state.dayOverrides);
      const effectiveRuleSnapshot = ruleSnapshot
        ? createRuleSnapshot(ruleSnapshot)
        : resolveRuleSnapshotForDate(targetWorkDate, {
            defaultRuleSnapshot: state.settings.defaultRuleSnapshot,
            dayOverrides: state.dayOverrides,
            weekendWorkMode: state.settings.weekendWorkMode,
          });

      const finalWorkerName =
        typeof workerName === 'string' ? workerName.trim() : state.settings.workerName;
      const finalLocationName = typeof locationName === 'string' ? locationName.trim() : '';
      const finalLocationSource =
        locationSource || (finalLocationName.length > 0 ? 'manual' : 'empty');
      const finalNote = typeof note === 'string' ? note : '';

      const photoToSave = photo
        ? {
            ...photo,
            purpose: photo.purpose || 'clock_in',
            source: photo.source || 'camera',
            takenTime: photo.takenTime ?? clockInTime,
            workerName: photo.workerName ?? finalWorkerName,
            locationName: photo.locationName ?? finalLocationName,
            createdAt: photo.createdAt ?? effectiveNow,
          }
        : null;

      const record = {
        workDate: targetWorkDate,
        clockIn: clockInTime,
        clockInAt: null,
        clockOut: null,
        clockOutAt: null,
        segments: [
          {
            id: 'seg_1',
            clockIn: clockInTime,
            clockInAt: null,
            clockOut: null,
            clockOutAt: null,
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: photoToSave ? 'present' : 'missing_photo',
            outPhotoState: null,
          },
        ],
        scheduledWorkday,
        manualMissing: false,
        noWork: false,
        ruleSnapshot: effectiveRuleSnapshot,
        calcVersion: CALC_VERSION,
        workerName: finalWorkerName,
        locationName: finalLocationName,
        locationSource: finalLocationSource,
        note: finalNote,
        createdAt: effectiveNow,
        updatedAt: effectiveNow,
      };

      const locationConfirm =
        finalLocationName.length > 0
          ? { name: finalLocationName, coords, nowMs: effectiveNow }
          : null;

      const settingsPatch =
        state.settings.workerName === '' && finalWorkerName.length > 0
          ? { workerName: finalWorkerName }
          : null;

      const saved = await saveShiftTransaction({
        record,
        isStrictlyNew: true,
        photo: photoToSave,
        photoBinding: photoToSave ? { segmentId: 'seg_1', slot: 'in' } : null,
        locationConfirm,
        settingsPatch,
      });

      await reloadFromDb(effectiveNow);
      return saved;
    });
  }

  async function startNextSegment({
    deferOutId = null,
    reviewedRecord,
    workDate,
    clockIn: clockInInput,
    workerName,
    locationName,
    locationSource,
    coords = null,
    photo = null,
    note,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const activeCheck = scanActiveShifts(state.records, effectiveNow);

      const targetWorkDate = workDate || formatLocalDate(new Date(effectiveNow));
      const existing = state.recordsByDate[targetWorkDate] ?? null;
      if (!existing) {
        throw new Error(`当日（${targetWorkDate}）尚未有班次记录，请直接上班打卡`);
      }

      const currentStatus = deriveRecordStatus(existing, effectiveNow);
      const existingSegments = getRecordSegments(existing);
      const last = existingSegments.at(-1);
      const continuing = deferOutId && activeCheck.activeCount === 1 &&
        currentStatus === RECORD_STATUS.ACTIVE && last?.id === deferOutId;
      const ended = currentStatus === RECORD_STATUS.COMPLETE ||
        (last?.clockOut && existingSegments.some(s => s.deferredOut));
      if (!continuing && (deferOutId || activeCheck.activeCount || !ended)) {
        throw new Error('班次已变更，请重新打开打卡页核对');
      }
      const clockInTime =
        clockInInput || formatLocalTime(new Date(floorTimestampToMinute(effectiveNow)));
      let seq = existingSegments.length + 1;
      while (existingSegments.some(s => s.id === 'seg_' + seq)) seq++;
      const nextSegmentId = 'seg_' + seq;

      const finalWorkerName =
        typeof workerName === 'string'
          ? workerName.trim()
          : (existing.workerName ?? state.settings.workerName);
      const finalLocationName =
        typeof locationName === 'string' ? locationName.trim() : (existing.locationName ?? '');
      const finalLocationSource = resolveLocationSource(
        locationSource,
        finalLocationName,
        existing,
      );
      const finalNote = typeof note === 'string' && note.trim().length > 0
        ? note.trim()
        : (existing.note ?? '');

      const photoToSave = photo
        ? {
            ...photo,
            purpose: photo.purpose || 'clock_in',
            source: photo.source || 'camera',
            takenTime: photo.takenTime ?? clockInTime,
            workerName: photo.workerName ?? finalWorkerName,
            locationName: photo.locationName ?? finalLocationName,
            createdAt: photo.createdAt ?? effectiveNow,
          }
        : null;

      const nextSegments = [
        ...existingSegments.slice(0, -1),
        continuing ? { ...last, deferredOut: true } : last,
        {
          id: nextSegmentId,
          clockIn: clockInTime,
          clockInAt: null,
          clockOut: null,
          clockOutAt: null,
          inPhotoId: null,
          outPhotoId: null,
          inPhotoState: photoToSave ? 'present' : 'missing_photo',
          outPhotoState: null,
        },
      ];

      const record = {
        ...existing,
        segments: nextSegments,
        clockIn: nextSegments[0]?.clockIn ?? clockInTime,
        clockOut: null,
        manualMissing: false,
        noWork: false,
        workerName: finalWorkerName,
        locationName: finalLocationName,
        locationSource: finalLocationSource,
        note: finalNote,
        updatedAt: effectiveNow,
      };

      const locationConfirm =
        finalLocationName.length > 0
          ? { name: finalLocationName, coords, nowMs: effectiveNow }
          : null;

      const saved = await saveShiftTransaction({
        record,
        reviewedRecord: reviewedRecord || existing,
        isStrictlyNew: false,
        photo: photoToSave,
        photoBinding: photoToSave ? { segmentId: nextSegmentId, slot: 'in' } : null,
        locationConfirm,
      });

      await reloadFromDb(effectiveNow);
      return saved;
    });
  }

  function resolveLocationSource(explicitSource, finalLocationName, existing) {
    if (typeof explicitSource === 'string' && explicitSource.length > 0) {
      return explicitSource;
    }
    if (finalLocationName.length === 0) {
      return 'empty';
    }
    if (
      existing &&
      existing.locationName === finalLocationName &&
      typeof existing.locationSource === 'string' &&
      existing.locationSource !== 'empty'
    ) {
      return existing.locationSource;
    }
    return 'manual';
  }

  async function clockOut({
    reviewedRecord,
    targetWorkDate,
    clockInIfNew = null,
    clockOut: clockOutInput,
    ruleSnapshot = null,
    workerName,
    locationName,
    locationSource,
    coords = null,
    photo = null,
    note,
    manualMissing,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const workDate = targetWorkDate || formatLocalDate(new Date(effectiveNow));
      const clockOutTime =
        clockOutInput || formatLocalTime(new Date(floorTimestampToMinute(effectiveNow)));

      const existing = state.recordsByDate[workDate] ?? null;
      const existingSegments = existing ? getRecordSegments(existing) : [];

      const scheduledWorkday = existing
        ? existing.scheduledWorkday
        : isScheduledWorkday(workDate, state.dayOverrides);

      const effectiveRuleSnapshot = ruleSnapshot
        ? createRuleSnapshot(ruleSnapshot)
        : existing?.ruleSnapshot
          ? createRuleSnapshot(existing.ruleSnapshot)
          : resolveRuleSnapshotForDate(workDate, {
              defaultRuleSnapshot: state.settings.defaultRuleSnapshot,
              dayOverrides: state.dayOverrides,
              weekendWorkMode: state.settings.weekendWorkMode,
            });

      const finalWorkerName =
        typeof workerName === 'string'
          ? workerName.trim()
          : (existing?.workerName ?? state.settings.workerName);
      const finalLocationName =
        typeof locationName === 'string' ? locationName.trim() : (existing?.locationName ?? '');
      const finalLocationSource = resolveLocationSource(
        locationSource,
        finalLocationName,
        existing,
      );
      const finalNote = typeof note === 'string' ? note : (existing?.note ?? '');

      const photoToSave = photo
        ? {
            ...photo,
            purpose: photo.purpose || 'clock_out',
            source: photo.source || 'camera',
            takenTime: photo.takenTime ?? clockOutTime,
            workerName: photo.workerName ?? finalWorkerName,
            locationName: photo.locationName ?? finalLocationName,
            createdAt: photo.createdAt ?? effectiveNow,
          }
        : null;

      let nextSegments;
      let targetSegmentId = 'seg_1';
      let hasClockIn = false;

      if (existingSegments.length > 0) {
        const lastIdx = existingSegments.length - 1;
        const lastSeg = existingSegments[lastIdx];
        targetSegmentId = lastSeg.id || `seg_${lastIdx + 1}`;
        const segClockIn = lastSeg.clockIn ?? (clockInIfNew || null);
        hasClockIn = segClockIn !== null;
        nextSegments = existingSegments.map((seg, idx) =>
          idx === lastIdx
            ? {
                ...seg,
                id: targetSegmentId,
                clockIn: segClockIn,
                clockOut: clockOutTime,
                outPhotoId: photoToSave ? null : (seg.outPhotoId ?? null),
                outPhotoState: photoToSave ? 'present' : (seg.outPhotoId ? seg.outPhotoState : 'missing_photo'),
              }
            : seg,
        );
      } else {
        const segClockIn = clockInIfNew || null;
        hasClockIn = segClockIn !== null;
        nextSegments = [
          {
            id: 'seg_1',
            clockIn: segClockIn,
            clockInAt: null,
            clockOut: clockOutTime,
            clockOutAt: null,
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: segClockIn !== null ? 'missing_photo' : null,
            outPhotoState: photoToSave ? 'present' : 'missing_photo',
          },
        ];
      }

      const record = {
        ...(existing ?? {}),
        workDate,
        clockIn: nextSegments[0]?.clockIn ?? null,
        clockInAt: null,
        clockOut: clockOutTime,
        clockOutAt: null,
        segments: nextSegments,
        scheduledWorkday,
        manualMissing: !hasClockIn ? Boolean(manualMissing ?? true) : false,
        noWork: false,
        ruleSnapshot: effectiveRuleSnapshot,
        calcVersion: CALC_VERSION,
        workerName: finalWorkerName,
        locationName: finalLocationName,
        locationSource: finalLocationSource,
        note: finalNote,
        createdAt: existing?.createdAt ?? effectiveNow,
        updatedAt: effectiveNow,
      };

      const locationConfirm =
        finalLocationName.length > 0
          ? { name: finalLocationName, coords, nowMs: effectiveNow }
          : null;

      const saved = await saveShiftTransaction({
        record,
        isStrictlyNew: !existing,
        reviewedRecord: reviewedRecord || existing,
        photo: photoToSave,
        photoBinding: photoToSave ? { segmentId: targetSegmentId, slot: 'out' } : null,
        locationConfirm,
      });

      await reloadFromDb(effectiveNow);
      return saved;
    });
  }

  async function markNoWork({
    workDate,
    mode = 'zero',
    workerName,
    locationName,
    locationSource,
    coords = null,
    photo = null,
    note,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const targetWorkDate = workDate || formatLocalDate(new Date(effectiveNow));
      const existing = state.recordsByDate[targetWorkDate] ?? null;

      const scheduledWorkday = existing
        ? existing.scheduledWorkday
        : isScheduledWorkday(targetWorkDate, state.dayOverrides);

      const effectiveRuleSnapshot = existing?.ruleSnapshot
        ? createRuleSnapshot(existing.ruleSnapshot)
        : createRuleSnapshot(
            state.settings.defaultRuleSnapshot,
            scheduledWorkday ? {} : { dayMode: 'overtime_all' },
          );

      const finalWorkerName =
        typeof workerName === 'string'
          ? workerName.trim()
          : (existing?.workerName ?? state.settings.workerName);
      const finalLocationName =
        typeof locationName === 'string' ? locationName.trim() : (existing?.locationName ?? '');
      const finalLocationSource = resolveLocationSource(
        locationSource,
        finalLocationName,
        existing,
      );

      const nowTimeStr = formatLocalTime(new Date(floorTimestampToMinute(effectiveNow)));
      let record;

      if (mode === 'wait_time') {
        if (!existing || parseTimeToMinutes(existing.clockIn) === null) {
          throw new Error('当日尚未上班打卡，无法按等待时间结算工时');
        }
        const finalNote =
          typeof note === 'string' && note.trim().length > 0 ? note.trim() : '没活早退';
        record = {
          ...existing,
          workDate: targetWorkDate,
          clockIn: existing.clockIn,
          clockInAt: null,
          clockOut: nowTimeStr,
          clockOutAt: null,
          scheduledWorkday,
          manualMissing: false,
          noWork: false,
          ruleSnapshot: effectiveRuleSnapshot,
          calcVersion: CALC_VERSION,
          workerName: finalWorkerName,
          locationName: finalLocationName,
          locationSource: finalLocationSource,
          note: finalNote,
          createdAt: existing.createdAt ?? effectiveNow,
          updatedAt: effectiveNow,
        };
      } else if (mode === 'zero') {
        const finalNote = typeof note === 'string' ? note.trim() : (existing?.note ?? '');
        record = {
          ...(existing ?? {}),
          workDate: targetWorkDate,
          clockIn: existing?.clockIn ?? null,
          clockInAt: null,
          clockOut: null,
          clockOutAt: null,
          scheduledWorkday,
          manualMissing: false,
          noWork: true,
          ruleSnapshot: effectiveRuleSnapshot,
          calcVersion: CALC_VERSION,
          workerName: finalWorkerName,
          locationName: finalLocationName,
          locationSource: finalLocationSource,
          note: finalNote,
          createdAt: existing?.createdAt ?? effectiveNow,
          updatedAt: effectiveNow,
        };
      } else {
        throw new RangeError(`Unsupported no-work mode: ${String(mode)}`);
      }

      const photoToSave = photo
        ? {
            ...photo,
            purpose: photo.purpose || 'no_work',
            source: photo.source || 'camera',
            takenTime: photo.takenTime ?? nowTimeStr,
            workerName: photo.workerName ?? finalWorkerName,
            locationName: photo.locationName ?? finalLocationName,
            createdAt: photo.createdAt ?? effectiveNow,
          }
        : null;

      const locationConfirm =
        finalLocationName.length > 0
          ? { name: finalLocationName, coords, nowMs: effectiveNow }
          : null;

      const saved = await saveShiftTransaction({
        record,
        isStrictlyNew: false,
        photo: photoToSave,
        locationConfirm,
      });

      await reloadFromDb(effectiveNow);
      return saved;
    });
  }

  async function recordCompOff({
    workDate,
    mode = 'rest',
    note = '',
    customOvertimeWindows = null,
    workerName,
    locationName,
    locationSource,
    coords = null,
    photo = null,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const targetWorkDate = workDate || formatLocalDate(new Date(effectiveNow));
      if (!isValidDateString(targetWorkDate)) {
        throw new RangeError(`Invalid workDate: ${String(targetWorkDate)}`);
      }
      if (mode !== 'rest' && mode !== 'makeup') {
        throw new RangeError(`Unsupported comp-off mode: ${String(mode)}`);
      }

      const trimmedNote = typeof note === 'string' ? note.trim() : '';
      const existing = state.recordsByDate[targetWorkDate] ?? null;

      if (mode === 'rest') {
        const nextOverrides = {
          ...state.dayOverrides,
          [targetWorkDate]: false,
        };
        assertValid(validateDayOverrides(nextOverrides), 'Invalid dayOverrides');

        const effectiveRuleSnapshot = createRuleSnapshot(
          existing?.ruleSnapshot ?? state.settings.defaultRuleSnapshot,
          { dayMode: 'normal' },
        );
        const finalWorkerName =
          typeof workerName === 'string'
            ? workerName.trim()
            : (existing?.workerName ?? state.settings.workerName);
        const finalLocationName =
          typeof locationName === 'string' ? locationName.trim() : (existing?.locationName ?? '');
        const finalLocationSource = resolveLocationSource(
          locationSource,
          finalLocationName,
          existing,
        );
        const nowTimeStr = formatLocalTime(new Date(floorTimestampToMinute(effectiveNow)));

        const record = {
          ...(existing ?? {}),
          workDate: targetWorkDate,
          clockIn: existing?.clockIn ?? null,
          clockInAt: null,
          clockOut: null,
          clockOutAt: null,
          scheduledWorkday: false,
          manualMissing: false,
          noWork: true,
          ruleSnapshot: effectiveRuleSnapshot,
          calcVersion: CALC_VERSION,
          workerName: finalWorkerName,
          locationName: finalLocationName,
          locationSource: finalLocationSource,
          note: trimmedNote || '调休',
          createdAt: existing?.createdAt ?? effectiveNow,
          updatedAt: effectiveNow,
        };

        const photoToSave = photo
          ? {
              ...photo,
              purpose: photo.purpose || 'comp_off',
              source: photo.source || 'camera',
              takenTime: photo.takenTime ?? nowTimeStr,
              workerName: photo.workerName ?? finalWorkerName,
              locationName: photo.locationName ?? finalLocationName,
              createdAt: photo.createdAt ?? effectiveNow,
            }
          : null;

        const locationConfirm =
          finalLocationName.length > 0
            ? { name: finalLocationName, coords, nowMs: effectiveNow }
            : null;

        const saved = await saveShiftTransaction({
          record,
          isStrictlyNew: false,
          photo: photoToSave,
          locationConfirm,
          dayOverride: false,
        });

        await reloadFromDb(effectiveNow);
        return {
          workDate: targetWorkDate,
          mode,
          dayOverrides: nextOverrides,
          record: saved.record,
          photo: saved.photo,
          photos: saved.photos,
        };
      }

      // mode === 'makeup' (调休补班)
      const nextOverrides = {
        ...state.dayOverrides,
        [targetWorkDate]: true,
      };
      assertValid(validateDayOverrides(nextOverrides), 'Invalid dayOverrides');

      const hasCustomWindows =
        Array.isArray(customOvertimeWindows) && customOvertimeWindows.length > 0;
      if (customOvertimeWindows !== null && customOvertimeWindows !== undefined) {
        if (!Array.isArray(customOvertimeWindows)) {
          throw new TypeError('customOvertimeWindows must be an array when provided');
        }
        if (hasCustomWindows) {
          // Validate customOvertimeWindows before writing to IndexedDB.
          createRuleSnapshot(state.settings.defaultRuleSnapshot, {
            dayMode: 'custom_overtime',
            customOvertimeWindows,
          });
        }
      }

      let savedRecord = null;
      if (existing) {
        let nextRuleSnapshot;
        if (hasCustomWindows) {
          nextRuleSnapshot = createRuleSnapshot(existing.ruleSnapshot, {
            dayMode: 'custom_overtime',
            customOvertimeWindows,
          });
        } else if (!existing.scheduledWorkday && existing.ruleSnapshot?.dayMode === 'overtime_all') {
          nextRuleSnapshot = createRuleSnapshot(existing.ruleSnapshot, {
            dayMode: 'normal',
          });
        } else {
          nextRuleSnapshot = createRuleSnapshot(existing.ruleSnapshot);
        }

        const updatedRecord = {
          ...existing,
          scheduledWorkday: true,
          noWork: false,
          ruleSnapshot: nextRuleSnapshot,
          note: trimmedNote.length > 0 ? trimmedNote : (existing.note ?? ''),
          updatedAt: effectiveNow,
        };

        const saved = await saveShiftTransaction({
          record: updatedRecord,
          isStrictlyNew: false,
          dayOverride: true,
        });
        savedRecord = saved.record;
      } else {
        await saveSettingsAndOverrides({ dayOverrides: nextOverrides });
      }

      await reloadFromDb(effectiveNow);
      return {
        workDate: targetWorkDate,
        mode,
        dayOverrides: nextOverrides,
        record: savedRecord,
      };
    });
  }

  async function markManualMissing(workDate, nowMs) {
    return withSaveLock(async () => {
      const existing = state.recordsByDate[workDate];
      if (!existing) {
        throw new Error(`未找到 ${String(workDate)} 的打卡记录`);
      }
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const edited = applyTimeEdit(
        existing,
        { manualMissing: true, updatedAt: effectiveNow },
        effectiveNow,
      );
      const saved = await saveShiftTransaction({
        record: edited.record,
        isStrictlyNew: false,
      });
      await reloadFromDb(effectiveNow);
      return { ...saved, status: edited.status, calc: edited.calc };
    });
  }

  async function editDayRecord(workDate, patch = {}, options = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(options.nowMs) ? options.nowMs : getNowMs();
      const existing = state.recordsByDate[workDate] ?? null;

      const baseRecord =
        existing ??
        (() => {
          const scheduledWorkday =
            typeof patch.scheduledWorkday === 'boolean'
              ? patch.scheduledWorkday
              : isScheduledWorkday(workDate, state.dayOverrides);
          const effectiveOverrides =
            typeof patch.scheduledWorkday === 'boolean'
              ? { ...state.dayOverrides, [workDate]: patch.scheduledWorkday }
              : state.dayOverrides;
          return {
            workDate,
            clockIn: null,
            clockInAt: null,
            clockOut: null,
            clockOutAt: null,
            segments: [],
            scheduledWorkday,
            manualMissing: false,
            noWork: false,
            ruleSnapshot: resolveRuleSnapshotForDate(workDate, {
              defaultRuleSnapshot: state.settings.defaultRuleSnapshot,
              dayOverrides: effectiveOverrides,
              weekendWorkMode: state.settings.weekendWorkMode,
            }),
            calcVersion: CALC_VERSION,
            workerName: state.settings.workerName,
            locationName: '',
            locationSource: 'empty',
            note: '',
            createdAt: effectiveNow,
            updatedAt: effectiveNow,
          };
        })();

      const edited = applyTimeEdit(
        baseRecord,
        { ...patch, updatedAt: effectiveNow },
        effectiveNow,
      );

      const locationConfirm =
        options.confirmLocation !== false &&
        typeof patch.locationName === 'string' &&
        patch.locationName.trim().length > 0
          ? {
              name: patch.locationName.trim(),
              coords: options.coords ?? null,
              nowMs: effectiveNow,
            }
          : null;

      const saved = await saveShiftTransaction({
        record: edited.record,
        isStrictlyNew: !existing,
        locationConfirm,
      });

      if (typeof patch.note === 'string' && state.dayNotes?.[workDate]) {
        await saveDayNoteTransaction(workDate, '');
      }

      await reloadFromDb(effectiveNow);
      return {
        record: saved.record,
        status: edited.status,
        calc: edited.calc,
      };
    });
  }

  async function recalcDayWithGlobalRule(workDate, nowMs) {
    return withSaveLock(async () => {
      const existing = state.recordsByDate[workDate];
      if (!existing) {
        throw new Error(`未找到 ${String(workDate)} 的打卡记录`);
      }
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const updated = recalculateRecordWithGlobalRule(
        existing,
        state.settings.defaultRuleSnapshot,
      );
      updated.updatedAt = effectiveNow;

      const saved = await saveShiftTransaction({
        record: updated,
        isStrictlyNew: false,
      });
      await reloadFromDb(effectiveNow);
      return saved;
    });
  }

  async function deleteDayRecord(workDate) {
    return withSaveLock(async () => {
      const result = await deleteDayTransaction(workDate);
      if (state.dayNotes?.[workDate]) {
        await saveDayNoteTransaction(workDate, '');
      }
      await reloadFromDb();
      return result;
    });
  }

  async function saveDayNote(workDate, noteText) {
    return withSaveLock(async () => {
      const nextNotes = await saveDayNoteTransaction(workDate, noteText);
      await reloadFromDb();
      return nextNotes;
    });
  }

  async function attachPhotoToSegmentSlot({
    workDate,
    segmentId,
    slot,
    photo,
    expectedPhotoId,
    allowReplace = false,
    nowMs,
  } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const photoWithTs = photo
        ? { ...photo, createdAt: photo.createdAt ?? effectiveNow }
        : photo;
      const result = await attachPhotoToSegmentSlotTransaction({
        workDate,
        segmentId,
        slot,
        photo: photoWithTs,
        expectedPhotoId,
        allowReplace,
      });
      await reloadFromDb(effectiveNow);
      return result;
    });
  }

  async function updatePhotoPurpose({
    photoId,
    purpose,
    segmentId = null,
    slot = null,
    expectedPhotoId,
    allowReplace = false,
    expectedSourcePurpose,
    expectedSourceBinding,
  } = {}) {
    return withSaveLock(async () => {
      const result = await updatePhotoPurposeTransaction({
        photoId,
        purpose,
        segmentId,
        slot,
        expectedPhotoId,
        allowReplace,
        expectedSourcePurpose,
        expectedSourceBinding,
      });
      await reloadFromDb();
      return result;
    });
  }

  async function updatePhotoMetadata(payload = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(payload?.nowMs) ? payload.nowMs : getNowMs();
      const result = await updatePhotoMetadataTransaction({
        ...payload,
        nowMs: effectiveNow,
      });
      await reloadFromDb(effectiveNow);
      return result;
    });
  }

  async function addAttachment({ workDate, photo, nowMs } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
      const photoWithTs = photo
        ? { ...photo, createdAt: photo.createdAt ?? effectiveNow }
        : photo;
      const meta = await addAttachmentPhotoTransaction({ workDate, photo: photoWithTs });
      await reloadFromDb();
      return meta;
    });
  }

  async function deletePhoto(photoId) {
    return withSaveLock(async () => {
      const result = await deletePhotoTransaction(photoId);
      await reloadFromDb();
      return result;
    });
  }

  async function commitBatchPlan(plan) {
    return withSaveLock(async () => {
      const summary = await commitBatchPlanTransaction(plan);
      try {
        await reloadFromDb();
      } catch (err) {
        // The batch is already committed. A refresh error must not offer a write retry.
        console.error('Failed to refresh after batch import', err);
        return { ...summary, needsRefresh: true };
      }
      return summary;
    });
  }

  function buildMergedSettings(nextSettings) {
    const patch = nextSettings ?? {};
    const prevClockIn = state.settings.defaultClockIn;
    const prevClockOut = state.settings.defaultClockOut;
    const baseRule = patch.defaultRuleSnapshot ?? state.settings.defaultRuleSnapshot;

    const ruleOverrides = {};
    if (
      typeof patch.defaultClockIn === 'string' &&
      parseTimeToMinutes(patch.defaultClockIn) !== null &&
      patch.defaultClockIn !== prevClockIn &&
      (baseRule?.standardWorkStart === undefined || baseRule.standardWorkStart === prevClockIn)
    ) {
      ruleOverrides.standardWorkStart = patch.defaultClockIn;
    }
    if (
      typeof patch.defaultClockOut === 'string' &&
      parseTimeToMinutes(patch.defaultClockOut) !== null &&
      patch.defaultClockOut !== prevClockOut &&
      (baseRule?.standardWorkEnd === undefined || baseRule.standardWorkEnd === prevClockOut)
    ) {
      ruleOverrides.standardWorkEnd = patch.defaultClockOut;
    }

    return {
      ...state.settings,
      ...patch,
      defaultRuleSnapshot: createRuleSnapshot(baseRule, ruleOverrides),
    };
  }

  async function updateSettings(nextSettings) {
    return withSaveLock(async () => {
      const merged = buildMergedSettings(nextSettings);
      const saved = await saveSettingsAndOverrides({
        settings: merged,
        dayOverrides: state.dayOverrides,
      });
      await reloadFromDb();
      return saved.settings;
    });
  }

  async function updateSettingsWithHistorySync(nextSettings, { syncHistoryRecords = false } = {}) {
    return withSaveLock(async () => {
      const effectiveNow = getNowMs();
      const merged = buildMergedSettings(nextSettings);
      const saved = await saveSettingsAndSyncHistoryTransaction({
        settings: merged,
        dayOverrides: state.dayOverrides,
        syncHistoryRecords: Boolean(syncHistoryRecords),
        nowMs: effectiveNow,
      });
      await reloadFromDb();
      return {
        settings: saved.settings,
        updatedHistoryCount: saved.updatedHistoryCount || 0,
      };
    });
  }

  async function setAppTime(targetMs) {
    const numericTarget = targetMs instanceof Date ? targetMs.getTime() : targetMs;
    if (typeof numericTarget !== 'number' || !Number.isFinite(numericTarget)) {
      throw new RangeError(`Invalid targetMs for setAppTime: ${String(targetMs)}`);
    }
    const offsetMs = Math.round(numericTarget - Date.now());
    if (!Number.isSafeInteger(offsetMs)) {
      throw new RangeError(`Computed clockOffsetMs out of safe integer range: ${String(offsetMs)}`);
    }
    const savedSettings = await updateSettings({ clockOffsetMs: offsetMs });
    return {
      clockOffsetMs: savedSettings.clockOffsetMs,
      nowMs: state.nowMs,
    };
  }

  async function resetAppTime() {
    const savedSettings = await updateSettings({ clockOffsetMs: 0 });
    return {
      clockOffsetMs: savedSettings.clockOffsetMs,
      nowMs: state.nowMs,
    };
  }

  function findDuplicatePhoto({ contentHash = null, blobHash = null } = {}) {
    return findDuplicatePhotoInList(state.photos, { contentHash, blobHash });
  }

  async function getActivePhotoHashes() {
    return getActivePhotoHashesFromDb();
  }

  async function findDuplicatePhotoFresh({ contentHash = null } = {}) {
    const normContent =
      typeof contentHash === 'string' && contentHash.trim().length > 0 ? contentHash.trim() : null;
    if (!normContent) {
      return null;
    }
    const { activePhotos, activeBlobIds } = await getActivePhotoHashesFromDb();
    return findDuplicatePhotoInList(activePhotos, {
      contentHash: normContent,
      activeBlobIds,
    });
  }

  async function setDayOverride(dateStr, valueOrNull) {
    return withSaveLock(async () => {
      const nextOverrides = { ...state.dayOverrides };
      if (valueOrNull === null || valueOrNull === undefined) {
        delete nextOverrides[dateStr];
      } else if (typeof valueOrNull === 'boolean') {
        nextOverrides[dateStr] = valueOrNull;
      } else {
        throw new TypeError('dayOverride value must be boolean or null');
      }
      assertValid(validateDayOverrides(nextOverrides), 'Invalid dayOverrides');
      await saveSettingsAndOverrides({
        settings: state.settings,
        dayOverrides: nextOverrides,
      });
      await reloadFromDb();
      return nextOverrides;
    });
  }

  async function saveLocations(nextLocations) {
    return withSaveLock(async () => {
      const saved = await saveLocationsList(nextLocations);
      await reloadFromDb();
      return saved;
    });
  }

  async function cleanupOldPhotos(nMonths, nowDate) {
    return withSaveLock(async () => {
      const effectiveDate = nowDate !== undefined ? nowDate : new Date(getNowMs());
      const result = await cleanupPhotosOlderThanMonths(nMonths, effectiveDate);
      await reloadFromDb();
      return result;
    });
  }

  function exportCsv(monthPrefixOrAll = 'all', nowMs) {
    const effectiveNow = Number.isSafeInteger(nowMs) ? nowMs : getNowMs();
    const isAll = !monthPrefixOrAll || monthPrefixOrAll === 'all';
    const filtered = isAll
      ? state.records
      : state.records.filter((rec) => rec.workDate.startsWith(String(monthPrefixOrAll)));
    const csv = exportRecordsToCsv(filtered, { nowMs: effectiveNow });
    const filename = isAll
      ? `工时记录_全部_${formatLocalDate(new Date(effectiveNow))}.csv`
      : `工时记录_${String(monthPrefixOrAll)}.csv`;
    return { csv, filename, count: filtered.length };
  }

  async function exportBackupJson() {
    const json = await exportBackupJsonString();
    const nowMs = getNowMs();
    try {
      await recordLastBackupAt(nowMs);
      setState({ lastBackupAt: nowMs });
    } catch {
      // Non-fatal: still return the exported JSON string
    }
    const filename = `打卡记工时_记录备份_${formatLocalDate(new Date(nowMs))}.json`;
    return { json, filename };
  }

  async function restoreBackupJson(jsonText) {
    return withSaveLock(async () => {
      const result = await restoreBackupJsonOverwrite(jsonText);
      if (result.ok) {
        await reloadFromDb();
      }
      return result;
    });
  }

  const store = {
    get state() {
      return state;
    },
    get hasPendingDraft() {
      return activeDraftKeys.size > 0;
    },
    getState() {
      return state;
    },
    getNowMs,
    setAppTime,
    resetAppTime,
    findDuplicatePhoto,
    findDuplicatePhotoFresh,
    getActivePhotoHashes,
    subscribe,
    init,
    destroy,
    reloadFromDb,
    refreshDerivedState,
    beginDraft,
    endDraft,
    notifyPwaUpdateAvailable,
    triggerPwaUpdate,
    dismissPwaUpdateBanner,
    clockIn,
    startNextSegment,
    clockOut,
    markNoWork,
    recordCompOff,
    markManualMissing,
    editDayRecord,
    recalcDayWithGlobalRule,
    deleteDayRecord,
    saveDayNote,
    attachPhotoToSegmentSlot,
    updatePhotoPurpose,
    updatePhotoMetadata,
    addAttachment,
    deletePhoto,
    getPhotoBlobUrl,
    getPhotoUrl: getPhotoBlobUrl,
    commitBatchPlan,
    updateSettings,
    updateSettingsWithHistorySync,
    setDayOverride,
    saveLocations,
    cleanupOldPhotos,
    exportCsv,
    exportBackupJson,
    restoreBackupJson,
    RECORD_STATUS,
  };

  if (typeof window !== 'undefined') {
    window.__workhoursApp = store;
  }

  return store;
}

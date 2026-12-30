/**
 * Single-transaction IndexedDB storage layer (dual-mode ready for Step 3 Android Capacitor).
 * Guarantees atomic writes for shift records, photo metadata, photo blobs, locations, and meta.
 */

import { openDB, deleteDB } from 'idb';
import {
  isValidDateString,
  parseTimeToMinutes,
  computeCleanupCutoffDate,
  isScheduledWorkday,
} from './date.js';
import {
  SCHEMA_VERSION,
  CALC_VERSION,
  LOCATION_SOURCES,
  WEEKEND_WORK_MODES,
  isPlainObject,
  isValidInteger,
  validateRuleSnapshot,
  validateDayOverrides,
  validateDayNotes,
  validateLocation,
  validateSegments,
  parseAndValidateBackupJson,
  migrateRecordToV2,
  migrateBackupPayloadToV2,
  assertValid,
} from './validate.js';
import {
  DEFAULT_RULE_SNAPSHOT,
  createRuleSnapshot,
  resolveRuleSnapshotForDate,
} from './calc.js';
import { normalizeRecordOnSave, applyTimeEdit } from './status.js';
import { upsertLocationOnConfirm } from './location.js';
import {
  CONFLICT_POLICIES,
  ITEM_ROLES,
  extractBatchDaySegments,
} from './batch.js';

export const DB_NAME = 'workhours_local_db';
export const DB_VERSION = 1;

const DEFAULT_SETTINGS_RULE_SNAPSHOT = Object.freeze({
  ...DEFAULT_RULE_SNAPSHOT,
  overtimeOutsideStandard: true,
  standardWorkStart: '08:00',
  standardWorkEnd: '17:00',
  clampEarlyClockIn: true,
  clockOutRounding: 'none',
});

export const DEFAULT_SETTINGS = Object.freeze({
  workerName: '',
  defaultClockIn: '08:00',
  defaultClockOut: '17:00',
  remindBeforeMinutes: 10,
  defaultRuleSnapshot: DEFAULT_SETTINGS_RULE_SNAPSHOT,
  lastLocationName: '',
  clockOffsetMs: 0,
  allowClockTimeEdit: false,
  weekendWorkMode: 'overtime',
});

const PHOTO_PURPOSES = Object.freeze([
  'clock_in',
  'clock_out',
  'field',
  'midway',
  'makeup',
  'no_work',
  'comp_off',
  'attachment',
]);

let dbPromise = null;
let persistRequested = false;

function generateId(prefix = 'id') {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

function requestStoragePersistOnce() {
  if (persistRequested) {
    return;
  }
  persistRequested = true;
  try {
    globalThis.navigator?.storage?.persist?.().catch(() => {});
  } catch {
    // Ignore environments without StorageManager.
  }
}

function validateSettingsFields(settings) {
  const errors = [];
  if (!isPlainObject(settings)) {
    return { valid: false, errors: ['settings must be a plain object'] };
  }
  if (settings.workerName !== undefined && typeof settings.workerName !== 'string') {
    errors.push('settings.workerName must be a string');
  }
  if (settings.lastLocationName !== undefined && typeof settings.lastLocationName !== 'string') {
    errors.push('settings.lastLocationName must be a string');
  }
  if (
    settings.defaultClockIn !== undefined &&
    parseTimeToMinutes(settings.defaultClockIn) === null
  ) {
    errors.push(`Invalid settings.defaultClockIn: ${String(settings.defaultClockIn)}`);
  }
  if (
    settings.defaultClockOut !== undefined &&
    parseTimeToMinutes(settings.defaultClockOut) === null
  ) {
    errors.push(`Invalid settings.defaultClockOut: ${String(settings.defaultClockOut)}`);
  }
  if (
    settings.remindBeforeMinutes !== undefined &&
    (!isValidInteger(settings.remindBeforeMinutes) ||
      settings.remindBeforeMinutes < 0 ||
      settings.remindBeforeMinutes > 1440)
  ) {
    errors.push('settings.remindBeforeMinutes must be a safe integer in [0, 1440]');
  }
  if (settings.clockOffsetMs !== undefined && !isValidInteger(settings.clockOffsetMs)) {
    errors.push('settings.clockOffsetMs must be a safe integer');
  }
  if (
    settings.allowClockTimeEdit !== undefined &&
    typeof settings.allowClockTimeEdit !== 'boolean'
  ) {
    errors.push('settings.allowClockTimeEdit must be a boolean');
  }
  if (
    settings.weekendWorkMode !== undefined &&
    (typeof settings.weekendWorkMode !== 'string' ||
      !WEEKEND_WORK_MODES.includes(settings.weekendWorkMode))
  ) {
    errors.push(`Invalid settings.weekendWorkMode: ${String(settings.weekendWorkMode)}`);
  }
  if (settings.defaultRuleSnapshot !== undefined) {
    const ruleRes = validateRuleSnapshot(settings.defaultRuleSnapshot);
    if (!ruleRes.valid) {
      for (const err of ruleRes.errors) {
        errors.push(`settings.defaultRuleSnapshot: ${err}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function mergeWithDefaultSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const defaultClockIn =
    typeof src.defaultClockIn === 'string' && parseTimeToMinutes(src.defaultClockIn) !== null
      ? src.defaultClockIn
      : DEFAULT_SETTINGS.defaultClockIn;
  const defaultClockOut =
    typeof src.defaultClockOut === 'string' && parseTimeToMinutes(src.defaultClockOut) !== null
      ? src.defaultClockOut
      : DEFAULT_SETTINGS.defaultClockOut;

  let defaultRuleSnapshot;
  try {
    if (isPlainObject(src.defaultRuleSnapshot)) {
      const rulePatch = {};
      if (src.defaultRuleSnapshot.overtimeOutsideStandard === undefined) {
        rulePatch.overtimeOutsideStandard = true;
        rulePatch.standardWorkStart =
          parseTimeToMinutes(src.defaultRuleSnapshot.standardWorkStart) !== null
            ? src.defaultRuleSnapshot.standardWorkStart
            : defaultClockIn;
        rulePatch.standardWorkEnd =
          parseTimeToMinutes(src.defaultRuleSnapshot.standardWorkEnd) !== null
            ? src.defaultRuleSnapshot.standardWorkEnd
            : defaultClockOut;
      } else if (
        src.defaultRuleSnapshot.overtimeOutsideStandard === true &&
        (src.defaultRuleSnapshot.standardWorkStart === undefined ||
          src.defaultRuleSnapshot.standardWorkEnd === undefined)
      ) {
        rulePatch.standardWorkStart = src.defaultRuleSnapshot.standardWorkStart ?? defaultClockIn;
        rulePatch.standardWorkEnd = src.defaultRuleSnapshot.standardWorkEnd ?? defaultClockOut;
      }
      if (src.defaultRuleSnapshot.clampEarlyClockIn === undefined) {
        rulePatch.clampEarlyClockIn = true;
      }
      if (src.defaultRuleSnapshot.clockOutRounding === undefined) {
        rulePatch.clockOutRounding = 'none';
      }
      defaultRuleSnapshot = createRuleSnapshot(src.defaultRuleSnapshot, rulePatch);
    } else {
      defaultRuleSnapshot = createRuleSnapshot(DEFAULT_SETTINGS.defaultRuleSnapshot, {
        standardWorkStart: defaultClockIn,
        standardWorkEnd: defaultClockOut,
      });
    }
  } catch {
    defaultRuleSnapshot = createRuleSnapshot(DEFAULT_SETTINGS.defaultRuleSnapshot, {
      standardWorkStart: defaultClockIn,
      standardWorkEnd: defaultClockOut,
    });
  }

  return {
    workerName: typeof src.workerName === 'string' ? src.workerName : DEFAULT_SETTINGS.workerName,
    defaultClockIn,
    defaultClockOut,
    remindBeforeMinutes:
      isValidInteger(src.remindBeforeMinutes) &&
      src.remindBeforeMinutes >= 0 &&
      src.remindBeforeMinutes <= 1440
        ? src.remindBeforeMinutes
        : DEFAULT_SETTINGS.remindBeforeMinutes,
    defaultRuleSnapshot,
    lastLocationName:
      typeof src.lastLocationName === 'string'
        ? src.lastLocationName
        : DEFAULT_SETTINGS.lastLocationName,
    clockOffsetMs: isValidInteger(src.clockOffsetMs)
      ? src.clockOffsetMs
      : DEFAULT_SETTINGS.clockOffsetMs,
    allowClockTimeEdit:
      typeof src.allowClockTimeEdit === 'boolean'
        ? src.allowClockTimeEdit
        : DEFAULT_SETTINGS.allowClockTimeEdit,
    weekendWorkMode:
      typeof src.weekendWorkMode === 'string' && WEEKEND_WORK_MODES.includes(src.weekendWorkMode)
        ? src.weekendWorkMode
        : DEFAULT_SETTINGS.weekendWorkMode,
  };
}

function buildPhotoPair(workDate, photo, nowMs) {
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid photo workDate: ${String(workDate)}`);
  }
  if (!photo || typeof photo !== 'object') {
    throw new TypeError('photo must be an object');
  }
  if (!photo.blob) {
    throw new RangeError('photo.blob is required');
  }

  const id =
    typeof photo.id === 'string' && photo.id.trim().length > 0
      ? photo.id.trim()
      : generateId('photo');
  const purpose =
    typeof photo.purpose === 'string' && PHOTO_PURPOSES.includes(photo.purpose)
      ? photo.purpose
      : typeof photo.purpose === 'string' && photo.purpose.trim().length > 0
        ? photo.purpose.trim()
        : 'attachment';
  const source =
    typeof photo.source === 'string' && photo.source.trim().length > 0
      ? photo.source.trim()
      : 'camera';
  const mime =
    typeof photo.mime === 'string' && photo.mime.trim().length > 0
      ? photo.mime.trim()
      : photo.blob?.type || 'image/jpeg';
  const ext =
    typeof photo.ext === 'string' && photo.ext.trim().length > 0 ? photo.ext.trim() : '.jpg';
  const rawSize = photo.byteSize ?? photo.blob?.size ?? 0;
  const byteSize =
    typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
      ? Math.round(rawSize)
      : 0;
  const width =
    typeof photo.width === 'number' && Number.isFinite(photo.width) && photo.width >= 0
      ? Math.round(photo.width)
      : 0;
  const height =
    typeof photo.height === 'number' && Number.isFinite(photo.height) && photo.height >= 0
      ? Math.round(photo.height)
      : 0;
  const createdAt = isValidInteger(photo.createdAt) ? photo.createdAt : nowMs;
  const takenTime =
    typeof photo.takenTime === 'string' && parseTimeToMinutes(photo.takenTime) !== null
      ? photo.takenTime
      : null;
  const contentHash =
    typeof photo.contentHash === 'string' && photo.contentHash.trim().length > 0
      ? photo.contentHash.trim()
      : null;
  const blobHash =
    typeof photo.blobHash === 'string' && photo.blobHash.trim().length > 0
      ? photo.blobHash.trim()
      : null;

  const meta = {
    id,
    workDate,
    purpose,
    source,
    mime,
    ext,
    byteSize,
    width,
    height,
    createdAt,
    takenTime,
    locationName: typeof photo.locationName === 'string' ? photo.locationName : '',
    workerName: typeof photo.workerName === 'string' ? photo.workerName : '',
    cleaned: false,
    missingFile: false,
    filePath: typeof photo.filePath === 'string' ? photo.filePath : null,
    contentHash,
    blobHash,
  };

  return {
    meta,
    blobEntry: {
      id,
      blob: photo.blob,
    },
  };
}

function sortRecordsAsc(records) {
  return [...records].sort((a, b) =>
    a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : 0,
  );
}

function sortPhotosAsc(photos) {
  return [...photos].sort((a, b) => {
    const ca = a.createdAt ?? 0;
    const cb = b.createdAt ?? 0;
    if (ca !== cb) return ca - cb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function sortLocationsDesc(locations) {
  return [...locations].sort((a, b) => {
    const la = a.lastUsedAt ?? 0;
    const lb = b.lastUsedAt ?? 0;
    if (la !== lb) return lb - la;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Pure helper scanning active (non-cleaned, non-missing, optionally blob-verified) photos
 * for a matching contentHash or blobHash.
 * Returns the first matching photo metadata entry, or null if no duplicate is found.
 */
export function findDuplicatePhoto(
  photos = [],
  { contentHash = null, blobHash = null, activeBlobIds = null } = {},
) {
  if (!Array.isArray(photos) || photos.length === 0) {
    return null;
  }
  const normContent =
    typeof contentHash === 'string' && contentHash.trim().length > 0 ? contentHash.trim() : null;
  const normBlob =
    typeof blobHash === 'string' && blobHash.trim().length > 0 ? blobHash.trim() : null;

  if (!normContent && !normBlob) {
    return null;
  }

  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    if (!p || p.cleaned || p.missingFile) {
      continue;
    }
    if (activeBlobIds instanceof Set && !activeBlobIds.has(p.id)) {
      continue;
    }
    const pContent =
      typeof p.contentHash === 'string' && p.contentHash.trim().length > 0
        ? p.contentHash.trim()
        : null;
    const pBlob =
      typeof p.blobHash === 'string' && p.blobHash.trim().length > 0 ? p.blobHash.trim() : null;

    if (
      (normContent && pContent && pContent === normContent) ||
      (normBlob && pBlob && pBlob === normBlob) ||
      (normContent && pBlob && pBlob === normContent) ||
      (normBlob && pContent && pContent === normBlob)
    ) {
      return p;
    }
  }

  return null;
}

/**
 * Collects all photo IDs owned by currently live shift records:
 * - explicit segment `inPhotoId` / `outPhotoId` references on every live record, plus
 * - photo entries attached to a live record's date, or intentionally archived
 *   by batch import as standalone attachments.
 */
export function collectLiveRecordPhotoIds(records = [], rawPhotos = []) {
  const liveIds = new Set();
  const liveDates = new Set();
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== 'object') {
      continue;
    }
    if (typeof rec.workDate === 'string' && rec.workDate.trim()) {
      liveDates.add(rec.workDate.trim());
    }
    if (Array.isArray(rec.segments)) {
      for (let j = 0; j < rec.segments.length; j += 1) {
        const seg = rec.segments[j];
        if (!seg || typeof seg !== 'object') continue;
        if (typeof seg.inPhotoId === 'string' && seg.inPhotoId.trim()) {
          liveIds.add(seg.inPhotoId.trim());
        }
        if (typeof seg.outPhotoId === 'string' && seg.outPhotoId.trim()) {
          liveIds.add(seg.outPhotoId.trim());
        }
      }
    }
  }

  if (Array.isArray(rawPhotos)) {
    for (let i = 0; i < rawPhotos.length; i += 1) {
      const p = rawPhotos[i];
      if (!p || typeof p.id !== 'string' || !p.id.trim()) continue;
      const isStandaloneAttachment =
        p.source === 'batch' && p.purpose === 'attachment' && isValidDateString(p.workDate);
      if (isStandaloneAttachment || (typeof p.workDate === 'string' && liveDates.has(p.workDate.trim()))) {
        liveIds.add(p.id.trim());
      }
    }
  }

  return liveIds;
}

/**
 * Reads hashes for live photos whose metadata and blobs both exist.
 */
export async function getActivePhotoHashes(dbOverride = null) {
  const db = dbOverride || (await openAppDb());
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readonly');
  const donePromise = tx.done;
  donePromise.catch(() => {});
  const result = await readActivePhotoHashes(tx);
  await donePromise;
  return result;
}

async function readActivePhotoHashes(tx) {
  const [rawRecords, rawPhotos, blobKeys] = await Promise.all([
    tx.objectStore('records').getAll(),
    tx.objectStore('photos').getAll(),
    tx.objectStore('photo_blobs').getAllKeys(),
  ]);

  const liveRecordPhotoIds = collectLiveRecordPhotoIds(rawRecords, rawPhotos);
  const blobKeySet = new Set(blobKeys);
  const activeBlobIds = new Set();
  const activePhotos = [];
  const hashes = new Set();
  const hashSources = new Map();

  for (const p of rawPhotos) {
    if (
      !p ||
      typeof p.id !== 'string' ||
      p.cleaned ||
      p.missingFile ||
      !liveRecordPhotoIds.has(p.id) ||
      !blobKeySet.has(p.id)
    ) {
      continue;
    }
    activeBlobIds.add(p.id);
    activePhotos.push(p);
    const sourceMeta = {
      source: 'db',
      workDate: typeof p.workDate === 'string' ? p.workDate : '',
      photoId: p.id,
      purpose: p.purpose || 'attachment',
    };
    if (typeof p.contentHash === 'string' && p.contentHash.trim()) {
      const h = p.contentHash.trim();
      hashes.add(h);
      if (!hashSources.has(h)) hashSources.set(h, sourceMeta);
    } else if (typeof p.blobHash === 'string' && p.blobHash.trim()) {
      // Direct camera photos have contentHash === null; track their watermarked JPEG hash
      // so re-importing the exact exported watermark photo is still detected.
      const h = p.blobHash.trim();
      hashes.add(h);
      if (!hashSources.has(h)) hashSources.set(h, sourceMeta);
    }
  }

  return {
    activePhotos,
    activeBlobIds,
    hashes,
    hashSources,
  };
}

/**
 * Checks IndexedDB directly (using `records` as the single source of truth) whether
 * a given `contentHash` matches any active photo owned by a live shift record.
 */
export async function findDuplicatePhotoFresh({ contentHash = null } = {}, dbOverride = null) {
  const normContent =
    typeof contentHash === 'string' && contentHash.trim().length > 0 ? contentHash.trim() : null;
  if (!normContent) {
    return null;
  }
  const { activePhotos, activeBlobIds } = await getActivePhotoHashes(dbOverride);
  return findDuplicatePhoto(activePhotos, {
    contentHash: normContent,
    activeBlobIds,
  });
}

/**
 * Removes orphan photo metadata and blobs in one readwrite transaction.
 * Photos tied to a live record or intentionally archived as standalone attachments are retained.
 */
export async function purgeOrphanPhotos(dbOverride = null) {
  const db = dbOverride || (await openAppDb());
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let purgedPhotos = 0;
  let purgedBlobs = 0;

  try {
    const recordsStore = tx.objectStore('records');
    const photosStore = tx.objectStore('photos');
    const blobsStore = tx.objectStore('photo_blobs');

    const [rawRecords, rawPhotos, blobKeys] = await Promise.all([
      recordsStore.getAll(),
      photosStore.getAll(),
      blobsStore.getAllKeys(),
    ]);

    const liveIds = collectLiveRecordPhotoIds(rawRecords, rawPhotos);
    const cleanedLiveIds = new Set();

    for (const p of rawPhotos) {
      if (!p || typeof p.id !== 'string') continue;
      if (!liveIds.has(p.id)) {
        await photosStore.delete(p.id);
        await blobsStore.delete(p.id);
        purgedPhotos += 1;
      } else if (p.cleaned) {
        cleanedLiveIds.add(p.id);
      }
    }

    for (const blobId of blobKeys) {
      if (!liveIds.has(blobId) || cleanedLiveIds.has(blobId)) {
        await blobsStore.delete(blobId);
        purgedBlobs += 1;
      }
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return { purgedPhotos, purgedBlobs };
}

/**
 * Pure helper computing active registered photo storage totals from metadata entries.
 */
export function computeRegisteredPhotoStats(photos = []) {
  let totalBytes = 0;
  let photoCount = 0;
  if (!Array.isArray(photos)) {
    return { totalBytes: 0, photoCount: 0 };
  }
  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    if (!p || p.cleaned || p.missingFile) {
      continue;
    }
    photoCount += 1;
    if (typeof p.byteSize === 'number' && Number.isFinite(p.byteSize) && p.byteSize > 0) {
      totalBytes += p.byteSize;
    }
  }
  return { totalBytes, photoCount };
}

export const PROFILES_STORAGE_KEY = 'wh_profiles_v1';

let activeDbName = DB_NAME;

function getProfileStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function getActiveDbName() {
  return activeDbName;
}

export async function closeAppDb() {
  const prev = dbPromise;
  dbPromise = null;
  if (prev) {
    try {
      const db = await prev;
      db?.close?.();
    } catch {
      // ignore close errors
    }
  }
}

export async function setActiveDbName(nextDbName) {
  const cleanName =
    typeof nextDbName === 'string' && nextDbName.trim().length > 0
      ? nextDbName.trim()
      : DB_NAME;
  if (cleanName === activeDbName) {
    return activeDbName;
  }
  await closeAppDb();
  activeDbName = cleanName;
  return activeDbName;
}

export function loadProfileRegistry() {
  const storage = getProfileStorage();
  if (!storage) {
    return { activeId: null, profiles: [] };
  }
  try {
    const raw = storage.getItem(PROFILES_STORAGE_KEY);
    if (!raw) return { activeId: null, profiles: [] };
    const parsed = JSON.parse(raw);
    const profiles = Array.isArray(parsed?.profiles)
      ? parsed.profiles.filter(
          (p) =>
            p &&
            typeof p.id === 'string' &&
            p.id.trim() &&
            typeof p.name === 'string' &&
            p.name.trim() &&
            typeof p.dbName === 'string' &&
            p.dbName.trim(),
        )
      : [];
    const activeId =
      typeof parsed?.activeId === 'string' && profiles.some((p) => p.id === parsed.activeId)
        ? parsed.activeId
        : profiles[0]?.id || null;
    return { activeId, profiles };
  } catch {
    return { activeId: null, profiles: [] };
  }
}

export function saveProfileRegistry(registry) {
  const storage = getProfileStorage();
  if (!storage) return;
  try {
    storage.setItem(
      PROFILES_STORAGE_KEY,
      JSON.stringify({
        activeId: registry?.activeId || null,
        profiles: Array.isArray(registry?.profiles) ? registry.profiles : [],
      }),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function hasInitializedProfiles() {
  const reg = loadProfileRegistry();
  return reg.profiles.length > 0 && Boolean(reg.activeId);
}

export function listProfiles() {
  return loadProfileRegistry().profiles;
}

export function getActiveProfile() {
  const reg = loadProfileRegistry();
  if (!reg.activeId) return null;
  return reg.profiles.find((p) => p.id === reg.activeId) || null;
}

/**
 * Checks whether the default legacy single-user DB (`workhours_local_db`) already contains
 * saved records, photos, or workerName so existing users migrate with ZERO data loss.
 */
export async function detectLegacySingleUserData() {
  try {
    await setActiveDbName(DB_NAME);
    const db = await openAppDb();
    const tx = db.transaction(['records', 'photos', 'meta'], 'readonly');
    const donePromise = tx.done;
    donePromise.catch(() => {});
    const [records, photos, settingsEntry] = await Promise.all([
      tx.objectStore('records').getAllKeys(),
      tx.objectStore('photos').getAllKeys(),
      tx.objectStore('meta').get('settings'),
    ]);
    await donePromise;
    const workerName =
      typeof settingsEntry?.value?.workerName === 'string'
        ? settingsEntry.value.workerName.trim()
        : '';
    const hasData = (records?.length || 0) > 0 || (photos?.length || 0) > 0 || workerName.length > 0;
    return { hasData, workerName };
  } catch {
    return { hasData: false, workerName: '' };
  }
}

/**
 * Creates a new isolated user profile (name only, no password).
 * First profile binds to legacy DB_NAME (`workhours_local_db`); subsequent profiles get
 * dedicated IndexedDB databases (`workhours_local_db__<id>`) with identical Schema v2.
 */
export async function createUserProfile(rawName, { activate = true, useLegacyDb = false } = {}) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) {
    throw new RangeError('请输入使用人姓名');
  }
  const reg = loadProfileRegistry();
  if (reg.profiles.some((p) => p.name === name)) {
    throw new RangeError(`「${name}」已存在，请换个名字或直接切换`);
  }

  const hasLegacyHolder = reg.profiles.some((p) => p.dbName === DB_NAME);
  const id = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const dbName = useLegacyDb || !hasLegacyHolder ? DB_NAME : `${DB_NAME}__${id}`;
  const profile = {
    id,
    name,
    dbName,
    createdAt: Date.now(),
  };

  const nextReg = {
    activeId: activate ? profile.id : reg.activeId || profile.id,
    profiles: [...reg.profiles, profile],
  };
  saveProfileRegistry(nextReg);

  if (activate) {
    await setActiveDbName(profile.dbName);
  }
  return profile;
}

/**
 * Switches active profile and points IndexedDB storage to that person's isolated database.
 */
export async function switchUserProfile(profileId) {
  const reg = loadProfileRegistry();
  const target = reg.profiles.find((p) => p.id === profileId);
  if (!target) {
    throw new RangeError('未找到目标人员档案');
  }
  saveProfileRegistry({ ...reg, activeId: target.id });
  await setActiveDbName(target.dbName);
  return target;
}

/**
 * Permanently deletes a person's profile and wipes ONLY their dedicated IndexedDB database.
 */
export async function deleteUserProfile(profileId) {
  const reg = loadProfileRegistry();
  const target = reg.profiles.find((p) => p.id === profileId);
  if (!target) {
    throw new RangeError('未找到目标人员档案');
  }

  const wasActive = reg.activeId === target.id;
  if (wasActive || activeDbName === target.dbName) {
    await closeAppDb();
  }

  try {
    await deleteDB(target.dbName);
  } catch {
    // ignore deleteDB failures in non-browser test environments
  }

  const remaining = reg.profiles.filter((p) => p.id !== target.id);
  const nextActive = wasActive ? remaining[0] || null : remaining.find((p) => p.id === reg.activeId) || remaining[0] || null;
  saveProfileRegistry({
    activeId: nextActive ? nextActive.id : null,
    profiles: remaining,
  });

  if (nextActive) {
    await setActiveDbName(nextActive.dbName);
  } else {
    activeDbName = DB_NAME;
  }

  return {
    deleted: target,
    activeProfile: nextActive,
    needsSetup: remaining.length === 0,
  };
}

/**
 * Opens the singleton IndexedDB connection for the currently active user profile
 * and silently requests persistent storage once.
 */
export function openAppDb() {
  requestStoragePersistOnce();
  if (!dbPromise) {
    const targetDbName = activeDbName || DB_NAME;
    dbPromise = openDB(targetDbName, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('records')) {
          db.createObjectStore('records', { keyPath: 'workDate' });
        }
        if (!db.objectStoreNames.contains('photos')) {
          const photoStore = db.createObjectStore('photos', { keyPath: 'id' });
          photoStore.createIndex('by_workDate', 'workDate', { unique: false });
        }
        if (!db.objectStoreNames.contains('photo_blobs')) {
          db.createObjectStore('photo_blobs', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('locations')) {
          db.createObjectStore('locations', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      },
      terminated() {
        dbPromise = null;
      },
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

/**
 * Loads all persisted records (losslessly migrated to v2 segments[] in memory),
 * blob-verified photo metadata, locations, settings, dayOverrides, and dayNotes.
 */
export async function loadAllState() {
  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs', 'locations', 'meta'], 'readonly');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  const [
    rawRecords,
    rawPhotos,
    rawBlobKeys,
    rawLocations,
    settingsEntry,
    overridesEntry,
    notesEntry,
    lastBackupEntry,
  ] = await Promise.all([
    tx.objectStore('records').getAll(),
    tx.objectStore('photos').getAll(),
    tx.objectStore('photo_blobs').getAllKeys(),
    tx.objectStore('locations').getAll(),
    tx.objectStore('meta').get('settings'),
    tx.objectStore('meta').get('dayOverrides'),
    tx.objectStore('meta').get('dayNotes'),
    tx.objectStore('meta').get('lastBackupAt'),
  ]);
  await donePromise;

  const settings = mergeWithDefaultSettings(settingsEntry?.value);
  const rawOverrides = overridesEntry?.value;
  const dayOverrides =
    isPlainObject(rawOverrides) && validateDayOverrides(rawOverrides).valid
      ? { ...rawOverrides }
      : {};
  const rawNotes = notesEntry?.value;
  const dayNotes =
    isPlainObject(rawNotes) && validateDayNotes(rawNotes).valid ? { ...rawNotes } : {};
  const lastBackupAt =
    typeof lastBackupEntry?.value === 'number' && Number.isFinite(lastBackupEntry.value)
      ? lastBackupEntry.value
      : null;

  // Verify actual blob presence so orphaned photo metadata never causes phantom duplicate blocks
  const blobKeySet = new Set(rawBlobKeys);
  const verifiedPhotos = rawPhotos.map((p) => {
    if (!p || typeof p.id !== 'string') return p;
    if (!p.cleaned && !blobKeySet.has(p.id)) {
      return { ...p, missingFile: true };
    }
    return p;
  });

  const photosByDate = new Map();
  for (const p of verifiedPhotos) {
    if (!p || typeof p.workDate !== 'string') continue;
    if (!photosByDate.has(p.workDate)) {
      photosByDate.set(p.workDate, []);
    }
    photosByDate.get(p.workDate).push(p);
  }

  const migratedRecords = rawRecords.map((rec) =>
    migrateRecordToV2(rec, { dayPhotos: photosByDate.get(rec.workDate) || [] }),
  );

  return {
    records: sortRecordsAsc(migratedRecords),
    photos: sortPhotosAsc(verifiedPhotos),
    locations: sortLocationsDesc(rawLocations),
    settings,
    dayOverrides,
    dayNotes,
    lastBackupAt,
  };
}

/**
 * Records the timestamp of the user's most recent JSON backup in `meta` (`lastBackupAt`).
 */
export async function recordLastBackupAt(timestampMs = Date.now()) {
  const value = isValidInteger(timestampMs) ? timestampMs : Date.now();
  const db = await openAppDb();
  const tx = db.transaction(['meta'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});
  await tx.objectStore('meta').put({ key: 'lastBackupAt', value });
  await donePromise;
  return value;
}

/**
 * Looks up a photo blob by id and returns an object URL handle.
 * Never deletes or alters any shift record if the blob is missing or cleaned.
 */
export async function getPhotoBlobUrl(photoId) {
  if (typeof photoId !== 'string' || photoId.trim().length === 0) {
    return { url: null, blob: null, missing: true, cleaned: false, revoke: () => {} };
  }

  const db = await openAppDb();
  const tx = db.transaction(['photos', 'photo_blobs'], 'readonly');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  const [meta, blobEntry] = await Promise.all([
    tx.objectStore('photos').get(photoId),
    tx.objectStore('photo_blobs').get(photoId),
  ]);
  await donePromise;

  if (meta?.cleaned || meta?.missingFile || !blobEntry?.blob) {
    return {
      url: null,
      blob: null,
      missing: true,
      cleaned: Boolean(meta?.cleaned),
      revoke: () => {},
    };
  }

  const url = URL.createObjectURL(blobEntry.blob);
  let revoked = false;
  return {
    url,
    blob: blobEntry.blob,
    missing: false,
    cleaned: false,
    revoke: () => {
      if (!revoked) {
        revoked = true;
        URL.revokeObjectURL(url);
      }
    },
  };
}

/**
 * Atomically saves a shift record alongside optional photo(s), location confirmation, and settings patch
 * inside ONE IndexedDB readwrite transaction.
 * Supports optional `photoBinding: { segmentId, slot: 'in'|'out' }` to bind the saved primary photo ID
 * directly onto the target segment slot before writing.
 */
export async function saveShiftTransaction(payload = {}) {
  return runShiftWriteTransaction(tx => writeShiftRecord(tx, payload));
}

async function runShiftWriteTransaction(write) {
  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs', 'locations', 'meta'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});
  try {
    const result = await write(tx);
    await donePromise;
    return result;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // The browser may already have aborted the transaction.
    }
    await donePromise.catch(() => {});
    throw normalizeStorageError(err);
  }
}

async function putPhotoPairs(tx, pairs) {
  const photosStore = tx.objectStore('photos');
  const blobsStore = tx.objectStore('photo_blobs');
  for (const pair of pairs) {
    await photosStore.put(pair.meta);
    await blobsStore.put(pair.blobEntry);
  }
}

async function writeShiftRecord(tx, {
  record,
  reviewedRecord,
  isStrictlyNew = false,
  photo = null,
  photos = null,
  photoBinding = null,
  locationConfirm = null,
  settingsPatch = null,
  dayOverride = null,
} = {}) {
  const nowMs = Date.now();
  const photoInputs = [];
  if (photo) {
    photoInputs.push(photo);
  }
  if (Array.isArray(photos)) {
    for (const p of photos) {
      if (p) {
        photoInputs.push(p);
      }
    }
  }

  const preRecord = {
    ...record,
    createdAt: record?.createdAt ?? nowMs,
    updatedAt: record?.updatedAt ?? nowMs,
  };
  const photoPairs = photoInputs.map((p) => buildPhotoPair(preRecord.workDate, p, nowMs));

  if (photoBinding && photoPairs.length > 0 && Array.isArray(preRecord.segments)) {
    const primaryPhotoId = photoPairs[0].meta.id;
    const { segmentId, slot } = photoBinding;
    preRecord.segments = preRecord.segments.map((seg, idx) => {
      const match = segmentId ? seg.id === segmentId : idx === preRecord.segments.length - 1;
      if (!match) return seg;
      if (slot === 'in') {
        return { ...seg, inPhotoId: primaryPhotoId, inPhotoState: 'present' };
      }
      if (slot === 'out') {
        return { ...seg, outPhotoId: primaryPhotoId, outPhotoState: 'present' };
      }
      return seg;
    });
  }

  const normalized = normalizeRecordOnSave(preRecord);

  if (settingsPatch !== null && settingsPatch !== undefined) {
    assertValid(validateSettingsFields(settingsPatch), 'Invalid settingsPatch');
  }

  let savedLocation = null;
  let updatedSettings = null;

  const recordsStore = tx.objectStore('records');
  if (reviewedRecord) {
    const current = await recordsStore.get(normalized.workDate);
    await assertRecordUnchanged(tx, normalized.workDate, current, reviewedRecord, '请重新打开打卡页核对');
  }
  if (dayOverride === false) {
    const current = await recordsStore.get(normalized.workDate);
    if (current && !current.noWork && (current.clockIn || current.clockOut || current.segments?.length)) {
      throw new Error('该日期已有打卡记录，请先到日历核对后再安排休息');
    }
  }
  if (isStrictlyNew === true) {
    await recordsStore.add(normalized);
  } else {
    await recordsStore.put(normalized);
  }

  if (photoPairs.length) await putPhotoPairs(tx, photoPairs);

  let confirmedLocationName = '';
  if (locationConfirm && typeof locationConfirm === 'object') {
    const locationsStore = tx.objectStore('locations');
    const existingLocations = await locationsStore.getAll();
    const confirmNowMs = isValidInteger(locationConfirm.nowMs) ? locationConfirm.nowMs : nowMs;
    const locResult = upsertLocationOnConfirm(existingLocations, {
      name: locationConfirm.name,
      coords: locationConfirm.coords ?? null,
      radius: locationConfirm.radius,
      nowMs: confirmNowMs,
    });

    if (locResult?.savedLocation) {
      assertValid(validateLocation(locResult.savedLocation), 'Invalid saved location');
      await locationsStore.put(locResult.savedLocation);
      savedLocation = locResult.savedLocation;
    }

    if (typeof locationConfirm.name === 'string' && locationConfirm.name.trim().length > 0) {
      confirmedLocationName = locationConfirm.name.trim();
    }
  }

  if (settingsPatch || confirmedLocationName.length > 0) {
    const metaStore = tx.objectStore('meta');
    const settingsEntry = await metaStore.get('settings');
    const currentSettings = mergeWithDefaultSettings(settingsEntry?.value);
    const candidateSettings = {
      ...currentSettings,
      ...(settingsPatch ?? {}),
      ...(confirmedLocationName.length > 0 ? { lastLocationName: confirmedLocationName } : {}),
    };
    assertValid(validateSettingsFields(candidateSettings), 'Invalid merged settings');
    updatedSettings = mergeWithDefaultSettings(candidateSettings);
    await metaStore.put({ key: 'settings', value: updatedSettings });
  }

  if (typeof dayOverride === 'boolean') {
    const metaStore = tx.objectStore('meta');
    const previous = await metaStore.get('dayOverrides');
    const next = { ...previous?.value, [normalized.workDate]: dayOverride };
    assertValid(validateDayOverrides(next), 'Invalid dayOverrides');
    await metaStore.put({ key: 'dayOverrides', value: next });
  }

  const savedPhotoMetas = photoPairs.map((pair) => pair.meta);
  return {
    record: normalized,
    photo: savedPhotoMetas[0] ?? null,
    photos: savedPhotoMetas,
    location: savedLocation,
    settings: updatedSettings,
  };
}

/**
 * Atomically saves a photo and binds it to a specific segment's clock-in or clock-out slot
 * (used for Day Detail one-tap 补照, clearing missing_photo back to present).
 */
export async function attachPhotoToSegmentSlotTransaction({
  workDate,
  segmentId,
  slot, // 'in' | 'out'
  photo,
  expectedPhotoId,
  allowReplace = false,
} = {}) {
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }
  if (typeof segmentId !== 'string' || segmentId.trim().length === 0) {
    const err = new Error('缺少明确的目标班次 ID，无法绑定补照');
    err.code = 'SEGMENT_ID_REQUIRED';
    throw err;
  }
  const targetSegmentId = segmentId.trim();
  if (slot !== 'in' && slot !== 'out') {
    throw new RangeError(`Invalid segment photo slot: ${String(slot)}`);
  }
  const nowMs = Date.now();
  const purpose = slot === 'in' ? 'clock_in' : 'clock_out';
  const normalizedInput = {
    purpose,
    source: 'gallery',
    ...photo,
    purpose,
  };
  const { meta, blobEntry } = buildPhotoPair(workDate, normalizedInput, nowMs);

  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let updatedRecord = null;
  try {
    const recordsStore = tx.objectStore('records');
    const photosStore = tx.objectStore('photos');
    const blobsStore = tx.objectStore('photo_blobs');

    const existing = await recordsStore.get(workDate);
    if (!existing) {
      throw new Error(`未找到 ${workDate} 的打卡记录，无法绑定补照`);
    }

    const dayPhotos = await photosStore.index('by_workDate').getAll(workDate);
    const migrated = migrateRecordToV2(existing, { dayPhotos });
    if (migrated.noWork === true) {
      const err = new Error(`${workDate} 为调休记录，无法绑定上下班补照`);
      err.code = 'RECORD_NO_WORK';
      throw err;
    }

    const targetIdx = migrated.segments.findIndex((s) => s.id === targetSegmentId);
    if (targetIdx === -1) {
      const err = new Error(`未找到目标班次段：${targetSegmentId}`);
      err.code = 'SEGMENT_NOT_FOUND';
      throw err;
    }

    const targetSeg = migrated.segments[targetIdx];
    const slotTime = slot === 'in' ? targetSeg.clockIn : targetSeg.clockOut;
    if (parseTimeToMinutes(slotTime) === null) {
      const err = new Error(`目标班次段缺少有效的${slot === 'in' ? '上班' : '下班'}时间，无法绑定补照`);
      err.code = 'SLOT_TIME_MISSING';
      throw err;
    }

    const currentPhotoId = slot === 'in' ? (targetSeg.inPhotoId ?? null) : (targetSeg.outPhotoId ?? null);
    const hasExpected = expectedPhotoId !== undefined;
    const normExpected =
      typeof expectedPhotoId === 'string' && expectedPhotoId.trim().length > 0
        ? expectedPhotoId.trim()
        : null;

    if (currentPhotoId !== null) {
      if (!allowReplace) {
        const err = new Error('该班次槽位已有照片，需先确认替换');
        err.code = 'SLOT_OCCUPIED';
        throw err;
      }
      if (!hasExpected || currentPhotoId !== normExpected) {
        const err = new Error('目标班次原照片已变化，请刷新后重新确认替换');
        err.code = 'EXPECTED_PHOTO_MISMATCH';
        throw err;
      }
    } else if (hasExpected && normExpected !== null) {
      const err = new Error('目标槽位状态已变化，请刷新后重试');
      err.code = 'EXPECTED_PHOTO_MISMATCH';
      throw err;
    }

    if (slotTime && !meta.takenTime) {
      meta.takenTime = slotTime;
    }

    const nextSegments = migrated.segments.map((seg, idx) => {
      if (idx !== targetIdx) return seg;
      return slot === 'in'
        ? { ...seg, inPhotoId: meta.id, inPhotoState: 'present' }
        : { ...seg, outPhotoId: meta.id, outPhotoState: 'present' };
    });

    updatedRecord = normalizeRecordOnSave({
      ...migrated,
      segments: nextSegments,
      updatedAt: nowMs,
    });

    await photosStore.put(meta);
    await blobsStore.put(blobEntry);
    await recordsStore.put(updatedRecord);
    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }

  return { record: updatedRecord, photo: meta };
}

/**
 * Atomically updates an existing photo's purpose (e.g. field -> clock_out / clock_in)
 * and synchronizes segment inPhotoId/outPhotoId slot bindings on the same workDate record.
 */
export async function updatePhotoPurposeTransaction(
  {
    photoId,
    purpose,
    segmentId = null,
    slot = null,
    expectedPhotoId,
    allowReplace = false,
    expectedSourcePurpose,
    expectedSourceBinding,
  } = {},
  dbOverride = null,
) {
  if (typeof photoId !== 'string' || photoId.trim().length === 0) {
    throw new RangeError(`Invalid photoId: ${String(photoId)}`);
  }
  const cleanPhotoId = photoId.trim();
  const nextPurpose = typeof purpose === 'string' ? purpose.trim() : '';
  if (!nextPurpose) {
    throw new RangeError('Invalid photo purpose');
  }
  if (slot !== null && slot !== 'in' && slot !== 'out') {
    throw new RangeError(`Invalid segment photo slot: ${String(slot)}`);
  }

  const nowMs = Date.now();
  const db = dbOverride || (await openAppDb());
  const tx = db.transaction(['records', 'photos'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let updatedPhoto = null;
  let updatedRecord = null;
  let unchanged = false;

  try {
    const photosStore = tx.objectStore('photos');
    const recordsStore = tx.objectStore('records');

    // 1. Validate source photo & expected purpose BEFORE any write
    const existingPhoto = await photosStore.get(cleanPhotoId);
    if (!existingPhoto) {
      throw new Error('未找到该照片记录');
    }
    if (
      expectedSourcePurpose !== undefined &&
      existingPhoto.purpose !== expectedSourcePurpose
    ) {
      const err = new Error('原照片用途已发生变化，请刷新后重试');
      err.code = 'SOURCE_PURPOSE_MISMATCH';
      throw err;
    }

    const workDate = existingPhoto.workDate;
    const isSlotTargetPurpose =
      nextPurpose === 'clock_in' || nextPurpose === 'clock_out' || nextPurpose === 'makeup';

    let effectivePurpose = nextPurpose;
    let targetSlot = null;
    if (nextPurpose === 'clock_in') {
      targetSlot = 'in';
      if (slot !== null && slot !== targetSlot) {
        throw new RangeError(`Purpose clock_in conflicts with slot: ${slot}`);
      }
    } else if (nextPurpose === 'clock_out') {
      targetSlot = 'out';
      if (slot !== null && slot !== targetSlot) {
        throw new RangeError(`Purpose clock_out conflicts with slot: ${slot}`);
      }
    } else if (nextPurpose === 'makeup') {
      if (slot !== 'in' && slot !== 'out') {
        const err = new Error('补卡用途必须明确指定上班或下班槽位');
        err.code = 'SLOT_REQUIRED';
        throw err;
      }
      targetSlot = slot;
      effectivePurpose = slot === 'in' ? 'clock_in' : 'clock_out';
    }

    let migrated = null;
    let actualBindings = [];
    if (typeof workDate === 'string' && isValidDateString(workDate)) {
      const existingRec = await recordsStore.get(workDate);
      if (existingRec) {
        const dayPhotos = await photosStore.index('by_workDate').getAll(workDate);
        migrated = migrateRecordToV2(existingRec, { dayPhotos });
        for (const seg of migrated.segments) {
          if (seg.inPhotoId === cleanPhotoId) {
            actualBindings.push({ segmentId: seg.id, slot: 'in' });
          }
          if (seg.outPhotoId === cleanPhotoId) {
            actualBindings.push({ segmentId: seg.id, slot: 'out' });
          }
        }
      }
    }

    // 2. Validate expected source binding BEFORE any write
    if (expectedSourceBinding !== undefined) {
      if (expectedSourceBinding === null) {
        if (actualBindings.length > 0) {
          const err = new Error('原照片绑定关系已发生变化，请刷新后重试');
          err.code = 'SOURCE_BINDING_MISMATCH';
          throw err;
        }
      } else {
        const expSegId =
          typeof expectedSourceBinding?.segmentId === 'string'
            ? expectedSourceBinding.segmentId.trim()
            : '';
        const expSlot = expectedSourceBinding?.slot;
        const matches =
          actualBindings.length === 1 &&
          actualBindings[0].segmentId === expSegId &&
          actualBindings[0].slot === expSlot;
        if (!matches) {
          const err = new Error('原照片来源槽位已发生变化，请刷新后重试');
          err.code = 'SOURCE_BINDING_MISMATCH';
          throw err;
        }
      }
    }

    // 3. Resolve & validate target segment/slot BEFORE any write
    let targetIdx = -1;
    if (isSlotTargetPurpose) {
      if (!migrated || migrated.noWork === true || migrated.segments.length === 0) {
        const err = new Error('当前日期暂无已保存的班次记录，无法绑定为上下班照片');
        err.code = 'NO_SAVED_RECORD';
        throw err;
      }

      const cleanSegId =
        typeof segmentId === 'string' && segmentId.trim().length > 0 ? segmentId.trim() : '';
      if (cleanSegId) {
        targetIdx = migrated.segments.findIndex((s) => s.id === cleanSegId);
        if (targetIdx === -1) {
          const err = new Error(`未找到目标班次段：${cleanSegId}`);
          err.code = 'SEGMENT_NOT_FOUND';
          throw err;
        }
      } else if (migrated.segments.length === 1) {
        // Unambiguous single persisted segment (keeps compatibility with existing single-segment callers)
        targetIdx = 0;
      } else {
        const err = new Error('存在多个班次段，必须明确指定目标班次');
        err.code = 'AMBIGUOUS_TARGET_SEGMENT';
        throw err;
      }

      const targetSeg = migrated.segments[targetIdx];
      const slotTime = targetSlot === 'in' ? targetSeg.clockIn : targetSeg.clockOut;
      if (parseTimeToMinutes(slotTime) === null) {
        const err = new Error(
          `目标班次段缺少有效的${targetSlot === 'in' ? '上班' : '下班'}时间，无法绑定`,
        );
        err.code = 'SLOT_TIME_MISSING';
        throw err;
      }

      const alreadySameSlot =
        actualBindings.length === 1 &&
        actualBindings[0].segmentId === targetSeg.id &&
        actualBindings[0].slot === targetSlot;
      if (alreadySameSlot && existingPhoto.purpose === effectivePurpose) {
        updatedPhoto = existingPhoto;
        updatedRecord = migrated;
        unchanged = true;
      } else {
        const currentTargetPhotoId =
          targetSlot === 'in' ? (targetSeg.inPhotoId ?? null) : (targetSeg.outPhotoId ?? null);
        const hasExpected = expectedPhotoId !== undefined;
        const normExpected =
          typeof expectedPhotoId === 'string' && expectedPhotoId.trim().length > 0
            ? expectedPhotoId.trim()
            : null;

        if (currentTargetPhotoId !== null && currentTargetPhotoId !== cleanPhotoId) {
          if (!allowReplace) {
            const err = new Error('目标班次槽位已有照片，需先确认替换');
            err.code = 'SLOT_OCCUPIED';
            throw err;
          }
          if (!hasExpected || currentTargetPhotoId !== normExpected) {
            const err = new Error('目标班次原照片已变化，请刷新后重新确认替换');
            err.code = 'EXPECTED_PHOTO_MISMATCH';
            throw err;
          }
        } else if (currentTargetPhotoId === null && hasExpected && normExpected !== null) {
          const err = new Error('目标槽位状态已变化，请刷新后重试');
          err.code = 'EXPECTED_PHOTO_MISMATCH';
          throw err;
        }
      }
    }

    // 4. All checks passed -> apply photo purpose + unbind/bind atomically in ONE transaction
    if (!unchanged) {
      updatedPhoto = {
        ...existingPhoto,
        purpose: effectivePurpose,
      };
      await photosStore.put(updatedPhoto);

      if (migrated) {
        let changed = false;
        let nextSegments = migrated.segments.map((seg) => {
          let nextSeg = seg;
          if (nextSeg.inPhotoId === cleanPhotoId && effectivePurpose !== 'clock_in') {
            nextSeg = {
              ...nextSeg,
              inPhotoId: null,
              inPhotoState: nextSeg.clockIn ? 'missing_photo' : null,
            };
            changed = true;
          }
          if (nextSeg.outPhotoId === cleanPhotoId && effectivePurpose !== 'clock_out') {
            nextSeg = {
              ...nextSeg,
              outPhotoId: null,
              outPhotoState: nextSeg.clockOut ? 'missing_photo' : null,
            };
            changed = true;
          }
          return nextSeg;
        });

        if (isSlotTargetPurpose && targetIdx !== -1) {
          const targetSeg = nextSegments[targetIdx];
          const photoState = existingPhoto.cleaned
            ? 'cleaned'
            : existingPhoto.missingFile
              ? 'restored_no_photo'
              : 'present';
          // Also unbind this same photoId if it was previously bound to another segment of the same slot
          nextSegments = nextSegments.map((seg, idx) => {
            if (idx === targetIdx) {
              if (targetSlot === 'in') {
                if (seg.inPhotoId === cleanPhotoId && seg.inPhotoState === photoState) return seg;
                changed = true;
                return { ...seg, inPhotoId: cleanPhotoId, inPhotoState: photoState };
              }
              if (seg.outPhotoId === cleanPhotoId && seg.outPhotoState === photoState) return seg;
              changed = true;
              return { ...seg, outPhotoId: cleanPhotoId, outPhotoState: photoState };
            }
            if (targetSlot === 'in' && seg.inPhotoId === cleanPhotoId) {
              changed = true;
              return { ...seg, inPhotoId: null, inPhotoState: seg.clockIn ? 'missing_photo' : null };
            }
            if (targetSlot === 'out' && seg.outPhotoId === cleanPhotoId) {
              changed = true;
              return { ...seg, outPhotoId: null, outPhotoState: seg.clockOut ? 'missing_photo' : null };
            }
            return seg;
          });
          if (!targetSeg) {
            changed = false;
          }
        }

        if (changed) {
          updatedRecord = normalizeRecordOnSave({
            ...migrated,
            segments: nextSegments,
            updatedAt: nowMs,
          });
          await recordsStore.put(updatedRecord);
        } else {
          updatedRecord = migrated;
        }
      }
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }

  return { photo: updatedPhoto, record: updatedRecord, unchanged };
}

/**
 * Atomically updates a photo's metadata (workDate, takenTime, purpose) across same-day or
 * cross-day records inside ONE IndexedDB readwrite transaction on ['records', 'photos'].
 * Never opens or modifies 'photo_blobs', preserves photo.id and all file metadata/hashes,
 * never deletes replaced photos, and never alters the source date's work-hour times.
 */
export async function updatePhotoMetadataTransaction(
  {
    photoId,
    workDate,
    takenTime,
    purpose,
    segmentId = null,
    slot = null,
    syncWorkTime = false,
    expectedPhotoId,
    allowReplace = false,
    expectedSourceWorkDate,
    expectedSourcePurpose,
    expectedSourceBinding,
    nowMs = Date.now(),
  } = {},
  dbOverride = null,
) {
  if (typeof photoId !== 'string' || photoId.trim().length === 0) {
    throw new RangeError(`Invalid photoId: ${String(photoId)}`);
  }
  const cleanPhotoId = photoId.trim();
  if (slot !== null && slot !== 'in' && slot !== 'out') {
    throw new RangeError(`Invalid segment photo slot: ${String(slot)}`);
  }
  if (workDate !== undefined && !isValidDateString(workDate)) {
    throw new RangeError(`Invalid target workDate: ${String(workDate)}`);
  }
  if (
    takenTime !== undefined &&
    takenTime !== null &&
    takenTime !== '' &&
    (typeof takenTime !== 'string' || parseTimeToMinutes(takenTime.trim()) === null)
  ) {
    const err = new Error('请输入有效的拍照时间（HH:MM）');
    err.code = 'INVALID_WORK_TIME';
    throw err;
  }

  const effectiveNowMs = isValidInteger(nowMs) ? nowMs : Date.now();
  const db = dbOverride || (await openAppDb());
  const tx = db.transaction(['records', 'photos'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let updatedPhoto = null;
  let updatedSourceRecord = null;
  let updatedTargetRecord = null;
  let unchanged = false;

  try {
    const photosStore = tx.objectStore('photos');
    const recordsStore = tx.objectStore('records');

    // 1. Validate source photo & optimistic locks BEFORE any write
    const existingPhoto = await photosStore.get(cleanPhotoId);
    if (!existingPhoto) {
      throw new Error('未找到该照片记录');
    }
    if (
      expectedSourceWorkDate !== undefined &&
      existingPhoto.workDate !== expectedSourceWorkDate
    ) {
      const err = new Error('原照片日期已发生变化，请刷新后重试');
      err.code = 'SOURCE_DATE_MISMATCH';
      throw err;
    }
    if (
      expectedSourcePurpose !== undefined &&
      existingPhoto.purpose !== expectedSourcePurpose
    ) {
      const err = new Error('原照片用途已发生变化，请刷新后重试');
      err.code = 'SOURCE_PURPOSE_MISMATCH';
      throw err;
    }

    const sourceDate = existingPhoto.workDate;
    const targetDate = workDate !== undefined ? workDate : sourceDate;
    const nextPurpose =
      purpose !== undefined ? String(purpose).trim() : String(existingPhoto.purpose || '').trim();
    if (!nextPurpose) {
      throw new RangeError('Invalid photo purpose');
    }
    const nextTakenTime =
      takenTime === undefined
        ? (existingPhoto.takenTime ?? null)
        : takenTime === null || takenTime === ''
          ? null
          : takenTime.trim();

    const isSlotTargetPurpose =
      nextPurpose === 'clock_in' || nextPurpose === 'clock_out' || nextPurpose === 'makeup';
    const wantSyncWorkTime = Boolean(syncWorkTime);

    let effectivePurpose = nextPurpose;
    let targetSlot = null;
    if (nextPurpose === 'clock_in') {
      targetSlot = 'in';
      if (slot !== null && slot !== targetSlot) {
        throw new RangeError(`Purpose clock_in conflicts with slot: ${slot}`);
      }
    } else if (nextPurpose === 'clock_out') {
      targetSlot = 'out';
      if (slot !== null && slot !== targetSlot) {
        throw new RangeError(`Purpose clock_out conflicts with slot: ${slot}`);
      }
    } else if (nextPurpose === 'makeup') {
      if (slot !== 'in' && slot !== 'out') {
        const err = new Error('补卡用途必须明确指定上班或下班槽位');
        err.code = 'SLOT_REQUIRED';
        throw err;
      }
      targetSlot = slot;
      effectivePurpose = slot === 'in' ? 'clock_in' : 'clock_out';
    }

    if (wantSyncWorkTime && !isSlotTargetPurpose) {
      const err = new Error('仅上下班或补卡照片支持同步更新实际工时');
      err.code = 'SYNC_WORK_TIME_REQUIRES_SLOT';
      throw err;
    }

    // 2. Load source record & verify expectedSourceBinding across ALL segments
    let sourceMigrated = null;
    const actualBindings = [];
    if (typeof sourceDate === 'string' && isValidDateString(sourceDate)) {
      const existingSourceRec = await recordsStore.get(sourceDate);
      if (existingSourceRec) {
        const sourceDayPhotos = await photosStore.index('by_workDate').getAll(sourceDate);
        sourceMigrated = migrateRecordToV2(existingSourceRec, { dayPhotos: sourceDayPhotos });
        for (const seg of sourceMigrated.segments) {
          if (seg.inPhotoId === cleanPhotoId) {
            actualBindings.push({ segmentId: seg.id, slot: 'in' });
          }
          if (seg.outPhotoId === cleanPhotoId) {
            actualBindings.push({ segmentId: seg.id, slot: 'out' });
          }
        }
      }
    }

    if (expectedSourceBinding !== undefined) {
      if (expectedSourceBinding === null) {
        if (actualBindings.length > 0) {
          const err = new Error('原照片绑定关系已发生变化，请刷新后重试');
          err.code = 'SOURCE_BINDING_MISMATCH';
          throw err;
        }
      } else {
        const expSegId =
          typeof expectedSourceBinding?.segmentId === 'string'
            ? expectedSourceBinding.segmentId.trim()
            : '';
        const expSlot = expectedSourceBinding?.slot;
        const matches =
          actualBindings.length === 1 &&
          actualBindings[0].segmentId === expSegId &&
          actualBindings[0].slot === expSlot;
        if (!matches) {
          const err = new Error('原照片来源槽位已发生变化，请刷新后重试');
          err.code = 'SOURCE_BINDING_MISMATCH';
          throw err;
        }
      }
    }

    // 3. Load & validate target record (must exist and not be noWork, even for attachments,
    //    so purgeOrphanPhotos cannot silently delete photos moved to a record-less date)
    const isCrossDay = targetDate !== sourceDate;
    let targetMigrated = null;
    if (isCrossDay) {
      const existingTargetRec = await recordsStore.get(targetDate);
      if (existingTargetRec) {
        const targetDayPhotos = await photosStore.index('by_workDate').getAll(targetDate);
        targetMigrated = migrateRecordToV2(existingTargetRec, { dayPhotos: targetDayPhotos });
      }
    } else {
      targetMigrated = sourceMigrated;
    }

    if (!targetMigrated || targetMigrated.noWork === true) {
      const err = new Error('目标日期暂无已保存的班次记录，请先保存班次后再移动或绑定照片');
      err.code = 'NO_SAVED_RECORD';
      throw err;
    }

    // 4. Validate target segment, slot occupation, and optional work-time sync BEFORE any write
    let targetIdx = -1;
    let previewedTargetRecord = null;
    if (isSlotTargetPurpose) {
      if (targetMigrated.segments.length === 0) {
        const err = new Error('目标日期暂无已保存的班次段，无法绑定为上下班照片');
        err.code = 'NO_SAVED_RECORD';
        throw err;
      }

      const cleanSegId =
        typeof segmentId === 'string' && segmentId.trim().length > 0 ? segmentId.trim() : '';
      if (cleanSegId) {
        targetIdx = targetMigrated.segments.findIndex((s) => s.id === cleanSegId);
        if (targetIdx === -1) {
          const err = new Error(`未找到目标班次段：${cleanSegId}`);
          err.code = 'SEGMENT_NOT_FOUND';
          throw err;
        }
      } else if (targetMigrated.segments.length === 1) {
        targetIdx = 0;
      } else {
        const err = new Error('存在多个班次段，必须明确指定目标班次');
        err.code = 'AMBIGUOUS_TARGET_SEGMENT';
        throw err;
      }

      const targetSeg = targetMigrated.segments[targetIdx];
      const currentTargetPhotoId =
        targetSlot === 'in' ? (targetSeg.inPhotoId ?? null) : (targetSeg.outPhotoId ?? null);
      const hasExpected = expectedPhotoId !== undefined;
      const normExpected =
        typeof expectedPhotoId === 'string' && expectedPhotoId.trim().length > 0
          ? expectedPhotoId.trim()
          : null;

      if (currentTargetPhotoId !== null && currentTargetPhotoId !== cleanPhotoId) {
        if (!allowReplace) {
          const err = new Error('目标班次槽位已有照片，需先确认替换');
          err.code = 'SLOT_OCCUPIED';
          throw err;
        }
        if (!hasExpected || currentTargetPhotoId !== normExpected) {
          const err = new Error('目标班次原照片已变化，请刷新后重新确认替换');
          err.code = 'EXPECTED_PHOTO_MISMATCH';
          throw err;
        }
      } else if (currentTargetPhotoId === null && hasExpected && normExpected !== null) {
        const err = new Error('目标槽位状态已变化，请刷新后重试');
        err.code = 'EXPECTED_PHOTO_MISMATCH';
        throw err;
      }

      if (wantSyncWorkTime) {
        if (!nextTakenTime || parseTimeToMinutes(nextTakenTime) === null) {
          const err = new Error('同步更新实际工时必须填写有效的拍照时间（HH:MM）');
          err.code = 'INVALID_WORK_TIME';
          throw err;
        }
      } else {
        const slotTime = targetSlot === 'in' ? targetSeg.clockIn : targetSeg.clockOut;
        if (parseTimeToMinutes(slotTime) === null) {
          const err = new Error(
            `目标班次段缺少有效的${targetSlot === 'in' ? '上班' : '下班'}时间，无法绑定`,
          );
          err.code = 'SLOT_TIME_MISSING';
          throw err;
        }
      }
    }

    const photoState = existingPhoto.cleaned
      ? 'cleaned'
      : existingPhoto.missingFile
        ? 'restored_no_photo'
        : 'present';

    const photoMetaChanged =
      existingPhoto.workDate !== targetDate ||
      (existingPhoto.takenTime ?? null) !== nextTakenTime ||
      existingPhoto.purpose !== effectivePurpose;

    const alreadySameSlotOnly =
      !isCrossDay &&
      (!isSlotTargetPurpose ||
        (actualBindings.length === 1 &&
          actualBindings[0].segmentId === targetMigrated.segments[targetIdx].id &&
          actualBindings[0].slot === targetSlot));

    const sameSlotTimeUnchanged =
      !wantSyncWorkTime ||
      (targetSlot === 'in'
        ? targetMigrated.segments[targetIdx]?.clockIn === nextTakenTime
        : targetMigrated.segments[targetIdx]?.clockOut === nextTakenTime);

    const sameSlotStateMatches =
      !isSlotTargetPurpose ||
      (targetSlot === 'in'
        ? targetMigrated.segments[targetIdx]?.inPhotoState === photoState
        : targetMigrated.segments[targetIdx]?.outPhotoState === photoState);

    if (
      !photoMetaChanged &&
      alreadySameSlotOnly &&
      sameSlotTimeUnchanged &&
      sameSlotStateMatches &&
      (isSlotTargetPurpose || actualBindings.length === 0)
    ) {
      updatedPhoto = existingPhoto;
      updatedSourceRecord = sourceMigrated;
      updatedTargetRecord = targetMigrated;
      unchanged = true;
    } else {
      // Pre-validate target record edits in memory BEFORE any write
      let sourceNextSegments = null;
      let sourceChanged = false;
      if (isCrossDay && sourceMigrated) {
        sourceNextSegments = sourceMigrated.segments.map((seg) => {
          let nextSeg = seg;
          if (nextSeg.inPhotoId === cleanPhotoId) {
            nextSeg = {
              ...nextSeg,
              inPhotoId: null,
              inPhotoState: nextSeg.clockIn ? 'missing_photo' : null,
            };
            sourceChanged = true;
          }
          if (nextSeg.outPhotoId === cleanPhotoId) {
            nextSeg = {
              ...nextSeg,
              outPhotoId: null,
              outPhotoState: nextSeg.clockOut ? 'missing_photo' : null,
            };
            sourceChanged = true;
          }
          return nextSeg;
        });
      }

      let targetChanged = false;
      let targetNextSegments = targetMigrated.segments.map((seg, idx) => {
        let nextSeg = { ...seg };
        const isTargetSeg = isSlotTargetPurpose && idx === targetIdx;

        // Unbind this photoId from every non-target slot (prevents one-photo-multi-slot)
        if (nextSeg.inPhotoId === cleanPhotoId && !(isTargetSeg && targetSlot === 'in')) {
          nextSeg.inPhotoId = null;
          nextSeg.inPhotoState = nextSeg.clockIn ? 'missing_photo' : null;
          targetChanged = true;
        }
        if (nextSeg.outPhotoId === cleanPhotoId && !(isTargetSeg && targetSlot === 'out')) {
          nextSeg.outPhotoId = null;
          nextSeg.outPhotoState = nextSeg.clockOut ? 'missing_photo' : null;
          targetChanged = true;
        }

        if (isTargetSeg) {
          if (wantSyncWorkTime) {
            if (targetSlot === 'in' && nextSeg.clockIn !== nextTakenTime) {
              nextSeg.clockIn = nextTakenTime;
              targetChanged = true;
            } else if (targetSlot === 'out' && nextSeg.clockOut !== nextTakenTime) {
              nextSeg.clockOut = nextTakenTime;
              targetChanged = true;
            }
          }
          if (targetSlot === 'in') {
            if (nextSeg.inPhotoId !== cleanPhotoId || nextSeg.inPhotoState !== photoState) {
              nextSeg.inPhotoId = cleanPhotoId;
              nextSeg.inPhotoState = photoState;
              targetChanged = true;
            }
          } else if (nextSeg.outPhotoId !== cleanPhotoId || nextSeg.outPhotoState !== photoState) {
            nextSeg.outPhotoId = cleanPhotoId;
            nextSeg.outPhotoState = photoState;
            targetChanged = true;
          }
        }

        return nextSeg;
      });

      if (targetChanged) {
        if (wantSyncWorkTime) {
          let edited;
          try {
            edited = applyTimeEdit(
              targetMigrated,
              { segments: targetNextSegments, updatedAt: effectiveNowMs },
              effectiveNowMs,
            );
          } catch (err) {
            const invalidErr = new Error(err?.message || '同步后的班次时间校验未通过');
            invalidErr.code = 'INVALID_WORK_TIME';
            throw invalidErr;
          }
          const segCheck = validateSegments(edited.record.segments);
          if (!segCheck.valid) {
            const invalidErr = new Error(`同步后的班次时间无效：${segCheck.errors.join('；')}`);
            invalidErr.code = 'INVALID_WORK_TIME';
            throw invalidErr;
          }
          previewedTargetRecord = edited.record;
        } else {
          previewedTargetRecord = normalizeRecordOnSave({
            ...targetMigrated,
            segments: targetNextSegments,
            updatedAt: effectiveNowMs,
          });
        }
      }

      // 5. All checks passed -> apply writes atomically in ONE transaction
      updatedPhoto = {
        ...existingPhoto,
        workDate: targetDate,
        takenTime: nextTakenTime,
        purpose: effectivePurpose,
      };
      await photosStore.put(updatedPhoto);

      if (isCrossDay && sourceMigrated) {
        if (sourceChanged) {
          updatedSourceRecord = normalizeRecordOnSave({
            ...sourceMigrated,
            segments: sourceNextSegments,
            updatedAt: effectiveNowMs,
          });
          await recordsStore.put(updatedSourceRecord);
        } else {
          updatedSourceRecord = sourceMigrated;
        }
      }

      if (targetChanged && previewedTargetRecord) {
        updatedTargetRecord = previewedTargetRecord;
        await recordsStore.put(updatedTargetRecord);
      } else {
        updatedTargetRecord = targetMigrated;
      }

      if (!isCrossDay) {
        updatedSourceRecord = updatedTargetRecord;
      }
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }

  return {
    photo: updatedPhoto,
    sourceRecord: updatedSourceRecord,
    targetRecord: updatedTargetRecord,
    record: updatedTargetRecord,
    unchanged,
  };
}

/**
 * Atomically saves a short note for ANY date (including rest/leave days without any shift record).
 * Never creates a fake shift record when none exists; if a shift record exists, syncs record.note too.
 */
export async function saveDayNoteTransaction(workDate, noteText = '') {
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }
  if (typeof noteText !== 'string') {
    throw new TypeError('noteText must be a string');
  }

  const trimmed = noteText.trim();
  const nowMs = Date.now();
  const db = await openAppDb();
  const tx = db.transaction(['meta', 'records'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let nextNotes = {};
  try {
    const metaStore = tx.objectStore('meta');
    const existingEntry = await metaStore.get('dayNotes');
    const currentNotes =
      isPlainObject(existingEntry?.value) && validateDayNotes(existingEntry.value).valid
        ? { ...existingEntry.value }
        : {};

    if (trimmed.length > 0) {
      currentNotes[workDate] = trimmed;
    } else {
      delete currentNotes[workDate];
    }
    assertValid(validateDayNotes(currentNotes), 'Invalid dayNotes');
    nextNotes = currentNotes;
    await metaStore.put({ key: 'dayNotes', value: nextNotes });

    const recordsStore = tx.objectStore('records');
    const existingRec = await recordsStore.get(workDate);
    if (existingRec) {
      const normalized = normalizeRecordOnSave({
        ...existingRec,
        note: trimmed,
        updatedAt: nowMs,
      });
      await recordsStore.put(normalized);
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }

  return { workDate, note: trimmed, dayNotes: nextNotes };
}

/**
 * Atomically saves an attachment photo ONLY to `photos` and `photo_blobs`.
 * Never creates, reads, or modifies any record in `records`.
 */
export async function addAttachmentPhotoTransaction({ workDate, photo } = {}) {
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }
  const nowMs = Date.now();
  const normalizedInput = {
    purpose: 'attachment',
    source: 'gallery',
    ...photo,
  };
  const { meta, blobEntry } = buildPhotoPair(workDate, normalizedInput, nowMs);

  const db = await openAppDb();
  const tx = db.transaction(['photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  try {
    await tx.objectStore('photos').put(meta);
    await tx.objectStore('photo_blobs').put(blobEntry);
    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }

  return meta;
}

/**
 * Deletes a single photo metadata entry and its blob in ONE readwrite transaction,
 * and atomically updates any shift segment referencing this photo to `missing_photo`
 * while preserving the shift record and its times.
 */
export async function deletePhotoTransaction(photoId) {
  if (typeof photoId !== 'string' || photoId.trim().length === 0) {
    throw new RangeError(`Invalid photoId: ${String(photoId)}`);
  }
  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let affectedWorkDate = null;

  try {
    const photosStore = tx.objectStore('photos');
    const blobsStore = tx.objectStore('photo_blobs');
    const recordsStore = tx.objectStore('records');

    const photoMeta = await photosStore.get(photoId);
    await photosStore.delete(photoId);
    await blobsStore.delete(photoId);

    if (photoMeta && typeof photoMeta.workDate === 'string' && isValidDateString(photoMeta.workDate)) {
      const existingRec = await recordsStore.get(photoMeta.workDate);
      if (existingRec) {
        const remainingDayPhotos = await photosStore.index('by_workDate').getAll(photoMeta.workDate);
        const migrated = migrateRecordToV2(existingRec, { dayPhotos: remainingDayPhotos });
        let changed = false;

        const nextSegments = migrated.segments.map((seg) => {
          let nextSeg = seg;
          if (seg.inPhotoId === photoId) {
            nextSeg = { ...nextSeg, inPhotoId: null, inPhotoState: 'missing_photo' };
            changed = true;
          }
          if (seg.outPhotoId === photoId) {
            nextSeg = { ...nextSeg, outPhotoId: null, outPhotoState: 'missing_photo' };
            changed = true;
          }
          return nextSeg;
        });

        // If record was v1 (not yet persisted with segments), also persist the missing_photo state when its purpose matched
        if (changed || !Array.isArray(existingRec.segments)) {
          const normalized = normalizeRecordOnSave({
            ...migrated,
            segments: nextSegments,
            updatedAt: Date.now(),
          });
          await recordsStore.put(normalized);
          affectedWorkDate = photoMeta.workDate;
        }
      }
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return { deletedId: photoId, affectedWorkDate };
}

/**
 * Deletes a day's shift record AND all photos (metadata + blobs) for that workDate in ONE transaction:
 * performs bidirectional deletion across both the `by_workDate` index AND every `photoId` referenced
 * by `record.segments` (`inPhotoId` / `outPhotoId`).
 */
export async function deleteDayTransaction(workDate) {
  if (!isValidDateString(workDate)) {
    throw new RangeError(`Invalid workDate: ${String(workDate)}`);
  }
  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let deletedPhotoCount = 0;

  try {
    const recordsStore = tx.objectStore('records');
    const photosStore = tx.objectStore('photos');
    const blobsStore = tx.objectStore('photo_blobs');

    const [existingRec, dayPhotos] = await Promise.all([
      recordsStore.get(workDate),
      photosStore.index('by_workDate').getAll(workDate),
    ]);

    const photoIdsToDelete = new Set();
    for (const p of dayPhotos) {
      if (p && typeof p.id === 'string' && p.id.trim()) {
        photoIdsToDelete.add(p.id.trim());
      }
    }
    if (existingRec && Array.isArray(existingRec.segments)) {
      for (const seg of existingRec.segments) {
        if (!seg || typeof seg !== 'object') continue;
        if (typeof seg.inPhotoId === 'string' && seg.inPhotoId.trim()) {
          photoIdsToDelete.add(seg.inPhotoId.trim());
        }
        if (typeof seg.outPhotoId === 'string' && seg.outPhotoId.trim()) {
          photoIdsToDelete.add(seg.outPhotoId.trim());
        }
      }
    }

    await recordsStore.delete(workDate);

    for (const pid of photoIdsToDelete) {
      await photosStore.delete(pid);
      await blobsStore.delete(pid);
      deletedPhotoCount += 1;
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return { deletedWorkDate: workDate, deletedPhotoCount };
}

/**
 * Validates settings (including defaultRuleSnapshot) and dayOverrides, then writes both into `meta`
 * in ONE readwrite transaction. Never modifies historical shift records.
 */
export async function saveSettingsAndOverrides({ settings, dayOverrides } = {}) {
  let normalizedSettings;
  let clonedOverrides;

  if (settings !== undefined) {
    assertValid(validateSettingsFields(settings), 'Invalid settings');
    assertValid(
      validateRuleSnapshot(settings.defaultRuleSnapshot),
      'Invalid settings.defaultRuleSnapshot',
    );
    normalizedSettings = mergeWithDefaultSettings(settings);
  }

  if (dayOverrides !== undefined) {
    assertValid(validateDayOverrides(dayOverrides), 'Invalid dayOverrides');
    clonedOverrides = { ...dayOverrides };
  }

  const db = await openAppDb();
  const tx = db.transaction(['meta'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  try {
    const metaStore = tx.objectStore('meta');
    if (normalizedSettings !== undefined) {
      await metaStore.put({ key: 'settings', value: normalizedSettings });
    }
    if (clonedOverrides !== undefined) {
      await metaStore.put({ key: 'dayOverrides', value: clonedOverrides });
    }
    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return {
    settings: normalizedSettings,
    dayOverrides: clonedOverrides,
  };
}

/**
 * Atomically saves settings (and optional dayOverrides) and, when syncHistoryRecords is true,
 * batch-updates every saved historical record's ruleSnapshot via resolveRuleSnapshotForDate
 * in ONE IndexedDB readwrite transaction.
 */
export async function saveSettingsAndSyncHistoryTransaction({
  settings,
  dayOverrides,
  syncHistoryRecords = false,
  nowMs = Date.now(),
} = {}) {
  if (!syncHistoryRecords) {
    const saved = await saveSettingsAndOverrides({ settings, dayOverrides });
    return { ...saved, updatedHistoryCount: 0 };
  }

  let normalizedSettings;
  let clonedOverrides;

  if (settings !== undefined) {
    assertValid(validateSettingsFields(settings), 'Invalid settings');
    assertValid(
      validateRuleSnapshot(settings.defaultRuleSnapshot),
      'Invalid settings.defaultRuleSnapshot',
    );
    normalizedSettings = mergeWithDefaultSettings(settings);
  }
  if (dayOverrides !== undefined) {
    assertValid(validateDayOverrides(dayOverrides), 'Invalid dayOverrides');
    clonedOverrides = { ...dayOverrides };
  }

  const effectiveNow = isValidInteger(nowMs) ? nowMs : Date.now();
  const db = await openAppDb();
  const tx = db.transaction(['meta', 'records'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let updatedHistoryCount = 0;

  try {
    const metaStore = tx.objectStore('meta');
    const recordsStore = tx.objectStore('records');

    const currentSettingsEntry = await metaStore.get('settings');
    const finalSettings =
      normalizedSettings !== undefined
        ? normalizedSettings
        : mergeWithDefaultSettings(currentSettingsEntry?.value);

    const currentOverridesEntry = await metaStore.get('dayOverrides');
    const finalOverrides =
      clonedOverrides !== undefined
        ? clonedOverrides
        : isPlainObject(currentOverridesEntry?.value)
          ? currentOverridesEntry.value
          : {};

    if (normalizedSettings !== undefined) {
      await metaStore.put({ key: 'settings', value: finalSettings });
    }
    if (clonedOverrides !== undefined) {
      await metaStore.put({ key: 'dayOverrides', value: finalOverrides });
    }

    const allRecords = await recordsStore.getAll();
    for (let i = 0; i < allRecords.length; i += 1) {
      const rec = allRecords[i];
      if (!rec || !isValidDateString(rec.workDate)) continue;
      const nextRule = resolveRuleSnapshotForDate(rec.workDate, {
        defaultRuleSnapshot: finalSettings.defaultRuleSnapshot,
        dayOverrides: finalOverrides,
        weekendWorkMode: finalSettings.weekendWorkMode,
      });
      const updatedRec = normalizeRecordOnSave({
        ...rec,
        ruleSnapshot: nextRule,
        calcVersion: CALC_VERSION,
        updatedAt: effectiveNow,
      });
      await recordsStore.put(updatedRec);
      updatedHistoryCount += 1;
    }

    await donePromise;
    return {
      settings: finalSettings,
      dayOverrides: finalOverrides,
      updatedHistoryCount,
    };
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw normalizeStorageError(err);
  }
}

/**
 * Validates every location entry and replaces the `locations` store in ONE readwrite transaction.
 */
export async function saveLocationsList(locations) {
  if (!Array.isArray(locations)) {
    throw new TypeError('locations must be an array');
  }

  const seenIds = new Set();
  const validated = locations.map((loc, idx) => {
    assertValid(validateLocation(loc), `Invalid location at index ${idx}`);
    if (seenIds.has(loc.id)) {
      throw new RangeError(`Duplicate location id: ${loc.id}`);
    }
    seenIds.add(loc.id);
    return { ...loc };
  });

  const db = await openAppDb();
  const tx = db.transaction(['locations'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  try {
    const store = tx.objectStore('locations');
    await store.clear();
    for (const loc of validated) {
      await store.put(loc);
    }
    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return sortLocationsDesc(validated);
}

/**
 * Computes total registered byte size and count of active (non-cleaned, non-missing) photos.
 */
export async function getRegisteredPhotoStats() {
  const db = await openAppDb();
  const tx = db.transaction(['photos'], 'readonly');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  const allPhotos = await tx.objectStore('photos').getAll();
  await donePromise;
  return computeRegisteredPhotoStats(allPhotos);
}

/**
 * Cleans up photo blobs older than the natural-month cutoff computed by computeCleanupCutoffDate.
 * Marks cleaned metadata placeholders as `{ ...p, cleaned: true, byteSize: 0 }`,
 * updates matching segment photo states to 'cleaned' (never false-alarming missing_photo),
 * and preserves all shift records.
 */
export async function cleanupPhotosOlderThanMonths(nMonths, nowDate = new Date()) {
  const cutoffDate = computeCleanupCutoffDate(nowDate, nMonths);

  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let cleanedCount = 0;
  let freedBytes = 0;

  try {
    const recordsStore = tx.objectStore('records');
    const photosStore = tx.objectStore('photos');
    const blobsStore = tx.objectStore('photo_blobs');
    const allPhotos = await photosStore.getAll();
    const cleanedByDate = new Map();

    for (const photo of allPhotos) {
      if (typeof photo.workDate === 'string' && photo.workDate < cutoffDate && !photo.cleaned) {
        const bytes =
          typeof photo.byteSize === 'number' &&
          Number.isFinite(photo.byteSize) &&
          photo.byteSize > 0
            ? photo.byteSize
            : 0;
        await blobsStore.delete(photo.id);
        await photosStore.put({
          ...photo,
          cleaned: true,
          byteSize: 0,
          contentHash: null,
          blobHash: null,
        });
        cleanedCount += 1;
        freedBytes += bytes;

        if (!cleanedByDate.has(photo.workDate)) {
          cleanedByDate.set(photo.workDate, new Set());
        }
        cleanedByDate.get(photo.workDate).add(photo.id);
      }
    }

    // Update referencing shift record segment slots to 'cleaned' in the SAME transaction
    for (const [workDate, cleanedIds] of cleanedByDate.entries()) {
      const existingRec = await recordsStore.get(workDate);
      if (!existingRec) continue;
      const dayPhotos = await photosStore.index('by_workDate').getAll(workDate);
      const migrated = migrateRecordToV2(existingRec, { dayPhotos });
      let changed = false;
      const nextSegments = migrated.segments.map((seg) => {
        let nextSeg = seg;
        if (seg.inPhotoId && cleanedIds.has(seg.inPhotoId)) {
          nextSeg = { ...nextSeg, inPhotoState: 'cleaned' };
          changed = true;
        }
        if (seg.outPhotoId && cleanedIds.has(seg.outPhotoId)) {
          nextSeg = { ...nextSeg, outPhotoState: 'cleaned' };
          changed = true;
        }
        return nextSeg;
      });
      if (changed || !Array.isArray(existingRec.segments)) {
        const normalized = normalizeRecordOnSave({
          ...migrated,
          segments: nextSegments,
        });
        await recordsStore.put(normalized);
      }
    }

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    throw err;
  }

  return { cutoffDate, cleanedCount, freedBytes };
}

/**
 * Exports v2 records, settings, dayOverrides, dayNotes, and locations as a pretty JSON backup string (without photos).
 */
export async function exportBackupJsonString() {
  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'locations', 'meta'], 'readonly');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  const [rawRecords, rawPhotos, rawLocations, settingsEntry, overridesEntry, notesEntry] =
    await Promise.all([
      tx.objectStore('records').getAll(),
      tx.objectStore('photos').getAll(),
      tx.objectStore('locations').getAll(),
      tx.objectStore('meta').get('settings'),
      tx.objectStore('meta').get('dayOverrides'),
      tx.objectStore('meta').get('dayNotes'),
    ]);
  await donePromise;

  const settings = mergeWithDefaultSettings(settingsEntry?.value);
  const rawOverrides = overridesEntry?.value;
  const dayOverrides =
    isPlainObject(rawOverrides) && validateDayOverrides(rawOverrides).valid
      ? { ...rawOverrides }
      : {};
  const rawNotes = notesEntry?.value;
  const dayNotes =
    isPlainObject(rawNotes) && validateDayNotes(rawNotes).valid ? { ...rawNotes } : {};

  const photosByDate = new Map();
  for (const p of rawPhotos) {
    if (!p || typeof p.workDate !== 'string') continue;
    if (!photosByDate.has(p.workDate)) {
      photosByDate.set(p.workDate, []);
    }
    photosByDate.get(p.workDate).push(p);
  }

  const migratedRecords = rawRecords.map((rec) =>
    migrateRecordToV2(rec, { dayPhotos: photosByDate.get(rec.workDate) || [] }),
  );

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: Date.now(),
    backupType: 'records_only',
    description: '记录备份（不含照片）',
    records: sortRecordsAsc(migratedRecords),
    settings,
    dayOverrides,
    dayNotes,
    locations: sortLocationsDesc(rawLocations),
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Validates a backup JSON string/object FIRST before touching IndexedDB.
 * Supports v1 and v2 backups (auto-migrating v1 records to v2 segments[] and marking missing local blobs as restored_no_photo).
 * If invalid, returns `{ ok: false, errors, restoredCount: 0 }` leaving DB 100% untouched.
 * If valid, atomically overwrites `records`, `locations` (if present), and `meta` (`settings`/`dayOverrides`/`dayNotes`),
 * without deleting `photos` or `photo_blobs`.
 */
export async function restoreBackupJsonOverwrite(jsonText) {
  const parsed = parseAndValidateBackupJson(jsonText, { maxSchemaVersion: SCHEMA_VERSION });
  if (!parsed.valid) {
    return { ok: false, errors: parsed.errors, restoredCount: 0 };
  }

  let nextLocations;
  let nextSettings;
  let nextDayOverrides;
  let nextDayNotes;

  try {
    if (parsed.data.locations !== undefined) {
      const seenLocIds = new Set();
      nextLocations = parsed.data.locations.map((loc) => {
        assertValid(validateLocation(loc), 'Invalid backup location');
        if (seenLocIds.has(loc.id)) {
          throw new Error(`Duplicate location id in backup: ${loc.id}`);
        }
        seenLocIds.add(loc.id);
        return { ...loc };
      });
    }
    if (parsed.data.settings !== undefined) {
      nextSettings = mergeWithDefaultSettings(parsed.data.settings);
    }
    if (parsed.data.dayOverrides !== undefined) {
      nextDayOverrides = { ...parsed.data.dayOverrides };
    } else if (parsed.data.settings?.dayOverrides !== undefined) {
      nextDayOverrides = { ...parsed.data.settings.dayOverrides };
    }
    if (parsed.data.dayNotes !== undefined) {
      assertValid(validateDayNotes(parsed.data.dayNotes), 'Invalid backup dayNotes');
      nextDayNotes = { ...parsed.data.dayNotes };
    } else {
      nextDayNotes = {};
    }
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      restoredCount: 0,
    };
  }

  const db = await openAppDb();
  const tx = db.transaction(['records', 'photos', 'photo_blobs', 'locations', 'meta'], 'readwrite');
  const donePromise = tx.done;
  donePromise.catch(() => {});

  let normalizedRecords = [];

  try {
    // Check which local photo blobs actually exist on this device (NEVER delete local photos!)
    const [existingPhotos, existingBlobKeys] = await Promise.all([
      tx.objectStore('photos').getAll(),
      tx.objectStore('photo_blobs').getAllKeys(),
    ]);
    const blobKeySet = new Set(existingBlobKeys);
    const localAvailablePhotoIds = new Set();
    for (const p of existingPhotos) {
      if (p && typeof p.id === 'string' && !p.cleaned && !p.missingFile && blobKeySet.has(p.id)) {
        localAvailablePhotoIds.add(p.id);
      }
    }

    const migratedPayload = migrateBackupPayloadToV2(parsed.data, { localAvailablePhotoIds });
    normalizedRecords = migratedPayload.records.map((rec) => normalizeRecordOnSave(rec));

    const recordsStore = tx.objectStore('records');
    await recordsStore.clear();
    for (const rec of normalizedRecords) {
      await recordsStore.put(rec);
    }

    if (nextLocations !== undefined) {
      const locationsStore = tx.objectStore('locations');
      await locationsStore.clear();
      for (const loc of nextLocations) {
        await locationsStore.put(loc);
      }
    }

    const metaStore = tx.objectStore('meta');
    if (nextSettings !== undefined) {
      await metaStore.put({ key: 'settings', value: nextSettings });
    }
    if (nextDayOverrides !== undefined) {
      await metaStore.put({ key: 'dayOverrides', value: nextDayOverrides });
    }
    await metaStore.put({ key: 'dayNotes', value: nextDayNotes });

    await donePromise;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Ignore already-aborted transaction.
    }
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      restoredCount: 0,
    };
  }

  return {
    ok: true,
    errors: [],
    restoredCount: normalizedRecords.length,
  };
}

function mapRoleToPhotoPurpose(role) {
  if (role === ITEM_ROLES.CLOCK_IN || role === ITEM_ROLES.SEG2_CLOCK_IN) return 'clock_in';
  if (role === ITEM_ROLES.CLOCK_OUT || role === ITEM_ROLES.SEG2_CLOCK_OUT) return 'clock_out';
  return 'attachment';
}

function extractBatchItemPhoto(
  item,
  purposeOverride,
  fallbackWorkerName,
  fallbackLocationName,
  nowMsOverride,
  explicitPhotoId,
) {
  const raw =
    item?.photoData ??
    item?.photo ??
    (item?.blob ? { blob: item.blob, ...(item.photoMeta ?? {}) } : null);
  if (!raw || !raw.blob) {
    return null;
  }
  const fallbackLoc =
    typeof fallbackLocationName === 'string' ? fallbackLocationName.trim() : '';
  const itemLoc = typeof item?.locationName === 'string' ? item.locationName.trim() : '';
  const contentHash =
    (typeof item?.contentHash === 'string' && item.contentHash.trim().length > 0
      ? item.contentHash.trim()
      : null) ??
    (typeof raw?.contentHash === 'string' && raw.contentHash.trim().length > 0
      ? raw.contentHash.trim()
      : null);
  const blobHash =
    (typeof raw?.blobHash === 'string' && raw.blobHash.trim().length > 0
      ? raw.blobHash.trim()
      : null) ??
    (typeof item?.blobHash === 'string' && item.blobHash.trim().length > 0
      ? item.blobHash.trim()
      : null);

  return {
    ...(explicitPhotoId ? { id: explicitPhotoId } : {}),
    purpose: purposeOverride ?? mapRoleToPhotoPurpose(item.role),
    source: 'batch',
    blob: raw.blob,
    mime: raw.mime ?? raw.blob.type ?? 'image/jpeg',
    ext: raw.ext ?? '.jpg',
    byteSize: raw.byteSize ?? raw.blob.size ?? 0,
    width: raw.width ?? 0,
    height: raw.height ?? 0,
    takenTime: parseTimeToMinutes(item.time) !== null ? item.time : null,
    locationName: fallbackLoc || itemLoc,
    workerName: item.workerName ?? fallbackWorkerName ?? '',
    contentHash,
    blobHash,
    ...(isValidInteger(raw.createdAt)
      ? { createdAt: raw.createdAt }
      : isValidInteger(nowMsOverride)
        ? { createdAt: nowMsOverride }
        : {}),
  };
}

function normalizeExifCoords(rawCoords) {
  if (
    !rawCoords ||
    typeof rawCoords !== 'object' ||
    typeof rawCoords.lat !== 'number' ||
    !Number.isFinite(rawCoords.lat) ||
    rawCoords.lat < -90 ||
    rawCoords.lat > 90 ||
    typeof rawCoords.lng !== 'number' ||
    !Number.isFinite(rawCoords.lng) ||
    rawCoords.lng < -180 ||
    rawCoords.lng > 180
  ) {
    return null;
  }
  const accuracy =
    typeof rawCoords.accuracy === 'number' &&
    Number.isFinite(rawCoords.accuracy) &&
    rawCoords.accuracy >= 0
      ? rawCoords.accuracy
      : 30;
  return {
    lat: rawCoords.lat,
    lng: rawCoords.lng,
    accuracy,
  };
}

/**
 * Saves all selected dates, including standalone attachments, in one transaction.
 * Any failure leaves the preview available for a safe retry.
 */
export async function commitBatchPlanTransaction(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.dayGroups)) {
    throw new TypeError('Invalid batch plan');
  }
  return runShiftWriteTransaction(tx => writeBatchPlan(tx, plan));
}

async function assertRecordUnchanged(tx, workDate, existing, reviewed, hint = '请重新打开批量导图核对') {
  const conflict = () => new Error(workDate + ' 的工时记录已变更，' + hint);
  if (!existing || !reviewed) throw conflict();

  // Match the migration used when the preview read the record, including old photo slots.
  const photos = await tx.objectStore('photos').index('by_workDate').getAll(workDate);
  const blobs = tx.objectStore('photo_blobs');
  const dayPhotos = await Promise.all(photos.map(async photo =>
    photo.cleaned || await blobs.getKey(photo.id) ? photo : { ...photo, missingFile: true },
  ));
  const current = migrateRecordToV2(existing, { dayPhotos });
  // Two edits can share an updatedAt value, for example after clock calibration.
  const sortObjectKeys = (_key, value) => isPlainObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value;
  if (JSON.stringify(current, sortObjectKeys) !== JSON.stringify(reviewed, sortObjectKeys)) {
    throw conflict();
  }
}

async function writeBatchPlan(tx, plan) {
  const settingsEntry = await tx.objectStore('meta').get('settings');
  const settings = mergeWithDefaultSettings(settingsEntry?.value);
  const nowMs = Date.now() + (isValidInteger(settings.clockOffsetMs) ? settings.clockOffsetMs : 0);
  const { hashes } = await readActivePhotoHashes(tx);
  const recordsStore = tx.objectStore('records');

  let createdDays = 0;
  let overwrittenDays = 0;
  let appendedDays = 0;
  let skippedDays = 0;
  let savedPhotos = 0;

  for (const group of plan.dayGroups) {
    const policy = group.conflictPolicy;
    const workDate = group.workDate;
    const items = Array.isArray(group.items) ? group.items : [];
    const trimmedGroupLocation =
      typeof group.locationName === 'string' ? group.locationName.trim() : '';

    if (policy === CONFLICT_POLICIES.SKIP) {
      skippedDays += 1;
      continue;
    }

    for (const item of items) {
      if (item.contentHash && !item.allowDuplicate && hashes.has(item.contentHash)) {
        throw new Error(`「${item.fileName || '照片'}」已入库，请从本批移除重复照片后重试`);
      }
      if (item.contentHash) hashes.add(item.contentHash);
    }

    const existing = await recordsStore.get(workDate);
    const changesRecord =
      policy === CONFLICT_POLICIES.CREATE || policy === CONFLICT_POLICIES.OVERWRITE;
    if (!changesRecord && policy !== CONFLICT_POLICIES.APPEND_ATTACHMENTS) {
      throw new RangeError(`Unsupported batch conflict policy: ${String(policy)}`);
    }
    const extractedSegments = changesRecord
      ? extractBatchDaySegments(group, existing ? { [workDate]: existing } : {})
      : [];

    if (extractedSegments.length === 0) {
      const pairs = items.map(item => {
        const photo = extractBatchItemPhoto(item, 'attachment', settings.workerName, trimmedGroupLocation, nowMs);
        if (!photo) throw new Error(`「${item.fileName || '照片'}」未能读取，请重新选择原图`);
        return buildPhotoPair(workDate, photo, nowMs);
      });
      await putPhotoPairs(tx, pairs);
      savedPhotos += pairs.length;
      appendedDays += 1;
      continue;
    }

    if (policy === CONFLICT_POLICIES.OVERWRITE) {
      await assertRecordUnchanged(tx, workDate, existing, plan.existingByDate?.[workDate]);
    }

    const scheduledWorkday =
      typeof group.scheduledWorkday === 'boolean'
        ? group.scheduledWorkday
        : isScheduledWorkday(workDate, plan.dayOverrides ?? {});

    // Share exact same ruleSnapshot resolution (lunch + weekend policy) as preview & live clocking
    const ruleSnapshot = resolveRuleSnapshotForDate(workDate, {
      defaultRuleSnapshot: settings.defaultRuleSnapshot,
      dayOverrides: plan.dayOverrides ?? {},
      weekendWorkMode: plan.weekendWorkMode ?? settings.weekendWorkMode ?? 'overtime',
      existingRuleSnapshot: group.ruleSnapshot ?? existing?.ruleSnapshot ?? null,
      useExistingRule: Boolean(group.ruleSnapshot),
    });

    const clockInItem = items.find((it) => it.role === ITEM_ROLES.CLOCK_IN);
    const clockOutItem = items.find((it) => it.role === ITEM_ROLES.CLOCK_OUT);
    const workerName =
      clockInItem?.workerName ??
      clockOutItem?.workerName ??
      existing?.workerName ??
      settings.workerName ??
      '';

    const trimmedClockInLoc =
      typeof clockInItem?.locationName === 'string' ? clockInItem.locationName.trim() : '';
    const trimmedClockOutLoc =
      typeof clockOutItem?.locationName === 'string' ? clockOutItem.locationName.trim() : '';
    const trimmedExistingLoc =
      typeof existing?.locationName === 'string' ? existing.locationName.trim() : '';
    const locationName =
      trimmedGroupLocation ||
      trimmedClockInLoc ||
      trimmedClockOutLoc ||
      (group.locationName === undefined ? trimmedExistingLoc : '');

    const validGroupLocationSource =
      typeof group.locationSource === 'string' && LOCATION_SOURCES.includes(group.locationSource)
        ? group.locationSource
        : null;

    let locationSource;
    if (locationName.length === 0) {
      locationSource = 'empty';
    } else if (validGroupLocationSource && validGroupLocationSource !== 'empty') {
      locationSource = validGroupLocationSource;
    } else if (
      typeof existing?.locationSource === 'string' &&
      LOCATION_SOURCES.includes(existing.locationSource) &&
      existing.locationSource !== 'empty' &&
      existing.locationName === locationName
    ) {
      locationSource = existing.locationSource;
    } else {
      locationSource = 'manual';
    }

    const rawExifCoords =
      group.exifCoords ?? items.find((it) => it && it.exifCoords)?.exifCoords ?? null;
    const exifCoords = normalizeExifCoords(rawExifCoords);
    const locationConfirm =
      locationName.length > 0 && exifCoords
        ? {
            name: locationName,
            coords: exifCoords,
            nowMs,
          }
        : null;

    // Pre-assign deterministic photo IDs per batch item so every segment binds its exact saved photo ID
    const itemPhotoIdMap = new Map();
    const dayPhotos = [];
    for (const item of items) {
      const photoId = generateId('photo');
      const photoObj = extractBatchItemPhoto(
        item,
        undefined,
        workerName,
        locationName,
        nowMs,
        photoId,
      );
      if (!photoObj) throw new Error(`「${item.fileName || '照片'}」未能读取，请重新选择原图`);
      itemPhotoIdMap.set(item.id, photoId);
      dayPhotos.push(photoObj);
    }

    const existingMigrated = existing ? migrateRecordToV2(existing) : null;
    const recordSegments = extractedSegments.map((seg, idx) => {
      const boundInId = seg.inItemId ? itemPhotoIdMap.get(seg.inItemId) ?? null : null;
      const boundOutId = seg.outItemId ? itemPhotoIdMap.get(seg.outItemId) ?? null : null;
      // Preserve existing seg_1 inPhotoId if overnight clockOut merged onto an existing shift
      const preservedInId =
        !boundInId && idx === 0 && !seg.inItemId && existingMigrated?.segments?.[0]?.inPhotoId
          ? existingMigrated.segments[0].inPhotoId
          : null;
      const finalInId = boundInId ?? preservedInId;
      const finalInState =
        seg.clockIn === null
          ? null
          : finalInId
            ? 'present'
            : idx === 0 && !seg.inItemId && existingMigrated?.segments?.[0]?.inPhotoState
              ? existingMigrated.segments[0].inPhotoState
              : 'missing_photo';
      const finalOutState =
        seg.clockOut === null ? null : boundOutId ? 'present' : 'missing_photo';

      return {
        id: seg.id || `seg_${idx + 1}`,
        clockIn: seg.clockIn,
        clockInAt: null,
        clockOut: seg.clockOut,
        clockOutAt: null,
        inPhotoId: finalInId,
        outPhotoId: boundOutId,
        inPhotoState: finalInState,
        outPhotoState: finalOutState,
      };
    });

    const record = {
      workDate,
      clockIn: recordSegments[0]?.clockIn ?? null,
      clockInAt: null,
      clockOut: recordSegments[recordSegments.length - 1]?.clockOut ?? null,
      clockOutAt: null,
      segments: recordSegments,
      scheduledWorkday,
      manualMissing: false,
      noWork: false,
      ruleSnapshot,
      calcVersion: CALC_VERSION,
      workerName,
      locationName,
      locationSource,
      note: existing?.note ?? '',
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
    };

    await writeShiftRecord(tx, {
      record,
      isStrictlyNew: policy === CONFLICT_POLICIES.CREATE,
      photos: dayPhotos,
      locationConfirm,
    });

    savedPhotos += dayPhotos.length;
    if (policy === CONFLICT_POLICIES.CREATE) {
      createdDays += 1;
    } else {
      overwrittenDays += 1;
    }
  }

  return {
    createdDays,
    overwrittenDays,
    appendedDays,
    skippedDays,
    savedPhotos,
  };
}

/**
 * Translates browser storage QuotaExceededError into a clear plain-Chinese message.
 */
export function normalizeStorageError(err) {
  if (!err) {
    return new Error('本地存储写入失败，请稍后重试');
  }
  const name = err?.name || '';
  const msg = err?.message || String(err);
  if (
    name === 'QuotaExceededError' ||
    /quota|storage.*full|disk.*full|NS_ERROR_DOM_QUOTA_REACHED/i.test(msg)
  ) {
    const friendly = new Error('本地存储空间不足，请先到「设置」按月清理旧照片或导出备份后再试');
    friendly.name = 'QuotaExceededError';
    friendly.code = 'STORAGE_QUOTA_EXCEEDED';
    friendly.cause = err;
    return friendly;
  }
  return err;
}

/**
 * Queries browser StorageManager estimate safely (never throws if unsupported).
 */
export async function getStorageQuotaEstimate() {
  try {
    if (typeof navigator?.storage?.estimate === 'function') {
      const est = await navigator.storage.estimate();
      const usage = typeof est?.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
      const quota = typeof est?.quota === 'number' && Number.isFinite(est.quota) ? est.quota : 0;
      const ratio = quota > 0 ? usage / quota : 0;
      return { supported: true, usage, quota, ratio, nearFull: quota > 0 && ratio >= 0.85 };
    }
  } catch {
    // ignore unsupported environments
  }
  return { supported: false, usage: 0, quota: 0, ratio: 0, nearFull: false };
}


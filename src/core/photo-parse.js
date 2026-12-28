/**
 * Local-only EXIF datetime extraction (zero UTC conversion) and local offline
 * Tesseract.js ('eng') OCR photo parser with serial batch processing.
 * Zero external network calls or CDNs.
 */

import exifr from 'exifr';
import {
  isValidDateString,
  parseTimeToMinutes,
  formatLocalDate,
  formatLocalTime,
  addDays,
} from './date.js';
import { matchGeofences } from './location.js';
import { lookupOfflineChinaRegion } from './china-geo.js';
import {
  compressGalleryPhoto,
  computeBlobHash,
  decodeCleanImage,
  extractEmbeddedPhotoMeta,
} from './watermark.js';

export const OCR_INIT_FAILED_MESSAGE = '本地时间识别启动失败，请手动填写日期和时间';
export const UNRECOGNIZED_TIME_MESSAGE = '未识别到拍摄时间，请手动选择';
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

const DATE_CANDIDATE_RE = /(?<!\d)(\d{4})\s*([-./:])\s*(\d{1,2})\s*\2\s*(\d{1,2})(?!\d)/g;
const TIME_CANDIDATE_RE = /(?<!\d)(?<!\d[:：])(\d{1,2})\s*[:：]\s*(\d{2})(?::(\d{2}))?(?!\d)(?!:\d)/g;
const EXIF_RAW_DATETIME_RE =
  /^(\d{4})[-./:](\d{2})[-./:](\d{2})(?:[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?)?/;
const LOCATION_LABEL_RE =
  /(?:地点|地址|位置|项目|工地|Location|Address|Site)\s*[:：]\s*([^\r\n]{2,48})/gi;
// Matches unlabelled Chinese watermark address lines (e.g. 浙江省宁波市鄞州区中山东路123号)
const CHINESE_ADDRESS_RE =
  /([\u4e00-\u9fa5]{2,8}(?:省|自治区|特别行政区|市)[\u4e00-\u9fa50-9\-·（）()]{1,36}(?:市|区|县|镇|乡|街道|路|道|街|巷|弄|号|广场|园区|大厦|小区|工地|村|桥|厂|港)[\u4e00-\u9fa50-9\-·（）()]{0,16})/g;
const CHINESE_DISTRICT_ROAD_RE =
  /([\u4e00-\u9fa5]{2,8}(?:区|县|镇|街道)[\u4e00-\u9fa50-9\-·（）()]{1,28}(?:路|道|街|巷|弄|号|广场|园区|大厦|小区|工地|村)[\u4e00-\u9fa50-9\-·（）()]{0,12})/g;

const EXIF_DATE_TAG_PRIORITY = Object.freeze([
  'DateTimeOriginal',
  'CreateDate',
  'DateTimeDigitized',
  'ModifyDate',
]);

const MAX_OCR_INPUT_SIDE = 1600;
const MIN_CROP_OCR_WIDTH = 960;
const MAX_CROP_UPSCALE = 2.5;

export const WATERMARK_OCR_REGIONS = Object.freeze([
  Object.freeze({ key: 'bottom_35', x: 0, y: 0.65, w: 1, h: 0.35 }),
  Object.freeze({ key: 'bottom_left', x: 0, y: 0.6, w: 0.62, h: 0.4 }),
  Object.freeze({ key: 'bottom_right', x: 0.38, y: 0.6, w: 0.62, h: 0.4 }),
  Object.freeze({ key: 'top_25', x: 0, y: 0, w: 1, h: 0.25 }),
]);

const EXIF_LOCATION_TEXT_TAGS = Object.freeze([
  'ImageDescription',
  'UserComment',
  'XPComment',
  'Sublocation',
  'City',
  'Location',
]);

const EXIF_DIRECT_LOCATION_TAGS = new Set(['Sublocation', 'City', 'Location']);
const IGNORED_LOCATION_VALUES = new Set([
  '未填写',
  '无',
  'none',
  'n/a',
  'na',
  'null',
  'undefined',
  '-',
  '--',
]);
const GENERIC_CAMERA_DESC_RE =
  /^(?:olympus|sony|canon|nikon|fujifilm|panasonic|leica|samsung|huawei|xiaomi|iphone|dcim|exif|default)\b/i;

function pad2(str) {
  return String(str).padStart(2, '0');
}

function normalizeTimeCandidate(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (parseTimeToMinutes(trimmed) !== null) {
    return trimmed;
  }
  const secMatch = /^(\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (secMatch) {
    const sec = Number(secMatch[3]);
    const hhmm = `${secMatch[1]}:${secMatch[2]}`;
    if (Number.isInteger(sec) && sec >= 0 && sec <= 59 && parseTimeToMinutes(hhmm) !== null) {
      return hhmm;
    }
  }
  return null;
}

/**
 * Collapses Tesseract's spurious spaces between adjacent CJK characters/punctuation
 * (e.g. "地 点 ： 浙 江 省 宁 波 市" -> "地点：浙江省宁波市") while preserving ASCII word spaces.
 */
function normalizeCjkOcrSpacing(text) {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  let s = text;
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/([\u4e00-\u9fa5])[ \t]+([\u4e00-\u9fa5])/g, '$1$2')
      .replace(/([\u4e00-\u9fa5])[ \t]+([：:，,。·（）()])/g, '$1$2')
      .replace(/([：:，,。·（）()])[ \t]+([\u4e00-\u9fa5])/g, '$1$2')
      .replace(/(\d+)[ \t]+(号|弄|栋|幢|楼|室|期|区|单元)/g, '$1$2')
      .replace(/([\u4e00-\u9fa5])[ \t]+(\d+(?:号|弄|栋|幢|楼|室|期|区|单元))/g, '$1$2');
  }
  return s;
}

function cleanLocationCandidate(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  const cleaned = normalizeCjkOcrSpacing(raw)
    .replace(/\0/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[:：,，;；|·•📍]+|[,，;；|·•]+$/g, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 48) {
    return '';
  }
  if (
    IGNORED_LOCATION_VALUES.has(cleaned.toLowerCase()) ||
    /^(?:未填写|未获取|定位中|暂未获取|定位失败|定位超时|当前离线)/.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

/**
 * Extracts strictly valid unique YYYY-MM-DD date candidates from free text in order of appearance.
 * Supports YYYY-MM-DD, YYYY.MM.DD, YYYY/MM/DD, and YYYY:MM:DD with non-digit boundaries.
 */
export function extractDateCandidatesFromText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const seen = new Set();
  const results = [];
  DATE_CANDIDATE_RE.lastIndex = 0;

  let match;
  while ((match = DATE_CANDIDATE_RE.exec(text)) !== null) {
    const normalized = `${match[1]}-${pad2(match[3])}-${pad2(match[4])}`;
    if (isValidDateString(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }
  return results;
}

/**
 * Extracts strictly valid unique HH:MM time candidates from free text in order of appearance.
 * Handles HH:MM and HH:MM:SS (taking HH:MM), rejecting invalid times like 24:00 or 08:60
 * and avoiding false matches inside colon-separated dates such as 2026:03:02.
 */
export function extractTimeCandidatesFromText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const seen = new Set();
  const results = [];
  // OCR can add spaces around date separators, making the month and day look like a time.
  const textWithoutDates = text.replace(DATE_CANDIDATE_RE, ' ');
  TIME_CANDIDATE_RE.lastIndex = 0;

  let match;
  while ((match = TIME_CANDIDATE_RE.exec(textWithoutDates)) !== null) {
    const secondsStr = match[3];
    if (secondsStr !== undefined) {
      const sec = Number(secondsStr);
      if (!Number.isInteger(sec) || sec < 0 || sec > 59) {
        continue;
      }
    }
    const hhmm = `${pad2(match[1])}:${match[2]}`;
    if (parseTimeToMinutes(hhmm) !== null && !seen.has(hhmm)) {
      seen.add(hhmm);
      results.push(hhmm);
    }
  }
  return results;
}

/**
 * Pure offline location extraction from OCR/free text:
 * 1. Matches any non-empty saved location name appearing as case-insensitive substring in text.
 * 2. Extracts explicit labeled location lines (地点/地址/位置/项目/工地/Location/Address/Site).
 * 3. Extracts Chinese administrative/street address lines (省/市/区/县/镇/街道/路/号).
 * Returns unique ordered array of location strings.
 */
export function extractLocationCandidatesFromText(text, savedLocations = []) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return [];
  }

  const normalizedText = normalizeCjkOcrSpacing(text);
  const seenLower = new Set();
  const results = [];
  const lowerText = normalizedText.toLowerCase();

  const pushUnique = (val) => {
    const cleaned = cleanLocationCandidate(val);
    if (!cleaned) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      results.push(cleaned);
    }
  };

  // 1. Saved location names matched case-insensitively
  if (Array.isArray(savedLocations)) {
    for (const loc of savedLocations) {
      const rawName = typeof loc === 'string' ? loc : loc?.name;
      if (typeof rawName !== 'string') {
        continue;
      }
      const trimmedName = rawName.trim();
      if (!trimmedName || IGNORED_LOCATION_VALUES.has(trimmedName.toLowerCase())) {
        continue;
      }
      if (lowerText.includes(trimmedName.toLowerCase())) {
        const key = trimmedName.toLowerCase();
        if (!seenLower.has(key)) {
          seenLower.add(key);
          results.push(trimmedName);
        }
      }
    }
  }

  // 2. Explicit labeled location lines
  LOCATION_LABEL_RE.lastIndex = 0;
  let match;
  while ((match = LOCATION_LABEL_RE.exec(normalizedText)) !== null) {
    pushUnique(match[1]);
  }

  // 3. Unlabelled Chinese administrative/road address lines (for watermark cameras without "地点：" prefix)
  const lines = normalizedText.split(/[\r\n]+/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.length < 4) continue;
    CHINESE_ADDRESS_RE.lastIndex = 0;
    let addrMatch;
    while ((addrMatch = CHINESE_ADDRESS_RE.exec(line)) !== null) {
      pushUnique(addrMatch[1]);
    }
    if (results.length === 0) {
      CHINESE_DISTRICT_ROAD_RE.lastIndex = 0;
      let roadMatch;
      while ((roadMatch = CHINESE_DISTRICT_ROAD_RE.exec(line)) !== null) {
        pushUnique(roadMatch[1]);
      }
    }
  }

  return results;
}

/**
 * Merges candidate values from embedded photo metadata, OCR, and EXIF in strict priority order:
 * PHOTO_META > OCR > EXIF, deduplicating identical values into multi-source entries.
 */
export function mergeCandidates(exifValues = [], ocrValues = [], photoMetaValues = []) {
  const byValue = new Map();

  const addValues = (values, source) => {
    if (!Array.isArray(values)) {
      return;
    }
    for (const val of values) {
      if (typeof val !== 'string' || val.length === 0) {
        continue;
      }
      const existing = byValue.get(val);
      if (!existing) {
        byValue.set(val, { value: val, sources: [source] });
      } else if (!existing.sources.includes(source)) {
        existing.sources.push(source);
      }
    }
  };

  addValues(photoMetaValues, 'PHOTO_META');
  addValues(ocrValues, 'OCR');
  addValues(exifValues, 'EXIF');

  return Array.from(byValue.values());
}

/**
 * Deduplicates trimmed location names in strict offline priority order:
 * PHOTO_META (embedded watermark) > WATERMARK_OCR (cropped Chinese watermark OCR) >
 * EXIF_GPS (saved geofence) > OFFLINE_GEO (offline China province/city/district) >
 * REVERSE_GEO > EXIF > OCR.
 */
export function mergeLocationCandidates({
  embeddedNames = [],
  watermarkLocationNames = [],
  gpsNames = [],
  offlineGeoNames = [],
  reverseGeoNames = [],
  exifTextNames = [],
  ocrNames = [],
} = {}) {
  const byKey = new Map();

  const addNames = (values, source) => {
    if (!Array.isArray(values)) {
      return;
    }
    for (const raw of values) {
      if (typeof raw !== 'string') {
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed || IGNORED_LOCATION_VALUES.has(trimmed.toLowerCase())) {
        continue;
      }
      const key = trimmed.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { value: trimmed, sources: [source] });
      } else if (!existing.sources.includes(source)) {
        existing.sources.push(source);
      }
    }
  };

  addNames(embeddedNames, 'PHOTO_META');
  addNames(watermarkLocationNames, 'WATERMARK_OCR');
  addNames(gpsNames, 'EXIF_GPS');
  addNames(offlineGeoNames, 'OFFLINE_GEO');
  addNames(reverseGeoNames, 'REVERSE_GEO');
  addNames(exifTextNames, 'EXIF');
  addNames(ocrNames, 'OCR');

  return Array.from(byKey.values());
}

/**
 * Extracts shooting date & time from common camera/screenshot filenames such as:
 * - IMG_20260302_081530.jpg, PXL_20260302_081500.jpg, 20260302-0815.png
 * - Screenshot_2026-03-02-08-15-30.png, 2026.03.02_08.15.jpg
 * Strictly validates real calendar date & HH:MM; never guesses current date/time.
 */
export function extractDateTimeFromFilename(fileName) {
  if (typeof fileName !== 'string' || !fileName.trim()) {
    return { workDate: null, time: null };
  }
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');

  // Pattern 1: Separated date + time, e.g. 2026-03-02_08-15-30 or 2026.03.02 08:15
  const sepRe =
    /(?<!\d)(20\d{2})[-._](\d{2})[-._](\d{2})[\sT_-]+(\d{2})[-._:](\d{2})(?:[-._:](\d{2}))?(?!\d)/;
  const sepMatch = sepRe.exec(base);
  if (sepMatch) {
    const candidateDate = `${sepMatch[1]}-${sepMatch[2]}-${sepMatch[3]}`;
    const candidateTime = `${sepMatch[4]}:${sepMatch[5]}`;
    const secOk =
      sepMatch[6] === undefined || (Number(sepMatch[6]) >= 0 && Number(sepMatch[6]) <= 59);
    const workDate = isValidDateString(candidateDate) ? candidateDate : null;
    const time = secOk && parseTimeToMinutes(candidateTime) !== null ? candidateTime : null;
    if (workDate || time) {
      return { workDate, time };
    }
  }

  // Pattern 2: Compact YYYYMMDD[_-T ]HHMM(SS), e.g. IMG_20260302_081530 or 20260302_0815
  const compactRe = /(?<!\d)(20\d{2})(\d{2})(\d{2})[\sT_-](\d{2})(\d{2})(?:(\d{2}))?(?!\d)/;
  const compactMatch = compactRe.exec(base);
  if (compactMatch) {
    const candidateDate = `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
    const candidateTime = `${compactMatch[4]}:${compactMatch[5]}`;
    const secOk =
      compactMatch[6] === undefined ||
      (Number(compactMatch[6]) >= 0 && Number(compactMatch[6]) <= 59);
    const workDate = isValidDateString(candidateDate) ? candidateDate : null;
    const time = secOk && parseTimeToMinutes(candidateTime) !== null ? candidateTime : null;
    if (workDate || time) {
      return { workDate, time };
    }
  }

  // Pattern 3: Date-only in filename (YYYY-MM-DD or YYYYMMDD)
  const dateOnlySep = /(?<!\d)(20\d{2})[-._](\d{2})[-._](\d{2})(?!\d)/.exec(base);
  if (dateOnlySep) {
    const candidateDate = `${dateOnlySep[1]}-${dateOnlySep[2]}-${dateOnlySep[3]}`;
    if (isValidDateString(candidateDate)) {
      return { workDate: candidateDate, time: null };
    }
  }
  const dateOnlyCompact = /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/.exec(base);
  if (dateOnlyCompact) {
    const candidateDate = `${dateOnlyCompact[1]}-${dateOnlyCompact[2]}-${dateOnlyCompact[3]}`;
    if (isValidDateString(candidateDate)) {
      return { workDate: candidateDate, time: null };
    }
  }

  return { workDate: null, time: null };
}

/**
 * DISABLED by v2 specification: file.lastModified (file modification time) must NEVER
 * be used or fallen back to as a clock-in/clock-out shooting timestamp.
 */
export function extractDateTimeFromLastModified() {
  return { workDate: null, time: null };
}

/**
 * Parses a raw EXIF ASCII datetime string (e.g. '2026:03:02 08:15:30' or '2026-03-02T08:15:30')
 * into local { workDate, time } WITHOUT ANY UTC or Date-object timezone conversion.
 */
export function parseExifRawDateTimeString(raw) {
  if (typeof raw !== 'string') {
    return { workDate: null, time: null };
  }
  const cleaned = raw.replace(/\0/g, '').trim();
  if (!cleaned) {
    return { workDate: null, time: null };
  }

  const match = EXIF_RAW_DATETIME_RE.exec(cleaned);
  if (!match) {
    return { workDate: null, time: null };
  }

  const candidateDate = `${match[1]}-${match[2]}-${match[3]}`;
  const workDate = isValidDateString(candidateDate) ? candidateDate : null;

  let time = null;
  if (match[4] !== undefined && match[5] !== undefined) {
    const secValid =
      match[6] === undefined || (Number(match[6]) >= 0 && Number(match[6]) <= 59);
    const candidateTime = `${match[4]}:${match[5]}`;
    if (secValid && parseTimeToMinutes(candidateTime) !== null) {
      time = candidateTime;
    }
  }

  return { workDate, time };
}

async function toExifrInput(fileOrBlob) {
  if (
    fileOrBlob &&
    typeof FileReader === 'undefined' &&
    typeof fileOrBlob.arrayBuffer === 'function'
  ) {
    return new Uint8Array(await fileOrBlob.arrayBuffer());
  }
  return fileOrBlob;
}

function normalizeRawExifDateTagValue(rawVal) {
  if (typeof rawVal === 'string') {
    return rawVal;
  }
  if (rawVal instanceof Uint8Array || ArrayBuffer.isView(rawVal)) {
    try {
      const bytes =
        rawVal instanceof Uint8Array
          ? rawVal
          : new Uint8Array(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return '';
    }
  }
  if (rawVal instanceof Date && !Number.isNaN(rawVal.getTime())) {
    return `${formatLocalDate(rawVal)} ${formatLocalTime(rawVal)}`;
  }
  return '';
}

/**
 * Reads local EXIF datetime tags directly with reviveValues: false (zero UTC conversion).
 * Priority: DateTimeOriginal > CreateDate > DateTimeDigitized > ModifyDate.
 * Never falls back to new Date(). Never throws on non-EXIF files.
 */
export async function extractExifLocalDateTime(fileOrBlob) {
  if (!fileOrBlob) {
    return { workDate: null, time: null, raw: null };
  }
  try {
    const input = await toExifrInput(fileOrBlob);
    const tags = await exifr.parse(input, {
      reviveValues: false,
      pick: [...EXIF_DATE_TAG_PRIORITY],
    });
    if (!tags || typeof tags !== 'object') {
      return { workDate: null, time: null, raw: null };
    }

    let partialFallback = null;
    for (const tagName of EXIF_DATE_TAG_PRIORITY) {
      const rawStr = normalizeRawExifDateTagValue(tags[tagName]);
      if (!rawStr.trim()) {
        continue;
      }
      const parsed = parseExifRawDateTimeString(rawStr);
      if (parsed.workDate && parsed.time) {
        return { workDate: parsed.workDate, time: parsed.time, raw: rawStr };
      }
      if ((parsed.workDate || parsed.time) && !partialFallback) {
        partialFallback = { workDate: parsed.workDate, time: parsed.time, raw: rawStr };
      }
    }

    if (partialFallback) {
      return partialFallback;
    }
    return { workDate: null, time: null, raw: null };
  } catch {
    return { workDate: null, time: null, raw: null };
  }
}

function decodeExifTagText(tagName, rawVal) {
  if (rawVal === null || rawVal === undefined) {
    return '';
  }
  if (typeof rawVal === 'string') {
    return rawVal.replace(/\0/g, '').trim();
  }
  if (Array.isArray(rawVal)) {
    return rawVal
      .map((entry) => decodeExifTagText(tagName, entry))
      .filter(Boolean)
      .join(' ');
  }
  if (rawVal instanceof Uint8Array || ArrayBuffer.isView(rawVal) || rawVal instanceof ArrayBuffer) {
    try {
      const bytes =
        rawVal instanceof Uint8Array
          ? rawVal
          : ArrayBuffer.isView(rawVal)
            ? new Uint8Array(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength)
            : new Uint8Array(rawVal);
      if (bytes.length === 0) {
        return '';
      }
      if (tagName === 'XPComment') {
        return new TextDecoder('utf-16le', { fatal: false }).decode(bytes).replace(/\0/g, '').trim();
      }
      if (tagName === 'UserComment' && bytes.length >= 8) {
        const prefix = String.fromCharCode(...bytes.subarray(0, 8));
        const body = bytes.subarray(8);
        if (prefix.startsWith('ASCII')) {
          return new TextDecoder('utf-8', { fatal: false }).decode(body).replace(/\0/g, '').trim();
        }
        if (prefix.startsWith('UNICODE')) {
          // Detect UTF-16LE vs UTF-16BE by checking BOM or null-byte parity
          let encoding = 'utf-16le';
          if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
            encoding = 'utf-16be';
          } else if (body.length >= 2 && body[0] === 0x00 && body[1] !== 0x00) {
            encoding = 'utf-16be';
          }
          return new TextDecoder(encoding, { fatal: false })
            .decode(body)
            .replace(/^\uFEFF/, '')
            .replace(/\0/g, '')
            .trim();
        }
        if (prefix === '\0\0\0\0\0\0\0\0') {
          return new TextDecoder('utf-8', { fatal: false }).decode(body).replace(/\0/g, '').trim();
        }
      }
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0/g, '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function isPureDateOrTimeText(str) {
  const stripped = str
    .replace(/\d{4}[-./:]\d{1,2}[-./:]\d{1,2}/g, '')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, '')
    .replace(/[\s\-_.:/T]+/g, '');
  return stripped.length === 0;
}

function toNumericCoordPart(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (val && typeof val === 'object') {
    if (
      typeof val.numerator === 'number' &&
      typeof val.denominator === 'number' &&
      val.denominator !== 0
    ) {
      return val.numerator / val.denominator;
    }
    if (typeof val.valueOf === 'function') {
      const n = Number(val.valueOf());
      if (Number.isFinite(n)) return n;
    }
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseDmsOrDecimal(rawVal) {
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    return rawVal;
  }
  if (Array.isArray(rawVal) || ArrayBuffer.isView(rawVal)) {
    const arr = Array.from(rawVal);
    if (arr.length === 0) return null;
    const deg = toNumericCoordPart(arr[0]);
    const min = arr.length > 1 ? toNumericCoordPart(arr[1]) : 0;
    const sec = arr.length > 2 ? toNumericCoordPart(arr[2]) : 0;
    if (deg === null || min === null || sec === null) return null;
    const sign = deg < 0 ? -1 : 1;
    return sign * (Math.abs(deg) + Math.abs(min) / 60 + Math.abs(sec) / 3600);
  }
  if (typeof rawVal === 'string') {
    const cleaned = rawVal.trim();
    if (!cleaned) return null;
    const direct = Number(cleaned);
    if (Number.isFinite(direct)) return direct;
    const dmsParts = cleaned.match(/-?\d+(?:\.\d+)?/g);
    if (dmsParts && dmsParts.length >= 2) {
      const deg = Number(dmsParts[0]);
      const min = Number(dmsParts[1]);
      const sec = dmsParts.length >= 3 ? Number(dmsParts[2]) : 0;
      if (Number.isFinite(deg) && Number.isFinite(min) && Number.isFinite(sec)) {
        const sign = deg < 0 ? -1 : 1;
        return sign * (Math.abs(deg) + Math.abs(min) / 60 + Math.abs(sec) / 3600);
      }
    }
  }
  return null;
}

/**
 * Pure EXIF GPS coordinate parser handling both decimal `latitude`/`longitude` and raw EXIF
 * DMS arrays (`GPSLatitude`/`GPSLongitude`) with explicit `GPSLatitudeRef` (N/S) and
 * `GPSLongitudeRef` (E/W) hemisphere sign normalization. Rejects invalid or (0, 0) coordinates.
 */
export function parseExifGpsCoords(rawTags) {
  if (!rawTags || typeof rawTags !== 'object') {
    return null;
  }

  let lat = parseDmsOrDecimal(rawTags.latitude);
  let lng = parseDmsOrDecimal(rawTags.longitude);

  if (lat === null || lng === null) {
    lat = parseDmsOrDecimal(rawTags.GPSLatitude);
    lng = parseDmsOrDecimal(rawTags.GPSLongitude);
  }

  if (lat === null || lng === null) {
    return null;
  }

  const latRef =
    typeof rawTags.GPSLatitudeRef === 'string'
      ? rawTags.GPSLatitudeRef.replace(/\0/g, '').trim().toUpperCase()
      : '';
  const lngRef =
    typeof rawTags.GPSLongitudeRef === 'string'
      ? rawTags.GPSLongitudeRef.replace(/\0/g, '').trim().toUpperCase()
      : '';

  if (latRef.startsWith('S')) {
    lat = -Math.abs(lat);
  } else if (latRef.startsWith('N')) {
    lat = Math.abs(lat);
  }

  if (lngRef.startsWith('W')) {
    lng = -Math.abs(lng);
  } else if (lngRef.startsWith('E')) {
    lng = Math.abs(lng);
  }

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }

  // Reject invalid Null Island (0, 0) placeholder GPS tags
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) {
    return null;
  }

  return { lat, lng, accuracy: 10 };
}

/**
 * Extracts 100% offline location signals from EXIF GPS coordinates (strict DMS/hemisphere parsing,
 * matched against saved geofences first, then built-in offline China province/city/district table)
 * and EXIF/IPTC/XMP text location tags. Never throws on non-EXIF files.
 */
export async function extractExifLocationData(fileOrBlob, savedLocations = []) {
  const empty = { gpsNames: [], offlineGeoNames: [], textNames: [], exifCoords: null };
  if (!fileOrBlob) {
    return empty;
  }

  let input;
  try {
    input = await toExifrInput(fileOrBlob);
  } catch {
    return empty;
  }

  let exifCoords = null;
  const gpsNames = [];
  const offlineGeoNames = [];
  const textNames = [];

  try {
    let rawGpsTags = null;
    try {
      rawGpsTags = await exifr.parse(input, {
        gps: true,
        reviveValues: false,
        pick: ['GPSLatitude', 'GPSLatitudeRef', 'GPSLongitude', 'GPSLongitudeRef', 'latitude', 'longitude'],
      });
    } catch {
      rawGpsTags = null;
    }

    exifCoords = parseExifGpsCoords(rawGpsTags);
    if (!exifCoords) {
      const fallbackGps = await exifr.gps(input);
      exifCoords = parseExifGpsCoords(fallbackGps);
    }

    if (exifCoords) {
      const matched = matchGeofences(exifCoords, savedLocations);
      const seenGps = new Set();
      for (const m of matched.allMatches) {
        const name = typeof m?.location?.name === 'string' ? m.location.name.trim() : '';
        if (name && !seenGps.has(name.toLowerCase())) {
          seenGps.add(name.toLowerCase());
          gpsNames.push(name);
        }
      }

      const offlineRegion = lookupOfflineChinaRegion(exifCoords.lat, exifCoords.lng);
      if (offlineRegion?.name) {
        offlineGeoNames.push(offlineRegion.name);
      }
    }
  } catch {
    // Ignore files without GPS EXIF data
  }

  try {
    const tags = await exifr.parse(input, {
      reviveValues: false,
      iptc: true,
      xmp: true,
      pick: [...EXIF_LOCATION_TEXT_TAGS],
    });
    if (tags && typeof tags === 'object') {
      const seenText = new Set();
      const pushTextName = (val) => {
        const cleaned = cleanLocationCandidate(val);
        if (!cleaned || isPureDateOrTimeText(cleaned)) {
          return;
        }
        const key = cleaned.toLowerCase();
        if (!seenText.has(key)) {
          seenText.add(key);
          textNames.push(cleaned);
        }
      };

      for (const tagName of EXIF_LOCATION_TEXT_TAGS) {
        const rawVal = tags[tagName];
        const decoded = decodeExifTagText(tagName, rawVal);
        if (!decoded) {
          continue;
        }
        const extracted = extractLocationCandidatesFromText(decoded, savedLocations);
        if (extracted.length > 0) {
          for (const cand of extracted) {
            pushTextName(cand);
          }
          continue;
        }
        if (EXIF_DIRECT_LOCATION_TAGS.has(tagName)) {
          pushTextName(decoded);
        } else if (!GENERIC_CAMERA_DESC_RE.test(decoded)) {
          pushTextName(decoded);
        }
      }
    }
  } catch {
    // Ignore files without readable EXIF text tags
  }

  return {
    gpsNames,
    offlineGeoNames,
    textNames,
    exifCoords,
  };
}

/**
 * Resolves purely local Tesseract.js asset paths anchored to baseUrl (zero remote CDNs).
 */
export function resolveLocalTesseractPaths(baseUrl) {
  let rawBase = baseUrl;
  if (typeof rawBase !== 'string' || rawBase.length === 0) {
    rawBase =
      typeof import.meta !== 'undefined' &&
      import.meta.env &&
      typeof import.meta.env.BASE_URL === 'string' &&
      import.meta.env.BASE_URL.length > 0
        ? import.meta.env.BASE_URL
        : '/';
  }
  const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  return {
    workerPath: `${base}tesseract/worker.min.js`,
    corePath: `${base}tesseract`,
    langPath: `${base}tesseract`,
  };
}

function makeFailedOcrSession(err) {
  const error = err instanceof Error ? err : new Error(String(err || OCR_INIT_FAILED_MESSAGE));
  return {
    failed: true,
    errorMessage: OCR_INIT_FAILED_MESSAGE,
    async recognize() {
      return {
        text: '',
        dates: [],
        times: [],
        error,
      };
    },
    async terminate() {},
  };
}

/**
 * Creates a strictly local, offline Tesseract.js OCR worker session (default `'eng'`,
 * or `'chi_sim_fast'` for cropped watermark Chinese location OCR).
 * Never falls back to remote CDNs. Fails gracefully without blocking manual entry.
 */
export async function createLocalOcrSession(options = {}) {
  const { baseUrl, initTimeoutMs = 30000, lang = 'eng' } = options ?? {};
  const { workerPath, corePath, langPath } = resolveLocalTesseractPaths(baseUrl);

  if (typeof Worker !== 'function') {
    return makeFailedOcrSession(new Error('Web Worker is unavailable in this environment'));
  }

  let worker = null;
  let terminated = false;
  let initSettled = false;
  let initReject = null;
  let timerId = null;

  try {
    const mod = await import('tesseract.js');
    const createWorker = mod.createWorker ?? mod.default?.createWorker;
    const OEM = mod.OEM ?? mod.default?.OEM;
    if (typeof createWorker !== 'function') {
      return makeFailedOcrSession(new Error('tesseract.js createWorker is unavailable'));
    }

    const initErrorPromise = new Promise((_, reject) => {
      initReject = reject;
    });

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        reject(new Error('Local OCR worker initialization timed out'));
      }, initTimeoutMs);
    });

    const workerPromise = createWorker(lang, OEM?.LSTM_ONLY ?? 1, {
      workerPath,
      corePath,
      langPath,
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
      errorHandler(err) {
        if (!initSettled && initReject) {
          initReject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });

    // Ensure late-resolving workers are never leaked if timeout/errorHandler fires first
    workerPromise.then(
      (lateWorker) => {
        if (initSettled && !worker && lateWorker && typeof lateWorker.terminate === 'function') {
          lateWorker.terminate().catch(() => {});
        }
      },
      () => {},
    );

    worker = await Promise.race([workerPromise, initErrorPromise, timeoutPromise]);
    initSettled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  } catch (err) {
    initSettled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    return makeFailedOcrSession(err);
  }

  return {
    failed: false,
    errorMessage: null,
    lang,
    async recognize(imageInput) {
      if (terminated || !worker) {
        return {
          text: '',
          dates: [],
          times: [],
          error: new Error('OCR session has been terminated'),
        };
      }
      try {
        const result = await worker.recognize(imageInput);
        const text = typeof result?.data?.text === 'string' ? result.data.text : '';
        return {
          text,
          dates: extractDateCandidatesFromText(text),
          times: extractTimeCandidatesFromText(text),
          error: null,
        };
      } catch (err) {
        return {
          text: '',
          dates: [],
          times: [],
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
    async terminate() {
      if (terminated) {
        return;
      }
      terminated = true;
      const currentWorker = worker;
      worker = null;
      if (currentWorker && typeof currentWorker.terminate === 'function') {
        try {
          await currentWorker.terminate();
        } catch {
          // Ignore terminate errors
        }
      }
    },
  };
}

/**
 * Creates a strictly local offline Chinese OCR worker (`chi_sim_fast.traineddata.gz`)
 * used exclusively on cropped watermark regions for Chinese address extraction.
 */
export async function createLocalChiOcrSession(options = {}) {
  return createLocalOcrSession({ ...options, lang: 'chi_sim_fast' });
}

function resolvePrioritizedDateOrTime(watermarkValues, exifValues, embeddedValues) {
  // Build unified candidate list in strict priority order: PHOTO_META > OCR > EXIF
  const embeddedMerged = mergeCandidates([], [], embeddedValues);
  const watermarkMerged = mergeCandidates([], watermarkValues, embeddedValues);
  const allMerged = mergeCandidates(exifValues, watermarkValues, embeddedValues);

  // Case 0: Authoritative WHMETA (PHOTO_META) produced 1 exact value -> ALWAYS wins!
  if (embeddedMerged.length === 1) {
    const primaryValue = embeddedMerged[0].value;
    const candidates = allMerged.map((c) =>
      c.value === primaryValue ? c : { ...c, isSecondary: true },
    );
    return {
      value: primaryValue,
      candidates,
      hasConflict: false,
      hasSecondaryExif: candidates.some((c) => c.isSecondary && c.sources.includes('EXIF')),
    };
  }

  // Case 1: Embedded WHMETA + OCR watermark produced exactly 1 unique value -> Watermark wins!
  // EXIF (if different) stays in candidates as a secondary chip and NEVER overrides watermark.
  if (watermarkMerged.length === 1) {
    const primaryValue = watermarkMerged[0].value;
    const candidates = allMerged.map((c) =>
      c.value === primaryValue ? c : { ...c, isSecondary: true },
    );
    return {
      value: primaryValue,
      candidates,
      hasConflict: false,
      hasSecondaryExif: candidates.some((c) => c.isSecondary && c.sources.includes('EXIF')),
    };
  }

  // Case 2: Multiple OCR values detected; if unambiguous EXIF corroborates exactly one of them, adopt that consensus
  if (watermarkMerged.length > 1) {
    const exifMerged = mergeCandidates(exifValues, [], []);
    if (exifMerged.length === 1) {
      const corroborated = watermarkMerged.find((c) => c.value === exifMerged[0].value);
      if (corroborated) {
        const candidates = allMerged.map((c) =>
          c.value === corroborated.value ? c : { ...c, isSecondary: true },
        );
        return {
          value: corroborated.value,
          candidates,
          hasConflict: false,
          hasSecondaryExif: false,
        };
      }
    }
    return {
      value: null,
      candidates: allMerged,
      hasConflict: true,
      hasSecondaryExif: false,
    };
  }

  // Case 3: No watermark value recognized -> fall back to EXIF shooting time ONLY if unambiguous
  if (allMerged.length === 1) {
    return {
      value: allMerged[0].value,
      candidates: allMerged,
      hasConflict: false,
      hasSecondaryExif: false,
    };
  }

  // Case 4: Multiple distinct EXIF values (conflict) or neither watermark nor EXIF found -> leave empty
  return {
    value: null,
    candidates: allMerged,
    hasConflict: allMerged.length > 1,
    hasSecondaryExif: false,
  };
}

function annotateDateCandidate(cand, nowMs, { isSecondary = false } = {}) {
  const check = validatePlausibleWorkDate(cand.value, nowMs);
  const next = { ...cand, sources: [...cand.sources] };
  if (isSecondary) {
    next.isSecondary = true;
  }
  if (!check.plausible) {
    next.isAnomaly = true;
    next.anomalyReason = check.reason;
  }
  return next;
}

function orderPlausibleFirst(candidates) {
  const plausible = [];
  const anomalous = [];
  for (const c of candidates) {
    if (c.isAnomaly) {
      anomalous.push(c);
    } else {
      plausible.push(c);
    }
  }
  return [...plausible, ...anomalous];
}

function resolveDateWithProtection(ocrDates, exifDates, embeddedDates, nowMs) {
  const embeddedMerged = mergeCandidates([], [], embeddedDates);
  const ocrMerged = mergeCandidates([], ocrDates, []);
  const exifMerged = mergeCandidates(exifDates, [], []);
  const allMerged = mergeCandidates(exifDates, ocrDates, embeddedDates);

  // Case 0: Authoritative WHMETA (PHOTO_META) produced 1 exact value
  if (embeddedMerged.length === 1) {
    const primaryValue = embeddedMerged[0].value;
    const primaryCheck = validatePlausibleWorkDate(primaryValue, nowMs);
    if (primaryCheck.plausible) {
      const candidates = allMerged.map((c) =>
        annotateDateCandidate(c, nowMs, { isSecondary: c.value !== primaryValue }),
      );
      return {
        value: primaryValue,
        candidates,
        hasConflict: false,
        hasSecondaryExif: candidates.some((c) => c.isSecondary && c.sources.includes('EXIF')),
        dateAnomaly: null,
        dateConflictReason: null,
      };
    }
    const candidates = orderPlausibleFirst(
      allMerged.map((c) => annotateDateCandidate(c, nowMs)),
    );
    return {
      value: null,
      candidates,
      hasConflict: true,
      hasSecondaryExif: exifMerged.length > 0,
      dateAnomaly: { value: primaryValue, reason: primaryCheck.reason },
      dateConflictReason: 'abnormal_date',
    };
  }

  // Case 1: No single authoritative WHMETA, OCR produced >= 1 date
  if (ocrMerged.length >= 1) {
    if (ocrMerged.length === 1) {
      const ocrVal = ocrMerged[0].value;
      const ocrCheck = validatePlausibleWorkDate(ocrVal, nowMs);
      if (!ocrCheck.plausible) {
        const candidates = orderPlausibleFirst(
          allMerged.map((c) => annotateDateCandidate(c, nowMs)),
        );
        return {
          value: null,
          candidates,
          hasConflict: true,
          hasSecondaryExif: exifMerged.length > 0,
          dateAnomaly: { value: ocrVal, reason: ocrCheck.reason },
          dateConflictReason: 'abnormal_date',
        };
      }
      if (exifMerged.length === 0 || (exifMerged.length === 1 && exifMerged[0].value === ocrVal)) {
        return {
          value: ocrVal,
          candidates: allMerged,
          hasConflict: false,
          hasSecondaryExif: false,
          dateAnomaly: null,
          dateConflictReason: null,
        };
      }
      // Option 1: ANY OCR != EXIF date mismatch (cross-year OR same-year cross-day) requires manual review
      const candidates = orderPlausibleFirst(
        allMerged.map((c) => annotateDateCandidate(c, nowMs)),
      );
      return {
        value: null,
        candidates,
        hasConflict: true,
        hasSecondaryExif: true,
        dateAnomaly: null,
        dateConflictReason: 'ocr_exif_date_mismatch',
      };
    }

    // Multiple distinct OCR dates
    for (const c of ocrMerged) {
      const check = validatePlausibleWorkDate(c.value, nowMs);
      if (!check.plausible) {
        const candidates = orderPlausibleFirst(
          allMerged.map((item) => annotateDateCandidate(item, nowMs)),
        );
        return {
          value: null,
          candidates,
          hasConflict: true,
          hasSecondaryExif: exifMerged.length > 0,
          dateAnomaly: { value: c.value, reason: check.reason },
          dateConflictReason: 'abnormal_date',
        };
      }
    }

    if (exifMerged.length === 1) {
      const exifVal = exifMerged[0].value;
      const exifCheck = validatePlausibleWorkDate(exifVal, nowMs);
      if (exifCheck.plausible) {
        const corroborated = ocrMerged.find((c) => c.value === exifVal);
        if (corroborated) {
          const candidates = allMerged.map((c) =>
            annotateDateCandidate(c, nowMs, { isSecondary: c.value !== corroborated.value }),
          );
          return {
            value: corroborated.value,
            candidates,
            hasConflict: false,
            hasSecondaryExif: false,
            dateAnomaly: null,
            dateConflictReason: null,
          };
        }
      }
    }

    const candidates = orderPlausibleFirst(
      allMerged.map((c) => annotateDateCandidate(c, nowMs)),
    );
    return {
      value: null,
      candidates,
      hasConflict: true,
      hasSecondaryExif: exifMerged.length > 0,
      dateAnomaly: null,
      dateConflictReason: 'multiple_ocr_dates',
    };
  }

  // Case 2: No single authoritative WHMETA and no OCR dates -> EXIF only
  if (exifMerged.length === 1) {
    const exifVal = exifMerged[0].value;
    const exifCheck = validatePlausibleWorkDate(exifVal, nowMs);
    if (exifCheck.plausible) {
      return {
        value: exifVal,
        candidates: allMerged,
        hasConflict: false,
        hasSecondaryExif: false,
        dateAnomaly: null,
        dateConflictReason: null,
      };
    }
    const candidates = orderPlausibleFirst(
      allMerged.map((c) => annotateDateCandidate(c, nowMs)),
    );
    return {
      value: null,
      candidates,
      hasConflict: true,
      hasSecondaryExif: false,
      dateAnomaly: { value: exifVal, reason: exifCheck.reason },
      dateConflictReason: 'abnormal_date',
    };
  }

  if (exifMerged.length > 1) {
    const candidates = orderPlausibleFirst(
      allMerged.map((c) => annotateDateCandidate(c, nowMs)),
    );
    const bad = candidates.find((c) => c.isAnomaly) || null;
    return {
      value: null,
      candidates,
      hasConflict: true,
      hasSecondaryExif: false,
      dateAnomaly: bad ? { value: bad.value, reason: bad.anomalyReason } : null,
      dateConflictReason: bad ? 'abnormal_date' : 'multiple_exif_dates',
    };
  }

  return {
    value: null,
    candidates: [],
    hasConflict: false,
    hasSecondaryExif: false,
    dateAnomaly: null,
    dateConflictReason: null,
  };
}

/**
 * Combines embedded metadata, watermark OCR, and EXIF date/time/location candidates into a
 * structured parsed photo result.
 * Strict priority:
 * - Date/Time: Watermark (PHOTO_META / OCR) > EXIF shooting time (never lastModified or new Date()).
 * - Date safety: rejects out-of-range OCR/EXIF dates and flags any non-WHMETA OCR/EXIF date mismatch for review.
 * - Location: Watermark (PHOTO_META / WATERMARK_OCR) > EXIF GPS saved geofence (EXIF_GPS) >
 *   EXIF GPS offline China province/city/district (OFFLINE_GEO) > empty ('').
 */
export function buildParsedPhotoResult({
  exif,
  embeddedMeta,
  exifLocation,
  watermarkLocationText = '',
  reverseGeoAddress = '',
  ocrText,
  savedLocations = [],
  ocrFailed,
  errorMessage,
  nowMs = Date.now(),
} = {}) {
  const embeddedDates =
    embeddedMeta &&
    typeof embeddedMeta.workDate === 'string' &&
    isValidDateString(embeddedMeta.workDate.trim())
      ? [embeddedMeta.workDate.trim()]
      : [];
  const normalizedEmbeddedTime = normalizeTimeCandidate(embeddedMeta?.time);
  const embeddedTimes = normalizedEmbeddedTime ? [normalizedEmbeddedTime] : [];

  const exifDates =
    exif && typeof exif.workDate === 'string' && isValidDateString(exif.workDate)
      ? [exif.workDate]
      : [];
  const normalizedExifTime = normalizeTimeCandidate(exif?.time);
  const exifTimes = normalizedExifTime ? [normalizedExifTime] : [];

  const safeOcrText = typeof ocrText === 'string' ? ocrText : '';
  const safeWatermarkLocText = typeof watermarkLocationText === 'string' ? watermarkLocationText : '';
  const ocrDates = extractDateCandidatesFromText(safeOcrText);
  const ocrTimes = extractTimeCandidatesFromText(safeOcrText);

  const resolvedDate = resolveDateWithProtection(ocrDates, exifDates, embeddedDates, nowMs);
  const resolvedTime = resolvePrioritizedDateOrTime(ocrTimes, exifTimes, embeddedTimes);

  const workDate = resolvedDate.value;
  const time = resolvedTime.value;
  const dateCandidates = resolvedDate.candidates;
  const timeCandidates = resolvedTime.candidates;
  const hasConflict = resolvedDate.hasConflict || resolvedTime.hasConflict;
  const timeUnrecognized = time === null && timeCandidates.length === 0;
  const dateUnrecognized = workDate === null && dateCandidates.length === 0;
  const timeNotice = timeUnrecognized ? UNRECOGNIZED_TIME_MESSAGE : null;

  const rawEmbeddedLoc =
    typeof embeddedMeta?.locationName === 'string' ? embeddedMeta.locationName.trim() : '';
  const embeddedNames =
    rawEmbeddedLoc && !IGNORED_LOCATION_VALUES.has(rawEmbeddedLoc.toLowerCase())
      ? [rawEmbeddedLoc]
      : [];
  const watermarkLocationNames = extractLocationCandidatesFromText(
    safeWatermarkLocText,
    savedLocations,
  );
  const gpsNames = Array.isArray(exifLocation?.gpsNames) ? exifLocation.gpsNames : [];
  const offlineGeoNames = Array.isArray(exifLocation?.offlineGeoNames)
    ? exifLocation.offlineGeoNames
    : [];
  const cleanReverseGeo =
    typeof reverseGeoAddress === 'string' ? reverseGeoAddress.trim() : '';
  const reverseGeoNames =
    cleanReverseGeo && !IGNORED_LOCATION_VALUES.has(cleanReverseGeo.toLowerCase())
      ? [cleanReverseGeo]
      : [];
  const exifTextNames = Array.isArray(exifLocation?.textNames) ? exifLocation.textNames : [];
  const ocrNames = extractLocationCandidatesFromText(safeOcrText, savedLocations);

  const locationCandidates = mergeLocationCandidates({
    embeddedNames,
    watermarkLocationNames,
    gpsNames,
    offlineGeoNames,
    reverseGeoNames,
    exifTextNames,
    ocrNames,
  });

  const topLocation = locationCandidates[0] ?? null;
  const locationName = topLocation ? topLocation.value : '';
  const locationSource = topLocation
    ? topLocation.sources.includes('EXIF_GPS') ||
      topLocation.sources.includes('OFFLINE_GEO') ||
      topLocation.sources.includes('REVERSE_GEO')
      ? 'gps'
      : 'manual'
    : 'empty';
  const exifCoords = exifLocation?.exifCoords ? { ...exifLocation.exifCoords } : null;
  const workerName =
    typeof embeddedMeta?.workerName === 'string' ? embeddedMeta.workerName.trim() : '';
  const embeddedPurpose =
    typeof embeddedMeta?.purpose === 'string' ? embeddedMeta.purpose.trim() : '';

  return {
    workDate,
    time,
    dateCandidates,
    timeCandidates,
    hasConflict,
    dateAnomaly: resolvedDate.dateAnomaly,
    dateConflictReason: resolvedDate.dateConflictReason,
    needsDateReview: Boolean(resolvedDate.dateAnomaly || resolvedDate.dateConflictReason),
    hasSecondaryExifTime: resolvedTime.hasSecondaryExif,
    hasSecondaryExifDate: resolvedDate.hasSecondaryExif,
    timeUnrecognized,
    dateUnrecognized,
    timeNotice,
    locationName,
    locationSource,
    locationCandidates,
    workerName,
    embeddedPurpose,
    exifCoords,
    ocrFailed: Boolean(ocrFailed),
    errorMessage: errorMessage ?? null,
  };
}

/**
 * Pure pixel preprocessing for watermark OCR:
 * 1. Converts RGBA to grayscale luminance.
 * 2. Stretches contrast across observed luminance range.
 * 3. Computes Otsu adaptive threshold and binarizes into crisp black text on pure white background.
 *    When `invert: true` (white-text watermark mode), bright foreground pixels become pure black (0)
 *    and darker background pixels become pure white (255).
 * Returns a new Uint8ClampedArray of identical length.
 */
export function preprocessImageDataForOcr(
  rgba,
  width,
  height,
  { invert = false, whiteBoost = false } = {},
) {
  const pixelCount = Math.max(0, Math.floor(width * height));
  const out = new Uint8ClampedArray(rgba.length);
  if (pixelCount === 0 || rgba.length < pixelCount * 4) {
    return out;
  }

  const gray = new Uint8Array(pixelCount);
  let minY = 255;
  let maxY = 0;

  for (let i = 0; i < pixelCount; i += 1) {
    const idx = i * 4;
    const y = Math.round(0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2]);
    gray[i] = y;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const span = maxY - minY;
  const hist = new Uint32Array(256);

  // Stretch contrast into 0..255 when image has meaningful contrast
  for (let i = 0; i < pixelCount; i += 1) {
    let val = gray[i];
    if (span >= 12) {
      val = Math.round(((val - minY) * 255) / span);
    }
    gray[i] = val;
    hist[val] += 1;
  }

  // Otsu threshold selection (fast 256-bin pass)
  let sumTotal = 0;
  for (let t = 0; t < 256; t += 1) {
    sumTotal += t * hist[t];
  }
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let otsuThreshold = 128;

  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = pixelCount - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumTotal - sumB) / wF;
    const betweenVar = wB * wF * (mB - mF) * (mB - mF);
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      otsuThreshold = t;
    }
  }

  // For white-text watermarks on busy photos, keep threshold high enough to isolate bright strokes cleanly
  const effectiveThreshold =
    invert && whiteBoost ? Math.max(otsuThreshold, 178) : otsuThreshold;

  for (let i = 0; i < pixelCount; i += 1) {
    const y = gray[i];
    const isInk = invert ? y >= effectiveThreshold : y <= effectiveThreshold;
    const bw = isInk ? 0 : 255;
    const idx = i * 4;
    out[idx] = bw;
    out[idx + 1] = bw;
    out[idx + 2] = bw;
    out[idx + 3] = 255;
  }

  return out;
}

async function renderPreprocessedRegionBlob(cleanImg, region, { invert = false, whiteBoost = false } = {}) {
  const srcX = Math.max(0, Math.floor(cleanImg.width * region.x));
  const srcY = Math.max(0, Math.floor(cleanImg.height * region.y));
  const srcW = Math.max(1, Math.min(cleanImg.width - srcX, Math.ceil(cleanImg.width * region.w)));
  const srcH = Math.max(1, Math.min(cleanImg.height - srcY, Math.ceil(cleanImg.height * region.h)));

  let scale = 1;
  if (srcW < MIN_CROP_OCR_WIDTH) {
    scale = Math.min(MAX_CROP_UPSCALE, MIN_CROP_OCR_WIDTH / srcW);
  }
  const longestAfterScale = Math.max(srcW * scale, srcH * scale);
  if (longestAfterScale > MAX_OCR_INPUT_SIDE) {
    scale *= MAX_OCR_INPUT_SIDE / longestAfterScale;
  }

  const targetW = Math.max(1, Math.round(srcW * scale));
  const targetH = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;

  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return null;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = invert ? '#000000' : '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(cleanImg.bitmap, srcX, srcY, srcW, srcH, 0, 0, targetW, targetH);

    const imgData = ctx.getImageData(0, 0, targetW, targetH);
    const processed = preprocessImageDataForOcr(imgData.data, targetW, targetH, {
      invert,
      whiteBoost,
    });
    imgData.data.set(processed);
    ctx.putImageData(imgData, 0, 0);

    return await new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b || null), 'image/png');
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function renderFullScaledOcrBlob(cleanImg) {
  const longest = Math.max(cleanImg.width, cleanImg.height);
  const scale = longest > MAX_OCR_INPUT_SIDE ? MAX_OCR_INPUT_SIDE / longest : 1;
  const targetW = Math.max(1, Math.round(cleanImg.width * scale));
  const targetH = Math.max(1, Math.round(cleanImg.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(cleanImg.bitmap, 0, 0, targetW, targetH);
    return await new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b || null), 'image/jpeg', 0.9);
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Multi-region watermark OCR pipeline:
 * Crops common watermark regions (bottom 35%, bottom-left, bottom-right, top 25%),
 * upscales, converts to high-contrast grayscale/binarized + inverted (for white-text watermarks),
 * runs local 'eng' OCR with early exit as soon as date + time are extracted, and falls back
 * to a clean scaled full image only if cropped passes did not extract both.
 * Always closes ImageBitmap and zeroes temporary canvases in finally.
 */
function releaseCleanImageSafe(cleanImg) {
  if (!cleanImg || typeof cleanImg !== 'object') {
    return;
  }
  if (typeof cleanImg.release === 'function') {
    try {
      cleanImg.release();
    } catch {
      // Ignore release errors on detached or non-ImageBitmap objects
    }
    return;
  }
  if (typeof cleanImg.close === 'function') {
    try {
      cleanImg.close();
    } catch {
      // Ignore close errors on detached bitmaps
    }
  }
}

function canUseCanvasOcr() {
  return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

function makeOcrPassKey(pass) {
  return `${pass?.region?.name || ''}|${Boolean(pass?.invert)}|${Boolean(pass?.whiteBoost)}`;
}

async function runMultiRegionWatermarkOcr(
  fileOrBlob,
  session,
  { signal, cleanImage = null } = {},
) {
  if (signal?.aborted) {
    return { text: '', error: null, matchedPass: null };
  }
  if (!session || session.failed) {
    return {
      text: '',
      error: session?.failed ? new Error(session.errorMessage || OCR_INIT_FAILED_MESSAGE) : null,
      matchedPass: null,
    };
  }

  if (!fileOrBlob || !canUseCanvasOcr()) {
    const directRes = await session.recognize(fileOrBlob);
    return { text: directRes.text || '', error: directRes.error || null, matchedPass: null };
  }

  let cleanImg = cleanImage;
  let ownsCleanImg = false;
  if (!cleanImg) {
    try {
      cleanImg = await decodeCleanImage(fileOrBlob);
      ownsCleanImg = true;
    } catch {
      const fallbackRes = await session.recognize(fileOrBlob);
      return { text: fallbackRes.text || '', error: fallbackRes.error || null, matchedPass: null };
    }
  }

  const collectedTexts = [];
  const foundDates = new Set();
  const foundTimes = new Set();
  let lastError = null;
  let matchedPass = null;

  const absorbResult = (ocrRes, pass = null) => {
    if (!ocrRes) return;
    if (ocrRes.error) {
      lastError = ocrRes.error;
      return;
    }
    if (typeof ocrRes.text === 'string' && ocrRes.text.trim()) {
      const prevDates = foundDates.size;
      const prevTimes = foundTimes.size;
      collectedTexts.push(ocrRes.text);
      for (const d of extractDateCandidatesFromText(ocrRes.text)) {
        foundDates.add(d);
      }
      for (const t of extractTimeCandidatesFromText(ocrRes.text)) {
        foundTimes.add(t);
      }
      if (pass && (foundDates.size > prevDates || foundTimes.size > prevTimes)) {
        if (!matchedPass || (foundDates.size >= 1 && foundTimes.size >= 1)) {
          matchedPass = pass;
        }
      }
    }
  };

  try {
    const passes = [
      { region: WATERMARK_OCR_REGIONS[0], invert: true, whiteBoost: true }, // bottom_35 bright white text
      { region: WATERMARK_OCR_REGIONS[1], invert: true, whiteBoost: true }, // bottom_left bright white text
      { region: WATERMARK_OCR_REGIONS[2], invert: true, whiteBoost: true }, // bottom_right bright white text
      { region: WATERMARK_OCR_REGIONS[0], invert: true, whiteBoost: false }, // bottom_35 mid-bright inverted text
      { region: WATERMARK_OCR_REGIONS[0], invert: false, whiteBoost: false }, // bottom_35 dark text
      { region: WATERMARK_OCR_REGIONS[3], invert: true, whiteBoost: true }, // top_25 white text
      { region: WATERMARK_OCR_REGIONS[3], invert: false, whiteBoost: false }, // top_25 dark text
    ];

    for (const pass of passes) {
      if (signal?.aborted) {
        break;
      }
      const variantBlob = await renderPreprocessedRegionBlob(cleanImg, pass.region, {
        invert: pass.invert,
        whiteBoost: pass.whiteBoost,
      });
      if (!variantBlob || signal?.aborted) {
        continue;
      }
      const res = await session.recognize(variantBlob);
      absorbResult(res, pass);

      // Early exit as soon as both a valid date and a valid time have been extracted cleanly
      if (foundDates.size >= 1 && foundTimes.size >= 1) {
        break;
      }
    }

    // Final fallback on full scaled image if watermark regions didn't yield both date and time
    if (!signal?.aborted && (foundDates.size === 0 || foundTimes.size === 0)) {
      const fullBlob = await renderFullScaledOcrBlob(cleanImg);
      if (!signal?.aborted) {
        const res = await session.recognize(fullBlob || fileOrBlob);
        absorbResult(res, null);
      }
    }

    return {
      text: collectedTexts.join('\n'),
      error: collectedTexts.length === 0 ? lastError : null,
      matchedPass,
    };
  } finally {
    if (ownsCleanImg) {
      releaseCleanImageSafe(cleanImg);
    }
  }
}

/**
 * Runs local `chi_sim_fast` OCR strictly on cropped watermark regions ONLY (never full image)
 * to extract Chinese watermark location text (e.g. `地点：浙江省宁波市鄞州区...`).
 * Prioritizes the `eng`-matched watermark region/pass when provided, exits early as soon as
 * a valid location candidate is found, and safely releases any internally decoded bitmap in finally.
 */
async function runWatermarkLocationChiOcr(
  fileOrBlob,
  chiSession,
  savedLocations = [],
  { signal, cleanImage = null, preferredPass = null } = {},
) {
  if (signal?.aborted || !chiSession || chiSession.failed) {
    return '';
  }
  if (!fileOrBlob || !canUseCanvasOcr()) {
    return '';
  }

  let cleanImg = cleanImage;
  let ownsCleanImg = false;
  if (!cleanImg) {
    try {
      cleanImg = await decodeCleanImage(fileOrBlob);
      ownsCleanImg = true;
    } catch {
      return '';
    }
  }

  const collectedTexts = [];
  try {
    const defaultPasses = [
      { region: WATERMARK_OCR_REGIONS[0], invert: true, whiteBoost: true }, // bottom_35 white text
      { region: WATERMARK_OCR_REGIONS[1], invert: true, whiteBoost: true }, // bottom_left white text
      { region: WATERMARK_OCR_REGIONS[2], invert: true, whiteBoost: true }, // bottom_right white text
      { region: WATERMARK_OCR_REGIONS[0], invert: false, whiteBoost: false }, // bottom_35 dark text
      { region: WATERMARK_OCR_REGIONS[3], invert: true, whiteBoost: true }, // top_25 white text
    ];
    const passes = [];
    const seenPassKeys = new Set();
    const pushPass = (pass) => {
      if (!pass?.region) return;
      const key = makeOcrPassKey(pass);
      if (seenPassKeys.has(key)) return;
      seenPassKeys.add(key);
      passes.push(pass);
    };
    if (preferredPass?.region) {
      pushPass({
        region: preferredPass.region,
        invert: Boolean(preferredPass.invert),
        whiteBoost: Boolean(preferredPass.whiteBoost),
      });
    }
    for (const pass of defaultPasses) {
      pushPass(pass);
    }

    for (const pass of passes) {
      if (signal?.aborted) {
        break;
      }
      const variantBlob = await renderPreprocessedRegionBlob(cleanImg, pass.region, {
        invert: pass.invert,
        whiteBoost: pass.whiteBoost,
      });
      if (!variantBlob || signal?.aborted) {
        continue;
      }
      const res = await chiSession.recognize(variantBlob);
      if (res && !res.error && typeof res.text === 'string' && res.text.trim()) {
        collectedTexts.push(res.text);
        if (extractLocationCandidatesFromText(res.text, savedLocations).length > 0) {
          break;
        }
      }
    }

    return collectedTexts.join('\n');
  } finally {
    if (ownsCleanImg) {
      releaseCleanImageSafe(cleanImg);
    }
  }
}

const OCR_WORKER_IDLE_MS = 30_000;
let sharedEngSession = null;
let sharedChiSession = null;
let pendingEngSessionPromise = null;
let pendingChiSessionPromise = null;
let idleTerminateTimer = null;

function clearIdleOcrTimer() {
  if (idleTerminateTimer !== null) {
    clearTimeout(idleTerminateTimer);
    idleTerminateTimer = null;
  }
}

function scheduleIdleOcrTermination() {
  clearIdleOcrTimer();
  if (!sharedEngSession && !sharedChiSession) {
    return;
  }
  idleTerminateTimer = setTimeout(() => {
    idleTerminateTimer = null;
    terminateIdleOcrWorkers().catch(() => {});
  }, OCR_WORKER_IDLE_MS);
  if (typeof idleTerminateTimer?.unref === 'function') {
    idleTerminateTimer.unref();
  }
}

/**
 * Explicitly terminates any cached reusable OCR workers (called on batch close/cancel
 * or automatically after 30 seconds of idle time to reclaim mobile WASM memory).
 */
export async function terminateIdleOcrWorkers() {
  clearIdleOcrTimer();
  const eng = sharedEngSession;
  const chi = sharedChiSession;
  sharedEngSession = null;
  sharedChiSession = null;
  pendingEngSessionPromise = null;
  pendingChiSessionPromise = null;
  await Promise.all([
    eng?.terminate?.().catch(() => {}),
    chi?.terminate?.().catch(() => {}),
  ]);
}

async function acquireSharedOcrSession(lang, { baseUrl, initTimeoutMs } = {}) {
  clearIdleOcrTimer();
  if (lang === 'chi_sim_fast') {
    if (sharedChiSession && !sharedChiSession.failed) {
      return sharedChiSession;
    }
    if (!pendingChiSessionPromise) {
      pendingChiSessionPromise = createLocalChiOcrSession({ baseUrl, initTimeoutMs })
        .then((sess) => {
          sharedChiSession = sess;
          return sess;
        })
        .finally(() => {
          pendingChiSessionPromise = null;
        });
    }
    return pendingChiSessionPromise;
  }
  if (sharedEngSession && !sharedEngSession.failed) {
    return sharedEngSession;
  }
  if (!pendingEngSessionPromise) {
    pendingEngSessionPromise = createLocalOcrSession({ baseUrl, initTimeoutMs, lang: 'eng' })
      .then((sess) => {
        sharedEngSession = sess;
        return sess;
      })
      .finally(() => {
        pendingEngSessionPromise = null;
      });
  }
  return pendingEngSessionPromise;
}

/**
 * Shared single/batch photo recognition pipeline operating strictly offline on the ORIGINAL file/blob:
 * - Date/Time: Watermark (WHMETA + multi-region `eng` OCR) > EXIF shooting time (NEVER lastModified / new Date()).
 * - Location: Watermark (`WHMETA` / cropped `chi_sim_fast` OCR) > EXIF GPS saved geofence >
 *   EXIF GPS offline China province/city/district > empty (`''`).
 * NEVER falls back to live device GPS or `lastLocationName`, and makes ZERO external network calls.
 */
async function parsePhotoWithSession(
  fileOrBlob,
  sessionOrGetter,
  {
    savedLocations = [],
    getChiSession = null,
    signal = null,
    nowMs = Date.now(),
    cleanImage = null,
    preloaded = null,
  } = {},
) {
  let embeddedMeta;
  let exif;
  let exifLocation;
  if (preloaded) {
    ({ embeddedMeta, exif, exifLocation } = preloaded);
  } else {
    [embeddedMeta, exif, exifLocation] = await Promise.all([
      extractEmbeddedPhotoMeta(fileOrBlob),
      extractExifLocalDateTime(fileOrBlob),
      extractExifLocationData(fileOrBlob, savedLocations),
    ]);
  }

  let ocrText = '';
  let ocrFailed = false;
  let errorMessage = null;
  let engMatchedPass = null;

  const hasExactEmbeddedDateTime = Boolean(
    embeddedMeta &&
      typeof embeddedMeta.workDate === 'string' &&
      isValidDateString(embeddedMeta.workDate.trim()) &&
      normalizeTimeCandidate(embeddedMeta.time) !== null,
  );
  const hasAuthoritativeEmbeddedMeta = Boolean(embeddedMeta);
  const hasSavedGeofenceHit =
    Array.isArray(exifLocation?.gpsNames) && exifLocation.gpsNames.length > 0;

  const needEngOcr = !hasExactEmbeddedDateTime && !signal?.aborted;
  const needChiOcr =
    !hasAuthoritativeEmbeddedMeta &&
    !hasSavedGeofenceHit &&
    !signal?.aborted &&
    typeof getChiSession === 'function';

  let ownedCleanImg = null;
  let effectiveCleanImg = cleanImage;
  if (!effectiveCleanImg && (needEngOcr || needChiOcr) && fileOrBlob && canUseCanvasOcr()) {
    try {
      ownedCleanImg = await decodeCleanImage(fileOrBlob);
      effectiveCleanImg = ownedCleanImg;
    } catch {
      ownedCleanImg = null;
      effectiveCleanImg = null;
    }
  }

  let watermarkLocationText = '';
  try {
    if (needEngOcr && !signal?.aborted) {
      const session =
        typeof sessionOrGetter === 'function' ? await sessionOrGetter() : sessionOrGetter;
      if (session?.failed) {
        ocrFailed = true;
        errorMessage = session.errorMessage ?? OCR_INIT_FAILED_MESSAGE;
      } else if (session && !signal?.aborted) {
        const ocrRes = await runMultiRegionWatermarkOcr(fileOrBlob, session, {
          signal,
          cleanImage: effectiveCleanImg,
        });
        if (ocrRes.error) {
          ocrFailed = true;
          errorMessage = errorMessage || OCR_INIT_FAILED_MESSAGE;
        } else {
          ocrText = ocrRes.text;
          engMatchedPass = ocrRes.matchedPass || null;
        }
      }
    }

    // Run cropped-watermark Chinese location OCR (`chi_sim_fast`) ONLY when the photo is NOT
    // an authoritative WHMETA watermark image AND EXIF GPS did NOT already match a saved geofence.
    // Prioritizes the `eng`-matched watermark region/pass and exits early on first location hit.
    if (needChiOcr && !signal?.aborted) {
      const chiSession = await getChiSession();
      if (chiSession && !chiSession.failed) {
        watermarkLocationText = await runWatermarkLocationChiOcr(
          fileOrBlob,
          chiSession,
          savedLocations,
          {
            signal,
            cleanImage: effectiveCleanImg,
            preferredPass: engMatchedPass,
          },
        );
      }
    }
  } finally {
    if (ownedCleanImg) {
      releaseCleanImageSafe(ownedCleanImg);
    }
  }

  const parsed = buildParsedPhotoResult({
    exif,
    embeddedMeta,
    exifLocation,
    watermarkLocationText,
    reverseGeoAddress: '',
    ocrText,
    savedLocations,
    ocrFailed,
    errorMessage,
    nowMs,
  });

  return {
    ...parsed,
    locationStatus: '',
  };
}

/**
 * Parses a single photo 100% offline using Watermark (WHMETA / multi-region eng+chi_sim_fast OCR)
 * > EXIF shooting time & EXIF GPS (saved geofence -> offline China region), plus deterministic
 * SHA-256 contentHash. NEVER reads file.lastModified. Reuses shared local OCR workers by default
 * (with 30s idle auto-terminate) to avoid cold worker re-initialization on consecutive photos.
 */
export async function parseSinglePhoto(fileOrBlob, options = {}) {
  const {
    savedLocations = [],
    baseUrl,
    initTimeoutMs,
    signal = null,
    nowMs = Date.now(),
    reuseWorkers = true,
  } = options ?? {};
  const contentHash = fileOrBlob ? await computeBlobHash(fileOrBlob) : null;
  let session = null;
  let chiSession = null;

  const getEngSession = async () => {
    if (signal?.aborted) {
      return null;
    }
    if (!session) {
      session = reuseWorkers
        ? await acquireSharedOcrSession('eng', { baseUrl, initTimeoutMs })
        : await createLocalOcrSession({ baseUrl, initTimeoutMs, lang: 'eng' });
    }
    return session;
  };

  const getChiSession = async () => {
    if (signal?.aborted) {
      return null;
    }
    if (!chiSession) {
      chiSession = reuseWorkers
        ? await acquireSharedOcrSession('chi_sim_fast', { baseUrl, initTimeoutMs })
        : await createLocalChiOcrSession({ baseUrl, initTimeoutMs });
    }
    return chiSession;
  };

  try {
    const parsed = await parsePhotoWithSession(fileOrBlob, getEngSession, {
      savedLocations,
      getChiSession,
      signal,
      nowMs,
    });
    return {
      ...parsed,
      contentHash,
    };
  } finally {
    if (signal?.aborted || !reuseWorkers) {
      if (reuseWorkers) {
        await terminateIdleOcrWorkers();
      } else {
        if (session) {
          await session.terminate();
        }
        if (chiSession) {
          await chiSession.terminate();
        }
      }
    } else {
      scheduleIdleOcrTermination();
    }
  }
}

function createBatchItemId(index) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `batch_${Date.now()}_${index}_${rand}`;
}

function normalizeHashSet(existingHashes) {
  const result = new Set();
  if (!existingHashes) {
    return result;
  }
  if (existingHashes instanceof Set || Array.isArray(existingHashes)) {
    for (const h of existingHashes) {
      if (typeof h === 'string' && h.trim()) {
        result.add(h.trim());
      }
    }
  } else if (typeof existingHashes[Symbol.iterator] === 'function') {
    for (const h of existingHashes) {
      if (typeof h === 'string' && h.trim()) {
        result.add(h.trim());
      }
    }
  }
  return result;
}

function normalizeHashSourceMap(existingHashSources) {
  const map = new Map();
  if (!existingHashSources) return map;
  if (existingHashSources instanceof Map) {
    for (const [k, v] of existingHashSources.entries()) {
      if (typeof k === 'string' && k.trim()) {
        map.set(k.trim(), v);
      }
    }
  } else if (typeof existingHashSources === 'object') {
    for (const [k, v] of Object.entries(existingHashSources)) {
      if (typeof k === 'string' && k.trim()) {
        map.set(k.trim(), v);
      }
    }
  }
  return map;
}

function buildDuplicateConflictEntry({ file, fileName, contentHash, batchOtherName, knownSource }) {
  if (batchOtherName) {
    return {
      file,
      fileName,
      contentHash,
      reason: 'duplicate',
      conflictType: 'batch',
      conflictFileName: batchOtherName,
      conflictWorkDate: null,
      conflictDetail: `与本次选中的 ${batchOtherName} 内容完全相同`,
    };
  }
  if (knownSource && typeof knownSource === 'object') {
    if (knownSource.source === 'db') {
      const d = knownSource.workDate || '已有日期';
      return {
        file,
        fileName,
        contentHash,
        reason: 'duplicate',
        conflictType: 'db',
        conflictFileName: null,
        conflictWorkDate: knownSource.workDate || null,
        conflictDetail: `与 ${d} 已入库记录重复`,
      };
    }
    if (knownSource.source === 'plan') {
      const targetName = knownSource.fileName || '已选照片';
      const detail = knownSource.workDate
        ? `与当前待入库列表（${knownSource.workDate} · ${targetName}）重复`
        : `与当前待微调列表（${targetName}）重复`;
      return {
        file,
        fileName,
        contentHash,
        reason: 'duplicate',
        conflictType: 'plan',
        conflictFileName: targetName,
        conflictWorkDate: knownSource.workDate || null,
        conflictDetail: detail,
      };
    }
  }
  return {
    file,
    fileName,
    contentHash,
    reason: 'duplicate',
    conflictType: 'existing',
    conflictFileName: null,
    conflictWorkDate: null,
    conflictDetail: '与已有照片内容完全相同',
  };
}

/**
 * Processes multiple photos strictly serially (concurrency = 1), reusing a single
 * local eng OCR worker and lazy chi_sim_fast worker (with 30s idle auto-terminate or immediate
 * termination on cancel / `reuseWorkers: false`).
 * Deduplicates strictly on original file SHA-256 `contentHash` against active IndexedDB
 * `existingHashes` and intra-batch `batchSeenFiles` BEFORE OCR/compression unless
 * `skipDuplicateCheck: true` is explicitly requested (e.g. "忽略重复，仍要导入").
 */
export async function parseBatchPhotosSerial(
  files,
  {
    onProgress,
    signal,
    baseUrl,
    savedLocations = [],
    existingHashes = new Set(),
    existingHashSources = null,
    skipDuplicateCheck = false,
    reuseWorkers = false,
    nowMs = Date.now(),
  } = {},
) {
  const fileList = Array.from(files || []);
  const items = [];
  const duplicates = [];

  if (signal?.aborted) {
    return {
      items,
      duplicates,
      cancelled: true,
      ocrFailed: false,
      errorMessage: null,
    };
  }

  if (fileList.length === 0) {
    return {
      items,
      duplicates,
      cancelled: false,
      ocrFailed: false,
      errorMessage: null,
    };
  }

  const knownHashes = normalizeHashSet(existingHashes);
  const sourceMap = normalizeHashSourceMap(existingHashSources);
  for (const h of sourceMap.keys()) {
    knownHashes.add(h);
  }
  const batchSeenFiles = new Map();
  let session = null;
  let chiSession = null;
  let cancelled = false;

  const getChiSession = async () => {
    if (signal?.aborted) {
      return null;
    }
    if (!chiSession) {
      chiSession = reuseWorkers
        ? await acquireSharedOcrSession('chi_sim_fast', { baseUrl })
        : await createLocalChiOcrSession({ baseUrl });
    }
    return chiSession;
  };

  const prepareBatchFile = async (file) => {
    if (signal?.aborted) {
      return { contentHash: null, preloaded: null, cleanImage: null };
    }
    const hashPromise = computeBlobHash(file).catch(() => null);
    const embeddedPromise = extractEmbeddedPhotoMeta(file).catch(() => null);
    const exifPromise = extractExifLocalDateTime(file).catch(() => ({
      workDate: null,
      time: null,
      rawDateTime: null,
    }));
    const exifLocPromise = extractExifLocationData(file, savedLocations).catch(() => ({
      gpsNames: [],
      offlineGeoNames: [],
      textNames: [],
      exifCoords: null,
    }));
    const decodePromise =
      file && canUseCanvasOcr() ? decodeCleanImage(file).catch(() => null) : Promise.resolve(null);

    const [contentHash, embeddedMeta, exif, exifLocation, cleanImage] = await Promise.all([
      hashPromise,
      embeddedPromise,
      exifPromise,
      exifLocPromise,
      decodePromise,
    ]);

    if (signal?.aborted) {
      releaseCleanImageSafe(cleanImage);
      return { contentHash: null, preloaded: null, cleanImage: null };
    }

    return {
      contentHash,
      preloaded: { embeddedMeta, exif, exifLocation },
      cleanImage,
    };
  };

  let nextPreparedPromise = null;

  try {
    for (let i = 0; i < fileList.length; i += 1) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      const file = fileList[i];
      const fileName =
        typeof file?.name === 'string' && file.name.trim() ? file.name : `photo-${i + 1}.jpg`;

      const currentPreparedPromise = nextPreparedPromise || prepareBatchFile(file);
      nextPreparedPromise = null;

      // Controlled 1-step lookahead: overlap ONLY the next photo's hash/EXIF/decode
      // while current photo runs OCR & compression (never spawns extra OCR workers).
      if (i + 1 < fileList.length && !signal?.aborted) {
        nextPreparedPromise = prepareBatchFile(fileList[i + 1]);
      }

      const prepared = await currentPreparedPromise;
      const contentHash = prepared.contentHash;

      if (signal?.aborted) {
        releaseCleanImageSafe(prepared.cleanImage);
        cancelled = true;
        break;
      }

      if (!skipDuplicateCheck && contentHash) {
        const hitBatchOther = batchSeenFiles.get(contentHash) || null;
        const hitKnown = knownHashes.has(contentHash);
        if (hitBatchOther || hitKnown) {
          releaseCleanImageSafe(prepared.cleanImage);
          const dupEntry = buildDuplicateConflictEntry({
            file,
            fileName,
            contentHash,
            batchOtherName: hitBatchOther,
            knownSource: sourceMap.get(contentHash) || null,
          });
          duplicates.push(dupEntry);
          onProgress?.({
            index: i + 1,
            total: fileList.length,
            fileName,
            duplicate: true,
          });
          continue;
        }
      }

      if (contentHash && !batchSeenFiles.has(contentHash)) {
        batchSeenFiles.set(contentHash, fileName);
      }

      const getEngSession = async () => {
        if (signal?.aborted) {
          return null;
        }
        if (!session) {
          session = reuseWorkers
            ? await acquireSharedOcrSession('eng', { baseUrl })
            : await createLocalOcrSession({ baseUrl, lang: 'eng' });
        }
        return session;
      };

      if (signal?.aborted) {
        releaseCleanImageSafe(prepared.cleanImage);
        cancelled = true;
        break;
      }

      let parsed = null;
      let photoData = null;
      let compressError = null;
      try {
        // Run the EXACT SAME offline recognition pipeline on the original file as parseSinglePhoto,
        // reusing the single pre-decoded bitmap across eng OCR, chi OCR, and gallery compression.
        parsed = await parsePhotoWithSession(file, getEngSession, {
          savedLocations,
          getChiSession,
          signal,
          nowMs,
          cleanImage: prepared.cleanImage,
          preloaded: prepared.preloaded,
        });

        if (signal?.aborted) {
          cancelled = true;
          break;
        }

        try {
          photoData = await compressGalleryPhoto(file, { cleanImage: prepared.cleanImage });
        } catch (err) {
          compressError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        releaseCleanImageSafe(prepared.cleanImage);
      }

      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      items.push({
        id: createBatchItemId(i),
        fileName,
        ...parsed,
        errorMessage: compressError || parsed.errorMessage || null,
        contentHash,
        photoData,
      });

      onProgress?.({
        index: i + 1,
        total: fileList.length,
        fileName,
      });

      // Yield briefly between files so UI updates smoothly and GC can reclaim temporary buffers
      if (i + 1 < fileList.length) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    if (nextPreparedPromise) {
      await nextPreparedPromise
        .then((p) => releaseCleanImageSafe(p?.cleanImage))
        .catch(() => {});
    }
    if (cancelled || !reuseWorkers) {
      if (reuseWorkers) {
        await terminateIdleOcrWorkers();
      } else {
        if (session) {
          await session.terminate();
        }
        if (chiSession) {
          await chiSession.terminate();
        }
      }
    } else {
      scheduleIdleOcrTermination();
    }
  }

  return {
    items,
    duplicates,
    cancelled,
    ocrFailed: Boolean(session?.failed),
    errorMessage: session?.errorMessage ?? null,
  };
}

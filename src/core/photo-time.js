/**
 * 照片拍摄时间兜底识别与「多来源择优」。
 *
 * 优先级（高 → 低）：
 *   PHOTO_META（本 App 水印相机写入的元数据）
 *   EXIF（DateTimeOriginal > CreateDate > ModifyDate，原始拍摄时间）
 *   OCR（照片上的水印文字）
 *   FILENAME（文件名里的时间，如 IMG_20260302_081530.jpg）
 *   FILE_TIME（文件修改时间，仅供参考，需用户核对）
 *
 * 绝不使用「当前时间」兜底：所有来源都没有时，workDate/time 保持 null，由界面明确提示手动选择。
 */

import {
  formatLocalDate,
  formatLocalTime,
  isValidDateString,
  parseTimeToMinutes,
} from './date.js';

export const DATE_TIME_SOURCE_PRIORITY = Object.freeze([
  'PHOTO_META',
  'EXIF',
  'OCR',
  'FILENAME',
  'FILE_TIME',
]);

export const DATE_TIME_SOURCE_LABELS = Object.freeze({
  PHOTO_META: '水印记录',
  EXIF: '照片拍摄时间',
  OCR: '水印文字',
  FILENAME: '文件名',
  FILE_TIME: '文件时间（仅供参考）',
});

/** iOS Safari 选图时 lastModified 常被改成「选图那一刻」，离现在太近的一律不信。 */
export const FILE_TIME_MIN_AGE_MS = 10 * 60 * 1000;

const MIN_VALID_MS = Date.UTC(2000, 0, 1);

function pad2(n) {
  return String(n).padStart(2, '0');
}

function buildDateTime(y, mo, d, h, mi) {
  const workDate = `${y}-${pad2(mo)}-${pad2(d)}`;
  if (!isValidDateString(workDate)) {
    return null;
  }
  let time = null;
  if (h !== undefined && mi !== undefined && h !== null && mi !== null) {
    const hhmm = `${pad2(h)}:${pad2(mi)}`;
    time = parseTimeToMinutes(hhmm) !== null ? hhmm : null;
  }
  return { workDate, time };
}

function fromEpochMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN_VALID_MS) {
    return null;
  }
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return { workDate: formatLocalDate(d), time: formatLocalTime(d) };
}

/**
 * 从文件名提取拍摄日期/时间（本地时间，不做时区换算；Pixel 的 PXL_ 文件名是 UTC，会换算成本地）。
 * 返回 { workDate, time|null, pattern } 或 null。
 */
export function extractDateTimeFromFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName.trim()) {
    return null;
  }
  const base = fileName.trim().replace(/\.[a-z0-9]{2,5}$/i, '');

  // 1) Google Pixel：PXL_20260302_001530123 —— UTC
  const pxl = /PXL_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\d{0,3}/i.exec(base);
  if (pxl) {
    const ms = Date.UTC(
      Number(pxl[1]),
      Number(pxl[2]) - 1,
      Number(pxl[3]),
      Number(pxl[4]),
      Number(pxl[5]),
      Number(pxl[6]),
    );
    const res = fromEpochMs(ms);
    if (res) return { ...res, pattern: 'pixel_utc' };
  }

  // 2) 年月日 + 时分(秒)：IMG_20260302_081530 / 微信图片_20260302081530 / Screenshot_2026-03-02-08-15-30
  const full =
    /(?<!\d)((?:19|20)\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[-_ T.]{0,3}(\d{2})[-_.:]?(\d{2})(?:[-_.:]?(\d{2}))?(?!\d)/.exec(
      base,
    );
  if (full) {
    const sec = full[6] === undefined ? 0 : Number(full[6]);
    if (sec >= 0 && sec <= 59) {
      const res = buildDateTime(full[1], Number(full[2]), Number(full[3]), Number(full[4]), Number(full[5]));
      if (res && res.time) return { ...res, pattern: 'datetime' };
    }
  }

  // 3) 13 位毫秒时间戳：mmexport1700000000000 / wx_camera_1700000000000
  const msMatch = /(?<!\d)(1[4-9]\d{11})(?!\d)/.exec(base);
  if (msMatch) {
    const res = fromEpochMs(Number(msMatch[1]));
    if (res && res.workDate >= '2015-01-01' && res.workDate <= '2100-12-31') {
      return { ...res, pattern: 'epoch_ms' };
    }
  }

  // 4) 只有日期：IMG-20260302-WA0001
  const dateOnly = /(?<!\d)((?:19|20)\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?!\d)/.exec(base);
  if (dateOnly) {
    const res = buildDateTime(dateOnly[1], Number(dateOnly[2]), Number(dateOnly[3]));
    if (res) return { workDate: res.workDate, time: null, pattern: 'date_only' };
  }

  return null;
}

/**
 * file.lastModified 兜底：离当前时间不足 10 分钟（iOS 选图时间）或在未来的，一律视为不可信返回 null。
 */
export function extractDateTimeFromLastModified(lastModified, nowMs = Date.now()) {
  if (typeof lastModified !== 'number' || !Number.isFinite(lastModified)) {
    return null;
  }
  const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  if (lastModified > safeNow + 24 * 3600 * 1000) {
    return null;
  }
  if (safeNow - lastModified < FILE_TIME_MIN_AGE_MS) {
    return null;
  }
  return fromEpochMs(lastModified);
}

function cloneCandidates(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((c) => c && typeof c.value === 'string' && c.value)
    .map((c) => ({ value: c.value, sources: Array.isArray(c.sources) ? [...c.sources] : [] }));
}

function addCandidate(list, value, source) {
  if (typeof value !== 'string' || !value) return;
  const existing = list.find((c) => c.value === value);
  if (existing) {
    if (!existing.sources.includes(source)) existing.sources.push(source);
  } else {
    list.push({ value, sources: [source] });
  }
}

function pickBest(candidates) {
  for (const src of DATE_TIME_SOURCE_PRIORITY) {
    const matches = candidates.filter((c) => c.sources.includes(src));
    if (matches.length > 0) {
      return { value: matches[0].value, source: src, ambiguous: matches.length > 1 };
    }
  }
  return { value: null, source: null, ambiguous: false };
}

/**
 * 在 buildParsedPhotoResult 的结果之上做「择优定稿」：
 * - 补充文件名 / 文件时间候选；
 * - 多个候选冲突时按来源优先级自动选定（EXIF 原始拍摄时间优先于水印文字）；
 * - 同级多个候选或只能用文件时间时，打上 reviewFlags 供界面标记「请核对」；
 * - 完全没有来源时保持 null（绝不用当前时间伪造）。
 */
export function resolvePhotoDateTime(parsed, { fileName = '', lastModified = null, nowMs = Date.now() } = {}) {
  const base = parsed && typeof parsed === 'object' ? parsed : {};
  const dateCandidates = cloneCandidates(base.dateCandidates);
  const timeCandidates = cloneCandidates(base.timeCandidates);

  const fromName = extractDateTimeFromFileName(fileName);
  if (fromName) {
    addCandidate(dateCandidates, fromName.workDate, 'FILENAME');
    if (fromName.time) addCandidate(timeCandidates, fromName.time, 'FILENAME');
  }

  const fromFileTime = extractDateTimeFromLastModified(lastModified, nowMs);
  if (fromFileTime) {
    addCandidate(dateCandidates, fromFileTime.workDate, 'FILE_TIME');
    addCandidate(timeCandidates, fromFileTime.time, 'FILE_TIME');
  }

  const bestDate = pickBest(dateCandidates);
  const bestTime = pickBest(timeCandidates);

  const reviewFlags = [];
  if (!bestDate.value) reviewFlags.push('date_missing');
  if (!bestTime.value) reviewFlags.push('time_missing');
  if (bestDate.ambiguous) reviewFlags.push('date_ambiguous');
  if (bestTime.ambiguous) reviewFlags.push('time_ambiguous');
  if (bestDate.source === 'FILE_TIME' || bestTime.source === 'FILE_TIME') {
    reviewFlags.push('low_confidence');
  }

  return {
    ...base,
    workDate: bestDate.value,
    time: bestTime.value,
    dateCandidates,
    timeCandidates,
    dateSource: bestDate.source,
    timeSource: bestTime.source,
    // 冲突已按优先级自动定稿；原始冲突信息保留在 conflictAutoResolved 里供界面提示
    hasConflict: false,
    conflictAutoResolved: Boolean(base.hasConflict),
    reviewFlags,
    needsReview: reviewFlags.length > 0,
  };
}

/** 生成给用户看的「时间来源」短说明。 */
export function describeDateTimeSource(source) {
  return DATE_TIME_SOURCE_LABELS[source] || '未识别';
}

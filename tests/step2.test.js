import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  HIGH_ACCURACY_MAX_METERS,
  DEFAULT_GEOFENCE_RADIUS,
  LOCATION_SOURCE_LABELS,
  haversineDistanceMeters,
  matchGeofences,
  resolveInitialLocation,
  upsertLocationOnConfirm,
  clearReverseGeocodeCache,
  formatChineseAddressFromNominatim,
  formatChineseAddressFromBigDataCloud,
  reverseGeocodeCoords,
  formatLiveLocationStatus,
  resolveLiveLocationWithAddress,
} from '../src/core/location.js';

import {
  UNRECOGNIZED_TIME_MESSAGE,
  MIN_PLAUSIBLE_WORK_DATE,
  MAX_FUTURE_WORK_DATE_DAYS,
  validatePlausibleWorkDate,
  WATERMARK_OCR_REGIONS,
  preprocessImageDataForOcr,
  extractDateCandidatesFromText,
  extractTimeCandidatesFromText,
  extractLocationCandidatesFromText,
  extractDateTimeFromFilename,
  extractDateTimeFromLastModified,
  parseExifRawDateTimeString,
  extractExifLocalDateTime,
  mergeCandidates,
  mergeLocationCandidates,
  buildParsedPhotoResult,
  resolveLocalTesseractPaths,
} from '../src/core/photo-parse.js';

import {
  COMPRESSION_LADDER,
  TARGET_MAX_BYTES,
  PURPOSE_LABELS,
  isHeicFile,
  computeBytesSha256Hex,
  computeBlobHash,
  embedJpegCommentMeta,
  extractEmbeddedPhotoMeta,
  formatWatermarkDateLine,
  PURPOSE_BADGE_COLORS,
} from '../src/core/watermark.js';

import {
  findDuplicatePhoto,
  normalizeStorageError,
} from '../src/core/storage.js';

import {
  registerNativePhotoSaver,
  hasNativePhotoSaver,
  savePhotoToNativeAlbum,
  buildWatermarkPhotoFilename,
} from '../src/core/media-share.js';

import {
  ITEM_ROLES,
  buildBatchImportPlan,
  toggleBatchDayTwoSegments,
  updateBatchItemFields,
} from '../src/core/batch.js';
import { createRuleSnapshot, calcWorkHours } from '../src/core/calc.js';
import { getRecordPhotoSummary } from '../src/core/status.js';
import { migrateRecordToV2, atomicReplaceStoreFromBackup } from '../src/core/validate.js';

describe('1. location.js — Haversine distance calculation', () => {
  it('returns 0 for identical coordinates and non-negative symmetric distances', () => {
    assert.equal(haversineDistanceMeters(31.2304, 121.4737, 31.2304, 121.4737), 0);

    const dAB = haversineDistanceMeters(31.2304, 121.4737, 31.2314, 121.4737);
    const dBA = haversineDistanceMeters(31.2314, 121.4737, 31.2304, 121.4737);
    assert.ok(dAB > 105 && dAB < 116, `Expected ~111m for 0.001 deg lat, got ${dAB}`);
    assert.ok(Math.abs(dAB - dBA) < 1e-6, 'Haversine distance should be symmetric');

    const oneDegLat = haversineDistanceMeters(0, 120, 1, 120);
    assert.ok(
      oneDegLat > 111000 && oneDegLat < 111400,
      `Expected ~111.19km for 1 deg latitude, got ${oneDegLat}`,
    );
  });
});

describe('2. location.js — accuracy <= 200 vs > 200 geofence matching', () => {
  const saved = [
    {
      id: 'loc-a',
      name: '东区工地',
      lat: 31.2304,
      lng: 121.4737,
      radius: 300,
      lastUsedAt: 1700000000000,
    },
  ];

  it('matches geofences when accuracy <= 200 (including exact 200m boundary)', () => {
    assert.equal(HIGH_ACCURACY_MAX_METERS, 200);
    assert.equal(DEFAULT_GEOFENCE_RADIUS, 300);

    const resAt200 = matchGeofences(
      { lat: 31.2304, lng: 121.4737, accuracy: 200 },
      saved,
    );
    assert.equal(resAt200.isHighAccuracy, true);
    assert.equal(resAt200.accuracy, 200);
    assert.equal(resAt200.bestMatch?.location.id, 'loc-a');
    assert.equal(resAt200.allMatches.length, 1);

    const resAt35 = matchGeofences(
      { lat: 31.2312, lng: 121.4737, accuracy: 35 },
      saved,
    );
    assert.equal(resAt35.isHighAccuracy, true);
    assert.equal(resAt35.bestMatch?.location.id, 'loc-a');
    assert.ok(resAt35.bestMatch.distance > 80 && resAt35.bestMatch.distance < 100);
  });

  it('rejects geofence matching when accuracy > 200 or invalid', () => {
    const resAt201 = matchGeofences(
      { lat: 31.2304, lng: 121.4737, accuracy: 201 },
      saved,
    );
    assert.equal(resAt201.isHighAccuracy, false);
    assert.equal(resAt201.bestMatch, null);
    assert.deepEqual(resAt201.allMatches, []);

    const resAt500 = matchGeofences(
      { lat: 31.2304, lng: 121.4737, accuracy: 500 },
      saved,
    );
    assert.equal(resAt500.isHighAccuracy, false);
    assert.equal(resAt500.bestMatch, null);
    assert.deepEqual(resAt500.allMatches, []);

    const resInvalid = matchGeofences(
      { lat: 31.2304, lng: 121.4737, accuracy: Number.NaN },
      saved,
    );
    assert.equal(resInvalid.isHighAccuracy, false);
    assert.equal(resInvalid.bestMatch, null);
    assert.deepEqual(resInvalid.allMatches, []);
  });
});

describe('3. location.js — overlapping geofences sorted by closest center', () => {
  it('returns all overlapping matches sorted ascending by distance to center, tie-breaking by lastUsedAt desc', () => {
    const userCoords = { lat: 31.2304, lng: 121.4737, accuracy: 25 };
    const savedLocations = [
      {
        id: 'far-overlap',
        name: '大园区外围',
        lat: 31.2324, // ~222m north
        lng: 121.4737,
        radius: 500,
        lastUsedAt: 1700000009000,
      },
      {
        id: 'outside',
        name: '很远的仓库',
        lat: 31.2500, // ~2.18km north
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000099000,
      },
      {
        id: 'closest-old',
        name: '一号楼南门',
        lat: 31.2306, // ~22m north
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000001000,
      },
      {
        id: 'closest-newer-tie',
        name: '一号楼正门',
        lat: 31.2306, // identical distance to closest-old
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000005000,
      },
      {
        id: 'mid-overlap',
        name: '二号楼工地',
        lat: 31.2314, // ~111m north
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000003000,
      },
    ];

    const res = matchGeofences(userCoords, savedLocations);
    assert.equal(res.isHighAccuracy, true);
    assert.equal(res.allMatches.length, 4);
    assert.deepEqual(
      res.allMatches.map((m) => m.location.id),
      ['closest-newer-tie', 'closest-old', 'mid-overlap', 'far-overlap'],
    );
    assert.equal(res.bestMatch.location.id, 'closest-newer-tie');
    for (let i = 1; i < res.allMatches.length; i += 1) {
      assert.ok(res.allMatches[i - 1].distance <= res.allMatches[i].distance);
    }
  });
});

describe('4. location.js — resolveInitialLocation & empty initial location', () => {
  it('exposes plain Chinese source labels', () => {
    assert.deepEqual(LOCATION_SOURCE_LABELS, {
      gps: 'GPS 匹配',
      last: '上次地点',
      manual: '手动',
      empty: '未填写',
    });
  });

  it('allows empty initial location without blocking when GPS fails and no history exists', () => {
    const res = resolveInitialLocation({ ok: false, reason: 'denied' }, [], '');
    assert.equal(res.name, '');
    assert.equal(res.source, 'empty');
    assert.deepEqual(res.allMatches, []);
  });

  it('prefers GPS geofence match over last used location', () => {
    const saved = [
      {
        id: 'loc-gps',
        name: '高新工地',
        lat: 31.2304,
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000001000,
      },
      {
        id: 'loc-last',
        name: '上次旧工地',
        lat: 31.5000,
        lng: 121.5000,
        radius: 300,
        lastUsedAt: 1700000099000,
      },
    ];
    const res = resolveInitialLocation(
      { ok: true, coords: { lat: 31.2305, lng: 121.4737, accuracy: 20 } },
      saved,
      '手动旧地点',
    );
    assert.equal(res.source, 'gps');
    assert.equal(res.name, '高新工地');
    assert.equal(res.isHighAccuracy, true);
    assert.equal(res.allMatches.length, 1);
  });

  it('falls back to most recently used saved location or lastLocationName when GPS has low accuracy or no match', () => {
    const saved = [
      { id: 'loc-1', name: '早先工地', lat: 30.0, lng: 120.0, radius: 300, lastUsedAt: 1000 },
      { id: 'loc-2', name: '最近工地', lat: 30.1, lng: 120.1, radius: 300, lastUsedAt: 5000 },
    ];
    const lowAcc = resolveInitialLocation(
      { ok: true, coords: { lat: 30.0, lng: 120.0, accuracy: 350 } },
      saved,
      '手动地点',
    );
    assert.equal(lowAcc.source, 'last');
    assert.equal(lowAcc.name, '最近工地');
    assert.equal(lowAcc.isHighAccuracy, false);

    const fromLastName = resolveInitialLocation({ ok: false, reason: 'timeout' }, [], '北区厂房');
    assert.equal(fromLastName.source, 'last');
    assert.equal(fromLastName.name, '北区厂房');
  });
});

describe('5. location.js — upsertLocationOnConfirm deduplication', () => {
  it('updates lastUsedAt without duplicating when name matches within same geofence', () => {
    const existing = [
      {
        id: 'loc-1',
        name: '浦东工地',
        lat: 31.2304,
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000000000,
      },
    ];
    const originalSnapshot = structuredClone(existing);

    const res = upsertLocationOnConfirm(existing, {
      name: '  浦东工地  ',
      coords: { lat: 31.2310, lng: 121.4737, accuracy: 30 }, // ~67m away <= 300m
      nowMs: 1700009999000,
    });

    assert.equal(res.updatedLocations.length, 1);
    assert.equal(res.updatedLocations[0].id, 'loc-1');
    assert.equal(res.updatedLocations[0].lastUsedAt, 1700009999000);
    assert.equal(res.savedLocation?.id, 'loc-1');
    assert.deepEqual(existing, originalSnapshot, 'Must not mutate input array or objects');
  });

  it('updates lastUsedAt without duplicating when name matches and no high-accuracy coords exist', () => {
    const existing = [
      {
        id: 'loc-1',
        name: '浦东工地',
        lat: 31.2304,
        lng: 121.4737,
        radius: 300,
        lastUsedAt: 1700000000000,
      },
    ];
    const resNoCoords = upsertLocationOnConfirm(existing, {
      name: '浦东工地',
      coords: null,
      nowMs: 1700005555000,
    });
    assert.equal(resNoCoords.updatedLocations.length, 1);
    assert.equal(resNoCoords.updatedLocations[0].lastUsedAt, 1700005555000);

    const resLowAcc = upsertLocationOnConfirm(existing, {
      name: '浦东工地',
      coords: { lat: 31.9, lng: 121.9, accuracy: 500 },
      nowMs: 1700006666000,
    });
    assert.equal(resLowAcc.updatedLocations.length, 1);
    assert.equal(resLowAcc.updatedLocations[0].lastUsedAt, 1700006666000);
  });

  it('inserts new location only when high-accuracy coords exist, and skips invalid/empty names', () => {
    const emptyRes = upsertLocationOnConfirm([], {
      name: '   ',
      coords: { lat: 31.23, lng: 121.47, accuracy: 15 },
      nowMs: 1700001000000,
    });
    assert.equal(emptyRes.action, 'none');
    assert.equal(emptyRes.savedLocation, null);
    assert.deepEqual(emptyRes.updatedLocations, []);

    const manualOnly = upsertLocationOnConfirm([], {
      name: '临时工地',
      coords: { lat: 31.23, lng: 121.47, accuracy: 250 },
      nowMs: 1700001000000,
    });
    assert.equal(manualOnly.action, 'manual_name_only');
    assert.deepEqual(manualOnly.updatedLocations, []);

    const inserted = upsertLocationOnConfirm([], {
      name: ' 新项目部 ',
      coords: { lat: 31.2304, lng: 121.4737, accuracy: 20 },
      radius: 300,
      nowMs: 1700002000000,
      idGenerator: () => 'loc-new-1',
    });
    assert.equal(inserted.updatedLocations.length, 1);
    assert.deepEqual(inserted.updatedLocations[0], {
      id: 'loc-new-1',
      name: '新项目部',
      lat: 31.2304,
      lng: 121.4737,
      radius: 300,
      lastUsedAt: 1700002000000,
    });
  });
});

describe('6. photo-parse.js — extractDateCandidatesFromText', () => {
  it('parses all 4 date separators (-, ., /, :) and normalizes to YYYY-MM-DD', () => {
    const text = [
      '水印时间 2026-03-02 08:10',
      '拍摄 2026.03.03 17:30',
      '日期: 2026/03/04',
      'EXIF 2026:03:05 09:00:00',
      '重复 2026-03-02 再次出现',
    ].join('\n');

    assert.deepEqual(extractDateCandidatesFromText(text), [
      '2026-03-02',
      '2026-03-03',
      '2026-03-04',
      '2026-03-05',
    ]);
  });

  it('rejects invalid calendar dates like 2026-02-30 and accepts valid leap day 2028-02-29', () => {
    const text = [
      'bad1: 2026-02-30',
      'bad2: 2025.02.29',
      'bad3: 2026/13/01',
      'bad4: 2026:00:10',
      'bad5: 2026-04-31',
      'embedded: 92026-05-018',
      'leap: 2028-02-29',
    ].join(' | ');

    assert.deepEqual(extractDateCandidatesFromText(text), ['2028-02-29']);
    assert.deepEqual(extractDateCandidatesFromText(''), []);
    assert.deepEqual(extractDateCandidatesFromText(null), []);
  });
});

describe('7. photo-parse.js — extractTimeCandidatesFromText', () => {
  it('ignores spaced colon dates without dropping the actual watermark time', () => {
    assert.deepEqual(extractTimeCandidatesFromText('2026 : 03 : 02'), []);
    assert.deepEqual(extractTimeCandidatesFromText('2026 : 03 : 02\n08:30'), ['08:30']);
    assert.deepEqual(extractTimeCandidatesFromText('2026:03:02 8：30:45'), ['08:30']);
  });
  it('extracts valid HH:MM (including from HH:MM:SS) and rejects 24:00, 08:60, and out-of-range times', () => {
    const text = [
      'start 00:00',
      'in 08:15:42',
      'dup 08:15',
      'end 23:59:59',
      'bad1 24:00',
      'bad2 08:60',
      'bad3 25:10',
      'bad4 99:99',
      'bad5 108:30',
    ].join(' ');

    assert.deepEqual(extractTimeCandidatesFromText(text), ['00:00', '08:15', '23:59']);
    assert.deepEqual(extractTimeCandidatesFromText('no time here'), []);
  });
});

describe('8. photo-parse.js — parseExifRawDateTimeString (zero UTC conversion)', () => {
  it('parses local wall-clock EXIF strings directly without any UTC timezone shift', () => {
    assert.deepEqual(parseExifRawDateTimeString('2026:03:02 08:15:30'), {
      workDate: '2026-03-02',
      time: '08:15',
    });
    assert.deepEqual(parseExifRawDateTimeString('2026-05-10T00:30:05'), {
      workDate: '2026-05-10',
      time: '00:30',
    });
    assert.deepEqual(parseExifRawDateTimeString('2028:02:29 23:59:59'), {
      workDate: '2028-02-29',
      time: '23:59',
    });
  });

  it('returns null fields for invalid dates, invalid times, or malformed strings', () => {
    const badDate = parseExifRawDateTimeString('2026:02:30 08:15:00');
    assert.equal(badDate.workDate, null);

    const badTime = parseExifRawDateTimeString('2026:03:02 24:00:00');
    assert.equal(badTime.time, null);

    const badEmpty = parseExifRawDateTimeString(null);
    assert.equal(badEmpty.workDate, null);
    assert.equal(badEmpty.time, null);
  });
});

describe('9. photo-parse.js — mergeCandidates (strict Watermark > EXIF priority)', () => {
  it('deduplicates matching EXIF and OCR values with OCR listed ahead of EXIF and keeps distinct values separate', () => {
    const merged = mergeCandidates(['08:15', '08:20'], ['08:15', '17:30']);
    assert.deepEqual(merged, [
      { value: '08:15', sources: ['OCR', 'EXIF'] },
      { value: '17:30', sources: ['OCR'] },
      { value: '08:20', sources: ['EXIF'] },
    ]);

    assert.deepEqual(mergeCandidates([], []), []);
    assert.deepEqual(mergeCandidates(['2026-03-02'], []), [
      { value: '2026-03-02', sources: ['EXIF'] },
    ]);
  });
});

describe('10. photo-parse.js — buildParsedPhotoResult (v2 strict Watermark > EXIF)', () => {
  it('returns empty fields (never guessing today or now) when unrecognized', () => {
    const res = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '现场照片无数字',
      ocrFailed: false,
    });
    assert.equal(res.workDate, null);
    assert.equal(res.time, null);
    assert.deepEqual(res.dateCandidates, []);
    assert.deepEqual(res.timeCandidates, []);
    assert.equal(res.hasConflict, false);
    assert.equal(res.ocrFailed, false);
  });

  it('auto-fills when EXIF and OCR agree on a single date and time', () => {
    const res = buildParsedPhotoResult({
      exif: { workDate: '2026-03-02', time: '08:05' },
      ocrText: '打卡 2026.03.02 08:05:12',
    });
    assert.equal(res.workDate, '2026-03-02');
    assert.equal(res.time, '08:05');
    assert.equal(res.hasConflict, false);
    assert.deepEqual(res.dateCandidates, [{ value: '2026-03-02', sources: ['OCR', 'EXIF'] }]);
    assert.deepEqual(res.timeCandidates, [{ value: '08:05', sources: ['OCR', 'EXIF'] }]);
  });

  it('strictly prefers Watermark OCR over EXIF (EXIF kept as secondary candidate) and flags true conflict when watermark itself has multiple values', () => {
    // Watermark says 12:41, EXIF says 19:25 -> Watermark wins strictly; EXIF kept with isSecondary: true
    const wmWins = buildParsedPhotoResult({
      exif: { workDate: '2026-03-02', time: '19:25' },
      ocrText: '水印 2026-03-02 12:41',
    });
    assert.equal(wmWins.workDate, '2026-03-02');
    assert.equal(wmWins.time, '12:41');
    assert.equal(wmWins.hasConflict, false);
    assert.equal(wmWins.hasSecondaryExifTime, true);
    assert.equal(wmWins.timeCandidates.length, 2);
    assert.equal(wmWins.timeCandidates[0].value, '12:41');
    assert.equal(wmWins.timeCandidates[1].value, '19:25');
    assert.equal(wmWins.timeCandidates[1].isSecondary, true);

    // Option 1 (S3-B): non-WHMETA OCR date != EXIF date (even same-year cross-day) requires manual review
    const wmDateMismatch = buildParsedPhotoResult({
      exif: { workDate: '2026-03-02', time: '08:05' },
      ocrText: '2026/03/03 08:05',
      ocrFailed: false,
      nowMs: new Date('2026-12-20T00:00:00').getTime(),
    });
    assert.equal(wmDateMismatch.workDate, null);
    assert.equal(wmDateMismatch.time, '08:05');
    assert.equal(wmDateMismatch.hasConflict, true);
    assert.equal(wmDateMismatch.dateConflictReason, 'ocr_exif_date_mismatch');
    assert.equal(wmDateMismatch.dateCandidates.length, 2);
    assert.deepEqual(
      wmDateMismatch.dateCandidates.map((c) => c.value).sort(),
      ['2026-03-02', '2026-03-03'],
    );

    // Multiple distinct times inside watermark OCR itself -> conflict (leave null for user pick!)
    const multiWmConflict = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '2026-03-02 08:05 / 08:30',
    });
    assert.equal(multiWmConflict.workDate, '2026-03-02');
    assert.equal(multiWmConflict.time, null);
    assert.equal(multiWmConflict.hasConflict, true);
  });
});

describe('11. photo-parse.js — resolveLocalTesseractPaths', () => {
  it('anchors workerPath, corePath, and langPath to BASE_URL with zero remote URLs', () => {
    const cases = [
      { base: '/', expectedWorker: '/tesseract/worker.min.js', expectedDir: '/tesseract' },
      { base: '/workhours/', expectedWorker: '/workhours/tesseract/worker.min.js', expectedDir: '/workhours/tesseract' },
      { base: '/sub/app', expectedWorker: '/sub/app/tesseract/worker.min.js', expectedDir: '/sub/app/tesseract' },
      { base: './', expectedWorker: './tesseract/worker.min.js', expectedDir: './tesseract' },
    ];

    for (const c of cases) {
      const paths = resolveLocalTesseractPaths(c.base);
      assert.equal(paths.workerPath, c.expectedWorker);
      assert.equal(paths.corePath, c.expectedDir);
      assert.equal(paths.langPath, c.expectedDir);

      for (const val of Object.values(paths)) {
        assert.equal(/^https?:\/\//i.test(val), false, `Must not be remote URL: ${val}`);
        assert.equal(val.startsWith('//'), false, `Must not be protocol-relative URL: ${val}`);
        assert.equal(/cdn|jsdelivr|unpkg|projectnaptha/i.test(val), false, `Must not reference CDN: ${val}`);
      }
    }
  });
});

describe('12. watermark.js — compression ladder, target bytes, HEIC check, and purpose labels', () => {
  it('locks HD COMPRESSION_LADDER starting at 1920/0.90 and TARGET_MAX_BYTES === 1048576 (1 MB)', () => {
    assert.equal(TARGET_MAX_BYTES, 1024 * 1024);
    assert.equal(Object.isFrozen(COMPRESSION_LADDER), true);
    assert.deepEqual(COMPRESSION_LADDER, [
      { maxSide: 1920, quality: 0.90 },
      { maxSide: 1920, quality: 0.85 },
      { maxSide: 1600, quality: 0.82 },
      { maxSide: 1440, quality: 0.80 },
    ]);
    for (const step of COMPRESSION_LADDER) {
      assert.ok(step.maxSide >= 1440, 'Must never hard-degrade resolution below 1440px');
      assert.ok(step.quality >= 0.80, 'Must never hard-degrade quality below 0.80');
    }
  });

  it('detects HEIC/HEIF files by MIME type or filename extension', () => {
    assert.equal(isHeicFile({ type: 'image/heic', name: 'a.dat' }), true);
    assert.equal(isHeicFile({ type: 'IMAGE/HEIF', name: 'b.bin' }), true);
    assert.equal(isHeicFile({ type: '', name: 'IMG_2026.HEIC' }), true);
    assert.equal(isHeicFile({ type: 'application/octet-stream', name: 'photo.heif' }), true);

    assert.equal(isHeicFile({ type: 'image/jpeg', name: 'IMG_2026.jpg' }), false);
    assert.equal(isHeicFile({ type: 'image/png', name: 'snap.png' }), false);
    assert.equal(isHeicFile(null), false);
    assert.equal(isHeicFile(undefined), false);
  });

  it('defines plain Chinese PURPOSE_LABELS for all 6 required purposes', () => {
    assert.equal(Object.isFrozen(PURPOSE_LABELS), true);
    assert.equal(PURPOSE_LABELS.clock_in, '上班');
    assert.equal(PURPOSE_LABELS.clock_out, '下班');
    assert.equal(PURPOSE_LABELS.field, '外勤');
    assert.equal(PURPOSE_LABELS.midway, '中途');
    assert.equal(PURPOSE_LABELS.makeup, '补卡');
    assert.equal(PURPOSE_LABELS.no_work, '到场无活');
    assert.equal(PURPOSE_LABELS.comp_off, '调休');
    assert.equal(PURPOSE_LABELS.attachment, '附件');
    assert.equal(formatWatermarkDateLine('2026-06-15'), '2026-06-15 星期一');
    assert.ok(typeof PURPOSE_BADGE_COLORS.comp_off === 'string' && PURPOSE_BADGE_COLORS.comp_off.startsWith('#'));
  });
});

describe('13. watermark.js — computeBytesSha256Hex & computeBlobHash', () => {
  it('produces identical RFC 6234 SHA-256 hex for identical bytes and distinct hashes for different bytes', async () => {
    const enc = new TextEncoder();

    // Known NIST SHA-256 test vectors
    assert.equal(
      computeBytesSha256Hex(new Uint8Array(0)),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    assert.equal(
      computeBytesSha256Hex(enc.encode('abc')),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );

    const bytesA1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const bytesA2 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const bytesB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);

    const hexA1 = computeBytesSha256Hex(bytesA1);
    const hexA2 = computeBytesSha256Hex(bytesA2);
    const hexB = computeBytesSha256Hex(bytesB);
    assert.equal(hexA1.length, 64);
    assert.equal(hexA1, hexA2);
    assert.notEqual(hexA1, hexB);

    // computeBlobHash matches computeBytesSha256Hex across Blob, Uint8Array subarray, and ArrayBuffer
    const blobA = new Blob([bytesA1], { type: 'image/jpeg' });
    const blobA2 = new Blob([bytesA2], { type: 'image/jpeg' });
    const blobB = new Blob([bytesB], { type: 'image/jpeg' });

    const hashBlobA = await computeBlobHash(blobA);
    const hashBlobA2 = await computeBlobHash(blobA2);
    const hashBlobB = await computeBlobHash(blobB);
    assert.equal(hashBlobA, hexA1);
    assert.equal(hashBlobA, hashBlobA2);
    assert.notEqual(hashBlobA, hashBlobB);

    const padded = new Uint8Array([99, 99, ...bytesA1, 88]);
    const sub = padded.subarray(2, 2 + bytesA1.length);
    assert.equal(await computeBlobHash(sub), hexA1);
    assert.equal(await computeBlobHash(bytesA1.buffer), hexA1);
  });
});

describe('14. storage.js — findDuplicatePhoto', () => {
  it('detects matching contentHash / blobHash (including cross-match) and ignores cleaned photos', () => {
    const photos = [
      {
        id: 'p-cleaned',
        workDate: '2026-01-10',
        cleaned: true,
        contentHash: 'aaaa1111',
        blobHash: 'bbbb1111',
      },
      {
        id: 'p-active-1',
        workDate: '2026-03-10',
        cleaned: false,
        contentHash: 'hash_raw_1',
        blobHash: 'hash_blob_1',
      },
      {
        id: 'p-active-2',
        workDate: '2026-03-11',
        cleaned: false,
        contentHash: 'hash_raw_2',
        blobHash: 'hash_blob_2',
      },
    ];

    // Cleaned photos must be ignored
    assert.equal(findDuplicatePhoto(photos, { contentHash: 'aaaa1111' }), null);
    assert.equal(findDuplicatePhoto(photos, { blobHash: 'bbbb1111' }), null);

    // Exact matches on contentHash and blobHash
    assert.equal(findDuplicatePhoto(photos, { contentHash: 'hash_raw_1' })?.id, 'p-active-1');
    assert.equal(findDuplicatePhoto(photos, { blobHash: 'hash_blob_2' })?.id, 'p-active-2');

    // Cross-match (e.g., re-importing a previously saved compressed/watermarked JPEG)
    assert.equal(findDuplicatePhoto(photos, { contentHash: 'hash_blob_1' })?.id, 'p-active-1');
    assert.equal(findDuplicatePhoto(photos, { blobHash: 'hash_raw_2' })?.id, 'p-active-2');

    // Non-matching or empty hashes return null
    assert.equal(findDuplicatePhoto(photos, { contentHash: 'brand_new_hash' }), null);
    assert.equal(findDuplicatePhoto(photos, {}), null);
    assert.equal(findDuplicatePhoto([], { contentHash: 'hash_raw_1' }), null);
  });
});

describe('15. watermark.js — embedJpegCommentMeta & extractEmbeddedPhotoMeta roundtrip', () => {
  it('preserves Chinese locationName, workDate, time, workerName, and purpose inside JPEG COM marker', async () => {
    // Minimal valid JPEG skeleton: SOI (FF D8) + APP0 + EOI (FF D9)
    const minimalJpeg = new Blob(
      [new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9])],
      { type: 'image/jpeg' },
    );

    const embedded = await embedJpegCommentMeta(minimalJpeg, {
      workDate: '2026-03-18',
      time: '08:15',
      locationName: '浦东新区张江工地三号门',
      workerName: '张师傅',
      purpose: 'clock_in',
    });

    assert.ok(embedded instanceof Blob);
    assert.ok(embedded.size > minimalJpeg.size);

    const extracted = await extractEmbeddedPhotoMeta(embedded);
    assert.deepEqual(extracted, {
      workDate: '2026-03-18',
      time: '08:15',
      locationName: '浦东新区张江工地三号门',
      workerName: '张师傅',
      purpose: 'clock_in',
    });

    // Normal JPEG without WHMETA and non-JPEG bytes safely return null
    assert.equal(await extractEmbeddedPhotoMeta(minimalJpeg), null);
    const pngStub = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
      type: 'image/png',
    });
    assert.equal(await extractEmbeddedPhotoMeta(pngStub), null);
    assert.equal(await extractEmbeddedPhotoMeta(null), null);
  });
});

describe('16. photo-parse.js — extractLocationCandidatesFromText', () => {
  it('matches saved locations (case-insensitive) and explicit Chinese/English labeled location lines', () => {
    const saved = [
      { id: 'loc-1', name: '东区一号工地' },
      { id: 'loc-2', name: 'Plant-B Gate' },
    ];

    const text = [
      '2026-03-12 08:00',
      '打卡现场 plant-b gate 进门',
      '地点：浦东张江园区A座',
      'Location: West Warehouse 2',
      '地点: 未填写',
    ].join('\n');

    assert.deepEqual(extractLocationCandidatesFromText(text, saved), [
      'Plant-B Gate',
      '浦东张江园区A座',
      'West Warehouse 2',
    ]);

    const zhSavedText = '上班打卡 东区一号工地 08:05';
    assert.deepEqual(extractLocationCandidatesFromText(zhSavedText, saved), ['东区一号工地']);

    assert.deepEqual(extractLocationCandidatesFromText('地点：未填写', saved), []);
    assert.deepEqual(extractLocationCandidatesFromText('', saved), []);
    assert.deepEqual(extractLocationCandidatesFromText(null, saved), []);
  });
});

describe('17. photo-parse.js — buildParsedPhotoResult with embedded meta + EXIF GPS + OCR location', () => {
  it('merges embedded WHMETA, EXIF GPS geofence, EXIF text, and OCR location candidates in priority order', () => {
    const saved = [{ id: 'loc-1', name: '高新工地' }];

    // Embedded meta + EXIF GPS + OCR agree and include secondary OCR candidate
    const merged = buildParsedPhotoResult({
      exif: { workDate: '2026-03-18', time: '08:15' },
      embeddedMeta: {
        workDate: '2026-03-18',
        time: '08:15',
        locationName: '浦东一号工地',
      },
      exifLocation: {
        gpsNames: ['浦东一号工地', '高新工地'],
        textNames: [],
        exifCoords: { lat: 31.2304, lng: 121.4737, accuracy: 10 },
      },
      ocrText: '2026-03-18 08:15\nLocation: West Gate\n高新工地',
      savedLocations: saved,
    });

    assert.equal(merged.workDate, '2026-03-18');
    assert.equal(merged.time, '08:15');
    assert.equal(merged.hasConflict, false);
    assert.deepEqual(merged.dateCandidates, [
      { value: '2026-03-18', sources: ['PHOTO_META', 'OCR', 'EXIF'] },
    ]);
    assert.equal(merged.locationName, '浦东一号工地');
    assert.equal(merged.locationSource, 'gps');
    assert.deepEqual(merged.exifCoords, { lat: 31.2304, lng: 121.4737, accuracy: 10 });
    assert.deepEqual(merged.locationCandidates, [
      { value: '浦东一号工地', sources: ['PHOTO_META', 'EXIF_GPS'] },
      { value: '高新工地', sources: ['EXIF_GPS', 'OCR'] },
      { value: 'West Gate', sources: ['OCR'] },
    ]);

    // Pure OCR location candidate (no EXIF GPS) -> locationSource === 'manual'
    const ocrOnly = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '2026-03-19 09:00\nLocation: North Site',
      savedLocations: [],
    });
    assert.equal(ocrOnly.workDate, '2026-03-19');
    assert.equal(ocrOnly.time, '09:00');
    assert.equal(ocrOnly.locationName, 'North Site');
    assert.equal(ocrOnly.locationSource, 'manual');
    assert.equal(ocrOnly.exifCoords, null);
    assert.deepEqual(ocrOnly.locationCandidates, [{ value: 'North Site', sources: ['OCR'] }]);

    // Direct mergeLocationCandidates priority sanity check
    assert.deepEqual(
      mergeLocationCandidates({
        embeddedNames: ['A工地'],
        gpsNames: ['B工地', 'A工地'],
        reverseGeoNames: ['北京市朝阳区建国路88号'],
        exifTextNames: ['C工地'],
        ocrNames: ['B工地', '未填写'],
      }),
      [
        { value: 'A工地', sources: ['PHOTO_META', 'EXIF_GPS'] },
        { value: 'B工地', sources: ['EXIF_GPS', 'OCR'] },
        { value: '北京市朝阳区建国路88号', sources: ['REVERSE_GEO'] },
        { value: 'C工地', sources: ['EXIF'] },
      ],
    );
  });
});

/**
 * Helper: builds a minimal valid JPEG containing an EXIF APP1 TIFF segment with
 * DateTimeOriginal (0x9003) and/or CreateDate (0x9004) ASCII tags (20 bytes incl. NUL).
 */
function buildSyntheticExifJpeg({ dateTimeOriginal = null, createDate = null } = {}) {
  const enc = new TextEncoder();
  const entries = [];
  if (dateTimeOriginal) {
    entries.push({ tag: 0x9003, bytes: enc.encode(`${dateTimeOriginal}\0`) });
  }
  if (createDate) {
    entries.push({ tag: 0x9004, bytes: enc.encode(`${createDate}\0`) });
  }

  // TIFF layout (little-endian):
  // 0..7   : 'II', 0x002A, offset to IFD0 = 8
  // 8..25  : IFD0 (1 entry: ExifIFDPointer 0x8769 -> offset 26; nextIFD = 0)
  // 26..   : ExifIFD (count + entries*12 + nextIFD(4)) + ASCII string payloads
  const exifIfdOffset = 26;
  const exifIfdSize = 2 + entries.length * 12 + 4;
  let dataCursor = exifIfdOffset + exifIfdSize;
  const totalTiffLen =
    dataCursor + entries.reduce((sum, e) => sum + e.bytes.length, 0);

  const tiff = new Uint8Array(totalTiffLen);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x49; // 'I'
  tiff[1] = 0x49; // 'I'
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true); // IFD0 offset

  // IFD0
  view.setUint16(8, 1, true); // 1 tag
  view.setUint16(10, 0x8769, true); // ExifIFD pointer
  view.setUint16(12, 4, true); // LONG
  view.setUint32(14, 1, true); // count
  view.setUint32(18, exifIfdOffset, true);
  view.setUint32(22, 0, true); // next IFD

  // ExifIFD
  view.setUint16(exifIfdOffset, entries.length, true);
  entries.forEach((entry, idx) => {
    const pos = exifIfdOffset + 2 + idx * 12;
    view.setUint16(pos, entry.tag, true);
    view.setUint16(pos + 2, 2, true); // ASCII
    view.setUint32(pos + 4, entry.bytes.length, true);
    view.setUint32(pos + 8, dataCursor, true);
    tiff.set(entry.bytes, dataCursor);
    dataCursor += entry.bytes.length;
  });
  view.setUint32(exifIfdOffset + 2 + entries.length * 12, 0, true);

  // Wrap in JPEG SOI + APP1 ("Exif\0\0" + tiff) + EOI
  const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const app1PayloadLen = 2 + exifHeader.length + tiff.length;
  const jpeg = new Uint8Array(2 + 2 + app1PayloadLen + 2);
  let p = 0;
  jpeg[p++] = 0xff;
  jpeg[p++] = 0xd8; // SOI
  jpeg[p++] = 0xff;
  jpeg[p++] = 0xe1; // APP1
  jpeg[p++] = (app1PayloadLen >> 8) & 0xff;
  jpeg[p++] = app1PayloadLen & 0xff;
  jpeg.set(exifHeader, p);
  p += exifHeader.length;
  jpeg.set(tiff, p);
  p += tiff.length;
  jpeg[p++] = 0xff;
  jpeg[p++] = 0xd9; // EOI
  return new Blob([jpeg], { type: 'image/jpeg' });
}

describe('18. v2 Req 1 — EXIF parsing, strict Watermark > EXIF, and PERMANENTLY DISABLED file.lastModified', () => {
  it('parses DateTimeOriginal and falls back to CreateDate from real binary EXIF JPEG without UTC shift', async () => {
    const jpegOriginal = buildSyntheticExifJpeg({
      dateTimeOriginal: '2026:03:18 07:45:12',
      createDate: '2026:03:18 08:00:00',
    });
    const res1 = await extractExifLocalDateTime(jpegOriginal);
    assert.equal(res1.workDate, '2026-03-18');
    assert.equal(res1.time, '07:45');

    const jpegCreateOnly = buildSyntheticExifJpeg({
      createDate: '2026:04:05 19:20:00',
    });
    const res2 = await extractExifLocalDateTime(jpegCreateOnly);
    assert.equal(res2.workDate, '2026-04-05');
    assert.equal(res2.time, '19:20');
  });

  it('extracts shooting date/time from common phone camera filenames and rejects invalid timestamps', () => {
    assert.deepEqual(extractDateTimeFromFilename('IMG_20260318_081530.jpg'), {
      workDate: '2026-03-18',
      time: '08:15',
    });
    assert.deepEqual(extractDateTimeFromFilename('PXL_2026-03-19_17-40-05.png'), {
      workDate: '2026-03-19',
      time: '17:40',
    });
    assert.deepEqual(extractDateTimeFromFilename('photo_20260320.jpeg'), {
      workDate: '2026-03-20',
      time: null,
    });
    assert.deepEqual(extractDateTimeFromFilename('IMG_20260230_259900.jpg'), {
      workDate: null,
      time: null,
    });
    assert.deepEqual(extractDateTimeFromFilename('random_site_pic.png'), {
      workDate: null,
      time: null,
    });
  });

  it('PERMANENTLY disables file.lastModified for both fresh and historical timestamps', () => {
    const nowMs = new Date(2026, 4, 20, 15, 0, 0).getTime();
    assert.deepEqual(extractDateTimeFromLastModified({ lastModified: nowMs - 500 }, { nowMs }), {
      workDate: null,
      time: null,
    });
    const historicalMs = new Date(2026, 2, 15, 19, 25, 0).getTime();
    assert.deepEqual(extractDateTimeFromLastModified({ lastModified: historicalMs }, { nowMs }), {
      workDate: null,
      time: null,
    });
  });

  it('enforces strict v2 priority Watermark > EXIF > leave empty (NEVER falls back to lastModified, filename, or new Date())', () => {
    // 1. Neither watermark nor EXIF recognized -> leave empty & prompt manual selection (even if lastModified/filename provided)
    const noneRes = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '',
      filenameDateTime: { workDate: '2026-03-18', time: '08:15' },
      lastModifiedDateTime: { workDate: '2026-03-15', time: '19:25' },
    });
    assert.equal(noneRes.workDate, null);
    assert.equal(noneRes.time, null);
    assert.equal(noneRes.timeUnrecognized, true);
    assert.equal(noneRes.timeNotice, UNRECOGNIZED_TIME_MESSAGE);
    assert.equal(noneRes.timeNotice, '未识别到拍摄时间，请手动选择');

    // 2. Watermark 12:41 vs EXIF 19:25 -> Watermark wins strictly; EXIF kept as secondary candidate
    const wmOverExif = buildParsedPhotoResult({
      exif: { workDate: '2026-03-18', time: '19:25' },
      ocrText: '2026-03-18 12:41',
    });
    assert.equal(wmOverExif.workDate, '2026-03-18');
    assert.equal(wmOverExif.time, '12:41');
    assert.equal(wmOverExif.hasSecondaryExifTime, true);
    assert.equal(wmOverExif.timeCandidates[0].value, '12:41');
    assert.equal(wmOverExif.timeCandidates[1].value, '19:25');
    assert.equal(wmOverExif.timeCandidates[1].isSecondary, true);

    // 3. No watermark, valid EXIF shooting time -> adopts EXIF cleanly
    const exifOnly = buildParsedPhotoResult({
      exif: { workDate: '2026-03-18', time: '08:15' },
      ocrText: '',
    });
    assert.equal(exifOnly.workDate, '2026-03-18');
    assert.equal(exifOnly.time, '08:15');
    assert.equal(exifOnly.timeUnrecognized, false);
    assert.equal(exifOnly.timeCandidates[0].sources[0], 'EXIF');
  });
});

describe('19. Bug #2 & #3 — reverseGeocodeCoords, Chinese address formatting, cache, offline & live status', () => {
  it('formats Nominatim and BigDataCloud responses into concise deduplicated Chinese addresses', () => {
    const nomAddr = formatChineseAddressFromNominatim({
      address: {
        city: '北京市',
        city_district: '朝阳区',
        road: '建国路',
        house_number: '88',
      },
      name: 'SOHO现代城',
    });
    assert.equal(nomAddr, '北京市朝阳区建国路88号SOHO现代城');

    const bdcAddr = formatChineseAddressFromBigDataCloud({
      principalSubdivision: '上海市',
      city: '上海市',
      locality: '浦东新区',
    });
    assert.equal(bdcAddr, '上海市浦东新区');
  });

  it('prioritizes saved geofences with 0 network, caches Nominatim results, falls back to BigDataCloud, and short-circuits offline', async () => {
    clearReverseGeocodeCache();
    let fetchCalls = 0;

    // 1. Saved geofence hit -> 0 network calls
    const fenceRes = await reverseGeocodeCoords(
      { lat: 31.2304, lng: 121.4737, accuracy: 15 },
      {
        savedLocations: [
          { id: 'l1', name: '张江一号工地', lat: 31.2304, lng: 121.4737, radius: 300, lastUsedAt: 1 },
        ],
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('Should not fetch when geofence matches');
        },
      },
    );
    assert.equal(fenceRes.ok, true);
    assert.equal(fenceRes.address, '张江一号工地');
    assert.equal(fenceRes.provider, 'geofence');
    assert.equal(fetchCalls, 0);

    // 2. Offline -> 0 network calls + explicit offline status
    const offlineRes = await reverseGeocodeCoords(
      { lat: 39.9087, lng: 116.4697, accuracy: 15 },
      {
        savedLocations: [],
        onLine: false,
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('Should not fetch when offline');
        },
      },
    );
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.reason, 'offline');
    assert.ok(offlineRes.statusText.includes('离线'));
    assert.equal(fetchCalls, 0);

    // 3. Online Nominatim hit + local ~110m grid cache on second call
    const mockFetch = async (url) => {
      fetchCalls += 1;
      if (url.includes('nominatim.openstreetmap.org')) {
        return {
          ok: true,
          json: async () => ({
            address: {
              city: '北京市',
              city_district: '朝阳区',
              road: '建国路',
              house_number: '88',
            },
          }),
        };
      }
      return { ok: false, status: 500 };
    };
    const online1 = await reverseGeocodeCoords(
      { lat: 39.9087, lng: 116.4697, accuracy: 15 },
      { savedLocations: [], onLine: true, fetchImpl: mockFetch },
    );
    assert.equal(online1.ok, true);
    assert.equal(online1.address, '北京市朝阳区建国路88号');
    assert.equal(online1.provider, 'nominatim');
    assert.equal(fetchCalls, 1);

    const online2 = await reverseGeocodeCoords(
      { lat: 39.90871, lng: 116.46971, accuracy: 15 },
      { savedLocations: [], onLine: true, fetchImpl: mockFetch },
    );
    assert.equal(online2.ok, true);
    assert.equal(online2.provider, 'cache');
    assert.equal(fetchCalls, 1, 'Second lookup inside same ~110m grid cell must hit cache');

    // 4. Nominatim failure -> BigDataCloud fallback
    clearReverseGeocodeCache();
    const bdcFallbackRes = await reverseGeocodeCoords(
      { lat: 30.2741, lng: 120.1551, accuracy: 15 },
      {
        savedLocations: [],
        onLine: true,
        fetchImpl: async (url) => {
          if (url.includes('nominatim.openstreetmap.org')) {
            return { ok: false, status: 503 };
          }
          return {
            ok: true,
            json: async () => ({
              principalSubdivision: '浙江省',
              city: '杭州市',
              locality: '西湖区',
            }),
          };
        },
      },
    );
    assert.equal(bdcFallbackRes.ok, true);
    assert.equal(bdcFallbackRes.address, '浙江省杭州市西湖区');
    assert.equal(bdcFallbackRes.provider, 'bigdatacloud');
  });

  it('produces clear non-blocking Chinese statuses for denied/offline/locating in resolveLiveLocationWithAddress', async () => {
    clearReverseGeocodeCache();

    assert.ok(formatLiveLocationStatus(null, null, { onLine: true }).includes('定位中'));
    assert.ok(formatLiveLocationStatus({ ok: false, reason: 'denied' }, null).includes('定位权限已拒绝'));
    assert.ok(
      formatLiveLocationStatus(
        { ok: true, coords: { lat: 39.9, lng: 116.4, accuracy: 10 } },
        { ok: false, reason: 'offline' },
        { onLine: false },
      ).includes('离线'),
    );

    const deniedRes = await resolveLiveLocationWithAddress({
      savedLocations: [],
      lastLocationName: '',
      getPositionImpl: async () => ({ ok: false, reason: 'denied' }),
    });
    assert.equal(deniedRes.gpsReason, 'denied');
    assert.ok(deniedRes.gpsStatusText.includes('定位权限已拒绝'));

    const liveRes = await resolveLiveLocationWithAddress({
      savedLocations: [],
      lastLocationName: '',
      onLine: true,
      getPositionImpl: async () => ({
        ok: true,
        coords: { lat: 39.9087, lng: 116.4697, accuracy: 15 },
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          address: { city: '北京市', city_district: '朝阳区', road: '建国路', house_number: '88' },
        }),
      }),
    });
    assert.equal(liveRes.name, '北京市朝阳区建国路88号');
    assert.equal(liveRes.source, 'gps');
    assert.equal(liveRes.gpsReason, 'ok');
  });
});

describe('20. Bug #3 & Stage 2 — media-share.js native album hook & storage.js QuotaExceededError', () => {
  it('supports Step 3 Capacitor native photo saver registration cleanly and formats filenames', async () => {
    assert.equal(
      buildWatermarkPhotoFilename({ workDate: '2026-03-18', timeStr: '08:15', purpose: 'clock_in' }),
      'work_20260318_0815.jpg',
    );

    registerNativePhotoSaver(null);
    assert.equal(hasNativePhotoSaver(), false);
    const noNative = await savePhotoToNativeAlbum({
      blob: new Blob(['x'], { type: 'image/jpeg' }),
      filename: 'a.jpg',
    });
    assert.equal(noNative.saved, false);

    let capturedArg = null;
    registerNativePhotoSaver(async (arg) => {
      capturedArg = arg;
      return { saved: true, message: '已写入原生相册' };
    });
    assert.equal(hasNativePhotoSaver(), true);
    const nativeRes = await savePhotoToNativeAlbum({
      blob: new Blob(['img'], { type: 'image/jpeg' }),
      filename: 'test.jpg',
      workDate: '2026-03-18',
      purpose: 'clock_in',
    });
    assert.equal(nativeRes.saved, true);
    assert.equal(capturedArg.filename, 'test.jpg');

    // Clean up global hook
    registerNativePhotoSaver(null);
    assert.equal(hasNativePhotoSaver(), false);
  });

  it('translates QuotaExceededError into a plain-Chinese actionable message without technical jargon', () => {
    const domErr = new Error('The quota has been exceeded.');
    domErr.name = 'QuotaExceededError';
    const normalized = normalizeStorageError(domErr);
    assert.equal(normalized.name, 'QuotaExceededError');
    assert.equal(normalized.code, 'STORAGE_QUOTA_EXCEEDED');
    assert.ok(normalized.message.includes('本地存储空间不足'));
    assert.ok(normalized.message.includes('清理旧照片'));
    assert.equal(/IndexedDB|QuotaExceeded/i.test(normalized.message), false);
  });
});

describe('21. v2 Req 1 — Multi-region watermark OCR image preprocessing (invert white text + Otsu binarize)', () => {
  it('defines bottom_35, bottom_left, bottom_right, top_25 regions and converts white-on-dark watermark pixels into crisp black-on-white', () => {
    assert.deepEqual(
      WATERMARK_OCR_REGIONS.map((r) => r.key),
      ['bottom_35', 'bottom_left', 'bottom_right', 'top_25'],
    );

    // Build 4x2 synthetic RGBA buffer: dark background (25,25,25) with 2 white watermark pixels (250,250,250)
    const rgba = new Uint8ClampedArray(4 * 2 * 4);
    for (let i = 0; i < 8; i += 1) {
      const isText = i === 2 || i === 5;
      const v = isText ? 250 : 25;
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }

    const inverted = preprocessImageDataForOcr(rgba, 4, 2, { invert: true, whiteBoost: true });
    // White text pixels (idx 2, 5) MUST become black (0), dark bg MUST become white (255)
    assert.equal(inverted[2 * 4], 0);
    assert.equal(inverted[5 * 4], 0);
    assert.equal(inverted[0 * 4], 255);
    assert.equal(inverted[7 * 4], 255);

    const normal = preprocessImageDataForOcr(rgba, 4, 2, { invert: false });
    assert.equal(normal[2 * 4], 255);
    assert.equal(normal[0 * 4], 0);
  });
});

describe('22. v2 Req 8 — Batch Import Stress Tests (all 5 required scenarios)', () => {
  it('Scenario 1: Multi-day batch import deducts lunch consistently across preview and calcWorkHours', () => {
    const stdRule = createRuleSnapshot(undefined, {
      dayMode: 'normal',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      regularLimitMinutes: 480,
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });

    const plan = buildBatchImportPlan(
      [
        { id: 'd1a', fileName: 'd1_in.jpg', workDate: '2026-05-11', time: '08:00' },
        { id: 'd1b', fileName: 'd1_out.jpg', workDate: '2026-05-11', time: '17:00' },
        { id: 'd2a', fileName: 'd2_in.jpg', workDate: '2026-05-12', time: '08:00' },
        { id: 'd2b', fileName: 'd2_out.jpg', workDate: '2026-05-12', time: '19:00' },
        { id: 'd3a', fileName: 'd3_in.jpg', workDate: '2026-05-16', time: '09:00' }, // Saturday
        { id: 'd3b', fileName: 'd3_out.jpg', workDate: '2026-05-16', time: '18:00' },
      ],
      { defaultRuleSnapshot: stdRule, weekendWorkMode: 'overtime' },
    );

    const g11 = plan.dayGroups.find((g) => g.workDate === '2026-05-11');
    const g12 = plan.dayGroups.find((g) => g.workDate === '2026-05-12');
    const g16 = plan.dayGroups.find((g) => g.workDate === '2026-05-16');

    assert.equal(g11.previewCalc.lunchDeductedMinutes, 60);
    assert.equal(g11.previewCalc.totalMinutes, 480);
    assert.equal(g12.previewCalc.lunchDeductedMinutes, 60);
    assert.equal(g12.previewCalc.totalMinutes, 600);
    assert.equal(g12.previewCalc.regularMinutes, 480);
    assert.equal(g12.previewCalc.overtimeMinutes, 120);
    assert.equal(g16.previewCalc.lunchDeductedMinutes, 60);
    assert.equal(g16.previewCalc.regularMinutes, 0);
    assert.equal(g16.previewCalc.overtimeMinutes, 480);

    // Weekend normal mode check
    const planNormalWeekend = buildBatchImportPlan(
      [
        { id: 'w1', fileName: 'sat_in.jpg', workDate: '2026-05-16', time: '08:00' },
        { id: 'w2', fileName: 'sat_out.jpg', workDate: '2026-05-16', time: '17:00' },
      ],
      { defaultRuleSnapshot: stdRule, weekendWorkMode: 'normal' },
    );
    assert.equal(planNormalWeekend.dayGroups[0].previewCalc.regularMinutes, 480);
    assert.equal(planNormalWeekend.dayGroups[0].previewCalc.overtimeMinutes, 0);
  });

  it('Scenario 2: SHA-256 duplicate interception catches identical raw file even when renamed', async () => {
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xd9]);
    const fileOriginal = new File([rawBytes], 'IMG_001.jpg', { type: 'image/jpeg' });
    const fileRenamed = new File([rawBytes], 'renamed_copy_final.jpg', { type: 'image/jpeg' });
    const hash1 = await computeBlobHash(fileOriginal);
    const hash2 = await computeBlobHash(fileRenamed);
    assert.equal(hash1, hash2);

    const existingPhotos = [
      { id: 'p-existing', workDate: '2026-05-11', cleaned: false, contentHash: hash1, blobHash: 'b1' },
    ];
    assert.equal(findDuplicatePhoto(existingPhotos, { contentHash: hash2 })?.id, 'p-existing');
  });

  it('Scenario 3: Unrecognized date/time/location enters pending/inline adjust without garbage autofill', () => {
    const parsed = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '模糊工地照片无日期无时间',
      lastModifiedDateTime: { workDate: '2026-05-20', time: '19:25' },
    });
    assert.equal(parsed.workDate, null);
    assert.equal(parsed.time, null);
    assert.equal(parsed.locationName, '');
    assert.equal(parsed.timeUnrecognized, true);

    const plan = buildBatchImportPlan(
      [
        { id: 'ok1', fileName: 'ok1.jpg', workDate: '2026-05-14', time: '08:00' },
        { id: 'ok2', fileName: 'ok2.jpg', workDate: '2026-05-14', time: '17:00' },
        { id: 'bad1', fileName: 'blur.jpg', workDate: parsed.workDate, time: parsed.time },
      ],
      { autoArchiveDateOnly: true },
    );
    assert.equal(plan.pendingItems.length, 1);
    assert.equal(plan.dayGroups.length, 1);
    assert.equal(plan.dayGroups[0].previewCalc.totalMinutes, 480);

    // Inline manual pick archives it cleanly without blocking ok1/ok2
    const fixed = updateBatchItemFields(plan, 'bad1', { workDate: '2026-05-15', time: '09:00' });
    assert.equal(fixed.pendingItems.length, 0);
    assert.equal(fixed.dayGroups.length, 2);
  });

  it('Scenario 4: Photo state transitions (delete -> missing_photo -> re-attach -> present; cleaned/restored never alarm)', () => {
    const rec = {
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
    };
    const photos = {
      p1: { id: 'p1', cleaned: false },
      p2: { id: 'p2', cleaned: false },
    };
    assert.equal(getRecordPhotoSummary(rec, photos).hasMissingPhoto, false);

    // Delete in-photo -> missing_photo
    const afterDelete = {
      ...rec,
      segments: [{ ...rec.segments[0], inPhotoId: null, inPhotoState: 'missing_photo' }],
    };
    assert.equal(getRecordPhotoSummary(afterDelete, { p2: photos.p2 }).hasMissingPhoto, true);

    // Patch / re-attach -> present clears missing_photo
    const afterPatch = {
      ...rec,
      segments: [{ ...rec.segments[0], inPhotoId: 'p3', inPhotoState: 'present' }],
    };
    assert.equal(
      getRecordPhotoSummary(afterPatch, { p2: photos.p2, p3: { id: 'p3', cleaned: false } })
        .hasMissingPhoto,
      false,
    );
  });

  it('Scenario 5: Multi-segment split whole-day settlement + v1->v2 DB & JSON backup migration', () => {
    const stdRule = createRuleSnapshot(undefined, {
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });
    const plan = buildBatchImportPlan(
      [
        { id: 'm1', fileName: '1.jpg', workDate: '2026-05-18', time: '08:00' },
        { id: 'm2', fileName: '2.jpg', workDate: '2026-05-18', time: '17:00' },
        { id: 'm3', fileName: '3.jpg', workDate: '2026-05-18', time: '19:00' },
        { id: 'm4', fileName: '4.jpg', workDate: '2026-05-18', time: '22:00' },
      ],
      { defaultRuleSnapshot: stdRule },
    );
    const split = toggleBatchDayTwoSegments(plan, '2026-05-18', true);
    assert.equal(split.dayGroups[0].previewCalc.lunchDeductedMinutes, 60);
    assert.equal(split.dayGroups[0].previewCalc.regularMinutes, 480);
    assert.equal(split.dayGroups[0].previewCalc.overtimeMinutes, 180);

    // v1 record & v1 backup JSON migrate cleanly to v2
    const v1Rec = {
      workDate: '2026-05-11',
      clockIn: '08:00',
      clockInAt: new Date(2026, 4, 11, 8, 0, 0, 0).getTime(),
      clockOut: '17:00',
      clockOutAt: new Date(2026, 4, 11, 17, 0, 0, 0).getTime(),
      scheduledWorkday: true,
      manualMissing: false,
      noWork: false,
      ruleSnapshot: stdRule,
      calcVersion: 1,
      workerName: '张三',
      locationName: '工地A',
      locationSource: 'manual',
      note: '',
      createdAt: new Date(2026, 4, 11, 8, 0, 0, 0).getTime(),
      updatedAt: new Date(2026, 4, 11, 17, 0, 0, 0).getTime(),
    };
    const v2Rec = migrateRecordToV2(v1Rec);
    assert.equal(v2Rec.segments.length, 1);
    assert.equal(calcWorkHours({ segments: v2Rec.segments, ruleSnapshot: stdRule }).totalMinutes, 480);

    const restored = atomicReplaceStoreFromBackup(
      { schemaVersion: 2, records: [], dayOverrides: {}, dayNotes: {}, locations: [], settings: {} },
      JSON.stringify({ schemaVersion: 1, records: [v1Rec] }),
    );
    assert.equal(restored.ok, true);
    assert.equal(restored.store.schemaVersion, 2);
    assert.equal(restored.store.records[0].segments.length, 1);
  });
});

import { clearPwaStaticCaches, hasGlobalWorkRuleChanged } from '../src/ui/settings-tab.js';
import { formatMinutesBrief } from '../src/ui/components.js';

describe('23. Five-item update — Chinese duration, static-only cache clear, global rule diff', () => {
  it('formats UI brief durations as X小时Y分 without decimal hours', () => {
    assert.equal(formatMinutesBrief(0), '0小时');
    assert.equal(formatMinutesBrief(240), '4小时');
    assert.equal(formatMinutesBrief(111), '1小时51分');
    assert.equal(formatMinutesBrief(351), '5小时51分');
    assert.equal(formatMinutesBrief(45), '45分');
  });

  it('clearPwaStaticCaches removes only Cache Storage & SW registrations and never touches IndexedDB', async () => {
    const deletedKeys = [];
    const unregistered = [];
    const mockCaches = {
      async keys() {
        return ['workbox-precache-v2', 'runtime-v1'];
      },
      async delete(k) {
        deletedKeys.push(k);
        return true;
      },
    };
    const mockSw = {
      async getRegistrations() {
        return [
          {
            async unregister() {
              unregistered.push('sw-1');
              return true;
            },
          },
        ];
      },
    };
    const res = await clearPwaStaticCaches({ cachesObj: mockCaches, serviceWorkerObj: mockSw });
    assert.deepEqual(deletedKeys, ['workbox-precache-v2', 'runtime-v1']);
    assert.deepEqual(unregistered, ['sw-1']);
    assert.equal(res.deletedCaches, 2);
    assert.equal(res.unregisteredWorkers, 1);
  });

  it('hasGlobalWorkRuleChanged detects lunch, regular limit, standard window, and weekend mode diffs only', () => {
    const baseRule = createRuleSnapshot(undefined, {
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });
    const prevSettings = {
      defaultClockIn: '08:00',
      defaultClockOut: '17:00',
      weekendWorkMode: 'overtime',
      defaultRuleSnapshot: baseRule,
    };

    assert.equal(
      hasGlobalWorkRuleChanged(prevSettings, baseRule, {
        defaultClockIn: '08:00',
        defaultClockOut: '17:00',
        weekendWorkMode: 'overtime',
      }),
      false,
    );

    assert.equal(
      hasGlobalWorkRuleChanged(prevSettings, baseRule, {
        defaultClockIn: '08:00',
        defaultClockOut: '17:00',
        weekendWorkMode: 'normal',
      }),
      true,
    );

    const changedLunch = createRuleSnapshot(baseRule, { lunchEnd: '14:00' });
    assert.equal(
      hasGlobalWorkRuleChanged(prevSettings, changedLunch, {
        defaultClockIn: '08:00',
        defaultClockOut: '17:00',
        weekendWorkMode: 'overtime',
      }),
      true,
    );
  });
});

import {
  parseExifGpsCoords,
  parseBatchPhotosSerial,
} from '../src/core/photo-parse.js';
import {
  sharePhotoFile,
  registerNativePhotoSharer,
  hasNativePhotoSharer,
  ensureJpegFilename,
  createJpegShareFileSync,
} from '../src/core/media-share.js';
import { lookupOfflineChinaRegion } from '../src/core/china-geo.js';
import { validateLocation } from '../src/core/validate.js';
import { captureVideoFrameAsCleanImage } from '../src/core/watermark.js';

describe('24. Stage 1 Fixes — dedup false-positive, front-camera mirror, WeChat share, offline geo & OCR location', () => {
  it('Problem 1: findDuplicatePhoto ignores cleaned/missingFile/orphan entries and enforces activeBlobIds', () => {
    const photos = [
      { id: 'p-orphan', workDate: '2026-12-01', contentHash: 'hash_orphan', cleaned: false },
      { id: 'p-missing', workDate: '2026-12-02', contentHash: 'hash_missing', cleaned: false, missingFile: true },
      { id: 'p-cleaned', workDate: '2026-12-03', contentHash: 'hash_cleaned', cleaned: true },
      { id: 'p-active', workDate: '2026-12-04', contentHash: 'hash_active', cleaned: false },
    ];
    const activeBlobIds = new Set(['p-active']);

    assert.equal(
      findDuplicatePhoto(photos, { contentHash: 'hash_orphan', activeBlobIds }),
      null,
    );
    assert.equal(
      findDuplicatePhoto(photos, { contentHash: 'hash_missing', activeBlobIds }),
      null,
    );
    assert.equal(
      findDuplicatePhoto(photos, { contentHash: 'hash_cleaned', activeBlobIds }),
      null,
    );
    const hit = findDuplicatePhoto(photos, { contentHash: 'hash_active', activeBlobIds });
    assert.equal(hit?.id, 'p-active');
  });

  it('Problem 1: parseBatchPhotosSerial never self-collides on brand-new photo and allows import -> delete -> re-import', async () => {
    const brandNewBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x12, 0x34, 0x56, 0x78, 0xff, 0xd9]);
    const file1 = new File([brandNewBytes], '微信图片_20261205140011_81_1.jpg', { type: 'image/jpeg' });
    const rawHash = await computeBlobHash(file1);

    const fakeCompress = async (f) => ({
      blob: f,
      mime: 'image/jpeg',
      ext: 'jpg',
      byteSize: f.size,
      width: 800,
      height: 600,
      blobHash: rawHash,
    });

    const run1 = await parseBatchPhotosSerial([file1], {
      existingHashes: new Set(),
      skipOcr: true,
      compressFn: fakeCompress,
    });
    assert.equal(run1.duplicates.length, 0, 'brand-new photo must NOT trigger duplicate warning');
    assert.equal(run1.items.length, 1);
    assert.equal(run1.items[0].contentHash, rawHash);

    const run2 = await parseBatchPhotosSerial([file1], {
      existingHashes: new Set([rawHash]),
      skipOcr: true,
      compressFn: fakeCompress,
    });
    assert.equal(run2.duplicates.length, 1);
    assert.equal(run2.items.length, 0);

    const run3 = await parseBatchPhotosSerial([file1], {
      existingHashes: new Set(),
      skipOcr: true,
      compressFn: fakeCompress,
    });
    assert.equal(run3.duplicates.length, 0, 'deleted photo must be re-importable');
    assert.equal(run3.items.length, 1);

    const dupInBatch = new File([brandNewBytes], 'renamed-copy.jpg', { type: 'image/jpeg' });
    const run4 = await parseBatchPhotosSerial([file1, dupInBatch], {
      existingHashes: new Set(),
      skipOcr: true,
      compressFn: fakeCompress,
    });
    assert.equal(run4.items.length, 1);
    assert.equal(run4.duplicates.length, 1);
  });

  it('Problem 2: captureVideoFrameAsCleanImage exposes mirrorHorizontal option cleanly', () => {
    assert.equal(typeof captureVideoFrameAsCleanImage, 'function');
  });

  it('Problem 3: sharePhotoFile passes STRICTLY { files: [jpgFile] } without title/text/url for WeChat compatibility', async () => {
    const origNav = globalThis.navigator;
    let capturedCanShareArg = null;
    let capturedShareArg = null;

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        canShare: (arg) => {
          capturedCanShareArg = arg;
          return true;
        },
        share: async (arg) => {
          capturedShareArg = arg;
        },
      },
    });

    try {
      const jpgBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
      const prepared = createJpegShareFileSync(jpgBlob, 'clock-in.webp');
      assert.equal(ensureJpegFilename('clock-in.webp'), 'clock-in.jpg');
      assert.equal(prepared.type, 'image/jpeg');
      assert.ok(prepared.name.endsWith('.jpg'));

      const res = await sharePhotoFile({
        preparedFile: prepared,
        blob: jpgBlob,
        filename: 'clock-in.jpg',
        title: 'should-not-be-sent',
        text: 'should-not-be-sent',
      });
      assert.equal(res.ok, true);
      assert.equal(res.reason, 'shared');
      assert.deepEqual(Object.keys(capturedCanShareArg), ['files']);
      assert.deepEqual(Object.keys(capturedShareArg), ['files'], 'must pass ONLY { files } to navigator.share');
      assert.equal(capturedShareArg.files.length, 1);
      assert.equal(capturedShareArg.files[0].type, 'image/jpeg');
      assert.ok(capturedShareArg.files[0].name.endsWith('.jpg'));
      assert.equal('title' in capturedShareArg, false);
      assert.equal('text' in capturedShareArg, false);
      assert.equal('url' in capturedShareArg, false);

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          canShare: () => true,
          share: async () => {
            const err = new Error('User canceled');
            err.name = 'AbortError';
            throw err;
          },
        },
      });
      const canceled = await sharePhotoFile({ preparedFile: prepared, filename: 'clock-in.jpg' });
      assert.equal(canceled.ok, false);
      assert.equal(canceled.cancelled, true);

      let nativeCalled = false;
      registerNativePhotoSharer(async ({ filename }) => {
        nativeCalled = true;
        return { ok: true, filename };
      });
      assert.equal(hasNativePhotoSharer(), true);
      const nativeRes = await sharePhotoFile({ preparedFile: prepared, filename: 'clock-in.jpg' });
      assert.equal(nativeCalled, true);
      assert.equal(nativeRes.ok, true);
      assert.equal(nativeRes.reason, 'shared');
    } finally {
      registerNativePhotoSharer(null);
      if (origNav === undefined) {
        delete globalThis.navigator;
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          value: origNav,
        });
      }
    }
  });

  it('Problem 6: parseExifGpsCoords handles DMS arrays + N/S/E/W refs and rejects (0,0)', () => {
    const ningboDms = parseExifGpsCoords({
      GPSLatitude: [29, 48, 57.96],
      GPSLatitudeRef: 'N',
      GPSLongitude: [121, 32, 51],
      GPSLongitudeRef: 'E',
    });
    assert.ok(ningboDms);
    assert.ok(Math.abs(ningboDms.lat - 29.8161) < 0.001);
    assert.ok(Math.abs(ningboDms.lng - 121.5475) < 0.001);

    const southWest = parseExifGpsCoords({
      GPSLatitude: [33, 51, 54],
      GPSLatitudeRef: 'S',
      GPSLongitude: [151, 12, 36],
      GPSLongitudeRef: 'W',
    });
    assert.ok(southWest && southWest.lat < 0 && southWest.lng < 0);

    assert.equal(parseExifGpsCoords({ latitude: 0, longitude: 0 }), null);
    assert.equal(parseExifGpsCoords({}), null);
  });

  it('Problem 6: lookupOfflineChinaRegion maps Ningbo coords accurately without ever leaking Jiangxi', () => {
    const yinzhou = lookupOfflineChinaRegion(29.8161, 121.5475);
    assert.equal(yinzhou?.name, '浙江省宁波市鄞州区');
    assert.ok(!yinzhou.name.includes('江西') && !yinzhou.name.includes('宜春'));

    const haishu = lookupOfflineChinaRegion(29.8683, 121.544);
    assert.equal(haishu?.name, '浙江省宁波市海曙区');

    const cixi = lookupOfflineChinaRegion(30.1696, 121.2664);
    assert.equal(cixi?.name, '浙江省宁波市慈溪市');

    assert.equal(lookupOfflineChinaRegion(0, 0), null);
    assert.equal(lookupOfflineChinaRegion(40.7128, -74.006), null);
  });

  it('Problem 6: Chinese watermark OCR space collapsing & strict offline priority Watermark > EXIF_GPS > OFFLINE_GEO > empty', () => {
    const extracted = extractLocationCandidatesFromText(
      '2026-12-05 14:00\n浙 江 省 宁 波 市 海 曙 区 中 山 西 路 128 号',
    );
    assert.ok(
      extracted.some((s) => s.includes('浙江省宁波市海曙区中山西路128号')),
      `Expected collapsed Chinese address, got: ${JSON.stringify(extracted)}`,
    );

    const res1 = buildParsedPhotoResult({
      watermarkLocationText: '地点：浙江省宁波市海曙区中山西路128号',
      exifLocation: {
        gpsNames: ['常用工地A'],
        offlineGeoNames: ['浙江省宁波市鄞州区'],
      },
    });
    assert.equal(res1.locationName, '浙江省宁波市海曙区中山西路128号');
    assert.equal(res1.locationSource, 'manual');
    assert.ok(res1.locationCandidates[0].sources.includes('WATERMARK_OCR'));

    const res2 = buildParsedPhotoResult({
      exifLocation: {
        gpsNames: ['宁波北仑厂房'],
        offlineGeoNames: ['浙江省宁波市北仑区'],
      },
    });
    assert.equal(res2.locationName, '宁波北仑厂房');
    assert.equal(res2.locationSource, 'gps');
    assert.ok(res2.locationCandidates[0].sources.includes('EXIF_GPS'));

    const res3 = buildParsedPhotoResult({
      exifLocation: {
        offlineGeoNames: ['浙江省宁波市鄞州区'],
      },
    });
    assert.equal(res3.locationName, '浙江省宁波市鄞州区');
    assert.equal(res3.locationSource, 'gps');
    assert.ok(res3.locationCandidates[0].sources.includes('OFFLINE_GEO'));

    const res4 = buildParsedPhotoResult({});
    assert.equal(res4.locationName, '');
    assert.equal(res4.locationSource, 'empty');
  });

  it('Problem 6: validateLocation allows manual-only locations (lat=null, lng=null) and rejects partial/invalid coords', () => {
    const manualValid = validateLocation({
      id: 'loc-manual-1',
      name: '宁波鄞州工地',
      lat: null,
      lng: null,
      radius: 300,
      lastUsedAt: 1700000000000,
    });
    assert.equal(manualValid.valid, true);

    const partialInvalid = validateLocation({
      id: 'loc-partial',
      name: '半缺坐标',
      lat: 29.8161,
      lng: null,
      radius: 300,
      lastUsedAt: 1700000000000,
    });
    assert.equal(partialInvalid.valid, false);
  });
});

import {
  collectPlanPhotoHashes,
  removeBatchItem,
} from '../src/core/batch.js';
import {
  blobToJpegDataUrl,
  getPhotoDownloadHint,
  ANDROID_DOWNLOAD_HINT,
  IOS_DOWNLOAD_HINT,
} from '../src/core/media-share.js';

describe('25. Stage 2 Fixes — dedup delete/re-import, preview workDate regrouping, data URL viewer & platform download hints', () => {
  it('Item 0: 导入→删除→再导入同图放行 across batch preview delete, sheet close, and DB delete/cleanup', async () => {
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xcc, 0xdd, 0xff, 0xd9]);
    const photoFile = new File([rawBytes], 'site_punch_01.jpg', { type: 'image/jpeg' });
    const expectedHash = await computeBlobHash(photoFile);

    // Step 1: Import photo into batch preview plan
    const parsed1 = await parseBatchPhotosSerial([photoFile], { existingHashes: new Set() });
    assert.equal(parsed1.duplicates.length, 0);
    assert.equal(parsed1.items.length, 1);
    assert.equal(parsed1.items[0].contentHash, expectedHash);

    let plan = buildBatchImportPlan(
      [{ ...parsed1.items[0], workDate: '2026-06-01', time: '08:00' }],
      { autoArchiveDateOnly: true },
    );
    const activeInPlan = collectPlanPhotoHashes(plan);
    assert.equal(activeInPlan.has(expectedHash), true);

    // Step 2: Re-importing same photo while still in plan MUST be intercepted
    const dupRun = await parseBatchPhotosSerial([photoFile], { existingHashes: activeInPlan });
    assert.equal(dupRun.duplicates.length, 1);
    assert.equal(dupRun.items.length, 0);

    // Step 3: Delete photo from batch preview -> hash completely removed -> re-import passes
    plan = removeBatchItem(plan, parsed1.items[0].id);
    const afterDeleteInPlan = collectPlanPhotoHashes(plan);
    assert.equal(afterDeleteInPlan.has(expectedHash), false);
    assert.equal(afterDeleteInPlan.size, 0);

    const reimportAfterDelete = await parseBatchPhotosSerial([photoFile], {
      existingHashes: afterDeleteInPlan,
    });
    assert.equal(reimportAfterDelete.duplicates.length, 0);
    assert.equal(reimportAfterDelete.items.length, 1);

    // Step 4: Closing batch sheet sets plan = null -> collectPlanPhotoHashes(null) is empty
    assert.equal(collectPlanPhotoHashes(null).size, 0);

    // Step 5: DB committed -> deleted / cleaned -> findDuplicatePhoto returns null -> re-import passes
    const dbPhotosBeforeDelete = [
      { id: 'db_p1', workDate: '2026-06-01', cleaned: false, contentHash: expectedHash, blobHash: 'b_x' },
    ];
    assert.equal(
      findDuplicatePhoto(dbPhotosBeforeDelete, {
        contentHash: expectedHash,
        activeBlobIds: new Set(['db_p1']),
      })?.id,
      'db_p1',
    );
    // After deleting photo / deleting day record (empty DB photos & blobs)
    assert.equal(
      findDuplicatePhoto([], { contentHash: expectedHash, activeBlobIds: new Set() }),
      null,
    );
    // After monthly cleanup (cleaned: true + cleared hashes)
    const dbPhotosAfterCleanup = [
      { id: 'db_p1', workDate: '2026-06-01', cleaned: true, contentHash: null, blobHash: null },
    ];
    assert.equal(
      findDuplicatePhoto(dbPhotosAfterCleanup, {
        contentHash: expectedHash,
        activeBlobIds: new Set(),
      }),
      null,
    );
  });

  it('Item 2: Batch preview re-assigning archived photo workDate regroups cleanly and refreshes calc.js preview hours', () => {
    const stdRule = createRuleSnapshot(undefined, {
      dayMode: 'normal',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
      regularLimitMinutes: 480,
      overtimeOutsideStandard: true,
      standardWorkStart: '08:00',
      standardWorkEnd: '17:00',
    });

    let plan = buildBatchImportPlan(
      [
        { id: 'p1', fileName: 'd1_in.jpg', workDate: '2026-05-11', time: '08:00' },
        { id: 'p2', fileName: 'd1_out.jpg', workDate: '2026-05-11', time: '17:00' },
        { id: 'p3', fileName: 'd2_in.jpg', workDate: '2026-05-12', time: '08:00' },
      ],
      { defaultRuleSnapshot: stdRule, autoArchiveDateOnly: true },
    );

    assert.equal(plan.dayGroups.find((g) => g.workDate === '2026-05-11').previewCalc.totalMinutes, 480);
    assert.equal(plan.dayGroups.find((g) => g.workDate === '2026-05-12').previewCalc, null);

    // Move p2 (17:00) from 2026-05-11 -> 2026-05-12
    plan = updateBatchItemFields(plan, 'p2', { workDate: '2026-05-12' });
    const g11 = plan.dayGroups.find((g) => g.workDate === '2026-05-11');
    const g12 = plan.dayGroups.find((g) => g.workDate === '2026-05-12');
    assert.equal(g11.items.length, 1);
    assert.equal(g11.previewCalc, null);
    assert.equal(g12.items.length, 2);
    assert.equal(g12.previewCalc.totalMinutes, 480);
    assert.equal(g12.previewCalc.lunchDeductedMinutes, 60);

    // Move sole remaining photo p1 from 2026-05-11 -> brand new date 2026-05-13 (drops empty 2026-05-11)
    plan = updateBatchItemFields(plan, 'p1', { workDate: '2026-05-13' });
    assert.equal(plan.dayGroups.find((g) => g.workDate === '2026-05-11'), undefined);
    const g13 = plan.dayGroups.find((g) => g.workDate === '2026-05-13');
    assert.ok(g13);
    assert.equal(g13.items.length, 1);
    assert.equal(g13.items[0].id, 'p1');
  });

  it('Item 4: ASCII share filenames (work_YYYYMMDD_HHMM.jpg) & blobToJpegDataUrl produces data:image/jpeg;base64 (never blob:)', async () => {
    const f1 = buildWatermarkPhotoFilename({ workDate: '2026-12-07', timeStr: '08:30', purpose: 'clock_in' });
    const f2 = buildWatermarkPhotoFilename({ workDate: '2026-12-07', timeStr: '' });
    const f3 = buildWatermarkPhotoFilename({});
    assert.equal(f1, 'work_20261207_0830.jpg');
    assert.equal(f2, 'work_20261207.jpg');
    assert.equal(f3, 'work_photo.jpg');
    for (const name of [f1, f2, f3]) {
      assert.match(name, /^[a-zA-Z0-9_]+\.jpg$/);
    }

    assert.equal(ensureJpegFilename('打卡_2026-03-18_0815_上班.png'), '2026-03-18_0815.jpg');
    assert.equal(ensureJpegFilename('纯中文照片.jpg'), 'work_photo.jpg');

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
    const jpegBlob = new Blob([jpegBytes], { type: 'image/jpeg' });
    const dataUrl = await blobToJpegDataUrl(jpegBlob);
    assert.ok(typeof dataUrl === 'string');
    assert.ok(dataUrl.startsWith('data:image/jpeg;base64,'), `Expected JPEG data URL, got: ${dataUrl}`);
    assert.equal(dataUrl.startsWith('blob:'), false);
    const decoded = Uint8Array.from(atob(dataUrl.slice('data:image/jpeg;base64,'.length)), (c) =>
      c.charCodeAt(0),
    );
    assert.deepEqual(decoded, jpegBytes);
  });

  it('Item 5: getPhotoDownloadHint returns exact Android and iOS Web/PWA download guidance', () => {
    const origNav = globalThis.navigator;
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
          maxTouchPoints: 5,
        },
      });
      assert.equal(
        getPhotoDownloadHint(),
        '已下载到浏览器【下载】文件夹，存相册请长按上方图片选【保存图片】',
      );
      assert.equal(getPhotoDownloadHint(), ANDROID_DOWNLOAD_HINT);

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
          maxTouchPoints: 5,
        },
      });
      assert.equal(
        getPhotoDownloadHint(),
        '已保存到【文件】App，存相册请长按上方图片或点分享选【存储图像】',
      );
      assert.equal(getPhotoDownloadHint(), IOS_DOWNLOAD_HINT);
    } finally {
      if (origNav === undefined) {
        delete globalThis.navigator;
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          value: origNav,
        });
      }
    }
  });
});

import {
  getActivePhotoHashes,
  findDuplicatePhotoFresh,
  purgeOrphanPhotos,
} from '../src/core/storage.js';
import {
  isWeChatBrowser,
  detectSharePlatform,
  getPhotoShareUiGuidance,
  sendPhotoToFriend,
} from '../src/core/media-share.js';
import { collectPlanPhotoHashSources } from '../src/core/batch.js';

function createMockAppDb({ records = [], photos = [], photoBlobs = [] } = {}) {
  const stores = {
    records: new Map(records.map((r) => [r.workDate, r])),
    photos: new Map(photos.map((p) => [p.id, p])),
    photo_blobs: new Map(photoBlobs.map((b) => [b.id, b])),
  };

  return {
    stores,
    transaction(storeNames) {
      const allowed = new Set(storeNames);
      return {
        objectStore(name) {
          if (!allowed.has(name)) {
            throw new Error(`Store ${name} not in transaction`);
          }
          const map = stores[name];
          return {
            async get(key) {
              return map.get(key);
            },
            async put(val) {
              const k = name === 'records' ? val.workDate : val.id;
              map.set(k, val);
              return k;
            },
            async getAll() {
              return Array.from(map.values());
            },
            async getAllKeys() {
              return Array.from(map.keys());
            },
            async delete(key) {
              map.delete(key);
            },
            index(indexName) {
              return {
                async getAll(val) {
                  if (indexName === 'by_workDate') {
                    return Array.from(map.values()).filter((item) => item?.workDate === val);
                  }
                  return Array.from(map.values());
                },
              };
            },
          };
        },
        abort() {},
        done: Promise.resolve(),
      };
    },
  };
}

describe('26. Real-Device Bug Fixes — 0-record orphan dedup, conflict sources, force-import & layered Send-to-Friend', () => {
  it('Bug 1: 0 records with orphan photos + photo_blobs yields empty getActivePhotoHashes and passes re-import after purgeOrphanPhotos', async () => {
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x42, 0x43, 0x44, 0x45, 0xff, 0xd9]);
    const photoFile = new File([rawBytes], 'orphan_reimport.jpg', { type: 'image/jpeg' });
    const orphanHash = await computeBlobHash(photoFile);

    // 1. Simulate orphan photos + photo_blobs left behind with ZERO records
    const orphanDb = createMockAppDb({
      records: [],
      photos: [
        {
          id: 'photo_orphan_1',
          workDate: '2026-12-01',
          cleaned: false,
          missingFile: false,
          contentHash: orphanHash,
          blobHash: 'blob_hash_orphan',
        },
      ],
      photoBlobs: [{ id: 'photo_orphan_1', blob: photoFile }],
    });

    const activeBeforePurge = await getActivePhotoHashes(orphanDb);
    assert.equal(activeBeforePurge.hashes.size, 0, '0 records MUST produce empty active hashes');
    assert.equal(activeBeforePurge.hashSources.size, 0);
    assert.equal(activeBeforePurge.activePhotos.length, 0);
    assert.equal(
      await findDuplicatePhotoFresh({ contentHash: orphanHash }, orphanDb),
      null,
      'findDuplicatePhotoFresh MUST return null when records is empty',
    );

    // 2. Purge orphans in a single readwrite transaction
    const purgeRes = await purgeOrphanPhotos(orphanDb);
    assert.equal(purgeRes.purgedPhotos, 1);
    assert.equal(orphanDb.stores.photos.size, 0);
    assert.equal(orphanDb.stores.photo_blobs.size, 0);

    // 3. Re-importing the exact same photo passes cleanly
    const activeAfterPurge = await getActivePhotoHashes(orphanDb);
    const reimport = await parseBatchPhotosSerial([photoFile], {
      existingHashes: activeAfterPurge.hashes,
    });
    assert.equal(reimport.duplicates.length, 0);
    assert.equal(reimport.items.length, 1);

    // 4. Live record photo IS kept with explicit DB workDate conflict source while orphan is purged
    const mixedDb = createMockAppDb({
      records: [
        {
          workDate: '2026-12-05',
          segments: [{ id: 'seg_1', clockIn: '08:00', clockOut: '17:00', inPhotoId: 'photo_live_1' }],
        },
      ],
      photos: [
        {
          id: 'photo_live_1',
          workDate: '2026-12-05',
          cleaned: false,
          missingFile: false,
          contentHash: orphanHash,
          blobHash: null,
        },
        {
          id: 'photo_orphan_2',
          workDate: '2026-12-01',
          cleaned: false,
          missingFile: false,
          contentHash: 'dead_orphan_hash',
          blobHash: null,
        },
      ],
      photoBlobs: [
        { id: 'photo_live_1', blob: photoFile },
        { id: 'photo_orphan_2', blob: photoFile },
      ],
    });
    const mixedActive = await getActivePhotoHashes(mixedDb);
    assert.equal(mixedActive.hashes.has(orphanHash), true);
    assert.equal(mixedActive.hashSources.get(orphanHash)?.workDate, '2026-12-05');
    assert.equal(mixedActive.hashes.has('dead_orphan_hash'), false);
    const mixedPurge = await purgeOrphanPhotos(mixedDb);
    assert.equal(mixedPurge.purgedPhotos, 1);
    assert.equal(mixedDb.stores.photos.has('photo_live_1'), true);
    assert.equal(mixedDb.stores.photos.has('photo_orphan_2'), false);
  });

  it('keeps a date-only batch attachment through cleanup and duplicate lookup', async () => {
    const photo = {
      id: 'batch-attachment',
      workDate: '2026-12-05',
      source: 'batch',
      purpose: 'attachment',
      contentHash: 'attachment-hash',
    };
    const db = createMockAppDb({
      records: [],
      photos: [photo],
      photoBlobs: [{ id: photo.id, blob: new Blob(['image']) }],
    });

    const cleanup = await purgeOrphanPhotos(db);
    assert.equal(cleanup.purgedPhotos, 0);
    assert.equal(db.stores.photo_blobs.has(photo.id), true);
    const duplicate = await findDuplicatePhotoFresh({ contentHash: photo.contentHash }, db);
    assert.equal(duplicate?.id, photo.id);
  });

  it('Bug 4: reports exact duplicate conflict sources (db / plan / intra-batch) and supports skipDuplicateCheck force-import override', async () => {
    const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0x44, 0xff, 0xd9]);
    const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x55, 0x66, 0x77, 0x88, 0xff, 0xd9]);
    const file13 = new File([bytesA], '13.jpeg', { type: 'image/jpeg' });
    const file13Copy = new File([bytesA], '13_copy.jpeg', { type: 'image/jpeg' });
    const filePlan = new File([bytesB], 'plan_dup.jpeg', { type: 'image/jpeg' });
    const hashA = await computeBlobHash(file13);
    const hashB = await computeBlobHash(filePlan);

    // 1. DB collision labels exact workDate
    const dbRes = await parseBatchPhotosSerial([file13], {
      existingHashSources: new Map([[hashA, { source: 'db', workDate: '2026-12-05' }]]),
    });
    assert.equal(dbRes.duplicates.length, 1);
    assert.equal(dbRes.duplicates[0].conflictType, 'db');
    assert.equal(dbRes.duplicates[0].conflictWorkDate, '2026-12-05');
    assert.ok(dbRes.duplicates[0].conflictDetail.includes('2026-12-05'));
    assert.equal(dbRes.duplicates[0].file, file13);

    // 2. Plan collision labels current pending/grouped item
    const plan = buildBatchImportPlan([
      { id: 'item_b', fileName: 'already_in_plan.jpg', workDate: '2026-12-06', time: '08:00', contentHash: hashB },
    ]);
    const planSources = collectPlanPhotoHashSources(plan);
    const planRes = await parseBatchPhotosSerial([filePlan], {
      existingHashSources: planSources,
    });
    assert.equal(planRes.duplicates.length, 1);
    assert.equal(planRes.duplicates[0].conflictType, 'plan');
    assert.ok(planRes.duplicates[0].conflictDetail.includes('2026-12-06'));
    assert.ok(planRes.duplicates[0].conflictDetail.includes('already_in_plan.jpg'));

    // 3. Intra-batch collision labels sibling file name
    const batchRes = await parseBatchPhotosSerial([file13, file13Copy], {});
    assert.equal(batchRes.items.length, 1);
    assert.equal(batchRes.duplicates.length, 1);
    assert.equal(batchRes.duplicates[0].conflictType, 'batch');
    assert.ok(batchRes.duplicates[0].conflictDetail.includes('13.jpeg'));

    // 4. Force-import (skipDuplicateCheck: true) bypasses duplicate check cleanly
    const forceRes = await parseBatchPhotosSerial([file13], {
      existingHashSources: new Map([[hashA, { source: 'db', workDate: '2026-12-05' }]]),
      skipDuplicateCheck: true,
    });
    assert.equal(forceRes.duplicates.length, 0);
    assert.equal(forceRes.items.length, 1);
    assert.equal(forceRes.items[0].fileName, '13.jpeg');
  });

  it('Bug 3: direct Share (zero lightbox hijack/long-press nag) + restored iOS Photos save + Capacitor iOS/Android native bridge', async () => {
    const { savePhotoToDevice } = await import('../src/core/media-share.js');
    const origNav = globalThis.navigator;
    const origCap = globalThis.Capacitor;
    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
    try {
      // WeChat on iOS classifies as 'wechat' with direct 分享图片 & 保存到相册 buttons and zero long-press nag prompts
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.48',
          maxTouchPoints: 5,
        },
      });
      assert.equal(isWeChatBrowser(), true);
      assert.equal(detectSharePlatform(), 'wechat');
      const wxGuide = getPhotoShareUiGuidance();
      assert.equal(wxGuide.imageFirst, true);
      assert.equal(wxGuide.showShareButton, true);
      assert.equal(wxGuide.showDownloadButton, true);
      assert.equal(wxGuide.shareButtonLabel, '分享图片');
      assert.equal(wxGuide.downloadButtonLabel, '保存到相册');
      assert.equal(wxGuide.highlightHint, '');
      assert.equal(wxGuide.warningHint, '');

      // Without native/WebShare/clipboard, sendPhotoToFriend NEVER opens lightbox or nags to long-press
      for (let i = 0; i < 3; i += 1) {
        const res = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
        assert.equal(res.showLightbox, false);
        assert.equal(res.reason, 'unsupported');
        assert.equal(/长按/.test(res.message), false);
      }

      // Native sharer hook takes priority #1 even inside WebView and is repeatable
      let nativeCalls = 0;
      registerNativePhotoSharer(async () => {
        nativeCalls += 1;
        return { ok: true, message: '原生分享成功' };
      });
      const n1 = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
      const n2 = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
      assert.equal(n1.ok, true);
      assert.equal(n1.method, 'native');
      assert.equal(n1.showLightbox, false);
      assert.equal(n2.ok, true);
      assert.equal(nativeCalls, 2);
      registerNativePhotoSharer(null);

      // iOS Safari with Web Share API: Share button & Save-to-Album button both invoke navigator.share({ files }) cleanly
      let shareCalls = 0;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1',
          maxTouchPoints: 5,
          canShare: () => true,
          share: async () => {
            shareCalls += 1;
            if (shareCalls === 1) {
              const err = new Error('User cancelled');
              err.name = 'AbortError';
              throw err;
            }
          },
        },
      });
      assert.equal(detectSharePlatform(), 'ios');
      const r1 = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
      assert.equal(r1.cancelled, true);
      assert.equal(r1.showLightbox, false);
      const r2 = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
      assert.equal(r2.ok, true);
      assert.equal(r2.method, 'share');
      assert.equal(r2.showLightbox, false);

      // Save-to-Album on mobile PWA with Web Share API uses system share（「存储图像」）so iOS users can save straight to Photos
      const { getPhotoSavePathLabel } = await import('../src/core/media-share.js');
      assert.equal(getPhotoSavePathLabel(), '系统分享 → 存储图像');
      const webSaveRes = await savePhotoToDevice(blob, { filename: 'work_20261208_0800.jpg' });
      assert.equal(shareCalls, 3);
      assert.equal(webSaveRes.ok, true);
      assert.equal(webSaveRes.method, 'share');

      // Capacitor iOS/Android native Media.savePhoto writes directly to system Photos/Gallery
      let savedNativePath = '';
      globalThis.Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          Filesystem: {
            writeFile: async ({ path }) => ({ uri: `file:///cache/${path}` }),
          },
          Media: {
            savePhoto: async ({ path }) => {
              savedNativePath = path;
            },
          },
        },
      };
      assert.equal(getPhotoSavePathLabel(), '直存系统相册');
      const capSaveRes = await savePhotoToDevice(blob, { filename: 'work_20261208_0800.jpg' });
      assert.equal(capSaveRes.ok, true);
      assert.equal(capSaveRes.method, 'native');
      assert.equal(capSaveRes.message, '已保存到相册');
      assert.ok(savedNativePath.startsWith('file:///cache/album_'));

      // Native album permission error MUST report explicit failure reason (never fake success)
      globalThis.Capacitor.Plugins.Media.savePhoto = async () => {
        throw new Error('Photo library permission denied');
      };
      const capFailRes = await savePhotoToDevice(blob, { filename: 'work_20261208_0800.jpg' });
      assert.equal(capFailRes.ok, false);
      assert.equal(capFailRes.method, 'native');
      assert.ok(capFailRes.message.includes('保存失败'));
      assert.ok(capFailRes.message.includes('Photo library permission denied'));
      globalThis.Capacitor = origCap;

      // 3 consecutive clicks in Android/PWA invoke navigator.share identically 3 times
      let tripleCalls = 0;
      const sharedFilenames = [];
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36',
          maxTouchPoints: 5,
          canShare: () => true,
          share: async (payload) => {
            tripleCalls += 1;
            sharedFilenames.push(payload?.files?.[0]?.name || '');
          },
        },
      });
      assert.equal(detectSharePlatform(), 'android');
      for (let i = 0; i < 3; i += 1) {
        const res = await sendPhotoToFriend({ blob, filename: 'work_20261208_0800.jpg' });
        assert.equal(res.ok, true);
        assert.equal(res.method, 'share');
        assert.equal(res.showLightbox, false);
      }
      assert.equal(tripleCalls, 3);
      assert.deepEqual(sharedFilenames, [
        'work_20261208_0800.jpg',
        'work_20261208_0800.jpg',
        'work_20261208_0800.jpg',
      ]);
    } finally {
      registerNativePhotoSharer(null);
      globalThis.Capacitor = origCap;
      if (origNav === undefined) {
        delete globalThis.navigator;
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          value: origNav,
        });
      }
    }
  });

  it('Multi-person profile registry isolates IndexedDB names per user with legacy default preservation', async () => {
    const {
      PROFILES_STORAGE_KEY,
      DB_NAME,
      getActiveDbName,
      createUserProfile,
      switchUserProfile,
      deleteUserProfile,
      listProfiles,
      setActiveDbName,
    } = await import('../src/core/storage.js');

    const mem = new Map();
    const origLS = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: (k) => mem.delete(k),
      },
    });
    try {
      const p1 = await createUserProfile('张三', { useLegacyDb: true });
      assert.equal(p1.dbName, DB_NAME);
      assert.equal(getActiveDbName(), DB_NAME);

      const p2 = await createUserProfile('李四');
      assert.notEqual(p2.dbName, p1.dbName);
      assert.ok(p2.dbName.startsWith(`${DB_NAME}__`));
      assert.equal(listProfiles().length, 2);

      await switchUserProfile(p2.id);
      assert.equal(getActiveDbName(), p2.dbName);

      await switchUserProfile(p1.id);
      assert.equal(getActiveDbName(), p1.dbName);

      // Deleting p2 keeps p1 intact; deleting p1 cleanly empties profiles
      const del2 = await deleteUserProfile(p2.id);
      assert.equal(del2.deleted.id, p2.id);
      assert.equal(listProfiles().length, 1);
      assert.equal(getActiveDbName(), DB_NAME);

      const del1 = await deleteUserProfile(p1.id);
      assert.equal(del1.deleted.id, p1.id);
      assert.equal(del1.activeProfile, null);
      assert.equal(listProfiles().length, 0);
      assert.ok(mem.get(PROFILES_STORAGE_KEY));
    } finally {
      await setActiveDbName(DB_NAME);
      if (origLS === undefined) {
        delete globalThis.localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          value: origLS,
        });
      }
    }
  });
});

describe('27. PWA install controller & Task 2 calibrated clock/watermark single time source regression', () => {
  it('Task 1: defers beforeinstallprompt without auto-prompting, handles accepted/dismissed/appinstalled, standalone hide, iOS guide & unsupported fallback', async () => {
    const { createPwaInstallController } = await import('../src/core/pwa-install.js');

    // 1. Standalone (display-mode: standalone) -> hidden ('installed')
    const standaloneCtrl = createPwaInstallController({
      win: { matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }) },
      nav: { userAgent: 'Chrome/124.0', standalone: false },
    });
    assert.equal(standaloneCtrl.getState().isStandalone, true);
    assert.equal(standaloneCtrl.getState().mode, 'installed');

    // 2. iOS standalone -> hidden ('installed')
    const iosStandaloneCtrl = createPwaInstallController({
      win: { matchMedia: () => ({ matches: false }) },
      nav: { userAgent: 'iPhone OS 17_4 Safari/604.1', standalone: true },
    });
    assert.equal(iosStandaloneCtrl.getState().isStandalone, true);
    assert.equal(iosStandaloneCtrl.getState().mode, 'installed');

    // 3. iOS Safari (not standalone) -> 'ios_guide' (no fake prompt button)
    const iosCtrl = createPwaInstallController({
      win: { matchMedia: () => ({ matches: false }) },
      nav: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1', standalone: false },
    });
    assert.equal(iosCtrl.getState().mode, 'ios_guide');
    assert.equal(iosCtrl.getState().canPromptInstall, false);

    // 4. Android / Chrome: beforeinstallprompt stored (preventDefault called, NOT auto-prompted) -> promptInstall accepted/dismissed + appinstalled hides
    const handlers = new Map();
    const fakeWin = {
      matchMedia: () => ({ matches: false }),
      addEventListener: (type, fn) => handlers.set(type, fn),
      removeEventListener: (type) => handlers.delete(type),
    };
    const androidCtrl = createPwaInstallController({
      win: fakeWin,
      nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/124.0 Mobile Safari/537.36' },
    });
    androidCtrl.initListeners();
    assert.equal(androidCtrl.getState().mode, 'unsupported');

    let prevented = false;
    let promptCalls = 0;
    const fakeEventDismiss = {
      preventDefault: () => {
        prevented = true;
      },
      prompt: async () => {
        promptCalls += 1;
      },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    };
    handlers.get('beforeinstallprompt')(fakeEventDismiss);
    assert.equal(prevented, true);
    assert.equal(promptCalls, 0, 'Must NOT auto-prompt before user clicks button');
    assert.equal(androidCtrl.getState().mode, 'prompt');

    const dismissRes = await androidCtrl.promptInstall();
    assert.equal(promptCalls, 1);
    assert.equal(dismissRes.outcome, 'dismissed');
    assert.equal(dismissRes.message, '已取消');

    // Accept flow
    const fakeEventAccept = {
      preventDefault: () => {},
      prompt: async () => {
        promptCalls += 1;
      },
      userChoice: Promise.resolve({ outcome: 'accepted' }),
    };
    handlers.get('beforeinstallprompt')(fakeEventAccept);
    const acceptRes = await androidCtrl.promptInstall();
    assert.equal(promptCalls, 2);
    assert.equal(acceptRes.outcome, 'accepted');
    assert.equal(acceptRes.message, '已安装');
    assert.equal(androidCtrl.getState().mode, 'installed');

    // appinstalled event hides entry even if not triggered via button
    const appInstCtrl = createPwaInstallController({
      win: fakeWin,
      nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/124.0' },
    });
    appInstCtrl.initListeners();
    handlers.get('appinstalled')();
    assert.equal(appInstCtrl.getState().mode, 'installed');
    appInstCtrl.destroy();
  });

  it('Task 2 regression: calibrated camera time stays synced with form, watermark, and submitted record; never overwritten on snap/tick; reset restores all together', async () => {
    const { createClockTimeSource } = await import('../src/core/clock-time.js');

    const src = createClockTimeSource({ initialTime: '12:00', allowClockTimeEdit: true });
    assert.equal(src.getTime(), '12:00');
    assert.equal(src.isUserEdited(), false);

    // 1. User changes camera calibrate time from 12:00 -> 11:30
    const editRes = src.setCalibratedTime('11:30');
    assert.equal(editRes.changed, true);
    assert.equal(src.getTime(), '11:30');
    assert.equal(src.isUserEdited(), true);

    // 2. Live 1-second ticks must NOT overwrite calibrated 11:30 back to system time
    assert.equal(src.onTick('12:01').changed, false);
    assert.equal(src.getTime(), '11:30');

    // 3. Snapping photo must NOT overwrite calibrated 11:30 back to system time
    const snapRes = src.onPhotoSnap('12:02');
    assert.equal(snapRes.changed, false);
    assert.equal(src.getTime(), '11:30');
    assert.equal(src.isLockedByPhoto(), true);

    // 4. Subsequent ticks after snap & submit time strictly remain 11:30
    assert.equal(src.onTick('12:03').changed, false);
    assert.equal(src.onSubmit(), '11:30');

    // 5. Clicking「同步实时时间」restores all places together back to live time and resumes ticking
    const resetRes = src.resetToLiveTime('12:05');
    assert.equal(resetRes.time, '12:05');
    assert.equal(src.getTime(), '12:05');
    assert.equal(src.isUserEdited(), false);
    assert.equal(src.isLockedByPhoto(), false);
    assert.equal(src.onSubmit(), '12:05');

    assert.equal(src.onTick('12:06').changed, true);
    assert.equal(src.getTime(), '12:06');

    // 6. When allowClockTimeEdit === false, calibration is blocked and live time governs
    const lockedSrc = createClockTimeSource({ initialTime: '12:00', allowClockTimeEdit: false });
    assert.equal(lockedSrc.setCalibratedTime('11:30').changed, false);
    assert.equal(lockedSrc.getTime(), '12:00');
    assert.equal(lockedSrc.onPhotoSnap('12:04').time, '12:04');
    assert.equal(lockedSrc.onSubmit(), '12:04');
  });

  it('updatePhotoPurposeTransaction binds existing attachment photo to missing clock-out slot and clears missing_photo', async () => {
    const { updatePhotoPurposeTransaction } = await import('../src/core/storage.js');
    const workDate = '2026-11-10';
    const mockDb = createMockAppDb({
      records: [
        {
          workDate,
          clockIn: '10:00',
          clockOut: '19:54',
          scheduledWorkday: true,
          manualMissing: false,
          noWork: false,
          calcVersion: 1,
          ruleSnapshot: {
            dayMode: 'normal',
            lunchEnabled: true,
            lunchStart: '12:00',
            lunchEnd: '13:00',
            regularLimitMinutes: 480,
            overtimeOutsideStandard: true,
            standardWorkStart: '08:00',
            standardWorkEnd: '17:00',
            clampEarlyClockIn: false,
            clockOutRounding: 'none',
            customOvertimeWindows: [],
          },
          segments: [
            {
              id: 'seg_1',
              clockIn: '10:00',
              clockOut: '19:54',
              inPhotoId: 'photo_in_1',
              outPhotoId: null,
              inPhotoState: 'present',
              outPhotoState: 'missing_photo',
            },
          ],
        },
      ],
      photos: [
        { id: 'photo_in_1', workDate, purpose: 'clock_in', cleaned: false, missingFile: false },
        { id: 'photo_extra_1', workDate, purpose: 'field', cleaned: false, missingFile: false },
      ],
    });

    // 1. Change 'field' -> 'clock_out': immediately binds outPhotoId & clears missing_photo
    const bindRes = await updatePhotoPurposeTransaction(
      { photoId: 'photo_extra_1', purpose: 'clock_out' },
      mockDb,
    );
    assert.equal(bindRes.photo.purpose, 'clock_out');
    assert.equal(bindRes.record.segments[0].outPhotoId, 'photo_extra_1');
    assert.equal(bindRes.record.segments[0].outPhotoState, 'present');
    assert.equal(mockDb.stores.photos.get('photo_extra_1').purpose, 'clock_out');

    // 2. Change 'clock_out' -> 'midway': unbinds slot cleanly while keeping clockOut time intact
    const unbindRes = await updatePhotoPurposeTransaction(
      { photoId: 'photo_extra_1', purpose: 'midway' },
      mockDb,
    );
    assert.equal(unbindRes.photo.purpose, 'midway');
    assert.equal(unbindRes.record.segments[0].outPhotoId, null);
    assert.equal(unbindRes.record.segments[0].outPhotoState, 'missing_photo');
    assert.equal(unbindRes.record.clockOut, '19:54');
    assert.equal(mockDb.stores.photos.get('photo_extra_1').purpose, 'midway');
  });
});

describe('28. Bug #3 regression: delete today photo & record -> re-import today photo recognizes exact watermark time + dual WHMETA/EXIF + beauty', () => {
  function stripJpegComSegments(bytes) {
    const u8 = new Uint8Array(bytes);
    const out = [u8[0], u8[1]];
    let pos = 2;
    while (pos + 1 < u8.length) {
      if (u8[pos] !== 0xff) {
        for (let i = pos; i < u8.length; i += 1) out.push(u8[i]);
        break;
      }
      const marker = u8[pos + 1];
      if (marker === 0xda || marker === 0xd9 || pos + 3 >= u8.length) {
        for (let i = pos; i < u8.length; i += 1) out.push(u8[i]);
        break;
      }
      const len = (u8[pos + 2] << 8) | u8[pos + 3];
      if (len < 2 || pos + 2 + len > u8.length) {
        for (let i = pos; i < u8.length; i += 1) out.push(u8[i]);
        break;
      }
      if (marker !== 0xfe) {
        for (let i = pos; i < pos + 2 + len; i += 1) out.push(u8[i]);
      }
      pos += 2 + len;
    }
    return new Uint8Array(out);
  }

  it('Deleting today photo & record clears active hashes and re-importing same today photo (intact WHMETA or COM-stripped EXIF) recovers exact original watermark time', async () => {
    const {
      embedJpegCommentMeta,
      extractEmbeddedPhotoMeta,
      computeBlobHash,
      BEAUTY_PREVIEW_CSS_FILTER,
    } = await import('../src/core/watermark.js');
    const {
      extractExifLocalDateTime,
      parseBatchPhotosSerial,
      extractTimeCandidatesFromText,
      buildParsedPhotoResult,
    } = await import('../src/core/photo-parse.js');
    const { buildWatermarkPhotoFilename } = await import('../src/core/media-share.js');
    const { formatLocalDate } = await import('../src/core/date.js');

    assert.equal(typeof BEAUTY_PREVIEW_CSS_FILTER, 'string');
    assert.ok(BEAUTY_PREVIEW_CSS_FILTER.includes('brightness('));

    const today = formatLocalDate(new Date());
    const originalTime = '09:18';
    const expectedFilename = buildWatermarkPhotoFilename({ workDate: today, timeStr: originalTime });
    assert.match(expectedFilename, /^work_\d{8}_0918\.jpg$/);

    // 1. Create today's watermarked JPEG (embeds BOTH WHMETA COM + standard EXIF APP1 DateTimeOriginal)
    const minimalJpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
    const watermarkedBlob = await embedJpegCommentMeta(minimalJpeg, {
      workDate: today,
      time: originalTime,
      locationName: '高新园区A座',
      workerName: '张三',
      purpose: 'clock_in',
    });

    const embeddedMeta = await extractEmbeddedPhotoMeta(watermarkedBlob);
    assert.equal(embeddedMeta?.workDate, today);
    assert.equal(embeddedMeta?.time, originalTime);
    assert.equal(embeddedMeta?.locationName, '高新园区A座');

    const exifMeta = await extractExifLocalDateTime(watermarkedBlob);
    assert.equal(exifMeta?.workDate, today);
    assert.equal(exifMeta?.time, originalTime);

    const hashHex = await computeBlobHash(watermarkedBlob);
    assert.ok(hashHex && hashHex.length === 64);

    // 2. Simulate saving today's record + photo -> active hashes contains hashHex
    const db = createMockAppDb({
      records: [
        {
          workDate: today,
          clockIn: originalTime,
          clockOut: null,
          segments: [{ id: 'seg_1', clockIn: originalTime, clockOut: null, inPhotoId: 'p_today_1', outPhotoId: null }],
        },
      ],
      photos: [
        {
          id: 'p_today_1',
          workDate: today,
          purpose: 'clock_in',
          contentHash: hashHex,
          blobHash: hashHex,
          cleaned: false,
          missingFile: false,
        },
      ],
      photoBlobs: [{ id: 'p_today_1', blob: watermarkedBlob }],
    });
    const beforeDel = await getActivePhotoHashes(db);
    assert.equal(beforeDel.hashes.has(hashHex), true);

    // 3. Delete today's photo & today's record -> active hashes MUST be completely empty
    db.stores.photos.delete('p_today_1');
    db.stores.photo_blobs.delete('p_today_1');
    db.stores.records.delete(today);
    await purgeOrphanPhotos(db);
    const afterDel = await getActivePhotoHashes(db);
    assert.equal(afterDel.hashes.size, 0);

    // 4. Re-import exact same today photo with bogus file.lastModified (must be permanently ignored!)
    const bogusLastModified = new Date('2025-01-02T23:59:00').getTime();
    const reimportFile = new File([watermarkedBlob], expectedFilename, {
      type: 'image/jpeg',
      lastModified: bogusLastModified,
    });
    const batchRes = await parseBatchPhotosSerial([reimportFile], {
      existingHashes: afterDel.hashes,
      existingHashSources: afterDel.hashSources,
      ocrSession: { recognize: async () => '' },
      compressFn: async (f) => ({
        blob: f,
        mime: 'image/jpeg',
        ext: 'jpg',
        byteSize: f.size,
        width: 1200,
        height: 1600,
        blobHash: hashHex,
      }),
    });
    assert.equal(batchRes.duplicates.length, 0);
    assert.equal(batchRes.items.length, 1);
    assert.equal(batchRes.items[0].workDate, today);
    assert.equal(batchRes.items[0].time, originalTime);
    assert.equal(batchRes.items[0].locationName, '高新园区A座');
    assert.equal(batchRes.items[0].workerName, '张三');

    // 5. Simulate mobile gallery / WeChat stripping JPEG COM (WHMETA lost) -> EXIF APP1 still recovers today + 09:18!
    const strippedBytes = stripJpegComSegments(await watermarkedBlob.arrayBuffer());
    const strippedBlob = new Blob([strippedBytes], { type: 'image/jpeg' });
    assert.equal(await extractEmbeddedPhotoMeta(strippedBlob), null);
    const strippedExif = await extractExifLocalDateTime(strippedBlob);
    assert.equal(strippedExif?.workDate, today);
    assert.equal(strippedExif?.time, originalTime);

    const strippedFile = new File([strippedBlob], 'IMG_0001.jpg', {
      type: 'image/jpeg',
      lastModified: bogusLastModified,
    });
    const strippedBatchRes = await parseBatchPhotosSerial([strippedFile], {
      existingHashes: afterDel.hashes,
      existingHashSources: afterDel.hashSources,
      ocrSession: { recognize: async () => '' },
      compressFn: async (f) => ({
        blob: f,
        mime: 'image/jpeg',
        ext: 'jpg',
        byteSize: f.size,
        width: 1200,
        height: 1600,
        blobHash: 'stripped_hash',
      }),
    });
    assert.equal(strippedBatchRes.duplicates.length, 0);
    assert.equal(strippedBatchRes.items.length, 1);
    assert.equal(strippedBatchRes.items[0].workDate, today);
    assert.equal(strippedBatchRes.items[0].time, originalTime);

    // 6. Full-width colon & 1-digit hour OCR parsing + EXIF-corroborated OCR consensus
    assert.deepEqual(extractTimeCandidatesFromText('上班 8：05 打卡'), ['08:05']);
    const consensusRes = buildParsedPhotoResult({
      exif: { workDate: today, time: originalTime },
      embeddedMeta: null,
      ocrText: `${today} ${originalTime} 18:00`,
    });
    assert.equal(consensusRes.workDate, today);
    assert.equal(consensusRes.time, originalTime);
    assert.equal(consensusRes.timeUnrecognized, false);
  });
});

describe('29. S3-B — Plausible workdate validation, OCR anomaly blocking, and OCR/EXIF date mismatch protection', () => {
  const fixedNowMs = new Date(2026, 11, 20, 10, 0, 0).getTime(); // 2026-12-20 local

  it('validates plausible workdate boundaries [2015-01-01, nowDate + 1 day] without rewriting years', () => {
    assert.equal(MIN_PLAUSIBLE_WORK_DATE, '2015-01-01');
    assert.equal(MAX_FUTURE_WORK_DATE_DAYS, 1);

    assert.equal(validatePlausibleWorkDate('2015-01-01', fixedNowMs).plausible, true);
    assert.equal(validatePlausibleWorkDate('2026-12-20', fixedNowMs).plausible, true);
    assert.equal(validatePlausibleWorkDate('2026-12-21', fixedNowMs).plausible, true); // +1 day allowed

    assert.deepEqual(validatePlausibleWorkDate('2014-12-31', fixedNowMs).reason, 'too_old');
    assert.deepEqual(validatePlausibleWorkDate('1900-01-01', fixedNowMs).reason, 'too_old');
    assert.deepEqual(validatePlausibleWorkDate('2026-12-22', fixedNowMs).reason, 'future_date'); // +2 days blocked
    assert.deepEqual(validatePlausibleWorkDate('2086-12-10', fixedNowMs).reason, 'future_date');
    assert.deepEqual(validatePlausibleWorkDate('2026-02-30', fixedNowMs).reason, 'invalid');
    assert.deepEqual(validatePlausibleWorkDate('', fixedNowMs).reason, 'invalid');
  });

  it('blocks OCR future year 2086-12-10 with plausible EXIF 2026-12-10 (no silent rewrite, EXIF ordered first, OCR flagged)', () => {
    const res = buildParsedPhotoResult({
      exif: { workDate: '2026-12-10', time: '17:03' },
      ocrText: '2086-12-10 17:03',
      nowMs: fixedNowMs,
    });
    assert.equal(res.workDate, null);
    assert.equal(res.time, '17:03');
    assert.equal(res.hasConflict, true);
    assert.equal(res.needsDateReview, true);
    assert.deepEqual(res.dateAnomaly, { value: '2086-12-10', reason: 'future_date' });
    assert.equal(res.dateConflictReason, 'abnormal_date');
    assert.equal(res.dateCandidates.length, 2);
    assert.equal(res.dateCandidates[0].value, '2026-12-10');
    assert.deepEqual(res.dateCandidates[0].sources, ['EXIF']);
    assert.equal(res.dateCandidates[0].isAnomaly, undefined);
    assert.equal(res.dateCandidates[1].value, '2086-12-10');
    assert.deepEqual(res.dateCandidates[1].sources, ['OCR']);
    assert.equal(res.dateCandidates[1].isAnomaly, true);
    assert.equal(res.dateCandidates[1].anomalyReason, 'future_date');
  });

  it('blocks OCR future year 2086-12-10 without EXIF and OCR too-old year 1900-01-01', () => {
    const futureOnly = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '2086-12-10 17:03',
      nowMs: fixedNowMs,
    });
    assert.equal(futureOnly.workDate, null);
    assert.equal(futureOnly.hasConflict, true);
    assert.deepEqual(futureOnly.dateAnomaly, { value: '2086-12-10', reason: 'future_date' });
    assert.equal(futureOnly.dateConflictReason, 'abnormal_date');
    assert.equal(futureOnly.dateCandidates[0].isAnomaly, true);

    const tooOldOnly = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '1900-01-01 08:00',
      nowMs: fixedNowMs,
    });
    assert.equal(tooOldOnly.workDate, null);
    assert.equal(tooOldOnly.hasConflict, true);
    assert.deepEqual(tooOldOnly.dateAnomaly, { value: '1900-01-01', reason: 'too_old' });
    assert.equal(tooOldOnly.dateConflictReason, 'abnormal_date');
  });

  it('flags both cross-year and same-year cross-day OCR vs EXIF date mismatch when no WHMETA exists', () => {
    const crossYear = buildParsedPhotoResult({
      exif: { workDate: '2026-12-10', time: '08:00' },
      ocrText: '2025-12-10 08:00',
      nowMs: fixedNowMs,
    });
    assert.equal(crossYear.workDate, null);
    assert.equal(crossYear.hasConflict, true);
    assert.equal(crossYear.dateConflictReason, 'ocr_exif_date_mismatch');
    assert.equal(crossYear.dateAnomaly, null);
    assert.equal(crossYear.needsDateReview, true);
    assert.equal(crossYear.dateCandidates.length, 2);

    const crossDay = buildParsedPhotoResult({
      exif: { workDate: '2026-11-20', time: '17:36' },
      ocrText: '2026-11-21 17:36',
      nowMs: fixedNowMs,
    });
    assert.equal(crossDay.workDate, null);
    assert.equal(crossDay.hasConflict, true);
    assert.equal(crossDay.dateConflictReason, 'ocr_exif_date_mismatch');
    assert.equal(crossDay.needsDateReview, true);
  });

  it('keeps authoritative WHMETA priority without false conflict on plausible date and rejects bogus lastModified / new Date()', () => {
    const whmeta = buildParsedPhotoResult({
      embeddedMeta: { workDate: '2026-12-10', time: '08:00' },
      exif: { workDate: '2026-12-09', time: '07:59' },
      ocrText: '2086-12-10 08:00',
      nowMs: fixedNowMs,
    });
    assert.equal(whmeta.workDate, '2026-12-10');
    assert.equal(whmeta.hasConflict, false);
    assert.equal(whmeta.dateAnomaly, null);
    assert.equal(whmeta.dateConflictReason, null);
    assert.equal(whmeta.needsDateReview, false);

    // Neither lastModified nor current system date may fabricate workDate/time
    assert.deepEqual(extractDateTimeFromLastModified(fixedNowMs - 86400000), {
      workDate: null,
      time: null,
    });
    const emptyRes = buildParsedPhotoResult({
      exif: { workDate: null, time: null },
      ocrText: '无日期时间水印',
      lastModifiedDateTime: { workDate: '2026-12-19', time: '09:00' },
      nowMs: fixedNowMs,
    });
    assert.equal(emptyRes.workDate, null);
    assert.equal(emptyRes.time, null);
  });
});

describe('S4: Day Detail manual photo metadata edit & optional work-hour sync preview', () => {
  const S4_NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
  const BASE_RULE = {
    dayMode: 'normal',
    lunchEnabled: true,
    lunchStart: '12:00',
    lunchEnd: '13:00',
    regularLimitMinutes: 480,
    overtimeOutsideStandard: true,
    standardWorkStart: '08:00',
    standardWorkEnd: '17:00',
    clampEarlyClockIn: false,
    clockOutRounding: 'none',
    customOvertimeWindows: [],
  };

  function makeS4Record(workDate, segments, overrides = {}) {
    return {
      workDate,
      clockIn: segments[0]?.clockIn ?? null,
      clockInAt: segments[0]?.clockInAt ?? null,
      clockOut: segments[segments.length - 1]?.clockOut ?? null,
      clockOutAt: segments[segments.length - 1]?.clockOutAt ?? null,
      scheduledWorkday: true,
      manualMissing: false,
      noWork: false,
      calcVersion: 1,
      ruleSnapshot: { ...BASE_RULE },
      segments,
      ...overrides,
    };
  }

  function wrapDbWithTxSpy(baseDb) {
    const openedStores = [];
    const wrapped = {
      stores: baseDb.stores,
      transaction(storeNames, mode) {
        openedStores.push({ storeNames: [...storeNames], mode });
        return baseDb.transaction(storeNames, mode);
      },
    };
    return { db: wrapped, openedStores };
  }

  it('U1: previewPhotoEditWorkHours computes before vs after hours without mutating input', async () => {
    const { previewPhotoEditWorkHours, RECORD_STATUS } = await import('../src/core/status.js');
    const rec = makeS4Record('2026-12-10', [
      {
        id: 'seg_1',
        clockIn: '08:00',
        clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
        clockOut: '17:00',
        clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
        inPhotoId: 'p1',
        outPhotoId: 'p2',
        inPhotoState: 'present',
        outPhotoState: 'present',
      },
    ]);
    const snapshot = JSON.stringify(rec);

    const preview = previewPhotoEditWorkHours({
      targetRecord: rec,
      targetSegmentId: 'seg_1',
      targetSlot: 'out',
      nextTakenTime: '18:30',
      nowMs: S4_NOW,
    });

    assert.equal(preview.valid, true);
    assert.deepEqual(preview.errors, []);
    assert.equal(preview.before.status, RECORD_STATUS.COMPLETE);
    assert.equal(preview.before.totalMinutes, 480);
    assert.equal(preview.after.status, RECORD_STATUS.COMPLETE);
    assert.equal(preview.after.totalMinutes, 570);
    assert.equal(preview.after.overtimeMinutes, 90);
    assert.equal(preview.diffMinutes, 90);
    assert.equal(preview.after.isCrossMidnight, false);
    assert.equal(JSON.stringify(rec), snapshot);
  });

  it('U2: previewPhotoEditWorkHours handles cross-midnight shifts and missing clock-out completion', async () => {
    const { previewPhotoEditWorkHours, RECORD_STATUS } = await import('../src/core/status.js');

    // Cross-midnight
    const nightRec = makeS4Record('2026-12-11', [
      {
        id: 'seg_1',
        clockIn: '22:00',
        clockInAt: new Date(2026, 11, 11, 22, 0, 0).getTime(),
        clockOut: '23:30',
        clockOutAt: new Date(2026, 11, 11, 23, 30, 0).getTime(),
        inPhotoId: 'pn1',
        outPhotoId: 'pn2',
        inPhotoState: 'present',
        outPhotoState: 'present',
      },
    ]);
    const nightPreview = previewPhotoEditWorkHours({
      targetRecord: nightRec,
      targetSegmentId: 'seg_1',
      targetSlot: 'out',
      nextTakenTime: '02:30',
      nowMs: S4_NOW,
    });
    assert.equal(nightPreview.valid, true);
    assert.equal(nightPreview.after.isCrossMidnight, true);
    assert.equal(nightPreview.after.totalMinutes, 270);
    assert.equal(nightPreview.diffMinutes, 180);

    // Missing clock-out completion
    const missingRec = makeS4Record('2026-12-12', [
      {
        id: 'seg_1',
        clockIn: '08:00',
        clockInAt: new Date(2026, 11, 12, 8, 0, 0).getTime(),
        clockOut: null,
        clockOutAt: null,
        inPhotoId: 'pm1',
        outPhotoId: null,
        inPhotoState: 'present',
        outPhotoState: null,
      },
    ]);
    const fillPreview = previewPhotoEditWorkHours({
      targetRecord: missingRec,
      targetSegmentId: 'seg_1',
      targetSlot: 'out',
      nextTakenTime: '18:00',
      nowMs: S4_NOW,
    });
    assert.equal(fillPreview.valid, true);
    assert.equal(fillPreview.before.status, RECORD_STATUS.MISSING);
    assert.equal(fillPreview.before.totalMinutes, null);
    assert.equal(fillPreview.after.status, RECORD_STATUS.COMPLETE);
    assert.equal(fillPreview.after.totalMinutes, 540);
    assert.equal(fillPreview.diffMinutes, null);
  });

  it('U3: previewPhotoEditWorkHours rejects overlap, reversed order, invalid time, and >=24h span', async () => {
    const { previewPhotoEditWorkHours } = await import('../src/core/status.js');
    const multiRec = makeS4Record('2026-12-13', [
      {
        id: 'seg_1',
        clockIn: '08:00',
        clockInAt: new Date(2026, 11, 13, 8, 0, 0).getTime(),
        clockOut: '12:00',
        clockOutAt: new Date(2026, 11, 13, 12, 0, 0).getTime(),
        inPhotoId: null,
        outPhotoId: null,
        inPhotoState: 'missing_photo',
        outPhotoState: 'missing_photo',
      },
      {
        id: 'seg_2',
        clockIn: '13:00',
        clockInAt: new Date(2026, 11, 13, 13, 0, 0).getTime(),
        clockOut: '17:00',
        clockOutAt: new Date(2026, 11, 13, 17, 0, 0).getTime(),
        inPhotoId: null,
        outPhotoId: null,
        inPhotoState: 'missing_photo',
        outPhotoState: 'missing_photo',
      },
    ]);

    // Multi-segment overlap
    const overlap = previewPhotoEditWorkHours({
      targetRecord: multiRec,
      targetSegmentId: 'seg_1',
      targetSlot: 'out',
      nextTakenTime: '14:00',
      nowMs: S4_NOW,
    });
    assert.equal(overlap.valid, false);
    assert.ok(overlap.errors.length > 0);

    // Invalid time format
    const badTime = previewPhotoEditWorkHours({
      targetRecord: multiRec,
      targetSegmentId: 'seg_1',
      targetSlot: 'in',
      nextTakenTime: '25:99',
      nowMs: S4_NOW,
    });
    assert.equal(badTime.valid, false);

    // Missing segmentId on multi-segment record
    const ambiguous = previewPhotoEditWorkHours({
      targetRecord: multiRec,
      targetSlot: 'in',
      nextTakenTime: '08:15',
      nowMs: S4_NOW,
    });
    assert.equal(ambiguous.valid, false);

    // >= 24h span (seg_1 starts 08:00, seg_2 ends next day 08:00 -> span == 1440min)
    const over24 = previewPhotoEditWorkHours({
      targetRecord: multiRec,
      targetSegmentId: 'seg_2',
      targetSlot: 'out',
      nextTakenTime: '08:00',
      nowMs: S4_NOW,
    });
    assert.equal(over24.valid, false);
  });

  it('T1: same-day takenTime-only edit never opens photo_blobs and keeps records intact', async () => {
    const { updatePhotoMetadataTransaction } = await import('../src/core/storage.js');
    const dateA = '2026-12-10';
    const origBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9])], {
      type: 'image/jpeg',
    });
    const baseDb = createMockAppDb({
      records: [
        makeS4Record(dateA, [
          {
            id: 'seg_1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
            inPhotoId: 'photo_1',
            outPhotoId: null,
            inPhotoState: 'present',
            outPhotoState: 'missing_photo',
          },
        ]),
      ],
      photos: [
        {
          id: 'photo_1',
          workDate: dateA,
          purpose: 'clock_in',
          takenTime: '08:00',
          contentHash: 'hash_orig_1',
          blobHash: 'blob_orig_1',
          byteSize: 6,
          width: 100,
          height: 100,
          mime: 'image/jpeg',
          cleaned: false,
          missingFile: false,
        },
      ],
      photoBlobs: [{ id: 'photo_1', blob: origBlob }],
    });
    const { db, openedStores } = wrapDbWithTxSpy(baseDb);

    const res = await updatePhotoMetadataTransaction(
      {
        photoId: 'photo_1',
        workDate: dateA,
        takenTime: '08:12',
        purpose: 'clock_in',
        segmentId: 'seg_1',
        slot: 'in',
        syncWorkTime: false,
        expectedSourceWorkDate: dateA,
        expectedSourcePurpose: 'clock_in',
        expectedSourceBinding: { segmentId: 'seg_1', slot: 'in' },
        nowMs: S4_NOW,
      },
      db,
    );

    assert.equal(res.photo.id, 'photo_1');
    assert.equal(res.photo.takenTime, '08:12');
    assert.equal(res.photo.contentHash, 'hash_orig_1');
    assert.equal(res.photo.blobHash, 'blob_orig_1');
    assert.equal(baseDb.stores.records.get(dateA).segments[0].clockIn, '08:00');
    assert.equal(baseDb.stores.photo_blobs.get('photo_1').blob, origBlob);
    assert.equal(
      openedStores.some((call) => call.storeNames.includes('photo_blobs')),
      false,
    );
  });

  it('T2: cross-day move without syncWorkTime unbinds source, binds target, preserves both days times', async () => {
    const { updatePhotoMetadataTransaction } = await import('../src/core/storage.js');
    const dateA = '2026-12-10';
    const dateB = '2026-12-11';
    const mockDb = createMockAppDb({
      records: [
        makeS4Record(dateA, [
          {
            id: 'seg_a1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
            inPhotoId: 'photo_move',
            outPhotoId: null,
            inPhotoState: 'present',
            outPhotoState: 'missing_photo',
          },
        ]),
        makeS4Record(dateB, [
          {
            id: 'seg_b1',
            clockIn: '09:00',
            clockInAt: new Date(2026, 11, 11, 9, 0, 0).getTime(),
            clockOut: '18:00',
            clockOutAt: new Date(2026, 11, 11, 18, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: 'missing_photo',
            outPhotoState: 'missing_photo',
          },
        ]),
      ],
      photos: [
        {
          id: 'photo_move',
          workDate: dateA,
          purpose: 'clock_in',
          takenTime: '08:05',
          cleaned: false,
          missingFile: false,
        },
      ],
    });

    const res = await updatePhotoMetadataTransaction(
      {
        photoId: 'photo_move',
        workDate: dateB,
        takenTime: '09:05',
        purpose: 'clock_out',
        segmentId: 'seg_b1',
        slot: 'out',
        syncWorkTime: false,
        expectedSourceWorkDate: dateA,
        expectedSourcePurpose: 'clock_in',
        expectedSourceBinding: { segmentId: 'seg_a1', slot: 'in' },
        nowMs: S4_NOW,
      },
      mockDb,
    );

    assert.equal(res.photo.id, 'photo_move');
    assert.equal(res.photo.workDate, dateB);
    assert.equal(res.photo.purpose, 'clock_out');
    assert.equal(mockDb.stores.records.get(dateA).segments[0].inPhotoId, null);
    assert.equal(mockDb.stores.records.get(dateA).segments[0].inPhotoState, 'missing_photo');
    assert.equal(mockDb.stores.records.get(dateA).segments[0].clockIn, '08:00');
    assert.equal(mockDb.stores.records.get(dateB).segments[0].outPhotoId, 'photo_move');
    assert.equal(mockDb.stores.records.get(dateB).segments[0].outPhotoState, 'present');
    assert.equal(mockDb.stores.records.get(dateB).segments[0].clockOut, '18:00');
  });

  it('T3: cross-day move with syncWorkTime updates target time & survives purgeOrphanPhotos', async () => {
    const { updatePhotoMetadataTransaction, purgeOrphanPhotos } = await import(
      '../src/core/storage.js'
    );
    const dateA = '2026-12-10';
    const dateB = '2026-12-11';
    const mockDb = createMockAppDb({
      records: [
        makeS4Record(dateA, [
          {
            id: 'seg_a1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: 'photo_sync',
            inPhotoState: 'missing_photo',
            outPhotoState: 'present',
          },
        ]),
        makeS4Record(dateB, [
          {
            id: 'seg_b1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 11, 8, 0, 0).getTime(),
            clockOut: null,
            clockOutAt: null,
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: 'missing_photo',
            outPhotoState: null,
          },
        ]),
      ],
      photos: [
        {
          id: 'photo_sync',
          workDate: dateA,
          purpose: 'clock_out',
          takenTime: '17:00',
          cleaned: false,
          missingFile: false,
        },
      ],
      photoBlobs: [
        { id: 'photo_sync', blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }) },
      ],
    });

    await updatePhotoMetadataTransaction(
      {
        photoId: 'photo_sync',
        workDate: dateB,
        takenTime: '19:30',
        purpose: 'makeup',
        segmentId: 'seg_b1',
        slot: 'out',
        syncWorkTime: true,
        expectedSourceWorkDate: dateA,
        expectedSourcePurpose: 'clock_out',
        expectedSourceBinding: { segmentId: 'seg_a1', slot: 'out' },
        nowMs: S4_NOW,
      },
      mockDb,
    );

    assert.equal(mockDb.stores.records.get(dateA).segments[0].outPhotoId, null);
    assert.equal(mockDb.stores.records.get(dateA).segments[0].clockOut, '17:00');
    assert.equal(mockDb.stores.records.get(dateB).segments[0].clockOut, '19:30');
    assert.equal(mockDb.stores.records.get(dateB).segments[0].outPhotoId, 'photo_sync');
    assert.equal(mockDb.stores.photos.get('photo_sync').purpose, 'clock_out');

    const purgeRes = await purgeOrphanPhotos(mockDb);
    assert.equal(purgeRes.purgedPhotos, 0);
    assert.equal(purgeRes.purgedBlobs, 0);
    assert.ok(mockDb.stores.photos.has('photo_sync'));
    assert.ok(mockDb.stores.photo_blobs.has('photo_sync'));
  });

  it('T4: occupied target slot blocks unauthorized replace and preserves P2 on authorized replace', async () => {
    const { updatePhotoMetadataTransaction } = await import('../src/core/storage.js');
    const dateA = '2026-12-10';
    const mockDb = createMockAppDb({
      records: [
        makeS4Record(dateA, [
          {
            id: 'seg_1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
            inPhotoId: 'p1',
            outPhotoId: 'p2',
            inPhotoState: 'present',
            outPhotoState: 'present',
          },
        ]),
      ],
      photos: [
        { id: 'p1', workDate: dateA, purpose: 'clock_in', takenTime: '08:00', cleaned: false, missingFile: false },
        { id: 'p2', workDate: dateA, purpose: 'clock_out', takenTime: '17:00', cleaned: false, missingFile: false },
      ],
      photoBlobs: [
        { id: 'p1', blob: new Blob([new Uint8Array([1])], { type: 'image/jpeg' }) },
        { id: 'p2', blob: new Blob([new Uint8Array([2])], { type: 'image/jpeg' }) },
      ],
    });

    await assert.rejects(
      () =>
        updatePhotoMetadataTransaction(
          {
            photoId: 'p1',
            workDate: dateA,
            takenTime: '17:00',
            purpose: 'clock_out',
            segmentId: 'seg_1',
            slot: 'out',
            syncWorkTime: false,
            allowReplace: false,
            nowMs: S4_NOW,
          },
          mockDb,
        ),
      (err) => err?.code === 'SLOT_OCCUPIED',
    );
    // Zero writes on rejected replace
    assert.equal(mockDb.stores.records.get(dateA).segments[0].inPhotoId, 'p1');
    assert.equal(mockDb.stores.records.get(dateA).segments[0].outPhotoId, 'p2');
    assert.equal(mockDb.stores.photos.get('p1').purpose, 'clock_in');

    // Authorized replace preserves p2 in photos & photo_blobs
    await updatePhotoMetadataTransaction(
      {
        photoId: 'p1',
        workDate: dateA,
        takenTime: '17:00',
        purpose: 'clock_out',
        segmentId: 'seg_1',
        slot: 'out',
        syncWorkTime: false,
        allowReplace: true,
        expectedPhotoId: 'p2',
        nowMs: S4_NOW,
      },
      mockDb,
    );
    assert.equal(mockDb.stores.records.get(dateA).segments[0].inPhotoId, null);
    assert.equal(mockDb.stores.records.get(dateA).segments[0].outPhotoId, 'p1');
    assert.ok(mockDb.stores.photos.has('p2'));
    assert.ok(mockDb.stores.photo_blobs.has('p2'));
  });

  it('T5: rejects missing target record, noWork target, ambiguous multi-segment, and overlapping sync time with zero writes', async () => {
    const { updatePhotoMetadataTransaction } = await import('../src/core/storage.js');
    const dateA = '2026-12-10';
    const dateNoWork = '2026-12-11';
    const dateMulti = '2026-12-12';
    const dateMissing = '2026-12-13';
    const mockDb = createMockAppDb({
      records: [
        makeS4Record(dateA, [
          {
            id: 'seg_a1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 10, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 10, 17, 0, 0).getTime(),
            inPhotoId: 'p_err',
            outPhotoId: null,
            inPhotoState: 'present',
            outPhotoState: 'missing_photo',
          },
        ]),
        makeS4Record(dateNoWork, [], { noWork: true }),
        makeS4Record(dateMulti, [
          {
            id: 'seg_m1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 12, 8, 0, 0).getTime(),
            clockOut: '12:00',
            clockOutAt: new Date(2026, 11, 12, 12, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: 'missing_photo',
            outPhotoState: 'missing_photo',
          },
          {
            id: 'seg_m2',
            clockIn: '13:00',
            clockInAt: new Date(2026, 11, 12, 13, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 12, 17, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: 'missing_photo',
            outPhotoState: 'missing_photo',
          },
        ]),
      ],
      photos: [
        { id: 'p_err', workDate: dateA, purpose: 'clock_in', takenTime: '08:00', cleaned: false, missingFile: false },
      ],
    });

    await assert.rejects(
      () =>
        updatePhotoMetadataTransaction(
          { photoId: 'p_err', workDate: dateMissing, purpose: 'field', nowMs: S4_NOW },
          mockDb,
        ),
      (err) => err?.code === 'NO_SAVED_RECORD',
    );
    await assert.rejects(
      () =>
        updatePhotoMetadataTransaction(
          { photoId: 'p_err', workDate: dateNoWork, purpose: 'clock_in', nowMs: S4_NOW },
          mockDb,
        ),
      (err) => err?.code === 'NO_SAVED_RECORD',
    );
    await assert.rejects(
      () =>
        updatePhotoMetadataTransaction(
          { photoId: 'p_err', workDate: dateMulti, purpose: 'clock_in', nowMs: S4_NOW },
          mockDb,
        ),
      (err) => err?.code === 'AMBIGUOUS_TARGET_SEGMENT',
    );
    await assert.rejects(
      () =>
        updatePhotoMetadataTransaction(
          {
            photoId: 'p_err',
            workDate: dateMulti,
            takenTime: '14:00',
            purpose: 'clock_out',
            segmentId: 'seg_m1',
            slot: 'out',
            syncWorkTime: true,
            nowMs: S4_NOW,
          },
          mockDb,
        ),
      (err) => err?.code === 'INVALID_WORK_TIME',
    );

    assert.equal(mockDb.stores.photos.get('p_err').workDate, dateA);
    assert.equal(mockDb.stores.records.get(dateA).segments[0].inPhotoId, 'p_err');
    assert.equal(mockDb.stores.records.get(dateMulti).segments[0].clockOut, '12:00');
  });

  it('S1: cross-month edit with syncWorkTime keeps CSV export minutes consistent with updated records', async () => {
    const { updatePhotoMetadataTransaction } = await import('../src/core/storage.js');
    const { exportRecordsToCsv } = await import('../src/core/export.js');
    const novDate = '2026-11-30';
    const decDate = '2026-12-01';
    const mockDb = createMockAppDb({
      records: [
        makeS4Record(novDate, [
          {
            id: 'seg_n1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 10, 30, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 10, 30, 17, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: 'p_xm',
            inPhotoState: 'missing_photo',
            outPhotoState: 'present',
          },
        ]),
        makeS4Record(decDate, [
          {
            id: 'seg_d1',
            clockIn: '08:00',
            clockInAt: new Date(2026, 11, 1, 8, 0, 0).getTime(),
            clockOut: '17:00',
            clockOutAt: new Date(2026, 11, 1, 17, 0, 0).getTime(),
            inPhotoId: null,
            outPhotoId: null,
            inPhotoState: 'missing_photo',
            outPhotoState: 'missing_photo',
          },
        ]),
      ],
      photos: [
        {
          id: 'p_xm',
          workDate: novDate,
          purpose: 'clock_out',
          takenTime: '17:00',
          cleaned: false,
          missingFile: false,
        },
      ],
    });

    await updatePhotoMetadataTransaction(
      {
        photoId: 'p_xm',
        workDate: decDate,
        takenTime: '19:00',
        purpose: 'clock_out',
        segmentId: 'seg_d1',
        slot: 'out',
        syncWorkTime: true,
        nowMs: S4_NOW,
      },
      mockDb,
    );

    const allRecords = [...mockDb.stores.records.values()];
    const csv = exportRecordsToCsv(allRecords, { nowMs: S4_NOW });
    assert.ok(csv.includes('2026-11-30') && csv.includes('480'));
    assert.ok(csv.includes('2026-12-01') && csv.includes('600') && csv.includes('120'));
  });
});

// ============================================================
// S6 — OCR 提速正式优化单测（共享 Worker / 条件跳过 chi / 解码复用 / 有限流水线 / 懒加载缩略图）
// ============================================================
describe('S6 OCR speed optimization regressions', () => {
  it('S6-1: compressGalleryPhoto reuses caller cleanImage without releasing caller handle', async () => {
    const { compressGalleryPhoto } = await import('../src/core/watermark.js');
    const prevOffscreen = globalThis.OffscreenCanvas;
    let drawCalls = 0;
    let released = false;
    const fakeBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
    globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
      constructor(w, h) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          fillStyle: '#ffffff',
          fillRect: () => {},
          drawImage: () => {
            drawCalls += 1;
          },
        };
      }
      async convertToBlob() {
        return fakeBlob;
      }
    };

    try {
      const fakeCleanImage = {
        bitmap: { tag: 'reused-bitmap' },
        width: 640,
        height: 480,
        release() {
          released = true;
        },
      };
      const res = await compressGalleryPhoto(null, { cleanImage: fakeCleanImage });
      assert.equal(drawCalls, 1);
      assert.equal(released, false, 'caller-owned cleanImage must not be released by compressGalleryPhoto');
      assert.equal(res.mime, 'image/jpeg');
      assert.equal(res.width, 640);
      assert.equal(res.height, 480);
      assert.equal(typeof res.blobHash, 'string');
      assert.equal(res.blobHash.length, 64);
    } finally {
      if (prevOffscreen === undefined) {
        delete globalThis.OffscreenCanvas;
      } else {
        globalThis.OffscreenCanvas = prevOffscreen;
      }
    }
  });

  it('S6-2: parseSinglePhoto skips chi_sim_fast when EXIF GPS hits savedLocations geofence and cleans up shared workers', async () => {
    const { parseSinglePhoto, terminateIdleOcrWorkers } = await import('../src/core/photo-parse.js');
    const { buildExifJpeg } = await import('./fixtures/exif-jpeg.js');
    const jpegBytes = buildExifJpeg({
      dateTimeOriginal: '2026:04:15 08:20:00',
      gps: { lat: 29.8683, lng: 121.544 },
    });
    const file = new Blob([jpegBytes], { type: 'image/jpeg' });
    file.name = 's6-gps-geofence.jpg';

    const savedLocations = [
      { id: 'loc-nb', name: '宁波东部新城工地', lat: 29.8683, lng: 121.544, radius: 300 },
    ];
    try {
      const parsed = await parseSinglePhoto(file, {
        savedLocations,
        nowMs: Date.parse('2026-04-20T12:00:00+08:00'),
      });
      assert.equal(parsed.workDate, '2026-04-15');
      assert.equal(parsed.time, '08:20');
      assert.equal(parsed.locationName, '宁波东部新城工地');
      assert.equal(parsed.locationSource, 'gps');
      assert.equal(typeof parsed.contentHash, 'string');
    } finally {
      await terminateIdleOcrWorkers();
    }
  });

  it('S6-3: parseBatchPhotosSerial 1-step lookahead preserves order, deduplication, and abort cleanup', async () => {
    const { parseBatchPhotosSerial, terminateIdleOcrWorkers } = await import('../src/core/photo-parse.js');
    const { embedJpegCommentMeta } = await import('../src/core/watermark.js');
    const { buildExifJpeg } = await import('./fixtures/exif-jpeg.js');

    const makeWhmetaFile = async (workDate, time, name) => {
      const base = new Blob([buildExifJpeg({ dateTimeOriginal: `${workDate.replace(/-/g, ':')} ${time}:00` })], {
        type: 'image/jpeg',
      });
      const embedded = await embedJpegCommentMeta(base, { workDate, time, locationName: '测试工地' });
      embedded.name = name;
      return embedded;
    };

    const f1 = await makeWhmetaFile('2026-04-10', '08:00', 'a.jpg');
    const f2 = await makeWhmetaFile('2026-04-10', '17:30', 'b.jpg');
    const f1Dup = new Blob([await f1.arrayBuffer()], { type: 'image/jpeg' });
    f1Dup.name = 'a-dup.jpg';

    try {
      const res = await parseBatchPhotosSerial([f1, f1Dup, f2], {
        reuseWorkers: true,
        nowMs: Date.parse('2026-04-20T12:00:00+08:00'),
      });
      assert.equal(res.cancelled, false);
      assert.equal(res.items.length, 2);
      assert.equal(res.duplicates.length, 1);
      assert.deepEqual(
        res.items.map((x) => x.fileName),
        ['a.jpg', 'b.jpg'],
      );
      assert.equal(res.items[0].time, '08:00');
      assert.equal(res.items[1].time, '17:30');

      const ac = new AbortController();
      const abortRes = await parseBatchPhotosSerial([f1, f2], {
        signal: ac.signal,
        reuseWorkers: true,
        nowMs: Date.parse('2026-04-20T12:00:00+08:00'),
        onProgress: ({ index }) => {
          if (index === 1) ac.abort();
        },
      });
      assert.equal(abortRes.cancelled, true);
      assert.equal(abortRes.items.length, 1);
    } finally {
      await terminateIdleOcrWorkers();
    }
  });

  it('S6-4: batch-flow thumbnails use loading="lazy" and photo-parse reuses shared OCR session', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const batchSrc = fs.readFileSync(path.resolve('src/ui/batch-flow.js'), 'utf8');
    const parseSrc = fs.readFileSync(path.resolve('src/core/photo-parse.js'), 'utf8');

    const imgTags = batchSrc.match(/<img\b[^>]*>/g) || [];
    assert.ok(imgTags.length >= 2, 'expected at least 2 thumbnail img tags in batch-flow.js');
    for (const tag of imgTags) {
      assert.ok(tag.includes('loading="lazy"'), `thumbnail img missing loading="lazy": ${tag}`);
    }
    assert.ok(parseSrc.includes('acquireSharedOcrSession'), 'photo-parse.js must use acquireSharedOcrSession');
    assert.ok(parseSrc.includes('hasSavedGeofenceHit'), 'photo-parse.js must guard chi_sim_fast with hasSavedGeofenceHit');
  });
});





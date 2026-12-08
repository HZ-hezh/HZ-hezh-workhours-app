/**
 * Offline GPS geofence matching, initial location resolution, browser geolocation
 * wrapper, and confirm-time saved-location deduplication.
 * Zero external map APIs or network calls.
 */

import { isValidTimestampMs } from './validate.js';

export const HIGH_ACCURACY_MAX_METERS = 200;
export const DEFAULT_GEOFENCE_RADIUS = 300;

export const LOCATION_SOURCE_LABELS = Object.freeze({
  gps: 'GPS 匹配',
  last: '上次地点',
  manual: '手动',
  empty: '未填写',
});

const EARTH_MEAN_RADIUS_METERS = 6371000;

function isValidLat(lat) {
  return typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90;
}

function isValidLng(lng) {
  return typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180;
}

function isValidAccuracy(accuracy) {
  return typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0;
}

function isValidRadius(radius) {
  return typeof radius === 'number' && Number.isFinite(radius) && radius > 0;
}

function isValidCoords(coords) {
  return (
    coords !== null &&
    typeof coords === 'object' &&
    isValidLat(coords.lat) &&
    isValidLng(coords.lng) &&
    isValidAccuracy(coords.accuracy)
  );
}

function isHighAccuracyCoords(coords) {
  return isValidCoords(coords) && coords.accuracy <= HIGH_ACCURACY_MAX_METERS;
}

/**
 * Computes great-circle distance in meters between two WGS-84 coordinates.
 */
export function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  if (!isValidLat(lat1) || !isValidLng(lng1) || !isValidLat(lat2) || !isValidLng(lng2)) {
    throw new RangeError(
      `Invalid coordinates for haversineDistanceMeters: (${lat1}, ${lng1}) -> (${lat2}, ${lng2})`,
    );
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const radLat1 = toRad(lat1);
  const radLat2 = toRad(lat2);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const a = sinDLat * sinDLat + Math.cos(radLat1) * Math.cos(radLat2) * sinDLng * sinDLng;
  const clampedA = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
  return EARTH_MEAN_RADIUS_METERS * c;
}

/**
 * Matches a GPS reading against saved geofence locations.
 * Only high-accuracy readings (accuracy <= 200m) participate in geofence matching.
 * Returns all matches within loc.radius sorted by distance ascending, then lastUsedAt descending.
 */
export function matchGeofences(coords, savedLocations = []) {
  const accuracy = isValidAccuracy(coords?.accuracy) ? coords.accuracy : null;
  const isHighAccuracy = isHighAccuracyCoords(coords);

  if (!isHighAccuracy) {
    return {
      isHighAccuracy: false,
      accuracy,
      bestMatch: null,
      allMatches: [],
    };
  }

  const matches = [];
  if (Array.isArray(savedLocations)) {
    for (const loc of savedLocations) {
      if (
        !loc ||
        typeof loc !== 'object' ||
        !isValidLat(loc.lat) ||
        !isValidLng(loc.lng) ||
        !isValidRadius(loc.radius)
      ) {
        continue;
      }
      const distance = haversineDistanceMeters(coords.lat, coords.lng, loc.lat, loc.lng);
      if (distance <= loc.radius) {
        matches.push({ location: loc, distance });
      }
    }
  }

  matches.sort((a, b) => {
    if (a.distance !== b.distance) {
      return a.distance - b.distance;
    }
    const lastA = typeof a.location.lastUsedAt === 'number' && Number.isFinite(a.location.lastUsedAt)
      ? a.location.lastUsedAt
      : 0;
    const lastB = typeof b.location.lastUsedAt === 'number' && Number.isFinite(b.location.lastUsedAt)
      ? b.location.lastUsedAt
      : 0;
    return lastB - lastA;
  });

  return {
    isHighAccuracy: true,
    accuracy: coords.accuracy,
    bestMatch: matches[0] ?? null,
    allMatches: matches,
  };
}

function findMostRecentSavedLocationName(savedLocations) {
  if (!Array.isArray(savedLocations) || savedLocations.length === 0) {
    return '';
  }
  let bestName = '';
  let bestLastUsedAt = -Infinity;

  for (const loc of savedLocations) {
    if (!loc || typeof loc !== 'object' || typeof loc.name !== 'string') {
      continue;
    }
    const trimmed = loc.name.trim();
    if (!trimmed) {
      continue;
    }
    const lastUsedAt =
      typeof loc.lastUsedAt === 'number' && Number.isFinite(loc.lastUsedAt) ? loc.lastUsedAt : 0;
    if (lastUsedAt > bestLastUsedAt) {
      bestLastUsedAt = lastUsedAt;
      bestName = trimmed;
    }
  }
  return bestName;
}

/**
 * Resolves the initial location suggestion when opening the clock-in/out sheet.
 * Priority: high-accuracy GPS geofence match -> most recently used saved location ->
 * lastLocationName -> empty (never blocks 2-step clock-in!).
 */
export function resolveInitialLocation(gpsResult, savedLocations = [], lastLocationName = '') {
  const hasGpsCoords = Boolean(gpsResult?.ok && isValidCoords(gpsResult.coords));
  const coords = hasGpsCoords ? gpsResult.coords : null;

  let isHighAccuracy = false;
  if (hasGpsCoords) {
    const match = matchGeofences(coords, savedLocations);
    isHighAccuracy = match.isHighAccuracy;
    if (match.bestMatch) {
      return {
        name: match.bestMatch.location.name,
        source: 'gps',
        allMatches: match.allMatches,
        coords,
        isHighAccuracy: true,
        gpsStatusText: '已按定位匹配常用地点',
      };
    }
  }

  const recentSavedName = findMostRecentSavedLocationName(savedLocations);
  const trimmedLast = typeof lastLocationName === 'string' ? lastLocationName.trim() : '';
  const fallbackName = recentSavedName || trimmedLast;

  if (fallbackName) {
    let gpsStatusText = '未获取到定位，已使用上次地点';
    if (hasGpsCoords) {
      gpsStatusText = isHighAccuracy
        ? '当前位置未匹配常用地点，已使用上次地点'
        : '定位精度不足，已使用上次地点';
    }
    return {
      name: fallbackName,
      source: 'last',
      allMatches: [],
      coords,
      isHighAccuracy,
      gpsStatusText,
    };
  }

  return {
    name: '',
    source: 'empty',
    allMatches: [],
    coords,
    isHighAccuracy,
    gpsStatusText: '未获取到常用地点，可直接保存',
  };
}

/**
 * Offline browser navigator.geolocation.getCurrentPosition wrapper with guaranteed timeout.
 * Never rejects; resolves { ok: true, coords } or { ok: false, reason }.
 */
export function requestBrowserPosition({ timeoutMs = 4500 } = {}) {
  const safeTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.round(timeoutMs)
      : 4500;

  if (
    typeof navigator === 'undefined' ||
    !navigator.geolocation ||
    typeof navigator.geolocation.getCurrentPosition !== 'function'
  ) {
    return Promise.resolve({ ok: false, reason: 'unsupported' });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timerId);
      resolve(result);
    };

    const timerId = setTimeout(() => {
      finish({ ok: false, reason: 'timeout' });
    }, safeTimeout);

    try {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const lat = position?.coords?.latitude;
          const lng = position?.coords?.longitude;
          const accuracy = position?.coords?.accuracy;
          const coords = { lat, lng, accuracy };
          if (isValidCoords(coords)) {
            finish({ ok: true, coords });
          } else {
            finish({ ok: false, reason: 'invalid_coords' });
          }
        },
        (err) => {
          const code = err?.code;
          let reason = 'error';
          if (code === 1) {
            reason = 'denied';
          } else if (code === 2) {
            reason = 'unavailable';
          } else if (code === 3) {
            reason = 'timeout';
          }
          finish({ ok: false, reason });
        },
        {
          enableHighAccuracy: true,
          timeout: safeTimeout,
          maximumAge: 30000,
        },
      );
    } catch {
      finish({ ok: false, reason: 'error' });
    }
  });
}

function createDefaultLocationId(nowMs) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `loc_${nowMs}_${rand}`;
}

/**
 * Pure confirm-time geofence upsert with deduplication.
 * Called ONLY when the user confirms saving a record.
 * - Trimmed empty name -> action: 'none'
 * - Existing location with same trimmed name AND (no high-accuracy coords OR within its radius)
 *   -> updates ONLY lastUsedAt (no duplicate inserted), action: 'updated'
 * - Otherwise with high-accuracy coords (accuracy <= 200m)
 *   -> inserts new geofence entry, action: 'inserted'
 * - Otherwise without high-accuracy coords
 *   -> does not create an invalid geofence entry, returns action: 'manual_name_only'
 */
export function upsertLocationOnConfirm(
  savedLocations = [],
  {
    name,
    coords = null,
    radius = DEFAULT_GEOFENCE_RADIUS,
    nowMs = Date.now(),
    idGenerator,
  } = {},
) {
  const baseList = Array.isArray(savedLocations)
    ? savedLocations.map((loc) => ({ ...loc }))
    : [];
  const trimmedName = typeof name === 'string' ? name.trim() : '';

  if (!trimmedName) {
    return {
      updatedLocations: baseList,
      savedLocation: null,
      action: 'none',
    };
  }

  const safeNowMs = isValidTimestampMs(nowMs) ? nowMs : Math.trunc(Date.now());
  const safeRadius = isValidRadius(radius) ? radius : DEFAULT_GEOFENCE_RADIUS;
  const hasHighAccuracy = isHighAccuracyCoords(coords);

  let matchIndex = -1;
  let bestMatchMetric = Infinity;

  for (let i = 0; i < baseList.length; i += 1) {
    const loc = baseList[i];
    if (!loc || typeof loc.name !== 'string' || loc.name.trim() !== trimmedName) {
      continue;
    }

    if (!hasHighAccuracy) {
      // Without high-accuracy coords, prefer updating the most recently used entry with same name
      const recencyScore =
        -(typeof loc.lastUsedAt === 'number' && Number.isFinite(loc.lastUsedAt)
          ? loc.lastUsedAt
          : 0);
      if (recencyScore < bestMatchMetric) {
        bestMatchMetric = recencyScore;
        matchIndex = i;
      }
      continue;
    }

    if (isValidLat(loc.lat) && isValidLng(loc.lng) && isValidRadius(loc.radius)) {
      const dist = haversineDistanceMeters(coords.lat, coords.lng, loc.lat, loc.lng);
      if (dist <= loc.radius && dist < bestMatchMetric) {
        bestMatchMetric = dist;
        matchIndex = i;
      }
    } else if (loc.lat === null && loc.lng === null && bestMatchMetric === Infinity) {
      matchIndex = i;
    }
  }

  if (matchIndex !== -1) {
    const prevLoc = baseList[matchIndex];
    const shouldBindCoords = hasHighAccuracy && prevLoc.lat === null && prevLoc.lng === null;
    const updatedLoc = {
      ...prevLoc,
      name: trimmedName,
      ...(shouldBindCoords ? { lat: coords.lat, lng: coords.lng } : {}),
      lastUsedAt: safeNowMs,
    };
    baseList[matchIndex] = updatedLoc;
    return {
      updatedLocations: baseList,
      savedLocation: updatedLoc,
      action: 'updated',
    };
  }

  if (hasHighAccuracy) {
    const rawId =
      typeof idGenerator === 'function' ? idGenerator() : createDefaultLocationId(safeNowMs);
    const id =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? rawId.trim()
        : createDefaultLocationId(safeNowMs);
    const newLocation = {
      id,
      name: trimmedName,
      lat: coords.lat,
      lng: coords.lng,
      radius: safeRadius,
      lastUsedAt: safeNowMs,
    };
    baseList.push(newLocation);
    return {
      updatedLocations: baseList,
      savedLocation: newLocation,
      action: 'inserted',
    };
  }

  return {
    updatedLocations: baseList,
    savedLocation: null,
    action: 'manual_name_only',
  };
}

// ============================================================================
// Reverse Geocoding (Geofence First -> Grid Cache -> Online Keyless Providers)
// ============================================================================

const REVERSE_GEO_CACHE = new Map();
const MAX_REVERSE_GEO_CACHE_SIZE = 200;

function makeGridCacheKey(lat, lng) {
  return `${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;
}

export function clearReverseGeocodeCache() {
  REVERSE_GEO_CACHE.clear();
}

function dedupeOrderedParts(parts) {
  const out = [];
  for (const raw of parts) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!s) continue;
    if (out.some((prev) => prev.includes(s) || s.includes(prev))) {
      // Keep the longer/more specific string if one contains the other
      const idx = out.findIndex((prev) => s.includes(prev) && s.length > prev.length);
      if (idx !== -1) {
        out[idx] = s;
      }
      continue;
    }
    out.push(s);
  }
  return out;
}

/**
 * Formats an OpenStreetMap Nominatim JSON response into a concise Chinese street address.
 */
export function formatChineseAddressFromNominatim(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }
  const addr = data.address && typeof data.address === 'object' ? data.address : {};
  const city = addr.city || addr.town || addr.municipality || addr.state || '';
  const district = addr.city_district || addr.district || addr.county || addr.suburb || '';
  const road = addr.road || addr.pedestrian || addr.footway || addr.neighbourhood || '';
  const houseNumber = addr.house_number ? `${addr.house_number}号` : '';
  const poi = data.name && data.name !== road && data.name !== district ? data.name : '';

  const roadWithNo = road && houseNumber && !road.includes(addr.house_number)
    ? `${road}${houseNumber}`
    : road;

  const parts = dedupeOrderedParts([city, district, roadWithNo, poi]);
  if (parts.length > 0) {
    return parts.join('').slice(0, 48);
  }

  if (typeof data.display_name === 'string' && data.display_name.trim()) {
    const segs = data.display_name
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return segs.slice(0, 3).reverse().join('').slice(0, 48);
  }
  return '';
}

/**
 * Formats a BigDataCloud client reverse-geocode JSON response into a concise Chinese address.
 */
export function formatChineseAddressFromBigDataCloud(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }
  const province = typeof data.principalSubdivision === 'string' ? data.principalSubdivision : '';
  const city = typeof data.city === 'string' ? data.city : '';
  const locality = typeof data.locality === 'string' ? data.locality : '';
  const parts = dedupeOrderedParts([province, city, locality]);
  return parts.join('').slice(0, 48);
}

async function fetchJsonWithTimeout(fetchFn, url, timeoutMs, headers = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timerId = null;
  try {
    if (controller) {
      timerId = setTimeout(() => controller.abort(), timeoutMs);
    }
    const res = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller ? controller.signal : undefined,
    });
    if (!res || !res.ok) {
      return { ok: false, reason: 'http_error', status: res?.status ?? 0 };
    }
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return { ok: false, reason: isAbort ? 'timeout' : 'network_error' };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Resolves coordinates { lat, lng } to a human-readable Chinese address.
 * Order: saved geofences (0 network) -> local ~110m grid cache -> online keyless reverse geocode
 * (Nominatim street-level, fallback BigDataCloud) with strict AbortController timeout.
 * Never throws and never hangs when offline or blocked.
 */
export async function reverseGeocodeCoords(
  coords,
  {
    savedLocations = [],
    fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
    timeoutMs = 3500,
    onLine = typeof navigator !== 'undefined' ? navigator.onLine : true,
    skipCache = false,
  } = {},
) {
  const lat = coords?.lat ?? coords?.latitude;
  const lng = coords?.lng ?? coords?.longitude;
  if (!isValidLat(lat) || !isValidLng(lng)) {
    return {
      ok: false,
      address: '',
      source: 'empty',
      provider: null,
      reason: 'invalid_coords',
      statusText: '坐标无效，可手动填写地点',
    };
  }

  // 1. Saved geofences first (instant, 0 network, preserves custom job-site names)
  const accuracy = isValidAccuracy(coords?.accuracy) ? coords.accuracy : 10;
  const fenceMatch = matchGeofences({ lat, lng, accuracy }, savedLocations);
  if (fenceMatch.bestMatch) {
    return {
      ok: true,
      address: fenceMatch.bestMatch.location.name,
      source: 'gps',
      provider: 'geofence',
      allMatches: fenceMatch.allMatches,
      reason: 'geofence_match',
      statusText: '已按定位匹配常用地点',
    };
  }

  // 2. Local grid cache (~110m cell)
  const cacheKey = makeGridCacheKey(lat, lng);
  if (!skipCache && REVERSE_GEO_CACHE.has(cacheKey)) {
    const cachedAddr = REVERSE_GEO_CACHE.get(cacheKey);
    return {
      ok: true,
      address: cachedAddr,
      source: 'gps',
      provider: 'cache',
      allMatches: [],
      reason: 'cache_hit',
      statusText: '已获取当前位置地址',
    };
  }

  // 3. Offline short-circuit (zero waiting, clear status)
  if (onLine === false) {
    return {
      ok: false,
      address: '',
      source: 'empty',
      provider: null,
      allMatches: [],
      reason: 'offline',
      statusText: '当前离线，无法解析街道地址（已记录定位，可手动填写或选常用地点）',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      address: '',
      source: 'empty',
      provider: null,
      allMatches: [],
      reason: 'unsupported',
      statusText: '当前环境不支持在线地址解析，可手动填写地点',
    };
  }

  const safeTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.round(timeoutMs)
      : 3500;

  // 4. Provider A: OpenStreetMap Nominatim (street-level Chinese address)
  const nomUrl =
    `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
    `&lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}` +
    `&accept-language=zh-CN&zoom=18&addressdetails=1`;
  const nomRes = await fetchJsonWithTimeout(fetchImpl, nomUrl, safeTimeout, {
    Accept: 'application/json',
  });
  if (nomRes.ok) {
    const addr = formatChineseAddressFromNominatim(nomRes.data);
    if (addr) {
      if (REVERSE_GEO_CACHE.size >= MAX_REVERSE_GEO_CACHE_SIZE) {
        const firstKey = REVERSE_GEO_CACHE.keys().next().value;
        REVERSE_GEO_CACHE.delete(firstKey);
      }
      REVERSE_GEO_CACHE.set(cacheKey, addr);
      return {
        ok: true,
        address: addr,
        source: 'gps',
        provider: 'nominatim',
        allMatches: [],
        reason: 'reverse_geocoded',
        statusText: '已获取实时位置地址',
      };
    }
  }

  // 5. Provider B: BigDataCloud keyless client reverse geocode (city/district fallback)
  const bdcUrl =
    `https://api.bigdatacloud.net/data/reverse-geocode-client` +
    `?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lng))}` +
    `&localityLanguage=zh`;
  const bdcRes = await fetchJsonWithTimeout(fetchImpl, bdcUrl, safeTimeout, {
    Accept: 'application/json',
  });
  if (bdcRes.ok) {
    const addr = formatChineseAddressFromBigDataCloud(bdcRes.data);
    if (addr) {
      if (REVERSE_GEO_CACHE.size >= MAX_REVERSE_GEO_CACHE_SIZE) {
        const firstKey = REVERSE_GEO_CACHE.keys().next().value;
        REVERSE_GEO_CACHE.delete(firstKey);
      }
      REVERSE_GEO_CACHE.set(cacheKey, addr);
      return {
        ok: true,
        address: addr,
        source: 'gps',
        provider: 'bigdatacloud',
        allMatches: [],
        reason: 'reverse_geocoded',
        statusText: '已获取实时位置地址',
      };
    }
  }

  const finalReason =
    nomRes.reason === 'timeout' || bdcRes.reason === 'timeout' ? 'timeout' : 'network_error';
  return {
    ok: false,
    address: '',
    source: 'empty',
    provider: null,
    allMatches: [],
    reason: finalReason,
    statusText:
      finalReason === 'timeout'
        ? '定位成功，但地址解析超时（可手动填写地点）'
        : '定位成功，但暂时无法解析街道地址（可手动填写地点）',
  };
}

/**
 * Formats a clear, non-blocking Chinese status hint for live geolocation + reverse geocoding.
 */
export function formatLiveLocationStatus(gpsResult, reverseResult, { onLine = true } = {}) {
  if (!gpsResult) {
    return onLine ? '定位中…' : '当前离线，正在尝试本地定位…';
  }
  if (!gpsResult.ok) {
    if (gpsResult.reason === 'denied') {
      return '定位权限已拒绝，可手动输入地点或点选常用地点';
    }
    if (gpsResult.reason === 'timeout') {
      return onLine ? '定位超时，可手动填写地点' : '当前离线且定位超时，可手动填写地点';
    }
    if (gpsResult.reason === 'unsupported') {
      return '当前设备不支持定位，可手动填写地点';
    }
    return onLine ? '暂时无法获取定位，可手动填写地点' : '当前离线且无定位信号，可手动填写地点';
  }
  if (reverseResult?.ok && reverseResult.address) {
    return reverseResult.provider === 'geofence'
      ? '已按定位匹配常用地点'
      : '已获取实时地址';
  }
  if (reverseResult?.reason === 'offline' || onLine === false) {
    return '当前离线，无法获取在线街道地址（可手动填写或选常用地点）';
  }
  if (reverseResult?.statusText) {
    return reverseResult.statusText;
  }
  return '已获取定位坐标，可手动填写地点';
}

/**
 * Full live location resolution pipeline for watermark camera & clock-in/out:
 * 1. Runs browser geolocation (non-blocking with timeout).
 * 2. Matches saved geofences or reverse-geocodes real Chinese address (short-circuits offline).
 * 3. Falls back gracefully to most recent saved location or empty string with explicit status text.
 */
export async function resolveLiveLocationWithAddress({
  savedLocations = [],
  lastLocationName = '',
  timeoutMs = 4500,
  reverseTimeoutMs = 3500,
  fetchImpl,
  onLine = typeof navigator !== 'undefined' ? navigator.onLine : true,
  getPositionImpl = requestBrowserPosition,
} = {}) {
  const gpsResult = await getPositionImpl({ timeoutMs });

  if (!gpsResult?.ok || !isValidCoords(gpsResult.coords)) {
    const fallback = resolveInitialLocation(gpsResult, savedLocations, lastLocationName);
    const statusText = formatLiveLocationStatus(gpsResult, null, { onLine });
    return {
      ...fallback,
      gpsReason: gpsResult?.reason || 'error',
      reverseReason: null,
      gpsStatusText: fallback.name ? `${statusText}（已默认上次地点）` : statusText,
    };
  }

  const coords = gpsResult.coords;
  const reverseResult = await reverseGeocodeCoords(coords, {
    savedLocations,
    fetchImpl,
    timeoutMs: reverseTimeoutMs,
    onLine,
  });

  if (reverseResult.ok && reverseResult.address) {
    return {
      name: reverseResult.address,
      source: 'gps',
      allMatches: reverseResult.allMatches || [],
      coords,
      isHighAccuracy: isHighAccuracyCoords(coords),
      gpsReason: 'ok',
      reverseReason: reverseResult.reason,
      provider: reverseResult.provider,
      gpsStatusText: formatLiveLocationStatus(gpsResult, reverseResult, { onLine }),
    };
  }

  const fallback = resolveInitialLocation(gpsResult, savedLocations, lastLocationName);
  const statusText = formatLiveLocationStatus(gpsResult, reverseResult, { onLine });
  return {
    ...fallback,
    coords,
    gpsReason: 'ok',
    reverseReason: reverseResult.reason,
    provider: null,
    gpsStatusText: fallback.name ? `${statusText}（已沿用上次地点）` : statusText,
  };
}

/**
 * Formats valid WGS-84 coordinates into a compact user-facing GPS label.
 */
export function formatCoordsLabel(coords) {
  if (!isValidCoords(coords)) return '';
  return `GPS ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`;
}

/**
 * Maps reverse-geocode failure reasons to plain Chinese status text.
 */
export function describeGeocodeFailure(reason) {
  switch (reason) {
    case 'offline':
      return '当前离线，已记录坐标，联网后可解析地址';
    case 'timeout':
      return '网络较慢，地址解析超时，已记录坐标';
    case 'http':
    case 'empty':
      return '地址服务暂不可用，已记录坐标，可手动填写';
    case 'aborted':
      return '已取消地址解析';
    default:
      return '地址解析失败，已记录坐标，可手动填写';
  }
}


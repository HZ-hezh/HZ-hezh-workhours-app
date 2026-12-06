/**
 * GPS 经纬度 → 中文地址（逆地理编码）。
 *
 * - 免费、无需 Key：主用 OpenStreetMap Nominatim，失败再用 BigDataCloud 客户端接口（只到区县级）。
 * - 必须联网；离线、超时、接口出错时返回 { ok:false, reason }，由界面显示「离线：已记录坐标」等状态，
 *   绝不抛未捕获异常、绝不卡死。
 * - 结果做内存 + localStorage 缓存（60 米内复用），批量导入同一工地的照片只请求一次；
 *   Nominatim 要求每秒最多 1 次请求，这里串行限速。
 * - 坐标系：照片 EXIF 与浏览器定位均为 WGS-84，与 Nominatim 一致，不做 GCJ-02 转换。
 */

import { haversineDistanceMeters } from './location.js';

export const GEOCODE_CACHE_STORAGE_KEY = 'wh_geocode_cache_v1';
const GEOCODE_CACHE_MAX = 200;
const GEOCODE_REUSE_METERS = 60;
const NOMINATIM_MIN_INTERVAL_MS = 1100;

const memoryCache = [];
let cacheLoaded = false;
let nominatimChain = Promise.resolve();
let lastNominatimAt = 0;

function isValidCoords(coords) {
  return (
    coords &&
    typeof coords.lat === 'number' &&
    Number.isFinite(coords.lat) &&
    coords.lat >= -90 &&
    coords.lat <= 90 &&
    typeof coords.lng === 'number' &&
    Number.isFinite(coords.lng) &&
    coords.lng >= -180 &&
    coords.lng <= 180
  );
}

/** 离线/无地址时给用户看的坐标文字。 */
export function formatCoordsLabel(coords) {
  if (!isValidCoords(coords)) return '';
  return `GPS ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`;
}

function getStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function loadCacheOnce() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  const storage = getStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(GEOCODE_CACHE_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list)) {
      for (const e of list) {
        if (e && isValidCoords(e) && typeof e.address === 'string' && e.address) {
          memoryCache.push({ lat: e.lat, lng: e.lng, address: e.address, provider: e.provider || '' });
        }
      }
    }
  } catch {
    // 缓存损坏直接忽略
  }
}

function persistCache() {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(GEOCODE_CACHE_STORAGE_KEY, JSON.stringify(memoryCache.slice(-GEOCODE_CACHE_MAX)));
  } catch {
    // 配额满或隐私模式：只保留内存缓存
  }
}

/** 查 60 米内已缓存的地址。 */
export function lookupCachedAddress(coords) {
  if (!isValidCoords(coords)) return null;
  loadCacheOnce();
  let best = null;
  let bestDist = Infinity;
  for (const e of memoryCache) {
    const d = haversineDistanceMeters(coords.lat, coords.lng, e.lat, e.lng);
    if (d <= GEOCODE_REUSE_METERS && d < bestDist) {
      best = e;
      bestDist = d;
    }
  }
  return best ? { address: best.address, provider: best.provider } : null;
}

function rememberAddress(coords, address, provider) {
  loadCacheOnce();
  memoryCache.push({ lat: coords.lat, lng: coords.lng, address, provider });
  while (memoryCache.length > GEOCODE_CACHE_MAX) memoryCache.shift();
  persistCache();
}

/** 仅测试用：清空缓存与限速状态。 */
export function __resetGeocodeStateForTests() {
  memoryCache.length = 0;
  cacheLoaded = true;
  nominatimChain = Promise.resolve();
  lastNominatimAt = 0;
}

function cleanPart(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function joinUniqueParts(parts) {
  const out = [];
  for (const p of parts) {
    const s = cleanPart(p);
    if (!s) continue;
    if (out.some((x) => x === s || x.includes(s))) continue;
    out.push(s);
  }
  return out.join('');
}

/** 把 Nominatim jsonv2 结果拼成「省市区 + 路 + 门牌 + 地点名」的中文地址。 */
export function buildAddressFromNominatim(json) {
  if (!json || typeof json !== 'object') return '';
  const a = json.address && typeof json.address === 'object' ? json.address : {};
  const region = joinUniqueParts([
    a.state || a.province,
    a.city || a.town || a.municipality || a.county,
    a.city_district || a.district || a.county || a.suburb,
  ]);
  const street = joinUniqueParts([a.road || a.pedestrian || a.street, a.house_number]);
  const poi = cleanPart(json.name) || cleanPart(a.amenity) || cleanPart(a.building) || cleanPart(a.neighbourhood);
  let text = `${region}${street}`;
  if (poi && !text.includes(poi)) {
    text = text ? `${text} ${poi}` : poi;
  }
  if (!text) {
    text = cleanPart(json.display_name).split(',').map((s) => s.trim()).filter(Boolean).reverse().join('');
  }
  return text.slice(0, 80);
}

/** BigDataCloud 只能给到区县/街道级。 */
export function buildAddressFromBigDataCloud(json) {
  if (!json || typeof json !== 'object') return '';
  return joinUniqueParts([json.principalSubdivision, json.city, json.locality]).slice(0, 80);
}

async function fetchJsonWithTimeout(fetchImpl, url, { timeoutMs, signal }) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const onAbort = () => controller?.abort();
  if (signal) {
    if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller?.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res || !res.ok) {
      throw Object.assign(new Error(`HTTP ${res?.status ?? '?'}`), { code: 'http' });
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

function waitNominatimSlot() {
  const run = nominatimChain.then(async () => {
    const wait = lastNominatimAt + NOMINATIM_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimAt = Date.now();
  });
  nominatimChain = run.catch(() => {});
  return run;
}

function defaultIsOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * 逆地理编码。永不抛错：
 *   成功  { ok:true, address, provider, cached }
 *   失败  { ok:false, reason: 'invalid'|'offline'|'timeout'|'http'|'empty'|'error'|'aborted' }
 */
export async function reverseGeocode(
  coords,
  { fetchImpl, timeoutMs = 6000, signal, isOnline = defaultIsOnline, lang = 'zh-CN' } = {},
) {
  if (!isValidCoords(coords)) return { ok: false, reason: 'invalid' };

  const cached = lookupCachedAddress(coords);
  if (cached) return { ok: true, address: cached.address, provider: cached.provider, cached: true };

  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  if (!doFetch) return { ok: false, reason: 'error' };
  if (!isOnline()) return { ok: false, reason: 'offline' };

  const lat = coords.lat.toFixed(6);
  const lng = coords.lng.toFixed(6);
  let lastReason = 'error';

  const providers = [
    {
      name: 'nominatim',
      url: `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&accept-language=${encodeURIComponent(lang)}`,
      build: buildAddressFromNominatim,
      before: waitNominatimSlot,
    },
    {
      name: 'bigdatacloud',
      url: `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=zh`,
      build: buildAddressFromBigDataCloud,
      before: null,
    },
  ];

  for (const p of providers) {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    try {
      if (p.before) await p.before();
      const json = await fetchJsonWithTimeout(doFetch, p.url, { timeoutMs, signal });
      const address = p.build(json);
      if (address) {
        rememberAddress(coords, address, p.name);
        return { ok: true, address, provider: p.name, cached: false };
      }
      lastReason = 'empty';
    } catch (err) {
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      if (err?.name === 'AbortError') lastReason = 'timeout';
      else if (err?.code === 'http') lastReason = 'http';
      else lastReason = isOnline() ? 'error' : 'offline';
    }
  }
  return { ok: false, reason: lastReason };
}

/** 失败原因 → 用户能看懂的状态文字。 */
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

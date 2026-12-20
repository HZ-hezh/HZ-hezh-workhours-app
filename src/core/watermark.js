/**
 * Local-first photo decoding, EXIF-safe orientation handling, clean-source
 * watermark rendering, and stepped JPEG compression ladder (<= 150 KB target).
 * Zero external network calls or CDNs.
 */

import { getIsoWeekday, isValidDateString } from './date.js';

export const COMPRESSION_LADDER = Object.freeze([
  Object.freeze({ maxSide: 1920, quality: 0.90 }),
  Object.freeze({ maxSide: 1920, quality: 0.85 }),
  Object.freeze({ maxSide: 1600, quality: 0.82 }),
  Object.freeze({ maxSide: 1440, quality: 0.80 }),
]);

export const TARGET_MAX_BYTES = 1024 * 1024;

export const PURPOSE_LABELS = Object.freeze({
  clock_in: '上班',
  clock_out: '下班',
  field: '外勤',
  midway: '中途',
  makeup: '补卡',
  no_work: '到场无活',
  comp_off: '调休',
  attachment: '附件',
});

export const HEIC_UNSUPPORTED_MESSAGE =
  '当前设备暂不支持直接读取 HEIC/HEIF 格式照片，请先在相册转换为 JPG 格式，或直接使用「拍照打卡」。';

const WEEKDAY_ZH = Object.freeze([
  '',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
  '星期日',
]);

export const PURPOSE_BADGE_COLORS = Object.freeze({
  clock_in: '#17644e',
  clock_out: '#145a7a',
  field: '#0f766e',
  midway: '#0f766e',
  makeup: '#b87300',
  no_work: '#4b6584',
  comp_off: '#4b6584',
  attachment: '#334155',
});

const HEIC_MIME_RE = /^image\/hei[cf](-sequence)?$/i;
const HEIC_EXT_RE = /\.hei[cf]$/i;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);

const SYSTEM_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif';

const WHMETA_PREFIX = 'WHMETA:';

/**
 * Shared low-intensity natural beauty CSS filter for live viewfinder `<video>`,
 * matched by canvas capture processing so preview and captured image stay consistent
 * without over-whitening or distorting facial features.
 */
export const BEAUTY_PREVIEW_CSS_FILTER = 'brightness(1.04) contrast(0.98) saturate(1.03)';

function buildExifAsciiDateTime(workDate, timeStr) {
  if (typeof workDate !== 'string' || !isValidDateString(workDate.trim())) {
    return null;
  }
  const d = workDate.trim();
  const tRaw = typeof timeStr === 'string' ? timeStr.trim() : '';
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(tRaw);
  if (!m) {
    return null;
  }
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] !== undefined ? Number(m[3]) : 0;
  if (hh > 23 || mm > 59 || ss > 59) {
    return null;
  }
  return `${d.slice(0, 4)}:${d.slice(5, 7)}:${d.slice(8, 10)} ${m[1]}:${m[2]}:${String(ss).padStart(2, '0')}\0`;
}

function hasExifApp1Segment(jpegBytes) {
  let offset = 2;
  while (offset + 4 < jpegBytes.length && jpegBytes[offset] === 0xff) {
    while (offset < jpegBytes.length && jpegBytes[offset] === 0xff) offset += 1;
    if (offset >= jpegBytes.length) break;
    const marker = jpegBytes[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > jpegBytes.length) break;
    const segLen = (jpegBytes[offset] << 8) | jpegBytes[offset + 1];
    if (segLen < 2 || offset + segLen > jpegBytes.length) break;
    if (
      marker === 0xe1 &&
      segLen >= 8 &&
      jpegBytes[offset + 2] === 0x45 && // 'E'
      jpegBytes[offset + 3] === 0x78 && // 'x'
      jpegBytes[offset + 4] === 0x69 && // 'i'
      jpegBytes[offset + 5] === 0x66 && // 'f'
      jpegBytes[offset + 6] === 0x00 &&
      jpegBytes[offset + 7] === 0x00
    ) {
      return true;
    }
    offset += segLen;
  }
  return false;
}

/**
 * Builds a minimal standards-compliant JPEG APP1 Exif segment (little-endian TIFF)
 * carrying DateTime (0x0132), DateTimeOriginal (0x9003), and DateTimeDigitized (0x9004)
 * with zero UTC conversion, so mobile albums stripping JPEG COM still preserve shooting time.
 */
function buildMinimalExifApp1Segment(workDate, timeStr) {
  const dtStr = buildExifAsciiDateTime(workDate, timeStr);
  if (!dtStr || dtStr.length !== 20) {
    return null;
  }
  // TIFF header (8) + IFD0 (2 + 2*12 + 4 = 30) + ExifIFD (2 + 2*12 + 4 = 30) + 20-byte ASCII = 88 bytes
  const tiff = new Uint8Array(88);
  const view = new DataView(tiff.buffer);
  // Little-endian 'II', TIFF magic 42, IFD0 offset 8
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);

  const exifIfdOffset = 38;
  const dtValueOffset = 68;

  // IFD0: 2 entries (0x0132 DateTime, 0x8769 ExifIFDPointer)
  view.setUint16(8, 2, true);
  // Entry 0: DateTime (0x0132), ASCII (2), count 20, offset 68
  view.setUint16(10, 0x0132, true);
  view.setUint16(12, 2, true);
  view.setUint32(14, 20, true);
  view.setUint32(18, dtValueOffset, true);
  // Entry 1: ExifIFDPointer (0x8769), LONG (4), count 1, value exifIfdOffset
  view.setUint16(22, 0x8769, true);
  view.setUint16(24, 4, true);
  view.setUint32(26, 1, true);
  view.setUint32(30, exifIfdOffset, true);
  // Next IFD = 0
  view.setUint32(34, 0, true);

  // ExifIFD at 38: 2 entries (0x9003 DateTimeOriginal, 0x9004 DateTimeDigitized)
  view.setUint16(38, 2, true);
  view.setUint16(40, 0x9003, true);
  view.setUint16(42, 2, true);
  view.setUint32(44, 20, true);
  view.setUint32(48, dtValueOffset, true);

  view.setUint16(52, 0x9004, true);
  view.setUint16(54, 2, true);
  view.setUint32(56, 20, true);
  view.setUint32(60, dtValueOffset, true);
  view.setUint32(64, 0, true);

  for (let i = 0; i < 20; i += 1) {
    tiff[dtValueOffset + i] = dtStr.charCodeAt(i);
  }

  // APP1 header: 0xFF 0xE1 + length (2 + 6 + 88 = 96) + "Exif\0\0" + tiff
  const app1 = new Uint8Array(4 + 6 + tiff.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  const segLen = 2 + 6 + tiff.length;
  app1[2] = (segLen >> 8) & 0xff;
  app1[3] = segLen & 0xff;
  app1[4] = 0x45; // E
  app1[5] = 0x78; // x
  app1[6] = 0x69; // i
  app1[7] = 0x66; // f
  app1[8] = 0x00;
  app1[9] = 0x00;
  app1.set(tiff, 10);
  return app1;
}

// RFC 6234 / FIPS 180-4 SHA-256 initial hash values and round constants
const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function uint32ToHex(val) {
  return (val >>> 0).toString(16).padStart(8, '0');
}

/**
 * Pure-JS RFC 6234 SHA-256 returning a 64-character lowercase hex digest.
 * Works identically in Node, insecure HTTP LAN browsers without crypto.subtle, and HTTPS.
 */
export function computeBytesSha256Hex(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    throw new TypeError('computeBytesSha256Hex expects a Uint8Array, ArrayBufferView, or ArrayBuffer');
  }

  const byteLen = bytes.length;
  const totalLen = Math.ceil((byteLen + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes, 0);
  padded[byteLen] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(byteLen / 0x20000000) >>> 0;
  const loBits = (byteLen << 3) >>> 0;
  view.setUint32(totalLen - 8, hiBits, false);
  view.setUint32(totalLen - 4, loBits, false);

  let h0 = SHA256_INIT[0];
  let h1 = SHA256_INIT[1];
  let h2 = SHA256_INIT[2];
  let h3 = SHA256_INIT[3];
  let h4 = SHA256_INIT[4];
  let h5 = SHA256_INIT[5];
  let h6 = SHA256_INIT[6];
  let h7 = SHA256_INIT[7];

  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    uint32ToHex(h0) +
    uint32ToHex(h1) +
    uint32ToHex(h2) +
    uint32ToHex(h3) +
    uint32ToHex(h4) +
    uint32ToHex(h5) +
    uint32ToHex(h6) +
    uint32ToHex(h7)
  );
}

async function readBinaryToUint8Array(blobOrBuffer) {
  if (blobOrBuffer instanceof Uint8Array) {
    return blobOrBuffer;
  }
  if (ArrayBuffer.isView(blobOrBuffer)) {
    return new Uint8Array(blobOrBuffer.buffer, blobOrBuffer.byteOffset, blobOrBuffer.byteLength);
  }
  if (blobOrBuffer instanceof ArrayBuffer) {
    return new Uint8Array(blobOrBuffer);
  }
  if (blobOrBuffer && typeof blobOrBuffer.arrayBuffer === 'function') {
    const buf = await blobOrBuffer.arrayBuffer();
    return new Uint8Array(buf);
  }
  if (blobOrBuffer && typeof FileReader !== 'undefined') {
    const buf = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Failed to read binary input'));
      reader.readAsArrayBuffer(blobOrBuffer);
    });
    return new Uint8Array(buf);
  }
  throw new TypeError('Unsupported binary input (expected Blob, File, Uint8Array, or ArrayBuffer)');
}

/**
 * Computes a deterministic 64-character lowercase SHA-256 hex hash for a Blob, File,
 * Uint8Array, or ArrayBuffer. Uses crypto.subtle.digest when available and falls back
 * transparently to computeBytesSha256Hex producing the exact same digest.
 */
export async function computeBlobHash(blobOrBuffer) {
  const bytes = await readBinaryToUint8Array(blobOrBuffer);

  const subtle = globalThis?.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digestInput =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes.buffer
          : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const digestBuf = await subtle.digest('SHA-256', digestInput);
      return bytesToHex(new Uint8Array(digestBuf));
    } catch {
      // Fall back to pure-JS RFC 6234 SHA-256 if WebCrypto digest fails
    }
  }

  return computeBytesSha256Hex(bytes);
}

/**
 * Embeds a standard JPEG COM marker (0xFF 0xFE) carrying UTF-8 'WHMETA:' + JSON
 * AND (when valid workDate + time exist and no EXIF APP1 is present) a minimal standard
 * EXIF APP1 segment (DateTimeOriginal / DateTimeDigitized / DateTime) right after SOI
 * so mobile albums that strip COM segments still preserve exact shooting date & time.
 * Non-JPEG inputs are returned safely untouched.
 */
export async function embedJpegCommentMeta(jpegBlob, metaObj = {}) {
  if (!jpegBlob) {
    return jpegBlob;
  }

  let bytes;
  try {
    bytes = await readBinaryToUint8Array(jpegBlob);
  } catch {
    return jpegBlob;
  }

  // Must start with JPEG SOI marker (0xFF 0xD8)
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return jpegBlob;
  }

  const rawTime =
    typeof metaObj?.time === 'string' && metaObj.time.trim()
      ? metaObj.time.trim()
      : typeof metaObj?.timeStr === 'string' && metaObj.timeStr.trim()
        ? metaObj.timeStr.trim()
        : '';
  const rawLocation = typeof metaObj?.locationName === 'string' ? metaObj.locationName.trim() : '';

  const payload = {
    v: 1,
    workDate: typeof metaObj?.workDate === 'string' ? metaObj.workDate.trim() : '',
    time: rawTime,
    locationName: rawLocation === '未填写' ? '' : rawLocation,
    workerName: typeof metaObj?.workerName === 'string' ? metaObj.workerName.trim() : '',
    purpose: typeof metaObj?.purpose === 'string' ? metaObj.purpose.trim() : '',
  };

  const encoder = new TextEncoder();
  const payloadBytes = encoder.encode(`${WHMETA_PREFIX}${JSON.stringify(payload)}`);
  const segLen = payloadBytes.length + 2;
  if (segLen > 0xffff) {
    return jpegBlob;
  }

  const exifApp1 = !hasExifApp1Segment(bytes)
    ? buildMinimalExifApp1Segment(payload.workDate, payload.time)
    : null;
  const exifLen = exifApp1 ? exifApp1.length : 0;

  const out = new Uint8Array(bytes.length + exifLen + 4 + payloadBytes.length);
  let pos = 0;
  out[pos++] = 0xff;
  out[pos++] = 0xd8;
  if (exifApp1) {
    out.set(exifApp1, pos);
    pos += exifLen;
  }
  out[pos++] = 0xff;
  out[pos++] = 0xfe;
  out[pos++] = (segLen >> 8) & 0xff;
  out[pos++] = segLen & 0xff;
  out.set(payloadBytes, pos);
  pos += payloadBytes.length;
  out.set(bytes.subarray(2), pos);

  return new Blob([out], { type: 'image/jpeg' });
}

/**
 * Scans JPEG marker segments for a COM (0xFF 0xFE) payload starting with 'WHMETA:'
 * and parses { workDate, time, locationName, workerName, purpose }.
 * Returns null for non-JPEG, normal photos without WHMETA, or malformed payloads. Never throws.
 */
export async function extractEmbeddedPhotoMeta(fileOrBlob) {
  if (!fileOrBlob) {
    return null;
  }
  try {
    const bytes = await readBinaryToUint8Array(fileOrBlob);
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      return null;
    }

    const decoder = new TextDecoder('utf-8', { fatal: false });
    let offset = 2;

    while (offset < bytes.length) {
      // Advance to next 0xFF marker prefix
      if (bytes[offset] !== 0xff) {
        break;
      }
      // Skip any fill 0xFF bytes per JPEG specification
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) {
        break;
      }

      const marker = bytes[offset];
      offset += 1;

      // End of image or start of entropy-coded scan data
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      // Standalone markers without length field (TEM, RST0..RST7, SOI)
      if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }

      if (offset + 2 > bytes.length) {
        break;
      }
      const segLen = (bytes[offset] << 8) | bytes[offset + 1];
      if (segLen < 2 || offset + segLen > bytes.length) {
        break;
      }

      if (marker === 0xfe) {
        const commentBytes = bytes.subarray(offset + 2, offset + segLen);
        const text = decoder.decode(commentBytes);
        if (text.startsWith(WHMETA_PREFIX)) {
          try {
            const parsed = JSON.parse(text.slice(WHMETA_PREFIX.length));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rawLoc =
                typeof parsed.locationName === 'string' ? parsed.locationName.trim() : '';
              return {
                workDate:
                  typeof parsed.workDate === 'string' && parsed.workDate.trim()
                    ? parsed.workDate.trim()
                    : null,
                time:
                  typeof parsed.time === 'string' && parsed.time.trim()
                    ? parsed.time.trim()
                    : null,
                locationName: rawLoc && rawLoc !== '未填写' ? rawLoc : '',
                workerName:
                  typeof parsed.workerName === 'string' ? parsed.workerName.trim() : '',
                purpose: typeof parsed.purpose === 'string' ? parsed.purpose.trim() : '',
              };
            }
          } catch {
            // Malformed JSON inside COM segment; keep scanning or return null
          }
        }
      }

      offset += segLen;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Checks whether a File/Blob-like object appears to be HEIC/HEIF by MIME or filename extension.
 */
export function isHeicFile(file) {
  if (!file || typeof file !== 'object') {
    return false;
  }
  const mime = typeof file.type === 'string' ? file.type.trim() : '';
  if (mime && HEIC_MIME_RE.test(mime)) {
    return true;
  }
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  if (name && HEIC_EXT_RE.test(name)) {
    return true;
  }
  return false;
}

/**
 * Inspects the first 16 bytes of a Blob/File for ISO BMFF HEIC/HEIF ftyp brands.
 */
async function hasHeicMagicBytes(fileOrBlob) {
  if (!fileOrBlob || typeof fileOrBlob.slice !== 'function') {
    return false;
  }
  try {
    const headerBuf = await fileOrBlob.slice(0, 16).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length < 12) {
      return false;
    }
    const ftyp = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (ftyp !== 'ftyp') {
      return false;
    }
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    return HEIC_BRANDS.has(brand);
  } catch {
    return false;
  }
}

/**
 * Scales (srcWidth, srcHeight) so the longest side <= maxSide without ever upscaling.
 */
function computeScaledDimensions(srcWidth, srcHeight, maxSide) {
  const longest = Math.max(srcWidth, srcHeight);
  if (longest <= maxSide) {
    return {
      width: Math.max(1, Math.round(srcWidth)),
      height: Math.max(1, Math.round(srcHeight)),
    };
  }
  const scale = maxSide / longest;
  return {
    width: Math.min(maxSide, Math.max(1, Math.round(srcWidth * scale))),
    height: Math.min(maxSide, Math.max(1, Math.round(srcHeight * scale))),
  };
}

function makeCleanImageHandle(bitmap, width, height) {
  let released = false;
  return {
    bitmap,
    width,
    height,
    release() {
      if (released) {
        return;
      }
      released = true;
      if (bitmap && typeof bitmap.close === 'function') {
        try {
          bitmap.close();
        } catch {
          // Ignore double-close or detached bitmap errors
        }
      }
    },
  };
}

async function decodeViaHtmlImage(fileOrBlob) {
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Image decoding API is unavailable in this environment');
  }
  const objectUrl = URL.createObjectURL(fileOrBlob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.decoding = 'async';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('HTMLImageElement failed to decode image'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error('Decoded image has zero dimensions');
    }
    return makeCleanImageHandle(img, width, height);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Decodes an image file/blob with SINGLE browser EXIF orientation correction ONLY.
 * Never applies manual EXIF rotation on top of browser auto-orientation.
 * Always revokes any temporary ObjectURL in `finally`.
 */
export async function decodeCleanImage(fileOrBlob) {
  if (!fileOrBlob) {
    throw new Error('未提供有效的图片文件');
  }

  let lastError = null;

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(fileOrBlob, { imageOrientation: 'from-image' });
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        return makeCleanImageHandle(bitmap, bitmap.width, bitmap.height);
      }
      bitmap?.close?.();
    } catch (err) {
      lastError = err;
    }

    try {
      const bitmap = await createImageBitmap(fileOrBlob);
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        return makeCleanImageHandle(bitmap, bitmap.width, bitmap.height);
      }
      bitmap?.close?.();
    } catch (err) {
      lastError = err;
    }
  }

  try {
    return await decodeViaHtmlImage(fileOrBlob);
  } catch (err) {
    lastError = err;
  }

  if (isHeicFile(fileOrBlob) || (await hasHeicMagicBytes(fileOrBlob))) {
    throw new Error(HEIC_UNSUPPORTED_MESSAGE);
  }

  const error = new Error('无法读取该照片文件，请更换 JPG 或 PNG 格式照片重试。');
  if (lastError) {
    error.cause = lastError;
  }
  throw error;
}

function createWorkingCanvas(width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  throw new Error('Canvas API is unavailable in this environment');
}

async function encodeCanvasToJpegBlob(canvas, quality) {
  if (typeof canvas.toBlob === 'function') {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('图片压缩编码失败'));
          }
        },
        'image/jpeg',
        quality,
      );
    });
  }
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: 'image/jpeg', quality });
  }
  throw new Error('Canvas JPEG export is unavailable in this environment');
}

/**
 * Runs stepped JPEG compression across COMPRESSION_LADDER until blob.size <= TARGET_MAX_BYTES.
 * Never upscales. Always zeroes canvas dimensions in `finally` after every attempt.
 * Stops at high-clarity floor (never hard-degrades into blurry images): if the final step still
 * exceeds TARGET_MAX_BYTES (600 KB), logs a warning and returns that blob with `exceededTarget: true`.
 */
export async function compressCanvasStepped(drawFn, srcWidth, srcHeight) {
  if (typeof drawFn !== 'function') {
    throw new TypeError('drawFn must be a function');
  }
  if (
    typeof srcWidth !== 'number' ||
    !Number.isFinite(srcWidth) ||
    srcWidth <= 0 ||
    typeof srcHeight !== 'number' ||
    !Number.isFinite(srcHeight) ||
    srcHeight <= 0
  ) {
    throw new RangeError(`Invalid source image dimensions: ${srcWidth}x${srcHeight}`);
  }

  let lastResult = null;

  for (const step of COMPRESSION_LADDER) {
    const { width: targetW, height: targetH } = computeScaledDimensions(
      srcWidth,
      srcHeight,
      step.maxSide,
    );
    const canvas = createWorkingCanvas(targetW, targetH);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('无法获取 2D 绘图上下文');
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      // Fill solid white behind JPEG encoding so transparent PNGs never turn black
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);

      await drawFn(ctx, targetW, targetH);

      const blob = await encodeCanvasToJpegBlob(canvas, step.quality);
      const byteSize = blob.size;
      lastResult = {
        blob,
        width: targetW,
        height: targetH,
        byteSize,
        mime: 'image/jpeg',
        ext: '.jpg',
        exceededTarget: byteSize > TARGET_MAX_BYTES,
      };

      if (byteSize <= TARGET_MAX_BYTES) {
        return lastResult;
      }
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  if (lastResult?.exceededTarget && typeof console?.warn === 'function') {
    console.warn(
      `[watermark] Compressed photo (${lastResult.byteSize} bytes) exceeded soft target (${TARGET_MAX_BYTES} bytes); keeping clear image without further quality degradation.`,
    );
  }

  return lastResult;
}

function drawRoundedRectPath(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function truncateTextToWidth(ctx, text, maxWidth) {
  if (!text || maxWidth <= 0) {
    return '';
  }
  if (ctx.measureText(text).width <= maxWidth) {
    return text;
  }
  const ellipsis = '…';
  const ellipsisW = ctx.measureText(ellipsis).width;
  if (ellipsisW >= maxWidth) {
    return ellipsis;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid)).width + ellipsisW <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${text.slice(0, lo)}${ellipsis}`;
}

export function formatWatermarkDateLine(workDate) {
  if (typeof workDate === 'string' && isValidDateString(workDate)) {
    const weekday = WEEKDAY_ZH[getIsoWeekday(workDate)] || '';
    return weekday ? `${workDate} ${weekday}` : workDate;
  }
  if (typeof workDate === 'string' && workDate.trim()) {
    return workDate.trim();
  }
  return '--';
}

function drawWatermarkCard(ctx, targetW, targetH, meta) {
  const minSide = Math.min(targetW, targetH);
  const unit = Math.max(12, Math.round(minSide * 0.032));
  const outerMargin = Math.max(10, Math.round(minSide * 0.035));
  const padX = Math.round(unit * 0.85);
  const padY = Math.round(unit * 0.65);
  const accentW = Math.max(4, Math.round(unit * 0.24));
  const contentOffsetX = accentW + Math.round(unit * 0.55);
  const maxCardWidth = Math.max(140, Math.min(targetW - outerMargin * 2, Math.round(targetW * 0.86)));
  const maxContentWidth = Math.max(100, maxCardWidth - padX * 2 - contentOffsetX);

  const purposeKey = typeof meta?.purpose === 'string' ? meta.purpose : 'clock_in';
  const purposeLabel = PURPOSE_LABELS[purposeKey] || PURPOSE_LABELS.clock_in;
  const badgeBg = PURPOSE_BADGE_COLORS[purposeKey] || PURPOSE_BADGE_COLORS.clock_in;
  const timeText =
    typeof meta?.timeStr === 'string' && meta.timeStr.trim() ? meta.timeStr.trim() : '--:--';
  const dateLine = formatWatermarkDateLine(meta?.workDate);
  const workerName = typeof meta?.workerName === 'string' ? meta.workerName.trim() : '';
  const locationName =
    typeof meta?.locationName === 'string' && meta.locationName.trim()
      ? meta.locationName.trim()
      : '未填写';

  const badgeFontSize = Math.max(11, Math.round(unit * 0.82));
  const timeFontSize = Math.max(20, Math.round(unit * 1.85));
  const dateFontSize = Math.max(12, Math.round(unit * 0.92));
  const detailFontSize = Math.max(11, Math.round(unit * 0.82));

  const badgeFont = `700 ${badgeFontSize}px ${SYSTEM_FONT_STACK}`;
  const timeFont = `800 ${timeFontSize}px ${SYSTEM_FONT_STACK}`;
  const dateFont = `600 ${dateFontSize}px ${SYSTEM_FONT_STACK}`;
  const detailFont = `500 ${detailFontSize}px ${SYSTEM_FONT_STACK}`;

  const badgePadX = Math.round(unit * 0.48);
  const badgeHeight = Math.round(badgeFontSize * 1.55);
  const rowGap = Math.round(unit * 0.38);

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  ctx.font = badgeFont;
  const badgeTextW = ctx.measureText(purposeLabel).width;
  const badgeW = Math.ceil(badgeTextW + badgePadX * 2);

  ctx.font = timeFont;
  const timeGap = Math.round(unit * 0.45);
  const timeW = ctx.measureText(timeText).width;
  const row1W = badgeW + timeGap + timeW;
  const row1H = Math.max(badgeHeight, Math.round(timeFontSize * 1.1));

  ctx.font = dateFont;
  const dateText = truncateTextToWidth(ctx, dateLine, maxContentWidth);
  const dateW = ctx.measureText(dateText).width;
  const dateH = Math.round(dateFontSize * 1.3);

  ctx.font = detailFont;
  const detailLines = [];
  if (workerName) {
    detailLines.push(truncateTextToWidth(ctx, `打卡人：${workerName}`, maxContentWidth));
  }
  detailLines.push(truncateTextToWidth(ctx, `地点：${locationName}`, maxContentWidth));
  const detailH = Math.round(detailFontSize * 1.35);

  let maxLineW = Math.max(row1W, dateW);
  for (const line of detailLines) {
    maxLineW = Math.max(maxLineW, ctx.measureText(line).width);
  }

  const cardWidth = Math.min(
    maxCardWidth,
    Math.ceil(padX * 2 + contentOffsetX + Math.min(maxLineW, maxContentWidth)),
  );
  const cardHeight = Math.ceil(
    padY * 2 +
      row1H +
      rowGap +
      dateH +
      detailLines.length * (detailH + Math.round(rowGap * 0.6)),
  );

  const cardX = outerMargin;
  const cardY = Math.max(outerMargin, targetH - outerMargin - cardHeight);
  const cardRadius = Math.max(6, Math.round(unit * 0.5));

  // Semi-transparent dark backing card
  drawRoundedRectPath(ctx, cardX, cardY, cardWidth, cardHeight, cardRadius);
  ctx.fillStyle = 'rgba(14, 22, 27, 0.74)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.stroke();

  // Left vertical brand accent bar
  const barX = cardX + padX;
  const barY = cardY + padY;
  const barH = cardHeight - padY * 2;
  drawRoundedRectPath(ctx, barX, barY, accentW, barH, Math.round(accentW / 2));
  ctx.fillStyle = '#26b084';
  ctx.fill();

  const textX = barX + contentOffsetX;
  let cursorY = cardY + padY;

  // Row 1: Purpose badge + large bold HH:MM
  const row1CenterY = cursorY + row1H / 2;
  const badgeY = row1CenterY - badgeHeight / 2;
  drawRoundedRectPath(ctx, textX, badgeY, badgeW, badgeHeight, Math.round(badgeHeight * 0.28));
  ctx.fillStyle = badgeBg;
  ctx.fill();

  ctx.font = badgeFont;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(purposeLabel, textX + badgePadX, row1CenterY + 0.5);

  ctx.font = timeFont;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(timeText, textX + badgeW + timeGap, row1CenterY + 1);

  cursorY += row1H + rowGap;

  // Row 2: Date + Chinese weekday
  ctx.font = dateFont;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.fillText(dateText, textX, cursorY + dateH / 2);
  cursorY += dateH + Math.round(rowGap * 0.6);

  // Row 3..4: Worker name (optional) + Location
  ctx.font = detailFont;
  ctx.fillStyle = 'rgba(235, 244, 240, 0.92)';
  for (const line of detailLines) {
    ctx.fillText(line, textX, cursorY + detailH / 2);
    cursorY += detailH + Math.round(rowGap * 0.6);
  }

  ctx.restore();
}

/**
 * Renders a watermarked preview ALWAYS from cleanImage.bitmap (never over an existing watermark),
 * compresses along COMPRESSION_LADDER, embeds standard JPEG COM WHMETA metadata,
 * computes deterministic SHA-256 blobHash, and returns a JPEG blob + preview ObjectURL.
 * Does NOT close cleanImage.bitmap so the caller can re-render on edits and release on close/save.
 */
export async function renderWatermarkedPreview(cleanImage, meta = {}) {
  if (!cleanImage || !cleanImage.bitmap || !cleanImage.width || !cleanImage.height) {
    throw new Error('缺少有效的原始图片，无法生成水印预览');
  }

  const compressed = await compressCanvasStepped(
    (ctx, targetW, targetH) => {
      ctx.drawImage(cleanImage.bitmap, 0, 0, targetW, targetH);
      drawWatermarkCard(ctx, targetW, targetH, meta);
    },
    cleanImage.width,
    cleanImage.height,
  );

  const finalBlob = await embedJpegCommentMeta(compressed.blob, {
    workDate: meta?.workDate ?? '',
    time: meta?.time ?? meta?.timeStr ?? '',
    locationName: meta?.locationName ?? '',
    workerName: meta?.workerName ?? '',
    purpose: meta?.purpose ?? 'clock_in',
  });
  const blobHash = await computeBlobHash(finalBlob);
  const byteSize = typeof finalBlob?.size === 'number' ? finalBlob.size : compressed.byteSize;

  const previewUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(finalBlob)
      : null;

  return {
    blob: finalBlob,
    blobHash,
    previewUrl,
    width: compressed.width,
    height: compressed.height,
    byteSize,
    mime: 'image/jpeg',
    ext: '.jpg',
    exceededTarget: byteSize > TARGET_MAX_BYTES,
  };
}

/**
 * Compresses a gallery or batch-imported photo with single EXIF orientation correction
 * and ZERO added watermark. Supports reusing a caller-supplied decoded `cleanImage`
 * (in which case the caller owns its lifecycle); otherwise decodes and releases in `finally`.
 */
export async function compressGalleryPhoto(fileOrBlob, options = {}) {
  const provided = options && typeof options === 'object' ? options.cleanImage || null : null;
  let cleanImage = null;
  let ownsCleanImage = false;
  if (provided && typeof provided === 'object') {
    if (provided.bitmap && provided.width > 0 && provided.height > 0) {
      cleanImage = provided;
    } else if (provided.width > 0 && provided.height > 0) {
      cleanImage = { bitmap: provided, width: provided.width, height: provided.height };
    }
  }
  if (!cleanImage) {
    cleanImage = await decodeCleanImage(fileOrBlob);
    ownsCleanImage = true;
  }
  try {
    const compressed = await compressCanvasStepped(
      (ctx, targetW, targetH) => {
        ctx.drawImage(cleanImage.bitmap, 0, 0, targetW, targetH);
      },
      cleanImage.width,
      cleanImage.height,
    );
    const blobHash = await computeBlobHash(compressed.blob);
    return {
      blob: compressed.blob,
      blobHash,
      width: compressed.width,
      height: compressed.height,
      byteSize: compressed.byteSize,
      mime: 'image/jpeg',
      ext: '.jpg',
      exceededTarget: compressed.exceededTarget,
    };
  } finally {
    if (ownsCleanImage) {
      cleanImage.release();
    }
  }
}

/**
 * Applies a fixed low-intensity natural portrait beauty pass ONLY to the raw camera frame:
 * 1. Subtle lift & soft contrast matching BEAUTY_PREVIEW_CSS_FILTER (never over-bright/washed out).
 * 2. Gentle 16% opacity soft-skin blur overlay preserving sharp eyes/edges and facial geometry.
 * Runs strictly BEFORE watermark drawing so watermark text, WHMETA, and OCR are 100% unaffected.
 */
function applySubtleBeautyToCanvas(canvas, ctx, width, height) {
  const blurCanvas = createWorkingCanvas(width, height);
  try {
    const blurCtx = blurCanvas.getContext('2d');
    if (!blurCtx) return;

    // Step 1: Draw a mildly lifted copy onto temp canvas
    blurCtx.save();
    if ('filter' in blurCtx) {
      blurCtx.filter = BEAUTY_PREVIEW_CSS_FILTER;
    }
    blurCtx.drawImage(canvas, 0, 0, width, height);
    blurCtx.restore();

    // Copy tone-balanced base back to main canvas
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.drawImage(blurCanvas, 0, 0, width, height);

    // Step 2: Light soft-skin micro-smoothing blend (16% alpha, tiny blur radius scaled to frame)
    if ('filter' in ctx) {
      const blurPx = Math.max(1.2, Math.min(2.6, Math.min(width, height) * 0.002));
      ctx.filter = `blur(${blurPx.toFixed(1)}px)`;
      ctx.globalAlpha = 0.16;
      ctx.drawImage(blurCanvas, 0, 0, width, height);
    }
    ctx.restore();
  } catch {
    // Graceful no-op if canvas filter is unsupported on legacy browsers
  } finally {
    blurCanvas.width = 0;
    blurCanvas.height = 0;
  }
}

/**
 * Captures the live HD camera frame instantaneously from `<video>` (`videoWidth` x `videoHeight`,
 * never `clientWidth`), avoiding the ~1s refocus/shutter/decode lag of `ImageCapture.takePhoto()`.
 * When `mirrorHorizontal` is true, flips only the raw camera frame horizontally; watermark text
 * rendered afterward by `renderWatermarkedPreview` is ALWAYS drawn upright and un-mirrored.
 * When `beauty` is true, applies a fixed low-intensity natural beauty pass strictly to the scene frame.
 */
export async function captureVideoFrameAsCleanImage(
  videoEl,
  { mirrorHorizontal = false, beauty = false } = {},
) {
  if (!videoEl) {
    throw new Error('未检测到相机画面');
  }

  const width = videoEl.videoWidth || 0;
  const height = videoEl.videoHeight || 0;
  if (width <= 0 || height <= 0) {
    throw new Error('相机画面尚未准备就绪，请稍后再试');
  }

  const canvas = createWorkingCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法获取 2D 绘图上下文');
    }
    if (mirrorHorizontal) {
      ctx.save();
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(videoEl, 0, 0, width, height);
      ctx.restore();
    } else {
      ctx.drawImage(videoEl, 0, 0, width, height);
    }

    if (beauty) {
      applySubtleBeautyToCanvas(canvas, ctx, width, height);
    }

    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(canvas);
      return makeCleanImageHandle(bitmap, bitmap.width, bitmap.height);
    }

    const blob = await encodeCanvasToJpegBlob(canvas, 0.95);
    return await decodeCleanImage(blob);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

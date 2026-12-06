/**
 * 测试用：在 Node 里手工拼一个带 EXIF（拍摄时间 + GPS）的最小 JPEG 字节流。
 * 只含 SOI + APP1(Exif) + EOI，足够让 exifr 解析元数据（不需要真实像素）。
 */

function asciiBytes(str) {
  const out = new Uint8Array(str.length + 1);
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0xff;
  out[str.length] = 0;
  return out;
}

function toDms(deg) {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60 * 10000);
  return [
    [d, 1],
    [m, 1],
    [s, 10000],
  ];
}

/**
 * @param {object} opts
 * @param {string} [opts.dateTimeOriginal] 形如 '2026:03:02 08:15:30'
 * @param {string} [opts.createDate]
 * @param {string} [opts.modifyDate]
 * @param {{lat:number,lng:number}} [opts.gps]
 * @returns {Uint8Array}
 */
export function buildExifJpeg({ dateTimeOriginal, createDate, modifyDate, gps } = {}) {
  // 小端 TIFF。所有偏移相对 TIFF 头起点。
  const ifd0Entries = [];
  const exifEntries = [];
  const gpsEntries = [];
  const dataBlobs = []; // { owner, bytes } 延后写入的数据区

  if (modifyDate) ifd0Entries.push({ tag: 0x0132, type: 2, value: asciiBytes(modifyDate) });
  if (dateTimeOriginal) exifEntries.push({ tag: 0x9003, type: 2, value: asciiBytes(dateTimeOriginal) });
  if (createDate) exifEntries.push({ tag: 0x9004, type: 2, value: asciiBytes(createDate) });
  if (gps) {
    gpsEntries.push({ tag: 0x0001, type: 2, value: asciiBytes(gps.lat >= 0 ? 'N' : 'S') });
    gpsEntries.push({ tag: 0x0002, type: 5, rationals: toDms(gps.lat) });
    gpsEntries.push({ tag: 0x0003, type: 2, value: asciiBytes(gps.lng >= 0 ? 'E' : 'W') });
    gpsEntries.push({ tag: 0x0004, type: 5, rationals: toDms(gps.lng) });
  }
  const hasExif = exifEntries.length > 0;
  const hasGps = gpsEntries.length > 0;
  if (hasExif) ifd0Entries.push({ tag: 0x8769, type: 4, pointer: 'exif' });
  if (hasGps) ifd0Entries.push({ tag: 0x8825, type: 4, pointer: 'gps' });

  const ifdSize = (n) => 2 + n * 12 + 4;
  const ifd0Off = 8;
  const exifOff = ifd0Off + ifdSize(ifd0Entries.length);
  const gpsOff = exifOff + (hasExif ? ifdSize(exifEntries.length) : 0);
  let dataOff = gpsOff + (hasGps ? ifdSize(gpsEntries.length) : 0);

  const buf = new Uint8Array(4096);
  const dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 0x2a, 0x00], 0);
  dv.setUint32(4, ifd0Off, true);

  const writeIfd = (offset, entries) => {
    dv.setUint16(offset, entries.length, true);
    entries.sort((a, b) => a.tag - b.tag);
    entries.forEach((e, i) => {
      const p = offset + 2 + i * 12;
      dv.setUint16(p, e.tag, true);
      dv.setUint16(p + 2, e.type, true);
      if (e.pointer) {
        dv.setUint32(p + 4, 1, true);
        dv.setUint32(p + 8, e.pointer === 'exif' ? exifOff : gpsOff, true);
      } else if (e.type === 2) {
        dv.setUint32(p + 4, e.value.length, true);
        if (e.value.length <= 4) {
          buf.set(e.value, p + 8);
        } else {
          dv.setUint32(p + 8, dataOff, true);
          dataBlobs.push({ at: dataOff, bytes: e.value });
          dataOff += e.value.length + (e.value.length % 2);
        }
      } else if (e.type === 5) {
        dv.setUint32(p + 4, e.rationals.length, true);
        dv.setUint32(p + 8, dataOff, true);
        const bytes = new Uint8Array(e.rationals.length * 8);
        const rdv = new DataView(bytes.buffer);
        e.rationals.forEach(([num, den], k) => {
          rdv.setUint32(k * 8, num, true);
          rdv.setUint32(k * 8 + 4, den, true);
        });
        dataBlobs.push({ at: dataOff, bytes });
        dataOff += bytes.length;
      }
    });
    dv.setUint32(offset + 2 + entries.length * 12, 0, true);
  };

  writeIfd(ifd0Off, ifd0Entries);
  if (hasExif) writeIfd(exifOff, exifEntries);
  if (hasGps) writeIfd(gpsOff, gpsEntries);
  for (const blob of dataBlobs) buf.set(blob.bytes, blob.at);

  const tiff = buf.subarray(0, dataOff);
  const exifHeader = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
  const app1Len = 2 + exifHeader.length + tiff.length;

  const out = new Uint8Array(2 + 2 + app1Len + 2);
  let o = 0;
  out[o++] = 0xff;
  out[o++] = 0xd8;
  out[o++] = 0xff;
  out[o++] = 0xe1;
  out[o++] = (app1Len >> 8) & 0xff;
  out[o++] = app1Len & 0xff;
  out.set(exifHeader, o);
  o += exifHeader.length;
  out.set(tiff, o);
  o += tiff.length;
  out[o++] = 0xff;
  out[o++] = 0xd9;
  return out;
}

/** 无任何 EXIF 的最小 JPEG（模拟微信压缩转发图）。 */
export function buildPlainJpeg() {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
}

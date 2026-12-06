/**
 * Photo save & system share adapter for Web / iOS PWA with a reserved
 * Step 3 Capacitor native photo album hook.
 *
 * iPhone Safari / PWA cannot silently auto-save photos to the iOS Photos app:
 * this module never fakes auto-save and instead offers Web Share (`navigator.share`
 * with file attachment, where iOS provides "存储图像") and clean Blob download.
 */

let nativePhotoAlbumSaver = null;
let nativePhotoSharer = null;

/**
 * Registers a Step 3 Capacitor native photo album saver callback.
 * Signature: async ({ blob, filename, workDate, purpose }) => ({ saved: boolean, uri?: string, message?: string })
 */
export function registerNativePhotoSaver(saverFn) {
  if (saverFn !== null && typeof saverFn !== 'function') {
    throw new TypeError('saverFn must be a function or null');
  }
  nativePhotoAlbumSaver = saverFn;
}

/**
 * Returns true if a Step 3 Capacitor native album saver has been registered.
 */
export function hasNativePhotoSaver() {
  return typeof nativePhotoAlbumSaver === 'function';
}

/**
 * Registers a Step 3 Capacitor native file sharer callback (e.g. Filesystem Cache + @capacitor/share).
 * Signature: async ({ blob, file, filename }) => ({ ok: boolean, cancelled?: boolean, message?: string })
 */
export function registerNativePhotoSharer(sharerFn) {
  if (sharerFn !== null && typeof sharerFn !== 'function') {
    throw new TypeError('sharerFn must be a function or null');
  }
  nativePhotoSharer = sharerFn;
}

/**
 * Returns true if a Step 3 Capacitor native sharer hook has been registered.
 */
export function hasNativePhotoSharer() {
  return typeof nativePhotoSharer === 'function';
}

/**
 * Ensures any shared/saved watermark photo uses a clean `.jpg` filename extension.
 */
export function ensureJpegFilename(filename = 'workhours-photo.jpg') {
  const base = String(filename || 'workhours-photo.jpg').trim() || 'workhours-photo.jpg';
  if (/\.jpe?g$/i.test(base)) {
    return base.replace(/\.jpeg$/i, '.jpg');
  }
  if (/\.[^./\\]+$/.test(base)) {
    return base.replace(/\.[^./\\]+$/, '.jpg');
  }
  return `${base}.jpg`;
}

/**
 * Detects iOS / iPadOS Safari or standalone iOS PWA.
 */
export function isIosDevice() {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const isClassicIos = /iPhone|iPad|iPod/i.test(ua);
  const isIpadOsDesktopUa =
    /Macintosh/i.test(ua) &&
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 1;
  return isClassicIos || isIpadOsDesktopUa;
}

/**
 * Synchronously wraps a JPEG-compatible Blob into a standard `image/jpeg` File with `.jpg` suffix.
 */
export function createJpegShareFileSync(blob, filename = 'workhours-photo.jpg') {
  if (!blob || typeof File !== 'function') {
    return null;
  }
  const jpgName = ensureJpegFilename(filename);
  if (blob instanceof File && blob.type === 'image/jpeg' && /\.jpg$/i.test(blob.name)) {
    return blob;
  }
  return new File([blob], jpgName, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  });
}

/**
 * Pre-converts any photo Blob into a standard `image/jpeg` `.jpg` File ahead of user click
 * so `navigator.share({ files: [jpgFile] })` executes with zero async delay (preserving user gesture).
 */
export async function prepareShareableJpegFile(blob, filename = 'workhours-photo.jpg') {
  if (!blob || typeof File !== 'function') {
    return null;
  }
  const jpgName = ensureJpegFilename(filename);
  if (blob.type === 'image/jpeg') {
    return createJpegShareFileSync(blob, jpgName);
  }

  // Convert non-JPEG image (e.g. PNG/WebP) to standard image/jpeg via temporary canvas
  if (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof URL?.createObjectURL === 'function'
  ) {
    const tmpUrl = URL.createObjectURL(blob);
    const canvas = document.createElement('canvas');
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image load failed'));
        el.src = tmpUrl;
      });
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w > 0 && h > 0) {
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const jpgBlob = await new Promise((resolve) => {
            canvas.toBlob((b) => resolve(b || null), 'image/jpeg', 0.92);
          });
          if (jpgBlob) {
            return new File([jpgBlob], jpgName, {
              type: 'image/jpeg',
              lastModified: Date.now(),
            });
          }
        }
      }
    } catch {
      // Fall back to wrapping original bytes as image/jpeg
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      try {
        URL.revokeObjectURL(tmpUrl);
      } catch {
        // ignore
      }
    }
  }

  return createJpegShareFileSync(blob, jpgName);
}

/**
 * Returns true if the current browser supports sharing a JPEG File via Web Share API.
 */
export function canSharePhotoFile(blobOrFile, filename = 'workhours-photo.jpg') {
  if (
    !blobOrFile ||
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof File !== 'function'
  ) {
    return false;
  }
  try {
    const file = createJpegShareFileSync(blobOrFile, filename);
    if (!file) {
      return false;
    }
    if (typeof navigator.canShare === 'function') {
      return Boolean(navigator.canShare({ files: [file] }));
    }
    return false;
  } catch {
    return false;
  }
}

async function blobToBase64Data(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Optional Capacitor Android native cache-file + @capacitor/share path.
 * Returns null if not running in a Capacitor native shell with Share + Filesystem plugins.
 */
async function tryCapacitorNativeShare({ blob, file, filename }) {
  if (typeof nativePhotoSharer === 'function') {
    const res = await nativePhotoSharer({ blob, file, filename });
    return {
      ok: Boolean(res?.ok),
      cancelled: Boolean(res?.cancelled),
      reason: res?.cancelled ? 'cancelled' : res?.ok ? 'shared' : 'error',
      message:
        res?.message ||
        (res?.ok ? '已调起系统分享' : res?.cancelled ? '已取消分享' : '系统分享失败'),
    };
  }

  const cap = typeof globalThis !== 'undefined' ? globalThis.Capacitor : null;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
    return null;
  }

  const SharePlugin = cap.Plugins?.Share;
  const FilesystemPlugin = cap.Plugins?.Filesystem;
  if (
    !SharePlugin ||
    typeof SharePlugin.share !== 'function' ||
    !FilesystemPlugin ||
    typeof FilesystemPlugin.writeFile !== 'function'
  ) {
    return null;
  }

  try {
    const jpgName = ensureJpegFilename(filename);
    const cachePath = `share_${Date.now()}_${jpgName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')}`;
    const base64Data = await blobToBase64Data(file || blob);
    const written = await FilesystemPlugin.writeFile({
      path: cachePath,
      data: base64Data,
      directory: 'CACHE',
    });
    let fileUri = written?.uri || '';
    if (!fileUri && typeof FilesystemPlugin.getUri === 'function') {
      const uriRes = await FilesystemPlugin.getUri({ path: cachePath, directory: 'CACHE' });
      fileUri = uriRes?.uri || '';
    }
    if (!fileUri) {
      return null;
    }
    await SharePlugin.share({
      files: [fileUri],
    });
    return { ok: true, cancelled: false, reason: 'shared', message: '已调起系统分享' };
  } catch (err) {
    if (err?.name === 'AbortError' || /cancel/i.test(String(err?.message || ''))) {
      return { ok: false, cancelled: true, reason: 'cancelled', message: '已取消分享' };
    }
    return {
      ok: false,
      cancelled: false,
      reason: 'error',
      message: '直接调起分享失败，请点「下载图片」保存到相册后再从微信发送',
    };
  }
}

/**
 * Attempts to save the watermarked photo via the reserved Step 3 Capacitor native album hook.
 * On Web / iOS PWA (no native saver registered), cleanly reports { supported: false, saved: false }.
 */
export async function savePhotoToNativeAlbum({ blob, filename, workDate, purpose } = {}) {
  if (!hasNativePhotoSaver()) {
    return {
      supported: false,
      saved: false,
      message: '当前为网页版，暂不支持自动写入系统相册',
    };
  }
  const res = await nativePhotoAlbumSaver({ blob, filename, workDate, purpose });
  return {
    supported: true,
    saved: Boolean(res?.saved),
    uri: res?.uri ?? null,
    message: res?.message ?? (res?.saved ? '已保存到系统相册' : '保存相册失败'),
  };
}

/**
 * Shares a standard image/jpeg `.jpg` File through the OS share sheet.
 * CRITICAL WeChat / iOS PWA fix:
 * - Uses pre-built `preparedFile` synchronously (zero async work before `navigator.share` to preserve user gesture).
 * - Checks `navigator.canShare({ files: [jpgFile] })` first.
 * - Passes STRICTLY `{ files: [jpgFile] }` ONLY (NO `title`, `text`, or `url`, which causes WeChat "共享失败").
 */
export async function sharePhotoFile({
  blob,
  preparedFile = null,
  filename = 'workhours-photo.jpg',
} = {}) {
  const sourceBlob = preparedFile || blob;
  if (!sourceBlob) {
    return { ok: false, cancelled: false, reason: 'missing_blob', message: '没有可分享的照片' };
  }

  const jpgName = ensureJpegFilename(filename);
  const jpgFile =
    preparedFile instanceof File && preparedFile.type === 'image/jpeg'
      ? preparedFile
      : createJpegShareFileSync(sourceBlob, jpgName);

  // Prefer Capacitor native cache-file share when running inside native wrapper
  if (hasNativePhotoSharer() || globalThis?.Capacitor?.isNativePlatform?.()) {
    const nativeRes = await tryCapacitorNativeShare({
      blob: sourceBlob,
      file: jpgFile,
      filename: jpgName,
    });
    if (nativeRes) {
      return nativeRes;
    }
  }

  if (
    !jpgFile ||
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function' ||
    !navigator.canShare({ files: [jpgFile] })
  ) {
    return {
      ok: false,
      cancelled: false,
      reason: 'unsupported',
      message: isIosDevice()
        ? '当前浏览器不支持直接分享图片文件，请点「下载图片」或长按上方图片存到相册后再从微信发送'
        : '当前浏览器不支持直接分享图片文件，请点「下载图片」保存后再从微信发送',
    };
  }

  try {
    // STRICT: pass ONLY { files: [jpgFile] } — NO title/text/url to avoid WeChat "共享失败"
    await navigator.share({
      files: [jpgFile],
    });
    return { ok: true, cancelled: false, reason: 'shared', message: '已调起系统分享' };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, cancelled: true, reason: 'cancelled', message: '已取消分享' };
    }
    return {
      ok: false,
      cancelled: false,
      reason: 'error',
      message:
        '直接调起分享失败（部分微信/系统环境限制网页直传），请点「下载图片」保存到相册后再从微信发送，或长按上方图片保存',
    };
  }
}

/**
 * Downloads a photo Blob cleanly and revokes the temporary ObjectURL afterward.
 */
export function downloadPhotoBlob({ blob, filename = 'workhours-photo.jpg' } = {}) {
  if (!blob || typeof document === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return { ok: false, message: '当前环境不支持下载图片' };
  }
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 1500);
    return {
      ok: true,
      message: isIosDevice()
        ? '已触发图片下载；如需存入 iPhone 相册，请点「分享/存相册」选存储图像或长按图片保存'
        : '已开始下载水印照片',
    };
  } catch {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
    return { ok: false, message: '下载图片失败，请长按图片保存' };
  }
}

const FILENAME_PURPOSE_MAP = Object.freeze({
  clock_in: '上班',
  clock_out: '下班',
  field: '外勤',
  midway: '中途',
  makeup: '补卡',
  comp_off: '调休',
  no_work: '调休',
  attachment: '附件',
});

/**
 * Generates a readable local filename for exported/shared watermark photos.
 */
export function buildWatermarkPhotoFilename({ workDate = '', timeStr = '', purpose = 'clock' } = {}) {
  const safeDate = String(workDate || 'photo').replace(/[^0-9-]/g, '') || 'photo';
  const safeTime = String(timeStr || '').replace(/[^0-9]/g, '');
  const mappedPurpose =
    FILENAME_PURPOSE_MAP[purpose] ||
    String(purpose || '打卡').replace(/[^a-z0-9_\u4e00-\u9fa5-]/gi, '') ||
    '打卡';
  return safeTime
    ? `打卡_${safeDate}_${safeTime}_${mappedPurpose}.jpg`
    : `打卡_${safeDate}_${mappedPurpose}.jpg`;
}

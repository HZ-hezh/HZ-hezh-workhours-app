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
 * Ensures any shared/saved watermark photo uses a pure ASCII alphanumeric `.jpg` filename
 * (e.g. `work_20260318_0815.jpg`) so WeChat / Android / iOS share sheets never reject it.
 */
export function ensureJpegFilename(filename = 'work_photo.jpg') {
  const raw = String(filename || '').trim();
  const withoutExt = raw.replace(/\.[^./\\]+$/, '');
  const asciiStem = withoutExt
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${asciiStem || 'work_photo'}.jpg`;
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
 * Detects Android mobile browsers / WebViews.
 */
export function isAndroidDevice() {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  return /Android/i.test(ua);
}

/**
 * Detects WeChat built-in WebView browser (`/MicroMessenger/i`).
 */
export function isWeChatBrowser() {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  return /MicroMessenger/i.test(ua);
}

/**
 * Classifies current Web/PWA runtime into `'wechat' | 'ios' | 'android' | 'desktop'`.
 */
export function detectSharePlatform() {
  if (isWeChatBrowser()) {
    return 'wechat';
  }
  if (isIosDevice()) {
    return 'ios';
  }
  if (isAndroidDevice()) {
    return 'android';
  }
  return 'desktop';
}

/**
 * Returns platform-tailored photo save/share button labels and visibility.
 * Direct buttons only: never nags the user to long-press.
 */
export function getPhotoShareUiGuidance(platform = detectSharePlatform()) {
  return {
    platform,
    imageFirst: platform === 'wechat',
    showShareButton: true,
    showDownloadButton: true,
    shareButtonLabel: '分享图片',
    downloadButtonLabel: '保存到相册',
    downloadButtonVariant: 'secondary',
    highlightHint: '',
    warningHint: '',
  };
}

/**
 * Synchronously wraps a JPEG-compatible Blob into a standard `image/jpeg` File with `.jpg` suffix.
 */
export function createJpegShareFileSync(blob, filename = 'work_photo.jpg') {
  if (!blob || typeof File !== 'function') {
    return null;
  }
  const jpgName = ensureJpegFilename(filename);
  if (blob instanceof File && blob.type === 'image/jpeg' && blob.name === jpgName) {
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
export async function prepareShareableJpegFile(blob, filename = 'work_photo.jpg') {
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
export function canSharePhotoFile(blobOrFile, filename = 'work_photo.jpg') {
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
 * Losslessly converts a photo Blob directly to a `data:image/jpeg;base64,...` Data URL
 * using `FileReader.readAsDataURL(blob)` (NEVER redraws or recompresses via Canvas `toDataURL`).
 */
export async function blobToJpegDataUrl(blob) {
  if (!blob) {
    return null;
  }

  if (typeof FileReader !== 'undefined') {
    try {
      const rawDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
        reader.readAsDataURL(blob);
      });
      if (typeof rawDataUrl === 'string' && rawDataUrl.includes(';base64,')) {
        if (/^data:image\/jpeg;base64,/i.test(rawDataUrl)) {
          return rawDataUrl;
        }
        const base64Part = rawDataUrl.slice(rawDataUrl.indexOf(';base64,') + 8);
        return `data:image/jpeg;base64,${base64Part}`;
      }
    } catch {
      // Fall through to bit-exact ArrayBuffer -> base64 encoding
    }
  }

  const base64 = await blobToBase64Data(blob);
  return `data:image/jpeg;base64,${base64}`;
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
    const cachePath = `share_${Date.now()}_${jpgName}`;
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
      message: '直接调起分享失败，请长按上方图片保存或点「下载图片」后再从微信发送',
    };
  }
}

/**
 * Attempts to save the watermarked photo to the native system Photos/Gallery:
 * 1. Registered custom hook (`registerNativePhotoSaver`)
 * 2. Capacitor iOS / Android native shell (`Media.savePhoto` + `Filesystem` cache file)
 * On pure Web / PWA, cleanly reports { supported: false, saved: false }.
 */
export async function savePhotoToNativeAlbum({ blob, filename, workDate, purpose } = {}) {
  if (hasNativePhotoSaver()) {
    const res = await nativePhotoAlbumSaver({ blob, filename, workDate, purpose });
    return {
      supported: true,
      saved: Boolean(res?.saved),
      uri: res?.uri ?? null,
      message: res?.message ?? (res?.saved ? '已保存到手机相册' : '保存相册失败'),
    };
  }

  const cap = typeof globalThis !== 'undefined' ? globalThis.Capacitor : null;
  if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
    const MediaPlugin = cap.Plugins?.Media;
    const FilesystemPlugin = cap.Plugins?.Filesystem;
    if (
      blob &&
      MediaPlugin &&
      typeof MediaPlugin.savePhoto === 'function' &&
      FilesystemPlugin &&
      typeof FilesystemPlugin.writeFile === 'function'
    ) {
      try {
        const jpgName = ensureJpegFilename(filename);
        const cachePath = `album_${Date.now()}_${jpgName}`;
        const base64Data = await blobToBase64Data(blob);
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
        if (fileUri) {
          await MediaPlugin.savePhoto({ path: fileUri });
          return {
            supported: true,
            saved: true,
            uri: fileUri,
            message: '已保存到手机相册',
          };
        }
      } catch (err) {
        const detail = err instanceof Error && err.message ? err.message : '';
        return {
          supported: true,
          saved: false,
          uri: null,
          message: detail ? `保存失败：${detail}` : '写入手机相册失败，请检查相册权限',
        };
      }
    }
  }

  return {
    supported: false,
    saved: false,
    message: '当前为网页版，暂不支持自动写入系统相册',
  };
}

/**
 * Shares a standard image/jpeg `.jpg` File through the OS share sheet.
 * CRITICAL WeChat / iOS PWA fix:
 * - Uses pre-built `preparedFile` synchronously (zero async work before `navigator.share` to preserve user gesture).
 * - Uses pure ASCII alphanumeric filename (`work_YYYYMMDD_HHMM.jpg`).
 * - Checks `navigator.canShare({ files: [jpgFile] })` first.
 * - Passes STRICTLY `{ files: [jpgFile] }` ONLY (NO `title`, `text`, or `url`, which causes WeChat "共享失败").
 */
export async function sharePhotoFile({
  blob,
  preparedFile = null,
  filename = 'work_photo.jpg',
} = {}) {
  const sourceBlob = preparedFile || blob;
  if (!sourceBlob) {
    return { ok: false, cancelled: false, reason: 'missing_blob', message: '没有可分享的照片' };
  }

  const jpgName = ensureJpegFilename(filename);
  const jpgFile =
    preparedFile instanceof File &&
    preparedFile.type === 'image/jpeg' &&
    /^[a-zA-Z0-9_-]+\.jpg$/.test(preparedFile.name)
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
        ? '当前浏览器不支持直接分享图片文件，请长按上方图片存相册或点「下载图片」后再从微信发送'
        : '当前浏览器不支持直接分享图片文件，请长按上方图片选【保存图片】或点「下载图片」后再从微信发送',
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
        '直接调起分享失败（部分微信/系统环境限制网页直传），请长按上方图片保存或点「下载图片」后再从微信发送',
    };
  }
}

export const ANDROID_DOWNLOAD_HINT =
  '已下载到浏览器【下载】文件夹，存相册请长按上方图片选【保存图片】';
export const IOS_DOWNLOAD_HINT =
  '已保存到【文件】App，存相册请长按上方图片或点分享选【存储图像】';
export const DESKTOP_DOWNLOAD_HINT =
  '已开始下载图片，也可长按或右键上方图片保存';

/**
 * Returns platform-specific guidance after triggering browser file download.
 */
export function getPhotoDownloadHint() {
  if (isIosDevice()) {
    return IOS_DOWNLOAD_HINT;
  }
  if (isAndroidDevice()) {
    return ANDROID_DOWNLOAD_HINT;
  }
  return DESKTOP_DOWNLOAD_HINT;
}

/**
 * Downloads a photo Blob cleanly and revokes the temporary ObjectURL afterward.
 * Returns platform-specific guidance for Android vs iOS Web/PWA.
 */
export function downloadPhotoBlob({ blob, filename = 'work_photo.jpg' } = {}) {
  if (!blob || typeof document === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return { ok: false, message: '当前环境不支持下载图片' };
  }
  const safeFilename = ensureJpegFilename(filename);
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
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
      message: getPhotoDownloadHint(),
    };
  } catch {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
    return { ok: false, message: '下载图片失败，请长按上方图片保存' };
  }
}

/**
 * Generates a pure ASCII alphanumeric filename (`work_YYYYMMDD_HHMM.jpg`)
 * for exported/shared watermark photos so mobile OS & WeChat share sheets never reject it.
 */
export function buildWatermarkPhotoFilename({ workDate = '', timeStr = '' } = {}) {
  const dateDigits = String(workDate || '').replace(/[^0-9]/g, '').slice(0, 8);
  const timeDigits = String(timeStr || '').replace(/[^0-9]/g, '').slice(0, 4);
  const safeDate = dateDigits || 'photo';
  return timeDigits ? `work_${safeDate}_${timeDigits}.jpg` : `work_${safeDate}.jpg`;
}

export const buildPhotoFileName = buildWatermarkPhotoFilename;

/**
 * Copies a photo Blob onto the system clipboard via ClipboardItem (converting to PNG on demand
 * when needed by browser Clipboard APIs, without modifying the original JPEG blob).
 */
export async function copyPhotoBlobToClipboard(blob) {
  if (
    !blob ||
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.write !== 'function' ||
    typeof ClipboardItem !== 'function'
  ) {
    return { ok: false, reason: 'unsupported', message: '当前环境不支持复制图片到剪贴板' };
  }

  let clipBlob = blob;
  if (blob.type !== 'image/png' && typeof document !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    const tmpUrl = URL.createObjectURL(blob);
    const canvas = document.createElement('canvas');
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = tmpUrl;
      });
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w > 0 && h > 0) {
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, w, h);
          const pngBlob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b || null), 'image/png'));
          if (pngBlob) clipBlob = pngBlob;
        }
      }
    } catch {
      // Fallback to original blob type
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

  try {
    const mime = clipBlob.type || 'image/png';
    await navigator.clipboard.write([new ClipboardItem({ [mime]: clipBlob })]);
    return {
      ok: true,
      method: 'clipboard',
      reason: 'copied',
      message: '已复制图片，切回微信粘贴即可发大图',
    };
  } catch {
    return {
      ok: false,
      method: 'clipboard',
      reason: 'error',
      message: '剪贴板复制受限，请长按上方高清图片发送或保存',
    };
  }
}

/**
 * Direct repeatable "Share Photo" pipeline (never pops open lightbox, never nags to long-press):
 * 1. Capacitor native share (`registerNativePhotoSharer` or `Capacitor.Plugins.Share` + `Filesystem`) — iOS & Android App
 * 2. Web Share API (`navigator.share({ files: [jpgFile] })`) synchronously on click
 * 3. Direct Clipboard image copy (`ClipboardItem` PNG) for environments without Web Share (e.g. WeChat WebView / desktop)
 * 4. Honest unsupported response without hijacking the UI
 */
export async function sendPhotoToFriend({
  blob,
  preparedFile = null,
  filename = 'work_photo.jpg',
} = {}) {
  const sourceBlob = blob || preparedFile;
  if (!sourceBlob) {
    return {
      ok: false,
      cancelled: false,
      method: 'none',
      reason: 'missing_blob',
      showLightbox: false,
      message: '没有可分享的照片',
    };
  }

  const jpgName = ensureJpegFilename(filename);
  const jpgFile =
    preparedFile instanceof File &&
    preparedFile.type === 'image/jpeg' &&
    /^[a-zA-Z0-9_-]+\.jpg$/.test(preparedFile.name)
      ? preparedFile
      : createJpegShareFileSync(sourceBlob, jpgName);

  // Layer 1: Native Capacitor bridge (iOS & Android native apps)
  if (hasNativePhotoSharer() || globalThis?.Capacitor?.isNativePlatform?.()) {
    const nativeRes = await tryCapacitorNativeShare({
      blob: sourceBlob,
      file: jpgFile,
      filename: jpgName,
    });
    if (nativeRes) {
      return { ...nativeRes, method: 'native', showLightbox: false };
    }
  }

  // Layer 2: Web Share API directly on user click (strictly { files: [jpgFile] } ONLY; skip in WeChat where Web Share is blocked)
  if (
    !isWeChatBrowser() &&
    jpgFile &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [jpgFile] }))
  ) {
    try {
      await navigator.share({ files: [jpgFile] });
      return {
        ok: true,
        cancelled: false,
        method: 'share',
        reason: 'shared',
        showLightbox: false,
        message: '已调起系统分享',
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        return {
          ok: false,
          cancelled: true,
          method: 'share',
          reason: 'cancelled',
          showLightbox: false,
          message: '',
        };
      }
      // Fall through to direct clipboard image copy on non-cancel error
    }
  }

  // Layer 3: Direct Clipboard image copy (pasting in WeChat sends a real image bubble, NOT a file card)
  const clipRes = await copyPhotoBlobToClipboard(sourceBlob);
  if (clipRes.ok) {
    return {
      ok: true,
      cancelled: false,
      method: 'clipboard',
      reason: 'copied',
      showLightbox: false,
      message: '已复制图片，切回微信粘贴即可直接发图',
    };
  }

  // Layer 4: Clean unsupported response (NO lightbox popup, NO long-press nag)
  return {
    ok: false,
    cancelled: false,
    method: 'unsupported',
    reason: 'unsupported',
    showLightbox: false,
    message: '当前浏览器不支持网页直接分享，打包成 App 后可一键直发微信',
  };
}

/**
 * Returns a concise human-readable label explaining the actual save path on the current platform,
 * displayed beside Save-to-Album buttons so users always know where the photo goes.
 */
export function getPhotoSavePathLabel() {
  if (hasNativePhotoSaver() || globalThis?.Capacitor?.isNativePlatform?.()) {
    return '直存系统相册';
  }
  const platform = detectSharePlatform();
  const canWebShare =
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function';
  if (platform === 'ios') {
    return canWebShare ? '系统分享 → 存储图像' : '下载到「文件」App';
  }
  if (platform === 'android') {
    return canWebShare ? '系统分享 → 保存到相册' : '浏览器下载到本地';
  }
  if (platform === 'wechat') {
    return '浏览器下载（微信限制时需原生 App）';
  }
  return '下载到本地文件夹';
}

/**
 * Direct-to-Gallery save helper (NEVER opens an image viewer, NEVER nags to long-press):
 * 1. Capacitor native iOS / Android App: writes directly into system Photos / Gallery
 *    (`registerNativePhotoSaver` or `Capacitor.Plugins.Media.savePhoto` + `Filesystem`),
 *    reporting exact failure reason if permission/write fails (never fakes success).
 * 2. Mobile Web / PWA when native album API is unavailable: invokes OS Share Sheet
 *    (`navigator.share({ files: [jpgFile] })`) with ASCII `work_YYYYMMDD_HHMM.jpg` so the user
 *    can tap 「存储图像」 directly to Photos without opening any photo viewer.
 * 3. Desktop or environments without Web Share file support: triggers clean `<a download>`
 *    with pure ASCII filename and honestly reports exact outcome or failure reason.
 */
export async function savePhotoToDevice(
  blob,
  { filename, fileName, preparedFile = null, workDate, purpose } = {},
) {
  const targetName = ensureJpegFilename(filename || fileName || 'work_photo.jpg');
  const sourceBlob = blob || preparedFile;
  if (!sourceBlob || typeof sourceBlob.size !== 'number' || sourceBlob.size <= 0) {
    return {
      ok: false,
      cancelled: false,
      method: 'none',
      reason: 'empty',
      message: '保存失败：照片数据为空',
    };
  }

  // Layer 1: Capacitor native iOS / Android album saver (direct write to system Photos / Gallery)
  if (hasNativePhotoSaver() || globalThis?.Capacitor?.isNativePlatform?.()) {
    try {
      const nativeRes = await savePhotoToNativeAlbum({
        blob: sourceBlob,
        filename: targetName,
        workDate,
        purpose,
      });
      if (nativeRes.saved) {
        return {
          ok: true,
          cancelled: false,
          method: 'native',
          reason: 'saved',
          message: '已保存到相册',
        };
      }
      if (nativeRes.supported) {
        return {
          ok: false,
          cancelled: false,
          method: 'native',
          reason: 'native_error',
          message: nativeRes.message || '保存失败：写入系统相册被拒绝，请检查相册权限',
        };
      }
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        method: 'native',
        reason: 'native_error',
        message: `保存失败：${err?.message || '写入系统相册异常，请检查相册权限'}`,
      };
    }
  }

  // Layer 2: Mobile PWA / Safari / Chrome (when native album bridge isn't present) -> OS Share 「存储图像」
  const jpgFile =
    preparedFile instanceof File &&
    preparedFile.type === 'image/jpeg' &&
    /^[a-zA-Z0-9_-]+\.jpg$/.test(preparedFile.name)
      ? preparedFile
      : createJpegShareFileSync(sourceBlob, targetName);

  if (
    !isWeChatBrowser() &&
    (isIosDevice() || isAndroidDevice()) &&
    jpgFile &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [jpgFile] })
  ) {
    try {
      await navigator.share({ files: [jpgFile] });
      return {
        ok: true,
        cancelled: false,
        method: 'share',
        reason: 'shared_to_save',
        message: isIosDevice()
          ? '已调起系统面板，请点「存储图像」写入相册'
          : '已调起系统保存面板',
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        return {
          ok: false,
          cancelled: true,
          method: 'share',
          reason: 'cancelled',
          message: '',
        };
      }
      // Fall through to browser download only if share failed unexpectedly
    }
  }

  // Layer 3: Direct browser download with pure ASCII filename (work_YYYYMMDD_HHMM.jpg)
  const dl = downloadPhotoBlob({ blob: sourceBlob, filename: targetName });
  if (dl.ok) {
    return {
      ok: true,
      cancelled: false,
      method: 'download',
      reason: 'downloaded',
      message: `已下载 ${targetName}（当前为网页端，不支持直写系统相册）`,
    };
  }
  return {
    ok: false,
    cancelled: false,
    method: 'none',
    reason: 'error',
    message: `保存失败：${dl.message || '当前浏览器不允许保存文件'}`,
  };
}

export function describeSaveResult(result) {
  if (!result) return '';
  if (result.message) return result.message;
  if (result.ok) {
    if (result.method === 'native') return '已保存到相册';
    if (result.method === 'share') return '已调起系统面板，请选「存储图像」';
    return '已下载到本地文件';
  }
  if (result.cancelled) return '';
  return '保存失败，请检查权限或重试';
}

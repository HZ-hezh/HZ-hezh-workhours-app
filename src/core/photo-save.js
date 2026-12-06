/**
 * 把照片保存到用户设备本地。
 *
 * 策略（按顺序）：
 *   1. 已注册的原生保存器（第 3 步 Capacitor 封装时调用 registerNativePhotoSaver 注入，
 *      例如写入系统相册）；
 *   2. iPhone / iPad（Safari / 主屏幕 PWA）：调用系统分享面板，用户点「存储图像」即存入相册；
 *   3. 其他浏览器（安卓 Chrome / 电脑）：<a download> 直接下载到「下载」目录。
 *
 * 永不抛错，返回 { ok, method, reason?, needsUserGesture? }：
 *   - iOS 分享面板必须由「刚刚的点击」触发；拍照后经过异步处理可能失效，
 *     此时返回 needsUserGesture:true，界面应显示「保存到相册」按钮让用户再点一次。
 */

let nativeSaver = null;

/**
 * 第 3 步 Capacitor 接入点：
 *   registerNativePhotoSaver(async (blob, { fileName }) => { ...写入相册...; return true; })
 * 返回 true 表示已保存；返回 false / 抛错则回退到网页方案。
 */
export function registerNativePhotoSaver(fn) {
  nativeSaver = typeof fn === 'function' ? fn : null;
}

export function hasNativePhotoSaver() {
  return typeof nativeSaver === 'function';
}

export function isIosLike(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  return nav.platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1;
}

function sanitizeFileName(name) {
  const fallback = `打卡照片_${Date.now()}.jpg`;
  if (typeof name !== 'string' || !name.trim()) return fallback;
  const cleaned = name.trim().replace(/[\\/:*?"<>|\s]+/g, '_');
  return /\.(jpe?g|png|webp)$/i.test(cleaned) ? cleaned : `${cleaned}.jpg`;
}

/** 生成形如「打卡_上班_2026-03-02_0815.jpg」的文件名。 */
export function buildPhotoFileName({ workDate = '', time = '', purposeLabel = '打卡' } = {}) {
  const t = typeof time === 'string' ? time.replace(':', '') : '';
  const parts = ['打卡', purposeLabel, workDate, t].filter((s) => typeof s === 'string' && s.trim());
  return sanitizeFileName(parts.join('_'));
}

function downloadViaAnchor(blob, fileName, doc) {
  const url = URL.createObjectURL(blob);
  try {
    const a = doc.createElement('a');
    a.href = url;
    a.download = fileName;
    a.rel = 'noopener';
    a.style.display = 'none';
    doc.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // 给浏览器足够时间开始下载再回收
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

/**
 * @param {Blob} blob
 * @param {{ fileName?: string, preferShare?: boolean, env?: { navigator?: any, document?: any, File?: any } }} [opts]
 */
export async function savePhotoToDevice(blob, { fileName, preferShare, env = {} } = {}) {
  if (!blob || typeof blob.size !== 'number' || blob.size <= 0) {
    return { ok: false, method: 'none', reason: 'empty' };
  }
  const nav = env.navigator ?? (typeof navigator !== 'undefined' ? navigator : null);
  const doc = env.document ?? (typeof document !== 'undefined' ? document : null);
  const FileCtor = env.File ?? (typeof File !== 'undefined' ? File : null);
  const name = sanitizeFileName(fileName);

  if (typeof nativeSaver === 'function') {
    try {
      const saved = await nativeSaver(blob, { fileName: name });
      if (saved !== false) return { ok: true, method: 'native' };
    } catch {
      // 原生失败时回退网页方案
    }
  }

  const useShare = preferShare ?? isIosLike(nav);
  if (useShare && nav && typeof nav.share === 'function' && FileCtor) {
    let file = null;
    try {
      file = new FileCtor([blob], name, { type: blob.type || 'image/jpeg' });
    } catch {
      file = null;
    }
    const canShareFiles =
      file && (typeof nav.canShare !== 'function' || nav.canShare({ files: [file] }));
    if (canShareFiles) {
      try {
        await nav.share({ files: [file], title: name });
        return { ok: true, method: 'share' };
      } catch (err) {
        if (err?.name === 'AbortError') {
          return { ok: false, method: 'share', reason: 'cancelled' };
        }
        if (err?.name === 'NotAllowedError') {
          return { ok: false, method: 'share', reason: 'needs_gesture', needsUserGesture: true };
        }
        // 其他错误继续尝试下载
      }
    }
  }

  if (doc && typeof doc.createElement === 'function' && doc.body && typeof URL?.createObjectURL === 'function') {
    try {
      downloadViaAnchor(blob, name, doc);
      return { ok: true, method: 'download' };
    } catch {
      return { ok: false, method: 'download', reason: 'error' };
    }
  }

  return { ok: false, method: 'none', reason: 'unsupported' };
}

/** 保存结果 → 用户提示文字。 */
export function describeSaveResult(result) {
  if (!result) return '';
  if (result.ok) {
    if (result.method === 'native') return '已保存到手机相册';
    if (result.method === 'share') return '已打开保存面板（选「存储图像」即存入相册）';
    return '已下载到手机「下载」目录';
  }
  if (result.reason === 'cancelled') return '已取消保存，可点「保存到相册」重试';
  if (result.needsUserGesture) return 'iPhone 需要再点一次「保存到相册」';
  return '自动保存未成功，可点「保存到相册」重试';
}

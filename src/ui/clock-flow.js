import { shutterFlash, freezeViewfinder, playPhotoFold } from './photo-fold.js';
import { bindPunchConfirmation } from './punch-motion.js';
import { icons } from './icons.js';
import {
  formatLocalDate,
  formatLocalTime,
  parseTimeToMinutes,
  isValidDateString,
  isScheduledWorkday,
  floorTimestampToMinute,
  addDays,
} from '../core/date.js';
import { createClockTimeSource } from '../core/clock-time.js';
import {
  DEFAULT_RULE_SNAPSHOT,
  createRuleSnapshot,
  resolveRuleSnapshotForDate,
  calcWorkHours,
  formatMinutesToChineseDuration,
} from '../core/calc.js';
import { resolveSegmentTimeline } from '../core/validate.js';
import {
  RECORD_STATUS,
  deriveRecordStatus,
  getRecordSegments,
  getActiveSegment,
} from '../core/status.js';
import {
  decodeCleanImage,
  renderWatermarkedPreview,
  compressGalleryPhoto,
  captureVideoFrameAsCleanImage,
  computeBlobHash,
  formatWatermarkDateLine,
  PURPOSE_LABELS,
} from '../core/watermark.js';
import { parseSinglePhoto, UNRECOGNIZED_TIME_MESSAGE } from '../core/photo-parse.js';
import {
  LOCATION_SOURCE_LABELS,
  resolveInitialLocation,
  resolveLiveLocationWithAddress,
} from '../core/location.js';
import {
  hasNativePhotoSaver,
  sendPhotoToFriend,
  savePhotoToDevice,
  prepareShareableJpegFile,
  createJpegShareFileSync,
  blobToJpegDataUrl,
  buildWatermarkPhotoFilename,
  getPhotoShareUiGuidance,
  getPhotoSavePathLabel,
} from '../core/media-share.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openSheet,
  openChoiceDialog,
  openConfirmDialog,
  openPhotoViewer,
  renderLunchPresetBar,
  formatBytes,
  formatCandidateSourcesLabel,
  formatChineseWeekday,
} from './components.js';

/**
 * Resolves the canonical takenTime stored for a gallery photo.
 * User-edited form time ALWAYS overrides stale parsedTime so record clockIn/clockOut
 * and photo thumbnail takenTime never diverge.
 */
export function resolveGalleryPhotoTakenTime({
  parsedTime = null,
  activeTime = null,
  userEditedTime = false,
} = {}) {
  if (userEditedTime && parseTimeToMinutes(activeTime) !== null) {
    return activeTime;
  }
  if (parseTimeToMinutes(parsedTime) !== null) {
    return parsedTime;
  }
  return parseTimeToMinutes(activeTime) !== null ? activeTime : null;
}

const CLOCK_OUT_QUICK_NOTES = ['提前下班', '下雨停工', '半天收工'];
const COMP_OFF_REST_QUICK_NOTES = ['调休', '倒休', '事假'];
const COMP_OFF_MAKEUP_QUICK_NOTES = ['调休补班', '周末补班'];

function getLiveNowMs(store) {
  return typeof store?.getNowMs === 'function' ? store.getNowMs() : Date.now();
}

function formatLocalTimeWithSeconds(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function getLocationTagClass(source) {
  if (source === 'gps') return 'tag tag-gps';
  if (source === 'last') return 'tag tag-last';
  if (source === 'manual') return 'tag tag-manual';
  return 'tag tag-empty';
}

function getLocationTagLabel(source) {
  return LOCATION_SOURCE_LABELS[source] || '未填写';
}

function formatSaveError(err) {
  const name = err?.name || '';
  const msg = err?.message || String(err || '');
  if (name === 'ConstraintError' || msg.includes('Key already exists') || msg.includes('ConstraintError')) {
    return '该日期已有主班次记录，请在日历中查看或编辑当日记录';
  }
  return msg || '保存失败，请检查填写内容';
}

/**
 * Opens a post-capture confirmation sheet after a watermark camera photo is recorded:
 * - Renders unobstructed `data:image/jpeg;base64,...` image with actual `W×H · KB` spec readout.
 * - Exposes a repeatable primary 「发送给朋友 / 分享图片」 button (native bridge -> Web Share ->
 *   ClipboardItem -> unobstructed long-press highlight) and repeatable save button.
 */
export function openPostCaptureShareSheet({
  blob,
  width = 0,
  height = 0,
  byteSize = 0,
  workDate,
  timeStr,
  purpose,
  locationName,
  summaryText,
} = {}) {
  if (!blob) return null;

  let closed = false;
  let sending = false;
  let saving = false;
  const filename = buildWatermarkPhotoFilename({ workDate, timeStr, purpose });
  const nativeSaverAvailable = hasNativePhotoSaver();
  const guidance = getPhotoShareUiGuidance();

  // Pre-build & cache standard image/jpeg File immediately on open so clicking Share has zero async delay
  let preparedJpegFile = createJpegShareFileSync(blob, filename);
  prepareShareableJpegFile(blob, filename)
    .then((file) => {
      if (!closed && file) {
        preparedJpegFile = file;
      }
    })
    .catch(() => {});

  const bodyEl = document.createElement('div');
  bodyEl.dataset.testid = 'post-capture-share-sheet';
  bodyEl.style.display = 'flex';
  bodyEl.style.flexDirection = 'column';
  bodyEl.style.gap = '12px';
  bodyEl.style.paddingBottom = '16px';

  const initialBytes = byteSize || blob.size || 0;
  const initialSpecParts = [];
  if (width > 0 && height > 0) initialSpecParts.push(`${width}×${height}`);
  if (initialBytes > 0) initialSpecParts.push(formatBytes(initialBytes));

  const summaryCardHtml = `
    <div class="settings-card" style="padding:12px 14px;">
      <strong style="color:var(--primary);">${escapeHtml(summaryText || '打卡记录已保存')}</strong>
      <div style="font-size:12.5px;color:var(--ink-muted);margin-top:4px;">
        ${escapeHtml(workDate || '')}${timeStr ? ` · ${escapeHtml(timeStr)}` : ''}${locationName ? ` · ${escapeHtml(locationName)}` : ''}
      </div>
    </div>
  `;

  const imageStageHtml = `
    <div class="photo-viewer-stage" data-role="post-capture-img-stage">
      <div class="photo-placeholder">正在加载高清图片…</div>
    </div>
    <div class="photo-spec-meta" data-role="post-capture-spec" data-testid="post-capture-photo-spec"${initialSpecParts.length ? '' : ' hidden style="display:none;"'}>${escapeHtml(initialSpecParts.join(' · '))}</div>
  `;

  bodyEl.innerHTML = guidance.imageFirst
    ? `${imageStageHtml}${summaryCardHtml}`
    : `${summaryCardHtml}${imageStageHtml}`;

  const imgStage = bodyEl.querySelector('[data-role="post-capture-img-stage"]');
  const specEl = bodyEl.querySelector('[data-role="post-capture-spec"]');

  const updateSpec = (w, h, sz) => {
    if (closed || !specEl) return;
    const parts = [];
    if (w > 0 && h > 0) parts.push(`${w}×${h}`);
    if (sz > 0) parts.push(formatBytes(sz));
    if (parts.length > 0) {
      specEl.textContent = parts.join(' · ');
      setVisible(specEl, true);
    }
  };

  const openFullHdLightbox = () => {
    openPhotoViewer({
      blob,
      width,
      height,
      byteSize: blob.size || byteSize,
      filename,
      title: `${workDate || ''} ${timeStr || ''}`.trim() || '打卡水印成图',
      subtitle: locationName || '',
    });
  };

  blobToJpegDataUrl(blob)
    .then((dataUrl) => {
      if (closed || !imgStage) return;
      if (dataUrl) {
        const img = document.createElement('img');
        img.alt = '打卡水印成图';
        img.className = 'photo-preview photo-viewer-img';
        img.style.maxHeight = guidance.imageFirst ? '46dvh' : '320px';
        img.style.cursor = 'zoom-in';
        img.onload = () => {
          updateSpec(img.naturalWidth || width, img.naturalHeight || height, blob.size || byteSize);
        };
        img.addEventListener('click', () => openFullHdLightbox());
        img.src = dataUrl;
        imgStage.innerHTML = '';
        imgStage.appendChild(img);
      } else {
        imgStage.innerHTML = '<div class="photo-placeholder">照片预览不可用</div>';
      }
    })
    .catch(() => {
      if (!closed && imgStage) {
        imgStage.innerHTML = '<div class="photo-placeholder">照片预览加载失败</div>';
      }
    });

  const footerEl = document.createElement('div');
  footerEl.style.display = 'flex';
  footerEl.style.flexDirection = 'column';
  footerEl.style.gap = '8px';
  footerEl.style.width = '100%';

  // Direct Share CTA (executes share directly; NEVER pops open lightbox or nags to long-press)
  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'btn btn-primary btn-block';
  shareBtn.dataset.testid = 'btn-share-watermark';
  shareBtn.textContent = guidance.shareButtonLabel || '分享图片';
  shareBtn.addEventListener('click', async () => {
    if (sending || closed) return;
    sending = true;
    try {
      const res = await sendPhotoToFriend({
        blob,
        preparedFile: preparedJpegFile,
        filename,
      });
      if (closed) return;
      if (res.ok) {
        if (res.message) showToast(res.message, 'success', 3200);
      } else if (!res.cancelled && res.message) {
        showToast(res.message, 'info', 3600);
      }
    } finally {
      sending = false;
    }
  });
  footerEl.appendChild(shareBtn);

  // Direct Save-to-Album CTA (Capacitor native album -> Mobile PWA share 存储图像 -> pure ASCII download)
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn btn-secondary btn-block';
  saveBtn.dataset.testid = nativeSaverAvailable ? 'btn-save-native-album' : 'btn-download-watermark';
  saveBtn.textContent = guidance.downloadButtonLabel || '保存到相册';
  saveBtn.addEventListener('click', async () => {
    if (saving || closed) return;
    saving = true;
    try {
      const res = await savePhotoToDevice(blob, {
        filename,
        preparedFile: preparedJpegFile,
        workDate,
        purpose,
      });
      if (!closed && !res.cancelled && res.message) {
        showToast(res.message, res.ok ? 'success' : 'error', 3600);
      }
    } finally {
      saving = false;
    }
  });
  footerEl.appendChild(saveBtn);

  const savePathHint = document.createElement('div');
  savePathHint.className = 'photo-save-path-hint';
  savePathHint.dataset.testid = 'post-capture-save-path';
  savePathHint.textContent = `当前保存路径：${getPhotoSavePathLabel()}`;
  footerEl.appendChild(savePathHint);

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'btn btn-ghost btn-block';
  doneBtn.dataset.testid = 'btn-finish-share';
  doneBtn.textContent = '完成';
  footerEl.appendChild(doneBtn);

  const sheet = openSheet({
    title: '保存或分享水印照',
    bodyEl,
    footerEl,
    onClose: () => {
      closed = true;
      preparedJpegFile = null;
      if (imgStage) {
        imgStage.querySelectorAll('img').forEach((img) => {
          img.src = '';
        });
      }
    },
  });

  doneBtn.addEventListener('click', () => sheet.close());
  return sheet;
}

/**
 * Shared capture & confirm sheet controller for clock-in and clock-out flows.
 */
function openClockCaptureSheet(store, config) {
  const {
    mode, // 'clock_in' | 'add_segment' | 'clock_out'
    title,
    purpose,
    initialWorkDate,
    allowEditWorkDate = false,
    targetRecord = null,
    backfillClockIn = false,
    clockOutOnlyMissing = false,
  } = config;

  const transfer = config.transfer;
  const isStartMode = mode === 'clock_in' || mode === 'add_segment';
  const state = store.getState();
  const settings = state.settings || {};
  const locations = Array.isArray(state.locations) ? state.locations : [];
  const dayOverrides = state.dayOverrides || {};
  const allowClockTimeEdit = Boolean(settings.allowClockTimeEdit);

  const getEffectiveCameraNowMs = () => getLiveNowMs(store);

  const initialLiveMs = getEffectiveCameraNowMs();
  const nowDate = new Date(floorTimestampToMinute(initialLiveMs));
  const todayDate = formatLocalDate(nowDate);
  const nowTimeStr = formatLocalTime(nowDate);

  const existingTargetSegments = targetRecord ? getRecordSegments(targetRecord) : [];
  const activeTargetSeg = targetRecord ? getActiveSegment(targetRecord) : null;
  const deferOutId = config.deferOutId;
  const segmentCount = existingTargetSegments.length;
  const canSkip = activeTargetSeg && initialWorkDate === todayDate &&
    (mode === 'clock_out' || deferOutId);
  const priorSegments = deferOutId
    ? existingTargetSegments.map(s => s.id === deferOutId ? { ...s, deferredOut: true } : s)
    : existingTargetSegments;
  const fallbackTargetClockIn =
    activeTargetSeg?.clockIn ??
    existingTargetSegments[existingTargetSegments.length - 1]?.clockIn ??
    targetRecord?.clockIn ??
    null;

  let workDate = initialWorkDate || todayDate;
  let clockInTime = isStartMode
    ? nowTimeStr
    : fallbackTargetClockIn ?? (backfillClockIn ? (settings.defaultClockIn || '08:00') : null);
  let clockOutTime = mode === 'clock_out' ? nowTimeStr : null;
  let workerName = targetRecord?.workerName || settings.workerName || '';
  let note = targetRecord?.note || '';

  // Single source of truth for active punch time & watermark time
  const clockTimeSource = createClockTimeSource({
    initialTime: isStartMode ? (clockInTime || nowTimeStr) : (clockOutTime || nowTimeStr),
    allowClockTimeEdit,
  });
  let userEditedTime = false;
  let userEditedDate = false;
  let timeLockedByPhoto = false;
  let cameraOpen = false;
  let photoFolding = false;
  const foldLifetime = new AbortController();
  let liveTimerId = null;

  const baseLunchStart =
    settings.defaultRuleSnapshot?.lunchStart || DEFAULT_RULE_SNAPSHOT.lunchStart;

  let draftRuleSnapshot = targetRecord?.ruleSnapshot
    ? createRuleSnapshot(targetRecord.ruleSnapshot)
    : resolveRuleSnapshotForDate(workDate, {
        defaultRuleSnapshot: settings.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT,
        dayOverrides,
        weekendWorkMode: settings.weekendWorkMode || 'overtime',
      });

  // Location state (starts immediately with non-blocking fallback, then upgrades via GPS)
  const initialFallback = resolveInitialLocation(
    { ok: false, reason: 'pending' },
    locations,
    targetRecord?.locationName || settings.lastLocationName || '',
  );
  let locationName = targetRecord?.locationName || initialFallback.name || '';
  let locationSource = targetRecord?.locationName
    ? targetRecord.locationSource || 'last'
    : initialFallback.source || 'empty';
  let locationCoords = null;
  let matchedLocations = [];
  let userEditedLocation = false;
  let photoRecognizedLocation = false;
  let isLocating = true;
  let liveLocationState = 'locating'; // 'locating' | 'resolved' | 'denied' | 'offline' | 'error'
  let liveLocationOverlayNote =
    typeof navigator !== 'undefined' && navigator.onLine === false
      ? '当前离线，尝试本地定位…'
      : '定位中…';
  let locationRequestSeq = 0;
  let gpsStatusText = '正在获取定位与地址（不阻塞保存）…';

  // Media state (strict resource ownership & cleanup!)
  let cleanImage = null; // Clean original ImageBitmap for live-camera capture redraws
  let photoMode = 'none'; // 'none' | 'direct' | 'gallery'
  let previewUrl = null;
  let preparedPhoto = null;
  let currentRawPhotoHash = null;
  let mediaStream = null;
  let currentFacingMode = 'user'; // 默认前置摄像头 ('user' | 'environment')
  let beautyEnabled = true; // 轻度自然美颜（默认开启，可关，仅作用于画面不影响水印/OCR）
  let switchingCamera = false;
  let redrawSeq = 0;
  let closed = false;
  let submitting = false;
  let confirmationMotion;

  // Gallery parsing state
  let parsedCandidates = null;
  let parsingGallery = false;
  let galleryDateNeedsConfirm = false;

  store.beginDraft('clock-flow');

  // Fullscreen live camera overlay (mounted directly on document.body when active so position:fixed is never clipped by .sheet)
  const cameraStageEl = document.createElement('div');
  cameraStageEl.className = 'camera-fullscreen-overlay';
  cameraStageEl.dataset.role = 'camera-stage';
  cameraStageEl.dataset.testid = 'camera-fullscreen-overlay';
  cameraStageEl.innerHTML = `
    <div class="camera-fs-top">
      <button type="button" class="camera-fs-btn" data-role="close-camera" data-testid="btn-close-camera-edit-time" aria-label="关闭相机">${icons.close}</button>
      <span class="camera-fs-status" data-role="camera-loc-status" data-testid="camera-loc-status">定位中…</span>
      <button type="button" class="camera-fs-btn" data-role="flip-camera" data-testid="btn-flip-camera" aria-label="翻转镜头">${icons.refresh}</button>
    </div>
    <div class="camera-fs-viewport">
      <video class="camera-video camera-video-beauty" autoplay playsinline muted></video>
      <div class="camera-watermark-overlay" data-testid="camera-live-watermark">
        <div class="camera-wm-content">
          <div class="camera-wm-top">
            <span class="camera-wm-badge" data-role="live-wm-badge"></span>
            ${
              allowClockTimeEdit
                ? `<label class="camera-wm-time-editable" data-testid="camera-wm-time-trigger" title="点击修改水印时间">
                    <span class="camera-wm-time" data-role="live-wm-time" data-testid="live-wm-time"></span>
                    <input type="time" class="camera-wm-time-input" data-role="camera-calibrate-time" data-testid="camera-watermark-time-input" value="${escapeHtml(nowTimeStr)}" aria-label="点击水印修改时间" />
                  </label>`
                : '<span class="camera-wm-time" data-role="live-wm-time" data-testid="live-wm-time"></span>'
            }
          </div>
          <div class="camera-wm-line" data-role="live-wm-date"></div>
          <div class="camera-wm-line" data-role="live-wm-location" data-testid="live-wm-location"></div>
        </div>
      </div>
    </div>
    <div class="camera-fs-bottom">
      <div class="camera-fs-controls">
        <button type="button" class="camera-fs-btn" data-role="refresh-live-loc">${icons.refresh}<span>刷新定位</span></button>
        <button type="button" class="camera-fs-shutter" data-role="snap-photo" data-testid="btn-snap-photo" aria-label="拍照"></button>
        <button type="button" class="camera-fs-btn active" data-role="toggle-beauty" data-testid="btn-toggle-beauty" aria-pressed="true">美颜：开</button>
      </div>
    </div>
  `;

  const unmountCameraOverlay = () => {
    if (cameraStageEl.parentNode) {
      cameraStageEl.parentNode.removeChild(cameraStageEl);
    }
  };

  const releaseCleanImage = () => {
    if (cleanImage) {
      try {
        cleanImage.release?.();
      } catch {
        // ignore
      }
      cleanImage = null;
    }
  };

  const revokePreviewUrl = () => {
    if (previewUrl) {
      try {
        URL.revokeObjectURL(previewUrl);
      } catch {
        // ignore
      }
      previewUrl = null;
    }
  };

  let restoreGallery = null;
  const stopCameraStream = ({ keepMounted = false } = {}) => {
    if (!keepMounted) {
      cameraOpen = false;
      unmountCameraOverlay();
      if (!closed && restoreGallery) restoreGallery();
      restoreGallery = null;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStream = null;
    }
  };

  const cleanupAllResources = () => {
    if (closed) return;
    closed = true;
    confirmationMotion?.dispose();
    foldLifetime.abort();
    locationRequestSeq += 1;
    if (liveTimerId !== null) {
      window.clearInterval(liveTimerId);
      liveTimerId = null;
    }
    currentRawPhotoHash = null;
    preparedPhoto = null;
    parsedCandidates = null;
    stopCameraStream();
    releaseCleanImage();
    revokePreviewUrl();
    store.endDraft('clock-flow');
  };

  // Build Sheet Body DOM
  const bodyEl = document.createElement('div');
  bodyEl.style.display = 'flex';
  bodyEl.style.flexDirection = 'column';
  bodyEl.style.gap = '14px';
  bodyEl.style.minWidth = '0';
  bodyEl.style.maxWidth = '100%';
  bodyEl.style.boxSizing = 'border-box';

  bodyEl.className = 'capture-body';
  // 1. Shift banner for clock_out / add_segment
  const shiftInfoBox = document.createElement('div');
  shiftInfoBox.className = mode === 'add_segment' ? 'settings-hint punch-segment-hint' : 'settings-hint';
  setVisible(shiftInfoBox, false);
  bodyEl.appendChild(shiftInfoBox);

  // 2. Photo capture & compact thumbnail preview area (STRICTLY 2 buttons: 实时相机 + 从相册导入)
  const photoSection = document.createElement('div');
  photoSection.style.display = 'flex';
  photoSection.style.flexDirection = 'column';
  photoSection.style.gap = '10px';
  photoSection.style.minWidth = '0';
  photoSection.style.maxWidth = '100%';
  photoSection.style.boxSizing = 'border-box';
  photoSection.className = 'capture-media';
  photoSection.innerHTML = `
    <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px;width:100%;max-width:100%;box-sizing:border-box;">
      <label class="btn btn-secondary btn-sm" style="position:relative;overflow:hidden;min-width:0;">
        ${icons.photo}<span>从相册导入</span>${icons.next}
        <input type="file" accept="image/*" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;" data-testid="gallery-import-input" />
      </label>
    </div>
    <div class="photo-dup-warning" data-role="photo-dup-warning" hidden style="display:none;"></div>
    <div class="photo-compact-card" data-role="preview-wrap" data-testid="compact-photo-preview" hidden style="display:none;">
      <div class="photo-compact-thumb" data-role="preview-thumb-wrap">
        <img alt="打卡照片预览" data-role="preview-img" />
        <button type="button" class="photo-delete-btn" data-role="delete-preview-icon" data-testid="delete-preview-photo" aria-label="删除照片">×</button>
      </div>
      <button class="retake" type="button" data-testid="btn-reopen-camera-watermark">重拍</button>
      <b class="photo-time"></b>
      <div class="photo-compact-meta">
        <span class="photo-compact-info" data-role="preview-info"></span>
        <div class="photo-compact-actions">
          <button type="button" class="btn btn-ghost btn-sm" style="min-height:44px;padding:4px 10px;font-size:13px;" data-role="clear-photo">移除照片</button>
        </div>
      </div>
    </div>
    <div data-role="gallery-parse-box" hidden style="display:none;flex-direction:column;gap:6px;"></div>
  `;
  bodyEl.appendChild(photoSection);

  const kind = document.createElement('div');
  kind.className = 'punch-kind';
  kind.innerHTML = `<button aria-pressed="${isStartMode}">上班打卡</button>
    <button aria-pressed="${!isStartMode}">下班打卡</button>`;
  kind.firstElementChild.onclick = () => switchKind(true);
  kind.lastElementChild.onclick = () => switchKind(false);
  if (canSkip) {
    kind.firstElementChild.textContent = '第 ' + (segmentCount + 1) + ' 段打卡';
    kind.firstElementChild.classList.add('punch-next-segment');
    kind.lastElementChild.textContent = '第 ' + segmentCount + ' 段下班';
    kind.prepend(kind.lastElementChild);
  }
  if (mode !== 'add_segment' || canSkip) bodyEl.insertBefore(kind, shiftInfoBox);

  // 3. Date & Time form fields
  const fieldsBox = document.createElement('div');
  fieldsBox.className = 'capture-fields';
  fieldsBox.style.display = 'flex';
  fieldsBox.style.flexDirection = 'column';
  fieldsBox.style.gap = '12px';
  fieldsBox.style.minWidth = '0';
  fieldsBox.style.maxWidth = '100%';
  fieldsBox.style.boxSizing = 'border-box';

  // WorkDate row
  const dateRow = document.createElement('div');
  dateRow.className = 'form-row';
  dateRow.innerHTML = `
    <label class="form-label" for="cf-work-date">打卡日期</label>
    <input id="cf-work-date" type="date" class="input" data-testid="clock-work-date" />
  `;
  const workDateInput = dateRow.querySelector('#cf-work-date');
  workDateInput.value = workDate;
  if (!allowEditWorkDate) {
    workDateInput.disabled = true;
  }
  fieldsBox.appendChild(dateRow);

  let syncLiveTimeBtn = null;
  let timeLockHintEl = null;
  let timeUnrecognizedHintEl = null;

  // Clock-in time row
  let clockInInput = null;
  if (isStartMode || backfillClockIn) {
    const inRow = document.createElement('div');
    inRow.className = 'form-row';
    inRow.innerHTML = `
      <label class="form-label" for="cf-clock-in">
        <span>${mode === 'add_segment' ? `第 ${existingTargetSegments.length + 1} 段上班时间` : '上班时间'}</span>
        ${
          isStartMode
            ? `<button type="button" class="btn btn-ghost btn-sm" style="display:none;min-height:44px;padding:0 10px;font-size:12.5px;color:var(--primary);" data-role="sync-live-time" data-testid="btn-sync-live-time" hidden>同步实时时间</button>`
            : ''
        }
      </label>
      <input id="cf-clock-in" type="time" class="input" data-testid="clock-in-time" />
      ${isStartMode ? '<div class="inline-time-warn" data-role="time-unrecognized-hint" data-testid="gallery-time-unrecognized" hidden style="display:none;">未识别到时间，请手动输入</div>' : ''}
      ${isStartMode ? '<div style="font-size:12px;color:var(--ink-muted);" data-role="time-lock-hint" hidden></div>' : ''}
    `;
    clockInInput = inRow.querySelector('#cf-clock-in');
    clockInInput.value = clockInTime || nowTimeStr;
    if (isStartMode) {
      syncLiveTimeBtn = inRow.querySelector('[data-role="sync-live-time"]');
      timeLockHintEl = inRow.querySelector('[data-role="time-lock-hint"]');
      timeUnrecognizedHintEl = inRow.querySelector('[data-role="time-unrecognized-hint"]');
    }
    fieldsBox.appendChild(inRow);
  }

  // Clock-out time row
  let clockOutInput = null;
  if (mode === 'clock_out') {
    const outRow = document.createElement('div');
    outRow.className = 'form-row';
    outRow.innerHTML = `
      <label class="form-label" for="cf-clock-out">
        <span>下班时间</span>
        <button type="button" class="btn btn-ghost btn-sm" style="display:none;min-height:44px;padding:0 10px;font-size:12.5px;color:var(--primary);" data-role="sync-live-time" data-testid="btn-sync-live-time" hidden>同步实时时间</button>
      </label>
      <input id="cf-clock-out" type="time" class="input" data-testid="clock-out-time" />
      <div class="inline-time-warn" data-role="time-unrecognized-hint" data-testid="gallery-time-unrecognized" hidden style="display:none;">未识别到时间，请手动输入</div>
      <div style="font-size:12px;color:var(--ink-muted);" data-role="time-lock-hint" hidden></div>
    `;
    clockOutInput = outRow.querySelector('#cf-clock-out');
    clockOutInput.value = clockOutTime || nowTimeStr;
    syncLiveTimeBtn = outRow.querySelector('[data-role="sync-live-time"]');
    timeLockHintEl = outRow.querySelector('[data-role="time-lock-hint"]');
    timeUnrecognizedHintEl = outRow.querySelector('[data-role="time-unrecognized-hint"]');
    fieldsBox.appendChild(outRow);
  }

  // Lunch preset bar & live hours preview
  const calcPreviewBox = document.createElement('div');
  calcPreviewBox.className = 'settings-card';
  calcPreviewBox.style.padding = '12px 14px';
  setVisible(calcPreviewBox, false);

  if (mode === 'clock_out' && !clockOutOnlyMissing) {
    const lunchContainer = document.createElement('div');
    lunchContainer.className = 'form-row';
    const lunchBar = renderLunchPresetBar({
      ruleSnapshot: draftRuleSnapshot,
      baseLunchStart,
      onChange: (nextSnapshot) => {
        draftRuleSnapshot = nextSnapshot;
        updateLivePreview();
      },
    });
    lunchContainer.appendChild(lunchBar.el);
    fieldsBox.appendChild(lunchContainer);
    fieldsBox.appendChild(calcPreviewBox);
  } else if (isStartMode) {
    fieldsBox.appendChild(calcPreviewBox);
  }

  // Location row
  const locRow = document.createElement('div');
  locRow.className = 'form-row';
  locRow.innerHTML = `
    <label class="form-label" for="cf-location">
      <span>地点</span>
      <span class="${getLocationTagClass(locationSource)}" data-role="loc-badge">${escapeHtml(getLocationTagLabel(locationSource))}</span>
    </label>
    <input id="cf-location" type="text" class="input" placeholder="未填写也可直接保存" data-testid="clock-location-input" />
    <div style="font-size:12px;color:var(--ink-muted);" data-role="gps-hint">${escapeHtml(gpsStatusText)}</div>
    <div class="candidate-chips" data-role="loc-matches" hidden style="display:none;"></div>
  `;
  const locationInput = locRow.querySelector('#cf-location');
  const locBadgeEl = locRow.querySelector('[data-role="loc-badge"]');
  const gpsHintEl = locRow.querySelector('[data-role="gps-hint"]');
  const locMatchesEl = locRow.querySelector('[data-role="loc-matches"]');
  locationInput.value = locationName;
  fieldsBox.appendChild(locRow);

  // Worker name row
  const workerRow = document.createElement('div');
  workerRow.className = 'form-row';
  workerRow.innerHTML = `
    <label class="form-label" for="cf-worker">打卡人</label>
    <input id="cf-worker" type="text" class="input" list="cf-worker-names" placeholder="如：张三" data-testid="clock-worker-input" />
    <datalist id="cf-worker-names"></datalist>
  `;
  const workerInput = workerRow.querySelector('#cf-worker');
  workerInput.value = workerName;
  // Names belong to this profile's records. Editing a watermark never switches databases.
  const workerNames = new Set([workerName, settings.workerName, ...(state.records || []).map((r) => r.workerName)]);
  const suggestions = workerRow.querySelector('datalist');
  for (const name of workerNames) {
    if (name) suggestions.append(new Option(name, name));
  }
  fieldsBox.appendChild(workerRow);

  // Quick note pills + Note input
  const noteRow = document.createElement('div');
  noteRow.className = 'form-row';
  const quickNotes = mode === 'clock_out' ? CLOCK_OUT_QUICK_NOTES : [];
  noteRow.innerHTML = `
    <label class="form-label" for="cf-note">备注</label>
    ${
      quickNotes.length > 0
        ? `<div class="pill-group" data-role="quick-notes">${quickNotes
            .map((t) => `<button type="button" class="pill" data-quick-note="${escapeHtml(t)}">${escapeHtml(t)}</button>`)
            .join('')}</div>`
        : ''
    }
    <input id="cf-note" type="text" class="input" placeholder="选填说明" data-testid="clock-note-input" />
  `;
  const noteInput = noteRow.querySelector('#cf-note');
  noteInput.value = note;
  noteRow.querySelectorAll('[data-quick-note]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.quickNote || '';
      if (noteInput.value.trim() === val) {
        noteInput.value = '';
      } else {
        noteInput.value = val;
      }
      note = noteInput.value;
      updateQuickNotePills();
    });
  });
  fieldsBox.appendChild(noteRow);

  const details = document.createElement('details');
  details.className = 'punch-details';
  details.open = Boolean(transfer?.expanded || backfillClockIn || clockOutOnlyMissing);
  details.innerHTML = '<summary>时间、地点和备注</summary>';
  details.append(fieldsBox);
  bodyEl.append(details);

  // Footer action button
  const footerEl = document.createElement('div');
  footerEl.style.display = 'flex';
  footerEl.style.gap = '10px';
  footerEl.style.width = '100%';

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'btn btn-primary btn-block';
  submitBtn.dataset.testid = isStartMode ? 'confirm-clock-in' : 'confirm-clock-out';
  const confirmLabel =
    mode === 'add_segment'
      ? `确认开启第 ${existingTargetSegments.length + 1} 段上班`
      : mode === 'clock_in'
        ? '确认上班打卡'
        : clockOutOnlyMissing
          ? '仅记下班卡（标缺卡）'
          : '确认下班打卡';
  footerEl.className = 'capture-actions';
  footerEl.innerHTML = `<button type="button" class="btn btn-secondary" data-testid="btn-open-camera">${icons.camera}拍照</button>`;
  const openCameraBtn = footerEl.firstElementChild;
  footerEl.append(submitBtn);
  function syncPhotoConfirm() {
    const hasPhoto = Boolean(preparedPhoto?.blob);
    setVisible(openCameraBtn, !hasPhoto);
    openCameraBtn.disabled = submitting || parsingGallery;
    submitBtn.disabled = submitting || parsingGallery || (!hasPhoto && photoMode !== 'none');
    if (!submitting) {
      submitBtn.textContent = hasPhoto || clockOutOnlyMissing
        ? confirmLabel : '直接打卡';
    }
  }

  const sheet = openSheet({
    title,
    bodyEl,
    footerEl,
    beforeClose: () => !submitting && !photoFolding && !confirmationMotion?.isActive(),
    onClose: cleanupAllResources,
  });

  sheet.sheetEl.classList.add('capture-sheet');
  // The releasing dock touch can deliver a click to the newly opened sheet.
  let pressedInSheet = false;
  sheet.sheetEl.addEventListener('pointerdown', () => { pressedInSheet = true; });
  sheet.sheetEl.addEventListener('click', event => {
    if (pressedInSheet || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  sheet.sheetEl.setAttribute('aria-label', title);
  photoSection.querySelector('.retake').onclick = () => openLiveCamera({ reverseFold: photoMode === 'direct' });

  // Element refs inside photoSection & fullscreen camera overlay
  const galleryImportInput = photoSection.querySelector('[data-testid="gallery-import-input"]');
  const photoDupWarningEl = photoSection.querySelector('[data-role="photo-dup-warning"]');
  const videoEl = cameraStageEl.querySelector('.camera-video');
  const liveWmBadgeEl = cameraStageEl.querySelector('[data-role="live-wm-badge"]');
  const liveWmTimeEl = cameraStageEl.querySelector('[data-role="live-wm-time"]');
  const liveWmDateEl = cameraStageEl.querySelector('[data-role="live-wm-date"]');
  const liveWmLocationEl = cameraStageEl.querySelector('[data-role="live-wm-location"]');
  const cameraLocStatusEl = cameraStageEl.querySelector('[data-role="camera-loc-status"]');
  const refreshLiveLocBtn = cameraStageEl.querySelector('[data-role="refresh-live-loc"]');
  const flipCameraBtn = cameraStageEl.querySelector('[data-role="flip-camera"]');
  const toggleBeautyBtn = cameraStageEl.querySelector('[data-role="toggle-beauty"]');
  const cameraCalibrateTimeInput = cameraStageEl.querySelector('[data-role="camera-calibrate-time"]');
  const snapPhotoBtn = cameraStageEl.querySelector('[data-role="snap-photo"]');
  const closeCameraBtn = cameraStageEl.querySelector('[data-role="close-camera"]');
  const previewWrapEl = photoSection.querySelector('[data-role="preview-wrap"]');
  const previewThumbWrapEl = photoSection.querySelector('[data-role="preview-thumb-wrap"]');
  const previewImgEl = photoSection.querySelector('[data-role="preview-img"]');
  const deletePreviewIconBtn = photoSection.querySelector('[data-role="delete-preview-icon"]');
  const previewInfoEl = photoSection.querySelector('[data-role="preview-info"]');
  const clearPhotoBtn = photoSection.querySelector('[data-role="clear-photo"]');
  const galleryParseBox = photoSection.querySelector('[data-role="gallery-parse-box"]');

  function updateQuickNotePills() {
    noteRow.querySelectorAll('[data-quick-note]').forEach((btn) => {
      btn.classList.toggle('active', noteInput.value.trim() === btn.dataset.quickNote);
    });
  }
  updateQuickNotePills();

  function applyCanonicalActiveTime(nextHHMM) {
    if (isStartMode) {
      clockInTime = nextHHMM;
      if (clockInInput && document.activeElement !== clockInInput) {
        clockInInput.value = nextHHMM;
      }
    } else if (mode === 'clock_out') {
      clockOutTime = nextHHMM;
      if (clockOutInput && document.activeElement !== clockOutInput) {
        clockOutInput.value = nextHHMM;
      }
    }
    if (cameraCalibrateTimeInput && document.activeElement !== cameraCalibrateTimeInput) {
      cameraCalibrateTimeInput.value = nextHHMM;
    }
    if (preparedPhoto && (photoMode === 'direct' || photoMode === 'gallery')) {
      preparedPhoto.takenTime = nextHHMM;
    }
  }

  function getActiveWatermarkTime() {
    const fallbackNow = formatLocalTime(new Date(getEffectiveCameraNowMs()));
    const canonical = clockTimeSource.getTime();
    if (photoMode === 'gallery') {
      if (isStartMode) return clockInTime || fallbackNow;
      if (mode === 'clock_out') return clockOutTime || fallbackNow;
      return fallbackNow;
    }
    if (userEditedTime || timeLockedByPhoto) {
      if (isStartMode && parseTimeToMinutes(clockInTime) !== null) return clockInTime;
      if (mode === 'clock_out' && parseTimeToMinutes(clockOutTime) !== null) return clockOutTime;
      if (parseTimeToMinutes(canonical) !== null) return canonical;
    }
    return fallbackNow;
  }

  function getActiveWatermarkDate() {
    if (
      mode === 'clock_out' &&
      isValidDateString(workDate) &&
      parseTimeToMinutes(clockInTime) !== null &&
      parseTimeToMinutes(clockOutTime) !== null &&
      parseTimeToMinutes(clockOutTime) < parseTimeToMinutes(clockInTime)
    ) {
      return addDays(workDate, 1);
    }
    return workDate;
  }

  /**
   * Enforces unified time-lock contract:
   * - Gallery import NEVER restricts time editing.
   * - When allowClockTimeEdit is ON, user can calibrate time directly in live camera OR form;
   *   all 5 places (camera calibrate, form input, live watermark, baked WHMETA photo, saved record) stay 100% synced.
   * - When allowClockTimeEdit is OFF, live punch & camera watermark strictly follow real system time.
   */
  function syncTimeInputLockState() {
    const activeTimeInput = isStartMode ? clockInInput : clockOutInput;
    if (photoMode === 'gallery') {
      if (activeTimeInput) activeTimeInput.disabled = false;
      workDateInput.disabled = !allowEditWorkDate;
      if (timeLockHintEl) {
        timeLockHintEl.textContent = '';
        setVisible(timeLockHintEl, false);
      }
      return;
    }

    if (cameraOpen) {
      if (activeTimeInput) activeTimeInput.disabled = true;
      workDateInput.disabled = true;
      if (cameraCalibrateTimeInput && document.activeElement !== cameraCalibrateTimeInput) {
        cameraCalibrateTimeInput.value = getActiveWatermarkTime();
      }
      if (timeLockHintEl) {
        timeLockHintEl.textContent = allowClockTimeEdit
          ? '可在实时相机中直接点击水印时间修改（水印与打卡时间同步生效）'
          : '实时相机水印严格锁定系统实时时间';
        setVisible(timeLockHintEl, true);
      }
      return;
    }

    if (allowClockTimeEdit) {
      if (activeTimeInput) activeTimeInput.disabled = false;
      workDateInput.disabled = !allowEditWorkDate;
      if (timeLockHintEl) {
        timeLockHintEl.textContent = userEditedTime
          ? '已手动校准时间，照片水印与打卡记录保持一致（可点「同步实时时间」恢复）'
          : '已开启时间校准，可在相机水印或此处修改时间';
        setVisible(timeLockHintEl, true);
      }
      return;
    }

    if (activeTimeInput) activeTimeInput.disabled = true;
    workDateInput.disabled = !allowEditWorkDate;
    if (timeLockHintEl) {
      timeLockHintEl.textContent = '当前锁定系统实时时间';
      setVisible(timeLockHintEl, true);
    }
  }

  function updateLiveWatermarkOverlay() {
    const liveNow = new Date(getEffectiveCameraNowMs());
    const liveTimeSec = formatLocalTimeWithSeconds(liveNow);
    const liveDateStr = formatLocalDate(liveNow);
    const activeTime = getActiveWatermarkTime();
    const useCustomTime =
      allowClockTimeEdit &&
      userEditedTime &&
      parseTimeToMinutes(activeTime) !== null &&
      photoMode !== 'gallery';

    const badgeLabel = PURPOSE_LABELS?.[purpose] || (mode === 'clock_out' ? '下班' : '上班');
    liveWmBadgeEl.textContent = badgeLabel;
    liveWmTimeEl.textContent = useCustomTime
      ? `${activeTime}:00`
      : liveTimeSec;

    const wmDate =
      (userEditedDate || useCustomTime) && isValidDateString(workDate)
        ? getActiveWatermarkDate()
        : liveDateStr;
    const formattedDateLine =
      typeof formatWatermarkDateLine === 'function'
        ? formatWatermarkDateLine(wmDate)
        : `${wmDate} ${formatChineseWeekday(wmDate, true)}`;
    liveWmDateEl.textContent = [formattedDateLine, workerName.trim()].filter(Boolean).join(' · ');
    const trimmedLoc = locationName.trim();
    if (trimmedLoc) {
      if (isLocating && locationSource !== 'gps' && !userEditedLocation) {
        liveWmLocationEl.textContent = `地点：${trimmedLoc}（定位更新中…）`;
      } else if (liveLocationState === 'denied' && !userEditedLocation) {
        liveWmLocationEl.textContent = `地点：${trimmedLoc}（定位已拒绝）`;
      } else if (liveLocationState === 'offline' && locationSource !== 'gps' && !userEditedLocation) {
        liveWmLocationEl.textContent = `地点：${trimmedLoc}（离线）`;
      } else {
        liveWmLocationEl.textContent = `地点：${trimmedLoc}`;
      }
    } else if (isLocating) {
      liveWmLocationEl.textContent = `地点：${liveLocationOverlayNote || '定位中…'}`;
    } else if (liveLocationOverlayNote) {
      liveWmLocationEl.textContent = `地点：${liveLocationOverlayNote}`;
    } else {
      liveWmLocationEl.textContent = '地点：未填写';
    }

    if (cameraLocStatusEl) {
      const customPrefix = useCustomTime ? `校准时间 ${activeTime} · ` : '';
      if (isLocating) {
        cameraLocStatusEl.textContent = `${customPrefix}${liveLocationOverlayNote || '正在定位与解析地址…'}`;
      } else if (trimmedLoc && locationSource === 'gps') {
        cameraLocStatusEl.textContent = `${customPrefix}已定位\n${trimmedLoc}`;
      } else {
        cameraLocStatusEl.textContent = `${customPrefix}${gpsStatusText || liveLocationOverlayNote || '可手动填写地点'}`;
      }
    }
  }

  function tickLiveClock() {
    if (closed) return;
    const liveNow = new Date(getEffectiveCameraNowMs());
    const liveHHMM = formatLocalTime(liveNow);
    const liveDateStr = formatLocalDate(liveNow);

    updateLiveWatermarkOverlay();

    // NEVER overwrite manually calibrated time or photo-locked time!
    const tickRes = clockTimeSource.onTick(liveHHMM);
    if (!userEditedTime && !timeLockedByPhoto) {
      let changed = tickRes.changed;
      if (isStartMode && clockInTime !== liveHHMM) {
        changed = true;
      } else if (mode === 'clock_out' && clockOutTime !== liveHHMM) {
        changed = true;
      }
      if (changed) {
        applyCanonicalActiveTime(liveHHMM);
      }

      if (allowEditWorkDate && !userEditedDate && !initialWorkDate && workDate !== liveDateStr) {
        workDate = liveDateStr;
        workDateInput.value = liveDateStr;
        changed = true;
      }

      if (changed) {
        updateLivePreview();
      }
    }
  }

  function updateShiftBanner() {
    if (mode === 'add_segment' && targetRecord) {
      const heading = document.createElement('strong');
      heading.textContent = '第 ' + (segmentCount + 1) + ' 段上班';
      const detail = document.createElement('span');
      detail.textContent = deferOutId
        ? '保存后，第 ' + segmentCount + ' 段下班待补，可在日历补录。'
        : '第 ' + segmentCount + ' 段已于 ' + existingTargetSegments.at(-1).clockOut + ' 下班。';
      shiftInfoBox.replaceChildren(heading, detail);
      setVisible(shiftInfoBox, true);
      return;
    }
    if (canSkip) {
      shiftInfoBox.textContent = '第 ' + segmentCount + ' 段 ' + activeTargetSeg.clockIn + ' 上班';
      setVisible(shiftInfoBox, true);
      return;
    }

    if (mode === 'clock_out') {
      const liveTodayDate = formatLocalDate(new Date(getLiveNowMs(store)));
      if (targetRecord) {
        const isYesterday = targetRecord.workDate !== liveTodayDate;
        const isMultiSeg = existingTargetSegments.length > 1;
        shiftInfoBox.innerHTML = `
          <strong>${isYesterday ? '跨夜班次' : isMultiSeg ? `第 ${existingTargetSegments.length} 段班次` : '当前班次'}：</strong>
          ${escapeHtml(targetRecord.workDate)} ${escapeHtml(formatChineseWeekday(targetRecord.workDate))} · ${isMultiSeg ? '本段上班' : '上班'} ${escapeHtml(clockInTime || targetRecord.clockIn || '--:--')}
        `;
        setVisible(shiftInfoBox, true);
      } else if (backfillClockIn) {
        shiftInfoBox.innerHTML = `<strong>补录上班并下班：</strong>填写本次上班与下班时间，一次性结算工时`;
        setVisible(shiftInfoBox, true);
      } else if (clockOutOnlyMissing) {
        shiftInfoBox.innerHTML = `<strong>仅记下班卡：</strong>将记录本次下班时间并标为缺卡，后续可在日历补录上班时间`;
        setVisible(shiftInfoBox, true);
      }
    } else {
      setVisible(shiftInfoBox, false);
    }
  }

  function updateLivePreview() {
    const punchTime = (isStartMode ? clockInTime : clockOutTime) || '';
    photoSection.querySelector('.photo-time').textContent = punchTime;
    if (canSkip || mode === 'clock_in') sheet.setTitle('打卡  ' + punchTime);
    updateShiftBanner();

    if (mode === 'add_segment') {
      if (parseTimeToMinutes(clockInTime) !== null) {
        const check = resolveSegmentTimeline([
          ...priorSegments,
          { id: `seg_${existingTargetSegments.length + 1}`, clockIn: clockInTime, clockOut: null },
        ]);
        if (!check.valid) {
          const lastSeg = existingTargetSegments[existingTargetSegments.length - 1];
          calcPreviewBox.innerHTML = `
            <div style="font-size:13px;color:var(--red);font-weight:600;">时间冲突：新一段上班时间不能早于或重叠上一段（上一段 ${escapeHtml(lastSeg?.clockIn || '--:--')}-${escapeHtml(lastSeg?.clockOut || '--:--')}）。</div>
          `;
          setVisible(calcPreviewBox, true);
          return;
        }
      }
      setVisible(calcPreviewBox, false);
      return;
    }

    if (mode === 'clock_in') {
      const existing = store.getState().recordsByDate?.[workDate];
      if (existing) {
        const st = deriveRecordStatus(existing, getLiveNowMs(store));
        const stLabel =
          st === RECORD_STATUS.COMPLETE
            ? '已完结'
            : st === RECORD_STATUS.ACTIVE
              ? '进行中'
              : st === RECORD_STATUS.NO_WORK
                ? '调休'
                : '缺卡';
        calcPreviewBox.innerHTML = `
          <div style="font-size:13px;color:var(--red);font-weight:600;">注意：${escapeHtml(workDate)} 已有主班次记录（${escapeHtml(stLabel)}），无法重复创建同日主班次。</div>
        `;
        setVisible(calcPreviewBox, true);
      } else {
        setVisible(calcPreviewBox, false);
      }
      return;
    }

    if (mode === 'clock_out' && existingTargetSegments.some(seg => seg.deferredOut)) {
      calcPreviewBox.textContent = '补齐之前的下班时间后，自动结算当天工时';
      setVisible(calcPreviewBox, true);
      return;
    }
    if (mode === 'clock_out' && !clockOutOnlyMissing) {
      if (parseTimeToMinutes(clockInTime) !== null && parseTimeToMinutes(clockOutTime) !== null) {
        try {
          const calcInput =
            existingTargetSegments.length > 1
              ? {
                  segments: [
                    ...existingTargetSegments.slice(0, -1),
                    { clockIn: clockInTime, clockOut: clockOutTime },
                  ],
                  ruleSnapshot: draftRuleSnapshot,
                }
              : {
                  clockIn: clockInTime,
                  clockOut: clockOutTime,
                  ruleSnapshot: draftRuleSnapshot,
                };
          const calc = calcWorkHours(calcInput);
          const badges = [];
          if (calc.isCrossMidnight) {
            badges.push('<span class="tag tag-last">跨夜班次（次日下班）</span>');
          }
          if (calc.isEarlyLeave) {
            badges.push('<span class="tag tag-empty">提前下班 · 按实际计工</span>');
          }
          if (calc.isZeroDuration) {
            badges.push('<span class="tag tag-empty">上下班同分钟 · 0小时</span>');
          }
          if (existingTargetSegments.length > 1) {
            badges.push(`<span class="tag tag-gps">当日共 ${existingTargetSegments.length} 段合并结算</span>`);
          }
          calcPreviewBox.innerHTML = `
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;">
              <span style="font-size:13px;color:var(--ink-muted);">${existingTargetSegments.length > 1 ? '预计当日合并工时' : '预计本次工时'}</span>
              <strong style="font-size:20px;color:var(--primary);" data-testid="clock-out-preview-hours">${formatMinutesToChineseDuration(calc.totalMinutes)}</strong>
            </div>
            <div style="font-size:12.5px;color:var(--ink-muted);" data-testid="clock-out-preview-breakdown">
              正常 ${formatMinutesToChineseDuration(calc.regularMinutes)} · 加班 ${formatMinutesToChineseDuration(calc.overtimeMinutes)} · ${
                calc.lunchDeductedMinutes > 0
                  ? `午休扣除 ${formatMinutesToChineseDuration(calc.lunchDeductedMinutes)}`
                  : '不扣午休'
              }
            </div>
            ${badges.length > 0 ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${badges.join('')}</div>` : ''}
          `;
          setVisible(calcPreviewBox, true);
        } catch {
          calcPreviewBox.innerHTML = `
            <div style="font-size:13px;color:var(--red);font-weight:600;">时段顺序无效或超过单日 24 小时范围，请检查上下班时间。</div>
          `;
          setVisible(calcPreviewBox, true);
        }
      } else {
        setVisible(calcPreviewBox, false);
      }
    }
  }

  function updateLocationDisplay() {
    locBadgeEl.className = getLocationTagClass(locationSource);
    locBadgeEl.textContent = photoRecognizedLocation ? '照片识别' : getLocationTagLabel(locationSource);
    gpsHintEl.textContent = gpsStatusText;

    locMatchesEl.innerHTML = '';
    const chipItems = [];
    if (matchedLocations.length > 1) {
      for (const m of matchedLocations) {
        chipItems.push({
          name: m.location.name,
          source: 'gps',
          label: `${m.location.name} (${Math.round(m.distance)}m)`,
        });
      }
    } else if (locations.length > 0) {
      const sortedLocs = [...locations].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
      for (const loc of sortedLocs.slice(0, 4)) {
        chipItems.push({
          name: loc.name,
          source: 'manual',
          label: loc.name,
        });
      }
    }

    if (chipItems.length > 0) {
      setVisible(locMatchesEl, true);
      for (const item of chipItems) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `pill${locationName === item.name ? ' active' : ''}`;
        chip.textContent = item.label;
        chip.addEventListener('click', () => {
          userEditedLocation = true;
          photoRecognizedLocation = false;
          gpsStatusText = item.source === 'gps' ? '已选择匹配地点' : '已选择常用地点';
          liveLocationOverlayNote = '';
          locationName = item.name;
          locationSource = item.source;
          locationInput.value = item.name;
          updateLocationDisplay();
          updateLiveWatermarkOverlay();
          triggerWatermarkRedraw();
        });
        locMatchesEl.appendChild(chip);
      }
    } else {
      setVisible(locMatchesEl, false);
    }
  }

  async function refreshLiveLocation({ force = false } = {}) {
    if (closed || photoMode === 'gallery') return;
    const seq = ++locationRequestSeq;
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    isLocating = true;
    liveLocationState = 'locating';
    liveLocationOverlayNote = isOffline ? '当前离线，尝试本地定位…' : '定位中…';
    gpsStatusText = isOffline
      ? '当前离线，正在尝试本地定位（不阻塞保存）…'
      : '正在获取实时定位与中文地址（不阻塞保存）…';
    updateLocationDisplay();
    updateLiveWatermarkOverlay();

    try {
      const resolved = await resolveLiveLocationWithAddress({
        savedLocations: store.getState().locations || [],
        lastLocationName: targetRecord?.locationName || settings.lastLocationName || '',
        timeoutMs: 4500,
        reverseTimeoutMs: 3500,
        onLine: typeof navigator !== 'undefined' ? navigator.onLine : true,
      });
      if (closed || photoMode === 'gallery' || seq !== locationRequestSeq) return;

      isLocating = false;
      if (resolved.coords) {
        locationCoords = resolved.coords;
      }
      matchedLocations = resolved.allMatches || [];
      if (!userEditedLocation) gpsStatusText = resolved.gpsStatusText || '定位完成';

      if (resolved.gpsReason === 'ok' && resolved.source === 'gps' && resolved.name) {
        liveLocationState = 'resolved';
        liveLocationOverlayNote = '';
      } else if (resolved.gpsReason === 'denied') {
        liveLocationState = 'denied';
        liveLocationOverlayNote = '定位权限已拒绝';
      } else if (
        resolved.reverseReason === 'offline' ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        liveLocationState = 'offline';
        liveLocationOverlayNote = '当前离线（可手动填写）';
      } else if (resolved.gpsReason === 'timeout' || resolved.reverseReason === 'timeout') {
        liveLocationState = 'error';
        liveLocationOverlayNote = '定位超时（可手动填写）';
      } else {
        liveLocationState = 'error';
        liveLocationOverlayNote = '暂未获取到位置';
      }

      const canAdoptFreshGps =
        !userEditedLocation &&
        !photoRecognizedLocation &&
        resolved.source === 'gps' &&
        Boolean(resolved.name);
      const canAdoptFallback =
        !userEditedLocation &&
        !photoRecognizedLocation &&
        !targetRecord?.locationName &&
        !force;

      if (canAdoptFreshGps || canAdoptFallback) {
        locationName = resolved.name || '';
        locationSource = resolved.source || 'empty';
        locationInput.value = locationName;
        triggerWatermarkRedraw();
      }

      updateLocationDisplay();
      updateLiveWatermarkOverlay();
    } catch {
      if (closed || photoMode === 'gallery' || seq !== locationRequestSeq) return;
      isLocating = false;
      liveLocationState = 'error';
      liveLocationOverlayNote = '定位失败（可手动填写）';
      if (!userEditedLocation) gpsStatusText = '获取定位失败，可手动填写或点选常用地点';
      updateLocationDisplay();
      updateLiveWatermarkOverlay();
    }
  }

  function syncTimeUnrecognizedHint() {
    if (!timeUnrecognizedHintEl) return;
    const activeVal = isStartMode ? clockInTime : clockOutTime;
    const showWarn =
      photoMode === 'gallery' &&
      !parsingGallery &&
      Boolean(parsedCandidates) &&
      parseTimeToMinutes(activeVal) === null;
    setVisible(timeUnrecognizedHintEl, showWarn);
  }

  function renderGalleryParseBox() {
    if (photoMode !== 'gallery') {
      setVisible(galleryParseBox, false);
      galleryParseBox.innerHTML = '';
      syncTimeUnrecognizedHint();
      return;
    }

    if (parsingGallery) {
      galleryParseBox.innerHTML = `<div style="font-size:12.5px;color:var(--ink-muted);">正在识别照片拍摄时间与地点…</div>`;
      setVisible(galleryParseBox, true);
      galleryParseBox.style.display = 'flex';
      syncTimeUnrecognizedHint();
      return;
    }

    galleryParseBox.innerHTML = '';
    let hasContent = false;

    if (parsedCandidates?.ocrFailed && parsedCandidates?.errorMessage) {
      const errEl = document.createElement('div');
      errEl.style.fontSize = '12.5px';
      errEl.style.color = 'var(--ink-muted)';
      errEl.textContent = parsedCandidates.errorMessage;
      galleryParseBox.appendChild(errEl);
      hasContent = true;
    }

    const anomaly = parsedCandidates?.dateAnomaly || null;
    const conflictReason = parsedCandidates?.dateConflictReason || null;
    const dateList = Array.isArray(parsedCandidates?.dateCandidates)
      ? parsedCandidates.dateCandidates
      : [];
    const timeList = Array.isArray(parsedCandidates?.timeCandidates)
      ? parsedCandidates.timeCandidates
      : [];
    const shouldWarnDate = Boolean(
      anomaly ||
        conflictReason ||
        (allowEditWorkDate && parsedCandidates && !parsedCandidates.workDate),
    );

    if (shouldWarnDate) {
      const warnEl = document.createElement('div');
      warnEl.className = 'inline-time-warn';
      warnEl.dataset.testid = 'gallery-date-warning';
      if (anomaly?.value) {
        const reasonLabel =
          anomaly.reason === 'future_date'
            ? '未来年份'
            : anomaly.reason === 'too_old'
              ? '过旧年份'
              : '异常日期';
        warnEl.textContent = `识别到异常日期 ${anomaly.value}（${reasonLabel}），已阻止自动填充，请核对并确认打卡日期`;
      } else if (conflictReason === 'ocr_exif_date_mismatch') {
        warnEl.textContent = '水印识别日期与照片拍摄日期不一致，请核对并确认打卡日期';
      } else if (conflictReason === 'multiple_ocr_dates' || conflictReason === 'multiple_exif_dates') {
        warnEl.textContent = '识别到多个候选日期，请核对并确认打卡日期';
      } else {
        warnEl.textContent = `未识别到照片日期，当前为 ${workDate}，请核对并确认`;
      }
      galleryParseBox.appendChild(warnEl);
      hasContent = true;

      if (allowEditWorkDate && dateList.length > 0) {
        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'candidate-chips';
        for (const c of dateList) {
          if (!c?.value || !isValidDateString(c.value)) continue;
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `pill${!galleryDateNeedsConfirm && workDate === c.value ? ' active' : ''}`;
          chip.dataset.testid = 'gallery-date-candidate';
          chip.dataset.candDate = c.value;
          if (c.isAnomaly) chip.dataset.anomaly = 'true';
          const srcLabel = formatCandidateSourcesLabel(c.sources, {
            isSecondary: Boolean(c.isSecondary),
          });
          chip.textContent = c.isAnomaly
            ? `${c.value} · ${srcLabel}（日期异常）`
            : `${c.value} · ${srcLabel}`;
          chip.addEventListener('click', () => {
            userEditedDate = true;
            galleryDateNeedsConfirm = false;
            workDate = c.value;
            workDateInput.value = c.value;
            if (!targetRecord) {
              const latestState = store.getState();
              draftRuleSnapshot = resolveRuleSnapshotForDate(workDate, {
                defaultRuleSnapshot: latestState.settings?.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT,
                dayOverrides: latestState.dayOverrides || {},
                weekendWorkMode: latestState.settings?.weekendWorkMode || 'overtime',
              });
            }
            updateLivePreview();
            updateLiveWatermarkOverlay();
            renderGalleryParseBox();
          });
          chipsWrap.appendChild(chip);
        }
        if (chipsWrap.childNodes.length > 0) {
          galleryParseBox.appendChild(chipsWrap);
        }
      }

      if (allowEditWorkDate && galleryDateNeedsConfirm) {
        const confirmDateBtn = document.createElement('button');
        confirmDateBtn.type = 'button';
        confirmDateBtn.className = 'btn btn-secondary btn-sm';
        confirmDateBtn.dataset.testid = 'btn-confirm-gallery-date';
        confirmDateBtn.textContent = `确认使用当前日期（${workDate}）`;
        confirmDateBtn.addEventListener('click', () => {
          userEditedDate = true;
          galleryDateNeedsConfirm = false;
          renderGalleryParseBox();
        });
        galleryParseBox.appendChild(confirmDateBtn);
      }
    }

    if (timeList.length > 1) {
      const timeChipsWrap = document.createElement('div');
      timeChipsWrap.className = 'candidate-chips';
      const activeTimeVal = isStartMode ? clockInTime : clockOutTime;
      for (const c of timeList) {
        if (!c?.value || parseTimeToMinutes(c.value) === null) continue;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `pill${activeTimeVal === c.value ? ' active' : ''}`;
        chip.dataset.testid = 'gallery-time-candidate';
        chip.textContent = `${c.value} · ${formatCandidateSourcesLabel(c.sources, { isSecondary: Boolean(c.isSecondary) })}`;
        chip.addEventListener('click', () => {
          clockTimeSource.setGalleryTime(c.value);
          userEditedTime = true;
          if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
          applyCanonicalActiveTime(c.value);
          syncTimeUnrecognizedHint();
          syncTimeInputLockState();
          updateLivePreview();
          updateLiveWatermarkOverlay();
          renderGalleryParseBox();
        });
        timeChipsWrap.appendChild(chip);
      }
      if (timeChipsWrap.childNodes.length > 0) {
        galleryParseBox.appendChild(timeChipsWrap);
        hasContent = true;
      }
    }

    if (hasContent) {
      setVisible(galleryParseBox, true);
      galleryParseBox.style.display = 'flex';
    } else {
      setVisible(galleryParseBox, false);
    }

    syncTimeUnrecognizedHint();
  }

  /**
   * Direct-capture watermark redraw rule:
   * Always redraws from cleanImage (original un-watermarked bitmap), revoking previous preview URL.
   */
  let renderedWatermarkKey;
  async function triggerWatermarkRedraw({ forSave = false } = {}) {
    if (submitting && !forSave) return;
    if (photoMode !== 'direct' || !cleanImage || closed) {
      return;
    }
    const fields = {
      timeStr: getActiveWatermarkTime(),
      workDate: getActiveWatermarkDate(),
      workerName: workerName.trim(),
      locationName: locationName.trim(),
      purpose,
    };
    const key = JSON.stringify(fields);
    const seq = ++redrawSeq;
    if (forSave && preparedPhoto?.blob && renderedWatermarkKey === key) return true;
    try {
      const result = await renderWatermarkedPreview(cleanImage, fields);

      if (closed || seq !== redrawSeq) {
        if (result?.previewUrl) {
          URL.revokeObjectURL(result.previewUrl);
        }
        return;
      }

      revokePreviewUrl();
      previewUrl = result.previewUrl;
      renderedWatermarkKey = key;
      preparedPhoto = {
        blob: result.blob,
        width: result.width,
        height: result.height,
        byteSize: result.byteSize,
        mime: result.mime,
        ext: result.ext,
        contentHash: null,
        blobHash: result.blobHash || null,
        purpose,
        source: 'direct',
        takenTime: getActiveWatermarkTime(),
      };

      syncPhotoConfirm();
      previewImgEl.src = previewUrl;
      previewWrapEl.classList.add('watermarked');
      previewImgEl.dataset.renderSeq = String(seq);
      previewImgEl.dataset.watermarkTime = getActiveWatermarkTime();
      previewInfoEl.textContent = `实时水印图（${PURPOSE_LABELS[purpose] || '打卡'}）· ${formatBytes(result.byteSize)}`;
      setVisible(previewWrapEl, true);
      previewWrapEl.style.display = 'flex';
      return true;
    } catch (err) {
      showToast(err?.message || '生成水印失败', 'error');
    }
  }

  function clearPhoto() {
    releaseCleanImage();
    revokePreviewUrl();
    photoMode = 'none';
    preparedPhoto = null;
    syncPhotoConfirm();
    parsedCandidates = null;
    galleryDateNeedsConfirm = false;
    currentRawPhotoHash = null;
    clockTimeSource.onPhotoCleared();
    timeLockedByPhoto = false;
    photoRecognizedLocation = false;
    previewImgEl.removeAttribute('src');
    setVisible(previewWrapEl, false);
    setVisible(galleryParseBox, false);
    setVisible(photoDupWarningEl, false);
    syncTimeUnrecognizedHint();
    if (!userEditedTime) {
      if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, false);
      tickLiveClock();
    }
    syncTimeInputLockState();
  }

  async function handleGalleryImageFile(file) {
    if (!file) return;
    setVisible(photoDupWarningEl, false);
    photoDupWarningEl.textContent = '';

    // Duplicate photo interception strictly against active IndexedDB photos (with real blobs)
    let rawHash = null;
    try {
      rawHash = await computeBlobHash(file);
    } catch {
      rawHash = null;
    }
    if (closed) return;

    if (rawHash) {
      const existingDup =
        typeof store.findDuplicatePhotoFresh === 'function'
          ? await store.findDuplicatePhotoFresh({ contentHash: rawHash })
          : typeof store.findDuplicatePhoto === 'function'
            ? store.findDuplicatePhoto({ contentHash: rawHash })
            : null;
      if (closed) return;
      if (existingDup) {
        const warnMsg = `该照片已导入过（${existingDup.workDate}），不能重复导入相同照片`;
        photoDupWarningEl.textContent = warnMsg;
        setVisible(photoDupWarningEl, true);
        showToast(warnMsg, 'warning', 3800);
        return;
      }
      if (currentRawPhotoHash && currentRawPhotoHash === rawHash) {
        const warnMsg = '该照片已在当前预览中，不能重复导入相同照片';
        photoDupWarningEl.textContent = warnMsg;
        setVisible(photoDupWarningEl, true);
        showToast(warnMsg, 'warning', 3600);
        return;
      }
    }

    // Strict location isolation: cancel any live phone GPS request and clear stale/last location
    // so a gallery photo NEVER inherits live device GPS or unrelated lastLocationName!
    locationRequestSeq += 1;
    isLocating = false;
    liveLocationState = 'idle';
    liveLocationOverlayNote = '';
    locationCoords = null;
    matchedLocations = [];
    userEditedLocation = false;
    photoRecognizedLocation = false;
    locationName = '';
    locationSource = 'empty';
    locationInput.value = '';
    gpsStatusText = '正在识别照片地点…';
    updateLocationDisplay();

    stopCameraStream();
    releaseCleanImage();
    revokePreviewUrl();
    photoMode = 'gallery';
    // Lock live clock immediately so tickLiveClock NEVER overwrites imported photo time with current time!
    timeLockedByPhoto = true;
    preparedPhoto = null;
    parsedCandidates = null;
    parsingGallery = true;
    syncPhotoConfirm();
    syncTimeInputLockState();
    renderGalleryParseBox();

    try {
      const compressed = await compressGalleryPhoto(file);
      if (closed) return;

      previewWrapEl.classList.remove('watermarked');
      currentRawPhotoHash = rawHash;
      previewUrl = URL.createObjectURL(compressed.blob);
      preparedPhoto = {
        blob: compressed.blob,
        width: compressed.width,
        height: compressed.height,
        byteSize: compressed.byteSize,
        mime: compressed.mime,
        ext: compressed.ext,
        contentHash: rawHash,
        blobHash: compressed.blobHash || null,
        purpose,
        source: 'gallery',
        takenTime: null,
      };

      previewImgEl.src = previewUrl;
      previewInfoEl.textContent = `相册原图 · ${formatBytes(compressed.byteSize)}`;
      setVisible(previewWrapEl, true);
      previewWrapEl.style.display = 'flex';

      const parsed = await parseSinglePhoto(file, {
        savedLocations: store.getState().locations || [],
        nowMs: getEffectiveCameraNowMs(),
      });
      if (closed) return;
      parsingGallery = false;
      syncPhotoConfirm();
      parsedCandidates = parsed;

      // Auto-fill date ONLY when plausible and conflict-free; otherwise force explicit user confirmation
      if (parsed.workDate && isValidDateString(parsed.workDate)) {
        galleryDateNeedsConfirm = false;
        if (allowEditWorkDate) {
          userEditedDate = true;
          workDate = parsed.workDate;
          workDateInput.value = parsed.workDate;
        }
      } else if (allowEditWorkDate) {
        galleryDateNeedsConfirm = true;
      } else {
        galleryDateNeedsConfirm = false;
      }

      // Bug #1 / v2 Req 1 fix: NEVER fall back to current time or file.lastModified!
      if (parsed.time && parseTimeToMinutes(parsed.time) !== null) {
        timeLockedByPhoto = true;
        if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
        if (isStartMode && clockInInput) {
          clockInTime = parsed.time;
          clockInInput.value = parsed.time;
        } else if (mode === 'clock_out' && clockOutInput) {
          clockOutTime = parsed.time;
          clockOutInput.value = parsed.time;
        }
        if (preparedPhoto) {
          preparedPhoto.takenTime = parsed.time;
        }
      } else {
        // Clear time field so current time is NEVER faked as photo shooting time
        timeLockedByPhoto = true;
        if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
        if (isStartMode && clockInInput) {
          clockInTime = '';
          clockInInput.value = '';
        } else if (mode === 'clock_out' && clockOutInput) {
          clockOutTime = '';
          clockOutInput.value = '';
        }
        if (preparedPhoto) {
          preparedPhoto.takenTime = null;
        }
      }

      // Strictly populate location ONLY from this photo's own watermark or EXIF GPS (never live GPS / lastLocation)
      if (!userEditedLocation) {
        if (parsed.locationName) {
          photoRecognizedLocation = true;
          locationName = parsed.locationName;
          locationSource = parsed.locationSource || 'manual';
          locationInput.value = locationName;
          gpsStatusText = '已从照片识别地点';
        } else {
          photoRecognizedLocation = false;
          locationName = '';
          locationSource = 'empty';
          locationInput.value = '';
          gpsStatusText = '未识别到照片地点，可手动填写或点选常用地点';
        }
        if (parsed.exifCoords) {
          locationCoords = parsed.exifCoords;
        }
        updateLocationDisplay();
      } else if (parsed.exifCoords && !locationCoords) {
        locationCoords = parsed.exifCoords;
      }

      syncTimeInputLockState();
      updateLivePreview();
      updateLiveWatermarkOverlay();
      renderGalleryParseBox();
    } catch (err) {
      parsingGallery = false;
      preparedPhoto = null;
      photoMode = 'none';
      syncPhotoConfirm();
      timeLockedByPhoto = false;
      currentRawPhotoHash = null;
      setVisible(previewWrapEl, false);
      setVisible(galleryParseBox, false);
      syncTimeInputLockState();
      syncTimeUnrecognizedHint();
      showToast(err?.message || '读取相册照片失败', 'error');
    }
  }

  async function startCameraStreamForFacing(facingMode) {
    // Always stop previous MediaStream tracks BEFORE requesting a new camera facing mode
    stopCameraStream({ keepMounted: true });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920, min: 1280 },
          height: { ideal: 1080, min: 720 },
        },
        audio: false,
      });
    } catch (err) {
      if (err?.name === 'OverconstrainedError' || err?.name === 'ConstraintNotSatisfiedError') {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode } },
          audio: false,
        });
      } else {
        throw err;
      }
    }
    if (closed || !cameraOpen) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      return false;
    }
    mediaStream = stream;
    currentFacingMode = facingMode;
    videoEl.srcObject = mediaStream;
    // Mirror front camera preview ONLY on <video>; watermark overlay stays upright & un-mirrored
    videoEl.classList.toggle('camera-video-mirrored', currentFacingMode === 'user');
    videoEl.classList.toggle('camera-video-beauty', beautyEnabled);
    await videoEl.play().catch(() => {});
    return true;
  }

  async function openLiveCamera({ silentIfUnavailable = false, reverseFold = false } = {}) {
    if (closed || parsingGallery || cameraOpen || photoFolding) return false;
    setVisible(photoDupWarningEl, false);
    if (photoMode === 'gallery') {
      // Retaking is provisional until a new frame is captured. Cancel or permission
      // failure must leave the imported photo, editable time and location together.
      const draft = {
        workDate, userEditedDate, userEditedTime, time: isStartMode ? clockInTime : clockOutTime,
        locationName, locationSource, locationCoords, matchedLocations, gpsStatusText,
        userEditedLocation, photoRecognizedLocation,
      };
      restoreGallery = () => {
        locationRequestSeq += 1;
        isLocating = false;
        photoMode = 'gallery';
        ({ workDate, userEditedDate, userEditedTime, locationName, locationSource,
          locationCoords, matchedLocations, gpsStatusText, userEditedLocation, photoRecognizedLocation } = draft);
        workDateInput.value = workDate;
        locationInput.value = locationName;
        clockTimeSource.setGalleryTime(draft.time);
        applyCanonicalActiveTime(draft.time);
        updateLocationDisplay();
        renderGalleryParseBox();
        syncTimeInputLockState();
        updateLivePreview();
      };
      photoMode = 'none';
      locationName = locationInput.value = '';
      locationSource = 'empty';
      locationCoords = null;
      matchedLocations = [];
      userEditedLocation = photoRecognizedLocation = userEditedTime = false;
      if (allowEditWorkDate) {
        workDate = workDateInput.value = formatLocalDate(new Date(getEffectiveCameraNowMs()));
        userEditedDate = false;
      }
      clockTimeSource.resetToLiveTime(formatLocalTime(new Date(getEffectiveCameraNowMs())));
      setVisible(galleryParseBox, false);
      syncTimeUnrecognizedHint();
    }

    // Start live geolocation + reverse geocoding immediately in parallel (non-blocking)
    refreshLiveLocation({ force: !silentIfUnavailable });

    if (!navigator.mediaDevices?.getUserMedia) {
      stopCameraStream();
      syncTimeInputLockState();
      const msg = '当前环境不支持实时相机，可使用「从相册导入」';
      if (!silentIfUnavailable) {
        showToast(msg, 'info', 3600);
      }
      return false;
    }

    // Mount fullscreen camera viewfinder IMMEDIATELY ("秒开") while camera stream & GPS warm up in background
    cameraOpen = true;
    photoFolding = reverseFold;
    cameraStageEl.classList.toggle('photo-fold-preparing', reverseFold);
    videoEl.classList.toggle('camera-video-mirrored', currentFacingMode === 'user');
    videoEl.classList.toggle('camera-video-beauty', beautyEnabled);
    if (!cameraStageEl.parentNode) {
      document.body.appendChild(cameraStageEl);
    }
    syncTimeInputLockState();
    updateLiveWatermarkOverlay();

    try {
      const ok = await startCameraStreamForFacing(currentFacingMode);
      if (!ok) {
        stopCameraStream();
        return false;
      }
      syncTimeInputLockState();
      updateLiveWatermarkOverlay();
      if (reverseFold) await runPhotoFold(true);
      return true;
    } catch (err) {
      stopCameraStream();
      syncTimeInputLockState();
      const errName = err?.name || '';
      let msg = '未能打开相机，可使用「从相册导入」';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        msg = '相机权限已拒绝，请在浏览器设置开启权限，或使用「从相册导入」';
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        msg = '未检测到可用摄像头，可使用「从相册导入」';
      }
      if (!silentIfUnavailable) {
        showToast(msg, 'warning', 4000);
      }
      return false;
    } finally {
      cameraStageEl.classList.remove('photo-fold-preparing');
      photoFolding = false;
    }
  }

  openCameraBtn.addEventListener('click', () => {
    openLiveCamera({ silentIfUnavailable: false });
  });

  if (flipCameraBtn) {
    flipCameraBtn.addEventListener('click', async () => {
      if (switchingCamera || closed || !navigator.mediaDevices?.getUserMedia) return;
      const prevFacing = currentFacingMode;
      const nextFacing = prevFacing === 'environment' ? 'user' : 'environment';
      switchingCamera = true;
      flipCameraBtn.disabled = true;
      try {
        await startCameraStreamForFacing(nextFacing);
        updateLiveWatermarkOverlay();
      } catch {
        // Fallback cleanly to previous camera if device lacks the opposite camera
        try {
          await startCameraStreamForFacing(prevFacing);
        } catch {
          stopCameraStream();
        }
        showToast('当前设备未能切换前后摄像头', 'warning', 3000);
      } finally {
        switchingCamera = false;
        flipCameraBtn.disabled = false;
      }
    });
  }

  if (toggleBeautyBtn) {
    toggleBeautyBtn.addEventListener('click', () => {
      beautyEnabled = !beautyEnabled;
      videoEl.classList.toggle('camera-video-beauty', beautyEnabled);
      toggleBeautyBtn.classList.toggle('active', beautyEnabled);
      toggleBeautyBtn.setAttribute('aria-pressed', beautyEnabled ? 'true' : 'false');
      toggleBeautyBtn.textContent = beautyEnabled ? '美颜：开' : '美颜：关';
    });
  }

  if (refreshLiveLocBtn) {
    refreshLiveLocBtn.addEventListener('click', () => {
      userEditedLocation = false;
      photoRecognizedLocation = false;
      refreshLiveLocation({ force: true });
    });
  }

  if (cameraCalibrateTimeInput && allowClockTimeEdit) {
    const onCameraWatermarkTimeChange = () => {
      const val = cameraCalibrateTimeInput.value;
      const res = clockTimeSource.setCalibratedTime(val);
      if (!res.changed) return;
      userEditedTime = true;
      if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
      applyCanonicalActiveTime(res.time);
      syncTimeUnrecognizedHint();
      syncTimeInputLockState();
      updateLivePreview();
      updateLiveWatermarkOverlay();
      triggerWatermarkRedraw();
    };
    cameraCalibrateTimeInput.addEventListener('input', onCameraWatermarkTimeChange);
    cameraCalibrateTimeInput.addEventListener('change', onCameraWatermarkTimeChange);
  }

  function runPhotoFold(reverse) {
    return playPhotoFold({ camera: cameraStageEl, sheet, preview: previewImgEl, reverse, signal: foldLifetime.signal });
  }

  snapPhotoBtn.addEventListener('click', async () => {
    if (!cameraOpen || photoFolding) return;
    photoFolding = true;
    snapPhotoBtn.disabled = true;
    shutterFlash(cameraStageEl);
    let unfreeze;
    try {
      // Front camera mirrors & subtle beauty apply ONLY to the clean scene frame before watermark baking
      const nextClean = await captureVideoFrameAsCleanImage(videoEl, {
        mirrorHorizontal: currentFacingMode === 'user',
        beauty: beautyEnabled,
      });
      if (closed || !cameraOpen) {
        nextClean.release?.();
        return;
      }
      restoreGallery = null;
      unfreeze = freezeViewfinder(cameraStageEl, nextClean);

      // Snap locks onto live minute ONLY when user has NOT manually calibrated time
      const snapNow = new Date(getEffectiveCameraNowMs());
      const liveHHMM = formatLocalTime(snapNow);
      const snapRes = clockTimeSource.onPhotoSnap(liveHHMM);
      if (!userEditedTime) {
        applyCanonicalActiveTime(snapRes.time);
        updateLivePreview();
      }
      timeLockedByPhoto = true;

      releaseCleanImage();
      cleanImage = nextClean;
      photoMode = 'direct';
      galleryDateNeedsConfirm = false;
      currentRawPhotoHash = null;
      parsedCandidates = null;
      setVisible(galleryParseBox, false);
      setVisible(photoDupWarningEl, false);
      syncTimeUnrecognizedHint();
      syncTimeInputLockState();
      if (await triggerWatermarkRedraw() && cameraOpen && !closed) {
        cameraOpen = false;
        syncTimeInputLockState();
        await runPhotoFold(false);
        stopCameraStream();
      }
    } catch (err) {
      showToast(err?.message || '拍照失败，请重试', 'error');
    } finally {
      unfreeze?.();
      photoFolding = false;
      snapPhotoBtn.disabled = false;
      if (!closed) syncTimeInputLockState();
    }
  });

  closeCameraBtn.addEventListener('click', () => {
    if (photoFolding) return;
    stopCameraStream();
    syncTimeInputLockState();
  });

  galleryImportInput.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (file) {
      details.open = true;
      await handleGalleryImageFile(file);
    }
  });

  if (previewThumbWrapEl) {
    previewThumbWrapEl.addEventListener('click', () => {
      if (preparedPhoto?.blob || previewUrl) {
        openPhotoViewer({
          url: previewUrl,
          blob: preparedPhoto?.blob || null,
          width: preparedPhoto?.width || 0,
          height: preparedPhoto?.height || 0,
          byteSize: preparedPhoto?.byteSize || preparedPhoto?.blob?.size || 0,
          filename: buildWatermarkPhotoFilename({
            workDate,
            timeStr: preparedPhoto?.takenTime || getActiveWatermarkTime(),
          }),
          title: `${workDate} · ${PURPOSE_LABELS[purpose] || '打卡照片'}`,
        });
      }
    });
  }

  deletePreviewIconBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    clearPhoto();
  });

  clearPhotoBtn.addEventListener('click', () => {
    clearPhoto();
  });

  if (syncLiveTimeBtn) {
    syncLiveTimeBtn.addEventListener('click', () => {
      const liveNow = new Date(getEffectiveCameraNowMs());
      const liveHHMM = formatLocalTime(liveNow);
      clockTimeSource.resetToLiveTime(liveHHMM);
      userEditedTime = false;
      timeLockedByPhoto = false;
      setVisible(syncLiveTimeBtn, false);
      applyCanonicalActiveTime(liveHHMM);
      if (isStartMode && clockInInput) clockInInput.value = liveHHMM;
      if (mode === 'clock_out' && clockOutInput) clockOutInput.value = liveHHMM;
      if (cameraCalibrateTimeInput) cameraCalibrateTimeInput.value = liveHHMM;
      if (preparedPhoto) {
        preparedPhoto.takenTime = liveHHMM;
      }
      syncTimeUnrecognizedHint();
      syncTimeInputLockState();
      updateLivePreview();
      updateLiveWatermarkOverlay();
      triggerWatermarkRedraw();
    });
  }

  // Form field listeners -> instant watermark redraw & live preview
  workDateInput.addEventListener('change', () => {
    if (isValidDateString(workDateInput.value)) {
      userEditedDate = true;
      galleryDateNeedsConfirm = false;
      workDate = workDateInput.value;
      if (!targetRecord) {
        const latestState = store.getState();
        draftRuleSnapshot = resolveRuleSnapshotForDate(workDate, {
          defaultRuleSnapshot: latestState.settings?.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT,
          dayOverrides: latestState.dayOverrides || {},
          weekendWorkMode: latestState.settings?.weekendWorkMode || 'overtime',
        });
      }
      updateLivePreview();
      updateLiveWatermarkOverlay();
      renderGalleryParseBox();
      triggerWatermarkRedraw();
    }
  });

  // Safari's time picker can emit an empty value on Revert. Preserve the
  // canonical time already used by the record and the photo watermark.
  function restoreEmptyTime(input, getTime) {
    if (!input) return;
    const restore = () => {
      const time = getTime();
      if (input.value === '' && parseTimeToMinutes(time) !== null) input.value = time;
    };
    input.addEventListener('change', restore);
    input.addEventListener('blur', restore);
  }
  restoreEmptyTime(clockInInput, () => clockInTime);
  restoreEmptyTime(clockOutInput, () => clockOutTime);
  restoreEmptyTime(cameraCalibrateTimeInput, getActiveWatermarkTime);

  if (clockInInput) {
    const onClockInChange = () => {
      if (isStartMode && !allowClockTimeEdit && photoMode !== 'gallery') return;
      if (parseTimeToMinutes(clockInInput.value) !== null && clockInInput.value !== clockInTime) {
        if (isStartMode) {
          if (photoMode === 'gallery') {
            clockTimeSource.setGalleryTime(clockInInput.value);
          } else {
            clockTimeSource.setCalibratedTime(clockInInput.value);
          }
          userEditedTime = true;
          if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
          applyCanonicalActiveTime(clockInInput.value);
        } else {
          clockInTime = clockInInput.value;
        }
        syncTimeUnrecognizedHint();
        syncTimeInputLockState();
        updateLivePreview();
        updateLiveWatermarkOverlay();
        triggerWatermarkRedraw();
      }
    };
    clockInInput.addEventListener('input', onClockInChange);
    clockInInput.addEventListener('change', onClockInChange);
  }

  if (clockOutInput) {
    const onClockOutChange = () => {
      if (!allowClockTimeEdit && photoMode !== 'gallery') return;
      if (parseTimeToMinutes(clockOutInput.value) !== null && clockOutInput.value !== clockOutTime) {
        if (photoMode === 'gallery') {
          clockTimeSource.setGalleryTime(clockOutInput.value);
        } else {
          clockTimeSource.setCalibratedTime(clockOutInput.value);
        }
        userEditedTime = true;
        if (syncLiveTimeBtn) setVisible(syncLiveTimeBtn, true);
        applyCanonicalActiveTime(clockOutInput.value);
        syncTimeUnrecognizedHint();
        syncTimeInputLockState();
        updateLivePreview();
        updateLiveWatermarkOverlay();
        triggerWatermarkRedraw();
      }
    };
    clockOutInput.addEventListener('input', onClockOutChange);
    clockOutInput.addEventListener('change', onClockOutChange);
  }

  const onLocationInput = () => {
    userEditedLocation = true;
    liveLocationOverlayNote = '';
    const nextVal = locationInput.value;
    if (nextVal === locationName) return;
    locationName = nextVal;
    photoRecognizedLocation = false;
    gpsStatusText = '';
    locationSource = locationName.trim() ? 'manual' : 'empty';
    updateLocationDisplay();
    updateLiveWatermarkOverlay();
    triggerWatermarkRedraw();
  };
  locationInput.addEventListener('input', onLocationInput);
  locationInput.addEventListener('change', onLocationInput);

  const onWorkerInput = () => {
    const nextVal = workerInput.value;
    if (nextVal === workerName) return;
    workerName = nextVal;
    updateLiveWatermarkOverlay();
    triggerWatermarkRedraw();
  };
  workerInput.addEventListener('input', onWorkerInput);
  workerInput.addEventListener('change', onWorkerInput);

  noteInput.addEventListener('input', () => {
    note = noteInput.value;
    updateQuickNotePills();
  });

  // Carry the original bitmap or compressed gallery blob between the real shift forms.
  async function switchKind(start) {
    if (closed || submitting || parsingGallery || start === isStartMode) return;
    const current = store.getState();
    const active = current.activeScan?.activeRecords?.[0];
    const existing = current.recordsByDate?.[workDate];
    let next;
    if (canSkip && start) {
      if (!await confirmNextSegment(segmentCount + 1, true) || closed || submitting) return;
      next = { mode: 'add_segment', purpose: 'clock_in', title: '下一段上班',
        initialWorkDate: workDate, targetRecord, deferOutId: activeTargetSeg.id };
    } else if (start && active) {
      return showToast('跨夜班次请先在首页处理', 'warning');
    } else if (start) {
      const append = existing && deriveRecordStatus(existing, getLiveNowMs(store)) === RECORD_STATUS.COMPLETE;
      next = {
        mode: append ? 'add_segment' : 'clock_in', purpose: 'clock_in',
        title: append ? '再加一段' : '上班打卡', initialWorkDate: workDate,
        allowEditWorkDate: !append, targetRecord: append ? existing : null,
      };
    } else {
      next = await resolveClockOutConfig(store, active, workDate);
      if (!next || closed || submitting) return;
    }
    const draft = {
      expanded: details.open,
      cleanImage, photoMode, preparedPhoto, parsedCandidates, currentRawPhotoHash,
      time: isStartMode ? clockInTime : clockOutTime, userEditedTime, timeLockedByPhoto,
      galleryDateNeedsConfirm, locationName, locationSource, locationCoords, gpsStatusText,
      photoRecognizedLocation, userEditedLocation, workerName, note,
    };
    cleanImage = null;
    sheet.close();
    const replacement = openClockCaptureSheet(store, { ...next, transfer: draft });
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      replacement.sheetEl.style.animation = 'none';
      replacement.backdropEl.style.animation = 'none';
      replacement.sheetEl.animate([{ opacity: .65 }, { opacity: 1 }], 200);
      replacement.sheetEl.classList.add('kind-changed');
    }
  }

  if (transfer) {
    ({ cleanImage, photoMode, parsedCandidates, currentRawPhotoHash, userEditedTime,
      timeLockedByPhoto, locationName, locationSource, locationCoords, gpsStatusText,
      photoRecognizedLocation, userEditedLocation, workerName, note } = transfer);
    galleryDateNeedsConfirm = allowEditWorkDate && transfer.galleryDateNeedsConfirm;
    isLocating = false;
    workerInput.value = workerName;
    noteInput.value = note;
    locationInput.value = locationName;
    updateQuickNotePills();
    applyCanonicalActiveTime(transfer.time);
    if (userEditedTime) clockTimeSource.setCalibratedTime(transfer.time);
    if (photoMode === 'gallery' && transfer.preparedPhoto) {
      preparedPhoto = { ...transfer.preparedPhoto, purpose };
      previewUrl = URL.createObjectURL(preparedPhoto.blob);
      previewImgEl.src = previewUrl;
      previewInfoEl.textContent = `相册照片 · ${formatBytes(preparedPhoto.byteSize)}`;
      setVisible(previewWrapEl, true);
      renderGalleryParseBox();
    } else if (photoMode === 'direct') {
      triggerWatermarkRedraw();
    }
    setVisible(syncLiveTimeBtn, timeLockedByPhoto || userEditedTime);
    if (transfer.locationSource === 'empty' && photoMode === 'none') refreshLiveLocation();
  }

  // Initial render of lock state, preview, location & live watermark overlay + 1s timer
  syncTimeInputLockState();
  updateLivePreview();
  updateLocationDisplay();
  updateLiveWatermarkOverlay();
  liveTimerId = window.setInterval(tickLiveClock, 1000);

  if (!transfer) refreshLiveLocation({ force: false });

  // Submit handler
  const setSubmitting = (flag) => {
    submitting = flag;
    syncPhotoConfirm();
  };

  async function submitPrimary() {
    if (closed || submitting || store.getState().saving) return;
    if (parsingGallery) return showToast('请等待照片识别完成', 'info');
    if (photoFolding || cameraOpen || (photoMode !== 'none' && !preparedPhoto?.blob)) return;
    if (isStartMode && !deferOutId && store.getState().activeScan?.activeCount) {
      return showToast('有进行中的班次，请先完成下班打卡或在首页处理缺卡', 'warning');
    }

    if (photoMode === 'gallery' && allowEditWorkDate && galleryDateNeedsConfirm) {
      showToast('请先核对并确认照片的打卡日期', 'warning', 3600);
      return;
    }

    if (!isValidDateString(workDate)) {
      showToast('请选择有效的打卡日期', 'error');
      return;
    }

    if (isStartMode && parseTimeToMinutes(clockInTime) === null) {
      showToast(
        photoMode === 'gallery' ? UNRECOGNIZED_TIME_MESSAGE : '请选择有效的上班时间',
        'error',
      );
      return;
    }

    if (mode === 'add_segment') {
      const check = resolveSegmentTimeline([
        ...priorSegments,
        { id: `seg_${existingTargetSegments.length + 1}`, clockIn: clockInTime, clockOut: null },
      ]);
      if (!check.valid) {
        showToast('新一段上班时间不能早于或重叠上一段班次', 'error', 3600);
        return;
      }
    }

    if (mode === 'clock_out') {
      if (!targetRecord && store.getState().recordsByDate?.[workDate]) {
        return showToast('当天已有记录，请在日历选择要补的时段', 'warning');
      }
      if (parseTimeToMinutes(clockOutTime) === null) {
        showToast(
          photoMode === 'gallery' ? UNRECOGNIZED_TIME_MESSAGE : '请选择有效的下班时间',
          'error',
        );
        return;
      }
      if (backfillClockIn && parseTimeToMinutes(clockInTime) === null) {
        showToast('请先填写有效的上班时间', 'error');
        return;
      }
    }

    const originalText = submitBtn.textContent;
    setSubmitting(true);
    submitBtn.textContent = '保存中…';
    bodyEl.inert = true;
    // Ensure direct watermark matches final field values before saving
    if (photoMode === 'direct' && cleanImage) {
      if (!await triggerWatermarkRedraw({ forSave: true })) {
        bodyEl.inert = false;
        setSubmitting(false);
        return;
      }
    }

    const trimmedLocation = locationName.trim();
    const finalLocationSource = trimmedLocation ? locationSource : 'empty';
    const trimmedWorker = workerName.trim();
    const trimmedNote = note.trim();
    const activeTimeForRecord = isStartMode ? clockInTime : clockOutTime;

    const photoPayload = preparedPhoto
      ? {
          ...preparedPhoto,
          locationName: trimmedLocation,
          workerName: trimmedWorker,
          takenTime:
            photoMode === 'direct'
              ? getActiveWatermarkTime()
              : resolveGalleryPhotoTakenTime({
                  parsedTime: preparedPhoto.takenTime,
                  activeTime: activeTimeForRecord,
                  userEditedTime,
                }),
        }
      : null;

    try {
      if (mode === 'add_segment') {
        await store.startNextSegment({
          deferOutId, reviewedRecord: targetRecord,
          workDate,
          clockIn: clockInTime,
          workerName: trimmedWorker,
          locationName: trimmedLocation,
          locationSource: finalLocationSource,
          coords: locationCoords,
          photo: photoPayload,
          note: trimmedNote,
        });
      } else if (mode === 'clock_in') {
        await store.clockIn({
          workDate,
          clockIn: clockInTime,
          workerName: trimmedWorker,
          locationName: trimmedLocation,
          locationSource: finalLocationSource,
          coords: locationCoords,
          photo: photoPayload,
          note: trimmedNote,
        });
      } else if (mode === 'clock_out') {
        await store.clockOut({
          reviewedRecord: targetRecord,
          targetWorkDate: workDate,
          clockInIfNew: backfillClockIn ? clockInTime : null,
          clockOut: clockOutTime,
          ruleSnapshot: draftRuleSnapshot,
          workerName: trimmedWorker,
          locationName: trimmedLocation,
          locationSource: finalLocationSource,
          coords: locationCoords,
          photo: photoPayload,
          note: trimmedNote,
          manualMissing: clockOutOnlyMissing,
        });
      }
      return true;
    } catch (err) {
      showToast(formatSaveError(err), 'error', 3600);
      bodyEl.inert = false;
      setSubmitting(false);
      submitBtn.textContent = originalText;
    }
  }

  confirmationMotion = bindPunchConfirmation({
    sheet,
    button: submitBtn,
    submit: submitPrimary,
  });
  syncPhotoConfirm();

  return sheet;
}

/**
 * Opens the 2-step Clock-In capture & confirm sheet.
 */
export function openClockInFlow(store, options = {}) {
  const state = store.getState();
  if (state.activeScan?.hasConflict) {
    showToast('当前存在多个进行中班次，请先完成班次冲突修复', 'warning');
    return null;
  }
  const todayDate = options.workDate || formatLocalDate(new Date(getLiveNowMs(store)));
  return openClockCaptureSheet(store, {
    mode: 'clock_in',
    title: '上班打卡',
    purpose: 'clock_in',
    initialWorkDate: todayDate,
    allowEditWorkDate: true,
  });
}

function confirmNextSegment(number, deferOut) {
  return openConfirmDialog({
    title: '开始第 ' + number + ' 段上班？',
    message: deferOut
      ? '保存后，第 ' + (number - 1) + ' 段下班会标为待补，之后可在日历补录。'
      : '确认后可选择拍照或直接打卡，记录这一段的上班时间。',
    confirmText: '继续打卡',
  });
}

export async function openAddSegmentFlow(store, { targetRecord = null } = {}) {
  const state = store.getState();
  const nowMs = getLiveNowMs(store);
  const todayDate = formatLocalDate(new Date(nowMs));
  const resolved = targetRecord || state.recordsByDate?.[todayDate];
  const segments = resolved ? getRecordSegments(resolved) : [];
  const active = state.activeScan?.activeRecords?.[0];
  const deferOutId = active && active.workDate === todayDate && resolved?.workDate === todayDate
    ? getActiveSegment(active)?.id : null;
  if (!resolved || state.activeScan?.hasConflict || (active && !deferOutId) ||
      (!deferOutId && !segments.at(-1)?.clockOut)) {
    showToast('请先在日历核对当前班次', 'warning');
    return null;
  }
  const nextIndex = segments.length + 1;
  if (!await confirmNextSegment(nextIndex, Boolean(deferOutId))) return null;
  return openClockCaptureSheet(store, {
    mode: 'add_segment',
    title: `再加一段上班（第 ${nextIndex} 段）`,
    purpose: 'clock_in',
    initialWorkDate: resolved.workDate,
    allowEditWorkDate: false,
    targetRecord: resolved,
    deferOutId,
  });
}

/**
 * Opens the Clock-Out flow.
 * If 0 active shifts and no targetRecord, opens the 2-choice dialog first:
 *   1) 先补上班时间
 *   2) 仅记下班卡（标缺卡）
 */
export async function openClockOutFlow(store, { targetRecord = null } = {}) {
  const config = await resolveClockOutConfig(store, targetRecord);
  return config ? openClockCaptureSheet(store, config) : null;
}

async function resolveClockOutConfig(store, targetRecord, selectedDate) {
  const state = store.getState();
  const activeRecords = state.activeScan?.activeRecords || [];

  let resolvedTarget = targetRecord;
  if (!resolvedTarget && activeRecords.length === 1) {
    resolvedTarget = activeRecords[0];
  }

  if (resolvedTarget) {
    return {
      mode: 'clock_out',
      title: '下班打卡',
      purpose: 'clock_out',
      initialWorkDate: resolvedTarget.workDate,
      allowEditWorkDate: false,
      targetRecord: resolvedTarget,
    };
  }

  if (activeRecords.length > 1) {
    showToast('检测到多个进行中班次，请先在首页修复冲突', 'warning');
    return null;
  }

  // 0 active shifts: 2-choice prompt
  const choice = await openChoiceDialog({
    title: '当前没有进行中的上班卡',
    message: '请选择本次下班打卡的处理方式：',
    choices: [
      {
        label: '先补上班时间',
        value: 'backfill',
        primary: true,
        dataTestId: 'choice-backfill-clock-in',
      },
      {
        label: '仅记下班卡（标缺卡）',
        value: 'clock_out_only',
        dataTestId: 'choice-clock-out-missing',
      },
    ],
    cancelText: '取消',
  });

  if (!choice) return null;

  const todayDate = selectedDate || formatLocalDate(new Date(getLiveNowMs(store)));
  const existingToday = state.recordsByDate?.[todayDate] || null;

  if (choice === 'backfill') {
    return {
      mode: 'clock_out',
      title: '补录上班并下班',
      purpose: 'clock_out',
      initialWorkDate: todayDate,
      allowEditWorkDate: true,
      targetRecord: existingToday && !existingToday.clockOut ? existingToday : null,
      backfillClockIn: true,
    };
  }

  return {
    mode: 'clock_out',
    title: '仅记下班卡（标缺卡）',
    purpose: 'clock_out',
    initialWorkDate: todayDate,
    allowEditWorkDate: true,
    clockOutOnlyMissing: true,
  };
}

/**
 * Opens the clean single-screen 「调休」 bottom sheet (Req 1).
 * Supports both 「调休休息」 (rest, 0h, not missing, skipped by 14-day reminders)
 * and 「调休补班」 (makeup scheduled workday, included in 14-day reminders),
 * plus a live list of current scheduled comp-off/override dates with 1-tap cancel.
 */
export function openCompOffFlow(store, options = {}) {
  store.beginDraft('comp-off');

  let mode = options.mode === 'makeup' ? 'makeup' : 'rest';
  let workDate = options.workDate || formatLocalDate(new Date(getLiveNowMs(store)));
  let note = options.note || '';
  let submitting = false;
  let closed = false;
  let unsubscribe = null;

  const bodyEl = document.createElement('div');
  bodyEl.style.display = 'flex';
  bodyEl.style.flexDirection = 'column';
  bodyEl.style.gap = '14px';

  // 1. Mode selector pills
  const modeRow = document.createElement('div');
  modeRow.className = 'form-row';
  modeRow.innerHTML = `
    <span class="form-label">调休类型</span>
    <div class="pill-group" data-role="comp-mode-pills">
      <button type="button" class="pill${mode === 'rest' ? ' active' : ''}" data-comp-mode="rest" data-testid="comp-mode-rest">调休休息</button>
      <button type="button" class="pill${mode === 'makeup' ? ' active' : ''}" data-comp-mode="makeup" data-testid="comp-mode-makeup">调休补班</button>
    </div>
  `;
  bodyEl.appendChild(modeRow);

  // 2. Explanation banner
  const hintBox = document.createElement('div');
  hintBox.className = 'settings-hint';
  bodyEl.appendChild(hintBox);

  // 3. Date picker
  const dateRow = document.createElement('div');
  dateRow.className = 'form-row';
  dateRow.innerHTML = `
    <label class="form-label" for="co-date" data-role="co-date-label">调休日期</label>
    <input id="co-date" type="date" class="input" data-testid="comp-off-date" value="${escapeHtml(workDate)}" />
  `;
  const dateLabelEl = dateRow.querySelector('[data-role="co-date-label"]');
  const dateInput = dateRow.querySelector('#co-date');
  bodyEl.appendChild(dateRow);

  // 4. Quick note pills + Note input
  const noteRow = document.createElement('div');
  noteRow.className = 'form-row';
  noteRow.innerHTML = `
    <label class="form-label" for="co-note">备注</label>
    <div class="pill-group" data-role="co-quick-notes"></div>
    <input id="co-note" type="text" class="input" placeholder="如：调休、倒休、事假" data-testid="comp-off-note" value="${escapeHtml(note)}" />
  `;
  const quickNotesWrap = noteRow.querySelector('[data-role="co-quick-notes"]');
  const noteInput = noteRow.querySelector('#co-note');
  bodyEl.appendChild(noteRow);

  // 5. Scheduled comp-off / override dates list
  const listCard = document.createElement('div');
  listCard.className = 'settings-card';
  listCard.innerHTML = `
    <div class="form-label">已安排的调休与补班</div>
    <div data-role="comp-list"></div>
  `;
  const compListEl = listCard.querySelector('[data-role="comp-list"]');
  bodyEl.appendChild(listCard);

  // Footer confirm button
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn btn-primary btn-block';
  confirmBtn.dataset.testid = 'confirm-comp-off';
  confirmBtn.textContent = mode === 'rest' ? '确认调休休息' : '确认调休补班';

  const sheet = openSheet({
    title: '调休',
    bodyEl,
    footerEl: confirmBtn,
    beforeClose: () => !submitting,
    onClose: () => {
      if (closed) return;
      closed = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      store.endDraft('comp-off');
    },
  });

  function renderQuickNotes() {
    const notesList = mode === 'rest' ? COMP_OFF_REST_QUICK_NOTES : COMP_OFF_MAKEUP_QUICK_NOTES;
    quickNotesWrap.innerHTML = '';
    for (const label of notesList) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pill${noteInput.value.trim() === label ? ' active' : ''}`;
      btn.textContent = label;
      btn.addEventListener('click', () => {
        noteInput.value = noteInput.value.trim() === label ? '' : label;
        note = noteInput.value;
        renderQuickNotes();
      });
      quickNotesWrap.appendChild(btn);
    }
  }

  function updateModeUi() {
    modeRow.querySelectorAll('[data-comp-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.compMode === mode);
    });
    if (mode === 'rest') {
      dateLabelEl.textContent = '调休日期';
      hintBox.textContent = '记 0 小时、不标缺卡、日历标记休假，14 天提醒自动跳过当日';
      noteInput.placeholder = '如：调休、倒休、事假';
      confirmBtn.textContent = '确认调休休息';
    } else {
      dateLabelEl.textContent = '补班日期';
      hintBox.textContent = '将该日期设为应出勤补班日，14 天提醒自动包含当日';
      noteInput.placeholder = '选填补班说明';
      confirmBtn.textContent = '确认调休补班';
    }
    renderQuickNotes();
  }

  function renderScheduledList() {
    if (closed) return;
    const state = store.getState();
    const dayOverrides = state.dayOverrides || {};
    const recordsByDate = state.recordsByDate || {};
    const nowMs = getLiveNowMs(store);

    const dateMap = new Map();
    for (const [d, isWorkday] of Object.entries(dayOverrides)) {
      dateMap.set(d, {
        dateStr: d,
        type: isWorkday ? 'makeup' : 'rest',
        note: recordsByDate[d]?.note || '',
        hasNoWorkRec:
          Boolean(recordsByDate[d]) &&
          deriveRecordStatus(recordsByDate[d], nowMs) === RECORD_STATUS.NO_WORK,
      });
    }
    for (const [d, rec] of Object.entries(recordsByDate)) {
      if (!dateMap.has(d) && deriveRecordStatus(rec, nowMs) === RECORD_STATUS.NO_WORK) {
        dateMap.set(d, {
          dateStr: d,
          type: 'rest',
          note: rec.note || '',
          hasNoWorkRec: true,
        });
      }
    }

    const entries = Array.from(dateMap.values()).sort((a, b) =>
      a.dateStr < b.dateStr ? -1 : a.dateStr > b.dateStr ? 1 : 0,
    );

    compListEl.innerHTML = '';
    if (entries.length === 0) {
      compListEl.innerHTML = `<div class="empty-state" style="padding:14px;">暂无已安排的调休或补班日期</div>`;
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div style="min-width:0;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong>${escapeHtml(entry.dateStr)} ${escapeHtml(formatChineseWeekday(entry.dateStr))}</strong>
            <span class="tag ${entry.type === 'makeup' ? 'tag-gps' : 'tag-last'}">${entry.type === 'makeup' ? '调休补班' : '调休休息'}</span>
          </div>
          ${entry.note ? `<div style="font-size:12px;color:var(--ink-muted);margin-top:3px;">${escapeHtml(entry.note)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-cancel-comp="${escapeHtml(entry.dateStr)}">取消</button>
      `;

      row.querySelector('[data-cancel-comp]').addEventListener('click', async () => {
        try {
          await store.setDayOverride(entry.dateStr, null);
          const latestState = store.getState();
          const rec = latestState.recordsByDate?.[entry.dateStr];
          const recPhotos = latestState.photosByDate?.[entry.dateStr] || [];
          if (
            rec &&
            deriveRecordStatus(rec, getLiveNowMs(store)) === RECORD_STATUS.NO_WORK &&
            !rec.clockIn &&
            recPhotos.length === 0
          ) {
            await store.deleteDayRecord(entry.dateStr);
          }
          showToast(`已取消 ${entry.dateStr} 的调休安排`, 'success');
        } catch (err) {
          showToast(err?.message || '取消调休失败', 'error');
        }
      });

      compListEl.appendChild(row);
    }
  }

  modeRow.querySelectorAll('[data-comp-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.compMode === 'makeup' ? 'makeup' : 'rest';
      updateModeUi();
    });
  });

  dateInput.addEventListener('change', () => {
    if (isValidDateString(dateInput.value)) {
      workDate = dateInput.value;
    }
  });

  noteInput.addEventListener('input', () => {
    note = noteInput.value;
    renderQuickNotes();
  });

  confirmBtn.addEventListener('click', async () => {
    if (submitting || store.getState().saving) return;
    const pickedDate = dateInput.value;
    if (!isValidDateString(pickedDate)) {
      showToast('请选择有效日期', 'warning');
      return;
    }
    workDate = pickedDate;

    submitting = true;
    confirmBtn.disabled = true;
    const prevLabel = confirmBtn.textContent;
    confirmBtn.textContent = '保存中…';

    try {
      await store.recordCompOff({
        workDate,
        mode,
        note: noteInput.value.trim(),
      });
      showToast(
        mode === 'rest'
          ? `已记录 ${workDate} 调休休息（0 小时，不标缺卡）`
          : `已将 ${workDate} 设为调休补班（应出勤）`,
        'success',
      );
      sheet.close();
    } catch (err) {
      submitting = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = prevLabel;
      showToast(err?.message || '保存调休失败', 'error');
    }
  });

  updateModeUi();
  renderScheduledList();
  unsubscribe = store.subscribe(renderScheduledList);

  return sheet;
}

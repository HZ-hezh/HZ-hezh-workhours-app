import { icons } from './icons.js';
import {
  daysInMonth,
  formatLocalDate,
  formatLocalTime,
  addDays,
  getIsoWeekday,
  isWeekend,
  isValidDateString,
  isScheduledWorkday,
  parseTimeToMinutes,
  floorTimestampToMinute,
} from '../core/date.js';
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
  getRecordPhotoSummary,
  summarizeWorkRecords,
  getCalendarDayDisplay,
  syncDraftSegmentsWithLivePhotos,
  hasUnsavedSegmentChanges,
  resolveDayPhotoAttachPlan,
  previewPhotoEditWorkHours,
} from '../core/status.js';
import {
  renderWatermarkedPreview,
  compressGalleryPhoto,
  captureVideoFrameAsCleanImage,
  computeBlobHash,
  formatWatermarkDateLine,
  PURPOSE_LABELS,
  PURPOSE_BADGE_COLORS,
} from '../core/watermark.js';
import { parseSinglePhoto, UNRECOGNIZED_TIME_MESSAGE } from '../core/photo-parse.js';
import { resolveLiveLocationWithAddress } from '../core/location.js';
import {
  buildWatermarkPhotoFilename,
  savePhotoToDevice,
  getPhotoSavePathLabel,
} from '../core/media-share.js';
import { openPostCaptureShareSheet, openCompOffFlow } from './clock-flow.js';
import { openMonthlyTimesheetSheet } from './timesheet-sheet.js';
import {
  escapeHtml,
  showToast,
  setVisible,
  openSheet,
  openConfirmDialog,
  openChoiceDialog,
  openPhotoViewer,
  renderLunchPresetBar,
  formatMinutesBrief,
  formatDuration,
  formatBytes,
  formatCandidateSourcesLabel,
  formatChineseWeekday,
} from './components.js';

const WEEKDAYS_HEADER = ['一', '二', '三', '四', '五', '六', '日'];

const DAY_MODE_OPTIONS = [
  { key: 'normal', label: '正常计工' },
  { key: 'overtime_all', label: '全天加班' },
  { key: 'custom_overtime', label: '指定加班窗' },
];

const ATTACHMENT_PURPOSES = [
  { key: 'clock_in', label: '上班' },
  { key: 'clock_out', label: '下班' },
  { key: 'field', label: '外勤' },
  { key: 'midway', label: '中途' },
  { key: 'makeup', label: '补卡' },
];

const BADGE_CLASS_BY_COLOR = {
  red: 'badge-red',
  yellow: 'badge-yellow',
  green: 'badge-green',
  slate: 'badge-slate',
  rest: 'badge-rest',
};

const DAY_MODE_LABELS = {
  normal: '正常计工',
  overtime_all: '全天加班',
  custom_overtime: '指定加班时段',
};

// Persisted calendar navigation view across re-renders
const initToday = new Date();
const calViewState = {
  year: initToday.getFullYear(),
  month: initToday.getMonth() + 1,
  selectedDate: formatLocalDate(initToday),
  lastTodayDate: formatLocalDate(initToday),
  lastSlideDir: null,
};

function getLiveNowMs(store, state) {
  if (typeof store?.getNowMs === 'function') {
    return store.getNowMs();
  }
  return state?.nowMs || Date.now();
}

function formatLocalTimeWithSeconds(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getMonthPrefix(year, month) {
  return `${String(year).padStart(4, '0')}-${pad2(month)}`;
}

function buildCalendarDates(year, month) {
  const firstDayStr = `${getMonthPrefix(year, month)}-01`;
  const lastDayNum = daysInMonth(year, month);
  const lastDayStr = `${getMonthPrefix(year, month)}-${pad2(lastDayNum)}`;

  const firstWeekday = getIsoWeekday(firstDayStr); // 1 (Mon) .. 7 (Sun)
  const lastWeekday = getIsoWeekday(lastDayStr);

  const startDate = addDays(firstDayStr, -(firstWeekday - 1));
  const endDate = addDays(lastDayStr, 7 - lastWeekday);

  const dates = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    dates.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return dates;
}

function getStatusDisplayText(status, calc) {
  if (status === RECORD_STATUS.COMPLETE) {
    return calc?.isEarlyLeave ? '提前下班' : '正常出勤';
  }
  if (status === RECORD_STATUS.ACTIVE) {
    return '进行中';
  }
  if (status === RECORD_STATUS.NO_WORK) {
    return '调休';
  }
  if (status === RECORD_STATUS.MISSING) {
    return '缺卡';
  }
  return '无记录';
}

function getPhotoPurposeLabel(purpose) {
  if (purpose === 'no_work' || purpose === 'comp_off') {
    return '调休';
  }
  return PURPOSE_LABELS?.[purpose] || '照片';
}

/**
 * Opens the Day Detail Drawer for editing a specific date's shift, rules, and photos.
 */
export function openDayDetailDrawer(store, workDate, showPhotos = false) {
  store.beginDraft('day-detail');

  const initialState = store.getState();
  let existing = initialState.recordsByDate?.[workDate] || null;
  const settings = initialState.settings || {};
  const dayOverrides = initialState.dayOverrides || {};

  const baseLunchStart =
    settings.defaultRuleSnapshot?.lunchStart || DEFAULT_RULE_SNAPSHOT.lunchStart;
  const defaultScheduled = isScheduledWorkday(workDate, dayOverrides);

  function cloneInitialSegments(rec) {
    const segs = rec ? getRecordSegments(rec) : [];
    if (segs.length === 0) {
      return [
        {
          id: 'seg_1',
          clockIn: '',
          clockOut: '',
          inPhotoId: null,
          outPhotoId: null,
          inPhotoState: null,
          outPhotoState: null,
        },
      ];
    }
    return segs.map((s, idx) => ({
      id: s.id || `seg_${idx + 1}`,
      clockIn: s.clockIn || '',
      clockOut: s.clockOut || '',
      deferredOut: s.deferredOut,
      inPhotoId: s.inPhotoId ?? null,
      outPhotoId: s.outPhotoId ?? null,
      inPhotoState: s.inPhotoState ?? null,
      outPhotoState: s.outPhotoState ?? null,
    }));
  }

  // Local editable draft state
  let draftSegments = cloneInitialSegments(existing);
  let nextSegSeq = Math.max(
    draftSegments.length + 1,
    draftSegments.reduce((maxSeq, seg) => {
      const m = /^seg_(\d+)$/.exec(String(seg?.id || ''));
      return m ? Math.max(maxSeq, Number(m[1]) + 1) : maxSeq;
    }, 1),
  );
  let draftNoWork = Boolean(existing?.noWork);
  let draftManualMissing = Boolean(existing?.manualMissing);
  let draftScheduledWorkday =
    typeof existing?.scheduledWorkday === 'boolean'
      ? existing.scheduledWorkday
      : defaultScheduled;
  let draftWorkerName = existing?.workerName ?? settings.workerName ?? '';
  let draftLocationName = existing?.locationName ?? '';
  let draftLocationSource = existing?.locationSource ?? (draftLocationName ? 'manual' : 'empty');
  let draftNote = existing
    ? (existing.note ?? '')
    : (initialState.dayNotes?.[workDate] ?? '');
  let draftRuleSnapshot = existing?.ruleSnapshot
    ? createRuleSnapshot(existing.ruleSnapshot)
    : resolveRuleSnapshotForDate(workDate, {
        defaultRuleSnapshot: settings.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT,
        dayOverrides,
        weekendWorkMode: settings.weekendWorkMode || 'overtime',
      });

  function pickDefaultAttachPurpose() {
    const latest = store.getState();
    const rec = latest.recordsByDate?.[workDate] || null;
    if (rec) {
      const summary = getRecordPhotoSummary(rec, latest.photosById || {});
      const missingOut = summary.slots.find((s) => s.slot === 'out' && s.state === 'missing_photo');
      if (missingOut) return 'clock_out';
      const missingIn = summary.slots.find((s) => s.slot === 'in' && s.state === 'missing_photo');
      if (missingIn) return 'clock_in';
    }
    return 'field';
  }

  let selectedAttachPurpose = pickDefaultAttachPurpose();
  let closed = false;
  let saving = false;
  let photoRevokers = [];
  let dayMediaStream = null;
  let dayFacingMode = 'user';
  let dayBeautyEnabled = true;
  let daySwitchingCamera = false;
  let dayCameraTimerId = null;
  let dayLocating = false;
  let dayLocOverlayNote = '';
  let dayLocStatusText = '';
  let dayLocSeq = 0;

  // Fullscreen live camera overlay for Day Detail (mounted directly on document.body when active)
  const dayCameraStageEl = document.createElement('div');
  dayCameraStageEl.className = 'camera-fullscreen-overlay';
  dayCameraStageEl.dataset.role = 'day-camera-stage';
  dayCameraStageEl.dataset.testid = 'day-camera-fullscreen-overlay';
  dayCameraStageEl.innerHTML = `
    <div class="camera-fs-top">
      <button type="button" class="camera-fs-btn" data-role="day-close-camera" aria-label="关闭相机">${icons.close}</button>
      <span class="camera-fs-status" data-role="day-camera-loc-status">定位中…</span>
      <button type="button" class="camera-fs-btn" data-role="day-flip-camera" data-testid="btn-day-flip-camera" aria-label="翻转镜头">${icons.refresh}</button>
    </div>
    <div class="camera-fs-viewport">
      <video class="camera-video camera-video-beauty" data-role="day-camera-video" autoplay playsinline muted></video>
      <div class="camera-watermark-overlay" data-testid="day-camera-live-watermark">
        <div class="camera-wm-bar"></div>
        <div class="camera-wm-content">
          <div class="camera-wm-top">
            <span class="camera-wm-badge" data-role="day-live-wm-badge"></span>
            <span class="camera-wm-time" data-role="day-live-wm-time"></span>
          </div>
          <div class="camera-wm-line" data-role="day-live-wm-date"></div>
          <div class="camera-wm-line" data-role="day-live-wm-worker" hidden style="display:none;"></div>
          <div class="camera-wm-line" data-role="day-live-wm-location"></div>
        </div>
      </div>
    </div>
    <div class="camera-fs-bottom">
      <div class="camera-fs-controls">
        <button type="button" class="camera-fs-btn" data-role="day-refresh-loc">${icons.refresh}<span>刷新定位</span></button>
        <button type="button" class="camera-fs-shutter" data-role="day-snap-photo" data-testid="btn-day-snap-photo" aria-label="拍照"></button>
        <button type="button" class="camera-fs-btn active" data-role="day-toggle-beauty" data-testid="btn-day-toggle-beauty" aria-pressed="true">美颜：开</button>
      </div>
    </div>
  `;

  const unmountDayCameraOverlay = () => {
    if (dayCameraStageEl.parentNode) {
      dayCameraStageEl.parentNode.removeChild(dayCameraStageEl);
    }
  };

  const stopDayCamera = ({ keepMounted = false } = {}) => {
    if (!keepMounted) {
      if (dayCameraTimerId !== null) {
        window.clearInterval(dayCameraTimerId);
        dayCameraTimerId = null;
      }
      unmountDayCameraOverlay();
    }
    if (dayMediaStream) {
      for (const track of dayMediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      dayMediaStream = null;
    }
  };

  const revokeAllPhotoUrls = () => {
    for (const fn of photoRevokers) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    photoRevokers = [];
  };

  const bodyEl = document.createElement('div');
  bodyEl.style.display = 'flex';
  bodyEl.style.flexDirection = 'column';
  bodyEl.className = 'day-detail';

  // 1. Live summary header
  const summaryBox = document.createElement('div');
  summaryBox.className = 'settings-card day-summary-card';
  bodyEl.appendChild(summaryBox);

  // 2. Time & status editor (supports 1 or more non-overlapping segments + per-segment photo status)
  const timeCard = document.createElement('div');
  timeCard.className = 'shift-editor';
  timeCard.innerHTML = `
    <h3>打卡时段</h3><div data-role="segments-wrap"></div>
    <div class="photo-dup-warning" data-role="detail-overlap-error" data-testid="detail-segment-overlap-error" hidden style="display:none;"></div>
    <button type="button" class="btn btn-secondary btn-sm btn-block" data-role="detail-add-segment" data-testid="detail-add-segment">＋ 添加一段工时</button>
    <div class="settings-row">
      <label for="dd-no-work">当日调休</label>
      <input id="dd-no-work" type="checkbox" data-testid="detail-no-work-toggle" />
    </div>
    <div class="settings-row">
      <label for="dd-scheduled">应出勤日</label>
      <input id="dd-scheduled" type="checkbox" data-testid="detail-scheduled-toggle" />
    </div>
  `;
  bodyEl.appendChild(timeCard);

  const segmentsWrap = timeCard.querySelector('[data-role="segments-wrap"]');
  const detailOverlapErrorEl = timeCard.querySelector('[data-role="detail-overlap-error"]');
  const addSegmentBtn = timeCard.querySelector('[data-role="detail-add-segment"]');
  const noWorkCheckbox = timeCard.querySelector('#dd-no-work');
  const scheduledCheckbox = timeCard.querySelector('#dd-scheduled');

  noWorkCheckbox.checked = draftNoWork;
  scheduledCheckbox.checked = draftScheduledWorkday;

  // 3. Lunch presets + Day Mode + Custom Overtime Windows
  const ruleCard = document.createElement('div');
  ruleCard.className = 'settings-card';
  const ruleEditor = document.createElement('details');
  ruleEditor.className = 'day-rule-editor settings-card';
  ruleEditor.innerHTML = '<summary>计工与午休设置</summary>';
  ruleEditor.append(ruleCard);

  const lunchWrap = document.createElement('div');
  ruleCard.appendChild(lunchWrap);

  const modeWrap = document.createElement('div');
  modeWrap.className = 'form-row';
  ruleCard.appendChild(modeWrap);

  const customOtWrap = document.createElement('div');
  customOtWrap.className = 'form-row';
  ruleCard.appendChild(customOtWrap);

  // 4. Metadata (worker, location, note)
  const metaCard = document.createElement('details');
  metaCard.className = 'day-meta';
  metaCard.innerHTML = `<summary>人员、地点与备注<span>展开</span></summary>
    <div class="form-row">
      <label class="form-label" for="dd-worker">打卡人</label>
      <input id="dd-worker" type="text" class="input" placeholder="选填" />
    </div>
    <div class="form-row">
      <label class="form-label" for="dd-location">打卡地点</label>
      <input id="dd-location" type="text" class="input" placeholder="选填" />
    </div>
    <div class="form-row">
      <label class="form-label" for="dd-note">备注</label>
      <textarea id="dd-note" class="textarea" placeholder="选填"></textarea>
    </div>
  `;
  bodyEl.append(metaCard, ruleEditor);

  const workerInput = metaCard.querySelector('#dd-worker');
  const locationInput = metaCard.querySelector('#dd-location');
  const noteInput = metaCard.querySelector('#dd-note');

  workerInput.value = draftWorkerName;
  locationInput.value = draftLocationName;
  noteInput.value = draftNote;

  // 5. Collapsible saved rule details + Recalculate with current global settings
  const ruleDetailsEl = document.createElement('details');
  ruleDetailsEl.className = 'collapsible';
  ruleDetailsEl.innerHTML = `
    <summary>本日计工规则</summary>
    <div class="collapsible-body" data-role="rule-details-body"></div>
  `;
  ruleEditor.appendChild(ruleDetailsEl);
  const ruleDetailsBody = ruleDetailsEl.querySelector('[data-role="rule-details-body"]');

  const photoCard = document.createElement('details');
  photoCard.className = 'day-photos';
  photoCard.innerHTML = `
    <summary>当日照片<span data-role="photo-count"></span></summary>
    <div data-role="day-photo-grid"></div>
    <div data-role="day-photo-parse-box" data-testid="day-photo-parse-box" hidden style="display:none;flex-direction:column;gap:6px;margin-top:4px;"></div>
    <div class="day-source" hidden>
      <button class="source-close" aria-label="取消选择">取消</button>
      <strong></strong>
      <small data-testid="day-photo-save-path">${escapeHtml(getPhotoSavePathLabel())}</small>
      <div class="pill-group attach-purpose-pills" data-role="attach-purpose-pills"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px;">
        <button type="button" class="btn btn-secondary btn-sm" data-role="day-open-camera" data-testid="day-attach-open-camera">实时相机</button>
        <label class="btn btn-secondary btn-sm" style="position:relative;overflow:hidden;">
          <span>相册追加原图</span>
          <input type="file" accept="image/*" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;" data-testid="day-attach-gallery-input" />
        </label>
      </div>
    </div>
  `;
  bodyEl.insertBefore(photoCard, metaCard);
  const source = photoCard.querySelector('.day-source');
  let photoTarget = null;
  function resetTarget() {
    photoTarget = null;
    source.hidden = true;
    source.querySelector('strong').textContent = '';
    photoCard.querySelector('.target')?.classList.remove('target');
  }
  source.querySelector('.source-close').onclick = resetTarget;
  function chooseSource(seg, slot, card) {
    resetTarget();
    selectedAttachPurpose = slot ? 'clock_' + slot : 'field';
    if (slot) {
      photoTarget = { explicitSegmentId: seg.id, explicitSlot: slot };
      card.classList.add('target');
      source.querySelector('strong').textContent = `第 ${draftSegments.indexOf(seg)+1} 段 · ${getPhotoPurposeLabel(selectedAttachPurpose)}`;
    } else source.querySelector('strong').textContent = '追加照片';
    renderAttachPurposePills();
    attachPurposePillsEl.hidden = !!slot;
    source.hidden = false;
    (slot ? card.parentElement : card).after(source);
    source.scrollIntoView({ block: 'nearest' });
  }


  const photoGridEl = photoCard.querySelector('[data-role="day-photo-grid"]');
  const dayPhotoParseBox = photoCard.querySelector('[data-role="day-photo-parse-box"]');
  const attachPurposePillsEl = photoCard.querySelector('[data-role="attach-purpose-pills"]');
  const dayOpenCameraBtn = photoCard.querySelector('[data-role="day-open-camera"]');
  const attachGalleryInput = photoCard.querySelector('[data-testid="day-attach-gallery-input"]');
  const dayVideoEl = dayCameraStageEl.querySelector('[data-role="day-camera-video"]');
  const daySnapBtn = dayCameraStageEl.querySelector('[data-role="day-snap-photo"]');
  const dayCloseCameraBtn = dayCameraStageEl.querySelector('[data-role="day-close-camera"]');
  const dayFlipCameraBtn = dayCameraStageEl.querySelector('[data-role="day-flip-camera"]');
  const dayRefreshLocBtn = dayCameraStageEl.querySelector('[data-role="day-refresh-loc"]');
  const dayToggleBeautyBtn = dayCameraStageEl.querySelector('[data-role="day-toggle-beauty"]');
  const dayWmBadgeEl = dayCameraStageEl.querySelector('[data-role="day-live-wm-badge"]');
  const dayWmTimeEl = dayCameraStageEl.querySelector('[data-role="day-live-wm-time"]');
  const dayWmDateEl = dayCameraStageEl.querySelector('[data-role="day-live-wm-date"]');
  const dayWmWorkerEl = dayCameraStageEl.querySelector('[data-role="day-live-wm-worker"]');
  const dayWmLocationEl = dayCameraStageEl.querySelector('[data-role="day-live-wm-location"]');
  const dayCamLocStatusEl = dayCameraStageEl.querySelector('[data-role="day-camera-loc-status"]');

  // 7. Delete Day Record section
  const dangerWrap = document.createElement('div');
  const deleteDayBtn = document.createElement('button');
  deleteDayBtn.type = 'button';
  deleteDayBtn.className = 'btn btn-danger btn-block';
  deleteDayBtn.dataset.testid = 'detail-delete-day';
  deleteDayBtn.textContent = '删除整日记录';
  dangerWrap.appendChild(deleteDayBtn);
  bodyEl.appendChild(dangerWrap);

  // Footer: Save button
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn btn-primary btn-block';
  saveBtn.dataset.testid = 'detail-save-btn';
  saveBtn.textContent = '保存当日修改';

  const sheet = openSheet({
    title: `${workDate} ${formatChineseWeekday(workDate, true)}`,
    bodyEl,
    footerEl: saveBtn,
    onClose: () => {
      if (closed) return;
      closed = true;
      stopDayCamera();
      revokeAllPhotoUrls();
      store.endDraft('day-detail');
    },
  });

  sheet.sheetEl.classList.add('day-sheet');
  const heading = sheet.sheetEl.querySelector('.sheet-title');
  heading.textContent = `${Number(workDate.slice(5,7))} 月 ${Number(workDate.slice(8))} 日`;
  const weekday = document.createElement('small');
  weekday.textContent = formatChineseWeekday(workDate, true);
  heading.append(weekday);

  function getDayCameraNowMs() {
    return getLiveNowMs(store);
  }

  function updateDayLiveWatermarkOverlay() {
    const liveNow = new Date(getDayCameraNowMs());
    dayWmBadgeEl.textContent = getPhotoPurposeLabel(selectedAttachPurpose);
    dayWmBadgeEl.style.background = PURPOSE_BADGE_COLORS?.[selectedAttachPurpose] || '#0f766e';
    dayWmTimeEl.textContent = formatLocalTimeWithSeconds(liveNow);
    dayWmDateEl.textContent =
      typeof formatWatermarkDateLine === 'function'
        ? formatWatermarkDateLine(workDate)
        : `${workDate} ${formatChineseWeekday(workDate, true)}`;

    const trimmedWorker = draftWorkerName.trim();
    if (trimmedWorker) {
      dayWmWorkerEl.textContent = `打卡人：${trimmedWorker}`;
      setVisible(dayWmWorkerEl, true);
    } else {
      dayWmWorkerEl.textContent = '';
      setVisible(dayWmWorkerEl, false);
    }

    const trimmedLoc = draftLocationName.trim();
    if (trimmedLoc) {
      dayWmLocationEl.textContent = `地点：${trimmedLoc}`;
    } else if (dayLocating) {
      dayWmLocationEl.textContent = `地点：${dayLocOverlayNote || '定位中…'}`;
    } else if (dayLocOverlayNote) {
      dayWmLocationEl.textContent = `地点：${dayLocOverlayNote}`;
    } else {
      dayWmLocationEl.textContent = '地点：未填写';
    }

    if (dayCamLocStatusEl) {
      dayCamLocStatusEl.textContent = dayLocating
        ? dayLocOverlayNote || '定位中…'
        : trimmedLoc
          ? `地点：${trimmedLoc}`
          : dayLocStatusText || '可手动填写地点';
    }
  }

  async function refreshDayLiveLocation() {
    const seq = ++dayLocSeq;
    dayLocating = true;
    dayLocOverlayNote =
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? '当前离线（可手动填写）'
        : '定位中…';
    dayLocStatusText = dayLocOverlayNote;
    updateDayLiveWatermarkOverlay();

    try {
      const res = await resolveLiveLocationWithAddress({
        savedLocations: store.getState().locations || [],
        lastLocationName: draftLocationName.trim() || settings.lastLocationName || '',
        timeoutMs: 4000,
        reverseTimeoutMs: 3500,
        onLine: typeof navigator !== 'undefined' ? navigator.onLine : true,
      });
      if (closed || seq !== dayLocSeq) return;
      dayLocating = false;
      dayLocStatusText = res.gpsStatusText || '定位完成';
      if (res.gpsReason === 'ok' && res.source === 'gps' && res.name) {
        dayLocOverlayNote = '';
        if (!draftLocationName.trim()) {
          draftLocationName = res.name;
          draftLocationSource = 'gps';
          locationInput.value = res.name;
        }
      } else if (res.gpsReason === 'denied') {
        dayLocOverlayNote = '定位权限已拒绝';
      } else if (res.reverseReason === 'offline' || navigator.onLine === false) {
        dayLocOverlayNote = '当前离线（可手动填写）';
      } else {
        dayLocOverlayNote = '暂未获取到位置';
      }
      updateDayLiveWatermarkOverlay();
    } catch {
      if (closed || seq !== dayLocSeq) return;
      dayLocating = false;
      dayLocOverlayNote = '定位失败（可手动填写）';
      dayLocStatusText = '获取定位失败，可手动填写地点';
      updateDayLiveWatermarkOverlay();
    }
  }

  function applyRecognizedTimeToSegment(timeStr, { segmentId = null, slot = null } = {}) {
    if (parseTimeToMinutes(timeStr) === null) return false;
    const targetSeg =
      (segmentId ? draftSegments.find((s) => s.id === segmentId) : null) || draftSegments[0];
    if (!targetSeg) return false;
    const resolvedSlot =
      slot === 'in' || slot === 'out'
        ? slot
        : !targetSeg.clockIn
          ? 'in'
          : !targetSeg.clockOut
            ? 'out'
            : 'in';
    draftNoWork = false;
    noWorkCheckbox.checked = false;
    if (resolvedSlot === 'in') {
      targetSeg.clockIn = timeStr;
    } else {
      targetSeg.clockOut = timeStr;
    }
    if (parseTimeToMinutes(targetSeg.clockIn) !== null && parseTimeToMinutes(targetSeg.clockOut) !== null) {
      draftManualMissing = false;
    }
    renderSegmentEditors();
    renderSummaryAndRuleDetails();
    return true;
  }

  function renderDayPhotoParseBox(parsed, { savedToDate = workDate, parsing = false } = {}) {
    if (parsing) {
      dayPhotoParseBox.innerHTML = `<div class="inline-time-warn" style="color:var(--ink-muted);">正在识别照片…</div>`;
      setVisible(dayPhotoParseBox, true);
      dayPhotoParseBox.style.display = 'flex';
      return;
    }
    if (!parsed) {
      dayPhotoParseBox.innerHTML = '';
      setVisible(dayPhotoParseBox, false);
      return;
    }

    const parts = [];
    if (parsed.dateAnomaly?.value) {
      const reasonLabel =
        parsed.dateAnomaly.reason === 'future_date'
          ? '未来年份'
          : parsed.dateAnomaly.reason === 'too_old'
            ? '过旧年份'
            : '异常日期';
      parts.push(
        `<div class="inline-time-warn" data-testid="day-photo-date-anomaly">识别到异常日期 ${escapeHtml(parsed.dateAnomaly.value)}（${reasonLabel}），已按人工选择保存</div>`,
      );
    } else if (
      parsed.dateConflictReason === 'ocr_exif_date_mismatch' ||
      parsed.dateConflictReason === 'multiple_ocr_dates' ||
      parsed.dateConflictReason === 'multiple_exif_dates'
    ) {
      parts.push(
        `<div class="inline-time-warn" data-testid="day-photo-date-conflict">照片水印日期与拍摄时间不一致，请核对</div>`,
      );
    }

    if (parsed.workDate && parsed.workDate !== workDate) {
      parts.push(
        `<div class="inline-time-warn" style="color:var(--ink-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap;" data-testid="day-photo-recognized-date"><span>照片日期为 <strong>${escapeHtml(parsed.workDate)}</strong>${savedToDate === parsed.workDate ? '（已归档至该日）' : ''}</span><button type="button" class="btn btn-ghost btn-sm" style="min-height:44px;padding:4px 12px;" data-jump-date="${escapeHtml(parsed.workDate)}">打开该日</button></div>`,
      );
    }

    if (parsed.timeUnrecognized || !parsed.time) {
      parts.push(
        `<div class="inline-time-warn" data-testid="day-photo-time-unrecognized">未识别到时间，请手动输入</div>`,
      );
    }

    if (parts.length === 0) {
      dayPhotoParseBox.innerHTML = '';
      setVisible(dayPhotoParseBox, false);
      return;
    }

    dayPhotoParseBox.innerHTML = parts.join('');
    setVisible(dayPhotoParseBox, true);
    dayPhotoParseBox.style.display = 'flex';

    dayPhotoParseBox.querySelectorAll('[data-jump-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetDate = btn.dataset.jumpDate;
        if (isValidDateString(targetDate) && targetDate !== workDate) {
          calViewState.selectedDate = targetDate;
          calViewState.year = Number(targetDate.slice(0, 4));
          calViewState.month = Number(targetDate.slice(5, 7));
          sheet.close();
          openDayDetailDrawer(store, targetDate);
        }
      });
    });
  }

  function syncSegmentPhotosFromStore() {
    const liveRec = store.getState().recordsByDate?.[workDate];
    if (!liveRec) return;
    const liveSegs = getRecordSegments(liveRec);
    draftSegments = syncDraftSegmentsWithLivePhotos(draftSegments, liveSegs);
  }

  function syncDrawerFromLiveRecordAfterTimeSync() {
    const liveRec = store.getState().recordsByDate?.[workDate] || null;
    existing = liveRec;
    draftSegments = cloneInitialSegments(liveRec);
    nextSegSeq = Math.max(
      draftSegments.length + 1,
      draftSegments.reduce((maxSeq, seg) => {
        const m = /^seg_(\d+)$/.exec(String(seg?.id || ''));
        return m ? Math.max(maxSeq, Number(m[1]) + 1) : maxSeq;
      }, 1),
    );
    draftNoWork = Boolean(liveRec?.noWork);
    draftManualMissing = Boolean(liveRec?.manualMissing);
    if (noWorkCheckbox) {
      noWorkCheckbox.checked = draftNoWork;
    }
  }

  async function handlePatchPhotoForSegmentSlot(segmentId, slot, file) {
    if (!file) return;
    const slotLabel = slot === 'in' ? '上班照' : '下班照';
    dayLocSeq += 1;
    try {
      const rawHash = await computeBlobHash(file);
      if (closed) return;

      if (rawHash) {
        const dup =
          typeof store.findDuplicatePhotoFresh === 'function'
            ? await store.findDuplicatePhotoFresh({ contentHash: rawHash })
            : typeof store.findDuplicatePhoto === 'function'
              ? store.findDuplicatePhoto({ contentHash: rawHash })
              : null;
        if (closed) return;
        if (dup) {
          showToast(`该照片已导入过（${dup.workDate}），不能重复导入相同照片`, 'warning', 3800);
          return;
        }
      }

      const compressed = await compressGalleryPhoto(file);
      if (closed) return;

      renderDayPhotoParseBox(null, { parsing: true });
      const parsed = await parseSinglePhoto(file, {
        savedLocations: store.getState().locations || [],
        nowMs: getLiveNowMs(store),
      });
      if (closed) return;

      const recognizedTime =
        parsed.time && parseTimeToMinutes(parsed.time) !== null ? parsed.time : null;
      const attachTarget = await resolveInteractiveAttachTarget({
        purposeKey: slot === 'in' ? 'clock_in' : 'clock_out',
        targetDate: workDate,
        recognizedTime,
        explicitSegmentId: segmentId,
        explicitSlot: slot,
      });
      if (closed || !attachTarget || attachTarget.kind !== 'bind') {
        renderDayPhotoParseBox(null);
        return;
      }

      const seg = draftSegments.find((s) => s.id === attachTarget.segmentId);
      const slotTime = attachTarget.slot === 'in' ? seg?.clockIn : seg?.clockOut;
      let finalTakenTime = recognizedTime || slotTime || null;
      if (
        recognizedTime &&
        parseTimeToMinutes(slotTime) !== null
      ) {
        const recMin = parseTimeToMinutes(recognizedTime);
        const slotMin = parseTimeToMinutes(slotTime);
        const rawDiff = Math.abs(recMin - slotMin);
        const diffMins = Math.min(rawDiff, 1440 - rawDiff);
        if (diffMins > 5) {
          const timeChoice = await openChoiceDialog({
            title: '照片识别时间与班次时间差异较大',
            message: `识别到照片时间为 ${recognizedTime}，但当前${slotLabel}班次时间为 ${slotTime}（相差 ${diffMins} 分钟）。请选择该照片显示的时间：`,
            choices: [
              {
                label: `保留班次时间 ${slotTime}（推荐）`,
                value: 'slot',
                primary: true,
                dataTestId: 'patch-time-keep-slot',
              },
              {
                label: `使用照片识别时间 ${recognizedTime}`,
                value: 'recognized',
                dataTestId: 'patch-time-use-recognized',
              },
            ],
            cancelText: '取消',
          });
          if (!timeChoice || closed) {
            renderDayPhotoParseBox(null);
            return;
          }
          finalTakenTime = timeChoice === 'recognized' ? recognizedTime : slotTime;
        }
      }

      const effectiveLoc = parsed.locationName || draftLocationName.trim() || '';

      await store.attachPhotoToSegmentSlot({
        workDate,
        segmentId: attachTarget.segmentId,
        slot: attachTarget.slot,
        expectedPhotoId: attachTarget.expectedPhotoId,
        allowReplace: attachTarget.allowReplace,
        photo: {
          purpose: attachTarget.slot === 'in' ? 'clock_in' : 'clock_out',
          source: 'gallery',
          blob: compressed.blob,
          mime: compressed.mime,
          ext: compressed.ext,
          byteSize: compressed.byteSize,
          width: compressed.width,
          height: compressed.height,
          contentHash: rawHash,
          blobHash: compressed.blobHash || null,
          takenTime: finalTakenTime,
          locationName: effectiveLoc,
          workerName: draftWorkerName.trim(),
        },
      });
      syncSegmentPhotosFromStore();

      if (recognizedTime && seg) {
        const curSlotTime = attachTarget.slot === 'in' ? seg.clockIn : seg.clockOut;
        if (!curSlotTime) {
          applyRecognizedTimeToSegment(recognizedTime, {
            segmentId: attachTarget.segmentId,
            slot: attachTarget.slot,
          });
        }
      }
      if (!draftLocationName.trim() && parsed.locationName) {
        draftLocationName = parsed.locationName;
        draftLocationSource = parsed.locationSource || 'manual';
        locationInput.value = parsed.locationName;
      }

      renderDayPhotoParseBox(parsed, { savedToDate: workDate });
      showToast(
        recognizedTime
          ? `已补齐${slotLabel}（识别时间 ${recognizedTime}）`
          : `已补齐${slotLabel}（未识别到时间，可手动输入）`,
        'success',
      );
      renderSegmentEditors();
      await renderDayPhotos();
      renderSummaryAndRuleDetails();
    } catch (err) {
      renderDayPhotoParseBox(null);
      showToast(err?.message || `补齐${slotLabel}失败`, 'error');
    }
  }

  function renderPhotoSlotChip(seg, segIdx, slot, slotState) {
    if (!slotState) return null;
    const slotLabel = slot === 'in' ? '上班照' : '下班照';
    const item = document.createElement('div');
    item.className = 'photo-slot-item';

    if (slotState === 'present') {
      item.innerHTML = `<span class="photo-slot-badge photo-slot-present">${slotLabel}：已有</span>`;
      return item;
    }

    if (slotState === 'cleaned') {
      item.innerHTML = `<span class="photo-slot-badge photo-slot-muted" data-testid="slot-cleaned-${slot}">${slotLabel}：照片已清理</span>`;
      return item;
    }

    if (slotState === 'restored_no_photo') {
      item.innerHTML = `<span class="photo-slot-badge photo-slot-muted" data-testid="slot-restored-${slot}">${slotLabel}：照片未同步</span>`;
      return item;
    }

    // slotState === 'missing_photo' -> alert + one-tap 补照 button
    const badge = document.createElement('span');
    badge.className = 'photo-slot-badge photo-slot-missing';
    badge.dataset.testid = segIdx === 0 ? `slot-missing-${slot}` : `slot-missing-${slot}-${seg.id}`;
    badge.textContent = slot === 'in' ? '缺上班照' : '缺下班照';
    item.appendChild(badge);

    const patchLabel = document.createElement('label');
    patchLabel.className = 'photo-patch-btn';
    patchLabel.innerHTML = `
      <span>补照</span>
      <input type="file" accept="image/*" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;" data-testid="${segIdx === 0 ? `btn-patch-photo-${slot}` : `btn-patch-photo-${slot}-${seg.id}`}" />
    `;
    const patchInput = patchLabel.querySelector('input');
    patchInput.addEventListener('change', async (ev) => {
      const file = ev.target.files?.[0];
      ev.target.value = '';
      if (file) {
        await handlePatchPhotoForSegmentSlot(seg.id, slot, file);
      }
    });
    item.appendChild(patchLabel);
    return item;
  }

  function renderSegmentEditors() {
    segmentsWrap.innerHTML = '';
    const latestState = store.getState();
    const liveRec = latestState.recordsByDate?.[workDate] || null;
    const livePhotoSummary = liveRec
      ? getRecordPhotoSummary(liveRec, latestState.photosById || {})
      : null;
    const summaryBySegId = new Map();
    for (const s of livePhotoSummary?.slots || []) {
      const entry = summaryBySegId.get(s.segmentId) || { inState: null, outState: null };
      if (s.slot === 'in') entry.inState = s.state;
      if (s.slot === 'out') entry.outState = s.state;
      summaryBySegId.set(s.segmentId, entry);
    }

    draftSegments.forEach((seg, idx) => {
      const card = document.createElement('div');
      card.className = 'segment-card';
      card.dataset.segmentId = seg.id;

      if (draftSegments.length > 1) {
        const head = document.createElement('div');
        head.className = 'segment-card-head';
        head.innerHTML = `
          <span>第 ${idx + 1} 段</span>
          <button type="button" class="btn btn-ghost btn-sm" style="min-height:44px;padding:4px 10px;font-size:12.5px;color:var(--red);" data-action="remove-seg">删除此段</button>
        `;
        head.querySelector('[data-action="remove-seg"]').addEventListener('click', () => {
          draftSegments = draftSegments.filter((_, i) => i !== idx);
          if (draftSegments.length === 0) {
            draftSegments = [
              {
                id: `seg_${nextSegSeq++}`,
                clockIn: '',
                clockOut: '',
                inPhotoId: null,
                outPhotoId: null,
                inPhotoState: null,
                outPhotoState: null,
              },
            ];
          }
          renderSegmentEditors();
          renderSummaryAndRuleDetails();
        });
        card.appendChild(head);
      }

      const inId = idx === 0 ? 'dd-clock-in' : `dd-clock-in-${idx + 1}`;
      const outId = idx === 0 ? 'dd-clock-out' : `dd-clock-out-${idx + 1}`;
      const inTestId = idx === 0 ? 'detail-clock-in' : `detail-seg-${idx + 1}-in`;
      const outTestId = idx === 0 ? 'detail-clock-out' : `detail-seg-${idx + 1}-out`;

      const row = document.createElement('div');
      row.className = 'form-row-inline';
      row.innerHTML = `
        <div class="form-row">
          <label class="form-label" for="${inId}">
            <span>上班时间</span>
            <button type="button" class="btn btn-ghost btn-sm" style="min-height:44px;padding:0 8px;font-size:12.5px;" data-action="clear-in">清空</button>
          </label>
          <input id="${inId}" type="time" class="input" data-testid="${inTestId}" value="${escapeHtml(seg.clockIn || '')}" />
        </div>
        <div class="form-row">
          <label class="form-label" for="${outId}">
            <span>下班时间</span>
            <button type="button" class="btn btn-ghost btn-sm" style="min-height:44px;padding:0 8px;font-size:12.5px;" data-action="clear-out">清空</button>
          </label>
          <input id="${outId}" type="time" class="input" data-testid="${outTestId}" value="${escapeHtml(seg.clockOut || '')}" />
        </div>
      `;

      const inInp = row.querySelector(`#${inId}`);
      const outInp = row.querySelector(`#${outId}`);

      row.querySelector('[data-action="clear-in"]').addEventListener('click', () => {
        seg.clockIn = '';
        inInp.value = '';
        renderSummaryAndRuleDetails();
      });

      row.querySelector('[data-action="clear-out"]').addEventListener('click', () => {
        seg.clockOut = '';
        outInp.value = '';
        renderSummaryAndRuleDetails();
      });

      const onTimeChange = () => {
        seg.clockIn = inInp.value;
        seg.clockOut = outInp.value;
        if (parseTimeToMinutes(seg.clockIn) !== null && parseTimeToMinutes(seg.clockOut) !== null) {
          draftNoWork = false;
          draftManualMissing = false;
          noWorkCheckbox.checked = false;
        }
        renderSummaryAndRuleDetails();
      };
      const refreshTimes = () => {
        const group = photoGridEl.querySelectorAll('.shift-photos')[idx];
        if (!group) return;
        group.firstChild.textContent = `第 ${idx+1} 段　${seg.clockIn || '—'} – ${seg.clockOut || '—'}`;
        group.querySelectorAll('footer small').forEach((el,i) => {
          const time = i ? seg.clockOut : seg.clockIn;
          el.textContent = time || '—';
          const status = el.closest('.slot-card').querySelector('header small');
          if (['缺照','未打卡'].includes(status.textContent)) {
            status.textContent = time ? '缺照' : '未打卡';
            status.classList.toggle('warn', !!time);
          }
        });
      };
      row.addEventListener('change', refreshTimes);
      row.querySelectorAll('[data-action^=clear]').forEach(btn => btn.addEventListener('click', refreshTimes));
      inInp.addEventListener('change', onTimeChange);
      outInp.addEventListener('change', onTimeChange);

      card.appendChild(row);

      const states = summaryBySegId.get(seg.id);
      for (const [i, slot] of ['in', 'out'].entries()) {
        const column = row.children[i];
        const input = column.querySelector('input');
        const box = document.createElement('div');
        box.className = 'day-time';
        const value = document.createElement('span');
        input.before(box);
        box.append(value, input);
        const update = () => { value.textContent = input.value || '—:—'; };
        input.addEventListener('input', update);
        input.addEventListener('change', update);
        column.querySelector('button').addEventListener('click', update);
        update();
        const chip = renderPhotoSlotChip(seg, idx, slot, states?.[slot+'State']) || document.createElement('div');
        chip.className = 'photo-slot-item';
        if (!chip.childElementCount) chip.textContent = '添加照片';
        chip.tabIndex = 0;
        chip.setAttribute('role','button');
        chip.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chip.click(); } };
        chip.onclick = e => {
          if (e.target.closest('label')) return;
          photoCard.open = true;
          const tile = photoGridEl.querySelectorAll('.shift-photos')[idx]?.querySelectorAll('.slot-card')[i];
          if (tile) chooseSource(seg, slot, tile);
        };
        column.append(chip);
      }
      segmentsWrap.appendChild(card);
    });
    if (photoGridEl.querySelectorAll('.shift-photos').length !== draftSegments.length) renderDayPhotos();
  }

  function getCleanDraftSegments() {
    const clean = [];
    for (let i = 0; i < draftSegments.length; i += 1) {
      const seg = draftSegments[i];
      const cIn = seg.clockIn && parseTimeToMinutes(seg.clockIn) !== null ? seg.clockIn : null;
      const cOut = seg.clockOut && parseTimeToMinutes(seg.clockOut) !== null ? seg.clockOut : null;
      if (cIn === null && cOut === null) continue;
      clean.push({
        id: seg.id || `seg_${i + 1}`,
        clockIn: cIn,
        clockOut: cOut,
        deferredOut: !cOut && seg.deferredOut === true,
        inPhotoId: seg.inPhotoId ?? null,
        outPhotoId: seg.outPhotoId ?? null,
        inPhotoState: seg.inPhotoState ?? null,
        outPhotoState: seg.outPhotoState ?? null,
      });
    }
    return clean;
  }

  function renderSummaryAndRuleDetails() {
    const nowMs = getLiveNowMs(store);
    const nonEmptySegs = getCleanDraftSegments();

    let timelineError = '';
    if (!draftNoWork && nonEmptySegs.length > 0) {
      const check = resolveSegmentTimeline(nonEmptySegs);
      if (!check.valid) {
        timelineError = '班次时段存在时间重叠、顺序倒挂或超过单日 24 小时跨度，请调整后再保存';
      }
    }

    if (timelineError) {
      detailOverlapErrorEl.textContent = timelineError;
      setVisible(detailOverlapErrorEl, true);
    } else {
      detailOverlapErrorEl.textContent = '';
      setVisible(detailOverlapErrorEl, false);
    }

    let previewStatus = null;
    let previewCalc = null;

    if (draftNoWork) {
      previewStatus = RECORD_STATUS.NO_WORK;
    } else if (nonEmptySegs.length > 0) {
      const allClosed = nonEmptySegs.every(
        (s) => parseTimeToMinutes(s.clockIn) !== null && parseTimeToMinutes(s.clockOut) !== null,
      );
      if (allClosed && !timelineError) {
        previewStatus = RECORD_STATUS.COMPLETE;
        try {
          previewCalc = calcWorkHours({
            segments: nonEmptySegs,
            ruleSnapshot: draftRuleSnapshot,
          });
        } catch {
          previewCalc = null;
        }
      } else {
        const dummyRec = {
          workDate,
          clockIn: nonEmptySegs[0]?.clockIn ?? null,
          clockInAt:
            existing?.clockIn === nonEmptySegs[0]?.clockIn
              ? existing.clockInAt
              : floorTimestampToMinute(nowMs),
          clockOut: nonEmptySegs[nonEmptySegs.length - 1]?.clockOut ?? null,
          clockOutAt: null,
          segments: nonEmptySegs,
          scheduledWorkday: draftScheduledWorkday,
          manualMissing: draftManualMissing,
          noWork: false,
          ruleSnapshot: draftRuleSnapshot,
          calcVersion: 1,
        };
        previewStatus = deriveRecordStatus(dummyRec, nowMs);
      }
    }

    const statusText = getStatusDisplayText(previewStatus, previewCalc);
    summaryBox.innerHTML = `
      <div><strong data-testid="detail-calc-total">${formatDuration(previewCalc?.totalMinutes || 0)}</strong> 当日工时
        <span class="${previewStatus === RECORD_STATUS.MISSING || previewCalc?.isEarlyLeave ? 'warn' : previewCalc ? 'normal' : ''}">${escapeHtml(statusText)}</span></div>
      <small data-testid="detail-calc-meta">正常 ${formatDuration(previewCalc?.regularMinutes || 0)}　加班 ${formatDuration(previewCalc?.overtimeMinutes || 0)}　午休 ${previewCalc?.lunchDeductedMinutes || 0} 分${previewCalc?.isCrossMidnight ? ' · 跨夜' : ''}</small>
    `;

    // Collapsible rule details (incl. Req 9 standard work window rule display)
    const modeDesc = DAY_MODE_LABELS[draftRuleSnapshot.dayMode] || '正常计工';
    const lunchDesc = draftRuleSnapshot.lunchEnabled
      ? `${draftRuleSnapshot.lunchStart} - ${draftRuleSnapshot.lunchEnd}`
      : '不扣午休';
    const limitDuration = formatMinutesToChineseDuration(draftRuleSnapshot.regularLimitMinutes);
    const windowsDesc =
      draftRuleSnapshot.customOvertimeWindows.length > 0
        ? draftRuleSnapshot.customOvertimeWindows.map((w) => `${w.start}-${w.end}`).join('、')
        : '无';
    const stdStart = draftRuleSnapshot.standardWorkStart || '08:00';
    const stdEnd = draftRuleSnapshot.standardWorkEnd || '17:00';

    ruleDetailsBody.innerHTML = `
      <div>计工模式：${escapeHtml(modeDesc)}</div>
      ${
        draftRuleSnapshot.overtimeOutsideStandard
          ? `<div>标准班次：${escapeHtml(stdStart)} - ${escapeHtml(stdEnd)}</div>`
          : ''
      }
      <div>午休扣除：${escapeHtml(lunchDesc)}</div>
      <div>正常工时上限：${escapeHtml(limitDuration)}</div>
      ${draftRuleSnapshot.dayMode === 'custom_overtime' ? `<div>指定加班时段：${escapeHtml(windowsDesc)}</div>` : ''}
      <div style="margin-top:4px;">
        <button type="button" class="btn btn-secondary btn-sm btn-block" data-action="recalc-global">按全局设置重算本日</button>
      </div>
    `;

    ruleDetailsBody.querySelector('[data-action="recalc-global"]').addEventListener('click', async () => {
      const latestSettings = store.getState().settings || {};
      const globalSnap = createRuleSnapshot(
        latestSettings.defaultRuleSnapshot || DEFAULT_RULE_SNAPSHOT,
      );
      const currentExisting = store.getState().recordsByDate?.[workDate];

      if (currentExisting) {
        const ok = await openConfirmDialog({
          title: '按全局设置重算本日',
          message: `确定用当前全局默认计工规则覆盖 ${workDate} 的计工规则吗？`,
          confirmText: '确认重算',
        });
        if (!ok) return;
        try {
          await store.recalcDayWithGlobalRule(workDate);
          const refreshed = store.getState().recordsByDate?.[workDate];
          draftRuleSnapshot = createRuleSnapshot(refreshed?.ruleSnapshot || globalSnap);
          renderRuleEditors();
          renderSummaryAndRuleDetails();
          showToast('已按当前全局设置重算本日工时', 'success');
        } catch (err) {
          showToast(err?.message || '重算失败', 'error');
        }
      } else {
        draftRuleSnapshot = globalSnap;
        renderRuleEditors();
        renderSummaryAndRuleDetails();
        showToast('已套用当前全局默认计工规则', 'info');
      }
    });

    // Update Delete button visibility
    const latestState = store.getState();
    const hasRecordOrPhotos =
      Boolean(latestState.recordsByDate?.[workDate]) ||
      (latestState.photosByDate?.[workDate]?.length || 0) > 0 ||
      Boolean(latestState.dayNotes?.[workDate]);
    setVisible(dangerWrap, hasRecordOrPhotos);
  }

  function renderRuleEditors() {
    // Lunch preset bar
    lunchWrap.innerHTML = '';
    const lunchBar = renderLunchPresetBar({
      ruleSnapshot: draftRuleSnapshot,
      baseLunchStart,
      onChange: (nextSnapshot) => {
        draftRuleSnapshot = nextSnapshot;
        renderSummaryAndRuleDetails();
      },
    });
    lunchWrap.appendChild(lunchBar.el);

    // Day mode pills
    modeWrap.innerHTML = `<span class="form-label">计工模式</span>`;
    const modePills = document.createElement('div');
    modePills.className = 'pill-group';
    for (const opt of DAY_MODE_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pill${draftRuleSnapshot.dayMode === opt.key ? ' active' : ''}`;
      btn.textContent = opt.label;
      btn.addEventListener('click', () => {
        const nextWindows =
          opt.key === 'custom_overtime' && draftRuleSnapshot.customOvertimeWindows.length === 0
            ? [{ start: '18:00', end: '20:00' }]
            : draftRuleSnapshot.customOvertimeWindows;
        draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
          dayMode: opt.key,
          customOvertimeWindows: nextWindows,
        });
        renderRuleEditors();
        renderSummaryAndRuleDetails();
      });
      modePills.appendChild(btn);
    }
    modeWrap.appendChild(modePills);

    // Custom overtime windows editor
    customOtWrap.innerHTML = '';
    if (draftRuleSnapshot.dayMode === 'custom_overtime') {
      setVisible(customOtWrap, true);
      const otHint = document.createElement('div');
      otHint.className = 'settings-hint';
      otHint.textContent = '落在该时段内的出勤计加班，其余按正常工时算。';
      customOtWrap.appendChild(otHint);
      const head = document.createElement('div');
      head.className = 'form-label';
      head.innerHTML = `
        <span>指定加班时段</span>
        <button type="button" class="btn btn-secondary btn-sm" style="min-height:44px;padding:4px 12px;" data-action="add-ot-win">+ 添加时段</button>
      `;
      head.querySelector('[data-action="add-ot-win"]').addEventListener('click', () => {
        draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
          customOvertimeWindows: [
            ...draftRuleSnapshot.customOvertimeWindows,
            { start: '18:00', end: '20:00' },
          ],
        });
        renderRuleEditors();
        renderSummaryAndRuleDetails();
      });
      customOtWrap.appendChild(head);

      draftRuleSnapshot.customOvertimeWindows.forEach((win, idx) => {
        const row = document.createElement('div');
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.gap = '6px';

        const sInp = document.createElement('input');
        sInp.type = 'time';
        sInp.className = 'input';
        sInp.style.minHeight = '44px';
        sInp.value = win.start;

        const sep = document.createElement('span');
        sep.textContent = '至';

        const eInp = document.createElement('input');
        eInp.type = 'time';
        eInp.className = 'input';
        eInp.style.minHeight = '44px';
        eInp.value = win.end;

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost btn-sm';
        delBtn.textContent = '删';

        const onWinChange = () => {
          if (parseTimeToMinutes(sInp.value) === null || parseTimeToMinutes(eInp.value) === null) {
            return;
          }
          const nextWins = draftRuleSnapshot.customOvertimeWindows.map((w, i) =>
            i === idx ? { start: sInp.value, end: eInp.value } : { ...w },
          );
          draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
            customOvertimeWindows: nextWins,
          });
          renderSummaryAndRuleDetails();
        };

        sInp.addEventListener('change', onWinChange);
        eInp.addEventListener('change', onWinChange);
        delBtn.addEventListener('click', () => {
          const nextWins = draftRuleSnapshot.customOvertimeWindows.filter((_, i) => i !== idx);
          draftRuleSnapshot = createRuleSnapshot(draftRuleSnapshot, {
            customOvertimeWindows: nextWins,
          });
          renderRuleEditors();
          renderSummaryAndRuleDetails();
        });

        row.appendChild(sInp);
        row.appendChild(sep);
        row.appendChild(eInp);
        row.appendChild(delBtn);
        customOtWrap.appendChild(row);
      });
    } else {
      setVisible(customOtWrap, false);
    }
  }

  function renderAttachPurposePills() {
    attachPurposePillsEl.innerHTML = '';
    for (const p of ATTACHMENT_PURPOSES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pill${selectedAttachPurpose === p.key ? ' active' : ''}`;
      btn.textContent = p.label;
      btn.addEventListener('click', () => {
        selectedAttachPurpose = p.key;
        renderAttachPurposePills();
        updateDayLiveWatermarkOverlay();
      });
      attachPurposePillsEl.appendChild(btn);
    }
  }

  function formatCandidateRange(candidate) {
    return `${candidate.clockIn || '--:--'}–${candidate.clockOut || '--:--'}`;
  }

  function formatCandidateStateText(candidate) {
    const slotText = candidate.slot === 'in' ? '上班照' : '下班照';
    if (candidate.state === 'cleaned') {
      return `${slotText}已清理`;
    }
    if (candidate.state === 'restored_no_photo') {
      return `${slotText}未同步`;
    }
    if (candidate.state === 'present' || candidate.existingPhotoId) {
      return `已有${slotText}`;
    }
    return `缺${slotText}`;
  }

  async function showNeedSaveFirstDialog(plan) {
    let message = '当前有尚未保存的班次修改。请先点击「保存当日修改」，再补充上下班照片。';
    if (plan.reason === 'target_date_no_saved_record') {
      message = `${plan.targetDate} 暂无已保存的班次记录。请先打开 ${plan.targetDate} 建立并保存班次，再补充上下班照片。`;
    } else if (plan.reason === 'no_saved_record') {
      message = '当前日期暂无已保存的班次记录。请先填写时间并点击「保存当日修改」，再补充上下班照片。';
    } else if (plan.reason === 'segment_not_persisted') {
      message = '目标班次尚未保存。请先点击「保存当日修改」，再补充上下班照片。';
    } else if (plan.reason === 'no_eligible_slot' || plan.reason === 'slot_time_missing') {
      message = '目标日期没有匹配的已保存打卡时间槽位，无法绑定上下班照片。';
    }
    await openChoiceDialog({
      title: '请先保存班次',
      message,
      choices: [
        {
          label: '我知道了',
          value: 'ok',
          primary: true,
          dataTestId: 'day-photo-need-save-ack',
        },
      ],
      cancelText: '',
    });
  }

  async function confirmReplaceSlotPhoto(candidate, targetDate, sourceBinding = null) {
    const slotLabel = candidate.slot === 'in' ? '上班照片' : '下班照片';
    const range = formatCandidateRange(candidate);
    const movingFromOther =
      sourceBinding &&
      (sourceBinding.segmentId !== candidate.segmentId || sourceBinding.slot !== candidate.slot);
    const srcNote = movingFromOther
      ? `原第 ${sourceBinding.segmentIndex + 1} 段${sourceBinding.slot === 'in' ? '上班照' : '下班照'}将解除并可能显示缺照。`
      : '';
    const targetOccupied =
      candidate.state !== 'missing_photo' || Boolean(candidate.existingPhotoId);

    if (!targetOccupied && movingFromOther) {
      return openConfirmDialog({
        title: `改为${slotLabel}？`,
        message: `${srcNote}确认将此照片绑定为 ${targetDate} 第 ${candidate.segmentIndex + 1} 段 ${range} 的${slotLabel}凭证吗？`,
        confirmText: '确认修改',
        cancelText: '取消',
      });
    }

    let message = `${srcNote}${targetDate} 第 ${candidate.segmentIndex + 1} 段 ${range} 已有${slotLabel}。替换后，新照片将作为该班次的${slotLabel}凭证，原照片保留。`;
    if (candidate.state === 'cleaned') {
      message = `${srcNote}${targetDate} 第 ${candidate.segmentIndex + 1} 段 ${range} 的原${slotLabel}已清理。确认将新照片绑定为该班次的${slotLabel}凭证吗？`;
    } else if (candidate.state === 'restored_no_photo') {
      message = `${srcNote}${targetDate} 第 ${candidate.segmentIndex + 1} 段 ${range} 的原${slotLabel}未同步。确认将新照片绑定为该班次的${slotLabel}凭证吗？`;
    }
    return openConfirmDialog({
      title: `替换${slotLabel}？`,
      message,
      confirmText: '确认替换',
      cancelText: '取消',
    });
  }

  async function resolveInteractiveAttachTarget({
    purposeKey,
    targetDate,
    recognizedTime = null,
    explicitSegmentId = null,
    explicitSlot = null,
    sourceBinding = null,
    currentPhotoId = null,
  }) {
    const latest = store.getState();
    const liveRecord = latest.recordsByDate?.[targetDate] || null;
    const plan = resolveDayPhotoAttachPlan({
      purposeKey,
      workDate,
      targetDate,
      liveRecord,
      photosById: latest.photosById || {},
      draftSegments: targetDate === workDate ? draftSegments : null,
      draftNoWork: targetDate === workDate ? draftNoWork : false,
      explicitSegmentId,
      explicitSlot,
    });

    if (plan.action === 'attachment') {
      return { kind: 'attachment', targetDate: plan.targetDate, purpose: plan.purpose };
    }

    if (plan.action === 'need_save_first') {
      await showNeedSaveFirstDialog(plan);
      return null;
    }

    const finalizeCandidate = async (candidate) => {
      const isSameOwnSlot =
        Boolean(currentPhotoId) &&
        Boolean(sourceBinding) &&
        sourceBinding.segmentId === candidate.segmentId &&
        sourceBinding.slot === candidate.slot &&
        candidate.existingPhotoId === currentPhotoId;
      if (isSameOwnSlot) {
        return {
          kind: 'bind',
          targetDate: plan.targetDate,
          segmentId: candidate.segmentId,
          slot: candidate.slot,
          expectedPhotoId: currentPhotoId,
          allowReplace: false,
        };
      }
      const movingFromOther =
        sourceBinding &&
        (sourceBinding.segmentId !== candidate.segmentId || sourceBinding.slot !== candidate.slot);
      const targetOccupied =
        candidate.state !== 'missing_photo' || Boolean(candidate.existingPhotoId);
      if (targetOccupied || movingFromOther) {
        const ok = await confirmReplaceSlotPhoto(candidate, plan.targetDate, sourceBinding);
        if (!ok || closed) return null;
        return {
          kind: 'bind',
          targetDate: plan.targetDate,
          segmentId: candidate.segmentId,
          slot: candidate.slot,
          expectedPhotoId: candidate.existingPhotoId ?? null,
          allowReplace: targetOccupied,
        };
      }
      return {
        kind: 'bind',
        targetDate: plan.targetDate,
        segmentId: candidate.segmentId,
        slot: candidate.slot,
        expectedPhotoId: null,
        allowReplace: false,
      };
    };

    if (plan.action === 'bind' || plan.action === 'need_confirm_replace') {
      return finalizeCandidate(plan.candidate);
    }

    if (plan.action === 'need_pick_segment') {
      const purposeLabel = getPhotoPurposeLabel(purposeKey);
      const timeHint = recognizedTime ? `（识别时间 ${recognizedTime}，仅供参考）` : '';
      const pickedKey = await openChoiceDialog({
        title: `选择要绑定「${purposeLabel}」的班次`,
        message: `${plan.targetDate} 有多个候选班次${timeHint}，请选择目标班次：`,
        choices: plan.candidates.map((c) => ({
          label: `第 ${c.segmentIndex + 1} 段 ${formatCandidateRange(c)} · ${formatCandidateStateText(c)}`,
          value: `${c.segmentId}:${c.slot}`,
          dataTestId: `day-photo-pick-seg-${c.segmentId}-${c.slot}`,
        })),
        cancelText: '取消',
      });
      if (!pickedKey || closed) return null;
      const chosen = plan.candidates.find((c) => `${c.segmentId}:${c.slot}` === pickedKey);
      if (!chosen) return null;
      return finalizeCandidate(chosen);
    }

    return null;
  }

  function findPhotoSourceBinding(photoId) {
    const liveRec = store.getState().recordsByDate?.[workDate] || null;
    if (!liveRec) return null;
    const liveSegs = getRecordSegments(liveRec);
    for (let i = 0; i < liveSegs.length; i += 1) {
      const seg = liveSegs[i];
      if (!seg) continue;
      if (seg.inPhotoId === photoId) {
        return {
          segmentId: seg.id || `seg_${i + 1}`,
          segmentIndex: i,
          slot: 'in',
          clockIn: seg.clockIn ?? null,
          clockOut: seg.clockOut ?? null,
        };
      }
      if (seg.outPhotoId === photoId) {
        return {
          segmentId: seg.id || `seg_${i + 1}`,
          segmentIndex: i,
          slot: 'out',
          clockIn: seg.clockIn ?? null,
          clockOut: seg.clockOut ?? null,
        };
      }
    }
    return null;
  }

  async function handleChangePhotoPurpose(meta) {
    const chosen = await openChoiceDialog({
      title: '修改照片类型',
      choices: ATTACHMENT_PURPOSES.map((p) => ({
        label: p.label,
        value: p.key,
        primary: meta.purpose === p.key,
        dataTestId: `choose-photo-purpose-${p.key}`,
      })),
      cancelText: '取消',
    });
    if (!chosen || chosen === meta.purpose || closed) return;

    const sourceBinding = findPhotoSourceBinding(meta.id);
    const expectedSourceBinding = sourceBinding
      ? { segmentId: sourceBinding.segmentId, slot: sourceBinding.slot }
      : null;

    let updatePayload = {
      photoId: meta.id,
      purpose: chosen,
      expectedSourcePurpose: meta.purpose,
      expectedSourceBinding,
    };
    let effectivePurpose = chosen;

    if (chosen === 'clock_in' || chosen === 'clock_out' || chosen === 'makeup') {
      const attachTarget = await resolveInteractiveAttachTarget({
        purposeKey: chosen,
        targetDate: workDate,
        recognizedTime: meta.takenTime || null,
        sourceBinding,
        currentPhotoId: meta.id,
      });
      if (closed || !attachTarget || attachTarget.kind !== 'bind') {
        return;
      }
      effectivePurpose = attachTarget.slot === 'in' ? 'clock_in' : 'clock_out';
      updatePayload = {
        ...updatePayload,
        purpose: effectivePurpose,
        segmentId: attachTarget.segmentId,
        slot: attachTarget.slot,
        expectedPhotoId: attachTarget.expectedPhotoId,
        allowReplace: attachTarget.allowReplace,
      };
    }

    try {
      await store.updatePhotoPurpose(updatePayload);
      syncSegmentPhotosFromStore();
      selectedAttachPurpose = pickDefaultAttachPurpose();
      renderAttachPurposePills();
      renderSegmentEditors();
      await renderDayPhotos();
      renderSummaryAndRuleDetails();
      showToast(`已改为「${getPhotoPurposeLabel(effectivePurpose)}」`, 'success');
    } catch (err) {
      showToast(err?.message || '修改类型失败', 'error');
    }
  }

  async function openEditPhotoMetadataDialog(meta) {
    const latestInitial = store.getState();
    const liveMeta = latestInitial.photosById?.[meta.id] || meta;
    const sourceDate = liveMeta.workDate || workDate;
    const sourceBinding = findPhotoSourceBinding(liveMeta.id);
    const expectedSourceBinding = sourceBinding
      ? { segmentId: sourceBinding.segmentId, slot: sourceBinding.slot }
      : null;

    const purposeOptions = [...ATTACHMENT_PURPOSES];
    if (
      liveMeta.purpose &&
      !purposeOptions.some((item) => item.key === liveMeta.purpose)
    ) {
      purposeOptions.push({
        key: liveMeta.purpose,
        label: getPhotoPurposeLabel(liveMeta.purpose),
      });
    }

    const bodyEl = document.createElement('div');
    bodyEl.style.display = 'flex';
    bodyEl.style.flexDirection = 'column';
    bodyEl.style.gap = '12px';
    bodyEl.innerHTML = `
      <div class="field-group">
        <label class="field-label" for="edit-photo-date">所属日期</label>
        <input id="edit-photo-date" type="date" class="input" data-testid="edit-photo-date" value="${escapeHtml(sourceDate)}" />
      </div>
      <div class="field-group">
        <label class="field-label" for="edit-photo-time">拍照时间（可选，同步工时必填）</label>
        <input id="edit-photo-time" type="time" class="input" data-testid="edit-photo-time" value="${escapeHtml(liveMeta.takenTime || '')}" />
      </div>
      <div class="field-group">
        <label class="field-label" for="edit-photo-purpose">照片用途</label>
        <select id="edit-photo-purpose" class="input" data-testid="edit-photo-purpose">
          ${purposeOptions
            .map(
              (p) =>
                `<option value="${escapeHtml(p.key)}"${p.key === liveMeta.purpose ? ' selected' : ''}>${escapeHtml(p.label)}</option>`,
            )
            .join('')}
        </select>
      </div>
      <div class="field-group" data-role="edit-photo-segment-group">
        <label class="field-label" for="edit-photo-segment">明确所属班次与槽位</label>
        <select id="edit-photo-segment" class="input" data-testid="edit-photo-segment"></select>
      </div>
      <label class="checkbox-row" style="display:flex;align-items:center;gap:8px;min-height:44px;cursor:pointer;">
        <input type="checkbox" data-testid="edit-photo-sync-time" />
        <span>同步更新对应班次实际工时</span>
      </label>
      <div class="notice-box" data-testid="edit-photo-work-preview" style="display:none;padding:10px 12px;border-radius:10px;border:1px solid #E5DFD5;background:#F7F5F0;font-size:13px;line-height:1.5;"></div>
      <div class="error-text" data-testid="edit-photo-error" style="display:none;color:#C23B2B;font-size:13px;line-height:1.45;"></div>
    `;

    const footerEl = document.createElement('div');
    footerEl.style.display = 'flex';
    footerEl.style.gap = '8px';
    footerEl.style.width = '100%';
    footerEl.innerHTML = `
      <button type="button" class="btn btn-secondary" style="flex:1;min-height:44px;" data-action="cancel">取消</button>
      <button type="button" class="btn btn-primary" style="flex:1;min-height:44px;" data-action="save" data-testid="edit-photo-save-btn">保存修改</button>
    `;

    const dateInput = bodyEl.querySelector('[data-testid="edit-photo-date"]');
    const timeInput = bodyEl.querySelector('[data-testid="edit-photo-time"]');
    const purposeSelect = bodyEl.querySelector('[data-testid="edit-photo-purpose"]');
    const segmentGroup = bodyEl.querySelector('[data-role="edit-photo-segment-group"]');
    const segmentSelect = bodyEl.querySelector('[data-testid="edit-photo-segment"]');
    const syncCheckbox = bodyEl.querySelector('[data-testid="edit-photo-sync-time"]');
    const previewEl = bodyEl.querySelector('[data-testid="edit-photo-work-preview"]');
    const errorEl = bodyEl.querySelector('[data-testid="edit-photo-error"]');
    const cancelBtn = footerEl.querySelector('[data-action="cancel"]');
    const saveBtn = footerEl.querySelector('[data-action="save"]');

    const sheet = openSheet({
      title: '编辑照片信息',
      bodyEl,
      footerEl,
    });

    const formatPreviewStatus = (st) => {
      if (st === RECORD_STATUS.COMPLETE) return '已完成';
      if (st === RECORD_STATUS.ACTIVE) return '进行中';
      if (st === RECORD_STATUS.NO_WORK) return '休息/未工';
      if (st === RECORD_STATUS.MISSING) return '缺卡';
      return '未记录';
    };

    const formatPreviewHours = (snap) => {
      if (!snap || snap.totalMinutes === null) return '—';
      const reg = formatMinutesToChineseDuration(snap.regularMinutes ?? 0);
      const ot = formatMinutesToChineseDuration(snap.overtimeMinutes ?? 0);
      return `${formatMinutesToChineseDuration(snap.totalMinutes)}（正班 ${reg} / 加班 ${ot}）`;
    };

    let currentCandidates = [];
    let currentTargetRecord = null;
    let currentHasBlockingError = false;
    let saving = false;

    const getIsSlotPurpose = (pKey) =>
      pKey === 'clock_in' || pKey === 'clock_out' || pKey === 'makeup';

    const buildCandidatesForTarget = (targetRec, purposeKey, photosByIdMap) => {
      if (!targetRec || targetRec.noWork === true) return [];
      const liveSegs = getRecordSegments(targetRec);
      if (liveSegs.length === 0) return [];
      const summary = getRecordPhotoSummary(targetRec, photosByIdMap);
      const allowedSlots =
        purposeKey === 'clock_in'
          ? ['in']
          : purposeKey === 'clock_out'
            ? ['out']
            : ['in', 'out'];
      const list = [];
      for (let i = 0; i < liveSegs.length; i += 1) {
        const seg = liveSegs[i];
        const segId = seg.id || `seg_${i + 1}`;
        for (const slot of allowedSlots) {
          const slotSummary = summary.slots.find(
            (s) => s.segmentId === segId && s.slot === slot,
          );
          const existingPhotoId =
            slotSummary?.photoId ?? (slot === 'in' ? (seg.inPhotoId ?? null) : (seg.outPhotoId ?? null));
          const slotTime = slot === 'in' ? seg.clockIn : seg.clockOut;
          const state =
            slotSummary?.state ?? (existingPhotoId ? 'present' : slotTime ? 'missing_photo' : 'empty');
          list.push({
            segmentId: segId,
            segmentIndex: i,
            slot,
            clockIn: seg.clockIn ?? null,
            clockOut: seg.clockOut ?? null,
            slotTime: slotTime ?? null,
            existingPhotoId: existingPhotoId ?? null,
            state,
          });
        }
      }
      return list;
    };

    const getSelectedCandidate = () => {
      const val = segmentSelect.value;
      return currentCandidates.find((c) => `${c.segmentId}:${c.slot}` === val) || null;
    };

    const setError = (msg) => {
      if (msg) {
        errorEl.textContent = msg;
        setVisible(errorEl, true);
        currentHasBlockingError = true;
      } else {
        errorEl.textContent = '';
        setVisible(errorEl, false);
        currentHasBlockingError = false;
      }
      saveBtn.disabled = saving || currentHasBlockingError;
    };

    const refreshPreviewAndValidation = () => {
      const latest = store.getState();
      const targetDate = (dateInput.value || '').trim();
      const purposeKey = purposeSelect.value;
      const isSlotPurpose = getIsSlotPurpose(purposeKey);
      const nextTime = (timeInput.value || '').trim();
      const targetRec = isValidDateString(targetDate) ? (latest.recordsByDate?.[targetDate] || null) : null;
      currentTargetRecord = targetRec;

      setVisible(segmentGroup, isSlotPurpose);
      if (!isSlotPurpose) {
        syncCheckbox.checked = false;
        syncCheckbox.disabled = true;
        setVisible(previewEl, false);
        previewEl.innerHTML = '';
      } else {
        syncCheckbox.disabled = !targetRec || targetRec.noWork === true || currentCandidates.length === 0;
        if (syncCheckbox.disabled) syncCheckbox.checked = false;
      }

      if (!isValidDateString(targetDate)) {
        setVisible(previewEl, false);
        setError('请选择有效的目标日期');
        return;
      }
      if (!targetRec || targetRec.noWork === true) {
        setVisible(previewEl, false);
        setError('目标日期暂无已保存的班次记录，请先保存班次后再移动或绑定照片');
        return;
      }

      const liveSegs = getRecordSegments(targetRec);
      const touchesCurrentDrawerUnsaved =
        targetDate === workDate &&
        (isSlotPurpose || syncCheckbox.checked) &&
        hasUnsavedSegmentChanges(draftSegments, draftNoWork, targetRec, liveSegs);
      if (touchesCurrentDrawerUnsaved) {
        setVisible(previewEl, false);
        setError('当前日期有未保存的班次时间改动，请先保存草稿后再编辑照片绑定或同步工时');
        return;
      }

      if (isSlotPurpose) {
        if (currentCandidates.length === 0) {
          setVisible(previewEl, false);
          setError('目标日期暂无可选班次段，无法绑定为上下班照片');
          return;
        }
        const chosen = getSelectedCandidate();
        if (!chosen) {
          setVisible(previewEl, false);
          setError('请选择明确的所属班次与槽位');
          return;
        }

        if (syncCheckbox.checked) {
          const preview = previewPhotoEditWorkHours({
            targetRecord: targetRec,
            targetSegmentId: chosen.segmentId,
            targetSlot: chosen.slot,
            nextTakenTime: nextTime,
            nowMs: getLiveNowMs(store),
          });
          setVisible(previewEl, true);
          if (!preview.valid) {
            previewEl.innerHTML = `<div style="color:#C23B2B;"><strong>无法同步工时：</strong>${escapeHtml(preview.errors.join('；'))}</div>`;
            setError(preview.errors.join('；'));
            return;
          }
          const diffLabel =
            preview.diffMinutes === null
              ? '—'
              : `${preview.diffMinutes > 0 ? '+' : ''}${preview.diffMinutes} 分钟`;
          const crossHint = preview.after.isCrossMidnight ? '（跨夜）' : '';
          previewEl.innerHTML = `
            <div><strong>修改前：</strong>${escapeHtml(formatPreviewStatus(preview.before.status))} · ${escapeHtml(preview.before.slotTime || '未打卡')} · ${escapeHtml(formatPreviewHours(preview.before))}</div>
            <div><strong>修改后：</strong>${escapeHtml(formatPreviewStatus(preview.after.status))} · ${escapeHtml(preview.after.slotTime || '—')}${crossHint} · ${escapeHtml(formatPreviewHours(preview.after))}</div>
            <div style="color:#0F5C4D;"><strong>总工时变化：</strong>${escapeHtml(diffLabel)}</div>
          `;
          setError('');
          return;
        }

        setVisible(previewEl, false);
        if (!chosen.slotTime) {
          setError(
            `所选第 ${chosen.segmentIndex + 1} 段缺少${chosen.slot === 'in' ? '上班' : '下班'}时间，请勾选「同步更新对应班次实际工时」或先补全时间`,
          );
          return;
        }
      }

      if (nextTime && parseTimeToMinutes(nextTime) === null) {
        setError('请输入有效的拍照时间（HH:MM）');
        return;
      }

      setError('');
    };

    const reloadCandidateOptions = (preserveSelection = false) => {
      const prevVal = preserveSelection ? segmentSelect.value : '';
      const latest = store.getState();
      const targetDate = (dateInput.value || '').trim();
      const purposeKey = purposeSelect.value;
      const targetRec = isValidDateString(targetDate) ? (latest.recordsByDate?.[targetDate] || null) : null;
      currentCandidates = getIsSlotPurpose(purposeKey)
        ? buildCandidatesForTarget(targetRec, purposeKey, latest.photosById || {})
        : [];

      segmentSelect.innerHTML = '';
      for (const c of currentCandidates) {
        const opt = document.createElement('option');
        opt.value = `${c.segmentId}:${c.slot}`;
        const slotName = c.slot === 'in' ? '上班照' : '下班照';
        const stateText =
          c.existingPhotoId === liveMeta.id
            ? '当前照片'
            : c.state === 'present'
              ? '已有照片'
              : c.state === 'cleaned'
                ? '原照已清理'
                : c.state === 'restored_no_photo'
                  ? '原照未同步'
                  : c.slotTime
                    ? '待补照'
                    : '未打卡';
        opt.textContent = `第 ${c.segmentIndex + 1} 段 ${formatCandidateRange(c)} · ${slotName}（${stateText}）`;
        segmentSelect.appendChild(opt);
      }

      if (prevVal && currentCandidates.some((c) => `${c.segmentId}:${c.slot}` === prevVal)) {
        segmentSelect.value = prevVal;
      } else if (sourceBinding && targetDate === sourceDate) {
        const ownKey = `${sourceBinding.segmentId}:${sourceBinding.slot}`;
        if (currentCandidates.some((c) => `${c.segmentId}:${c.slot}` === ownKey)) {
          segmentSelect.value = ownKey;
        }
      }
      refreshPreviewAndValidation();
    };

    dateInput.addEventListener('change', () => reloadCandidateOptions(false));
    purposeSelect.addEventListener('change', () => reloadCandidateOptions(true));
    segmentSelect.addEventListener('change', refreshPreviewAndValidation);
    timeInput.addEventListener('input', refreshPreviewAndValidation);
    timeInput.addEventListener('change', refreshPreviewAndValidation);
    syncCheckbox.addEventListener('change', refreshPreviewAndValidation);

    cancelBtn.addEventListener('click', () => sheet.close());

    saveBtn.addEventListener('click', async () => {
      if (saving) return;
      refreshPreviewAndValidation();
      if (currentHasBlockingError) return;

      const targetDate = (dateInput.value || '').trim();
      const nextTime = (timeInput.value || '').trim() || null;
      const purposeKey = purposeSelect.value;
      const isSlotPurpose = getIsSlotPurpose(purposeKey);
      const wantSync = Boolean(isSlotPurpose && syncCheckbox.checked);
      const chosen = isSlotPurpose ? getSelectedCandidate() : null;

      const movingFromSource =
        Boolean(sourceBinding) &&
        (!isSlotPurpose ||
          targetDate !== sourceDate ||
          !chosen ||
          chosen.segmentId !== sourceBinding.segmentId ||
          chosen.slot !== sourceBinding.slot);

      const targetOccupiedByOther =
        Boolean(chosen?.existingPhotoId) && chosen.existingPhotoId !== liveMeta.id;

      if (targetOccupiedByOther) {
        const ok = await confirmReplaceSlotPhoto(
          chosen,
          targetDate,
          movingFromSource ? sourceBinding : null,
        );
        if (!ok || closed) return;
      } else if (movingFromSource) {
        const srcSlotLabel = sourceBinding.slot === 'in' ? '上班照' : '下班照';
        const ok = await openConfirmDialog({
          title: '确认移动或变更绑定？',
          message: `原 ${sourceDate} 第 ${sourceBinding.segmentIndex + 1} 段${srcSlotLabel}将解除绑定（可能显示缺照），但原日期工时不会修改。确认继续保存吗？`,
          confirmText: '确认保存',
          cancelText: '取消',
        });
        if (!ok || closed) return;
      }

      saving = true;
      saveBtn.disabled = true;
      try {
        await store.updatePhotoMetadata({
          photoId: liveMeta.id,
          workDate: targetDate,
          takenTime: nextTime,
          purpose: purposeKey,
          segmentId: chosen ? chosen.segmentId : null,
          slot: chosen ? chosen.slot : null,
          syncWorkTime: wantSync,
          expectedPhotoId: chosen ? (chosen.existingPhotoId ?? null) : undefined,
          allowReplace: targetOccupiedByOther,
          expectedSourceWorkDate: sourceDate,
          expectedSourcePurpose: liveMeta.purpose,
          expectedSourceBinding,
          nowMs: getLiveNowMs(store),
        });
        sheet.close();
        if (targetDate === workDate && wantSync) {
          syncDrawerFromLiveRecordAfterTimeSync();
        } else {
          syncSegmentPhotosFromStore();
        }
        selectedAttachPurpose = pickDefaultAttachPurpose();
        renderAttachPurposePills();
        renderSegmentEditors();
        await renderDayPhotos();
        renderSummaryAndRuleDetails();
        showToast(
          targetDate !== sourceDate ? `已移至 ${targetDate} 并保存` : '照片信息已更新',
          'success',
        );
      } catch (err) {
        setError(err?.message || '保存照片信息失败');
        showToast(err?.message || '保存照片信息失败', 'error');
      } finally {
        saving = false;
        saveBtn.disabled = currentHasBlockingError;
      }
    });

    reloadCandidateOptions(false);
    if (!currentTargetRecord && !isValidDateString(sourceDate)) {
      setError('源照片日期异常，请手动选择目标日期');
    }
  }

  let photoVersion = 0;
  async function renderDayPhotos() {
    const version = ++photoVersion;
    resetTarget();
    photoCard.append(source);
    revokeAllPhotoUrls();
    const dayPhotos = store.getState().photosByDate?.[workDate] || [];
    photoGridEl.innerHTML = '';

    photoCard.querySelector('[data-role=photo-count]').textContent = dayPhotos.length + ' 张';
    const slots = new Map();
    for (const [index, seg] of draftSegments.entries()) {
      const group = document.createElement('section');
      group.className = 'shift-photos';
      group.innerHTML = `<small>第 ${index+1} 段　${escapeHtml(seg.clockIn || '—')} – ${escapeHtml(seg.clockOut || '—')}</small>`;
      photoGridEl.append(group);
      for (const slot of ['in','out']) {
        const card = document.createElement('div');
        card.className = 'slot-card';
        const time = slot === 'in' ? seg.clockIn : seg.clockOut;
        const meta = dayPhotos.find(p => p.id === seg[slot+'PhotoId']);
        const state = seg[slot+'PhotoState'];
        const review = meta && (meta.needsReview || (meta.takenTime && time && meta.takenTime.slice(0,5) !== time));
        const status = meta ? (review ? '待核对' : '1 张') :
          state === 'cleaned' ? '已清理' : state === 'restored_no_photo' ? '未同步' : time ? '缺照' : '未打卡';
        card.innerHTML = `<header>${slot === 'in' ? '上班' : '下班'}<small class="${review || (!meta && time) ? 'warn' : ''}">${status}</small></header>
          <div class="slot-image"></div>
          <footer><small>${escapeHtml(time || '—')}</small><button>${meta ? '追加' : '补照'}</button></footer>`;
        card.querySelector('button').onclick = () => chooseSource(seg, slot, card);
        const tile = card.querySelector('.slot-image');
        if (meta) slots.set(meta.id, tile);
        else {
          tile.innerHTML = `<button>${icons.camera} 添加照片</button>`;
          tile.firstChild.onclick = () => chooseSource(seg, slot, card);
        }
        group.append(card);
      }
    }
    const extras = document.createElement('details');
    extras.className = 'extra-photos';
    extras.innerHTML = `<summary>其他照片<span>${dayPhotos.length - slots.size} 张</span></summary>
      <div class="extra-grid"></div><button class="extra-add">＋ 外勤、中途、补卡</button>`;
    extras.querySelector('button').onclick = e => chooseSource(null, null, e.currentTarget);
    photoGridEl.append(extras);
    for (const meta of dayPhotos) {
      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'photo-thumb';
      thumbWrap.style.cursor = 'pointer';
      thumbWrap.dataset.photoId = meta.id;

      const handle = await store.getPhotoBlobUrl(meta.id);
      if (closed || version !== photoVersion) {
        handle.revoke();
        return;
      }
      photoRevokers.push(handle.revoke);

      const purposeLabel = getPhotoPurposeLabel(meta.purpose);
      if (handle.missing || !handle.url) {
        thumbWrap.innerHTML = `
          <div class="photo-placeholder">
            <span>${escapeHtml(purposeLabel)}</span>
            <span>${handle.cleaned ? '已清理' : '不可用'}</span>
          </div>
          <button type="button" class="photo-purpose-btn" data-action="change-photo-purpose" data-testid="btn-change-photo-purpose" aria-label="修改照片类型">${escapeHtml(purposeLabel)} ▾</button>
          <button type="button" class="photo-delete-btn" data-action="delete-day-photo" data-testid="delete-day-photo" aria-label="删除照片">×</button>
        `;
      } else {
        thumbWrap.innerHTML = `
          <img src="${escapeHtml(handle.url)}" alt="${escapeHtml(purposeLabel)}" />
          <button type="button" class="photo-direct-save-btn" data-action="save-day-photo" data-testid="btn-save-day-photo" title="${escapeHtml(getPhotoSavePathLabel())}" aria-label="保存到相册">存相册</button>
          <button type="button" class="photo-purpose-btn" data-action="change-photo-purpose" data-testid="btn-change-photo-purpose" aria-label="修改照片类型">${escapeHtml(purposeLabel)}${meta.takenTime ? ` ${escapeHtml(meta.takenTime)}` : ''} ▾</button>
          <button type="button" class="photo-delete-btn" data-action="delete-day-photo" data-testid="delete-day-photo" aria-label="删除照片">×</button>
        `;
      }

      const directSaveBtn = thumbWrap.querySelector('[data-action="save-day-photo"]');
      if (directSaveBtn && handle.blob) {
        directSaveBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (directSaveBtn.disabled) return;
          directSaveBtn.disabled = true;
          try {
            const res = await savePhotoToDevice(handle.blob, {
              filename: buildWatermarkPhotoFilename({ workDate, timeStr: meta.takenTime || '' }),
              workDate,
              purpose: meta.purpose,
            });
            if (!closed && !res.cancelled && res.message) {
              showToast(res.message, res.ok ? 'success' : 'error', 3400);
            }
          } finally {
            directSaveBtn.disabled = false;
          }
        });
      }

      thumbWrap.querySelector('[data-action="change-photo-purpose"]').addEventListener('click', (ev) => {
        ev.stopPropagation();
        handleChangePhotoPurpose(meta);
      });

      // Direct corner × delete button on every thumbnail + refresh missing-photo indicator
      thumbWrap.querySelector('[data-action="delete-day-photo"]').addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const ok = await openConfirmDialog({
          title: '删除照片',
          message: '确定要删除这张照片吗？工时记录会保留。',
          confirmText: '确认删除',
          danger: true,
        });
        if (!ok) return;
        try {
          await store.deletePhoto(meta.id);
          syncSegmentPhotosFromStore();
          selectedAttachPurpose = pickDefaultAttachPurpose();
          renderAttachPurposePills();
          showToast('照片已删除', 'success');
          renderSegmentEditors();
          await renderDayPhotos();
          renderSummaryAndRuleDetails();
        } catch (err) {
          showToast(err?.message || '删除照片失败', 'error');
        }
      });

      thumbWrap.addEventListener('click', () => {
        openPhotoViewer({
          url: handle.url,
          blob: handle.blob || null,
          filename: buildWatermarkPhotoFilename({ workDate, timeStr: meta.takenTime || '' }),
          title: `${workDate} · ${purposeLabel}`,
          subtitle: [
            meta.takenTime ? `时间 ${meta.takenTime}` : '',
            meta.locationName ? `地点 ${meta.locationName}` : '',
            meta.byteSize ? formatBytes(meta.byteSize) : '',
          ]
            .filter(Boolean)
            .join(' · '),
          onEdit: () => openEditPhotoMetadataDialog(meta),
          onDelete: async () => {
            try {
              await store.deletePhoto(meta.id);
              syncSegmentPhotosFromStore();
              selectedAttachPurpose = pickDefaultAttachPurpose();
              renderAttachPurposePills();
              showToast('照片已删除', 'success');
              renderSegmentEditors();
              await renderDayPhotos();
              renderSummaryAndRuleDetails();
            } catch (err) {
              showToast(err?.message || '删除照片失败', 'error');
            }
          },
        });
      });

      thumbWrap.tabIndex = 0;
      thumbWrap.onkeydown = e => { if (e.target === thumbWrap && e.key === 'Enter') thumbWrap.click(); };
      (slots.get(meta.id) || extras.querySelector('.extra-grid')).append(thumbWrap);
    }
  }

  // Wire add-segment and status toggles
  addSegmentBtn.addEventListener('click', () => {
    draftNoWork = false;
    noWorkCheckbox.checked = false;
    draftSegments.push({
      id: `seg_${nextSegSeq++}`,
      clockIn: '',
      clockOut: '',
      inPhotoId: null,
      outPhotoId: null,
      inPhotoState: null,
      outPhotoState: null,
    });
    renderSegmentEditors();
    renderSummaryAndRuleDetails();
  });

  noWorkCheckbox.addEventListener('change', () => {
    draftNoWork = noWorkCheckbox.checked;
    if (draftNoWork) {
      draftSegments = draftSegments.map((seg, idx) =>
        idx === 0 ? { ...seg, clockOut: '' } : seg,
      ).slice(0, 1);
      draftManualMissing = false;
      renderSegmentEditors();
    }
    renderSummaryAndRuleDetails();
  });

  scheduledCheckbox.addEventListener('change', () => {
    draftScheduledWorkday = scheduledCheckbox.checked;
    renderSummaryAndRuleDetails();
  });

  workerInput.addEventListener('input', () => {
    draftWorkerName = workerInput.value;
    updateDayLiveWatermarkOverlay();
  });

  locationInput.addEventListener('input', () => {
    draftLocationName = locationInput.value;
    draftLocationSource = draftLocationName.trim() ? 'manual' : 'empty';
    updateDayLiveWatermarkOverlay();
  });

  noteInput.addEventListener('input', () => {
    draftNote = noteInput.value;
  });

  async function startDayCameraStream(requestedFacingMode = dayFacingMode) {
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast('当前环境不支持实时相机，可使用「相册追加原图」', 'info', 3600);
      return false;
    }
    stopDayCamera({ keepMounted: true });
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: requestedFacingMode },
          width: { ideal: 1920, min: 1280 },
          height: { ideal: 1080, min: 720 },
        },
        audio: false,
      });
    } catch (err) {
      if (
        err?.name === 'OverconstrainedError' ||
        err?.name === 'ConstraintNotSatisfiedError' ||
        requestedFacingMode !== 'environment'
      ) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: requestedFacingMode } },
            audio: false,
          });
        } catch {
          throw err;
        }
      } else {
        throw err;
      }
    }
    if (closed) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      return false;
    }
    dayMediaStream = stream;
    dayFacingMode = requestedFacingMode;
    dayVideoEl.classList.toggle('camera-video-mirrored', dayFacingMode === 'user');
    dayVideoEl.classList.toggle('camera-video-beauty', dayBeautyEnabled);
    dayVideoEl.srcObject = dayMediaStream;
    await dayVideoEl.play().catch(() => {});
    if (!dayCameraStageEl.parentNode) {
      document.body.appendChild(dayCameraStageEl);
    }
    updateDayLiveWatermarkOverlay();
    if (dayCameraTimerId === null) {
      dayCameraTimerId = window.setInterval(updateDayLiveWatermarkOverlay, 1000);
    }
    return true;
  }

  // Fullscreen live camera with ticking watermark overlay, flip camera, beauty toggle & live address for Day Detail attachments
  dayOpenCameraBtn.addEventListener('click', async () => {
    const latest = store.getState();
    const prePlan = resolveDayPhotoAttachPlan({
      purposeKey: selectedAttachPurpose,
      ...photoTarget,
      workDate,
      targetDate: workDate,
      liveRecord: latest.recordsByDate?.[workDate] || null,
      photosById: latest.photosById || {},
      draftSegments,
      draftNoWork,
    });
    if (prePlan.action === 'need_save_first') {
      await showNeedSaveFirstDialog(prePlan);
      return;
    }

    refreshDayLiveLocation();
    if (navigator.mediaDevices?.getUserMedia) {
      dayVideoEl.classList.toggle('camera-video-mirrored', dayFacingMode === 'user');
      dayVideoEl.classList.toggle('camera-video-beauty', dayBeautyEnabled);
      if (!dayCameraStageEl.parentNode) {
        document.body.appendChild(dayCameraStageEl);
      }
      updateDayLiveWatermarkOverlay();
    }
    try {
      await startDayCameraStream(dayFacingMode);
    } catch (err) {
      stopDayCamera();
      const errName = err?.name || '';
      const msg =
        errName === 'NotAllowedError' || errName === 'PermissionDeniedError'
          ? '相机权限已拒绝，请在浏览器设置开启权限，或使用「相册追加原图」'
          : errName === 'NotFoundError' || errName === 'DevicesNotFoundError'
            ? '未检测到可用摄像头，可使用「相册追加原图」'
            : '未能打开相机，可使用「相册追加原图」';
      showToast(msg, 'warning', 4000);
    }
  });

  dayFlipCameraBtn?.addEventListener('click', async () => {
    if (daySwitchingCamera) return;
    daySwitchingCamera = true;
    const prevMode = dayFacingMode;
    const nextMode = prevMode === 'environment' ? 'user' : 'environment';
    try {
      await startDayCameraStream(nextMode);
      showToast(nextMode === 'user' ? '已切换为前置镜头' : '已切换为后置镜头', 'info', 1800);
    } catch {
      try {
        await startDayCameraStream(prevMode);
      } catch {
        stopDayCamera();
      }
      showToast('未能切换镜头，当前设备可能仅支持单个摄像头', 'warning', 2800);
    } finally {
      daySwitchingCamera = false;
    }
  });

  dayToggleBeautyBtn?.addEventListener('click', () => {
    dayBeautyEnabled = !dayBeautyEnabled;
    dayVideoEl.classList.toggle('camera-video-beauty', dayBeautyEnabled);
    dayToggleBeautyBtn.classList.toggle('active', dayBeautyEnabled);
    dayToggleBeautyBtn.setAttribute('aria-pressed', dayBeautyEnabled ? 'true' : 'false');
    dayToggleBeautyBtn.textContent = dayBeautyEnabled ? '美颜：开' : '美颜：关';
  });

  dayRefreshLocBtn?.addEventListener('click', () => {
    refreshDayLiveLocation();
  });

  dayCloseCameraBtn.addEventListener('click', () => {
    stopDayCamera();
  });

  daySnapBtn.addEventListener('click', async () => {
    let cleanImg = null;
    let rendered = null;
    try {
      const mirrorFront = dayFacingMode === 'user';
      cleanImg = await captureVideoFrameAsCleanImage(dayVideoEl, {
        mirrorHorizontal: mirrorFront,
        beauty: dayBeautyEnabled,
      });
      stopDayCamera();
      if (closed) return;

      const nowTime = formatLocalTime(new Date(getDayCameraNowMs()));
      const attachTarget = await resolveInteractiveAttachTarget({
        purposeKey: selectedAttachPurpose,
        ...photoTarget,
        targetDate: workDate,
        recognizedTime: nowTime,
      });
      if (closed || !attachTarget) return;

      const isBind = attachTarget.kind === 'bind';
      const effectivePurpose = isBind
        ? attachTarget.slot === 'in'
          ? 'clock_in'
          : 'clock_out'
        : attachTarget.purpose;

      rendered = await renderWatermarkedPreview(cleanImg, {
        timeStr: nowTime,
        workDate,
        workerName: draftWorkerName.trim(),
        locationName: draftLocationName.trim(),
        purpose: effectivePurpose,
      });

      const photoPayload = {
        purpose: effectivePurpose,
        source: 'direct',
        blob: rendered.blob,
        mime: rendered.mime,
        ext: rendered.ext,
        byteSize: rendered.byteSize,
        width: rendered.width,
        height: rendered.height,
        contentHash: null,
        blobHash: rendered.blobHash || null,
        takenTime: nowTime,
        locationName: draftLocationName.trim(),
        workerName: draftWorkerName.trim(),
      };

      if (isBind) {
        await store.attachPhotoToSegmentSlot({
          workDate,
          segmentId: attachTarget.segmentId,
          slot: attachTarget.slot,
          expectedPhotoId: attachTarget.expectedPhotoId,
          allowReplace: attachTarget.allowReplace,
          photo: photoPayload,
        });
        syncSegmentPhotosFromStore();
        selectedAttachPurpose = pickDefaultAttachPurpose();
        renderAttachPurposePills();
        renderSegmentEditors();
      } else {
        await store.addAttachment({
          workDate,
          photo: photoPayload,
        });
      }
      const purposeLabel = getPhotoPurposeLabel(effectivePurpose);
      showToast(
        isBind
          ? `已补齐${attachTarget.slot === 'in' ? '上班照' : '下班照'}`
          : `已追加「${purposeLabel}」水印照`,
        'success',
      );
      await renderDayPhotos();
      renderSummaryAndRuleDetails();
      openPostCaptureShareSheet({
        blob: rendered.blob,
        workDate,
        timeStr: nowTime,
        purpose: effectivePurpose,
        locationName: draftLocationName.trim(),
        summaryText: `已保存「${purposeLabel}」水印照`,
      });
    } catch (err) {
      showToast(err?.message || '拍照保存失败', 'error');
    } finally {
      if (rendered?.previewUrl) {
        URL.revokeObjectURL(rendered.previewUrl);
      }
      cleanImg?.release?.();
    }
  });

  // Duplicate protection & offline recognition: Gallery photo upload in Day Detail
  attachGalleryInput.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    const purposeKey = selectedAttachPurpose;
    const target = photoTarget;
    dayLocSeq += 1;

    try {
      const rawHash = await computeBlobHash(file);
      if (closed) return;

      if (rawHash) {
        const dup =
          typeof store.findDuplicatePhotoFresh === 'function'
            ? await store.findDuplicatePhotoFresh({ contentHash: rawHash })
            : typeof store.findDuplicatePhoto === 'function'
              ? store.findDuplicatePhoto({ contentHash: rawHash })
              : null;
        if (closed) return;
        if (dup) {
          showToast(`该照片已导入过（${dup.workDate}），不能重复导入相同照片`, 'warning', 3800);
          return;
        }
      }

      const compressed = await compressGalleryPhoto(file);
      if (closed) return;

      renderDayPhotoParseBox(null, { parsing: true });
      const parsed = await parseSinglePhoto(file, {
        savedLocations: store.getState().locations || [],
        nowMs: getLiveNowMs(store),
      });
      if (closed) return;

      const recognizedTime =
        parsed.time && parseTimeToMinutes(parsed.time) !== null ? parsed.time : null;
      const recognizedDate =
        parsed.workDate && isValidDateString(parsed.workDate) ? parsed.workDate : null;

      const hasDateAnomaly = Boolean(parsed.dateAnomaly);
      const hasDateMismatch =
        parsed.dateConflictReason === 'ocr_exif_date_mismatch' ||
        parsed.dateConflictReason === 'multiple_ocr_dates' ||
        parsed.dateConflictReason === 'multiple_exif_dates';
      const anomalyMatchesOpenedDate =
        !hasDateMismatch &&
        hasDateAnomaly &&
        parsed.dateAnomaly.value === workDate &&
        (Array.isArray(parsed.dateCandidates) ? parsed.dateCandidates : []).every(
          (c) => c && c.value === workDate,
        );

      let targetDate = workDate;
      if ((hasDateAnomaly || hasDateMismatch) && !anomalyMatchesOpenedDate) {
        const candidates = Array.isArray(parsed.dateCandidates) ? parsed.dateCandidates : [];
        const choices = [
          {
            label: `仍保存到当前日期 ${workDate}`,
            value: `date:${workDate}`,
            primary: true,
            dataTestId: 'day-photo-save-current-date',
          },
        ];
        for (const c of candidates) {
          if (!c || c.isAnomaly || !isValidDateString(c.value) || c.value === workDate) continue;
          const srcLabel = formatCandidateSourcesLabel(c.sources, {
            isSecondary: Boolean(c.isSecondary),
          });
          choices.push({
            label: `保存到 ${c.value}（${srcLabel}）`,
            value: `date:${c.value}`,
            primary: false,
            dataTestId: 'day-photo-save-candidate-date',
          });
        }
        const detailDesc = hasDateAnomaly
          ? `识别到异常日期 ${parsed.dateAnomaly.value}${
              parsed.dateAnomaly.reason === 'future_date'
                ? '（未来年份）'
                : parsed.dateAnomaly.reason === 'too_old'
                  ? '（过旧年份）'
                  : ''
            }`
          : '识别日期异常/与照片时间不一致';
        const choice = await openChoiceDialog({
          title: hasDateAnomaly ? '照片识别日期异常，请核对' : '照片日期存在冲突，请核对',
          message: `${detailDesc}，当前查看日期为 ${workDate}。请核对后选择保存位置：`,
          choices,
          cancelText: '取消',
        });
        if (!choice || closed) {
          renderDayPhotoParseBox(null);
          return;
        }
        const picked = choice.startsWith('date:') ? choice.slice(5) : workDate;
        targetDate = isValidDateString(picked) ? picked : workDate;
      } else if (!hasDateAnomaly && !hasDateMismatch && recognizedDate && recognizedDate !== workDate) {
        const choice = await openChoiceDialog({
          title: '照片日期与当前日期不同',
          message: `识别到照片拍摄日期为 ${recognizedDate}${recognizedTime ? ` ${recognizedTime}` : ''}，当前查看日期为 ${workDate}。请选择保存位置：`,
          choices: [
            {
              label: `保存到识别日期 ${recognizedDate}`,
              value: 'recognized',
              primary: true,
              dataTestId: 'day-photo-save-recognized-date',
            },
            {
              label: `仍保存到当前日期 ${workDate}`,
              value: 'current',
              dataTestId: 'day-photo-save-current-date',
            },
          ],
          cancelText: '取消',
        });
        if (!choice || closed) {
          renderDayPhotoParseBox(null);
          return;
        }
        targetDate = choice === 'recognized' ? recognizedDate : workDate;
      }

      const effectiveLoc = parsed.locationName || draftLocationName.trim() || '';
      const attachTarget = await resolveInteractiveAttachTarget({
        purposeKey,
        ...(targetDate === workDate ? target : null),
        targetDate,
        recognizedTime,
      });
      if (closed || !attachTarget) {
        renderDayPhotoParseBox(null);
        return;
      }

      const isBind = attachTarget.kind === 'bind';
      const effectivePurpose = isBind
        ? attachTarget.slot === 'in'
          ? 'clock_in'
          : 'clock_out'
        : attachTarget.purpose;

      const photoPayload = {
        purpose: effectivePurpose,
        source: 'gallery',
        blob: compressed.blob,
        mime: compressed.mime,
        ext: compressed.ext,
        byteSize: compressed.byteSize,
        width: compressed.width,
        height: compressed.height,
        contentHash: rawHash,
        blobHash: compressed.blobHash || null,
        takenTime: recognizedTime,
        locationName: effectiveLoc,
        workerName: draftWorkerName.trim(),
      };

      if (isBind) {
        await store.attachPhotoToSegmentSlot({
          workDate: targetDate,
          segmentId: attachTarget.segmentId,
          slot: attachTarget.slot,
          expectedPhotoId: attachTarget.expectedPhotoId,
          allowReplace: attachTarget.allowReplace,
          photo: photoPayload,
        });
        if (targetDate === workDate) {
          syncSegmentPhotosFromStore();
          selectedAttachPurpose = pickDefaultAttachPurpose();
          renderAttachPurposePills();
        }
      } else {
        await store.addAttachment({
          workDate: targetDate,
          photo: photoPayload,
        });
      }

      if (targetDate === workDate) {
        if (!draftNoWork && recognizedTime && draftSegments[0]) {
          if (isBind) {
            const matchedSeg = draftSegments.find((s) => s.id === attachTarget.segmentId);
            if (matchedSeg && !(attachTarget.slot === 'in' ? matchedSeg.clockIn : matchedSeg.clockOut)) {
              applyRecognizedTimeToSegment(recognizedTime, {
                segmentId: attachTarget.segmentId,
                slot: attachTarget.slot,
              });
            }
          } else if (!draftSegments[0].clockIn) {
            applyRecognizedTimeToSegment(recognizedTime, { segmentId: draftSegments[0].id, slot: 'in' });
          } else if (!draftSegments[0].clockOut) {
            applyRecognizedTimeToSegment(recognizedTime, { segmentId: draftSegments[0].id, slot: 'out' });
          }
        }
        if (!draftLocationName.trim() && parsed.locationName) {
          draftLocationName = parsed.locationName;
          draftLocationSource = parsed.locationSource || 'manual';
          locationInput.value = parsed.locationName;
        }
      }

      renderDayPhotoParseBox(parsed, { savedToDate: targetDate });

      const purposeLabel = getPhotoPurposeLabel(effectivePurpose);
      showToast(
        targetDate !== workDate
          ? `已保存到 ${targetDate}${recognizedTime ? `（${recognizedTime}）` : ''}`
          : isBind
            ? `已补齐${attachTarget.slot === 'in' ? '上班照' : '下班照'}${recognizedTime ? `（${recognizedTime}）` : ''}`
            : recognizedTime
              ? `已追加「${purposeLabel}」原图（${recognizedTime}）`
              : `已追加「${purposeLabel}」原图`,
        recognizedTime || isBind ? 'success' : 'info',
        3200,
      );
      renderSegmentEditors();
      await renderDayPhotos();
      renderSummaryAndRuleDetails();
    } catch (err) {
      renderDayPhotoParseBox(null);
      showToast(err?.message || '追加相册原图失败', 'error');
    }
  });

  // Delete entire day record (2-step confirmation)
  deleteDayBtn.addEventListener('click', async () => {
    const ok = await openConfirmDialog({
      title: '删除整日记录',
      message: `确定永久删除 ${workDate} 的打卡记录和当日全部照片吗？此操作无法撤销。`,
      confirmText: '确认删除',
      danger: true,
    });
    if (!ok) return;

    try {
      await store.deleteDayRecord(workDate);
      showToast(`已删除 ${workDate} 的整日记录`, 'success');
      sheet.close();
    } catch (err) {
      showToast(err?.message || '删除失败', 'error');
    }
  });

  // Save edited day record (or rest-day note without creating a fake shift record)
  saveBtn.addEventListener('click', async () => {
    if (saving || store.getState().saving) return;

    for (let i = 0; i < draftSegments.length; i += 1) {
      const seg = draftSegments[i];
      if (seg.clockIn && parseTimeToMinutes(seg.clockIn) === null) {
        showToast(`第 ${i + 1} 段上班时间格式无效`, 'error');
        return;
      }
      if (seg.clockOut && parseTimeToMinutes(seg.clockOut) === null) {
        showToast(`第 ${i + 1} 段下班时间格式无效`, 'error');
        return;
      }
    }

    const cleanSegments = draftNoWork ? [] : getCleanDraftSegments();
    if (!draftNoWork && cleanSegments.length > 0) {
      const timelineCheck = resolveSegmentTimeline(cleanSegments);
      if (!timelineCheck.valid) {
        renderSummaryAndRuleDetails();
        detailOverlapErrorEl.scrollIntoView({ block: 'nearest' });
        return;
      }
    }

    const latestState = store.getState();
    const currentExisting = latestState.recordsByDate?.[workDate] || null;
    const existingDayNote = latestState.dayNotes?.[workDate] || '';
    const trimmedNote = draftNote.trim();

    // Rest-day / leave note on a date with zero shift record: save note ONLY (never fabricate a shift!)
    if (!currentExisting && cleanSegments.length === 0 && !draftNoWork) {
      if (trimmedNote.length > 0 || existingDayNote.length > 0) {
        saving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          await store.saveDayNote(workDate, trimmedNote);
          showToast(
            trimmedNote ? `已保存 ${workDate} 的休息日备注` : `已清空 ${workDate} 的备注`,
            'success',
          );
          sheet.close();
        } catch (err) {
          saving = false;
          saveBtn.disabled = false;
          saveBtn.textContent = '保存当日修改';
          showToast(err?.message || '保存备注失败', 'error');
        }
        return;
      }
      showToast('请填写上班/下班时间、勾选「当日调休」，或填写休息日备注', 'warning');
      return;
    }

    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';

    try {
      const trimmedLoc = draftLocationName.trim();
      const allClosed =
        cleanSegments.length > 0 &&
        cleanSegments.every(
          (s) => parseTimeToMinutes(s.clockIn) !== null && parseTimeToMinutes(s.clockOut) !== null,
        );
      await store.editDayRecord(workDate, {
        segments: cleanSegments,
        clockIn: cleanSegments[0]?.clockIn ?? null,
        clockOut: draftNoWork ? null : (cleanSegments[cleanSegments.length - 1]?.clockOut ?? null),
        noWork: draftNoWork,
        manualMissing: allClosed ? false : draftNoWork ? false : draftManualMissing,
        scheduledWorkday: draftScheduledWorkday,
        ruleSnapshot: draftRuleSnapshot,
        workerName: draftWorkerName.trim(),
        locationName: trimmedLoc,
        locationSource: trimmedLoc ? draftLocationSource : 'empty',
        note: trimmedNote,
      });
      if (!currentExisting?.segments?.some(s => s.deferredOut)) {
        showToast(`已保存 ${workDate} 的记录`, 'success');
      }
      sheet.close();
    } catch (err) {
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = '保存当日修改';
      showToast(err?.message || '保存失败', 'error');
    }
  });

  renderSegmentEditors();
  renderRuleEditors();
  renderAttachPurposePills();
  renderSummaryAndRuleDetails();
  if (showPhotos) {
    photoCard.open = true;
    requestAnimationFrame(() => photoCard.scrollIntoView({ block: 'start' }));
  }

  return sheet;
}

/**
 * Renders the Calendar Tab (日历) with month navigation, monthly summary, and 7-column Mon-Sun grid.
 */
export function renderCalendarTab(containerEl, store) {
  const state = store.getState();
  const nowMs = getLiveNowMs(store, state);
  const todayDate = formatLocalDate(new Date(nowMs));
  const records = state.records || [];
  const recordsByDate = state.recordsByDate || {};
  const photosById = state.photosById || {};
  const dayNotes = state.dayNotes || {};
  const dayOverrides = state.dayOverrides || {};

  if (calViewState.lastTodayDate !== todayDate) {
    const d = new Date(nowMs);
    calViewState.year = d.getFullYear();
    calViewState.month = d.getMonth() + 1;
    calViewState.selectedDate = todayDate;
    calViewState.lastTodayDate = todayDate;
  }

  const { year, month } = calViewState;
  const monthPrefix = getMonthPrefix(year, month);
  if (!calViewState.selectedDate.startsWith(monthPrefix)) {
    calViewState.selectedDate = todayDate.startsWith(monthPrefix) ? todayDate : `${monthPrefix}-01`;
  }
  const selected = calViewState.selectedDate;
  const monthRecords = records.filter((r) => r.workDate.startsWith(monthPrefix));
  const monthSummary = summarizeWorkRecords(monthRecords, nowMs);

  containerEl.innerHTML = '';

  // 1. Month Header
  const headerEl = document.createElement('section');
  headerEl.className = 'cal-header';
  headerEl.innerHTML = `
    <button class="cal-month-title" aria-label="返回本月" data-testid="cal-month-title">${year}<span>年</span>${pad2(month)}<span>月</span></button>
    <button class="glass-pill" data-action="go-today">今天</button>
    <button class="round-btn prev" data-action="prev-month" aria-label="上个月">${icons.next}</button>
    <button class="round-btn" data-action="next-month" aria-label="下个月">${icons.next}</button>`;

  const goPrevMonth = () => {
    if (calViewState.month === 1) {
      calViewState.year -= 1;
      calViewState.month = 12;
    } else {
      calViewState.month -= 1;
    }
    calViewState.lastSlideDir = 'prev';
    renderCalendarTab(containerEl, store);
  };

  const goNextMonth = () => {
    if (calViewState.month === 12) {
      calViewState.year += 1;
      calViewState.month = 1;
    } else {
      calViewState.month += 1;
    }
    calViewState.lastSlideDir = 'next';
    renderCalendarTab(containerEl, store);
  };

  headerEl.querySelector('[data-action="prev-month"]').addEventListener('click', goPrevMonth);
  headerEl.querySelector('[data-action="next-month"]').addEventListener('click', goNextMonth);

  const goToday = () => {
    calViewState.year = Number(todayDate.slice(0, 4));
    calViewState.month = Number(todayDate.slice(5, 7));
    calViewState.selectedDate = todayDate;
    calViewState.lastSlideDir = null;
    renderCalendarTab(containerEl, store);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  headerEl.querySelector('.cal-month-title').onclick = headerEl.querySelector('[data-action=go-today]').onclick = goToday;
  containerEl.appendChild(headerEl);

  const openReport = () => openMonthlyTimesheetSheet({ store, initialMonth: monthPrefix });
  const summaryEl = document.createElement('button');
  summaryEl.className = 'cal-summary';
  summaryEl.setAttribute('aria-label', '查看月度工时表');
  summaryEl.onclick = openReport;
  containerEl.append(summaryEl);
  let aboveStandard = 0;

  // 3 & 4. Swipeable Calendar Body (Mon-Sun Header + 7-Column Grid)
  const swipeArea = document.createElement('div');
  swipeArea.className = 'cal-swipe-area';
  swipeArea.dataset.testid = 'calendar-swipe-area';

  const weekdaysEl = document.createElement('div');
  weekdaysEl.className = 'cal-weekdays';
  weekdaysEl.innerHTML = WEEKDAYS_HEADER.map((w) => `<span>${w}</span>`).join('');
  swipeArea.appendChild(weekdaysEl);

  const slideDir = calViewState.lastSlideDir;
  calViewState.lastSlideDir = null;

  const gridEl = document.createElement('section');
  gridEl.className = [
    'cal-grid',
    slideDir === 'next' ? 'cal-slide-from-right' : slideDir === 'prev' ? 'cal-slide-from-left' : '',
  ]
    .filter(Boolean)
    .join(' ');
  gridEl.dataset.testid = 'calendar-grid';


  function selectCell(cell) {
    const previous = gridEl.querySelector('.selected');
    previous?.classList.remove('selected');
    previous?.setAttribute('aria-pressed', 'false');
    cell.classList.add('selected');
    cell.setAttribute('aria-pressed', 'true');
    calViewState.selectedDate = cell.dataset.date;
    renderSelection(cell.dataset.date);
  }

  const weekendWorkMode =
    state.settings?.weekendWorkMode === 'normal' ? 'normal' : 'overtime';
  const dates = buildCalendarDates(year, month);
  for (const dateStr of dates) {
    const isCurrentMonth = dateStr.startsWith(monthPrefix);
    const isToday = dateStr === todayDate;
    const isSelected = dateStr === calViewState.selectedDate;
    const dayNum = Number(dateStr.slice(8, 10));

    const record = recordsByDate[dateStr] || null;
    const isWknd = isWeekend(dateStr);
    const hasExplicitOverride =
      Object.prototype.hasOwnProperty.call(dayOverrides, dateStr) &&
      typeof dayOverrides[dateStr] === 'boolean';
    const weekendNormalWorkday =
      isWknd &&
      ((hasExplicitOverride && dayOverrides[dateStr] === true) ||
        (!hasExplicitOverride && weekendWorkMode === 'normal'));
    const scheduledWorkday = isScheduledWorkday(dateStr, dayOverrides) || weekendNormalWorkday;
    const display = getCalendarDayDisplay(record, {
      nowMs,
      scheduledWorkday,
      weekendNormalWorkday,
    });
    const cellBadge = display.status === RECORD_STATUS.NO_WORK ? '调' : display.badge;
    const badgeClass = BADGE_CLASS_BY_COLOR[display.color] || '';
    const photoSummary = record ? getRecordPhotoSummary(record, photosById) : null;
    const hasMissingPhoto = Boolean(photoSummary?.hasMissingPhoto);
    const rawCellNote = (record ? (record.note || '') : (dayNotes[dateStr] || '')).trim();

    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = [
      'cal-cell',
      isToday ? 'today' : '',
      isSelected ? 'selected' : '',
      !isCurrentMonth ? 'other-month' : '',
    ]
      .filter(Boolean)
      .join(' ');
    cell.dataset.date = dateStr;

    if (isCurrentMonth && display.status === RECORD_STATUS.COMPLETE) {
      const limit = record.ruleSnapshot?.regularLimitMinutes ?? DEFAULT_RULE_SNAPSHOT.regularLimitMinutes;
      aboveStandard += Math.max(0, display.minutes - limit);
    }
    cell.setAttribute('aria-pressed', String(isSelected));
    cell.setAttribute('aria-label', [dateStr, cellBadge, display.minutes ? formatDuration(display.minutes) : '', hasMissingPhoto ? '缺照' : '', rawCellNote]
      .filter(Boolean).join(' '));

    const hoursHtml =
      display.status === RECORD_STATUS.COMPLETE
        ? `<span class="cal-hours">${escapeHtml(formatDuration(display.minutes))}</span>`
        : display.status === RECORD_STATUS.ACTIVE
          ? `<span class="cal-hours">进行中</span>`
          : '';

    const markers = [
      hasMissingPhoto ? '<span class="cal-missing-photo" data-testid="cal-missing-photo" aria-hidden="true"></span>' : '',
      rawCellNote ? `<span class="cal-note-dot" data-testid="cal-note-dot" title="${escapeHtml(rawCellNote)}" aria-hidden="true"></span>` : '',
    ].join('');
    cell.innerHTML = `
      <span class="cal-day-num">${dayNum}</span>
      ${cellBadge && (hasExplicitOverride || [RECORD_STATUS.NO_WORK, RECORD_STATUS.MISSING].includes(display.status)) ? `<span class="cal-badge ${badgeClass}">${escapeHtml(cellBadge)}</span>` : ''}
      ${hoursHtml}
      ${markers ? `<span class="cal-markers">${markers}</span>` : ''}
    `;

    cell.onclick = event => {
      if (!isCurrentMonth || (ignoreClick && event.detail)) return;
      if (cell.classList.contains('selected')) openDayDetailDrawer(store, dateStr);
      else selectCell(cell);
    };
    gridEl.appendChild(cell);
  }

  // Leave quick swipes to month navigation and vertical scroll. Lock only after a hold.
  let gesture, ignoreClick = false;
  const hit = e => document.elementFromPoint(e.clientX, e.clientY)?.closest('.cal-cell');
  function track(e) {
    const cell = hit(e);
    if (!cell || !gridEl.contains(cell) || gesture.cell === cell) return;
    gesture.cell = cell;
    selectCell(cell);
  }
  function finish(cancelled) {
    clearTimeout(gesture.timer);
    if (gesture.drag) {
      gridEl.classList.remove('drag');
      if (cancelled) selectCell(gesture.original);
    }
    gesture = null;
  }
  swipeArea.oncontextmenu = e => e.preventDefault();
  swipeArea.onpointerdown = e => {
    if (gesture || !e.isPrimary || e.button) return;
    ignoreClick = false;
    const cell = hit(e);
    gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, original: gridEl.querySelector('.selected') };
    if (!cell) return;
    cell.setPointerCapture(e.pointerId);
    gesture.timer = setTimeout(() => {
      ignoreClick = gesture.drag = true;
      gridEl.classList.add('drag');
      track(e);
    }, 280);
  };
  swipeArea.onpointermove = e => {
    if (gesture?.id !== e.pointerId) return;
    if (gesture.drag) track(e);
    else if (Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 10) {
      clearTimeout(gesture.timer);
      ignoreClick = true;
    }
  };
  swipeArea.addEventListener('touchmove', e => {
    if (gesture?.drag && e.cancelable) e.preventDefault();
  }, { passive: false });
  swipeArea.onpointercancel = swipeArea.onlostpointercapture = e => {
    if (gesture?.id === e.pointerId) finish(true);
  };
  swipeArea.onpointerup = e => {
    if (gesture?.id !== e.pointerId) return;
    const dx = e.clientX - gesture.x;
    const swipe = !gesture.drag && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(e.clientY - gesture.y) * 1.5;
    if (gesture.drag) track(e);
    finish(false);
    if (swipe) (dx < 0 ? goNextMonth : goPrevMonth)();
  };

  swipeArea.appendChild(gridEl);
  containerEl.appendChild(swipeArea);
  summaryEl.innerHTML = `
    <span><small>总工时</small><b data-testid="cal-total-hours">${formatDuration(monthSummary.totalMinutes)}</b></span>
    <span><small>出勤天数</small><b>${monthSummary.completeDays}</b></span>
    <span><small>超标准时长</small><b>${formatDuration(aboveStandard)}</b></span>`;

  const days = document.createElement('section');
  days.className = 'selected-day';
  function renderSelection(selected) {
    const record = recordsByDate[selected];
    const segments = record ? getRecordSegments(record) : [];
    const status = getCalendarDayDisplay(record, { nowMs });
    const empty = status.status === RECORD_STATUS.NO_WORK ? '当日调休' : '暂无打卡记录';
    const missing = gridEl.querySelector('.selected .cal-missing-photo');
    const hours = status.status === RECORD_STATUS.COMPLETE ? formatDuration(status.minutes) : status.badge || '—';
    const values = [segments[0]?.clockIn, segments.at(-1)?.clockOut, hours];
    const detail = ['上班', '下班', '当日工时'].map((label,i) =>
      `<span><small>${label}</small><b>${escapeHtml(values[i] || '—')}</b></span>`).join('');
    days.innerHTML = `
      <div class="day-legend"><small>${gridEl.querySelector('.cal-missing-photo') ? '● 待核对' : ''}</small>
        <button data-testid="btn-open-timesheet">月度工时表 ${icons.next}</button></div>
      <div class="day-heading"><strong>${month} 月 ${Number(selected.slice(8))} 日<small>${formatChineseWeekday(selected,true)}</small></strong>
        <button data-action="edit"><svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5l5 5M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z"/></svg>编辑</button></div>
      <button class="day-lines" data-testid="day-summary">${segments.some(s => s.clockIn || s.clockOut) ? detail : `<small>${empty}</small>`}</button>
      <div class="day-options">
        <button data-action="edit-day">补录打卡</button>
        <button data-action="comp-off">调休</button>
        <button data-action="photos">${missing ? '核对照片' : '照片'}</button>
      </div>`;
    days.querySelector('[data-testid="btn-open-timesheet"]').onclick = openReport;
    days.querySelector('[data-action=edit]').onclick = days.querySelector('.day-lines').onclick =
      days.querySelector('[data-action=edit-day]').onclick = () => openDayDetailDrawer(store, selected);
    days.querySelector('[data-action=comp-off]').onclick = () => openCompOffFlow(store, { workDate: selected });
    days.querySelector('[data-action=photos]').onclick = () => openDayDetailDrawer(store, selected, true);
  }
  renderSelection(selected);
  containerEl.append(days);
}

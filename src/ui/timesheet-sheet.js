/**
 * In-app monthly timesheet preview drawer & high-res Canvas PNG renderer.
 * Uses only privacy-whitelisted data from `buildMonthlyTimesheetModel`.
 * Pre-generates PNG `File` objects upon render to preserve iOS Web Share user gesture context.
 */

import { formatLocalDate } from '../core/date.js';
import {
  TIMESHEET_LAYOUT,
  buildMonthlyTimesheetModel,
} from '../core/timesheet.js';
import {
  createPngShareFileSync,
  downloadPngBlob,
  ensurePngFilename,
  sharePngFiles,
} from '../core/media-share.js';
import { escapeHtml, openSheet, showToast } from './components.js';

const FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';

const PALETTE = Object.freeze({
  canvas: '#f7f5f0',
  card: '#ffffff',
  subtle: '#efece5',
  zebra: '#faf8f4',
  border: '#e5dfd5',
  borderStrong: '#d1c9bc',
  primary: '#0f5c4d',
  primarySoft: '#e8f3ef',
  primaryBorder: '#b7d8ce',
  ink: '#1c1917',
  inkSecondary: '#44403c',
  inkMuted: '#6e6861',
  red: '#c23b2b',
  redSoft: '#fdf2f0',
  redBorder: '#f5c7c0',
  amber: '#b45309',
  amberSoft: '#fef7ec',
  amberBorder: '#f4d09b',
  green: '#0f5c4d',
  greenSoft: '#e8f3ef',
  greenBorder: '#b7d8ce',
  indigo: '#314e7a',
  indigoSoft: '#eff4fa',
  indigoBorder: '#c3d4ec',
  rest: '#6e6861',
  restSoft: '#f1efe9',
  restBorder: '#e2ddd3',
});

const TONE_STYLES = Object.freeze({
  red: { fg: PALETTE.red, bg: PALETTE.redSoft, border: PALETTE.redBorder },
  amber: { fg: PALETTE.amber, bg: PALETTE.amberSoft, border: PALETTE.amberBorder },
  green: { fg: PALETTE.green, bg: PALETTE.greenSoft, border: PALETTE.greenBorder },
  indigo: { fg: PALETTE.indigo, bg: PALETTE.indigoSoft, border: PALETTE.indigoBorder },
  rest: { fg: PALETTE.rest, bg: PALETTE.restSoft, border: PALETTE.restBorder },
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

function shiftMonth(monthStr, delta) {
  const [yStr, mStr] = String(monthStr).split('-');
  let year = Number(yStr);
  let month = Number(mStr) + delta;
  if (month < 1) {
    year -= 1;
    month = 12;
  } else if (month > 12) {
    year += 1;
    month = 1;
  }
  return `${year}-${pad2(month)}`;
}

function getSafeNowMs(store) {
  const state = store?.getState?.();
  if (typeof store?.getNowMs === 'function') {
    const t = store.getNowMs();
    if (Number.isSafeInteger(t)) return t;
  }
  if (Number.isSafeInteger(state?.nowMs)) {
    return state.nowMs;
  }
  return Date.now();
}

function buildPageFilename(month, pageNumber) {
  const ym = String(month || '').replace(/[^0-9]/g, '').slice(0, 6) || 'month';
  return ensurePngFilename(`timesheet_${ym}_p${pageNumber}.png`);
}

function drawRoundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Draws text right-aligned with monospaced digit advance so numeric columns align
 * identically even on mobile Canvas engines ignoring CSS `tabular-nums`.
 */
function drawTabularRightText(ctx, text, rightX, centerY) {
  const str = String(text ?? '');
  if (!str) return;
  const digitWidth = ctx.measureText('0').width;
  const chars = Array.from(str);
  const widths = chars.map((ch) => (/^[0-9]$/.test(ch) ? digitWidth : ctx.measureText(ch).width));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);
  let cursorX = rightX - totalWidth;
  const prevAlign = ctx.textAlign;
  ctx.textAlign = 'left';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const w = widths[i];
    if (/^[0-9]$/.test(ch)) {
      const actual = ctx.measureText(ch).width;
      ctx.fillText(ch, cursorX + (w - actual) / 2, centerY);
    } else {
      ctx.fillText(ch, cursorX, centerY);
    }
    cursorX += w;
  }
  ctx.textAlign = prevAlign;
}

/**
 * Renders one paginated timesheet page to an offscreen HTMLCanvasElement.
 * Logical size: 750 x 1060 px; physical PNG size at default scale=2: 1500 x 2120 px.
 */
export function renderTimesheetPageToCanvas(
  model,
  page,
  { scale = TIMESHEET_LAYOUT.scale, layoutConfig = TIMESHEET_LAYOUT } = {},
) {
  const cfg = { ...TIMESHEET_LAYOUT, ...layoutConfig };
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(cfg.width * scale);
  canvas.height = Math.round(cfg.height * scale);

  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);

  const contentX = cfg.padX;
  const contentW = cfg.width - cfg.padX * 2;

  // Background paper
  ctx.fillStyle = PALETTE.canvas;
  ctx.fillRect(0, 0, cfg.width, cfg.height);

  // 1. Header card
  let y = cfg.padY;
  drawRoundRect(ctx, contentX, y, contentW, cfg.headerHeight, 14);
  ctx.fillStyle = PALETTE.card;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = PALETTE.border;
  ctx.stroke();

  // Accent bar on left of header
  ctx.fillStyle = PALETTE.primary;
  drawRoundRect(ctx, contentX + 18, y + 22, 6, cfg.headerHeight - 44, 3);
  ctx.fill();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = PALETTE.ink;
  ctx.font = `700 28px ${FONT_FAMILY}`;
  ctx.fillText('月度工时表', contentX + 38, y + 40);

  ctx.fillStyle = PALETTE.inkSecondary;
  ctx.font = `500 17px ${FONT_FAMILY}`;
  ctx.fillText(`姓名：${model.workerName}`, contentX + 38, y + 78);

  // Month badge on right
  ctx.textAlign = 'right';
  ctx.fillStyle = PALETTE.primary;
  ctx.font = `700 22px ${FONT_FAMILY}`;
  ctx.fillText(model.monthTitle, contentX + contentW - 22, y + 42);

  ctx.fillStyle = PALETTE.inkMuted;
  ctx.font = `500 14px ${FONT_FAMILY}`;
  ctx.fillText(`仅含出勤与工时汇总 · ${page.pageLabel}`, contentX + contentW - 22, y + 78);

  y += cfg.headerHeight + cfg.headerGap;

  // 2. Summary card (Page 1 only)
  if (page.showSummary) {
    drawRoundRect(ctx, contentX, y, contentW, cfg.summaryHeight, 12);
    ctx.fillStyle = PALETTE.primarySoft;
    ctx.fill();
    ctx.strokeStyle = PALETTE.primaryBorder;
    ctx.lineWidth = 1;
    ctx.stroke();

    const s = model.summary;
    const stats = [
      { label: '总工时', value: s.totalText },
      { label: '正班工时', value: s.regularText },
      { label: '加班工时', value: s.overtimeText },
      { label: '已结算天数', value: `${s.completeDays}天` },
    ];
    const colW = contentW / stats.length;
    ctx.textAlign = 'center';
    for (let i = 0; i < stats.length; i += 1) {
      const cx = contentX + colW * i + colW / 2;
      if (i > 0) {
        ctx.beginPath();
        ctx.moveTo(contentX + colW * i, y + 18);
        ctx.lineTo(contentX + colW * i, y + 70);
        ctx.strokeStyle = PALETTE.primaryBorder;
        ctx.stroke();
      }
      ctx.fillStyle = PALETTE.inkMuted;
      ctx.font = `500 13px ${FONT_FAMILY}`;
      ctx.fillText(stats[i].label, cx, y + 30);

      ctx.fillStyle = PALETTE.primary;
      ctx.font = `700 20px ${FONT_FAMILY}`;
      ctx.fillText(stats[i].value, cx, y + 58);
    }

    const noteParts = [`未结算/缺卡不计入总工时`];
    if (s.missingDays > 0) noteParts.push(`缺卡 ${s.missingDays} 天`);
    if (s.activeDays > 0) noteParts.push(`未结算 ${s.activeDays} 天`);
    if (s.noWorkDays > 0) noteParts.push(`调休/没活 ${s.noWorkDays} 天`);

    ctx.textAlign = 'left';
    ctx.fillStyle = PALETTE.inkSecondary;
    ctx.font = `400 13px ${FONT_FAMILY}`;
    ctx.fillText(noteParts.join(' · '), contentX + 18, y + cfg.summaryHeight - 18);

    y += cfg.summaryHeight + cfg.summaryGap;
  }

  // 3. Table container
  const rows = page.rows || [];
  const rowsTotalHeight = rows.reduce((sum, r) => sum + (r.rowHeight || cfg.rowHeight), 0);
  const tableHeight = cfg.tableHeaderHeight + rowsTotalHeight;

  drawRoundRect(ctx, contentX, y, contentW, tableHeight, 12);
  ctx.save();
  ctx.clip();

  ctx.fillStyle = PALETTE.card;
  ctx.fillRect(contentX, y, contentW, tableHeight);

  // Column x layout (sum = 678px)
  const cols = {
    dateX: contentX + 14,
    timeCenterX: contentX + 228,
    regularRightX: contentX + 436,
    overtimeRightX: contentX + 558,
    statusCenterX: contentX + contentW - 56,
  };

  // Table header
  ctx.fillStyle = PALETTE.subtle;
  ctx.fillRect(contentX, y, contentW, cfg.tableHeaderHeight);
  ctx.beginPath();
  ctx.moveTo(contentX, y + cfg.tableHeaderHeight);
  ctx.lineTo(contentX + contentW, y + cfg.tableHeaderHeight);
  ctx.strokeStyle = PALETTE.borderStrong;
  ctx.lineWidth = 1;
  ctx.stroke();

  const thMidY = y + cfg.tableHeaderHeight / 2;
  ctx.fillStyle = PALETTE.inkSecondary;
  ctx.font = `600 14px ${FONT_FAMILY}`;
  ctx.textAlign = 'left';
  ctx.fillText('日期', cols.dateX, thMidY);
  ctx.textAlign = 'center';
  ctx.fillText('上下班时间', cols.timeCenterX, thMidY);
  ctx.textAlign = 'right';
  ctx.fillText('正班', cols.regularRightX, thMidY);
  ctx.fillText('加班', cols.overtimeRightX, thMidY);
  ctx.textAlign = 'center';
  ctx.fillText('状态', cols.statusCenterX, thMidY);

  let ry = y + cfg.tableHeaderHeight;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const rh = row.rowHeight || cfg.rowHeight;
    if (i % 2 === 1) {
      ctx.fillStyle = PALETTE.zebra;
      ctx.fillRect(contentX, ry, contentW, rh);
    }

    const midY = ry + rh / 2;

    // Date & weekday
    ctx.textAlign = 'left';
    ctx.fillStyle = row.status === 'none' ? PALETTE.inkMuted : PALETTE.ink;
    ctx.font = `500 14px ${FONT_FAMILY}`;
    ctx.fillText(row.dateLabel, cols.dateX, midY);

    // Time lines (multi-segment stacked cleanly)
    const timeLines = Array.isArray(row.timeLines) && row.timeLines.length > 0 ? row.timeLines : ['—'];
    ctx.textAlign = 'center';
    ctx.fillStyle = row.status === 'none' ? PALETTE.inkMuted : PALETTE.inkSecondary;
    ctx.font = `500 14px ${FONT_FAMILY}`;
    if (timeLines.length === 1) {
      ctx.fillText(timeLines[0], cols.timeCenterX, midY);
    } else {
      const lineStep = cfg.multiSegLineHeight;
      const startLineY = midY - ((timeLines.length - 1) * lineStep) / 2;
      for (let t = 0; t < timeLines.length; t += 1) {
        ctx.fillText(timeLines[t], cols.timeCenterX, startLineY + t * lineStep);
      }
    }

    // Regular & overtime duration (Chinese hours/minutes, tabular right align)
    ctx.fillStyle = row.regularMinutes > 0 ? PALETTE.ink : PALETTE.inkMuted;
    ctx.font = `500 14px ${FONT_FAMILY}`;
    drawTabularRightText(ctx, row.regularText, cols.regularRightX, midY);

    ctx.fillStyle = row.overtimeMinutes > 0 ? PALETTE.amber : PALETTE.inkMuted;
    ctx.font = row.overtimeMinutes > 0 ? `600 14px ${FONT_FAMILY}` : `500 14px ${FONT_FAMILY}`;
    drawTabularRightText(ctx, row.overtimeText, cols.overtimeRightX, midY);

    // Status pill badge
    const tone = TONE_STYLES[row.statusTone] || TONE_STYLES.rest;
    const badgeW = row.statusLabel.length >= 4 ? 82 : 64;
    const badgeH = 24;
    drawRoundRect(
      ctx,
      cols.statusCenterX - badgeW / 2,
      midY - badgeH / 2,
      badgeW,
      badgeH,
      12,
    );
    ctx.fillStyle = tone.bg;
    ctx.fill();
    ctx.strokeStyle = tone.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = tone.fg;
    ctx.font = `600 12px ${FONT_FAMILY}`;
    ctx.fillText(row.statusLabel, cols.statusCenterX, midY + 0.5);

    // Row divider
    if (i < rows.length - 1) {
      ctx.beginPath();
      ctx.moveTo(contentX + 10, ry + rh);
      ctx.lineTo(contentX + contentW - 10, ry + rh);
      ctx.strokeStyle = PALETTE.border;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    ry += rh;
  }

  ctx.restore();
  drawRoundRect(ctx, contentX, y, contentW, tableHeight, 12);
  ctx.strokeStyle = PALETTE.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // 4. Footer anchored near bottom
  const footerY = cfg.height - cfg.padY - cfg.footerHeight;
  ctx.beginPath();
  ctx.moveTo(contentX, footerY);
  ctx.lineTo(contentX + contentW, footerY);
  ctx.strokeStyle = PALETTE.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = PALETTE.inkMuted;
  ctx.font = `400 12px ${FONT_FAMILY}`;
  ctx.fillText('口径与 CSV 一致 · 仅含已结算整数分钟工时 · 不含地址、GPS、照片及备注', contentX, footerY + 26);

  ctx.textAlign = 'right';
  ctx.fillStyle = PALETTE.inkSecondary;
  ctx.font = `600 13px ${FONT_FAMILY}`;
  ctx.fillText(page.pageLabel, contentX + contentW, footerY + 26);

  return canvas;
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
      return;
    }
    resolve(null);
  });
}

function buildRowsHtml(rows) {
  return rows
    .map((row) => {
      const timeHtml = (row.timeLines || ['—'])
        .map((line) => `<span class="ts-time-line">${escapeHtml(line)}</span>`)
        .join('');
      const toneClass = `ts-badge-${row.statusTone || 'rest'}`;
      return `
        <tr>
          <td class="ts-col-date">${escapeHtml(row.dateLabel)}</td>
          <td class="ts-col-time">${timeHtml}</td>
          <td class="ts-col-num${row.regularMinutes > 0 ? '' : ' is-empty'}">${escapeHtml(row.regularText)}</td>
          <td class="ts-col-num${row.overtimeMinutes > 0 ? ' is-overtime' : ' is-empty'}">${escapeHtml(row.overtimeText)}</td>
          <td class="ts-col-status"><span class="ts-badge ${toneClass}">${escapeHtml(row.statusLabel)}</span></td>
        </tr>
      `;
    })
    .join('');
}

/**
 * Opens the in-app Monthly Timesheet sheet with month navigation, clear table preview,
 * pre-rendered high-res PNG files (2x), and one-tap share/download actions.
 */
export function openMonthlyTimesheetSheet({ store, initialMonth } = {}) {
  const nowMs = getSafeNowMs(store);
  const defaultMonth =
    typeof initialMonth === 'string' && /^\d{4}-\d{2}$/.test(initialMonth)
      ? initialMonth
      : formatLocalDate(new Date(nowMs)).slice(0, 7);

  let currentMonth = defaultMonth;
  let currentPageIndex = 0;
  let renderVersion = 0;
  let currentModel = null;
  let preparedEntries = []; // [{ filename, blob, file }]
  let isGenerating = false;

  const bodyEl = document.createElement('div');
  bodyEl.className = 'ts-sheet-body';

  const footerEl = document.createElement('div');
  footerEl.className = 'ts-sheet-footer';
  footerEl.innerHTML = `
    <button type="button" class="btn btn-secondary ts-action-btn" data-action="download-png" data-testid="btn-ts-download">下载 PNG</button>
    <button type="button" class="btn btn-primary ts-action-btn" data-action="share-png" data-testid="btn-ts-share">分享高清 PNG</button>
  `;

  const downloadBtn = footerEl.querySelector('[data-action="download-png"]');
  const shareBtn = footerEl.querySelector('[data-action="share-png"]');

  const syncButtonsState = () => {
    const ready = preparedEntries.length > 0 && !isGenerating;
    downloadBtn.disabled = !ready;
    shareBtn.disabled = !ready;
    if (isGenerating) {
      shareBtn.textContent = '生成高清图中…';
    } else if (preparedEntries.length > 1) {
      shareBtn.textContent = `分享高清 PNG（${preparedEntries.length}页）`;
    } else {
      shareBtn.textContent = '分享高清 PNG';
    }
  };

  const pregeneratePngFiles = async (model, version) => {
    isGenerating = true;
    preparedEntries = [];
    syncButtonsState();

    const entries = [];
    try {
      for (let i = 0; i < model.pages.length; i += 1) {
        const page = model.pages[i];
        const canvas = renderTimesheetPageToCanvas(model, page, {
          scale: TIMESHEET_LAYOUT.scale,
        });
        const blob = await canvasToPngBlob(canvas);
        if (version !== renderVersion) return;
        if (blob) {
          const filename = buildPageFilename(model.month, page.pageNumber);
          const file = createPngShareFileSync(blob, filename);
          entries.push({ filename, blob, file });
        }
      }
    } catch {
      if (version === renderVersion) {
        showToast('生成高清 PNG 失败，请重试', 'error');
      }
    }

    if (version !== renderVersion) return;
    preparedEntries = entries;
    isGenerating = false;
    syncButtonsState();
  };

  const renderContent = (regeneratePng = true) => {
    const state = store?.getState?.() || {};
    const liveNowMs = getSafeNowMs(store);
    const model =
      !regeneratePng && currentModel
        ? currentModel
        : buildMonthlyTimesheetModel({
            records: state.records || [],
            month: currentMonth,
            workerName: state.settings?.workerName || '',
            nowMs: liveNowMs,
            dayOverrides: state.dayOverrides || {},
          });
    currentModel = model;
    if (currentPageIndex >= model.pages.length) {
      currentPageIndex = 0;
    }

    const activePage = model.pages[currentPageIndex] || model.pages[0];
    const { summary } = model;
    const hintParts = ['仅含已结算整数分钟工时，不含地址、GPS、照片及备注'];
    if (summary.missingDays > 0) hintParts.push(`缺卡 ${summary.missingDays} 天`);
    if (summary.activeDays > 0) hintParts.push(`未结算 ${summary.activeDays} 天`);
    if (summary.noWorkDays > 0) hintParts.push(`调休/没活 ${summary.noWorkDays} 天`);

    const pageTabsHtml =
      model.pages.length > 1
        ? `<div class="ts-page-tabs" role="tablist" aria-label="工时表分页">
            ${model.pages
              .map(
                (p, idx) =>
                  `<button type="button" class="ts-page-tab${idx === currentPageIndex ? ' is-active' : ''}" data-page-index="${idx}" role="tab" aria-selected="${idx === currentPageIndex ? 'true' : 'false'}">第 ${p.pageNumber} 页</button>`,
              )
              .join('')}
          </div>`
        : '';

    bodyEl.innerHTML = `
      <div class="ts-month-bar">
        <button type="button" class="btn btn-ghost btn-sm ts-month-btn" data-action="prev-month">‹ 上月</button>
        <div class="ts-month-center">
          <strong class="ts-month-title" data-testid="ts-month-title">${escapeHtml(model.monthTitle)}</strong>
          <span class="ts-month-meta">姓名：${escapeHtml(model.workerName)} · 共 ${model.pages.length} 页</span>
        </div>
        <button type="button" class="btn btn-ghost btn-sm ts-month-btn" data-action="next-month">下月 ›</button>
      </div>

      <div class="ts-summary-card">
        <div class="ts-summary-item">
          <span class="ts-summary-label">总工时</span>
          <strong class="ts-summary-value" data-testid="ts-total-duration">${escapeHtml(summary.totalText)}</strong>
        </div>
        <div class="ts-summary-item">
          <span class="ts-summary-label">正班</span>
          <strong class="ts-summary-value">${escapeHtml(summary.regularText)}</strong>
        </div>
        <div class="ts-summary-item">
          <span class="ts-summary-label">加班</span>
          <strong class="ts-summary-value">${escapeHtml(summary.overtimeText)}</strong>
        </div>
        <div class="ts-summary-item">
          <span class="ts-summary-label">已结算</span>
          <strong class="ts-summary-value">${summary.completeDays}天</strong>
        </div>
      </div>

      <div class="ts-privacy-note">${escapeHtml(hintParts.join(' · '))}</div>

      ${pageTabsHtml}

      <div class="ts-table-wrap">
        <table class="ts-table" aria-label="${escapeHtml(model.monthTitle)}月度工时明细">
          <thead>
            <tr>
              <th class="ts-col-date">日期</th>
              <th class="ts-col-time">上下班</th>
              <th class="ts-col-num">正班</th>
              <th class="ts-col-num">加班</th>
              <th class="ts-col-status">状态</th>
            </tr>
          </thead>
          <tbody>
            ${buildRowsHtml(activePage?.rows || [])}
          </tbody>
        </table>
      </div>
      <div class="ts-page-footer">${escapeHtml(activePage?.pageLabel || '第 1 / 1 页')} · 导出分辨率 1500×2120px（2x 高清 PNG）</div>
    `;

    bodyEl.querySelector('[data-action="prev-month"]').addEventListener('click', () => {
      currentMonth = shiftMonth(currentMonth, -1);
      currentPageIndex = 0;
      renderContent();
    });
    bodyEl.querySelector('[data-action="next-month"]').addEventListener('click', () => {
      currentMonth = shiftMonth(currentMonth, 1);
      currentPageIndex = 0;
      renderContent();
    });
    bodyEl.querySelectorAll('[data-page-index]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.pageIndex);
        if (Number.isInteger(idx) && idx !== currentPageIndex) {
          currentPageIndex = idx;
          renderContent(false);
        }
      });
    });

    if (regeneratePng) {
      renderVersion += 1;
      void pregeneratePngFiles(model, renderVersion);
    } else {
      syncButtonsState();
    }
  };

  // Synchronous trigger using pre-generated PNG Files to keep iOS user gesture intact
  shareBtn.addEventListener('click', async () => {
    if (preparedEntries.length === 0) {
      showToast('高清图片仍在生成中，请稍候', 'warning');
      return;
    }
    const files = preparedEntries.map((entry) => entry.file);
    const res = await sharePngFiles(files, { currentPageIndex });
    if (res.cancelled) {
      return;
    }
    if (res.ok) {
      showToast(res.message || '已调起系统分享', 'success');
    } else if (res.message) {
      showToast(res.message, 'error');
    }
  });

  downloadBtn.addEventListener('click', () => {
    if (preparedEntries.length === 0) {
      showToast('高清图片仍在生成中，请稍候', 'warning');
      return;
    }
    let okCount = 0;
    let lastMsg = '';
    for (let i = 0; i < preparedEntries.length; i += 1) {
      const entry = preparedEntries[i];
      const dl = downloadPngBlob({ blob: entry.blob, filename: entry.filename });
      if (dl.ok) {
        okCount += 1;
        lastMsg = dl.message;
      }
    }
    if (okCount === 0) {
      showToast('下载 PNG 失败，请稍后重试', 'error');
    } else if (okCount === 1) {
      showToast(lastMsg || '已下载 PNG 工时表', 'success');
    } else {
      showToast(`已开始下载 ${okCount} 张高清 PNG 工时表`, 'success');
    }
  });

  renderContent();

  return openSheet({
    title: '月度工时表',
    bodyEl,
    footerEl,
    onClose: () => {
      renderVersion += 1;
      preparedEntries = [];
      currentModel = null;
    },
  });
}

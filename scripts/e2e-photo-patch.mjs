import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');

// Read-only reuse of existing fixture helper for valid APP1 EXIF bytes
const { buildExifJpeg } = await import(
  pathToFileURL(path.join(PROJECT_ROOT, 'tests', 'fixtures', 'exif-jpeg.js')).href
);

const EXIT_CODE = Object.freeze({
  PASS: 0,
  BUSINESS_FAIL: 1,
  INFRA_ERROR: 2,
});

function isInsideOrEqual(parentPath, targetPath) {
  const rel = path.relative(path.resolve(parentPath), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictSubpath(parentPath, targetPath) {
  const rel = path.relative(path.resolve(parentPath), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveChromeBinary() {
  const envCandidates = [process.env.CHROME_PATH, process.env.CHROME_BIN].filter(Boolean);
  for (const candidate of envCandidates) {
    if (fs.existsSync(candidate)) {
      return path.resolve(candidate);
    }
    throw new Error(`环境变量指定的 Chrome 不存在: ${candidate}`);
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA;
    candidates.push(
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `未发现已安装的 Chrome，请通过 CHROME_PATH 或 CHROME_BIN 指定可执行文件路径。已检查: ${candidates.join(', ')}`,
  );
}

function createRunDirectories() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const baseRoot = process.env.E2E_OUTPUT_DIR
    ? path.resolve(process.env.E2E_OUTPUT_DIR)
    : path.join(os.tmpdir(), 'workhours-e2e-photo-patch');

  if (isInsideOrEqual(PROJECT_ROOT, baseRoot)) {
    throw new Error(`临时输出目录必须位于项目外部: ${baseRoot}`);
  }

  const runDir = path.join(baseRoot, `run-${stamp}-${process.pid}-${suffix}`);
  const photoDir = path.join(runDir, 'photos');
  const userDataDir = path.join(runDir, 'chrome-profile');
  const screenshotDir = path.join(runDir, 'screenshots');
  const reportPath = path.join(runDir, 'report.json');

  for (const dir of [runDir, photoDir, userDataDir, screenshotDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return { runDir, photoDir, userDataDir, screenshotDir, reportPath };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`等待本地服务超时: ${url} (${timeoutMs}ms)`);
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore cleanup errors on already-exited child process
  }
}

function safeRemoveOwnTempDir(runDir, targetDir) {
  if (!targetDir || !isStrictSubpath(runDir, targetDir)) return;
  if (isInsideOrEqual(PROJECT_ROOT, targetDir)) return;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 4) {
        console.warn(`[WARN] 未能完全清理临时目录 (${err?.code || err?.message}): ${targetDir}`);
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.pageExceptions = [];
    this.consoleErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          'Unknown Runtime.exceptionThrown';
        this.pageExceptions.push(desc);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(text);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, timeoutMs = 30000, label = 'condition') {
    const start = Date.now();
    let lastError = null;
    while (Date.now() - start < timeoutMs) {
      try {
        const ok = await this.evalJson(`return Boolean(await (${fnExpr}));`);
        if (ok) return;
        lastError = null;
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    const detail = lastError ? `；最后一次错误: ${lastError.message}` : '';
    throw new Error(`等待条件超时: ${label} (${timeoutMs}ms)${detail}`);
  }

  async setFileInput(selector, filePaths) {
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const found = await this.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (!found.nodeId) {
      throw new Error(`未找到文件上传控件: ${selector}`);
    }
    await this.send('DOM.setFileInputFiles', {
      nodeId: found.nodeId,
      files: filePaths,
    });
  }

  async captureScreenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

class ScenarioAssertionCollector {
  constructor(scenarioId) {
    this.scenarioId = scenarioId;
    this.passedCount = 0;
    this.failures = [];
  }

  check(assertionName, phase, fn) {
    try {
      fn();
      this.passedCount += 1;
    } catch (err) {
      if (err instanceof assert.AssertionError) {
        this.failures.push({
          scenarioId: this.scenarioId,
          assertionName,
          phase,
          expected: err.expected ?? null,
          actual: err.actual ?? null,
          message: err.message,
        });
        return;
      }
      throw err;
    }
  }

  equal(assertionName, phase, actual, expected, message) {
    this.check(assertionName, phase, () => assert.strictEqual(actual, expected, message));
  }

  deepEqual(assertionName, phase, actual, expected, message) {
    this.check(assertionName, phase, () => assert.deepStrictEqual(actual, expected, message));
  }

  ok(assertionName, phase, value, expectedDesc, actualValue, message) {
    this.check(assertionName, phase, () => {
      if (!value) {
        throw new assert.AssertionError({
          message: message || `${assertionName} 未满足`,
          actual: actualValue !== undefined ? actualValue : value,
          expected: expectedDesc,
          operator: 'ok',
        });
      }
    });
  }

  get hasFailures() {
    return this.failures.length > 0;
  }
}

function injectExifIntoRealJpeg(realJpegBytes, exifDateTimeStr) {
  const exifOnly = buildExifJpeg({ dateTimeOriginal: exifDateTimeStr });
  const app1Segment = exifOnly.subarray(2, exifOnly.length - 2);
  const out = new Uint8Array(2 + app1Segment.length + (realJpegBytes.length - 2));
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(app1Segment, 2);
  out.set(realJpegBytes.subarray(2), 2 + app1Segment.length);
  return out;
}

async function generateSyntheticPhoto(cdp, photoDir, { fileName, dateLine, timeLine, color, exifDateTime }) {
  const b64 = await cdp.evalJson(`
    const c = document.createElement('canvas');
    c.width = 480;
    c.height = 240;
    const ctx = c.getContext('2d');
    ctx.fillStyle = ${JSON.stringify(color)};
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(16, 145, 448, 82);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 28px monospace';
    ctx.fillText(${JSON.stringify(dateLine)}, 28, 180);
    ctx.fillText(${JSON.stringify(timeLine)}, 28, 215);
    const dataUrl = c.toDataURL('image/jpeg', 0.92);
    return dataUrl.split(',')[1];
  `);
  const rawBytes = new Uint8Array(Buffer.from(b64, 'base64'));
  const finalBytes = exifDateTime ? injectExifIntoRealJpeg(rawBytes, exifDateTime) : rawBytes;
  const fullPath = path.join(photoDir, fileName);
  fs.writeFileSync(fullPath, finalBytes);
  return fullPath;
}

async function getDbPhotoCount(cdp, workDate) {
  return cdp.evalJson(`
    const targetDate = ${JSON.stringify(workDate)};
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';
    return await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['photos'], 'readonly');
        const countReq = tx.objectStore('photos').index('by_workDate').count(targetDate);
        tx.oncomplete = () => {
          db.close();
          resolve(countReq.result || 0);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  `);
}

async function waitForDrawerPhotosStable(cdp, workDate, timeoutMs = 15000) {
  await cdp.waitFor(
    `(() => {
      const targetDate = ${JSON.stringify(workDate)};
      const regRaw = localStorage.getItem('wh_profiles_v1');
      const reg = regRaw ? JSON.parse(regRaw) : null;
      const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
      const dbName = active?.dbName || 'workhours_local_db';
      const grid = document.querySelector('[data-role="day-photo-grid"]');
      if (!grid) return Promise.resolve(false);
      return new Promise((resolve) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => resolve(false);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['photos'], 'readonly');
          const countReq = tx.objectStore('photos').index('by_workDate').count(targetDate);
          tx.oncomplete = () => {
            const dbCount = countReq.result || 0;
            db.close();
            const thumbs = Array.from(grid.querySelectorAll('.photo-thumb'));
            if (dbCount === 0) {
              resolve(thumbs.length === 0 && grid.querySelectorAll('.shift-photos .slot-card').length >= 2);
              return;
            }
            if (thumbs.length !== dbCount) {
              resolve(false);
              return;
            }
            const imgs = thumbs.map((t) => t.querySelector('img')).filter(Boolean);
            const allImagesMounted = imgs.length === thumbs.length && imgs.every((img) => Boolean(img.getAttribute('src')));
            resolve(allImagesMounted);
          };
          tx.onerror = () => {
            db.close();
            resolve(false);
          };
        };
      });
    })()`,
    timeoutMs,
    `抽屉照片缩略图渲染稳定 (${workDate})`,
  );
}

async function inspectDateSnapshot(cdp, workDate) {
  return cdp.evalJson(`
    const targetDate = ${JSON.stringify(workDate)};
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';

    const dbData = await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['records', 'photos', 'photo_blobs'], 'readonly');
        const recReq = tx.objectStore('records').get(targetDate);
        const photosReq = tx.objectStore('photos').index('by_workDate').getAll(targetDate);
        const blobsReq = tx.objectStore('photo_blobs').getAll();
        tx.oncomplete = () => {
          const rec = recReq.result || null;
          const photos = photosReq.result || [];
          const blobMap = new Map();
          for (const entry of blobsReq.result || []) {
            const key = entry?.id ?? entry?.photoId;
            if (key) blobMap.set(key, entry);
          }
          db.close();
          resolve({
            dbName,
            record: rec
              ? {
                  workDate: rec.workDate,
                  clockIn: rec.clockIn,
                  clockOut: rec.clockOut,
                  note: rec.note ?? '',
                  segments: (rec.segments || []).map((s) => ({
                    id: s.id,
                    clockIn: s.clockIn,
                    clockOut: s.clockOut,
                    inPhotoId: s.inPhotoId ?? null,
                    outPhotoId: s.outPhotoId ?? null,
                    inPhotoState: s.inPhotoState ?? null,
                    outPhotoState: s.outPhotoState ?? null,
                  })),
                }
              : null,
            photos: photos
              .map((p) => {
                const entry = blobMap.get(p.id) || null;
                const rawBlob = entry?.blob || null;
                const blobByteSize = rawBlob ? Number(rawBlob.size || 0) : 0;
                const hasBlob = Boolean(entry);
                const blobValid = Boolean(rawBlob && blobByteSize > 0);
                return {
                  id: p.id,
                  workDate: p.workDate,
                  purpose: p.purpose,
                  takenTime: p.takenTime ?? null,
                  source: p.source ?? null,
                  hasBlob,
                  blobValid,
                  blobByteSize,
                };
              })
              .sort((a, b) => a.id.localeCompare(b.id)),
          });
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });

    // Reverse binding scan (derived by script, NOT a raw IndexedDB field)
    const slotListByPhotoId = new Map();
    const recordSeg = (photoId, label) => {
      if (!photoId) return;
      const list = slotListByPhotoId.get(photoId) || [];
      list.push(label);
      slotListByPhotoId.set(photoId, list);
    };
    for (const seg of dbData.record?.segments || []) {
      recordSeg(seg.inPhotoId, seg.id + ':in');
      recordSeg(seg.outPhotoId, seg.id + ':out');
    }

    const photoBindings = dbData.photos.map((p) => {
      const boundSlots = slotListByPhotoId.get(p.id) || [];
      return {
        photoId: p.id,
        purpose: p.purpose,
        takenTime: p.takenTime,
        boundSlots,
      };
    });
    const multiBoundPhotoIds = [];
    for (const [pid, slots] of slotListByPhotoId.entries()) {
      if (slots.length > 1) multiBoundPhotoIds.push(pid);
    }
    const unboundClockPhotoIds = photoBindings
      .filter((b) => (b.purpose === 'clock_in' || b.purpose === 'clock_out') && b.boundSlots.length === 0)
      .map((b) => b.photoId);

    const hasMissingPhoto = Boolean(
      dbData.record &&
        (dbData.record.segments || []).some(
          (s) =>
            (s.clockIn && s.inPhotoState === 'missing_photo') ||
            (s.clockOut && s.outPhotoState === 'missing_photo'),
        ),
    );

    const calCell = document.querySelector('.cal-cell[data-date="' + targetDate + '"]');
    const calHasMissingPhotoBadge = Boolean(calCell?.querySelector('[data-testid="cal-missing-photo"]'));
    const sheet = document.querySelector('.sheet');
    const drawerSlotBadges = sheet
      ? Array.from(sheet.querySelectorAll('.photo-slot-badge')).map((el) => ({
          testId: el.dataset.testid || null,
          text: el.textContent.trim(),
        }))
      : null;
    const thumbs = sheet ? Array.from(sheet.querySelectorAll('[data-role="day-photo-grid"] .photo-thumb')) : null;
    const drawerThumbCount = thumbs ? thumbs.length : null;
    const drawerPhotoIds = thumbs ? thumbs.map((t) => t.dataset.photoId || null) : null;
    const drawerPhotoLabels = sheet
      ? Array.from(sheet.querySelectorAll('[data-role="day-photo-grid"] [data-action="change-photo-purpose"]')).map(
          (el) => el.textContent.trim(),
        )
      : null;
    const parseBoxText = sheet?.querySelector('[data-role="day-photo-parse-box"]')?.textContent?.trim() || null;
    const toastEl = document.querySelector('[data-testid="app-toast"]');

    return {
      workDate: targetDate,
      raw: {
        dbName: dbData.dbName,
        record: dbData.record,
        photos: dbData.photos,
      },
      derived: {
        _note: '脚本反向计算与派生值，非 IndexedDB 原始字段',
        hasMissingPhoto,
        photoBindings,
        multiBoundPhotoIds,
        unboundClockPhotoIds,
      },
      ui: {
        calHasMissingPhotoBadge,
        drawerOpen: Boolean(sheet),
        drawerSlotBadges,
        drawerThumbCount,
        drawerPhotoIds,
        drawerPhotoLabels,
        parseBoxText,
        toastText: toastEl ? toastEl.textContent.trim() : null,
        toastClass: toastEl ? toastEl.className : null,
      },
    };
  `);
}

async function openDrawer(cdp, dateStr) {
  await cdp.evalJson(`
    const cell = document.querySelector('.cal-cell[data-date=${JSON.stringify(dateStr)}]');
    if (!cell) throw new Error('未找到日历单元格: ' + ${JSON.stringify(dateStr)});
    if (!cell.classList.contains('selected')) cell.click();
    cell.click();
  `);
  await cdp.waitFor(`document.querySelector('[data-testid="detail-save-btn"]')`, 10000, `打开抽屉 ${dateStr}`);
  await waitForDrawerPhotosStable(cdp, dateStr);
}

async function closeDrawer(cdp) {
  await cdp.evalJson(`
    const btn = document.querySelector('.sheet .sheet-close-btn');
    if (btn) btn.click();
  `);
  await cdp.waitFor(`!document.querySelector('.sheet')`, 10000, '关闭抽屉');
}

async function setInputVal(cdp, selector, value) {
  await cdp.evalJson(`
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('未找到输入框: ' + ${JSON.stringify(selector)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  `);
}

async function selectAttachPurpose(cdp, labelText) {
  await cdp.evalJson(`
    const pills = Array.from(document.querySelectorAll('[data-role="attach-purpose-pills"] button'));
    const btn = pills.find((b) => b.textContent.trim() === ${JSON.stringify(labelText)});
    if (!btn) throw new Error('未找到补照/追加用途按钮: ' + ${JSON.stringify(labelText)});
    btn.click();
  `);
  await cdp.waitFor(
    `Array.from(document.querySelectorAll('[data-role="attach-purpose-pills"] button')).some((b) => b.textContent.trim() === ${JSON.stringify(labelText)} && b.classList.contains('active'))`,
    5000,
    `选中用途 ${labelText}`,
  );
}

async function readActiveModal(cdp) {
  return cdp.evalJson(`
    const modal = document.querySelector('.modal[role="dialog"]');
    if (!modal) return null;
    return {
      title: modal.querySelector('h3')?.textContent?.trim() || '',
      message: modal.querySelector('p')?.textContent?.trim() || '',
      buttons: Array.from(modal.querySelectorAll('button')).map((b) => ({
        text: b.textContent.trim(),
        action: b.dataset.action || null,
        testId: b.dataset.testid || null,
      })),
    };
  `);
}

async function clickModalButton(cdp, { testId = null, action = null, text = null } = {}) {
  const clicked = await cdp.evalJson(`
    const modal = document.querySelector('.modal[role="dialog"]');
    if (!modal) return false;
    let btn = null;
    if (${JSON.stringify(testId)}) {
      btn = modal.querySelector('[data-testid="' + ${JSON.stringify(testId)} + '"]');
    } else if (${JSON.stringify(action)}) {
      btn = modal.querySelector('[data-action="' + ${JSON.stringify(action)} + '"]');
    } else if (${JSON.stringify(text)}) {
      btn = Array.from(modal.querySelectorAll('button')).find((b) => b.textContent.trim() === ${JSON.stringify(text)});
    }
    if (!btn) return false;
    btn.click();
    return true;
  `);
  if (!clicked) {
    throw new Error(`未找到弹窗按钮: ${JSON.stringify({ testId, action, text })}`);
  }
}

async function waitForModalOrDbAdded(cdp, targetDate, beforeDbCount, beforeToastText, fileName, timeoutMs) {
  return cdp.evalJson(`
    const start = Date.now();
    const timeoutMs = ${timeoutMs};
    const targetDate = ${JSON.stringify(targetDate)};
    const beforeCount = ${beforeDbCount};
    const prevToastText = ${JSON.stringify(beforeToastText || '')};
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';

    const readCount = () => new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => resolve(beforeCount);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['photos'], 'readonly');
        const cReq = tx.objectStore('photos').index('by_workDate').count(targetDate);
        tx.oncomplete = () => { db.close(); resolve(cReq.result || 0); };
        tx.onerror = () => { db.close(); resolve(beforeCount); };
      };
    });

    while (Date.now() - start < timeoutMs) {
      const modal = document.querySelector('.modal[role="dialog"]');
      if (modal) {
        return {
          kind: 'modal',
          modal: {
            title: modal.querySelector('h3')?.textContent?.trim() || '',
            message: modal.querySelector('p')?.textContent?.trim() || '',
            buttons: Array.from(modal.querySelectorAll('button')).map((b) => ({
              text: b.textContent.trim(),
              action: b.dataset.action || null,
              testId: b.dataset.testid || null,
            })),
          },
        };
      }
      const parseText = document.querySelector('[data-role="day-photo-parse-box"]')?.textContent || '';
      const parsing = parseText.includes('正在识别照片');
      if (!parsing) {
        const count = await readCount();
        if (count > beforeCount) {
          return { kind: 'db_added', count };
        }
        const toastEl = document.querySelector('[data-testid="app-toast"]');
        const toastText = toastEl ? toastEl.textContent.trim() : '';
        const toastClass = toastEl ? toastEl.className : '';
        if (
          toastText &&
          toastText !== prevToastText &&
          (toastClass.includes('toast-warning') || toastClass.includes('toast-error'))
        ) {
          return { kind: 'toast_block', toastText, toastClass };
        }
      }
      await new Promise((r) => setTimeout(r, 90));
    }
    throw new Error('等待照片上传结果超时: ' + ${JSON.stringify(fileName)});
  `);
}

async function uploadPhoto(
  cdp,
  workDate,
  filePath,
  {
    inputSelector = '[data-testid="day-attach-gallery-input"]',
    targetDate = workDate,
    expectCrossDateModal = false,
    cancelModalIfShown = false,
    modalClick = null,
    timeoutMs = 45000,
  } = {},
) {
  const beforeDbCount = await getDbPhotoCount(cdp, targetDate);
  const beforeToast = await cdp.evalJson(`
    const el = document.querySelector('[data-testid="app-toast"]');
    return el ? { text: el.textContent.trim(), cls: el.className } : null;
  `);

  await cdp.setFileInput(inputSelector, [filePath]);

  let crossModal = null;
  if (expectCrossDateModal) {
    await cdp.waitFor(
      `document.querySelector('[data-testid="day-photo-save-recognized-date"]')`,
      timeoutMs,
      `跨日期保存确认弹窗 (${path.basename(filePath)})`,
    );
    crossModal = await readActiveModal(cdp);
    await clickModalButton(cdp, { testId: 'day-photo-save-recognized-date' });
    await cdp.waitFor(
      `!document.querySelector('[data-testid="day-photo-save-recognized-date"]')`,
      10000,
      '跨日期确认弹窗关闭',
    );
  }

  const outcome = await waitForModalOrDbAdded(
    cdp,
    targetDate,
    beforeDbCount,
    beforeToast?.text || '',
    path.basename(filePath),
    timeoutMs,
  );

  let modalDetected = crossModal && !expectCrossDateModal ? crossModal : null;
  let followUpModal = null;
  let toastDetected = null;

  if (outcome.kind === 'modal') {
    modalDetected = outcome.modal;
    followUpModal = outcome.modal;
    if (modalClick) {
      await clickModalButton(cdp, modalClick);
      const isCancel = modalClick.action === 'cancel' || modalClick.text === '取消' || modalClick.testId === 'day-photo-need-save-ack';
      await cdp.waitFor(`!document.querySelector('.modal[role="dialog"]')`, 8000, '弹窗关闭');
      if (!isCancel) {
        await cdp.waitFor(
          `!(document.querySelector('[data-role="day-photo-parse-box"]')?.textContent || '').includes('正在识别照片')`,
          15000,
          '照片识别与写入完成',
        );
        await cdp.waitFor(
          `(() => {
            const regRaw = localStorage.getItem('wh_profiles_v1');
            const reg = regRaw ? JSON.parse(regRaw) : null;
            const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
            const dbName = active?.dbName || 'workhours_local_db';
            return new Promise((resolve) => {
              const req = indexedDB.open(dbName);
              req.onerror = () => resolve(false);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction(['photos'], 'readonly');
                const cReq = tx.objectStore('photos').index('by_workDate').count(${JSON.stringify(targetDate)});
                tx.oncomplete = () => { db.close(); resolve((cReq.result || 0) > ${beforeDbCount}); };
                tx.onerror = () => { db.close(); resolve(false); };
              };
            });
          })()`,
          15000,
          `目标日落库 (${targetDate})`,
        );
        await waitForDrawerPhotosStable(cdp, workDate);
      }
    } else if (cancelModalIfShown) {
      const ackBtn = outcome.modal.buttons.find((b) => b.testId === 'day-photo-need-save-ack');
      if (ackBtn) {
        await clickModalButton(cdp, { testId: 'day-photo-need-save-ack' });
      } else if (outcome.modal.buttons.some((b) => b.action === 'cancel')) {
        await clickModalButton(cdp, { action: 'cancel' });
      } else {
        await clickModalButton(cdp, { text: '取消' });
      }
      await cdp.waitFor(`!document.querySelector('.modal[role="dialog"]')`, 5000, '关闭确认弹窗');
    }
  } else if (outcome.kind === 'toast_block') {
    toastDetected = { text: outcome.toastText, cls: outcome.toastClass };
  } else if (outcome.kind === 'db_added') {
    await waitForDrawerPhotosStable(cdp, workDate);
  }

  return { crossModal, modalDetected, followUpModal, toastDetected, outcomeKind: outcome.kind };
}

async function getTotalBlobCount(cdp) {
  return cdp.evalJson(`
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';
    return await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['photo_blobs'], 'readonly');
        const cReq = tx.objectStore('photo_blobs').count();
        tx.oncomplete = () => { db.close(); resolve(cReq.result || 0); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  `);
}

async function getPhotoRecordById(cdp, photoId) {
  return cdp.evalJson(`
    const pid = ${JSON.stringify(photoId)};
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';
    return await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['photos'], 'readonly');
        const gReq = tx.objectStore('photos').get(pid);
        tx.oncomplete = () => { db.close(); resolve(gReq.result || null); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  `);
}

async function waitForNextModalOrPurposeChange(cdp, photoId, targetPurpose, timeoutMs = 10000) {
  return cdp.evalJson(`
    const start = Date.now();
    const pid = ${JSON.stringify(photoId)};
    const nextPurpose = ${JSON.stringify(targetPurpose)};
    const regRaw = localStorage.getItem('wh_profiles_v1');
    const reg = regRaw ? JSON.parse(regRaw) : null;
    const active = reg?.profiles?.find((p) => p.id === reg.activeId) || null;
    const dbName = active?.dbName || 'workhours_local_db';

    const readPurpose = () => new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['photos'], 'readonly');
        const gReq = tx.objectStore('photos').get(pid);
        tx.oncomplete = () => { db.close(); resolve(gReq.result?.purpose || null); };
        tx.onerror = () => { db.close(); resolve(null); };
      };
    });

    while (Date.now() - start < ${timeoutMs}) {
      const modal = document.querySelector('.modal[role="dialog"]');
      if (modal) {
        const title = modal.querySelector('h3')?.textContent?.trim() || '';
        if (title !== '修改照片类型') {
          return {
            kind: 'modal',
            modal: {
              title,
              message: modal.querySelector('p')?.textContent?.trim() || '',
              buttons: Array.from(modal.querySelectorAll('button')).map((b) => ({
                text: b.textContent.trim(),
                action: b.dataset.action || null,
                testId: b.dataset.testid || null,
              })),
            },
          };
        }
      } else {
        const cur = await readPurpose();
        if (cur === nextPurpose) {
          return { kind: 'updated', purpose: cur };
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return { kind: 'timeout', purpose: await readPurpose() };
  `);
}

/**
 * Clicks a photo thumbnail's purpose button, chooses targetPurposeKey, and drives any
 * subsequent modal steps (each step: { testId?, action?, text? }).
 */
async function changePhotoPurposeViaUi(cdp, workDate, photoId, targetPurposeKey, { modalSteps = [] } = {}) {
  await cdp.evalJson(`
    const btn = document.querySelector('[data-photo-id=' + ${JSON.stringify(photoId)} + '] [data-action="change-photo-purpose"]');
    if (!btn) throw new Error('未找到修改照片用途按钮: ' + ${JSON.stringify(photoId)});
    btn.click();
  `);
  await cdp.waitFor(
    `document.querySelector('[data-testid="choose-photo-purpose-${targetPurposeKey}"]')`,
    8000,
    '修改照片类型弹窗',
  );
  await clickModalButton(cdp, { testId: `choose-photo-purpose-${targetPurposeKey}` });

  const modals = [];
  let lastOutcome = null;
  for (let i = 0; i < modalSteps.length; i += 1) {
    const step = modalSteps[i];
    const next = await waitForNextModalOrPurposeChange(cdp, photoId, targetPurposeKey, 10000);
    lastOutcome = next;
    if (next.kind !== 'modal') {
      throw new Error(`预期弹出第 ${i + 1} 个确认/选择弹窗，实际为 ${JSON.stringify(next)}`);
    }
    modals.push(next.modal);
    const prevTitle = next.modal.title;
    const prevMsg = next.modal.message;
    await clickModalButton(cdp, step);
    await cdp.waitFor(
      `(() => {
        const m = document.querySelector('.modal[role="dialog"]');
        if (!m) return true;
        const t = m.querySelector('h3')?.textContent?.trim() || '';
        const p = m.querySelector('p')?.textContent?.trim() || '';
        return t !== ${JSON.stringify(prevTitle)} || p !== ${JSON.stringify(prevMsg)};
      })()`,
      8000,
      `弹窗步骤 ${i + 1} 完成`,
    );
  }

  const finalOutcome = await cdp.evalJson(`
    const start = Date.now();
    const pid = ${JSON.stringify(photoId)};
    const isModalOpen = () => Boolean(document.querySelector('.modal[role="dialog"]'));
    while (Date.now() - start < 2000) {
      if (!isModalOpen()) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return {
      modalOpen: isModalOpen(),
      toastText: document.querySelector('[data-testid="app-toast"]')?.textContent?.trim() || null,
    };
  `);
  await waitForDrawerPhotosStable(cdp, workDate);
  return { modals, lastOutcome, finalOutcome };
}

async function clickSaveDay(cdp) {
  await cdp.evalJson(`
    const btn = document.querySelector('[data-testid="detail-save-btn"]');
    if (!btn) throw new Error('未找到保存当日修改按钮');
    btn.click();
  `);
  await cdp.waitFor(
    `!document.querySelector('.sheet') && !window.__workhoursApp?.getState?.().saving`,
    15000,
    '保存并关闭抽屉',
  );
}

async function reloadAndGoCalendar(cdp) {
  const timeOrigin = await cdp.evalJson('performance.timeOrigin');
  await cdp.send('Page.reload', { ignoreCache: false });
  await cdp.waitFor(
    `performance.timeOrigin !== ${timeOrigin} && document.querySelector('[data-testid="tab-calendar"]') && window.__workhoursApp?.getState?.().initialized === true && !window.__workhoursApp?.getState?.().loading`,
    15000,
    '页面刷新及数据库初始化完成',
  );
  await cdp.evalJson(`document.querySelector('[data-testid="tab-calendar"]').click();`);
  await cdp.waitFor(`document.querySelector('.app-shell > .page-content [data-testid="calendar-grid"]')`, 15000, '日历页渲染完成');
}

function getPhotoById(snapshot, photoId) {
  return snapshot.raw.photos.find((p) => p.id === photoId) || null;
}

function getBindingById(snapshot, photoId) {
  return snapshot.derived.photoBindings.find((b) => b.photoId === photoId) || null;
}

function getSegmentById(snapshot, segId) {
  return snapshot.raw.record?.segments?.find((s) => s.id === segId) || null;
}

function checkNoMultiBind(ac, phase, snapshot) {
  ac.deepEqual(
    '不得存在一图多绑',
    phase,
    snapshot.derived.multiBoundPhotoIds,
    [],
    `同一张照片被关联到多个有效槽位: ${JSON.stringify(snapshot.derived.multiBoundPhotoIds)}`,
  );
}

function checkValidBlobs(ac, phase, snapshot) {
  const invalid = snapshot.raw.photos
    .filter((p) => !p.hasBlob || !p.blobValid)
    .map((p) => ({ id: p.id, hasBlob: p.hasBlob, blobValid: p.blobValid, blobByteSize: p.blobByteSize }));
  ac.deepEqual(
    '所有落库照片 Blob 必须存在且有效',
    phase,
    invalid,
    [],
    `存在缺失或空 Blob 的照片: ${JSON.stringify(invalid)}`,
  );
}

function isExplicitProtectionResult(uploadRes) {
  return Boolean(uploadRes?.modalDetected || uploadRes?.toastDetected);
}

async function runScenario(context, { id, name, category, fn }) {
  const startMs = Date.now();
  const ac = new ScenarioAssertionCollector(id);
  const entry = {
    id,
    name,
    category,
    status: 'ERROR',
    elapsedMs: 0,
    passedAssertions: 0,
    failures: [],
    error: null,
    screenshot: null,
    snapshots: {},
    notes: [],
  };
  try {
    await fn(ac, entry);
    entry.passedAssertions = ac.passedCount;
    entry.failures = ac.failures;
    entry.status = ac.hasFailures ? 'FAIL' : 'PASS';
  } catch (err) {
    entry.passedAssertions = ac.passedCount;
    entry.failures = ac.failures;
    if (err && err.code === 'BLOCKED') {
      entry.status = 'BLOCKED';
      entry.error = err.message;
    } else {
      entry.status = 'ERROR';
      entry.error = err?.stack || err?.message || String(err);
    }
  } finally {
    // Ensure drawer and any leftover modal are closed before next scenario
    await context.cdp
      .evalJson(`
        const modalCancel = document.querySelector('.modal[role="dialog"] [data-action="cancel"]');
        if (modalCancel) modalCancel.click();
      `)
      .catch(() => {});
    if (entry.status !== 'PASS') {
      const shotPath = path.join(context.dirs.screenshotDir, `${id}-${entry.status.toLowerCase()}.png`);
      try {
        await context.cdp.captureScreenshot(shotPath);
        entry.screenshot = shotPath;
      } catch {
        // ignore screenshot failure
      }
    }
    await context.cdp
      .evalJson(`
        const btn = document.querySelector('.sheet .sheet-close-btn');
        if (btn) btn.click();
      `)
      .catch(() => {});
    await context.cdp
      .waitFor(`!document.querySelector('.sheet') && !document.querySelector('.modal[role="dialog"]')`, 4000, 'cleanup')
      .catch(() => {});
    entry.elapsedMs = Date.now() - startMs;
  }
  return entry;
}

const startedAt = new Date().toISOString();
const suiteStartMs = Date.now();
let dirs = null;
let viteProc = null;
let chromeProc = null;
let cdp = null;
let report = null;
let fatalError = null;

function cleanupProcesses() {
  cdp?.close();
  cdp = null;
  killProcessTree(chromeProc);
  chromeProc = null;
  killProcessTree(viteProc);
  viteProc = null;
}

const onSignal = (sig) => {
  console.error(`[SIGNAL] 收到 ${sig}，正在清理本脚本启动的子进程...`);
  cleanupProcesses();
  if (dirs) {
    safeRemoveOwnTempDir(dirs.runDir, dirs.userDataDir);
  }
  process.exit(EXIT_CODE.INFRA_ERROR);
};
process.once('SIGINT', () => onSignal('SIGINT'));
process.once('SIGTERM', () => onSignal('SIGTERM'));

try {
  const chromeBin = resolveChromeBinary();
  dirs = createRunDirectories();
  const vitePort = await getFreePort();
  const cdpPort = await getFreePort();
  const appUrl = `http://127.0.0.1:${vitePort}/`;

  const viteStderr = [];
  viteProc = spawn(
    process.execPath,
    [
      path.join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      String(vitePort),
      '--strictPort',
    ],
    { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  viteProc.stderr.on('data', (chunk) => viteStderr.push(chunk.toString().trim()));

  await waitForHttp(appUrl, 20000);

  chromeProc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${dirs.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=412,915',
      appUrl,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`, 15000);
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    throw new Error('未找到可用的 Chrome Page target');
  }

  cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Runtime.enable');

  // First-run isolated synthetic user setup
  await cdp.waitFor(`document.querySelector('#first-profile-name')`, 15000, '首次运行选人弹窗');
  await setInputVal(cdp, '#first-profile-name', '合成回归测试员');
  await cdp.evalJson(`document.querySelector('[data-testid="btn-first-profile-confirm"]').click();`);
  await cdp.waitFor(`!document.querySelector('[data-testid="first-run-profile-modal"]')`, 10000, '档案创建完成');

  await cdp.evalJson(`document.querySelector('[data-testid="tab-calendar"]').click();`);
  await cdp.waitFor(`document.querySelector('[data-testid="calendar-grid"]')`, 10000, '日历页加载完成');

  const currentYm = await cdp.evalJson(`
    const title = document.querySelector('[data-testid="cal-month-title"]')?.textContent || '';
    const m = title.match(/(\\d{4})年(\\d{2})月/);
    if (!m) throw new Error('无法从日历标题解析年月: ' + title);
    return m[1] + '-' + m[2];
  `);
  const d = (day) => `${currentYm}-${String(day).padStart(2, '0')}`;
  const exifDate = (day, hhmm) => `${currentYm.replace('-', ':')}:${String(day).padStart(2, '0')} ${hhmm}:00`;

  // Generate unique synthetic JPEG photos at runtime (never committed to repo)
  const make = (fileName, day, hhmm, color) =>
    generateSyntheticPhoto(cdp, dirs.photoDir, {
      fileName,
      dateLine: d(day),
      timeLine: hhmm,
      color,
      exifDateTime: exifDate(day, hhmm),
    });

  const photos = {
    s1In: await make('s1_in.jpg', 1, '08:00', '#1b4965'),
    s1Out: await make('s1_out.jpg', 1, '17:00', '#2d6a4f'),
    s2In: await make('s2_in.jpg', 2, '08:00', '#3a0ca3'),
    s2Out: await make('s2_out.jpg', 2, '17:00', '#7209b7'),
    s3In: await make('s3_in.jpg', 3, '08:00', '#9b2226'),
    s3Out: await make('s3_out.jpg', 3, '17:00', '#ae2012'),
    s4Seg1In: await make('s4_seg1_in.jpg', 4, '08:00', '#005f73'),
    s4Seg1Out: await make('s4_seg1_out.jpg', 4, '12:00', '#0a9396'),
    s4Seg2In: await make('s4_seg2_in.jpg', 4, '13:00', '#ca6702'),
    s4Seg2Out: await make('s4_seg2_out.jpg', 4, '17:00', '#bb3e03'),
    s5CrossIn: await make('s5_cross_in.jpg', 6, '08:10', '#5f0f40'),
    s6Field: await make('s6_field.jpg', 7, '10:30', '#386641'),
    s6Midway: await make('s6_midway.jpg', 7, '14:30', '#6a994e'),
    s7aIn: await make('s7a_in_1300.jpg', 8, '13:00', '#264653'),
    s7bS1In: await make('s7b_s1_in.jpg', 9, '08:00', '#1d3557'),
    s7bS1Out: await make('s7b_s1_out.jpg', 9, '10:00', '#457b9d'),
    s7bS2In: await make('s7b_s2_in.jpg', 9, '11:00', '#2a9d8f'),
    s7bS2Out: await make('s7b_s2_out.jpg', 9, '13:00', '#e9c46a'),
    s7bS3In: await make('s7b_s3_in.jpg', 9, '14:00', '#f4a261'),
    s7bS3Out: await make('s7b_s3_out.jpg', 9, '16:00', '#e76f51'),
    s7cOrigIn: await make('s7c_orig_in.jpg', 10, '08:00', '#3d405b'),
    s7cOrigOut: await make('s7c_orig_out.jpg', 10, '17:00', '#81b29a'),
    s7cNewIn: await make('s7c_new_in.jpg', 10, '08:05', '#e07a5f'),
    e1CrossNoRec: await make('e1_cross_norec.jpg', 12, '08:20', '#4a4e69'),
    e2CrossMulti: await make('e2_cross_multi.jpg', 14, '13:15', '#22223b'),
    e3CrossOrigIn: await make('e3_cross_orig_in.jpg', 16, '08:30', '#5e503f'),
    e3CrossNewIn: await make('e3_cross_new_in.jpg', 16, '08:35', '#c6ac8f'),
    p1Field: await make('p1_field.jpg', 17, '08:00', '#1b4965'),
    p2Field: await make('p2_field_1300.jpg', 18, '13:00', '#3a0ca3'),
    p3S1In: await make('p3_s1_in.jpg', 19, '08:00', '#005f73'),
    p3S1Out: await make('p3_s1_out.jpg', 19, '12:00', '#0a9396'),
    p3S2In: await make('p3_s2_in.jpg', 19, '13:00', '#ca6702'),
    p3S2Out: await make('p3_s2_out.jpg', 19, '17:00', '#bb3e03'),
    p3Field: await make('p3_field_1305.jpg', 19, '13:05', '#9b2226'),
    p4In: await make('p4_in.jpg', 20, '08:00', '#2d6a4f'),
    p4Out: await make('p4_out.jpg', 20, '17:00', '#52b788'),
    p5In: await make('p5_in.jpg', 21, '08:00', '#4a4e69'),
    p5Out: await make('p5_out.jpg', 21, '17:00', '#9a8c98'),
    p7Field: await make('p7_field.jpg', 22, '09:30', '#6d597a'),
  };

  const ctx = { cdp, dirs };
  const scenarioResults = [];

  // ── Core Scenario 1: Saved single segment normal patch (positive control) ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S1',
      name: '已保存单班次正常补照（正向对照）',
      category: 'core',
      fn: async (ac, entry) => {
        const date = d(1);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        entry.snapshots.before = await inspectDateSnapshot(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, date, photos.s1In);
        await selectAttachPurpose(cdp, '下班');
        await uploadPhoto(cdp, date, photos.s1Out);
        const afterPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatch;
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;
        await closeDrawer(cdp);

        for (const [phase, snap] of [
          ['afterPatchBeforeSave', afterPatch],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          ac.ok('存在 seg_1', phase, Boolean(seg), 'seg_1 object', seg);
          ac.ok('inPhotoId 已绑定', phase, Boolean(seg?.inPhotoId), 'non-null string', seg?.inPhotoId);
          ac.ok('outPhotoId 已绑定', phase, Boolean(seg?.outPhotoId), 'non-null string', seg?.outPhotoId);
          ac.ok('上下班照片 ID 可区分', phase, seg?.inPhotoId !== seg?.outPhotoId, 'inPhotoId !== outPhotoId', seg);
          ac.equal('inPhotoState=present', phase, seg?.inPhotoState, 'present');
          ac.equal('outPhotoState=present', phase, seg?.outPhotoState, 'present');
          const pIn = getPhotoById(snap, seg?.inPhotoId);
          const pOut = getPhotoById(snap, seg?.outPhotoId);
          ac.equal('上班照 purpose=clock_in', phase, pIn?.purpose, 'clock_in');
          ac.equal('下班照 purpose=clock_out', phase, pOut?.purpose, 'clock_out');
          ac.equal('上班照日期一致', phase, pIn?.workDate, date);
          ac.equal('下班照日期一致', phase, pOut?.workDate, date);
          ac.deepEqual('上班照反向绑定 seg_1:in', phase, getBindingById(snap, seg?.inPhotoId)?.boundSlots, ['seg_1:in']);
          ac.deepEqual('下班照反向绑定 seg_1:out', phase, getBindingById(snap, seg?.outPhotoId)?.boundSlots, ['seg_1:out']);
          ac.equal('派生 hasMissingPhoto=false', phase, snap.derived.hasMissingPhoto, false);
          ac.equal('日历无缺照徽章', phase, snap.ui.calHasMissingPhotoBadge, false);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }

        const patchSeg = getSegmentById(afterPatch, 'seg_1');
        const reloadSeg = getSegmentById(afterReload, 'seg_1');
        ac.equal('刷新后 inPhotoId 保持一致', 'afterReload', reloadSeg?.inPhotoId, patchSeg?.inPhotoId);
        ac.equal('刷新后 outPhotoId 保持一致', 'afterReload', reloadSeg?.outPhotoId, patchSeg?.outPhotoId);
      },
    }),
  );

  // ── Core Scenario 2: New unsaved shift -> (A) block & preserve draft, (B) save -> patch -> verify ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S2',
      name: '新日期未保存班次先补照（先拦截再保存补照闭环）',
      category: 'core',
      fn: async (ac, entry) => {
        const date = d(2);
        const draftNote = '未保存草稿备注保护';
        await openDrawer(cdp, date);
        entry.snapshots.before = await inspectDateSnapshot(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await setInputVal(cdp, '#dd-note', draftNote);

        // (A) Attempt patch before saving -> must block explicitly without creating record or unbound photos
        await selectAttachPurpose(cdp, '上班');
        const inRes = await uploadPhoto(cdp, date, photos.s2In, { cancelModalIfShown: true });
        await selectAttachPurpose(cdp, '下班');
        const outRes = await uploadPhoto(cdp, date, photos.s2Out, { cancelModalIfShown: true });
        const afterPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatch;
        entry.notes.push({ inUploadOutcome: inRes, outUploadOutcome: outRes });

        const draftState = await cdp.evalJson(`return {
          open: Boolean(document.querySelector('.sheet')),
          clockIn: document.querySelector('[data-testid="detail-clock-in"]')?.value || '',
          clockOut: document.querySelector('[data-testid="detail-clock-out"]')?.value || '',
          note: document.querySelector('#dd-note')?.value || '',
        };`);

        ac.equal('未确认保存前不得偷偷建立工时记录', 'afterPatchBeforeSave', afterPatch.raw.record, null);
        ac.deepEqual('明确选择上下班用途的照片不得静默作为无绑定附件落库', 'afterPatchBeforeSave', afterPatch.derived.unboundClockPhotoIds, []);
        ac.equal('未保存拦截后零新增照片', 'afterPatchBeforeSave', afterPatch.raw.photos.length, 0);
        ac.ok(
          '未落库时须有明确保存提醒或阻止保护',
          'afterPatchBeforeSave',
          isExplicitProtectionResult(inRes) && isExplicitProtectionResult(outRes),
          'explicit modal or warning/error toast',
          { inRes, outRes },
        );
        ac.equal('拦截后抽屉保持打开', 'afterPatchBeforeSave', draftState.open, true);
        ac.equal('拦截后草稿上班时间未丢失', 'afterPatchBeforeSave', draftState.clockIn, '08:00');
        ac.equal('拦截后草稿下班时间未丢失', 'afterPatchBeforeSave', draftState.clockOut, '17:00');
        ac.equal('拦截后草稿备注未丢失', 'afterPatchBeforeSave', draftState.note, draftNote);

        // (B) User saves day shift first, then reopens and completes valid clock_in/clock_out patch
        await clickSaveDay(cdp);
        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, date, photos.s2In);
        await selectAttachPurpose(cdp, '下班');
        await uploadPhoto(cdp, date, photos.s2Out);
        await clickSaveDay(cdp);

        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;
        await closeDrawer(cdp);

        for (const [phase, snap] of [
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          ac.equal('保存后备注保持一致', phase, snap.raw.record?.note, draftNote);
          ac.ok('保存后上班照已绑定且 present', phase, seg?.inPhotoState === 'present' && Boolean(seg?.inPhotoId), 'present + non-null inPhotoId', seg);
          ac.ok('保存后下班照已绑定且 present', phase, seg?.outPhotoState === 'present' && Boolean(seg?.outPhotoId), 'present + non-null outPhotoId', seg);
          ac.deepEqual('保存后不得存在无绑定上下班照', phase, snap.derived.unboundClockPhotoIds, []);
          ac.equal('保存后派生 hasMissingPhoto=false', phase, snap.derived.hasMissingPhoto, false);
          ac.equal('保存后日历无缺照徽章', phase, snap.ui.calHasMissingPhotoBadge, false);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Core Scenario 3: Existing record -> patch photos -> edit note -> save ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S3',
      name: '已有班次补照后修改备注再保存',
      category: 'core',
      fn: async (ac, entry) => {
        const date = d(3);
        const noteText = '补照后修改备注验证';
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        entry.snapshots.before = await inspectDateSnapshot(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, date, photos.s3In);
        await selectAttachPurpose(cdp, '下班');
        await uploadPhoto(cdp, date, photos.s3Out);
        await setInputVal(cdp, '#dd-note', noteText);
        const afterPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatch;
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;
        await closeDrawer(cdp);

        const patchSeg = getSegmentById(afterPatch, 'seg_1');
        ac.ok('补照后 inPhotoId 存在', 'afterPatchBeforeSave', Boolean(patchSeg?.inPhotoId), 'non-null string', patchSeg?.inPhotoId);
        ac.ok('补照后 outPhotoId 存在', 'afterPatchBeforeSave', Boolean(patchSeg?.outPhotoId), 'non-null string', patchSeg?.outPhotoId);

        for (const [phase, snap] of [
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          ac.equal('备注持久化一致', phase, snap.raw.record?.note, noteText);
          ac.equal('inPhotoId 未被旧草稿覆盖', phase, seg?.inPhotoId, patchSeg?.inPhotoId);
          ac.equal('outPhotoId 未被旧草稿覆盖', phase, seg?.outPhotoId, patchSeg?.outPhotoId);
          ac.equal('inPhotoState 保持 present', phase, seg?.inPhotoState, 'present');
          ac.equal('outPhotoState 保持 present', phase, seg?.outPhotoState, 'present');
          ac.equal('派生 hasMissingPhoto=false', phase, snap.derived.hasMissingPhoto, false);
          ac.equal('日历无缺照徽章', phase, snap.ui.calHasMissingPhotoBadge, false);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Core Scenario 4: Existing seg_1 with photos + unsaved seg_2 -> patch seg_2 (HIGHEST PRIORITY) ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S4',
      name: '已有第一段照片，新增未保存第二段后补照',
      category: 'core',
      fn: async (ac, entry) => {
        const date = d(4);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, date, photos.s4Seg1In);
        await selectAttachPurpose(cdp, '下班');
        await uploadPhoto(cdp, date, photos.s4Seg1Out);
        await closeDrawer(cdp);

        await openDrawer(cdp, date);
        const before = await inspectDateSnapshot(cdp, date);
        entry.snapshots.before = before;
        const origSeg1 = getSegmentById(before, 'seg_1');
        const origInId = origSeg1?.inPhotoId;
        const origOutId = origSeg1?.outPhotoId;
        ac.ok('前置条件：seg_1 原有上班照', 'before', Boolean(origInId), 'non-null string', origSeg1);
        ac.ok('前置条件：seg_1 原有下班照', 'before', Boolean(origOutId), 'non-null string', origSeg1);

        // Add unsaved second segment 13:00-17:00
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');

        // (A) First patch attempt: 13:00 clock_in while seg_2 is unsaved -> must block & protect seg_1
        await selectAttachPurpose(cdp, '上班');
        const firstRes = await uploadPhoto(cdp, date, photos.s4Seg2In, { cancelModalIfShown: true });
        const afterFirstPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterFirstPatchBeforeSave = afterFirstPatch;

        const seg1AfterFirst = getSegmentById(afterFirstPatch, 'seg_1');
        ac.ok('未保存第二段时首次补照须明确阻止', 'afterFirstPatchBeforeSave', isExplicitProtectionResult(firstRes), 'explicit need-save modal', firstRes);
        ac.equal('首次补照后 seg_1.inPhotoId 绝对不变', 'afterFirstPatchBeforeSave', seg1AfterFirst?.inPhotoId, origInId);
        ac.deepEqual('首次补照后原上班照仍绑定 seg_1:in', 'afterFirstPatchBeforeSave', getBindingById(afterFirstPatch, origInId)?.boundSlots, ['seg_1:in']);
        ac.deepEqual('首次补照后不得产生无绑定上下班照', 'afterFirstPatchBeforeSave', afterFirstPatch.derived.unboundClockPhotoIds, []);

        // Second patch attempt: 17:00 clock_out while seg_2 is still unsaved
        await selectAttachPurpose(cdp, '下班');
        const secondRes = await uploadPhoto(cdp, date, photos.s4Seg2Out, { cancelModalIfShown: true });
        const afterPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatch;
        entry.notes.push({ firstUploadOutcome: firstRes, secondUploadOutcome: secondRes });

        const seg1AfterPatch = getSegmentById(afterPatch, 'seg_1');
        ac.ok('未保存第二段时二次补照须明确阻止', 'afterPatchBeforeSave', isExplicitProtectionResult(secondRes), 'explicit need-save modal', secondRes);
        ac.equal('补照后保存前 seg_1.inPhotoId 绝对不变', 'afterPatchBeforeSave', seg1AfterPatch?.inPhotoId, origInId);
        ac.equal('补照后保存前 seg_1.outPhotoId 绝对不变', 'afterPatchBeforeSave', seg1AfterPatch?.outPhotoId, origOutId);
        ac.deepEqual('补照后保存前原上班照仍绑定 seg_1:in', 'afterPatchBeforeSave', getBindingById(afterPatch, origInId)?.boundSlots, ['seg_1:in']);
        ac.deepEqual('补照后保存前原下班照仍绑定 seg_1:out', 'afterPatchBeforeSave', getBindingById(afterPatch, origOutId)?.boundSlots, ['seg_1:out']);
        checkNoMultiBind(ac, 'afterPatchBeforeSave', afterPatch);

        const seg2Draft = await cdp.evalJson(`return {
          inVal: document.querySelector('[data-testid="detail-seg-2-in"]')?.value || '',
          outVal: document.querySelector('[data-testid="detail-seg-2-out"]')?.value || '',
        };`);
        ac.equal('拦截后草稿第二段上班时间未丢失', 'afterPatchBeforeSave', seg2Draft.inVal, '13:00');
        ac.equal('拦截后草稿第二段下班时间未丢失', 'afterPatchBeforeSave', seg2Draft.outVal, '17:00');

        // (B) Save seg_2 first, then reopen and explicitly pick seg_2 for clock_in & clock_out
        await clickSaveDay(cdp);
        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        const pickInRes = await uploadPhoto(cdp, date, photos.s4Seg2In, {
          modalClick: { testId: 'day-photo-pick-seg-seg_2-in' },
        });
        ac.ok('保存第二段后补上班照须弹出班次选择', 'afterSave', Boolean(pickInRes.modalDetected), 'segment picker modal', pickInRes);

        await selectAttachPurpose(cdp, '下班');
        const pickOutRes = await uploadPhoto(cdp, date, photos.s4Seg2Out, {
          modalClick: { testId: 'day-photo-pick-seg-seg_2-out' },
        });
        ac.ok('保存第二段后补下班照须弹出班次选择', 'afterSave', Boolean(pickOutRes.modalDetected), 'segment picker modal', pickOutRes);

        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;
        await closeDrawer(cdp);

        for (const [phase, snap] of [
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const s1 = getSegmentById(snap, 'seg_1');
          const s2 = getSegmentById(snap, 'seg_2');
          ac.equal('seg_1.inPhotoId 绝对未被覆盖', phase, s1?.inPhotoId, origInId);
          ac.equal('seg_1.outPhotoId 绝对未被覆盖', phase, s1?.outPhotoId, origOutId);
          ac.deepEqual('原 seg_1 上班照仍绑定 seg_1:in', phase, getBindingById(snap, origInId)?.boundSlots, ['seg_1:in']);
          ac.deepEqual('原 seg_1 下班照仍绑定 seg_1:out', phase, getBindingById(snap, origOutId)?.boundSlots, ['seg_1:out']);
          ac.ok('保存后存在 seg_2', phase, Boolean(s2), 'seg_2 object', s2);
          ac.equal('seg_2 上班照状态=present', phase, s2?.inPhotoState, 'present');
          ac.equal('seg_2 下班照状态=present', phase, s2?.outPhotoState, 'present');
          ac.ok('seg_2 不得跨段错绑 seg_1 照片', phase, s2?.inPhotoId !== origInId && s2?.outPhotoId !== origOutId, 'distinct photo IDs for seg_2', { s1, s2 });
          ac.equal('派生 hasMissingPhoto=false', phase, snap.derived.hasMissingPhoto, false);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Core Scenario 5: Cross-date save to recognized date (05 -> 06 clock_in only) ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S5',
      name: '跨日期保存到识别日期（仅补上班照）',
      category: 'core',
      fn: async (ac, entry) => {
        const openedDate = d(5);
        const targetDate = d(6);
        await openDrawer(cdp, targetDate);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:10');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:10');
        await clickSaveDay(cdp);

        entry.snapshots.beforeTarget = await inspectDateSnapshot(cdp, targetDate);
        await openDrawer(cdp, openedDate);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, openedDate, photos.s5CrossIn, {
          targetDate,
          expectCrossDateModal: true,
        });

        const afterCrossTarget = await inspectDateSnapshot(cdp, targetDate);
        const openedAfter = await inspectDateSnapshot(cdp, openedDate);
        entry.snapshots.afterPatchBeforeSave = afterCrossTarget;
        entry.snapshots.openedDateAfter = openedAfter;
        await closeDrawer(cdp);

        await openDrawer(cdp, targetDate);
        const afterOpenTarget = await inspectDateSnapshot(cdp, targetDate);
        entry.snapshots.afterSave = afterOpenTarget;
        await closeDrawer(cdp);

        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, targetDate);
        const afterReloadTarget = await inspectDateSnapshot(cdp, targetDate);
        entry.snapshots.afterReload = afterReloadTarget;
        await closeDrawer(cdp);

        ac.equal('源日期 05 日记录未被误建或误改', 'openedDateAfter', openedAfter.raw.record, null);
        ac.equal('源日期 05 日无照片残留', 'openedDateAfter', openedAfter.raw.photos.length, 0);

        for (const [phase, snap] of [
          ['afterPatchBeforeSave', afterCrossTarget],
          ['afterSave', afterOpenTarget],
          ['afterReload', afterReloadTarget],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          const clockInPhotos = snap.raw.photos.filter((p) => p.purpose === 'clock_in');
          ac.equal('06 日落库 1 张上班照', phase, clockInPhotos.length, 1);
          const targetPhoto = clockInPhotos[0] || null;
          ac.equal('照片目标日期为 06 日', phase, targetPhoto?.workDate, targetDate);
          ac.ok('06 日 seg_1.inPhotoId 绑定该上班照', phase, Boolean(targetPhoto && seg?.inPhotoId === targetPhoto.id), targetPhoto?.id || 'non-null photoId', seg?.inPhotoId);
          ac.equal('06 日上班照状态变为 present', phase, seg?.inPhotoState, 'present');
          ac.equal('06 日下班照保持未绑定', phase, seg?.outPhotoId, null);
          ac.equal('06 日下班照保持 missing_photo', phase, seg?.outPhotoState, 'missing_photo');
          ac.deepEqual('不得存在无绑定 clock_in 照片', phase, snap.derived.unboundClockPhotoIds, []);
          // Explicit requirement: only clock_in patched, clock_out still missing -> hasMissingPhoto MUST stay true
          ac.equal('因下班照仍缺，整日派生 hasMissingPhoto 必须保持 true', phase, snap.derived.hasMissingPhoto, true);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Core Scenario 6: Negative control — field & midway ordinary attachments ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'S6',
      name: '外勤、中途普通附件负向对照',
      category: 'core',
      fn: async (ac, entry) => {
        const date = d(7);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        entry.snapshots.before = await inspectDateSnapshot(cdp, date);
        await selectAttachPurpose(cdp, '外勤');
        await uploadPhoto(cdp, date, photos.s6Field);
        await selectAttachPurpose(cdp, '中途');
        await uploadPhoto(cdp, date, photos.s6Midway);
        const afterPatch = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatch;
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;
        await closeDrawer(cdp);

        for (const [phase, snap] of [
          ['afterPatchBeforeSave', afterPatch],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          const purposes = snap.raw.photos.map((p) => p.purpose).sort();
          ac.deepEqual('附件用途精确为 field 与 midway', phase, purposes, ['field', 'midway']);
          for (const b of snap.derived.photoBindings) {
            ac.deepEqual(`普通附件 ${b.purpose} 不得绑定上下班槽位`, phase, b.boundSlots, []);
          }
          for (const p of snap.raw.photos) {
            ac.equal('附件归属日期正确', phase, p.workDate, date);
          }
          ac.equal('seg_1.inPhotoId 保持 null', phase, seg?.inPhotoId, null);
          ac.equal('seg_1.outPhotoId 保持 null', phase, seg?.outPhotoId, null);
          ac.equal('seg_1.inPhotoState 保持 missing_photo', phase, seg?.inPhotoState, 'missing_photo');
          ac.equal('seg_1.outPhotoState 保持 missing_photo', phase, seg?.outPhotoState, 'missing_photo');
          ac.equal('派生 hasMissingPhoto 保持 true', phase, snap.derived.hasMissingPhoto, true);
          ac.equal('日历保留缺照徽章', phase, snap.ui.calHasMissingPhotoBadge, true);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Edge Scenario 7A: Multiple saved segments both missing clock_in -> cancel then pick seg_2 ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: '7A',
      name: '多个已保存班次均缺同一用途照片（取消零写入 + 显式选第二段）',
      category: 'edge',
      fn: async (ac, entry) => {
        const date = d(8);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        const before = await inspectDateSnapshot(cdp, date);
        entry.snapshots.before = before;

        // (A) Cancel explicit segment picker -> zero writes
        await selectAttachPurpose(cdp, '上班');
        const cancelRes = await uploadPhoto(cdp, date, photos.s7aIn, { cancelModalIfShown: true });
        const afterCancel = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterCancel = afterCancel;

        ac.ok('多段均缺照时必须弹出目标班次选择', 'afterCancel', Boolean(cancelRes.modalDetected), 'segment picker modal', cancelRes);
        ac.equal('取消选择后零新增照片', 'afterCancel', afterCancel.raw.photos.length, 0);
        ac.equal('取消选择后 seg_1.inPhotoId 保持 null', 'afterCancel', getSegmentById(afterCancel, 'seg_1')?.inPhotoId, null);
        ac.equal('取消选择后 seg_2.inPhotoId 保持 null', 'afterCancel', getSegmentById(afterCancel, 'seg_2')?.inPhotoId, null);

        // (B) Pick seg_2 explicitly -> only seg_2 binds, seg_1 stays missing
        await selectAttachPurpose(cdp, '上班');
        const pickRes = await uploadPhoto(cdp, date, photos.s7aIn, {
          modalClick: { testId: 'day-photo-pick-seg-seg_2-in' },
        });
        const afterPick = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPick;
        entry.notes.push({ cancelOutcome: cancelRes, pickOutcome: pickRes });
        await closeDrawer(cdp);

        const s1 = getSegmentById(afterPick, 'seg_1');
        const s2 = getSegmentById(afterPick, 'seg_2');
        ac.equal('选 seg_2 后 seg_1.inPhotoId 仍为 null', 'afterPatchBeforeSave', s1?.inPhotoId, null);
        ac.equal('选 seg_2 后 seg_1.inPhotoState 仍为 missing_photo', 'afterPatchBeforeSave', s1?.inPhotoState, 'missing_photo');
        ac.ok('选 seg_2 后 seg_2.inPhotoId 已绑定', 'afterPatchBeforeSave', Boolean(s2?.inPhotoId), 'non-null photoId', s2);
        ac.equal('选 seg_2 后 seg_2.inPhotoState=present', 'afterPatchBeforeSave', s2?.inPhotoState, 'present');
        checkValidBlobs(ac, 'afterPatchBeforeSave', afterPick);
        checkNoMultiBind(ac, 'afterPatchBeforeSave', afterPick);
      },
    }),
  );

  // ── Edge Scenario 7B: Delete first segment, then patch seg_3 out to exercise calendar-tab.js:L662 ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: '7B',
      name: '删除第一段后补照剩余段（验证 liveById.get(seg.id) || liveSegs[idx]）',
      category: 'edge',
      fn: async (ac, entry) => {
        const date = d(9);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '10:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '11:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '13:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-3-in"]')`, 5000, '第三段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-3-in"]', '14:00');
        await setInputVal(cdp, '[data-testid="detail-seg-3-out"]', '16:00');
        await clickSaveDay(cdp);

        // Bind exact photos per segment slot via per-segment 补照 button (leave seg_3:out missing)
        await openDrawer(cdp, date);
        await uploadPhoto(cdp, date, photos.s7bS1In, { inputSelector: '[data-testid="btn-patch-photo-in"]' });
        await uploadPhoto(cdp, date, photos.s7bS1Out, { inputSelector: '[data-testid="btn-patch-photo-out"]' });
        await uploadPhoto(cdp, date, photos.s7bS2In, { inputSelector: '[data-testid="btn-patch-photo-in-seg_2"]' });
        await uploadPhoto(cdp, date, photos.s7bS2Out, { inputSelector: '[data-testid="btn-patch-photo-out-seg_2"]' });
        await uploadPhoto(cdp, date, photos.s7bS3In, { inputSelector: '[data-testid="btn-patch-photo-in-seg_3"]' });
        await closeDrawer(cdp);

        await openDrawer(cdp, date);
        const before = await inspectDateSnapshot(cdp, date);
        entry.snapshots.before = before;
        const origS1 = getSegmentById(before, 'seg_1');
        const origS2 = getSegmentById(before, 'seg_2');
        const origS3 = getSegmentById(before, 'seg_3');
        ac.equal('前置条件：初始存在 3 段', 'before', before.raw.record?.segments?.length, 3);

        // Delete seg_1 in UI (NOT saved yet) -> draftSegments = [seg_2, seg_3], liveSegs = [seg_1, seg_2, seg_3]
        await cdp.evalJson(`
          const btn = document.querySelector('[data-segment-id="seg_1"] [data-action="remove-seg"]');
          if (!btn) throw new Error('未找到 seg_1 删除按钮');
          btn.click();
        `);
        await cdp.waitFor(`!document.querySelector('[data-segment-id="seg_1"]')`, 5000, 'seg_1 从草稿移除');

        // Patch seg_3:out while seg_1 removal is unsaved -> invokes syncSegmentPhotosFromStore()
        await uploadPhoto(cdp, date, photos.s7bS3Out, { inputSelector: '[data-testid="btn-patch-photo-out-seg_3"]' });
        const afterPatchBeforeSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterPatchBeforeSave;

        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterSave = afterSave;

        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterReload = afterReload;

        // Verify nextSegSeq after deleting seg_1 does not collide with existing seg_3
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        const newSegId = await cdp.evalJson(`
          const cards = Array.from(document.querySelectorAll('.segment-card'));
          return cards[cards.length - 1]?.dataset?.segmentId || null;
        `);
        ac.ok('删段重开后再新增段 ID 不得与既有 seg_2/seg_3 冲突', 'afterReload', Boolean(newSegId && newSegId !== 'seg_2' && newSegId !== 'seg_3'), 'unique segment id', newSegId);
        await closeDrawer(cdp);

        for (const [phase, snap] of [
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const segIds = (snap.raw.record?.segments || []).map((s) => s.id);
          ac.deepEqual('删除 seg_1 后仅保留 seg_2 与 seg_3', phase, segIds, ['seg_2', 'seg_3']);
          const s2 = getSegmentById(snap, 'seg_2');
          const s3 = getSegmentById(snap, 'seg_3');
          ac.equal('seg_2.inPhotoId 保持不变', phase, s2?.inPhotoId, origS2?.inPhotoId);
          ac.equal('seg_2.outPhotoId 保持不变', phase, s2?.outPhotoId, origS2?.outPhotoId);
          ac.equal('seg_3.inPhotoId 保持不变', phase, s3?.inPhotoId, origS3?.inPhotoId);
          ac.ok('seg_3.outPhotoId 已补齐且非 seg_1 照片', phase, Boolean(s3?.outPhotoId && s3.outPhotoId !== origS1?.inPhotoId && s3.outPhotoId !== origS1?.outPhotoId), 'new seg_3 out photoId', s3?.outPhotoId);
          ac.equal('派生 hasMissingPhoto=false', phase, snap.derived.hasMissingPhoto, false);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Edge Scenario 7C: Occupied slot -> (A) cancel replace preserves orig, (B) confirm replace keeps orig blob ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: '7C',
      name: '已有上下班照片再次补同用途照（取消保护 + 确认替换保留原件）',
      category: 'edge',
      fn: async (ac, entry) => {
        const date = d(10);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, date, photos.s7cOrigIn);
        await selectAttachPurpose(cdp, '下班');
        await uploadPhoto(cdp, date, photos.s7cOrigOut);
        await closeDrawer(cdp);

        await openDrawer(cdp, date);
        const before = await inspectDateSnapshot(cdp, date);
        entry.snapshots.before = before;
        const origSeg = getSegmentById(before, 'seg_1');
        const origInId = origSeg?.inPhotoId;
        const origOutId = origSeg?.outPhotoId;
        const origInMeta = getPhotoById(before, origInId);

        // (A) Cancel replacement -> zero change
        await selectAttachPurpose(cdp, '上班');
        const cancelRes = await uploadPhoto(cdp, date, photos.s7cNewIn, { cancelModalIfShown: true });
        const afterCancel = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterCancel = afterCancel;

        const segAfterCancel = getSegmentById(afterCancel, 'seg_1');
        ac.ok('已有照片时必须弹出替换确认弹窗', 'afterCancel', Boolean(cancelRes.modalDetected), 'confirm replace modal', cancelRes);
        ac.equal('取消替换后原上班照 ID 不变', 'afterCancel', segAfterCancel?.inPhotoId, origInId);
        ac.deepEqual('取消替换后原上班照仍绑定 seg_1:in', 'afterCancel', getBindingById(afterCancel, origInId)?.boundSlots, ['seg_1:in']);
        ac.equal('取消替换后照片总数不变', 'afterCancel', afterCancel.raw.photos.length, before.raw.photos.length);
        ac.equal('原下班照 ID 不受影响', 'afterCancel', segAfterCancel?.outPhotoId, origOutId);

        // (B) Confirm replacement -> slot updates to new photo, original photo & blob remain intact
        await selectAttachPurpose(cdp, '上班');
        const confirmRes = await uploadPhoto(cdp, date, photos.s7cNewIn, {
          modalClick: { action: 'confirm' },
        });
        const afterConfirm = await inspectDateSnapshot(cdp, date);
        entry.snapshots.afterPatchBeforeSave = afterConfirm;
        entry.notes.push({ cancelOutcome: cancelRes, confirmOutcome: confirmRes });
        await closeDrawer(cdp);

        const segAfterConfirm = getSegmentById(afterConfirm, 'seg_1');
        const keptOrigPhoto = getPhotoById(afterConfirm, origInId);
        const newInPhoto = getPhotoById(afterConfirm, segAfterConfirm?.inPhotoId);
        ac.ok('确认替换后目标槽绑定新照片', 'afterPatchBeforeSave', Boolean(segAfterConfirm?.inPhotoId && segAfterConfirm.inPhotoId !== origInId), 'new distinct photoId', segAfterConfirm?.inPhotoId);
        ac.equal('确认替换后目标槽状态=present', 'afterPatchBeforeSave', segAfterConfirm?.inPhotoState, 'present');
        ac.equal('确认替换后原下班照 ID 不受影响', 'afterPatchBeforeSave', segAfterConfirm?.outPhotoId, origOutId);
        ac.ok('确认替换后原上班照元数据与 Blob 仍保留', 'afterPatchBeforeSave', Boolean(keptOrigPhoto?.hasBlob && keptOrigPhoto?.blobValid), 'preserved original blob', keptOrigPhoto);
        ac.equal('确认替换后原上班照原始 takenTime 未被改写', 'afterPatchBeforeSave', keptOrigPhoto?.takenTime, origInMeta?.takenTime);
        ac.equal('新照片用途=clock_in', 'afterPatchBeforeSave', newInPhoto?.purpose, 'clock_in');
        checkValidBlobs(ac, 'afterPatchBeforeSave', afterConfirm);
        checkNoMultiBind(ac, 'afterPatchBeforeSave', afterConfirm);
      },
    }),
  );

  // ── Extended Edge E1: Cross-date target date has NO saved shift record ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'E1',
      name: '跨日期目标日无已保存班次（明确阻止、零写入）',
      category: 'edge',
      fn: async (ac, entry) => {
        const openedDate = d(11);
        const targetDate = d(12);
        await openDrawer(cdp, openedDate);
        await selectAttachPurpose(cdp, '上班');
        const res = await uploadPhoto(cdp, openedDate, photos.e1CrossNoRec, {
          targetDate,
          expectCrossDateModal: true,
          cancelModalIfShown: true,
        });
        const targetSnap = await inspectDateSnapshot(cdp, targetDate);
        const sourceSnap = await inspectDateSnapshot(cdp, openedDate);
        entry.snapshots.target = targetSnap;
        entry.snapshots.source = sourceSnap;
        entry.notes.push({ uploadOutcome: res });
        await closeDrawer(cdp);

        ac.ok('跨日目标无班次时须弹出先保存提示', 'afterCrossAttempt', Boolean(res.followUpModal), 'need-save modal', res);
        ac.equal('目标日未被偷偷建立记录', 'afterCrossAttempt', targetSnap.raw.record, null);
        ac.equal('目标日零照片落库', 'afterCrossAttempt', targetSnap.raw.photos.length, 0);
        ac.equal('来源日未被误改', 'afterCrossAttempt', sourceSnap.raw.record, null);
        ac.equal('来源日零照片残留', 'afterCrossAttempt', sourceSnap.raw.photos.length, 0);
      },
    }),
  );

  // ── Extended Edge E2: Cross-date target date has multiple candidate segments ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'E2',
      name: '跨日期目标日有多个候选班次（取消零写入 + 显式选第二段）',
      category: 'edge',
      fn: async (ac, entry) => {
        const openedDate = d(13);
        const targetDate = d(14);
        await openDrawer(cdp, targetDate);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:15');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, openedDate);
        await selectAttachPurpose(cdp, '上班');
        const cancelRes = await uploadPhoto(cdp, openedDate, photos.e2CrossMulti, {
          targetDate,
          expectCrossDateModal: true,
          cancelModalIfShown: true,
        });
        const afterCancel = await inspectDateSnapshot(cdp, targetDate);
        ac.ok('跨日多段须弹出目标班次选择', 'afterCancel', Boolean(cancelRes.followUpModal), 'segment picker modal', cancelRes);
        ac.equal('跨日取消班次选择后零新增照片', 'afterCancel', afterCancel.raw.photos.length, 0);

        await selectAttachPurpose(cdp, '上班');
        const pickRes = await uploadPhoto(cdp, openedDate, photos.e2CrossMulti, {
          targetDate,
          expectCrossDateModal: true,
          modalClick: { testId: 'day-photo-pick-seg-seg_2-in' },
        });
        const targetAfter = await inspectDateSnapshot(cdp, targetDate);
        const sourceAfter = await inspectDateSnapshot(cdp, openedDate);
        entry.snapshots.target = targetAfter;
        entry.snapshots.source = sourceAfter;
        entry.notes.push({ cancelOutcome: cancelRes, pickOutcome: pickRes });
        await closeDrawer(cdp);

        ac.equal('来源日未被误改', 'afterPick', sourceAfter.raw.photos.length, 0);
        ac.equal('目标日 seg_1.inPhotoId 保持 null', 'afterPick', getSegmentById(targetAfter, 'seg_1')?.inPhotoId, null);
        ac.ok('目标日 seg_2.inPhotoId 已绑定', 'afterPick', Boolean(getSegmentById(targetAfter, 'seg_2')?.inPhotoId), 'non-null photoId', targetAfter.raw.record);
        ac.equal('目标日 seg_2.inPhotoState=present', 'afterPick', getSegmentById(targetAfter, 'seg_2')?.inPhotoState, 'present');
        checkValidBlobs(ac, 'afterPick', targetAfter);
        checkNoMultiBind(ac, 'afterPick', targetAfter);
      },
    }),
  );

  // ── Extended Edge E3: Cross-date target slot already occupied -> cancel replace preserves original ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'E3',
      name: '跨日期目标槽位已有照片（取消替换保留原照片）',
      category: 'edge',
      fn: async (ac, entry) => {
        const openedDate = d(15);
        const targetDate = d(16);
        await openDrawer(cdp, targetDate);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:30');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:30');
        await clickSaveDay(cdp);
        await openDrawer(cdp, targetDate);
        await selectAttachPurpose(cdp, '上班');
        await uploadPhoto(cdp, targetDate, photos.e3CrossOrigIn);
        const beforeTarget = await inspectDateSnapshot(cdp, targetDate);
        const origInId = getSegmentById(beforeTarget, 'seg_1')?.inPhotoId;
        await closeDrawer(cdp);

        await openDrawer(cdp, openedDate);
        await selectAttachPurpose(cdp, '上班');
        const res = await uploadPhoto(cdp, openedDate, photos.e3CrossNewIn, {
          targetDate,
          expectCrossDateModal: true,
          cancelModalIfShown: true,
        });
        const afterTarget = await inspectDateSnapshot(cdp, targetDate);
        entry.snapshots.target = afterTarget;
        entry.notes.push({ uploadOutcome: res });
        await closeDrawer(cdp);

        ac.ok('跨日已占用槽位须弹出替换确认弹窗', 'afterCancel', Boolean(res.followUpModal), 'confirm replace modal', res);
        ac.equal('跨日取消替换后原照片 ID 不变', 'afterCancel', getSegmentById(afterTarget, 'seg_1')?.inPhotoId, origInId);
        ac.equal('跨日取消替换后目标日照片数不变', 'afterCancel', afterTarget.raw.photos.length, 1);
        checkValidBlobs(ac, 'afterCancel', afterTarget);
      },
    }),
  );

  // ── Integration I1 (explicitly tagged storage-layer test, NOT a UI E2E flow) ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'I1',
      name: '[INTEGRATION] 存储事务防覆盖与 expectedPhotoId 校验',
      category: 'integration',
      fn: async (ac, entry) => {
        const date = d(10); // Reuse saved S7C record with occupied seg_1:in
        const before = await inspectDateSnapshot(cdp, date);
        const origInId = getSegmentById(before, 'seg_1')?.inPhotoId;
        ac.ok('前置条件：目标槽已占用', 'before', Boolean(origInId), 'non-null origInId', origInId);

        const txResults = await cdp.evalJson(`
          const workDate = ${JSON.stringify(date)};
          const makePhoto = (tag) => ({
            purpose: 'clock_in',
            source: 'gallery',
            blob: new Blob(['tx-guard-' + tag], { type: 'image/jpeg' }),
            mime: 'image/jpeg',
            ext: '.jpg',
            byteSize: 16,
            width: 10,
            height: 10,
            takenTime: '08:01',
          });
          const tryCall = async (label, params) => {
            try {
              await window.__workhoursApp.attachPhotoToSegmentSlot(params);
              return { label, threw: false, code: null, message: null };
            } catch (err) {
              return { label, threw: true, code: err?.code || null, message: err?.message || String(err) };
            }
          };
          return [
            await tryCall('occupied_without_allow', { workDate, segmentId: 'seg_1', slot: 'in', photo: makePhoto('a') }),
            await tryCall('allow_replace_mismatch_expected', { workDate, segmentId: 'seg_1', slot: 'in', expectedPhotoId: 'photo_stale_id', allowReplace: true, photo: makePhoto('b') }),
            await tryCall('invalid_segment_id', { workDate, segmentId: 'seg_does_not_exist', slot: 'in', photo: makePhoto('c') }),
            await tryCall('missing_segment_id', { workDate, segmentId: '', slot: 'in', photo: makePhoto('d') }),
          ];
        `);
        const after = await inspectDateSnapshot(cdp, date);
        entry.notes.push({ txResults });

        for (const r of txResults) {
          ac.equal(`事务拒绝 ${r.label}`, 'afterTx', r.threw, true, JSON.stringify(r));
        }
        ac.equal('事务失败后原绑定不变', 'afterTx', getSegmentById(after, 'seg_1')?.inPhotoId, origInId);
        ac.equal('事务失败后照片总数零新增（无孤立元数据）', 'afterTx', after.raw.photos.length, before.raw.photos.length);
        checkValidBlobs(ac, 'afterTx', after);
      },
    }),
  );

  // ── Purpose-Change P1: Single segment missing clock_in -> field changed to clock_in ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P1',
      name: '单段缺照附件改为上班照（正向对照）',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(17);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '外勤');
        await uploadPhoto(cdp, date, photos.p1Field);
        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const pid = before.raw.photos.find((p) => p.purpose === 'field')?.id;
        ac.ok('前置条件：存在外勤照', 'before', Boolean(pid), 'non-null field photoId', pid);

        await changePhotoPurposeViaUi(cdp, date, pid, 'clock_in');
        const afterChange = await inspectDateSnapshot(cdp, date);
        const afterChangeBlobs = await getTotalBlobCount(cdp);
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        const afterReloadBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterChange, afterSave, afterReload };

        ac.equal('改用途后 Blob 总数不变', 'afterChange', afterChangeBlobs, beforeBlobs);
        ac.equal('刷新后 Blob 总数不变', 'afterReload', afterReloadBlobs, beforeBlobs);
        for (const [phase, snap] of [
          ['afterChange', afterChange],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          const ph = getPhotoById(snap, pid);
          ac.equal('照片总数保持 1', phase, snap.raw.photos.length, 1);
          ac.equal('保留原照片 ID 且绑定 seg_1:in', phase, seg?.inPhotoId, pid);
          ac.equal('seg_1.inPhotoState=present', phase, seg?.inPhotoState, 'present');
          ac.equal('seg_1.outPhotoState 保持 missing_photo', phase, seg?.outPhotoState, 'missing_photo');
          ac.equal('purpose=clock_in', phase, ph?.purpose, 'clock_in');
          ac.equal('takenTime 保留 08:00', phase, ph?.takenTime, '08:00');
          ac.equal('derived.hasMissingPhoto 保持 true（仍缺下班照）', phase, snap.derived.hasMissingPhoto, true);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Purpose-Change P2: Two segments both missing clock_in -> cancel zero write, then pick seg_2 ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P2',
      name: '两段均缺上班照，附件改上班（取消零变化 + 显式选第二段）',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(18);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '外勤');
        await uploadPhoto(cdp, date, photos.p2Field);
        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const pid = before.raw.photos.find((p) => p.purpose === 'field')?.id;

        // (A) Cancel segment picker -> zero change
        const cancelRun = await changePhotoPurposeViaUi(cdp, date, pid, 'clock_in', {
          modalSteps: [{ text: '取消' }],
        });
        const afterCancel = await inspectDateSnapshot(cdp, date);
        ac.ok('多段缺照必须弹出目标班次选择', 'afterCancel', cancelRun.modals.length === 1, '1 picker modal', cancelRun.modals);
        ac.equal('取消后 purpose 保持 field', 'afterCancel', getPhotoById(afterCancel, pid)?.purpose, 'field');
        ac.equal('取消后 seg_1.inPhotoId 仍为 null', 'afterCancel', getSegmentById(afterCancel, 'seg_1')?.inPhotoId, null);
        ac.equal('取消后 seg_2.inPhotoId 仍为 null', 'afterCancel', getSegmentById(afterCancel, 'seg_2')?.inPhotoId, null);

        // (B) Pick seg_2 explicitly -> only seg_2:in binds
        await changePhotoPurposeViaUi(cdp, date, pid, 'clock_in', {
          modalSteps: [{ testId: 'day-photo-pick-seg-seg_2-in' }],
        });
        const afterChange = await inspectDateSnapshot(cdp, date);
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        const afterBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterCancel, afterChange, afterSave, afterReload };

        ac.equal('Blob 总数不变', 'afterReload', afterBlobs, beforeBlobs);
        for (const [phase, snap] of [
          ['afterChange', afterChange],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          ac.equal('照片总数保持 1', phase, snap.raw.photos.length, 1);
          ac.equal('seg_1.inPhotoId 仍为 null', phase, getSegmentById(snap, 'seg_1')?.inPhotoId, null);
          ac.equal('seg_2.inPhotoId 绑定原照片 ID', phase, getSegmentById(snap, 'seg_2')?.inPhotoId, pid);
          ac.equal('seg_2.inPhotoState=present', phase, getSegmentById(snap, 'seg_2')?.inPhotoState, 'present');
          ac.equal('purpose=clock_in', phase, getPhotoById(snap, pid)?.purpose, 'clock_in');
          ac.equal('takenTime 保留 13:00', phase, getPhotoById(snap, pid)?.takenTime, '13:00');
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Purpose-Change P3: Two segments fully occupied (4 photos) + 13:05 field -> clock_in ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P3',
      name: '两段四照齐全，外勤改上班（取消选择 + 取消替换 + 确认仅改目标槽）',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(19);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await uploadPhoto(cdp, date, photos.p3S1In, { inputSelector: '[data-testid="btn-patch-photo-in"]' });
        await uploadPhoto(cdp, date, photos.p3S1Out, { inputSelector: '[data-testid="btn-patch-photo-out"]' });
        await uploadPhoto(cdp, date, photos.p3S2In, { inputSelector: '[data-testid="btn-patch-photo-in-seg_2"]' });
        await uploadPhoto(cdp, date, photos.p3S2Out, { inputSelector: '[data-testid="btn-patch-photo-out-seg_2"]' });
        await selectAttachPurpose(cdp, '外勤');
        await uploadPhoto(cdp, date, photos.p3Field);

        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const s1Before = getSegmentById(before, 'seg_1');
        const s2Before = getSegmentById(before, 'seg_2');
        const fieldId = before.raw.photos.find((p) => p.purpose === 'field')?.id;
        const origS2InId = s2Before.inPhotoId;
        const origS2InMeta = getPhotoById(before, origS2InId);

        // (A) Cancel segment picker -> zero change
        await changePhotoPurposeViaUi(cdp, date, fieldId, 'clock_in', {
          modalSteps: [{ text: '取消' }],
        });
        const afterCancelPick = await inspectDateSnapshot(cdp, date);
        ac.equal('取消选段后 seg_1.inPhotoId 不变', 'afterCancelPick', getSegmentById(afterCancelPick, 'seg_1')?.inPhotoId, s1Before.inPhotoId);
        ac.equal('取消选段后 seg_2.inPhotoId 不变', 'afterCancelPick', getSegmentById(afterCancelPick, 'seg_2')?.inPhotoId, origS2InId);
        ac.equal('取消选段后外勤照 purpose 仍为 field', 'afterCancelPick', getPhotoById(afterCancelPick, fieldId)?.purpose, 'field');

        // (B) Pick seg_2 then cancel replace -> zero change
        const cancelReplaceRun = await changePhotoPurposeViaUi(cdp, date, fieldId, 'clock_in', {
          modalSteps: [{ testId: 'day-photo-pick-seg-seg_2-in' }, { action: 'cancel' }],
        });
        const afterCancelReplace = await inspectDateSnapshot(cdp, date);
        ac.ok('选中已占槽位后必须弹出替换确认', 'afterCancelReplace', cancelReplaceRun.modals.length === 2, '2 modals (pick + confirm)', cancelReplaceRun.modals);
        ac.equal('取消替换后 seg_1.inPhotoId 不变', 'afterCancelReplace', getSegmentById(afterCancelReplace, 'seg_1')?.inPhotoId, s1Before.inPhotoId);
        ac.equal('取消替换后 seg_2.inPhotoId 不变', 'afterCancelReplace', getSegmentById(afterCancelReplace, 'seg_2')?.inPhotoId, origS2InId);
        ac.equal('取消替换后外勤照 purpose 仍为 field', 'afterCancelReplace', getPhotoById(afterCancelReplace, fieldId)?.purpose, 'field');

        // (C) Pick seg_2 and confirm replace -> ONLY seg_2:in updates, seg_1 & seg_2:out untouched, original kept
        await changePhotoPurposeViaUi(cdp, date, fieldId, 'clock_in', {
          modalSteps: [{ testId: 'day-photo-pick-seg-seg_2-in' }, { action: 'confirm' }],
        });
        const afterChange = await inspectDateSnapshot(cdp, date);
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        const afterBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterCancelPick, afterCancelReplace, afterChange, afterSave, afterReload };

        ac.equal('Blob 总数完全不变', 'afterReload', afterBlobs, beforeBlobs);
        for (const [phase, snap] of [
          ['afterChange', afterChange],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const s1 = getSegmentById(snap, 'seg_1');
          const s2 = getSegmentById(snap, 'seg_2');
          const keptOrig = getPhotoById(snap, origS2InId);
          ac.equal('照片总数保持 5', phase, snap.raw.photos.length, 5);
          ac.equal('seg_1.inPhotoId 绝对未变', phase, s1?.inPhotoId, s1Before.inPhotoId);
          ac.equal('seg_1.outPhotoId 绝对未变', phase, s1?.outPhotoId, s1Before.outPhotoId);
          ac.equal('seg_2.outPhotoId 绝对未变', phase, s2?.outPhotoId, s2Before.outPhotoId);
          ac.equal('seg_2.inPhotoId 更新为原 13:05 外勤照 ID', phase, s2?.inPhotoId, fieldId);
          ac.equal('目标照片 purpose=clock_in', phase, getPhotoById(snap, fieldId)?.purpose, 'clock_in');
          ac.equal('目标照片 takenTime 保留 13:05', phase, getPhotoById(snap, fieldId)?.takenTime, '13:05');
          ac.ok('被替换原 seg_2 上班照元数据与 Blob 保留', phase, Boolean(keptOrig?.hasBlob && keptOrig?.blobValid), 'preserved original photo & blob', keptOrig);
          ac.equal('被替换原照片 takenTime 未被改写', phase, keptOrig?.takenTime, origS2InMeta?.takenTime);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Purpose-Change P4: Bound clock_in photo changed to clock_out (occupied) ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P4',
      name: '已绑定上班照改下班照（取消两边不变 + 确认解除来源并替换目标）',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(20);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await uploadPhoto(cdp, date, photos.p4In, { inputSelector: '[data-testid="btn-patch-photo-in"]' });
        await uploadPhoto(cdp, date, photos.p4Out, { inputSelector: '[data-testid="btn-patch-photo-out"]' });
        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const origInId = getSegmentById(before, 'seg_1').inPhotoId;
        const origOutId = getSegmentById(before, 'seg_1').outPhotoId;

        // (A) Cancel -> both sides untouched
        const cancelRun = await changePhotoPurposeViaUi(cdp, date, origInId, 'clock_out', {
          modalSteps: [{ action: 'cancel' }],
        });
        const afterCancel = await inspectDateSnapshot(cdp, date);
        ac.ok('确认框须提示来源槽解除与目标替换', 'afterCancel', Boolean(cancelRun.modals[0]?.message?.includes('解除') && cancelRun.modals[0]?.message?.includes('原照片保留')), 'unbind + replace message', cancelRun.modals[0]);
        ac.equal('取消后 seg_1.inPhotoId 不变', 'afterCancel', getSegmentById(afterCancel, 'seg_1')?.inPhotoId, origInId);
        ac.equal('取消后 seg_1.outPhotoId 不变', 'afterCancel', getSegmentById(afterCancel, 'seg_1')?.outPhotoId, origOutId);
        ac.equal('取消后原上班照 purpose 仍为 clock_in', 'afterCancel', getPhotoById(afterCancel, origInId)?.purpose, 'clock_in');

        // (B) Confirm -> unbind in slot, bind origInId to out slot, preserve origOutId
        await changePhotoPurposeViaUi(cdp, date, origInId, 'clock_out', {
          modalSteps: [{ action: 'confirm' }],
        });
        const afterChange = await inspectDateSnapshot(cdp, date);
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        const afterBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterCancel, afterChange, afterSave, afterReload };

        ac.equal('Blob 总数完全不变', 'afterReload', afterBlobs, beforeBlobs);
        for (const [phase, snap] of [
          ['afterChange', afterChange],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          const keptOut = getPhotoById(snap, origOutId);
          ac.equal('照片总数保持 2', phase, snap.raw.photos.length, 2);
          ac.equal('工时上班时间不变', phase, seg?.clockIn, '08:00');
          ac.equal('工时下班时间不变', phase, seg?.clockOut, '17:00');
          ac.equal('原上班槽已解除为 null', phase, seg?.inPhotoId, null);
          ac.equal('原上班槽状态=missing_photo', phase, seg?.inPhotoState, 'missing_photo');
          ac.equal('下班槽绑定原上班照 ID', phase, seg?.outPhotoId, origInId);
          ac.equal('下班槽状态=present', phase, seg?.outPhotoState, 'present');
          ac.equal('原上班照 purpose=clock_out', phase, getPhotoById(snap, origInId)?.purpose, 'clock_out');
          ac.equal('原上班照 takenTime 保留 08:00', phase, getPhotoById(snap, origInId)?.takenTime, '08:00');
          ac.ok('原下班照元数据与 Blob 保留', phase, Boolean(keptOut?.hasBlob && keptOut?.blobValid), 'preserved original out blob', keptOut);
          ac.equal('derived.hasMissingPhoto=true', phase, snap.derived.hasMissingPhoto, true);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Purpose-Change P5: Bound clock_in photo changed to ordinary field attachment ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P5',
      name: '已绑定上班照改为外勤附件（正确解绑并保持工时与原件）',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(21);
        await openDrawer(cdp, date);
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '17:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await uploadPhoto(cdp, date, photos.p5In, { inputSelector: '[data-testid="btn-patch-photo-in"]' });
        await uploadPhoto(cdp, date, photos.p5Out, { inputSelector: '[data-testid="btn-patch-photo-out"]' });
        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const origInId = getSegmentById(before, 'seg_1').inPhotoId;
        const origOutId = getSegmentById(before, 'seg_1').outPhotoId;

        await changePhotoPurposeViaUi(cdp, date, origInId, 'field');
        const afterChange = await inspectDateSnapshot(cdp, date);
        await clickSaveDay(cdp);
        const afterSave = await inspectDateSnapshot(cdp, date);
        await reloadAndGoCalendar(cdp);
        await openDrawer(cdp, date);
        const afterReload = await inspectDateSnapshot(cdp, date);
        const afterBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterChange, afterSave, afterReload };

        ac.equal('Blob 总数完全不变', 'afterReload', afterBlobs, beforeBlobs);
        for (const [phase, snap] of [
          ['afterChange', afterChange],
          ['afterSave', afterSave],
          ['afterReload', afterReload],
        ]) {
          const seg = getSegmentById(snap, 'seg_1');
          ac.equal('照片总数保持 2', phase, snap.raw.photos.length, 2);
          ac.equal('seg_1.inPhotoId 已解除为 null', phase, seg?.inPhotoId, null);
          ac.equal('seg_1.inPhotoState=missing_photo', phase, seg?.inPhotoState, 'missing_photo');
          ac.equal('seg_1.outPhotoId 不受影响', phase, seg?.outPhotoId, origOutId);
          ac.equal('seg_1.clockIn/Out 未变', phase, `${seg?.clockIn}-${seg?.clockOut}`, '08:00-17:00');
          ac.equal('原照 purpose=field', phase, getPhotoById(snap, origInId)?.purpose, 'field');
          ac.equal('原照 takenTime 保留 08:00', phase, getPhotoById(snap, origInId)?.takenTime, '08:00');
          ac.equal('derived.hasMissingPhoto=true', phase, snap.derived.hasMissingPhoto, true);
          checkValidBlobs(ac, phase, snap);
          checkNoMultiBind(ac, phase, snap);
        }
      },
    }),
  );

  // ── Purpose-Change P7: No saved record & unsaved added segment block changing field -> clock_in ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'P7',
      name: '无已保存班次或有未保存新增段时阻止附件改上班照',
      category: 'purpose',
      fn: async (ac, entry) => {
        const date = d(22);
        await openDrawer(cdp, date);
        await selectAttachPurpose(cdp, '外勤');
        await uploadPhoto(cdp, date, photos.p7Field);
        const before = await inspectDateSnapshot(cdp, date);
        const beforeBlobs = await getTotalBlobCount(cdp);
        const pid = before.raw.photos[0]?.id;

        // (A) No saved record -> must block explicitly
        const noRecRun = await changePhotoPurposeViaUi(cdp, date, pid, 'clock_in', {
          modalSteps: [{ testId: 'day-photo-need-save-ack' }],
        });
        const afterNoRec = await inspectDateSnapshot(cdp, date);
        ac.equal('无班次时弹出先保存提示', 'noRecord', noRecRun.modals[0]?.title, '请先保存班次');
        ac.equal('无班次时未偷偷建记录', 'noRecord', afterNoRec.raw.record, null);
        ac.equal('无班次时 purpose 保持 field', 'noRecord', getPhotoById(afterNoRec, pid)?.purpose, 'field');

        // (B) Save seg_1 then add unsaved seg_2 -> must still block & keep draft time
        await setInputVal(cdp, '[data-testid="detail-clock-in"]', '08:00');
        await setInputVal(cdp, '[data-testid="detail-clock-out"]', '12:00');
        await clickSaveDay(cdp);

        await openDrawer(cdp, date);
        await cdp.evalJson(`document.querySelector('[data-testid="detail-add-segment"]').click();`);
        await cdp.waitFor(`document.querySelector('[data-testid="detail-seg-2-in"]')`, 5000, '第二段输入框');
        await setInputVal(cdp, '[data-testid="detail-seg-2-in"]', '13:00');
        await setInputVal(cdp, '[data-testid="detail-seg-2-out"]', '17:00');

        const unsavedRun = await changePhotoPurposeViaUi(cdp, date, pid, 'clock_in', {
          modalSteps: [{ testId: 'day-photo-need-save-ack' }],
        });
        const afterUnsaved = await inspectDateSnapshot(cdp, date);
        const draftSeg2 = await cdp.evalJson(`return {
          inVal: document.querySelector('[data-testid="detail-seg-2-in"]')?.value || '',
          outVal: document.querySelector('[data-testid="detail-seg-2-out"]')?.value || '',
        };`);
        const afterBlobs = await getTotalBlobCount(cdp);
        await closeDrawer(cdp);
        entry.snapshots = { before, afterNoRec, afterUnsaved };

        ac.equal('未保存新增段时弹出先保存提示', 'unsavedSeg2', unsavedRun.modals[0]?.title, '请先保存班次');
        ac.equal('未保存新增段时 purpose 保持 field', 'unsavedSeg2', getPhotoById(afterUnsaved, pid)?.purpose, 'field');
        ac.equal('未保存新增段时 seg_1.inPhotoId 保持 null', 'unsavedSeg2', getSegmentById(afterUnsaved, 'seg_1')?.inPhotoId, null);
        ac.equal('拦截后草稿第二段上班时间未丢', 'unsavedSeg2', draftSeg2.inVal, '13:00');
        ac.equal('拦截后草稿第二段下班时间未丢', 'unsavedSeg2', draftSeg2.outVal, '17:00');
        ac.equal('全程 Blob 总数不变', 'unsavedSeg2', afterBlobs, beforeBlobs);
      },
    }),
  );

  // ── Integration I2: updatePhotoPurposeTransaction guards & idempotency ──
  scenarioResults.push(
    await runScenario(ctx, {
      id: 'I2',
      name: '[INTEGRATION] updatePhotoPurpose 双向保护、歧义拦截与幂等性校验',
      category: 'integration',
      fn: async (ac, entry) => {
        const p3Date = d(19); // 2 saved segments, all 4 slots occupied + 1 unbound photo (now seg_2:in)
        const p5Date = d(21); // 1 saved segment, out bound + 1 field photo
        const p3Before = await inspectDateSnapshot(cdp, p3Date);
        const p5Before = await inspectDateSnapshot(cdp, p5Date);
        const blobsBefore = await getTotalBlobCount(cdp);

        const s1InId = getSegmentById(p3Before, 'seg_1').inPhotoId;
        const s2InId = getSegmentById(p3Before, 'seg_2').inPhotoId;
        const fieldIdOnP5 = p5Before.raw.photos.find((p) => p.purpose === 'field').id;
        const outIdOnP5 = getSegmentById(p5Before, 'seg_1').outPhotoId;

        const txResults = await cdp.evalJson(`
          const tryCall = async (label, params) => {
            try {
              const res = await window.__workhoursApp.updatePhotoPurpose(params);
              return { label, threw: false, unchanged: Boolean(res?.unchanged), code: null };
            } catch (err) {
              return { label, threw: true, unchanged: false, code: err?.code || null, message: err?.message || String(err) };
            }
          };
          return [
            await tryCall('occupied_without_allow', {
              photoId: ${JSON.stringify(fieldIdOnP5)},
              purpose: 'clock_out',
              segmentId: 'seg_1',
              slot: 'out',
              expectedSourcePurpose: 'field',
              expectedSourceBinding: null,
            }),
            await tryCall('expected_target_mismatch', {
              photoId: ${JSON.stringify(fieldIdOnP5)},
              purpose: 'clock_out',
              segmentId: 'seg_1',
              slot: 'out',
              expectedPhotoId: 'photo_wrong_target',
              allowReplace: true,
              expectedSourcePurpose: 'field',
              expectedSourceBinding: null,
            }),
            await tryCall('source_binding_mismatch', {
              photoId: ${JSON.stringify(s1InId)},
              purpose: 'field',
              expectedSourcePurpose: 'clock_in',
              expectedSourceBinding: { segmentId: 'seg_2', slot: 'in' },
            }),
            await tryCall('source_purpose_mismatch', {
              photoId: ${JSON.stringify(outIdOnP5)},
              purpose: 'field',
              expectedSourcePurpose: 'clock_in',
            }),
            await tryCall('ambiguous_multi_segment', {
              photoId: ${JSON.stringify(s2InId)},
              purpose: 'clock_out',
            }),
            await tryCall('idempotent_same_slot', {
              photoId: ${JSON.stringify(s1InId)},
              purpose: 'clock_in',
              segmentId: 'seg_1',
              slot: 'in',
              expectedPhotoId: ${JSON.stringify(s1InId)},
              allowReplace: false,
              expectedSourcePurpose: 'clock_in',
              expectedSourceBinding: { segmentId: 'seg_1', slot: 'in' },
            }),
          ];
        `);
        const p3After = await inspectDateSnapshot(cdp, p3Date);
        const p5After = await inspectDateSnapshot(cdp, p5Date);
        const blobsAfter = await getTotalBlobCount(cdp);
        entry.notes.push({ txResults });

        const byLabel = Object.fromEntries(txResults.map((x) => [x.label, x]));
        ac.equal('无 allowReplace 拒占槽', 'afterTx', byLabel.occupied_without_allow.code, 'SLOT_OCCUPIED');
        ac.equal('expectedPhotoId 不匹配拒绝', 'afterTx', byLabel.expected_target_mismatch.code, 'EXPECTED_PHOTO_MISMATCH');
        ac.equal('来源绑定不匹配拒绝', 'afterTx', byLabel.source_binding_mismatch.code, 'SOURCE_BINDING_MISMATCH');
        ac.equal('来源用途不匹配拒绝', 'afterTx', byLabel.source_purpose_mismatch.code, 'SOURCE_PURPOSE_MISMATCH');
        ac.equal('多段未指定 segmentId 拒绝', 'afterTx', byLabel.ambiguous_multi_segment.code, 'AMBIGUOUS_TARGET_SEGMENT');
        ac.equal('同照片同目标重复调用幂等', 'afterTx', byLabel.idempotent_same_slot.threw === false && byLabel.idempotent_same_slot.unchanged === true, true);
        ac.equal('P3 原 seg_1:in 不变', 'afterTx', getSegmentById(p3After, 'seg_1').inPhotoId, s1InId);
        ac.equal('P5 原 field 用途不变', 'afterTx', getPhotoById(p5After, fieldIdOnP5).purpose, 'field');
        ac.equal('P5 原 out 绑定不变', 'afterTx', getSegmentById(p5After, 'seg_1').outPhotoId, outIdOnP5);
        ac.equal('全程全局 Blob 总数不变', 'afterTx', blobsAfter, blobsBefore);
      },
    }),
  );

  const coreResults = scenarioResults.filter((r) => r.category === 'core');
  const edgeResults = scenarioResults.filter((r) => r.category === 'edge');
  const purposeResults = scenarioResults.filter((r) => r.category === 'purpose');
  const integrationResults = scenarioResults.filter((r) => r.category === 'integration');
  const errorCount = scenarioResults.filter((r) => r.status === 'ERROR').length;
  const blockedCount = scenarioResults.filter((r) => r.status === 'BLOCKED').length;
  const failCount = scenarioResults.filter((r) => r.status === 'FAIL').length;
  const passCount = scenarioResults.filter((r) => r.status === 'PASS').length;

  let exitCode = EXIT_CODE.PASS;
  if (errorCount > 0 || blockedCount > 0) {
    exitCode = EXIT_CODE.INFRA_ERROR;
  } else if (failCount > 0) {
    exitCode = EXIT_CODE.BUSINESS_FAIL;
  }

  report = {
    meta: {
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - suiteStartMs,
      nodeVersion: process.version,
      nodeExecPath: process.execPath,
      chromeBin,
      appUrl,
      currentYm,
      runDir: dirs.runDir,
      reportPath: dirs.reportPath,
      photoDir: dirs.photoDir,
      screenshotDir: dirs.screenshotDir,
      exitCode,
      pageExceptions: cdp.pageExceptions,
      consoleErrors: cdp.consoleErrors,
      viteStderr,
    },
    summary: {
      total: scenarioResults.length,
      pass: passCount,
      fail: failCount,
      error: errorCount,
      blocked: blockedCount,
      core: Object.fromEntries(coreResults.map((r) => [r.id, r.status])),
      edge: Object.fromEntries(edgeResults.map((r) => [r.id, r.status])),
      purpose: Object.fromEntries(purposeResults.map((r) => [r.id, r.status])),
      integration: Object.fromEntries(integrationResults.map((r) => [r.id, r.status])),
    },
    scenarios: scenarioResults,
  };

  fs.writeFileSync(dirs.reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log(`\n=== E2E 日历补照回归测试摘要 (${report.meta.elapsedMs}ms) ===`);
  for (const r of scenarioResults) {
    const detail = r.status === 'FAIL'
      ? ` (${r.failures.length} 项断言失败: ${r.failures[0].assertionName})`
      : r.status === 'ERROR' || r.status === 'BLOCKED'
        ? ` (${String(r.error).split('\n')[0]})`
        : '';
    console.log(`[${r.status.padEnd(7)}] ${r.id} ${r.name} — ${r.elapsedMs}ms${detail}`);
  }
  console.log(`核心: ${JSON.stringify(report.summary.core)}`);
  console.log(`边界: ${JSON.stringify(report.summary.edge)}`);
  console.log(`用途: ${JSON.stringify(report.summary.purpose)}`);
  console.log(`集成: ${JSON.stringify(report.summary.integration)}`);
  console.log(`项目外报告: ${dirs.reportPath}`);
  console.log(`退出码: ${exitCode}`);
} catch (err) {
  fatalError = err;
  console.error('[INFRA_ERROR]', err?.stack || err?.message || String(err));
  if (dirs) {
    const errReport = {
      meta: {
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - suiteStartMs,
        nodeVersion: process.version,
        nodeExecPath: process.execPath,
        runDir: dirs.runDir,
        reportPath: dirs.reportPath,
        exitCode: EXIT_CODE.INFRA_ERROR,
      },
      fatalError: err?.stack || err?.message || String(err),
    };
    fs.writeFileSync(dirs.reportPath, JSON.stringify(errReport, null, 2), 'utf8');
    console.error(`项目外错误报告: ${dirs.reportPath}`);
  }
} finally {
  cleanupProcesses();
  if (dirs) {
    safeRemoveOwnTempDir(dirs.runDir, dirs.userDataDir);
  }
}

process.exit(fatalError ? EXIT_CODE.INFRA_ERROR : (report?.meta?.exitCode ?? EXIT_CODE.INFRA_ERROR));

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const FORBIDDEN_JARGON = [
  'ruleSnapshot',
  'schemaVersion',
  'IndexedDB',
  'EXIF',
  'WASM',
  'Blob',
  'UTC',
  'RFC',
  'Worker',
  'SIMD',
  'localStorage',
  'Service Worker',
];

const MOCK_GEOCODE_ADDRESS = '北京市朝阳区建国路88号';

async function loadPlaywrightChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_NODE_DRIVER,
    '/opt/pyenv/versions/3.12.16/lib/python3.12/site-packages/playwright/driver/package/index.mjs',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      if (mod?.chromium) {
        return mod.chromium;
      }
    }
  }

  try {
    const mod = await import('playwright');
    if (mod?.chromium) {
      return mod.chromium;
    }
  } catch {
    // fall through
  }

  throw new Error('Playwright Node driver not found');
}

function findChromiumExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }

  const msRoot = '/opt/ms-playwright';
  if (fs.existsSync(msRoot)) {
    const dirs = fs
      .readdirSync(msRoot)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const full = path.join(msRoot, dir, sub);
        if (fs.existsSync(full)) {
          return full;
        }
      }
    }
  }

  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }

  return undefined;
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

async function waitForServerReady(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Preview server did not become ready at ${url} within ${timeoutMs}ms`);
}

function isAllowedLocalUrl(rawUrl, allowedOrigin) {
  if (!rawUrl) return true;
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
    return true;
  }
  try {
    const u = new URL(rawUrl);
    if (u.origin === allowedOrigin) return true;
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

function isReverseGeocodeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === 'nominatim.openstreetmap.org' || u.hostname === 'api.bigdatacloud.net'
    );
  } catch {
    return false;
  }
}

async function createSyntheticImageBuffer(
  page,
  { width = 800, height = 600, bg = '#d9e6df', lines = [], mime = 'image/png', accent = '#5f8575' } = {},
) {
  const base64 = await page.evaluate(
    async ({ width: w, height: h, bg: fillBg, lines: textLines, mime: outMime, accent: acc }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = fillBg;
      ctx.fillRect(0, 0, w, h);

      if (textLines.length === 0) {
        ctx.fillStyle = '#9bb8ac';
        ctx.fillRect(40, 40, w - 80, Math.round(h * 0.35));
        ctx.fillStyle = acc;
        ctx.beginPath();
        ctx.arc(Math.round(w * 0.65), Math.round(h * 0.6), Math.round(h * 0.18), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = '#000000';
        ctx.font = 'bold 54px "DejaVu Sans Mono", "Liberation Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const lineHeight = 76;
        const startY = h / 2 - ((textLines.length - 1) * lineHeight) / 2;
        textLines.forEach((line, idx) => {
          ctx.fillText(line, w / 2, startY + idx * lineHeight);
        });
      }

      const dataUrl = canvas.toDataURL(outMime, 0.9);
      canvas.width = 0;
      canvas.height = 0;
      return dataUrl.split(',')[1];
    },
    { width, height, bg, lines, mime, accent },
  );

  return Buffer.from(base64, 'base64');
}

async function createWhiteTextWatermarkImageBuffer(
  page,
  { width = 960, height = 720, dateText = '2026-03-17', timeText = '12:41', mime = 'image/jpeg' } = {},
) {
  const base64 = await page.evaluate(
    async ({ width: w, height: h, dateText: dText, timeText: tText, mime: outMime }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      // Simulated daylight construction scene (complex mid-tone photo)
      ctx.fillStyle = '#8fa49a';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#c4b89f';
      ctx.fillRect(0, 0, w, Math.round(h * 0.45));
      // Semi-opaque dark watermark box at bottom-left with crisp white digits (real camera watermark style)
      ctx.fillStyle = 'rgba(18, 24, 28, 0.85)';
      ctx.fillRect(28, h - 180, 440, 150);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 68px "DejaVu Sans Mono", "Liberation Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(tText, 48, h - 166);
      ctx.font = 'bold 34px "DejaVu Sans Mono", "Liberation Mono", monospace';
      ctx.fillText(dText, 48, h - 84);

      const dataUrl = canvas.toDataURL(outMime, 0.92);
      canvas.width = 0;
      canvas.height = 0;
      return dataUrl.split(',')[1];
    },
    { width, height, dateText, timeText, mime },
  );
  return Buffer.from(base64, 'base64');
}

/**
 * Injects an authentic little-endian EXIF APP1 block containing DateTimeOriginal and optional GPS
 * coordinates directly right after SOI (FF D8) of a valid JPEG buffer.
 */
function injectExifIntoJpeg(jpegBuffer, { dateTimeOriginal = null, lat = null, lng = null } = {}) {
  assert.equal(jpegBuffer[0], 0xff);
  assert.equal(jpegBuffer[1], 0xd8);

  const enc = new TextEncoder();
  const hasGps = typeof lat === 'number' && typeof lng === 'number';
  const hasExif = Boolean(dateTimeOriginal);

  const ifd0Tags = [];
  if (hasExif) ifd0Tags.push({ tag: 0x8769 });
  if (hasGps) ifd0Tags.push({ tag: 0x8825 });

  // Layout inside TIFF:
  // 0..7   : TIFF header ('II', 42, 8)
  // 8..    : IFD0
  const ifd0Offset = 8;
  const ifd0Size = 2 + ifd0Tags.length * 12 + 4;
  let cursor = ifd0Offset + ifd0Size;

  const exifIfdOffset = hasExif ? cursor : 0;
  const exifEntries = hasExif
    ? [{ tag: 0x9003, bytes: enc.encode(`${dateTimeOriginal}\0`) }]
    : [];
  const exifIfdSize = hasExif ? 2 + exifEntries.length * 12 + 4 : 0;
  cursor += exifIfdSize;

  const exifDataOffset = cursor;
  const exifDataLen = exifEntries.reduce((s, e) => s + e.bytes.length, 0);
  cursor += exifDataLen;

  const gpsIfdOffset = hasGps ? cursor : 0;
  const gpsEntryCount = hasGps ? 4 : 0;
  const gpsIfdSize = hasGps ? 2 + gpsEntryCount * 12 + 4 : 0;
  cursor += gpsIfdSize;

  const gpsLatOffset = cursor;
  const gpsLngOffset = cursor + 24;
  if (hasGps) cursor += 48;

  const tiff = new Uint8Array(cursor);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifd0Offset, true);

  // IFD0
  view.setUint16(ifd0Offset, ifd0Tags.length, true);
  ifd0Tags.forEach((entry, idx) => {
    const pos = ifd0Offset + 2 + idx * 12;
    view.setUint16(pos, entry.tag, true);
    view.setUint16(pos + 2, 4, true); // LONG
    view.setUint32(pos + 4, 1, true);
    view.setUint32(pos + 8, entry.tag === 0x8769 ? exifIfdOffset : gpsIfdOffset, true);
  });
  view.setUint32(ifd0Offset + 2 + ifd0Tags.length * 12, 0, true);

  // ExifIFD
  if (hasExif) {
    view.setUint16(exifIfdOffset, exifEntries.length, true);
    let dataPos = exifDataOffset;
    exifEntries.forEach((entry, idx) => {
      const pos = exifIfdOffset + 2 + idx * 12;
      view.setUint16(pos, entry.tag, true);
      view.setUint16(pos + 2, 2, true); // ASCII
      view.setUint32(pos + 4, entry.bytes.length, true);
      view.setUint32(pos + 8, dataPos, true);
      tiff.set(entry.bytes, dataPos);
      dataPos += entry.bytes.length;
    });
    view.setUint32(exifIfdOffset + 2 + exifEntries.length * 12, 0, true);
  }

  // GPSIFD
  if (hasGps) {
    const toDms = (degVal) => {
      const abs = Math.abs(degVal);
      const d = Math.floor(abs);
      const remMin = (abs - d) * 60;
      const m = Math.floor(remMin);
      const s = Math.round((remMin - m) * 60 * 1000);
      return [
        [d, 1],
        [m, 1],
        [s, 1000],
      ];
    };
    const writeRationals = (offset, pairs) => {
      pairs.forEach(([num, den], i) => {
        view.setUint32(offset + i * 8, num, true);
        view.setUint32(offset + i * 8 + 4, den, true);
      });
    };

    view.setUint16(gpsIfdOffset, 4, true);
    // Tag 0x0001: GPSLatitudeRef ('N'\0 or 'S'\0)
    let p = gpsIfdOffset + 2;
    view.setUint16(p, 0x0001, true);
    view.setUint16(p + 2, 2, true);
    view.setUint32(p + 4, 2, true);
    tiff[p + 8] = lat >= 0 ? 0x4e : 0x53;
    tiff[p + 9] = 0;

    // Tag 0x0002: GPSLatitude (3 RATIONALs)
    p += 12;
    view.setUint16(p, 0x0002, true);
    view.setUint16(p + 2, 5, true);
    view.setUint32(p + 4, 3, true);
    view.setUint32(p + 8, gpsLatOffset, true);
    writeRationals(gpsLatOffset, toDms(lat));

    // Tag 0x0003: GPSLongitudeRef ('E'\0 or 'W'\0)
    p += 12;
    view.setUint16(p, 0x0003, true);
    view.setUint16(p + 2, 2, true);
    view.setUint32(p + 4, 2, true);
    tiff[p + 8] = lng >= 0 ? 0x45 : 0x57;
    tiff[p + 9] = 0;

    // Tag 0x0004: GPSLongitude (3 RATIONALs)
    p += 12;
    view.setUint16(p, 0x0004, true);
    view.setUint16(p + 2, 5, true);
    view.setUint32(p + 4, 3, true);
    view.setUint32(p + 8, gpsLngOffset, true);
    writeRationals(gpsLngOffset, toDms(lng));

    view.setUint32(gpsIfdOffset + 2 + 4 * 12, 0, true);
  }

  const exifHeader = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const app1Len = 2 + exifHeader.length + tiff.length;
  const app1Header = Buffer.from([0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff]);

  return Buffer.concat([
    jpegBuffer.subarray(0, 2),
    app1Header,
    exifHeader,
    Buffer.from(tiff),
    jpegBuffer.subarray(2),
  ]);
}

async function readDownloadText(download) {
  const filePath = await download.path();
  assert.ok(filePath, 'Download path should exist');
  return fs.readFileSync(filePath, 'utf8');
}

async function assertNoForbiddenJargon(page, contextLabel, violations = null) {
  const visibleText = await page.evaluate(() => document.body.innerText || '');
  const found = [];
  for (const term of FORBIDDEN_JARGON) {
    const re = new RegExp(`\\b${term.replace(/\s+/g, '\\s+')}\\b`, 'i');
    if (re.test(visibleText)) {
      found.push(term);
    }
  }
  if (found.length > 0 && Array.isArray(violations)) {
    violations.push(`[${contextLabel}]: ${found.join(', ')}`);
    return;
  }
  assert.deepEqual(
    found,
    [],
    `[${contextLabel}] Forbidden technical jargon found in visible UI: ${found.join(', ')}`,
  );
}

async function runAudit() {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const viteBin = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const previewProc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    },
  );

  let serverLogs = '';
  previewProc.stdout.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });
  previewProc.stderr.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });

  let browser = null;
  const results = [];

  const recordPass = (name, detail) => {
    results.push({ name, detail });
    console.log(`  ✔ ${name}: ${detail}`);
  };

  try {
    await waitForServerReady(baseUrl, 15000);
    console.log(`[e2e-audit] Temporary preview server running at ${baseUrl}`);

    const chromium = await loadPlaywrightChromium();
    const executablePath = findChromiumExecutable();
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      acceptDownloads: true,
      serviceWorkers: 'allow',
    });

    const allRequests = [];
    const unexpectedExternalRequests = [];
    const mockedGeocodeRequests = [];
    let offlinePhase = false;
    const offlineExternalRequests = [];
    const consoleErrors = [];
    const pageErrors = [];
    const jargonViolations = [];

    // Intercept EVERY request at context level:
    // - Local assets -> continue
    // - Reverse geocode (Nominatim/BigDataCloud) -> mock Chinese street address when online; fail if called offline!
    // - ANY other external URL -> record & abort!
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      allRequests.push(reqUrl);
      if (isAllowedLocalUrl(reqUrl, baseUrl)) {
        await route.continue();
        return;
      }
      if (isReverseGeocodeUrl(reqUrl)) {
        if (offlinePhase) {
          offlineExternalRequests.push(reqUrl);
          await route.abort('internetdisconnected');
          return;
        }
        mockedGeocodeRequests.push(reqUrl);
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({
            address: {
              city: '北京市',
              city_district: '朝阳区',
              road: '建国路',
              house_number: '88',
            },
          }),
        });
        return;
      }
      unexpectedExternalRequests.push(reqUrl);
      await route.abort('blockedbyclient');
    });

    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });

    // Install configurable camera & geolocation stubs for deterministic headless testing
    await page.addInitScript(() => {
      window.__e2eMocks = {
        geoMode: 'denied', // 'ok' | 'denied' | 'timeout'
        camMode: 'ok', // 'ok' | 'denied'
        lat: 39.9087,
        lng: 116.4697,
      };

      const fakeGeolocation = {
        getCurrentPosition(successCb, errorCb) {
          const m = window.__e2eMocks;
          setTimeout(() => {
            if (m.geoMode === 'ok') {
              successCb({
                coords: {
                  latitude: m.lat,
                  longitude: m.lng,
                  accuracy: 12,
                },
                timestamp: Date.now(),
              });
            } else if (m.geoMode === 'denied') {
              errorCb?.({ code: 1, message: 'User denied Geolocation' });
            } else {
              errorCb?.({ code: 3, message: 'Timeout expired' });
            }
          }, 20);
        },
      };
      try {
        Object.defineProperty(navigator, 'geolocation', {
          configurable: true,
          value: fakeGeolocation,
        });
      } catch {
        // fallback if already configurable
      }

      const fakeMediaDevices = {
        async getUserMedia() {
          if (window.__e2eMocks.camMode === 'denied') {
            const err = new DOMException('Permission denied', 'NotAllowedError');
            throw err;
          }
          const c = document.createElement('canvas');
          c.width = 640;
          c.height = 480;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#2d4b42';
          ctx.fillRect(0, 0, 640, 480);
          ctx.fillStyle = '#e7f1ec';
          ctx.fillRect(60, 80, 520, 140);
          return c.captureStream(10);
        },
      };
      try {
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: fakeMediaDevices,
        });
      } catch {
        // ignore
      }
    });

    // -----------------------------------------------------------------------
    // 1. Load app + Home UI audit (strictly 3 tabs, 调休 button, zero jargon, SW ready)
    // -----------------------------------------------------------------------
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('.tab-bar .tab-btn');

    const tabLabels = await page.locator('.tab-bar .tab-btn').allInnerTexts();
    assert.deepEqual(
      tabLabels.map((t) => t.trim()),
      ['打卡', '日历', '设置'],
      'Bottom navigation must have strictly 3 tabs: 打卡, 日历, 设置',
    );
    assert.equal(await page.locator('[data-testid="btn-comp-off"]').count(), 1, 'Home must have 调休 button');
    assert.equal(await page.locator('[data-testid="btn-no-work"]').count(), 0, 'Home must NOT have 到场没活干 button');
    await assertNoForbiddenJargon(page, 'Home Tab', jargonViolations);

    const swState = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false };
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      const cacheNames = await caches.keys();
      return {
        supported: true,
        active: Boolean(reg?.active),
        cacheCount: cacheNames.length,
      };
    });
    assert.equal(swState.active, true, 'Service Worker should register and activate cleanly');
    recordPass(
      'Home UI & SW Audit',
      `3 tabs [${tabLabels.map((t) => t.trim()).join('/')}], 调休 present, 0 forbidden jargon, SW active (${swState.cacheCount} cache)`,
    );

    const screenshotDir = process.env.E2E_SCREENSHOT_DIR || '';
    const captureShot = async (name) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.waitForTimeout(240);
      await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), fullPage: false });
    };

    await captureShot('01_home');

    // -----------------------------------------------------------------------
    // 2. Fullscreen Camera + Flip + Radio Time Calibration OFF vs ON + Redline Overtime Split (16:00-20:00 = 1h reg + 3h OT)
    // -----------------------------------------------------------------------
    // 2a: Verify default Radio 关闭 (allowClockTimeEdit === false): fullscreen camera mounts on body, flips lens cleanly without mirroring watermark
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.waitForSelector('[data-testid="camera-live-watermark"]');
    await assertNoForbiddenJargon(page, 'Clock-In Fullscreen Camera (Locked)', jargonViolations);

    const camOverlayRect = await page.evaluate(() => {
      const ov = document.querySelector('[data-testid="camera-fullscreen-overlay"]');
      const r = ov?.getBoundingClientRect();
      return { width: Math.round(r?.width || 0), height: Math.round(r?.height || 0), parent: ov?.parentElement?.tagName };
    });
    assert.equal(camOverlayRect.parent, 'BODY', 'Fullscreen camera overlay must mount directly on document.body');
    assert.ok(camOverlayRect.width >= 388 && camOverlayRect.height >= 840, `Expected fullscreen overlay >=388x840, got ${JSON.stringify(camOverlayRect)}`);

    // Flip camera -> video mirrored, watermark NEVER mirrored!
    await page.getByTestId('btn-flip-camera').click();
    await page.waitForFunction(() =>
      document.querySelector('.camera-fullscreen-overlay .camera-video')?.classList.contains('camera-video-mirrored'),
    );
    const wmTransform = await page.evaluate(() =>
      getComputedStyle(document.querySelector('[data-testid="camera-live-watermark"]')).transform,
    );
    assert.equal(wmTransform, 'none', `Live watermark must NEVER be mirrored on front camera (got: ${wmTransform})`);
    await captureShot('02_fullscreen_camera');
    await page.getByTestId('btn-flip-camera').click();
    await page.waitForFunction(() =>
      !document.querySelector('.camera-fullscreen-overlay .camera-video')?.classList.contains('camera-video-mirrored'),
    );

    assert.equal(await page.locator('[data-testid="camera-calibrate-bar"]').count(), 0);
    assert.equal(await page.locator('[data-testid="btn-close-camera-edit-time"]').count(), 0);
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]', { state: 'detached' });
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    // 2b: Enable time calibration Radio 开启 in Settings, verify live camera calibration sync + 改时间 -> 重开相机拍水印
    await page.getByTestId('tab-settings').click();
    await page.waitForSelector('[data-testid="radio-time-calibration-off"]');
    assert.equal(await page.getByTestId('radio-time-calibration-off').isChecked(), true, 'Default radio must be 关闭');
    // Problem 4: Settings MUST NOT contain 「休假 / 补班表」
    const settingsInitialText = await page.evaluate(() => document.body.innerText || '');
    assert.equal(
      settingsInitialText.includes('休假 / 补班表'),
      false,
      'Problem 4: Settings tab must NOT render 休假 / 补班表 section',
    );
    // Problem 6: Settings 常用地点 supports 手动添加 even when list is empty
    await page.getByTestId('input-manual-location-name').fill('宁波海曙中山路工地');
    await page.getByTestId('btn-add-manual-location').click();
    await page.waitForFunction(() =>
      (document.body.innerText || '').includes('宁波海曙中山路工地'),
    );
    await captureShot('05_settings');

    await page.getByTestId('radio-time-calibration-on').check();
    await page.waitForFunction(
      () => window.__workhoursStore.getState().settings.allowClockTimeEdit === true,
    );

    await page.getByTestId('tab-home').click();
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-calibrate-time-input"]');
    await page.getByTestId('camera-calibrate-time-input').fill('15:45');
    const liveCalWmTime = (await page.locator('[data-role="live-wm-time"]').innerText()).trim();
    assert.equal(liveCalWmTime, '15:45:00', `Inline camera calibration MUST sync watermark live to 15:45:00 (got: ${liveCalWmTime})`);

    await page.waitForSelector('[data-testid="btn-close-camera-edit-time"]');
    await page.getByTestId('btn-close-camera-edit-time').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]', { state: 'detached' });
    await page.waitForSelector('[data-testid="btn-reopen-camera-watermark"]');
    assert.equal(await page.getByTestId('clock-in-time').isDisabled(), false, 'Time input must unlock after 改时间');
    await page.getByTestId('clock-work-date').fill('2026-03-11');
    await page.getByTestId('clock-in-time').fill('16:00');
    await page.getByTestId('btn-reopen-camera-watermark').click();
    await page.waitForSelector('[data-testid="camera-live-watermark"]');
    const lockedWmTime = (await page.locator('[data-role="live-wm-time"]').innerText()).trim();
    assert.equal(lockedWmTime, '16:00:00', `Reopened camera watermark MUST lock to edited time 16:00:00 (got: ${lockedWmTime})`);
    await page.getByTestId('btn-snap-photo').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]', { state: 'detached' });
    await page.waitForSelector('[data-testid="compact-photo-preview"]');
    await captureShot('03_clock_in_compact_preview');
    await page.getByTestId('confirm-clock-in').click();
    await page.waitForSelector('[data-testid="post-capture-share-sheet"]');
    await page.getByTestId('btn-finish-share').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    // Settle 2026-03-11 (Wed) 16:00-20:00 -> 1小时 normal + 3小时 overtime (total 4小时)
    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 11, 16, 5, 0, 0).getTime());
    });
    await page.waitForSelector('[data-testid="active-shift-card"]');
    await page.getByTestId('btn-clock-out').click();
    await page.waitForSelector('[data-testid="btn-close-camera-edit-time"]');
    await page.getByTestId('btn-close-camera-edit-time').click();
    await page.getByTestId('clock-out-time').fill('20:00');
    const otTotalText = (await page.getByTestId('clock-out-preview-hours').innerText()).trim();
    const otBreakdown = (await page.getByTestId('clock-out-preview-breakdown').innerText()).trim();
    assert.equal(otTotalText, '4小时', `16:00-20:00 total should be 4小时 (got: ${otTotalText})`);
    assert.ok(
      otBreakdown.includes('正常 1小时') && otBreakdown.includes('加班 3小时'),
      `16:00-20:00 must split 正常 1小时 · 加班 3小时 (got: ${otBreakdown})`,
    );
    await page.getByTestId('confirm-clock-out').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="stat-today"]')?.textContent?.trim() === '4小时',
    );
    await page.evaluate(async () => {
      await window.__workhoursStore.resetAppTime();
      await window.__workhoursStore.updateSettings({ allowClockTimeEdit: false });
    });
    recordPass(
      'Problems 2, 4, 6 & Overtime Redline (Fullscreen Camera Flip, No 休假表, Manual Location, 16:00-20:00)',
      `Fullscreen 100dvh camera + un-mirrored watermark flip OK; Settings 休假表 removed + 手动添加 location saved; 16:00-20:00 = 4小时 (${otBreakdown})`,
    );

    // -----------------------------------------------------------------------
    // 3. Problems 1, 5, 6: Gallery Import — Clean UI, Zero False Dup, Offline Ningbo EXIF GPS (Zero Jiangxi/Beijing Leak)
    // -----------------------------------------------------------------------
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="gallery-import-input"]');
    assert.equal(await page.locator('[data-testid="direct-capture-input"]').count(), 0);

    // 3a: Plain photo with NO EXIF, NO watermark -> MUST clear time, clear stale location, show ONLY lightweight inline prompt (NO gray hint box, NO candidate pill blocks)
    const plainNoMetaBuf = await createSyntheticImageBuffer(page, {
      width: 640,
      height: 480,
      bg: '#dfe7e2',
      lines: [],
    });
    await page.getByTestId('gallery-import-input').setInputFiles({
      name: 'random_photo.png',
      mimeType: 'image/png',
      buffer: plainNoMetaBuf,
    });
    await page.waitForSelector('[data-testid="gallery-time-unrecognized"]', { timeout: 25000 });
    const unrecognizedText = (await page.getByTestId('gallery-time-unrecognized').innerText()).trim();
    assert.equal(unrecognizedText, '未识别到时间，请手动输入');
    const clockSheetText = await page.locator('.sheet').innerText();
    assert.equal(clockSheetText.includes('相册图片保留原图内容'), false, 'Problem 5: gray photo hint must be removed');
    assert.equal(clockSheetText.includes('点击采用'), false, 'Problem 5: redundant 点击采用 candidate blocks must be removed');
    assert.equal(await page.getByTestId('clock-in-time').isDisabled(), false, 'Gallery import must NEVER lock manual time selection');
    assert.equal(await page.getByTestId('clock-in-time').inputValue(), '', 'Unrecognized photo MUST clear time input');
    assert.equal(await page.getByTestId('clock-location-input').inputValue(), '', 'Unrecognized photo MUST NOT leak cached/live location');
    await page.waitForTimeout(1200);
    assert.equal(await page.getByTestId('clock-in-time').inputValue(), '', 'Live clock tick MUST NOT overwrite cleared photo time');
    await page.getByTestId('delete-preview-photo').click();
    await page.waitForFunction(
      () => document.querySelector('[data-role="preview-wrap"]')?.hidden === true,
    );

    // 3b: White-text watermark (12:41 on dark bar) with conflicting EXIF (19:25) -> OCR extracts 12:41 & strictly outranks EXIF!
    const whiteWmRaw = await createWhiteTextWatermarkImageBuffer(page, {
      dateText: '2026-03-17',
      timeText: '12:41',
      mime: 'image/jpeg',
    });
    const whiteWmWithWrongExif = injectExifIntoJpeg(whiteWmRaw, {
      dateTimeOriginal: '2026:03:17 19:25:00',
    });
    await page.getByTestId('gallery-import-input').setInputFiles({
      name: 'wechat_export_1925.jpg',
      mimeType: 'image/jpeg',
      buffer: whiteWmWithWrongExif,
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="clock-in-time"]')?.value === '12:41',
      null,
      { timeout: 35000 },
    );
    assert.equal(await page.getByTestId('clock-work-date').inputValue(), '2026-03-17');
    await page.getByTestId('delete-preview-photo').click();

    // 3c: Real binary EXIF DateTimeOriginal + Ningbo EXIF GPS (29.8161, 121.5475) -> offline china-geo resolves 浙江省宁波市鄞州区 with ZERO remote geocode calls & ZERO false duplicate!
    const geocodeBeforeGallery = mockedGeocodeRequests.length;
    const rawJpeg = await createSyntheticImageBuffer(page, {
      width: 640,
      height: 480,
      bg: '#d7e3f0',
      accent: '#2c5c8a',
      lines: [],
      mime: 'image/jpeg',
    });
    const ningboExifGpsJpeg = injectExifIntoJpeg(rawJpeg, {
      dateTimeOriginal: '2026:03:16 07:45:10',
      lat: 29.8161,
      lng: 121.5475,
    });
    await page.getByTestId('gallery-import-input').setInputFiles({
      name: '微信图片_20261205140011_81_1.jpg',
      mimeType: 'image/jpeg',
      buffer: ningboExifGpsJpeg,
    });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="clock-in-time"]')?.value === '07:45' &&
        document.querySelector('[data-testid="clock-location-input"]')?.value === '浙江省宁波市鄞州区',
      null,
      { timeout: 30000 },
    );
    assert.equal(await page.getByTestId('clock-work-date').inputValue(), '2026-03-16');
    assert.equal(
      mockedGeocodeRequests.length,
      geocodeBeforeGallery,
      'Gallery photo location recognition MUST be 100% offline (zero remote reverse geocode requests)',
    );

    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });
    recordPass(
      'Problems 1, 5, 6: Clean Gallery UI, Watermark > EXIF & 100% Offline Ningbo GPS',
      'Zero redundant candidate/gray boxes; white-text 12:41 beat EXIF 19:25; Ningbo EXIF GPS -> 浙江省宁波市鄞州区 offline (0 network, 0 leak, 0 false dup)',
    );

    // -----------------------------------------------------------------------
    // 4. Problem 3: Watermark Camera live geolocation + Post-Capture WeChat Share ({ files } ONLY & zero footer overlap)
    // -----------------------------------------------------------------------
    await page.evaluate(() => {
      window.__e2eMocks.geoMode = 'denied';
      window.__e2eMocks.camMode = 'ok';
    });
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-live-watermark"]');
    await page.waitForFunction(
      () => {
        const txt = document.querySelector('[data-testid="live-wm-location"]')?.textContent || '';
        return txt.includes('定位') && txt.includes('已拒绝');
      },
      null,
      { timeout: 5000 },
    );

    await page.evaluate(() => {
      window.__e2eMocks.geoMode = 'ok';
    });
    await page.locator('[data-role="refresh-live-loc"]').click();
    await page.waitForFunction(
      (expectedAddr) =>
        (document.querySelector('[data-testid="live-wm-location"]')?.textContent || '').includes(expectedAddr),
      MOCK_GEOCODE_ADDRESS,
      { timeout: 8000 },
    );
    await assertNoForbiddenJargon(page, 'Watermark Camera Open', jargonViolations);

    await page.getByTestId('btn-snap-photo').click();
    await page.waitForSelector('[data-testid="compact-photo-preview"]');
    await page.getByTestId('clock-work-date').fill('2026-03-10');
    await page.getByTestId('confirm-clock-in').click();

    await page.waitForSelector('[data-testid="post-capture-share-sheet"]');
    await assertNoForbiddenJargon(page, 'Post-Capture Share Sheet', jargonViolations);
    assert.equal(await page.getByTestId('btn-share-watermark').count(), 1);
    assert.equal(await page.getByTestId('btn-download-watermark').count(), 1);
    const shareSheetText = await page.getByTestId('post-capture-share-sheet').innerText();
    assert.ok(
      shareSheetText.includes('下载图片') && shareSheetText.includes('长按上方图片保存'),
      `Share sheet must clearly explain download/long-press fallback (got: ${shareSheetText})`,
    );
    await captureShot('07_share_sheet');

    // Problem 3a: Verify bottom button does NOT obscure share note text & Web Share passes STRICTLY { files: [jpgFile] } ONLY
    const shareCheck = await page.evaluate(async () => {
      const note = document.querySelector('[data-testid="post-capture-share-sheet"] .share-sheet-note');
      const footer = document.querySelector('.sheet .sheet-footer');
      const body = document.querySelector('.sheet .sheet-body');
      if (body) body.scrollTop = body.scrollHeight;
      const noteRect = note?.getBoundingClientRect();
      const footerRect = footer?.getBoundingClientRect();

      let sharedKeys = null;
      let sharedFileType = null;
      let sharedFileName = null;
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        value: (arg) => Array.isArray(arg?.files) && arg.files.length === 1,
      });
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (arg) => {
          sharedKeys = Object.keys(arg);
          sharedFileType = arg.files?.[0]?.type || '';
          sharedFileName = arg.files?.[0]?.name || '';
        },
      });
      document.querySelector('[data-testid="btn-share-watermark"]')?.click();
      await new Promise((r) => setTimeout(r, 80));
      return {
        noteNotCovered: Boolean(noteRect && footerRect && noteRect.bottom <= footerRect.top + 2),
        sharedKeys,
        sharedFileType,
        sharedFileName,
      };
    });
    assert.equal(shareCheck.noteNotCovered, true, 'Share sheet hint note must NOT be covered by bottom footer button');
    assert.deepEqual(shareCheck.sharedKeys, ['files'], `WeChat share must pass STRICTLY { files } only (got: ${JSON.stringify(shareCheck.sharedKeys)})`);
    assert.equal(shareCheck.sharedFileType, 'image/jpeg');
    assert.ok(shareCheck.sharedFileName.endsWith('.jpg'));

    await page.getByTestId('btn-finish-share').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    const savedCamRec = await page.evaluate(() => {
      const s = window.__workhoursStore.getState();
      return {
        rec: s.recordsByDate['2026-03-10'],
        photos: s.photosByDate['2026-03-10'],
      };
    });
    assert.equal(savedCamRec.rec?.locationName, MOCK_GEOCODE_ADDRESS);
    assert.equal(savedCamRec.photos?.length, 1);

    // Camera permission denied -> clear toast warning, zero blank screen
    await page.evaluate(() => {
      window.__e2eMocks.camMode = 'denied';
    });
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="btn-open-camera"]');
    await page.getByTestId('btn-open-camera').click();
    await page.waitForFunction(
      () => (document.body.innerText || '').includes('相机权限已拒绝'),
      null,
      { timeout: 5000 },
    );
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });
    await page.evaluate(() => {
      window.__e2eMocks.camMode = 'ok';
    });
    recordPass(
      'Problem 3: Watermark Camera Geolocation & WeChat { files } Share Sheet',
      `Live reverse-geocoded "${MOCK_GEOCODE_ADDRESS}", Share passed STRICTLY { files: [.jpg] }, bottom hint unobstructed, camera denial non-blocking`,
    );

    // -----------------------------------------------------------------------
    // 5. Batch Import lunch breakdown, offline Ningbo EXIF GPS, 2-seg split, dup block & import -> delete -> re-import!
    // -----------------------------------------------------------------------
    await page.getByTestId('btn-batch-import').click();
    await page.waitForSelector('[data-testid="batch-file-input"]');

    const batchExifInRaw = await createSyntheticImageBuffer(page, {
      width: 640,
      height: 480,
      bg: '#d9ece5',
      accent: '#236b52',
      lines: [],
      mime: 'image/jpeg',
    });
    const batchExifIn = injectExifIntoJpeg(batchExifInRaw, {
      dateTimeOriginal: '2026:03:12 08:00:00',
      lat: 29.8683,
      lng: 121.544,
    });
    const batchOcrOut = await createSyntheticImageBuffer(page, {
      width: 720,
      height: 260,
      bg: '#ffffff',
      lines: ['2026-03-12', '17:30'],
    });
    const batchUndated = await createSyntheticImageBuffer(page, {
      width: 640,
      height: 480,
      bg: '#f2e8da',
      accent: '#9a6830',
      lines: [],
    });

    await page.getByTestId('batch-file-input').setInputFiles([
      { name: 'day12_exif_gps_in.jpg', mimeType: 'image/jpeg', buffer: batchExifIn },
      { name: 'day12_ocr_out.png', mimeType: 'image/png', buffer: batchOcrOut },
      { name: 'undated_plain.png', mimeType: 'image/png', buffer: batchUndated },
    ]);

    await page.waitForSelector('[data-testid="batch-days-section"] .batch-card', { timeout: 45000 });
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="batch-commit-btn"]')?.disabled,
      null,
      { timeout: 45000 },
    );
    await assertNoForbiddenJargon(page, 'Batch Import Auto-Archive Preview', jargonViolations);

    assert.equal(await page.locator('[data-action="resolve-timed"]').count(), 0);
    assert.equal(await page.locator('[data-action="resolve-attachment"]').count(), 0);

    // Verify 2026-03-12 shows Chinese duration (8小时30分), 1h(12-13)/2h(12-14)/自定义 & offline Ningbo EXIF GPS address
    const card12 = page.locator('.batch-card[data-work-date="2026-03-12"]');
    const card12Text = await card12.innerText();
    assert.ok(card12Text.includes('8小时30分'), `2026-03-12 should preview 8小时30分 (got: ${card12Text})`);
    assert.ok(card12Text.includes('扣午休 60 分钟'), `2026-03-12 must explicitly show lunch deduction (got: ${card12Text})`);
    assert.ok(
      card12Text.includes('1h(12-13)') && card12Text.includes('2h(12-14)') && card12Text.includes('自定义'),
      `Batch lunch bar must show 1h(12-13), 2h(12-14), 自定义 (got: ${card12Text})`,
    );
    assert.ok(card12Text.includes('浙江省宁波市海曙区'), `2026-03-12 should show offline Ningbo EXIF GPS address (got: ${card12Text})`);
    assert.equal(await page.locator('[data-testid="batch-pending-item"]').count(), 1);
    await captureShot('06_batch_import');

    // Test custom lunch deduction minutes live recalculation (90m -> 预计 8小时 / 扣午休 90 分钟) then restore 1h(12-13)
    await card12.locator('[data-lunch-preset="custom"]').click();
    await card12.getByTestId('lunch-custom-minutes').fill('90');
    await card12.getByTestId('btn-apply-custom-lunch-minutes').click();
    const card12CustomText = await card12.innerText();
    assert.ok(
      card12CustomText.includes('预计 8小时') && card12CustomText.includes('扣午休 90 分钟'),
      `Custom 90m lunch must recalculate to 预计 8小时 / 扣午休 90 分钟 (got: ${card12CustomText})`,
    );
    await card12.locator('[data-lunch-preset="1h"]').click();

    // Batch #2: 4 photos on 2026-03-19 (for manual 2-segment split) + 1 renamed duplicate of day12_ocr_out.png
    const makeDay19Exif = async (timeStr, accentHex) => {
      const buf = await createSyntheticImageBuffer(page, {
        width: 480,
        height: 360,
        bg: '#e8eef2',
        accent: accentHex,
        lines: [],
        mime: 'image/jpeg',
      });
      return injectExifIntoJpeg(buf, { dateTimeOriginal: `2026:03:19 ${timeStr}:00` });
    };
    const d19p1 = await makeDay19Exif('08:00', '#114433');
    const d19p2 = await makeDay19Exif('12:30', '#225544');
    const d19p3 = await makeDay19Exif('14:00', '#336655');
    const d19p4 = await makeDay19Exif('18:00', '#447766');

    await page.getByTestId('batch-file-input').setInputFiles([
      { name: 'day19_1.jpg', mimeType: 'image/jpeg', buffer: d19p1 },
      { name: 'day19_2.jpg', mimeType: 'image/jpeg', buffer: d19p2 },
      { name: 'day19_3.jpg', mimeType: 'image/jpeg', buffer: d19p3 },
      { name: 'day19_4.jpg', mimeType: 'image/jpeg', buffer: d19p4 },
      { name: 'renamed_duplicate_day12.png', mimeType: 'image/png', buffer: batchOcrOut },
    ]);
    await page.waitForSelector('.batch-card[data-work-date="2026-03-19"]', { timeout: 60000 });
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="batch-commit-btn"]')?.disabled,
      null,
      { timeout: 60000 },
    );

    const dupBannerText = await page.locator('[data-role="dup-warning"]').innerText();
    assert.ok(dupBannerText.includes('已拦截 1 张重复照片'), `Expected duplicate warning, got: ${dupBannerText}`);
    assert.equal(await page.locator('.batch-card[data-work-date="2026-03-12"] .batch-item-row').count(), 2);

    // Toggle 2026-03-19 into 2-segment split!
    const card19 = page.locator('.batch-card[data-work-date="2026-03-19"]');
    await card19.getByTestId('btn-toggle-two-segments').click();
    const card19SplitText = await card19.innerText();
    assert.ok(
      card19SplitText.includes('正常 7小时') &&
        card19SplitText.includes('加班 1小时') &&
        card19SplitText.includes('扣午休 30 分钟') &&
        card19SplitText.includes('两段上班'),
      `2026-03-19 2-segment split breakdown mismatch: ${card19SplitText}`,
    );

    // Inline auto-archive undated_plain.png to 2026-03-13 then delete via corner ×
    await page.getByTestId('pending-date-input').fill('2026-03-13');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="batch-pending-item"]').length === 0,
    );
    assert.equal(await page.locator('[data-testid="batch-item-time-unrecognized"]').count(), 1);
    await page
      .locator('.batch-card[data-work-date="2026-03-13"] [data-testid="delete-batch-photo"]')
      .click();
    assert.equal(await page.locator('.batch-card[data-work-date="2026-03-13"]').count(), 0);

    await page.getByTestId('batch-commit-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    const batchSaved = await page.evaluate(() => {
      const s = window.__workhoursStore.getState();
      return {
        rec12: s.recordsByDate['2026-03-12'],
        rec19: s.recordsByDate['2026-03-19'],
        photos12: s.photosByDate['2026-03-12']?.length || 0,
        photos19: s.photosByDate['2026-03-19']?.length || 0,
      };
    });
    assert.equal(batchSaved.rec12?.clockIn, '08:00');
    assert.equal(batchSaved.rec12?.clockOut, '17:30');
    assert.equal(batchSaved.rec12?.locationName, '浙江省宁波市海曙区');
    assert.equal(batchSaved.photos12, 2);
    assert.equal(batchSaved.rec19?.segments?.length, 2, '2026-03-19 should persist 2 segments');
    assert.equal(batchSaved.photos19, 4);

    // Problem 1 & Req 4: Delete 2026-03-12 clock-in photo in Day Detail -> Calendar cell shows 「缺照」 -> RE-IMPORT THE EXACT SAME DELETED PHOTO (batchExifIn) -> succeeds & clears 「缺照」!
    await page.getByTestId('tab-calendar').click();
    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 18, 10, 0, 0, 0).getTime());
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="cal-month-title"]')?.textContent?.trim() === '2026年03月',
    );
    await captureShot('04_calendar');
    assert.equal(await page.locator('[data-date="2026-03-12"] [data-testid="cal-missing-photo"]').count(), 0);
    await page.locator('.cal-cell[data-date="2026-03-12"]').click();
    await page.waitForSelector('[data-testid="delete-day-photo"]');
    await page.locator('[data-testid="delete-day-photo"]').first().click();
    await page.waitForSelector('.modal [data-action="confirm"]');
    await page.locator('.modal [data-action="confirm"]').click();
    await page.waitForSelector('[data-testid="btn-patch-photo-in"], [data-testid="btn-patch-photo-out"]');
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    // Calendar cell MUST now show 「缺照」!
    assert.equal(
      await page.locator('[data-date="2026-03-12"] [data-testid="cal-missing-photo"]').count(),
      1,
      'Deleting shift photo must trigger 缺照 badge on calendar cell',
    );

    // Re-open 2026-03-12 and RE-IMPORT the EXACT SAME deleted photo (import -> delete -> re-import!)
    await page.locator('.cal-cell[data-date="2026-03-12"]').click();
    await page.waitForSelector('[data-testid="btn-patch-photo-in"], [data-testid="btn-patch-photo-out"]');
    const isMissingIn = (await page.locator('[data-testid="btn-patch-photo-in"]').count()) > 0;
    const patchInput = page.locator('[data-testid="btn-patch-photo-in"], [data-testid="btn-patch-photo-out"]').first();
    await patchInput.setInputFiles(
      isMissingIn
        ? { name: 'day12_exif_gps_in_reimported.jpg', mimeType: 'image/jpeg', buffer: batchExifIn }
        : { name: 'day12_ocr_out_reimported.png', mimeType: 'image/png', buffer: batchOcrOut },
    );
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="btn-patch-photo-in"], [data-testid="btn-patch-photo-out"]')
          .length === 0,
      null,
      { timeout: 15000 },
    );
    const daySheetTextAfterPatch = await page.locator('.sheet').innerText();
    assert.equal(daySheetTextAfterPatch.includes('点击采用'), false, 'Problem 5: Day Detail must not show 点击采用 candidate blocks');
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });
    assert.equal(
      await page.locator('[data-date="2026-03-12"] [data-testid="cal-missing-photo"]').count(),
      0,
      'Re-importing deleted photo via 补照 must succeed and clear 缺照 badge',
    );
    await page.evaluate(async () => {
      await window.__workhoursStore.resetAppTime();
    });

    recordPass(
      'Problem 1 & Batch Import: Offline Ningbo GPS, 2-Seg Split, Dup Block & Import->Delete->Re-import',
      '2026-03-12 offline Ningbo GPS + 60m lunch; 2026-03-19 2-seg split OK; renamed dup blocked; deleted photo re-imported cleanly & cleared 缺照',
    );

    // -----------------------------------------------------------------------
    // 6. Home Multi-Segment '+ 再加一段', Header Refresh, Global Rule Sync Modal, Rest-Day Notes, Comp-Off & Radio Calibration
    // -----------------------------------------------------------------------
    await page.getByTestId('tab-home').click();
    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 23, 8, 0, 0, 0).getTime());
    });
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="confirm-clock-in"]');
    await page.getByTestId('confirm-clock-in').click();
    await page.waitForSelector('[data-testid="active-shift-card"]');
    assert.equal(await page.locator('[data-testid="btn-add-segment"]').count(), 0);

    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 23, 17, 0, 0, 0).getTime());
    });
    await page.getByTestId('btn-clock-out').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="confirm-clock-out"]');
    await page.getByTestId('confirm-clock-out').click();
    await page.waitForSelector('[data-testid="btn-add-segment"]');

    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 23, 19, 0, 0, 0).getTime());
    });
    await page.getByTestId('btn-add-segment').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="confirm-clock-in"]');
    await page.getByTestId('confirm-clock-in').click();
    await page.waitForSelector('[data-testid="active-shift-card"]');
    const seg2ActiveText = await page.getByTestId('active-shift-card').innerText();
    assert.ok(seg2ActiveText.includes('第 2 段班次进行中'), `Expected 第 2 段班次进行中, got: ${seg2ActiveText}`);
    assert.equal(await page.locator('[data-testid="btn-add-segment"]').count(), 0);

    await page.evaluate(async () => {
      await window.__workhoursStore.setAppTime(new Date(2026, 2, 23, 22, 0, 0, 0).getTime());
    });
    await page.getByTestId('btn-clock-out').click();
    await page.waitForSelector('[data-testid="camera-fullscreen-overlay"]');
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="clock-out-preview-hours"]');
    const multiOutTotal = (await page.getByTestId('clock-out-preview-hours').innerText()).trim();
    const multiOutBreak = (await page.getByTestId('clock-out-preview-breakdown').innerText()).trim();
    assert.equal(multiOutTotal, '11小时', `Expected whole-day 11小时, got: ${multiOutTotal}`);
    assert.ok(
      multiOutBreak.includes('正常 8小时') && multiOutBreak.includes('加班 3小时') && multiOutBreak.includes('午休扣 60 分钟'),
      `Multi-segment whole-day breakdown mismatch: ${multiOutBreak}`,
    );
    await page.getByTestId('confirm-clock-out').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="stat-today"]')?.textContent?.trim() === '11小时',
    );

    // 6b: Top-header Refresh button (no window.location.reload(), preserves data)
    await page.evaluate(() => {
      window.__noReloadSentinel = 'alive-v2';
    });
    assert.equal(await page.getByTestId('btn-header-refresh').isVisible(), true);
    await page.getByTestId('btn-header-refresh').click();
    await page.waitForFunction(
      () => document.body.innerText.includes('已刷新最新数据'),
      null,
      { timeout: 5000 },
    );
    assert.equal(await page.evaluate(() => window.__noReloadSentinel), 'alive-v2');
    assert.equal((await page.getByTestId('stat-today').innerText()).trim(), '11小时');

    // 6c: Global rule save modal (Option A vs Option B) + Rest-Day Note without fake shift
    await page.evaluate(async () => {
      await window.__workhoursStore.editDayRecord('2026-03-14', { clockIn: '08:00', clockOut: '17:00' });
    });
    await page.getByTestId('tab-settings').click();
    await page.waitForSelector('[data-testid="select-weekend-work-mode"]');
    assert.equal(await page.getByTestId('btn-header-refresh').isVisible(), false);
    await page.getByTestId('select-weekend-work-mode').selectOption('normal');
    await page.getByTestId('save-global-settings').click();
    await page.waitForSelector('[data-testid="rule-sync-new-only"]');
    const syncModalText = await page.locator('.modal').innerText();
    assert.ok(syncModalText.includes('是否将新规则同步应用到已保存的历史日期'));
    await page.getByTestId('rule-sync-new-only').click();
    await page.waitForFunction(
      () => window.__workhoursStore.getState().settings.weekendWorkMode === 'normal',
    );

    await page.evaluate(async () => {
      await window.__workhoursStore.editDayRecord('2026-03-21', { clockIn: '08:00', clockOut: '17:00' });
    });
    const weekendModesCheck = await page.evaluate(() => {
      const r = window.__workhoursStore.getState().recordsByDate;
      return {
        hist14: r['2026-03-14']?.ruleSnapshot?.dayMode,
        new21: r['2026-03-21']?.ruleSnapshot?.dayMode,
      };
    });
    assert.equal(weekendModesCheck.hist14, 'overtime_all');
    assert.equal(weekendModesCheck.new21, 'normal');

    await page.locator('[data-role="global-lunch-wrap"] [data-lunch-preset="2h"]').click();
    await page.getByTestId('save-global-settings').click();
    await page.waitForSelector('[data-testid="rule-sync-all-history"]');
    await page.getByTestId('rule-sync-all-history').click();
    await page.waitForFunction(
      () => window.__workhoursStore.getState().recordsByDate['2026-03-14']?.ruleSnapshot?.dayMode === 'normal' &&
        window.__workhoursStore.getState().recordsByDate['2026-03-14']?.ruleSnapshot?.lunchEnd === '14:00',
    );
    await page.locator('[data-role="global-lunch-wrap"] [data-lunch-preset="1h"]').click();
    await page.getByTestId('save-global-settings').click();
    await page.waitForSelector('[data-testid="rule-sync-all-history"]');
    await page.getByTestId('rule-sync-all-history').click();
    await page.waitForFunction(
      () => window.__workhoursStore.getState().recordsByDate['2026-03-14']?.ruleSnapshot?.lunchEnd === '13:00',
    );

    await page.getByTestId('tab-calendar').click();
    assert.equal(await page.getByTestId('btn-header-refresh').isVisible(), true);
    await page.waitForSelector('.cal-cell[data-date="2026-03-22"]');
    assert.equal((await page.locator('[data-date="2026-03-21"] .cal-badge').innerText()).trim(), '班');

    await page.locator('.cal-cell[data-date="2026-03-22"]').click();
    await page.waitForSelector('#dd-note');
    await page.locator('#dd-note').fill('年假回家');
    await page.getByTestId('detail-save-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    const restNoteCheck = await page.evaluate(() => {
      const s = window.__workhoursStore.getState();
      return {
        hasFakeRecord: Boolean(s.recordsByDate['2026-03-22']),
        noteText: s.dayNotes['2026-03-22'],
      };
    });
    assert.equal(restNoteCheck.hasFakeRecord, false);
    assert.equal(restNoteCheck.noteText, '年假回家');
    assert.equal((await page.locator('[data-date="2026-03-22"] [data-testid="cal-note"]').innerText()).trim(), '年假回家');

    await page.evaluate(async () => {
      await window.__workhoursStore.updateSettings({ weekendWorkMode: 'overtime' });
      await window.__workhoursStore.resetAppTime();
    });

    await page.getByTestId('tab-home').click();
    await page.getByTestId('btn-comp-off').click();
    await page.waitForSelector('[data-testid="confirm-comp-off"]');
    await assertNoForbiddenJargon(page, 'Comp-Off Sheet', jargonViolations);
    await page.getByTestId('comp-off-date').fill('2026-03-20');
    await page.getByTestId('confirm-comp-off').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    await page.getByTestId('tab-settings').click();
    await page.waitForSelector('[data-testid="radio-time-calibration-on"]');
    await assertNoForbiddenJargon(page, 'Settings Tab', jargonViolations);
    await page.getByTestId('btn-clear-cache').click();
    await page.waitForSelector('.modal [data-action="cancel"]');
    const clearCacheModalText = await page.locator('.modal').innerText();
    assert.ok(clearCacheModalText.includes('仅清页面缓存，不会删除工时记录和照片'));
    await page.locator('.modal [data-action="cancel"]').click();

    await page.getByTestId('radio-time-calibration-on').check();
    await page.waitForSelector('[data-testid="settings-custom-date"]:not([disabled])');
    await page.getByTestId('settings-custom-date').fill('2026-04-15');
    await page.getByTestId('settings-custom-time').fill('10:20');
    await page.getByTestId('btn-apply-custom-time').click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="settings-live-clock"]')?.textContent || '').includes('2026-04-15 10:20'),
    );

    await page.getByTestId('tab-calendar').click();
    await page.waitForSelector('[data-testid="cal-month-title"]');
    await assertNoForbiddenJargon(page, 'Calendar Tab', jargonViolations);
    assert.equal((await page.getByTestId('cal-month-title').innerText()).trim(), '2026年04月');
    assert.equal(await page.locator('.cal-cell.today[data-date="2026-04-15"]').count(), 1);

    await page.locator('[data-action="prev-month"]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="cal-month-title"]')?.textContent?.trim() === '2026年03月',
    );
    const compOffBadge = await page.evaluate(() => {
      const badge = document.querySelector('[data-date="2026-03-20"] .cal-badge');
      return {
        text: badge?.textContent?.trim() || '',
        classes: badge ? Array.from(badge.classList) : [],
      };
    });
    assert.equal(compOffBadge.text, '调');
    assert.ok(compOffBadge.classes.includes('badge-slate'));
    assert.equal(compOffBadge.classes.includes('badge-red'), false);

    await page.getByTestId('tab-home').click();
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-live-watermark"]');
    const liveWmText = await page.locator('[data-role="live-wm-date"]').innerText();
    assert.ok(liveWmText.includes('2026-04-15'), `Watermark date should sync to custom date (got: ${liveWmText})`);
    await page.locator('[data-role="close-camera"]').click();
    await page.waitForSelector('[data-testid="clock-work-date"]');
    assert.equal(await page.getByTestId('clock-work-date').inputValue(), '2026-04-15');
    assert.ok((await page.getByTestId('clock-in-time').inputValue()).startsWith('10:2'));
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    await page.getByTestId('tab-settings').click();
    await page.getByTestId('btn-reset-custom-time').click();
    await page.waitForFunction(
      () => window.__workhoursStore.getState().settings.clockOffsetMs === 0,
    );
    await page.getByTestId('radio-time-calibration-off').check();
    await page.waitForFunction(
      () =>
        window.__workhoursStore.getState().settings.allowClockTimeEdit === false &&
        (document.querySelector('[data-testid="settings-clock-status"]')?.textContent || '').includes('已关闭 · 锁定实时'),
    );
    recordPass(
      'Multi-Segment Home, Header Refresh, Global Rule Sync Modal, Rest-Day Notes & Radio Calibration',
      '2026-03-23 2-seg 11小时 (正常 8小时 / 加班 3小时); non-reloading Refresh OK; Global Rule sync modal Option A & B verified; rest-day note OK; Radio 开启/关闭 verified',
    );

    // -----------------------------------------------------------------------
    // 7. Invalid JSON Restore, Exports (Multi-Segment CSV / Schema v2 JSON / ICS), Unique Constraint, visibilitychange >24h
    // -----------------------------------------------------------------------
    const beforeInvalid = await page.evaluate(() => structuredClone(window.__workhoursStore.getState().records));
    await page.getByTestId('restore-backup-input').setInputFiles({
      name: 'bad_v99.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ schemaVersion: 99, records: [] }), 'utf8'),
    });
    await page.waitForSelector('.modal [data-action="confirm"]');
    await page.locator('.modal [data-action="confirm"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-role="restore-error-box"]');
      return el && !el.hidden && el.style.display !== 'none';
    });
    await assertNoForbiddenJargon(page, 'Settings Post-Restore-Error', jargonViolations);
    const afterInvalid = await page.evaluate(() => structuredClone(window.__workhoursStore.getState().records));
    assert.deepEqual(afterInvalid, beforeInvalid, 'Invalid JSON restore must leave records intact');

    await page.locator('[data-role="csv-scope"]').selectOption('all');
    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('btn-export-csv').click(),
    ]);
    const csvContent = await readDownloadText(csvDownload);
    assert.ok(csvContent.startsWith('\uFEFF') && csvContent.includes('\r\n'));
    assert.equal(csvContent.slice(1).split('\r\n')[0].split(',').length, 15);
    assert.ok(csvContent.includes('08:00-17:00; 19:00-22:00'));

    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('btn-export-json').click(),
    ]);
    const parsedBackup = JSON.parse(await readDownloadText(jsonDownload));
    assert.equal(parsedBackup.schemaVersion, 2);
    assert.equal('photos' in parsedBackup, false);
    assert.equal(parsedBackup.dayNotes?.['2026-03-22'], '年假回家');

    const [icsDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('btn-export-ics').click(),
    ]);
    const icsContent = await readDownloadText(icsDownload);
    assert.ok(icsContent.includes('BEGIN:VCALENDAR') && icsContent.includes('BEGIN:VALARM'));
    assert.equal(icsContent.includes('RRULE'), false);

    const integrityChecks = await page.evaluate(async () => {
      const store = window.__workhoursStore;
      let dupErrName = null;
      try {
        await store.clockIn({ workDate: '2026-03-12', clockIn: '08:30' });
      } catch (err) {
        dupErrName = err?.name || 'Error';
      }

      await store.deleteDayRecord('2026-03-14');

      const today = store.getState().todayDate;
      await store.deleteDayRecord(today);
      await store.clockIn({ workDate: today, clockIn: '08:00' });
      const origNow = Date.now;
      Date.now = () => origNow() + 25 * 3600 * 1000;
      try {
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        Date.now = origNow;
      }
      const expiredStatus = store.getState().statusByDate[today];
      store.refreshDerivedState(Date.now());
      await store.deleteDayRecord(today);
      return { dupErrName, expiredStatus };
    });
    assert.equal(integrityChecks.dupErrName, 'ConstraintError');
    assert.equal(integrityChecks.expiredStatus, 'missing');
    recordPass(
      'Data Integrity, Schema v2 JSON, Multi-Segment CSV & State Machine',
      'Invalid JSON v99 rejected, multi-segment CSV "; " verified, JSON schemaVersion=2 + dayNotes exported, ConstraintError & >24h auto-missing OK',
    );

    // -----------------------------------------------------------------------
    // 8. Offline Mode (PWA reload + Offline Watermark Camera status + Offline OCR)
    // -----------------------------------------------------------------------
    offlinePhase = true;
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-bar .tab-btn');
    await page.waitForFunction(() => (window.__workhoursStore?.getState()?.records?.length || 0) >= 3);

    const offlineMeta = await page.evaluate(() => ({
      onLine: navigator.onLine,
      controlledBySw: Boolean(navigator.serviceWorker?.controller),
    }));
    assert.equal(offlineMeta.onLine, false);
    assert.equal(offlineMeta.controlledBySw, true);

    // Offline watermark camera -> shows explicit offline status, 0 hang, 0 external calls!
    await page.evaluate(() => {
      window.__e2eMocks.geoMode = 'ok';
      window.__e2eMocks.camMode = 'ok';
      window.__e2eMocks.lat = 30.2741; // Uncached Hangzhou coords
      window.__e2eMocks.lng = 120.1551;
    });
    await page.getByTestId('btn-clock-in').click();
    await page.waitForSelector('[data-testid="camera-live-watermark"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="camera-loc-status"]')?.textContent || '').includes('离线'),
      null,
      { timeout: 5000 },
    );
    await page.locator('[data-role="close-camera"]').click();
    await page.locator('.sheet .sheet-close-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    // Offline local Tesseract OCR batch import
    await page.getByTestId('btn-batch-import').click();
    await page.waitForSelector('[data-testid="batch-file-input"]');
    const offlinePhoto = await createSyntheticImageBuffer(page, {
      width: 720,
      height: 260,
      bg: '#ffffff',
      lines: ['2026-03-14', '08:30'],
    });
    await page.getByTestId('batch-file-input').setInputFiles([
      { name: 'offline_day14.png', mimeType: 'image/png', buffer: offlinePhoto },
    ]);
    await page.waitForSelector('.batch-card[data-work-date="2026-03-14"]', { timeout: 45000 });
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="batch-commit-btn"]')?.disabled,
      null,
      { timeout: 45000 },
    );
    await page.getByTestId('batch-commit-btn').click();
    await page.waitForSelector('.sheet', { state: 'detached' });

    const offlineRec14 = await page.evaluate(
      () => window.__workhoursStore.getState().recordsByDate['2026-03-14']?.clockIn,
    );
    assert.equal(offlineRec14, '08:30');
    await context.setOffline(false);
    offlinePhase = false;
    recordPass(
      'Offline PWA Reload, Offline Camera Status & Offline OCR',
      'SW-controlled offline reload OK, offline camera displayed 离线 status (0 network), offline OCR saved 2026-03-14 08:30',
    );

    // -----------------------------------------------------------------------
    // 9. Problem 7 & Mobile Platform Ergonomics (v2 palette, 0 overflow, iOS >=16px inputs, >=44px/48px targets)
    // -----------------------------------------------------------------------
    await page.getByTestId('tab-settings').click();
    await page.waitForSelector('[data-testid="btn-clear-cache"]');

    const preClearCounts = await page.evaluate(async () => {
      const s = window.__workhoursStore.getState();
      const cacheKeys = typeof caches !== 'undefined' ? await caches.keys() : [];
      return {
        records: s.records.length,
        photos: s.photos.length,
        cacheCount: cacheKeys.length,
      };
    });
    await page.getByTestId('btn-clear-cache').click();
    await page.waitForSelector('.modal [data-action="confirm"]');
    await page.locator('.modal [data-action="confirm"]').click();
    await page.waitForFunction(() => document.body.innerText.includes('页面缓存已清除'));
    await page.locator('.modal [data-action="cancel"]').click();
    const postClearCounts = await page.evaluate(async () => {
      await window.__workhoursStore.reloadFromDb();
      const s = window.__workhoursStore.getState();
      const cacheKeys = typeof caches !== 'undefined' ? await caches.keys() : [];
      return {
        records: s.records.length,
        photos: s.photos.length,
        cacheCount: cacheKeys.length,
      };
    });
    assert.equal(postClearCounts.cacheCount, 0, 'All static Cache Storage entries must be deleted');
    assert.equal(postClearCounts.records, preClearCounts.records, 'IndexedDB shift records MUST NOT be deleted');
    assert.equal(postClearCounts.photos, preClearCounts.photos, 'IndexedDB photos MUST NOT be deleted');

    const mobileAudit = await page.evaluate(() => {
      const viewportMeta = document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
      const shellBg = getComputedStyle(document.querySelector('.app-shell')).backgroundColor;
      const horizontalOverflow = document.documentElement.scrollWidth > window.innerWidth;
      const inputs = Array.from(document.querySelectorAll('input.input, select.select, textarea.textarea'));
      const smallInputs = inputs
        .map((el) => ({
          id: el.id || el.dataset.role || el.type,
          fontSize: parseFloat(getComputedStyle(el).fontSize),
          height: Math.round(el.getBoundingClientRect().height),
        }))
        .filter((x) => x.height > 0 && x.fontSize < 16);

      const interactiveBtns = Array.from(
        document.querySelectorAll('.tab-btn, .btn-primary, .btn-secondary, .pill'),
      );
      const smallBtns = interactiveBtns
        .map((el) => ({
          text: el.innerText.trim().slice(0, 12),
          height: Math.round(el.getBoundingClientRect().height),
        }))
        .filter((x) => x.height > 0 && x.height < 44);

      const tabHeights = Array.from(document.querySelectorAll('.tab-btn')).map((el) =>
        Math.round(el.getBoundingClientRect().height),
      );

      return { viewportMeta, shellBg, horizontalOverflow, inputCount: inputs.length, smallInputs, smallBtns, tabHeights };
    });
    assert.ok(mobileAudit.viewportMeta.includes('viewport-fit=cover'));
    assert.equal(mobileAudit.shellBg, 'rgb(244, 245, 247)', `Expected #f4f5f7 cool-gray canvas, got ${mobileAudit.shellBg}`);
    assert.equal(mobileAudit.horizontalOverflow, false, 'Zero horizontal overflow allowed at 390px viewport');
    assert.deepEqual(mobileAudit.smallInputs, [], `All inputs must be >=16px: ${JSON.stringify(mobileAudit.smallInputs)}`);
    assert.deepEqual(mobileAudit.smallBtns, [], `All buttons/pills must be >=44px: ${JSON.stringify(mobileAudit.smallBtns)}`);
    assert.ok(mobileAudit.tabHeights.every((h) => h >= 48));
    recordPass(
      'Stage 3 iOS/Android Platform Ergonomics',
      `viewport-fit=cover OK, ${mobileAudit.inputCount} inputs all >=16px, 0 buttons/pills <44px, tabBar heights=[${mobileAudit.tabHeights.join(',')}]px (>=48dp)`,
    );

    // -----------------------------------------------------------------------
    // 10. Final assertions: ZERO unexpected external network, ZERO offline external, ZERO jargon, ZERO console/page errors
    // -----------------------------------------------------------------------
    const tesseractRequests = allRequests.filter((u) => u.includes('/tesseract/'));
    assert.ok(tesseractRequests.length > 0, 'Local Tesseract assets should be fetched from localhost');
    assert.deepEqual(
      unexpectedExternalRequests,
      [],
      `ZERO unexpected external requests allowed! Found: ${unexpectedExternalRequests.join(', ')}`,
    );
    assert.deepEqual(
      offlineExternalRequests,
      [],
      `ZERO network calls allowed while offline! Found: ${offlineExternalRequests.join(', ')}`,
    );
    assert.deepEqual(consoleErrors, [], `ZERO console errors allowed! Found: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `ZERO page errors allowed! Found: ${pageErrors.join(' | ')}`);
    assert.deepEqual(jargonViolations, [], `ZERO forbidden jargon allowed! Found: ${jargonViolations.join(' | ')}`);

    recordPass(
      'Zero Unexpected Network, Zero Jargon & Zero Runtime Errors',
      `Local requests=${allRequests.length}, mocked geocode=${mockedGeocodeRequests.length}, unexpectedExternal=0, offlineExternal=0, jargon=0, consoleErrors=0, pageErrors=0`,
    );

    console.log(`\n[e2e-audit] ALL ${results.length} E2E CHECKS PASSED!`);
    await context.close();
  } catch (err) {
    console.error('\n[e2e-audit] FAILED:', err);
    if (serverLogs) {
      console.error('[e2e-audit] Preview server logs:\n', serverLogs);
    }
    process.exitCode = 1;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (previewProc.exitCode === null && !previewProc.killed) {
      previewProc.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            previewProc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        previewProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

runAudit().finally(() => {
  process.exit(process.exitCode ?? 0);
});

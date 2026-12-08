import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const swPath = path.join(projectRoot, 'dist', 'sw.js');

if (!fs.existsSync(swPath)) {
  console.error(`[verify-precache] ERROR: Service worker not found at ${swPath}`);
  process.exit(1);
}

const swContent = fs.readFileSync(swPath, 'utf8');

// Extract Workbox precacheAndRoute([...]) array entries cleanly
const urls = new Set();

// Strategy 1: parse precacheAndRoute([ ... ]) block
const precacheBlockMatch = swContent.match(/precacheAndRoute\s*\(\s*\[([\s\S]*?)\]\s*(?:,|\))/);
if (precacheBlockMatch) {
  const block = precacheBlockMatch[1];
  const urlPropRegex = /["']?url["']?\s*:\s*["']([^"']+)["']/g;
  let m;
  while ((m = urlPropRegex.exec(block)) !== null) {
    urls.add(m[1]);
  }
  // Also handle plain string URLs if any exist in the array
  const bareStringRegex = /(?:^|[,\[]\s*)["']([^"']+)["'](?=\s*[,\]]|$)/g;
  while ((m = bareStringRegex.exec(block)) !== null) {
    urls.add(m[1]);
  }
}

// Fallback scan if precacheAndRoute syntax was minified differently
if (urls.size === 0) {
  const fallbackRegex = /["']?url["']?\s*:\s*["']([^"']+)["']/g;
  let m;
  while ((m = fallbackRegex.exec(swContent)) !== null) {
    urls.add(m[1]);
  }
}

const sortedUrls = Array.from(urls).sort();

console.log(`[verify-precache] Found ${sortedUrls.length} precached URL(s) in dist/sw.js:`);
for (const u of sortedUrls) {
  console.log(`  - ${u}`);
}

const normalized = sortedUrls.map((u) => u.replace(/^\.?\//, ''));
const hasExact = (target) => normalized.includes(target);
const hasMatch = (regex) => normalized.some((u) => regex.test(u));

const distDir = path.join(projectRoot, 'dist');
const distFileExists = (relPath) => fs.existsSync(path.join(distDir, relPath));

let precacheTotalBytes = 0;
for (const rel of normalized) {
  const fullPath = path.join(distDir, rel);
  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    precacheTotalBytes += fs.statSync(fullPath).size;
  }
}
console.log(
  `[verify-precache] Total initial precache size: ${(precacheTotalBytes / 1024).toFixed(2)} KiB`,
);

const precachedTesseract = normalized.filter((u) => /^tesseract\//i.test(u));

const checks = [
  {
    name: 'index.html in precache',
    ok: hasExact('index.html'),
    detail: 'Entry HTML shell',
  },
  {
    name: 'hashed app .js bundle in precache',
    ok: hasMatch(/^assets\/.+\.js$/),
    detail: 'Hashed Vite JavaScript bundle in assets/',
  },
  {
    name: 'hashed app .css bundle in precache',
    ok: hasMatch(/^assets\/.+\.css$/),
    detail: 'Hashed Vite CSS stylesheet in assets/',
  },
  {
    name: 'tesseract/** excluded from initial precache',
    ok: precachedTesseract.length === 0,
    detail:
      precachedTesseract.length === 0
        ? 'No tesseract/ files bloat first-load precache'
        : `Found unexpected tesseract precache entries: ${precachedTesseract.join(', ')}`,
  },
  {
    name: 'Workbox runtimeCaching ocr-assets-v1 for /tesseract/',
    ok: swContent.includes('ocr-assets-v1') && /tesseract/.test(swContent),
    detail: 'CacheFirst runtimeCaching configured for /tesseract/*',
  },
  {
    name: 'dist/tesseract/worker.min.js',
    ok: distFileExists('tesseract/worker.min.js'),
    detail: 'Local Tesseract.js Web Worker script in dist/tesseract/',
  },
  {
    name: 'dist/tesseract/eng.traineddata.gz',
    ok: distFileExists('tesseract/eng.traineddata.gz'),
    detail: 'Local English/digits OCR traineddata (gzipped)',
  },
  {
    name: 'dist/tesseract/chi_sim_fast.traineddata.gz',
    ok: distFileExists('tesseract/chi_sim_fast.traineddata.gz'),
    detail: 'Local Simplified Chinese watermark location OCR traineddata (gzipped)',
  },
  {
    name: 'dist/tesseract SIMD WASM/JS core',
    ok:
      distFileExists('tesseract/tesseract-core-simd-lstm.wasm') &&
      distFileExists('tesseract/tesseract-core-simd-lstm.wasm.js') &&
      distFileExists('tesseract/tesseract-core-simd.wasm') &&
      distFileExists('tesseract/tesseract-core-simd.wasm.js'),
    detail: 'SIMD Tesseract WASM + JS loader cores in dist/tesseract/',
  },
  {
    name: 'dist/tesseract non-SIMD WASM/JS core',
    ok:
      distFileExists('tesseract/tesseract-core.wasm') &&
      distFileExists('tesseract/tesseract-core.wasm.js') &&
      distFileExists('tesseract/tesseract-core-lstm.wasm') &&
      distFileExists('tesseract/tesseract-core-lstm.wasm.js'),
    detail: 'Non-SIMD fallback Tesseract WASM + JS loader cores in dist/tesseract/',
  },
];

const failures = checks.filter((c) => !c.ok);

if (failures.length > 0) {
  console.error('\n[verify-precache] FAILED! Precache/offline asset gate violation(s):');
  for (const f of failures) {
    console.error(`  ✗ ${f.name} (${f.detail})`);
  }
  process.exit(1);
}

console.log(
  `\n[verify-precache] PASS: Core app precached (${(precacheTotalBytes / 1024).toFixed(2)} KiB, zero tesseract precache bloat), ocr-assets-v1 runtimeCaching active, and all dist/tesseract/ offline assets present.`,
);

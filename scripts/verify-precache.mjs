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

const checks = [
  {
    name: 'index.html',
    ok: hasExact('index.html'),
    detail: 'Entry HTML shell',
  },
  {
    name: 'hashed app .js bundle',
    ok: hasMatch(/^assets\/.+\.js$/),
    detail: 'Hashed Vite JavaScript bundle in assets/',
  },
  {
    name: 'hashed app .css bundle',
    ok: hasMatch(/^assets\/.+\.css$/),
    detail: 'Hashed Vite CSS stylesheet in assets/',
  },
  {
    name: 'tesseract/worker.min.js',
    ok: hasExact('tesseract/worker.min.js'),
    detail: 'Local Tesseract.js Web Worker script',
  },
  {
    name: 'tesseract/eng.traineddata.gz',
    ok: hasExact('tesseract/eng.traineddata.gz'),
    detail: 'Local English/digits OCR traineddata (gzipped)',
  },
  {
    name: 'tesseract/chi_sim_fast.traineddata.gz',
    ok: hasExact('tesseract/chi_sim_fast.traineddata.gz'),
    detail: 'Local Simplified Chinese watermark location OCR traineddata (gzipped)',
  },
  {
    name: 'SIMD WASM/JS core (tesseract-core-simd*.wasm & .wasm.js)',
    ok:
      hasMatch(/^tesseract\/tesseract-core-simd.*\.wasm$/) &&
      hasMatch(/^tesseract\/tesseract-core-simd.*\.wasm\.js$/) &&
      hasExact('tesseract/tesseract-core-simd-lstm.wasm') &&
      hasExact('tesseract/tesseract-core-simd-lstm.wasm.js') &&
      hasExact('tesseract/tesseract-core-simd.wasm') &&
      hasExact('tesseract/tesseract-core-simd.wasm.js'),
    detail: 'SIMD Tesseract WASM + JS loader cores',
  },
  {
    name: 'non-SIMD WASM/JS core (tesseract-core*.wasm & .wasm.js)',
    ok:
      hasExact('tesseract/tesseract-core.wasm') &&
      hasExact('tesseract/tesseract-core.wasm.js') &&
      hasExact('tesseract/tesseract-core-lstm.wasm') &&
      hasExact('tesseract/tesseract-core-lstm.wasm.js'),
    detail: 'Non-SIMD fallback Tesseract WASM + JS loader cores',
  },
];

const failures = checks.filter((c) => !c.ok);

if (failures.length > 0) {
  console.error('\n[verify-precache] FAILED! Missing required precache asset(s):');
  for (const f of failures) {
    console.error(`  ✗ ${f.name} (${f.detail})`);
  }
  process.exit(1);
}

console.log('\n[verify-precache] PASS: All required offline PWA and Tesseract SIMD + non-SIMD assets are precached.');

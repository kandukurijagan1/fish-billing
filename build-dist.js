/**
 * Strict Allowlist Frontend Build Script (dist/)
 * Publishes ONLY approved static public web assets to dist/ so backend code,
 * SQL schemas, lockfiles, debugging images, and private data are NEVER deployed.
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');

const PUBLIC_ASSET_ALLOWLIST = [
  'index.html',
  'index.css',
  'index_v5.js',
  'invoice_utils_v5.js',
  'supabase-adapter.js',
  'customer-timeline.js',
  'whatsapp-share.js',
  'initial_db.js',
  'sw.js',
  'manifest.json',
  'robots.txt',
  'sitemap.xml',
  '.well-known/assetlinks.json',
  'googledc3cb7e993062d30.html',
  'google680dfb269acaf41d.html',
  'icon-192.png',
  'icon-512.png',
  'lord_ganesha.jpg',
  'lord_hanuman.jpg',
  'rallis_logo.png',
  'signature.png',
  'jsqr.min.js',
  'mqtt.min.js',
  'zxing.min.js',
  '_redirects'
];

const FORBIDDEN_PATTERNS = [
  /^server\.js$/i,
  /^whatsapp-bot\.js$/i,
  /^electron-main\.js$/i,
  /^preload\.js$/i,
  /^code\.(js|gs)$/i,
  /^initial_db\.json$/i,
  /^debug_wa_view\.png$/i,
  /^package(-lock)?\.json$/i,
  /\.sql$/i,
  /\.gs$/i,
  /\.env/i,
  /\.md$/i,
  /\.bat$/i,
  /\.vbs$/i,
  /\.log$/i
];

function buildDist() {
  if (fs.existsSync(DIST)) {
    fs.rmSync(DIST, { recursive: true, force: true });
  }
  fs.mkdirSync(DIST, { recursive: true });

  const copied = [];
  const missingOptional = [];

  for (const rel of PUBLIC_ASSET_ALLOWLIST) {
    const src = path.join(ROOT, rel);
    const dst = path.join(DIST, rel);
    if (!fs.existsSync(src)) {
      missingOptional.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push(rel);
  }

  // Post-build security gate: fail hard if any forbidden file exists in dist/
  const emitted = fs.readdirSync(DIST);
  for (const name of emitted) {
    if (FORBIDDEN_PATTERNS.some(rx => rx.test(name))) {
      throw new Error(`SECURITY GATE FAILED: Forbidden file in dist/: ${name}`);
    }
  }

  // Verify initial_db.js in dist contains zero populated invoices/products/parties
  const idbPath = path.join(DIST, 'initial_db.js');
  if (fs.existsSync(idbPath)) {
    const idb = fs.readFileSync(idbPath, 'utf8');
    if (/"invoiceNo"|"gstin"|"DEVI FISHERIES"/i.test(idb)) {
      throw new Error('SECURITY GATE FAILED: dist/initial_db.js contains populated business records!');
    }
  }

  console.log(`[build-dist] Built sanitized dist/ with ${copied.length} approved assets.`);
  if (missingOptional.length > 0) {
    console.log(`[build-dist] Optional assets absent (skipped): ${missingOptional.join(', ')}`);
  }
}

buildDist();

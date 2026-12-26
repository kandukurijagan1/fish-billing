const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execSync } = require('child_process');

const PORT = process.env.PORT || 5000;
const BOT_PORT = Number(process.env.BOT_PORT || 3001);
let botProcess = null;
let isStartingBot = false;
let lastBotStartTime = 0;

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject'
};

const server = http.createServer((req, res) => {
  const reqUrl = String(req.url || '/');
  let reqPath = reqUrl.split('?')[0];

  try {
    reqPath = decodeURIComponent(reqPath);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request: Malformed URL encoding');
    return;
  }

  const reqOrigin = req.headers.origin || '';
  let originHost = '';
  try { originHost = reqOrigin ? new URL(reqOrigin).hostname : ''; } catch (e) {}
  const isTrustedOrigin = !reqOrigin || reqOrigin === 'null' || [
    'aaryanaqua.netlify.app', 'aaryan-aqua-billing.netlify.app',
    'kandukurijagan1.github.io', 'localhost', '127.0.0.1'
  ].includes(originHost);
  const safeCorsOrigin = isTrustedOrigin ? (reqOrigin || '*') : 'https://aaryanaqua.netlify.app';
  const isBotActive = !!(botProcess && botProcess.exitCode === null && !botProcess.killed);

  // Cloud Health Check endpoint (for Render, Railway, Fly.io, Kubernetes, Docker)
  if (reqPath === '/health' || reqPath === '/api/health') {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, HEAD, OPTIONS' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': safeCorsOrigin,
      'Vary': 'Origin'
    });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
      status: 'healthy',
      app: 'Aaryan Aqua Needs Enterprise Cloud Billing',
      timestamp: new Date().toISOString(),
      botActive: isBotActive
    }));
    return;
  }

  // Auto-start / health-check endpoint for frontend client
  if (reqPath === '/api/ensure-whatsapp-bot') {
    if (!['GET', 'POST', 'OPTIONS'].includes(req.method)) {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, POST, OPTIONS' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
      return;
    }
    autoStartWhatsAppBot();
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': safeCorsOrigin,
      'Vary': 'Origin'
    });
    res.end(JSON.stringify({ ok: true, active: isBotActive }));
    return;
  }

  // Cloud Reverse-Proxy: transparently forward WhatsApp API, sync streams, and dashboard to BOT_PORT
  if (
    reqPath.startsWith('/api/whatsapp/') ||
    reqPath === '/api/whatsapp' ||
    reqPath.startsWith('/api/sync/') ||
    reqPath === '/api/sync' ||
    reqPath === '/companion' ||
    reqPath.startsWith('/companion/')
  ) {
    if (!['GET', 'POST', 'OPTIONS', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, POST, OPTIONS, HEAD' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
      return;
    }
    autoStartWhatsAppBot();

    const proxyHeaders = Object.assign({}, req.headers, {
      host: `127.0.0.1:${BOT_PORT}`,
      'x-forwarded-for': req.socket.remoteAddress || '',
      'x-forwarded-proto': req.headers['x-forwarded-proto'] || 'http'
    });

    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: BOT_PORT,
      path: reqUrl,
      method: req.method,
      headers: proxyHeaders,
      timeout: 30000
    }, (proxyRes) => {
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
      }
      proxyRes.pipe(res);
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Upstream timeout'));
    });

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': safeCorsOrigin,
          'Vary': 'Origin'
        });
        res.end(JSON.stringify({
          ok: false,
          status: 'OFFLINE',
          error: 'bot_connecting',
          message: 'WhatsApp Bot Companion is initializing. Please retry in a few seconds.'
        }));
      } else {
        res.end();
      }
    });

    req.on('error', () => proxyReq.destroy());
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    req.pipe(proxyReq);
    return;
  }

  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

  // Security: Prevent path traversal and unauthorized local file access (CWE-22)
  if (reqPath.includes('..') || reqPath.includes('\0') || reqPath.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request: Invalid path characters');
    return;
  }

  const safeBaseDir = path.resolve(__dirname);
  const normalizedPath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  const resolvedPath = path.resolve(safeBaseDir, '.' + path.sep + normalizedPath);

  // Enforce strict root containment boundary (append path.sep to prevent sibling-prefix bypass)
  if (!resolvedPath.startsWith(safeBaseDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: Access denied');
    return;
  }

  // Reject unsupported HTTP methods on static asset routes (HTTP 405)
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Allow': 'GET, HEAD',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end('405 Method Not Allowed');
    return;
  }

  // Strict explicit public asset ALLOWLIST (never expose backend code, SQL, initial_db.json, debug images, or lockfiles!)
  const relPath = path.relative(safeBaseDir, resolvedPath);
  const relPosix = relPath.split(path.sep).join('/').toLowerCase();
  const baseName = path.basename(resolvedPath);
  const PUBLIC_STATIC_ALLOWLIST = new Set([
    'index.html',
    'index.css',
    'index_v5.js',
    'invoice_utils_v5.js',
    'supabase-adapter.js',
    'customer-timeline.js',
    'initial_db.js',
    'sw.js',
    'manifest.json',
    'robots.txt',
    'sitemap.xml',
    'googledc3cb7e993062d30.html',
    'icon-192.png',
    'icon-512.png',
    'lord_ganesha.jpg',
    'lord_hanuman.jpg',
    'rallis_logo.png',
    'jsqr.min.js',
    'mqtt.min.js',
    'zxing.min.js'
  ]);
  if (baseName.startsWith('.') || relPath.split(path.sep).some(seg => seg.startsWith('.'))) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: Protected file');
    return;
  }
  const blockedCheck = new Set([
    'server.js', 'whatsapp-bot.js', 'electron-main.js', 'preload.js',
    'build_icons.js', 'generate_test_bills.js', 'test_scenarios.js', 'build-dist.js',
    'code.js', 'code.gs', 'package.json', 'package-lock.json',
    'initial_db.json', 'debug_wa_view.png', 'signature.png',
    'supabase_schema.sql', 'security_setup.md', 'deployment_guide.md',
    'readme.md', 'dockerfile', 'procfile', 'railway.toml', 'render.yaml',
    'netlify.toml', 'vercel.json', '_redirects'
  ]);
  const blockedDirs = ['data/', 'node_modules/', 'backend/', 'scratch/', 'dist/', 'build/', 'docs/', 'supabase_migrations/'];
  if (blockedDirs.some(d => relPosix.startsWith(d)) || blockedCheck.has(relPosix) || !PUBLIC_STATIC_ALLOWLIST.has(relPosix)) {
    const isProtected = blockedDirs.some(d => relPosix.startsWith(d)) || blockedCheck.has(relPosix) || /\.(gs|bat|vbs|sql|md|toml|yaml|yml|log|json)$/i.test(relPosix);
    res.writeHead(isProtected ? 403 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(isProtected ? '403 Forbidden: Protected file' : '404 Not Found');
    return;
  }

  fs.readFile(resolvedPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(resolvedPath);
    res.writeHead(200, {
      'Content-Type': mimeTypes[ext] || 'text/plain',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  });
});

function autoStartWhatsAppBot() {
  const botFile = path.join(__dirname, 'whatsapp-bot.js');
  if (!fs.existsSync(botFile)) return;

  // RULE 1: Never spawn if a botProcess is already running
  if (botProcess && !botProcess.killed) {
    return;
  }

  // RULE 2: Throttle - do not attempt another start if one started in the last 15 seconds
  const now = Date.now();
  if (isStartingBot || (now - lastBotStartTime < 15000)) {
    return;
  }

  // Test if port 3001 is already listening
  const sock = new net.Socket();
  sock.setTimeout(1500);

  sock.on('connect', () => {
    sock.destroy();
    // Port 3001 is active and healthy!
  });

  sock.on('timeout', () => {
    sock.destroy();
  });

  sock.on('error', () => {
    sock.destroy();
    if (botProcess && !botProcess.killed) return;
    if (isStartingBot || (Date.now() - lastBotStartTime < 15000)) return;

    isStartingBot = true;
    lastBotStartTime = Date.now();

    console.log(`🚀 Auto-starting WhatsApp Bot Companion on port ${BOT_PORT} in background...`);
    botProcess = spawn(process.execPath || 'node', ['whatsapp-bot.js'], {
      cwd: __dirname,
      env: Object.assign({}, process.env, {
        PORT: String(BOT_PORT),
        NO_AUTO_OPEN: 'true',
        DAEMON: 'true'
      }),
      stdio: 'inherit'
    });

    botProcess.on('error', (err) => {
      console.error('❌ Failed to spawn WhatsApp Bot Companion:', err.message);
      botProcess = null;
      isStartingBot = false;
    });

    botProcess.on('exit', (code) => {
      console.log(`ℹ️ WhatsApp Bot Daemon exited with code ${code}.`);
      botProcess = null;
      isStartingBot = false;
    });

    // Guard window: keep isStartingBot true for 12 seconds so bot can finish boot & bind BOT_PORT
    setTimeout(() => {
      isStartingBot = false;
    }, 12000);
  });

  sock.connect(BOT_PORT, '127.0.0.1');
}

// Keep-Alive Watchdog: Check bot port every 10 seconds.
setInterval(() => {
  autoStartWhatsAppBot();
}, 10000);

function cleanup() {
  if (botProcess && Number.isInteger(botProcess.pid)) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /T /PID ${botProcess.pid}`, { stdio: 'ignore' });
      } else {
        botProcess.kill('SIGTERM');
      }
    } catch (e) {}
  }
}

process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });

server.listen(PORT, () => {
  console.log(`\n======================================================`);
  console.log(`🌐 Aaryan Aqua Billing Website is LIVE!`);
  console.log(`👉 Open in your browser: http://localhost:${PORT}`);
  console.log(`======================================================\n`);

  // Automatically start WhatsApp Bot daemon
  autoStartWhatsAppBot();
});

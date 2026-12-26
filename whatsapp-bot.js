const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const path = require('path');
const { exec } = require('child_process');
const mqtt = require('mqtt');

const WA_STATUS_TOPIC = 'aaryan_aqua_gst_billing_2026/whatsapp_status';
const WA_COMMANDS_TOPIC = 'aaryan_aqua_gst_billing_2026/whatsapp_commands';
const WA_ACK_TOPIC = 'aaryan_aqua_gst_billing_2026/whatsapp_ack';
let mqttBridgeClient = null;

process.on('uncaughtException', (err) => {
  const msg = err?.message || String(err);
  if (msg.includes('Execution context was destroyed') || msg.includes('Target closed') || msg.includes('Session closed') || msg.includes('detached Frame')) {
    console.log('🔄 Handled WhatsApp Web navigation state change safely.');
    return;
  }
  console.error('Bot uncaughtException:', err);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  if (msg.includes('Execution context was destroyed') || msg.includes('Target closed') || msg.includes('Session closed') || msg.includes('detached Frame')) {
    console.log('🔄 Handled WhatsApp Web navigation state change safely.');
    return;
  }
  console.error('Bot unhandledRejection:', reason);
});

const app = express();
const PORT = process.env.PORT || 3001;

const ALLOWED_ORIGINS = [
  'https://aaryanaqua.netlify.app',
  'https://aaryan-aqua-billing.netlify.app',
  'https://kandukurijagan1.github.io',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:5000',
  'http://localhost:8080',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:5000',
  'http://127.0.0.1:8080'
];

function isAllowedCorsOrigin(origin) {
  if (!origin || origin === 'null') return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
           (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  } catch (e) {
    return false;
  }
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedCorsOrigin(origin)) {
    res.header('Access-Control-Allow-Origin', origin || '*');
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedCorsOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error('CORS blocked by WhatsApp Bot security policy'));
    }
  }
}));
app.use(express.json({ limit: '50mb' }));

// State
let client = null;
let status = 'DISCONNECTED'; // DISCONNECTED | INITIALIZING | QR_READY | CODE_READY | AUTHENTICATING | CONNECTED | AUTH_FAILURE
let qrCodeDataUrl = null;
let rawQr = null;
let pairingCode = null;
let clientInfo = null;
let errorMessage = null;
let isInitializing = false;
let isShuttingDown = false;
let mqttReconnectTimer = null;
let qrTimestamp = null;
let activityLogs = [];

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) {}
}

// Companion API Authentication Token (CSPRNG; fail closed on all privileged companion routes)
const tokenFilePath = path.join(dataDir, '.companion_token');
function loadCompanionApiToken() {
  if (process.env.COMPANION_API_TOKEN && String(process.env.COMPANION_API_TOKEN).trim().length >= 16) {
    return String(process.env.COMPANION_API_TOKEN).trim();
  }
  try {
    if (fs.existsSync(tokenFilePath)) {
      const existing = fs.readFileSync(tokenFilePath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFilePath, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch (e) {
    return crypto.randomBytes(32).toString('hex');
  }
}
const COMPANION_API_TOKEN = loadCompanionApiToken();

function extractCompanionToken(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) return authHeader.slice(7).trim();
  const hdrToken = String(req.headers['x-companion-token'] || '').trim();
  if (hdrToken) return hdrToken;
  return '';
}

function hasValidCompanionToken(req) {
  const supplied = extractCompanionToken(req);
  if (!supplied || supplied.length !== COMPANION_API_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(supplied, 'utf8'), Buffer.from(COMPANION_API_TOKEN, 'utf8'));
  } catch (_) {
    return false;
  }
}

function requireCompanionAuth(req, res, next) {
  if (!hasValidCompanionToken(req)) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized: Valid companion API token required (Authorization: Bearer <token> or X-Companion-Token).'
    });
  }
  next();
}

const authPath = path.join(__dirname, 'data', '.wwebjs_auth');
const logsPath = path.join(__dirname, 'data', 'whatsapp_logs.json');
const invoicesPath = path.join(__dirname, 'data', 'invoices.json');
const productsPath = path.join(__dirname, 'data', 'products.json');
const partiesPath = path.join(__dirname, 'data', 'parties.json');
const settingsPath = path.join(__dirname, 'data', 'settings.json');

// Local Multi-User Instant Sync SSE subscribers
const syncSseClients = new Set();

function broadcastSyncMutation(mutation) {
  const payload = JSON.stringify(mutation);
  for (const clientRes of syncSseClients) {
    try {
      clientRes.write(`data: ${payload}\n\n`);
    } catch (e) {
      syncSseClients.delete(clientRes);
    }
  }
}

// Hydrate existing activity logs from disk
try {
  if (fs.existsSync(logsPath)) {
    const raw = fs.readFileSync(logsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) activityLogs = parsed;
  }
} catch (e) {
  console.warn('Could not read existing whatsapp_logs.json:', e.message);
}

// Server-Sent Events subscribers
const sseClients = new Set();

function broadcastStatus() {
  const currentStatus = getStatus();
  const payload = JSON.stringify(currentStatus);
  for (const clientRes of sseClients) {
    try {
      clientRes.write(`data: ${payload}\n\n`);
    } catch (e) {
      sseClients.delete(clientRes);
    }
  }

  // SECURITY (SEC-03): NEVER transmit QR codes, pairing codes, or phone numbers over public MQTT!
  if (mqttBridgeClient && mqttBridgeClient.connected) {
    try {
      const publicStatus = JSON.stringify({
        status: currentStatus.status,
        isReady: currentStatus.status === 'CONNECTED',
        lastHeartbeat: Date.now(),
        timestamp: Date.now()
      });
      mqttBridgeClient.publish(WA_STATUS_TOPIC, publicStatus, { qos: 0, retain: true });
    } catch (e) {
      console.warn('MQTT broadcast status error:', e.message);
    }
  }
}

function killLingeringChromeProcesses() {
  const pidFile = path.join(__dirname, 'data', 'chrome_bot.pid');
  try {
    if (fs.existsSync(pidFile)) {
      const savedPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (savedPid && !isNaN(savedPid)) {
        if (process.platform === 'win32') {
          const { execSync } = require('child_process');
          try { execSync(`taskkill /F /T /PID ${savedPid}`, { stdio: 'ignore', timeout: 3000 }); } catch (e) {}
        } else {
          try { process.kill(savedPid, 'SIGKILL'); } catch (e) {}
        }
      }
      try { fs.unlinkSync(pidFile); } catch (e) {}
    }
  } catch (e) {}

  if (process.platform === 'win32') {
    try {
      const { execSync } = require('child_process');
      const psScript = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge' -and $_.CommandLine -like '*wwebjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psScript}"`, { stdio: 'ignore', timeout: 4000 });
    } catch (e) {}
  }
}

function cleanChromiumLocks(dir) {
  try {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        cleanChromiumLocks(fullPath);
      } else if (
        entry.name.startsWith('Singleton') || 
        entry.name === 'SingletonLock' || 
        entry.name === 'SingletonCookie' || 
        entry.name === 'SingletonSocket' || 
        entry.name === 'lockfile' || 
        entry.name === 'LOCK' ||
        entry.name === 'DevToolsActivePort'
      ) {
        try { fs.unlinkSync(fullPath); } catch (e) {}
      }
    }
  } catch (e) {}
}

async function handleDisconnect() {
  console.log('🚪 Disconnecting & unlinking WhatsApp device...');
  try {
    if (client) {
      try { await client.logout(); } catch (e) {}
      try {
        if (client.pupBrowser) {
          const proc = client.pupBrowser.process();
          if (proc?.pid) {
            try { process.kill(proc.pid, 'SIGKILL'); } catch (e) {}
          }
          await client.pupBrowser.close();
        }
      } catch (e) {}
      try { await client.destroy(); } catch (e) {}
      client = null;
    }
  } catch (e) {}

  killLingeringChromeProcesses();
  await new Promise(r => setTimeout(r, 400));
  cleanChromiumLocks(authPath);

  try {
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
      console.log('🧹 Cleaned session auth folder on disconnect.');
    }
  } catch (e) {}
  try {
    const qrFile = path.join(__dirname, 'whatsapp_qr.png');
    if (fs.existsSync(qrFile)) fs.unlinkSync(qrFile);
  } catch (e) {}

  status = 'DISCONNECTED';
  clientInfo = null;
  qrCodeDataUrl = null;
  rawQr = null;
  pairingCode = null;
  logActivity({ type: 'STATUS', status: 'DISCONNECTED', desc: 'Device unlinked by user' });
  broadcastStatus();
  console.log('🔄 Starting fresh WhatsApp engine for next connection in 1 second...');
  setTimeout(() => initClient({ forceClean: true }), 1000);
}

async function handlePairCodeRequest(rawPhone) {
  if (!rawPhone) throw new Error('Phone number is required');
  let digits = rawPhone.toString().replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  else if (digits.length === 11 && digits.startsWith('0')) digits = '91' + digits.substring(1);

  console.log(`🔑 Generating WhatsApp pairing code for +${digits}...`);

  // Case 1: If client is already connected to this phone number
  if (status === 'CONNECTED' && clientInfo && clientInfo.phone) {
    const connectedDigits = String(clientInfo.phone).replace(/\D/g, '');
    if (connectedDigits.endsWith(digits.slice(-10))) {
      console.log(`ℹ️ Phone +${digits} is already connected to this bot!`);
      broadcastStatus();
      return 'ALREADY_CONNECTED';
    }
  }

  // Case 2: Client is currently active on the pairing / QR screen
  if (client && client.pupPage && !client.pupPage.isClosed() && (status === 'QR_READY' || status === 'CODE_READY')) {
    try {
      if (typeof client.requestPairingCode === 'function') {
        const code = await client.requestPairingCode(digits, true);
        if (code) {
          pairingCode = code;
          status = 'CODE_READY';
          qrCodeDataUrl = null;
          rawQr = null;
          qrTimestamp = null;
          isInitializing = false;
          broadcastStatus();
          console.log(`🔑 Instant pairing code generated: ${code}`);
          return code;
        }
      }
    } catch (e) {
      console.warn('Direct client.requestPairingCode note:', e.message, '- starting fresh pairing client');
    }
  }

  // Case 3: If connected to another phone, disconnect previous session first
  if (status === 'CONNECTED') {
    console.log(`🔄 Re-pairing requested for new number +${digits}, unlinking current session...`);
    await handleDisconnect();
    await new Promise(r => setTimeout(r, 1200));
  }

  // Case 4: Launch fresh client with pairPhone
  initClient({ forceClean: true, pairPhone: digits });
  return null;
}

function initMqttBridge() {
  const brokers = [
    'mqtt://broker.emqx.io:1883',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt'
  ];
  let brokerIdx = 0;

  function scheduleReconnect() {
    if (isShuttingDown || mqttReconnectTimer) return;
    mqttReconnectTimer = setTimeout(() => {
      mqttReconnectTimer = null;
      if (isShuttingDown) return;
      brokerIdx = (brokerIdx + 1) % brokers.length;
      connect();
    }, 3000);
  }

  function connect() {
    if (isShuttingDown) return;
    if (mqttBridgeClient) {
      try { mqttBridgeClient.end(true); } catch (e) {}
      mqttBridgeClient = null;
    }
    const broker = brokers[brokerIdx];
    console.log(`🔌 Connecting WhatsApp Bot to Cloud Mesh Broker: ${broker}...`);

    mqttBridgeClient = mqtt.connect(broker, {
      clientId: 'wa_host_daemon_' + Math.random().toString(36).substring(2, 8),
      clean: true,
      keepalive: 15,
      reconnectPeriod: 3000,
      connectTimeout: 6000,
      will: {
        topic: WA_STATUS_TOPIC,
        payload: JSON.stringify({
          status: 'DISCONNECTED',
          isReady: false,
          lastHeartbeat: 0,
          timestamp: 0,
          desc: 'Bot offline (process terminated)'
        }),
        qos: 1,
        retain: true
      }
    });

    mqttBridgeClient.on('connect', () => {
      console.log(`⚡ WhatsApp Bot Cloud Mesh ACTIVE via ${broker}! Synchronizing live QR & commands to GitHub Pages / Cloud.`);
      mqttBridgeClient.subscribe(WA_COMMANDS_TOPIC, { qos: 0 });
      broadcastStatus();

      // Ensure periodic 8s heartbeat so web clients know the bot is genuinely alive
      if (!global.waHeartbeatInterval) {
        global.waHeartbeatInterval = setInterval(() => {
          if (mqttBridgeClient && mqttBridgeClient.connected) {
            broadcastStatus();
          } else {
            clearInterval(global.waHeartbeatInterval);
            global.waHeartbeatInterval = null;
          }
        }, 8000);
      }
    });

    mqttBridgeClient.on('message', async (topic, message) => {
      if (topic === WA_COMMANDS_TOPIC) {
        try {
          const cmd = JSON.parse(message.toString());
          console.log('📨 Received WhatsApp Cloud Command:', cmd.command || cmd.action);

          if (cmd.command === 'refresh_qr' || cmd.action === 'refresh_qr') {
            console.log('🔄 Remote refresh QR requested...');
            initClient({ forceClean: false });
          } else if (cmd.command === 'pair_code' || cmd.action === 'pair_code') {
            if (cmd.phone) {
              console.log('🔑 Remote pairing code requested for:', cmd.phone);
              handlePairCodeRequest(cmd.phone).catch(e => console.error('handlePairCodeRequest error:', e.message));
            }
          } else if (cmd.command === 'get_status' || cmd.action === 'get_status') {
            broadcastStatus();
          } else if (cmd.command === 'disconnect' || cmd.action === 'disconnect') {
            await handleDisconnect();
          } else if (cmd.command === 'restart' || cmd.action === 'restart') {
            console.log('🔄 Remote restart requested with session preserved...');
            initClient({ forceRestart: true });
          } else if (cmd.command === 'send_message' || cmd.action === 'send_message') {
            if (status === 'CONNECTED' && client && cmd.phone && cmd.text) {
              const chatId = await resolveChatId(cmd.phone);
              if (chatId) {
                console.log(`💬 Sending WhatsApp Message via Cloud Mesh to +${cmd.phone}...`);
                try {
                  await safeClientSendMessage(chatId, cmd.text);
                  logActivity({ type: 'MESSAGE', phone: cmd.phone, status: 'SENT' });
                  console.log(`✅ WhatsApp Message delivered to +${cmd.phone}!`);
                  if (mqttBridgeClient && mqttBridgeClient.connected) {
                    mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                      commandId: cmd.commandId || cmd.timestamp,
                      phone: cmd.phone,
                      status: 'DELIVERED',
                      timestamp: Date.now()
                    }));
                  }
                } catch (sendErr) {
                  console.error(`❌ Send message error to +${cmd.phone}:`, sendErr.message);
                  if (mqttBridgeClient && mqttBridgeClient.connected) {
                    mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                      commandId: cmd.commandId || cmd.timestamp,
                      phone: cmd.phone,
                      status: 'FAILED',
                      error: sendErr.message,
                      timestamp: Date.now()
                    }));
                  }
                }
              } else {
                if (mqttBridgeClient && mqttBridgeClient.connected) {
                  mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                    commandId: cmd.commandId || cmd.timestamp,
                    phone: cmd.phone,
                    status: 'FAILED',
                    error: 'Invalid phone number format: ' + cmd.phone,
                    timestamp: Date.now()
                  }));
                }
              }
            } else {
              if (mqttBridgeClient && mqttBridgeClient.connected) {
                mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                  commandId: cmd.commandId || cmd.timestamp,
                  phone: cmd.phone,
                  status: 'FAILED',
                  error: 'Bot not ready (status: ' + status + ')',
                  timestamp: Date.now()
                }));
              }
            }
          } else if (cmd.command === 'send_invoice' || cmd.action === 'send_invoice') {
            if (status === 'CONNECTED' && client && cmd.phone) {
              const chatId = await resolveChatId(cmd.phone);
              if (chatId) {
                console.log(`📄 Sending WhatsApp Invoice & PDF via Cloud Mesh to +${cmd.phone}...`);
                try {
                  let mediaSent = false;
                  let textSent = false;
                  let lastErr = null;

                  let pdfData = cmd.pdfBase64;
                  if (!pdfData && cmd.pdfUrl && typeof cmd.pdfUrl === 'string' && cmd.pdfUrl.startsWith('http')) {
                    try {
                      pdfData = await fetchPdfBase64FromUrl(cmd.pdfUrl);
                    } catch (uErr) {
                      console.warn('PDF download from URL note:', uErr.message);
                    }
                  }

                  if (pdfData) {
                    try {
                      const docCaption = sanitizeCaption(cmd.caption || `📄 ${cmd.filename || 'Tax Invoice'} - Aaryan Aqua Needs`);
                      await safeClientSendPdf(chatId, cmd.filename || 'Invoice.pdf', pdfData, docCaption);
                      mediaSent = true;
                      console.log(`📄 WhatsApp Invoice (WITH PDF) delivered to +${cmd.phone}!`);
                    } catch (mediaErr) {
                      lastErr = mediaErr;
                      console.warn(`⚠️ Cloud Mesh PDF media dispatch error (${mediaErr.message}), automatically ensuring text breakdown delivery...`);
                    }
                  }

                  if (cmd.text) {
                    try {
                      await safeClientSendMessage(chatId, cmd.text);
                      textSent = true;
                      console.log(`💬 WhatsApp Invoice (GREETING & DETAILS) delivered to +${cmd.phone}!`);
                    } catch (textErr) {
                      lastErr = textErr;
                      console.error(`❌ Cloud Mesh text dispatch error to +${cmd.phone}:`, textErr.message);
                    }
                  }

                  if (mediaSent || textSent) {
                    logActivity({ type: mediaSent ? 'INVOICE_PDF' : 'MESSAGE', phone: cmd.phone, filename: cmd.filename, status: 'SENT' });
                    if (mqttBridgeClient && mqttBridgeClient.connected) {
                      mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                        commandId: cmd.commandId || cmd.timestamp,
                        phone: cmd.phone,
                        status: 'DELIVERED',
                        timestamp: Date.now()
                      }));
                    }
                  } else {
                    throw lastErr || new Error('Failed to dispatch message or PDF via bot');
                  }
                } catch (invErr) {
                  console.error(`❌ Send invoice error to +${cmd.phone}:`, invErr.message);
                  if (mqttBridgeClient && mqttBridgeClient.connected) {
                    mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                      commandId: cmd.commandId || cmd.timestamp,
                      phone: cmd.phone,
                      status: 'FAILED',
                      error: invErr.message,
                      timestamp: Date.now()
                    }));
                  }
                }
              } else {
                if (mqttBridgeClient && mqttBridgeClient.connected) {
                  mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                    commandId: cmd.commandId || cmd.timestamp,
                    phone: cmd.phone,
                    status: 'FAILED',
                    error: 'Invalid phone number format: ' + cmd.phone,
                    timestamp: Date.now()
                  }));
                }
              }
            } else {
              if (mqttBridgeClient && mqttBridgeClient.connected) {
                mqttBridgeClient.publish(WA_ACK_TOPIC, JSON.stringify({
                  commandId: cmd.commandId || cmd.timestamp,
                  phone: cmd.phone,
                  status: 'FAILED',
                  error: 'Bot not ready (status: ' + status + ')',
                  timestamp: Date.now()
                }));
              }
            }
          }
        } catch (e) {
          console.error('MQTT command error:', e.message);
        }
      }
    });

    mqttBridgeClient.on('error', (err) => {
      console.warn('MQTT mesh bridge error:', err.message);
      if (!isShuttingDown) scheduleReconnect();
    });

    mqttBridgeClient.on('close', () => {
      if (isShuttingDown) return;
      console.warn('MQTT mesh bridge closed, reconnecting to mesh...');
      scheduleReconnect();
    });
  }

  connect();
}

function logActivity(entry) {
  const item = {
    id: 'wa_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    timestamp: new Date().toISOString(),
    ...entry
  };
  activityLogs.unshift(item);
  if (activityLogs.length > 100) activityLogs.pop();
  try {
    fs.writeFileSync(logsPath, JSON.stringify(activityLogs, null, 2), 'utf8');
  } catch (e) {}
  broadcastStatus();
}

function getStatus() {
  const qrAgeMs = qrTimestamp ? (Date.now() - qrTimestamp) : null;
  const qrExpiresInSec = qrTimestamp ? Math.max(0, Math.round((28000 - qrAgeMs) / 1000)) : 0;
  const isQrExpired = qrTimestamp ? (qrAgeMs > 30000) : false;

  return {
    status: (isQrExpired && status === 'QR_READY') ? 'QR_EXPIRED' : status,
    isReady: status === 'CONNECTED',
    qrCodeDataUrl: isQrExpired ? null : qrCodeDataUrl,
    rawQr: isQrExpired ? null : rawQr,
    pairingCode,
    clientInfo,
    errorMessage,
    qrTimestamp,
    qrExpiresInSec,
    isQrExpired,
    lastHeartbeat: Date.now(),
    timestamp: Date.now()
  };
}

function formatPhone(phone) {
  if (!phone) return null;
  let digits = phone.toString().replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  else if (digits.length === 11 && digits.startsWith('0')) digits = '91' + digits.substring(1);
  return digits.length >= 10 ? `${digits}@c.us` : null;
}

async function resolveChatId(phone) {
  if (!phone) return null;
  let digits = phone.toString().replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  else if (digits.length === 11 && digits.startsWith('0')) digits = '91' + digits.substring(1);
  if (!digits || digits.length < 10) return null;

  if (client) {
    try {
      const numId = await client.getNumberId(digits);
      if (numId && numId._serialized && !numId._serialized.includes('@lid')) {
        return numId._serialized;
      }
    } catch (e) {
      console.warn('getNumberId note:', e?.message || e);
    }
  }
  return `${digits}@c.us`;
}

function sanitizeCaption(str) {
  if (!str || typeof str !== 'string') return '';
  let trimmed = str.trim();
  // Strip out accidental raw base64 or long payload strings from WhatsApp document caption
  if (trimmed.startsWith('data:') || trimmed.startsWith('JVBERi0')) {
    return '';
  }
  if (trimmed.length > 1024) {
    trimmed = trimmed.substring(0, 1020) + '...';
  }
  return trimmed;
}

function getChromeVersion() {
  try {
    const cp = findChromeExecutable();
    if (cp) {
      const chromeDir = path.dirname(cp);
      if (fs.existsSync(chromeDir)) {
        const entries = fs.readdirSync(chromeDir);
        const verDir = entries.find(e => /^\d+\.\d+\.\d+\.\d+$/.test(e));
        if (verDir) return verDir;
      }
    }
  } catch (e) {}
  return '156.0.8078.81';
}

function findChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.USERPROFILE || 'C:\\Users\\ADMIN', '.cache', 'puppeteer', 'chrome', 'win64-146.0.7680.31', 'chrome-win64', 'chrome.exe'),
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return undefined;
}

async function safeClientSendMessage(chatId, content, options = {}) {
  if (!client) throw new Error('WhatsApp bot client is not initialized');
  try {
    return await client.sendMessage(chatId, content, options);
  } catch (err) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('detached Frame') || errMsg.includes('Execution context was destroyed') || errMsg.includes('Target closed') || errMsg.includes('Session closed')) {
      console.warn('⚠️ WhatsApp Web Puppeteer frame detached. Attempting live page reload recovery...', errMsg);
      if (client && client.pupPage && !client.pupPage.isClosed()) {
        try {
          await client.pupPage.reload({ waitUntil: 'networkidle0', timeout: 25000 });
          await new Promise(r => setTimeout(r, 2000));
          return await client.sendMessage(chatId, content, options);
        } catch (reloadErr) {
          console.warn('Live page reload recovery failed, restarting engine with preserved session...', reloadErr.message);
        }
      }
      // Re-initialize client without wiping auth session
      initClient({ forceRestart: true });
    }
    throw err;
  }
}

function isPrivateOrBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function fetchPdfBase64FromUrl(rawUrl, redirectCount = 0) {
  const MAX_REDIRECTS = 3;
  const MAX_BYTES = 15 * 1024 * 1024;
  if (!rawUrl || redirectCount > MAX_REDIRECTS) return Promise.resolve(null);
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (e) {
    return Promise.resolve(null);
  }
  if (parsed.protocol !== 'https:' || isPrivateOrBlockedHost(parsed.hostname)) {
    console.warn('Blocked unsafe PDF URL fetch attempt:', parsed.hostname);
    return Promise.resolve(null);
  }
  const httpsMod = require('https');
  return new Promise((resolve) => {
    const req = httpsMod.get(parsed.toString(), { timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, parsed).toString(); } catch (e) { return resolve(null); }
        return fetchPdfBase64FromUrl(nextUrl, redirectCount + 1).then(resolve);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BYTES) {
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (totalBytes > MAX_BYTES) return;
        resolve(Buffer.concat(chunks).toString('base64'));
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function safeClientSendPdf(chatId, filename, pdfBase64, caption = '') {
  if (!client) throw new Error('WhatsApp bot client is not initialized');
  const cleanB64 = String(pdfBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const docCaption = sanitizeCaption(caption || `📄 ${filename || 'Tax Invoice'} - Aaryan Aqua Needs`);
  const pdfName = String(filename || 'Tax_Invoice.pdf').endsWith('.pdf') ? filename : `${filename || 'Tax_Invoice'}.pdf`;

  console.log(`📤 Dispatching PDF document "${pdfName}" to ${chatId}...`);

  // Direct evaluation using WhatsApp Web's verified native media pipeline
  if (client.pupPage && !client.pupPage.isClosed()) {
    try {
      const result = await client.pupPage.evaluate(async (targetChatId, b64, fname, cap) => {
        try {
          const chat = await window.WWebJS.getChat(targetChatId, { getAsModel: false });
          if (!chat) throw new Error('Chat not found for ' + targetChatId);
          const actualChat = (chat && chat.chat) ? chat.chat : chat;

          const mediaInfo = {
            mimetype: 'application/pdf',
            data: b64,
            filename: fname || 'Tax_Invoice.pdf'
          };

          const file = window.WWebJS.mediaInfoToFile(mediaInfo);
          const OpaqueData = window.require('WAWebMediaOpaqueData');
          const opaqueData = await OpaqueData.createFromData(file, mediaInfo.mimetype);
          const mediaPrep = window.require('WAWebPrepRawMedia').prepRawMedia(opaqueData, { asDocument: true });
          const mediaData = await mediaPrep.waitForPrep();
          const mediaObject = window.require('WAWebMediaStorage').getOrCreateMediaObject(mediaData.filehash);
          const mediaType = window.require('WAWebMmsMediaTypes').msgToMediaType({ type: mediaData.type });
          const dataToUpload = { mimetype: mediaData.mimetype, mediaObject, mediaType };
          const { uploadMedia } = window.require('WAWebMediaMmsV4Upload');
          const uploadedMedia = await uploadMedia(dataToUpload);
          const mediaEntry = uploadedMedia.mediaEntry;
          if (!mediaEntry) throw new Error('MMS media upload failed: mediaEntry is null');

          mediaData.set({
            clientUrl: mediaEntry.deprecatedMms3Url || mediaEntry.mmsUrl || mediaEntry.directPath,
            deprecatedMms3Url: mediaEntry.deprecatedMms3Url,
            directPath: mediaEntry.directPath,
            mediaKey: mediaEntry.mediaKey,
            mediaKeyTimestamp: mediaEntry.mediaKeyTimestamp,
            filehash: mediaObject.filehash,
            encFilehash: mediaEntry.encFilehash,
            uploadhash: mediaObject.filehash,
            size: mediaObject.size,
            filename: fname || 'Tax_Invoice.pdf'
          });

          const { getMaybeMeLidUser, getMaybeMePnUser } = window.require('WAWebUserPrefsMeUser');
          const lidUser = getMaybeMeLidUser();
          const meUser = getMaybeMePnUser();
          const newId = await window.require('WAWebMsgKey').newId();
          let from = actualChat.id.isLid() ? lidUser : meUser;

          const newMsgKey = new (window.require('WAWebMsgKey'))({
            from: from,
            to: actualChat.id,
            id: newId,
            selfDir: 'out',
          });

          const ephemeralFields = window.require('WAWebGetEphemeralFieldsMsgActionsUtils').getEphemeralFields(actualChat);
          const mediaJson = mediaData.toJSON ? mediaData.toJSON() : mediaData;

          const message = {
            id: newMsgKey,
            ack: 0,
            caption: cap || '',
            filename: fname || 'Tax_Invoice.pdf',
            from: from,
            to: actualChat.id,
            local: true,
            self: 'out',
            t: Math.floor(Date.now() / 1000),
            isNewMsg: true,
            type: 'document',
            ...ephemeralFields,
            ...mediaJson,
          };
          delete message.body;

          const [msgPromise, sendMsgResultPromise] = window.require('WAWebSendMsgChatAction').addAndSendMsgToChat(actualChat, message);
          const msg = await msgPromise;
          const sendRes = await sendMsgResultPromise;
          if (sendRes && sendRes.messageSendResult && sendRes.messageSendResult !== 'OK') {
            throw new Error('Message send result: ' + sendRes.messageSendResult);
          }
          return { ok: true, id: msg?.id?._serialized || newMsgKey._serialized };
        } catch (innerErr) {
          return { ok: false, error: innerErr?.message || String(innerErr) };
        }
      }, chatId, cleanB64, pdfName, docCaption);

      if (result && result.ok) {
        console.log(`✅ PDF document "${pdfName}" successfully delivered to ${chatId}!`);
        return result;
      }
      if (result && result.error) {
        console.warn('Native PDF dispatch note:', result.error, 'Trying fallback...');
      }
    } catch (evalErr) {
      console.warn('Puppeteer evaluate note:', evalErr.message, 'Trying fallback...');
    }
  }

  // Fallback: Official MessageMedia document sending via client.sendMessage
  try {
    const media = new MessageMedia('application/pdf', cleanB64, pdfName);
    const result = await safeClientSendMessage(chatId, media, {
      caption: docCaption,
      sendMediaAsDocument: true
    });
    console.log(`✅ PDF document successfully delivered via MessageMedia fallback to ${chatId}!`);
    return result || { ok: true, id: 'sent' };
  } catch (mediaErr) {
    console.error('MessageMedia delivery error:', mediaErr.message);
    throw mediaErr;
  }
}

async function initClient(options = {}) {
  const { forceClean = false, forceRestart = false, pairPhone = null, retryCount = 0 } = options;
  if (status === 'CONNECTED' && !forceClean && !forceRestart) return getStatus();
  if (isInitializing) return getStatus();

  isInitializing = true;
  status = 'INITIALIZING';
  qrCodeDataUrl = null;
  rawQr = null;
  pairingCode = null;
  errorMessage = null;
  broadcastStatus();

  try {
    if (client) {
      try {
        if (client.pupBrowser) {
          const proc = client.pupBrowser.process();
          if (proc?.pid) {
            try { process.kill(proc.pid, 'SIGKILL'); } catch (e) {}
          }
          await client.pupBrowser.close();
        }
      } catch (e) {}
      try { await client.destroy(); } catch (e) {}
      client = null;
    }

    killLingeringChromeProcesses();
    await new Promise(r => setTimeout(r, 400));
    cleanChromiumLocks(authPath);

    if (forceClean) {
      try {
        if (fs.existsSync(authPath)) {
          fs.rmSync(authPath, { recursive: true, force: true });
          console.log('🧹 Cleaned session auth folder.');
        }
      } catch (e) {
        console.warn('Could not remove authPath:', e.message);
      }
      try {
        const qrFile = path.join(__dirname, 'whatsapp_qr.png');
        if (fs.existsSync(qrFile)) fs.unlinkSync(qrFile);
      } catch (e) {}
    }

    const chromePath = findChromeExecutable();
    const chromeVer = getChromeVersion();
    const puppeteerArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1280,800'
    ];

    const puppeteerConfig = {
      headless: true,
      args: puppeteerArgs
    };
    if (chromePath) {
      puppeteerConfig.executablePath = chromePath;
    }

    const clientConfig = {
      authStrategy: new LocalAuth({ dataPath: authPath }),
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`,
      webVersionCache: {
        type: 'none'
      },
      puppeteer: puppeteerConfig
    };

    if (pairPhone) {
      let digits = pairPhone.toString().replace(/\D/g, '');
      if (digits.length === 10) digits = '91' + digits;
      clientConfig.pairWithPhoneNumber = { phoneNumber: digits, showNotification: true };
    }

    client = new Client(clientConfig);

    client.on('qr', async (qr) => {
      console.log('📱 WhatsApp QR Code Generated! Waiting for scan...');
      rawQr = qr;
      status = 'QR_READY';
      pairingCode = null;
      isInitializing = false;
      qrTimestamp = Date.now();
      try {
        qrCodeDataUrl = await qrcode.toDataURL(qr, {
          width: 320,
          margin: 2,
          color: { dark: '#0a4b5c', light: '#ffffff' }
        });
      } catch (err) {
        console.error('QR generate error:', err);
      }
      broadcastStatus();
    });

    client.on('code', (code) => {
      console.log('🔑 WhatsApp Pairing Code Received:', code);
      pairingCode = code;
      status = 'CODE_READY';
      qrCodeDataUrl = null;
      isInitializing = false;
      broadcastStatus();
    });

    client.on('authenticated', () => {
      console.log('🔐 Authenticated successfully!');
      status = 'AUTHENTICATING';
      qrCodeDataUrl = null;
      rawQr = null;
      pairingCode = null;
      qrTimestamp = null;
      isInitializing = false;
      broadcastStatus();

      if (global.authReadyCheck) clearInterval(global.authReadyCheck);
      global.authReadyCheck = setInterval(async () => {
        if (status === 'CONNECTED') {
          clearInterval(global.authReadyCheck);
          return;
        }
        if (client && client.pupPage && !client.pupPage.isClosed()) {
          try {
            const me = await client.pupPage.evaluate(() => {
              try {
                const pn = window.require('WAWebUserPrefsMeUser').getMaybeMePnUser();
                const lid = window.require('WAWebUserPrefsMeUser').getMaybeMeLidUser();
                const user = pn?.user || lid?.user;
                if (user) {
                  return {
                    pushname: (window.require('WAWebConnModel')?.Conn?.pushname) || 'Admin',
                    phone: user
                  };
                }
              } catch (e) {}
              return null;
            });
            if (me) {
              clearInterval(global.authReadyCheck);
              console.log('🎉 WhatsApp Bot detected active session in browser!');
              status = 'CONNECTED';
              clientInfo = me;
              logActivity({ type: 'STATUS', status: 'CONNECTED', desc: 'Bot linked successfully' });
              broadcastStatus();
            }
          } catch (e) {}
        }
      }, 1500);
    });

    client.on('ready', () => {
      if (global.authReadyCheck) {
        clearInterval(global.authReadyCheck);
        global.authReadyCheck = null;
      }
      console.log('🎉 WhatsApp Bot is Ready and Connected!');
      status = 'CONNECTED';
      qrCodeDataUrl = null;
      rawQr = null;
      pairingCode = null;
      qrTimestamp = null;
      isInitializing = false;
      const me = client.info || {};
      clientInfo = {
        pushname: me.pushname || 'Admin',
        phone: me.wid?.user || ''
      };
      logActivity({ type: 'STATUS', status: 'CONNECTED', desc: 'Bot linked successfully' });
      broadcastStatus();

      // Persist browser process PID for clean lifecycle management on exit & restart
      try {
        if (client && client.pupBrowser) {
          const proc = client.pupBrowser.process();
          if (proc?.pid) {
            fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
            fs.writeFileSync(path.join(__dirname, 'data', 'chrome_bot.pid'), String(proc.pid), 'utf8');
          }
        }
      } catch (e) {}
    });

    client.on('auth_failure', (msg) => {
      if (global.authReadyCheck) { clearInterval(global.authReadyCheck); global.authReadyCheck = null; }
      console.error('❌ Auth failure notice:', msg);
      status = 'AUTH_FAILURE';
      errorMessage = msg || 'Authentication failed';
      isInitializing = false;
      broadcastStatus();
      if (!isShuttingDown) {
        console.log('🔄 Auth notice received. Retrying with preserved session in 5s...');
        setTimeout(() => { if (!isShuttingDown) initClient({ forceClean: false, forceRestart: true }); }, 5000);
      }
    });

    client.on('disconnected', (reason) => {
      if (global.authReadyCheck) { clearInterval(global.authReadyCheck); global.authReadyCheck = null; }
      console.log('⚠️ Disconnected:', reason);
      status = 'DISCONNECTED';
      clientInfo = null;
      isInitializing = false;
      logActivity({ type: 'STATUS', status: 'DISCONNECTED', desc: reason });
      broadcastStatus();
      // NEVER wipe session on disk automatically! Reconnect preserving session.
      if (!isShuttingDown) {
        console.log(`🔄 Disconnected (${reason || 'idle/network'}). Auto-reconnecting with preserved session in 5s...`);
        setTimeout(() => { if (!isShuttingDown) initClient({ forceClean: false, forceRestart: true }); }, 5000);
      }
    });

    await client.initialize();
  } catch (err) {
    console.error('Client init error:', err.message);
    status = 'DISCONNECTED';
    isInitializing = false;
    errorMessage = err.message;
    broadcastStatus();
    if (retryCount < 3) {
      console.log(`🔄 Retrying WhatsApp engine initialization in 3 seconds (attempt ${retryCount + 1}/3)...`);
      setTimeout(() => initClient({ ...options, retryCount: retryCount + 1 }), 3000);
    }
  }

  return getStatus();
}

// API Routes
app.get('/api/whatsapp/status', (req, res) => {
  const st = getStatus();
  if (hasValidCompanionToken(req)) {
    return res.json(st);
  }
  // Unauthenticated callers receive minimal non-sensitive status only (no QR, pairingCode, or phone!)
  res.json({
    status: st.status,
    isReady: st.status === 'CONNECTED',
    timestamp: Date.now()
  });
});

app.get('/api/whatsapp/events', requireCompanionAuth, (req, res) => {
  const origin = req.headers.origin;
  const corsOrigin = isAllowedCorsOrigin(origin) ? (origin || '*') : ALLOWED_ORIGINS[0];
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': corsOrigin,
    'Vary': 'Origin',
    'Access-Control-Allow-Private-Network': 'true'
  });
  res.write(`data: ${JSON.stringify(getStatus())}\n\n`);
  sseClients.add(res);
  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.post('/api/whatsapp/connect', requireCompanionAuth, async (req, res) => {
  const forceClean = req.body?.forceClean || false;
  initClient({ forceClean });
  res.json({ ok: true, message: 'Initialization started', ...getStatus() });
});

app.post('/api/whatsapp/refresh-qr', requireCompanionAuth, async (req, res) => {
  console.log('🔄 Refreshing WhatsApp QR Code...');
  initClient({ forceClean: false });
  res.json({ ok: true, message: 'Refreshing QR code', ...getStatus() });
});

app.post('/api/whatsapp/pair-code', requireCompanionAuth, async (req, res) => {
  const { phone } = req.body || {};
  if (!phone) return res.status(400).json({ ok: false, error: 'Phone number required' });
  try {
    const code = await handlePairCodeRequest(phone);
    if (code === 'ALREADY_CONNECTED') {
      return res.json({ ok: true, alreadyConnected: true, message: 'This phone is already linked and active!', ...getStatus() });
    }
    res.json({ ok: true, code, message: code ? 'Pairing code generated' : 'Pairing requested', ...getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/whatsapp/disconnect', requireCompanionAuth, async (req, res) => {
  await handleDisconnect();
  res.json({ ok: true });
});

app.post('/api/whatsapp/restart', requireCompanionAuth, async (req, res) => {
  console.log('🔄 Restarting WhatsApp Bot engine with session preserved...');
  initClient({ forceRestart: true });
  res.json({ ok: true, message: 'Restarting WhatsApp engine with session preserved' });
});

app.post('/api/whatsapp/send-message', requireCompanionAuth, async (req, res) => {
  const { phone, text } = req.body || {};
  if (status !== 'CONNECTED' || !client) {
    return res.status(503).json({ ok: false, error: 'WhatsApp Bot not connected' });
  }
  const chatId = await resolveChatId(phone);
  if (!chatId) return res.status(400).json({ ok: false, error: 'Invalid phone number' });

  try {
    const result = await safeClientSendMessage(chatId, text);
    logActivity({ type: 'MESSAGE', phone, status: 'SENT' });
    res.json({ ok: true, messageId: result?.id?._serialized || 'sent' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/whatsapp/send-invoice', requireCompanionAuth, async (req, res) => {
  const { phone, text, filename, pdfBase64, pdfUrl, caption } = req.body || {};
  if (status !== 'CONNECTED' || !client) {
    return res.status(503).json({ ok: false, error: 'WhatsApp Bot not connected' });
  }
  const chatId = await resolveChatId(phone);
  if (!chatId) return res.status(400).json({ ok: false, error: 'Invalid phone number' });

  let mediaSent = false;
  let textSent = false;
  let lastErr = null;

  let pdfData = pdfBase64;
  if (!pdfData && pdfUrl && typeof pdfUrl === 'string' && pdfUrl.startsWith('http')) {
    try {
      pdfData = await fetchPdfBase64FromUrl(pdfUrl);
    } catch (uErr) {
      console.warn('PDF download from URL note:', uErr.message);
    }
  }

  // 1. If PDF base64 is provided, try sending PDF document
  if (pdfData) {
    try {
      const docCaption = sanitizeCaption(caption || `📄 ${filename || 'Tax Invoice'} - Aaryan Aqua Needs`);
      await safeClientSendPdf(chatId, filename || 'Invoice.pdf', pdfData, docCaption);
      mediaSent = true;
      console.log(`📄 WhatsApp Invoice PDF document successfully delivered to +${phone}!`);
    } catch (mediaErr) {
      lastErr = mediaErr;
      console.warn(`⚠️ WhatsApp PDF media dispatch note for +${phone} (${mediaErr.message}). Automatically delivering complete text breakdown...`);
    }
  }

  // 2. Deliver complete text greeting, salutations & items breakdown
  if (text) {
    try {
      await safeClientSendMessage(chatId, text);
      textSent = true;
      console.log(`💬 WhatsApp Invoice complete text breakdown & Drive PDF link delivered to +${phone}!`);
    } catch (textErr) {
      lastErr = textErr;
      console.error(`❌ Send text error to +${phone}:`, textErr.message);
    }
  }

  if (mediaSent || textSent) {
    logActivity({
      type: mediaSent ? 'INVOICE_PDF' : 'MESSAGE',
      phone,
      filename: mediaSent ? filename : undefined,
      status: 'SENT'
    });
    return res.json({ ok: true, mediaSent, textSent });
  }

  res.status(500).json({ ok: false, error: lastErr ? lastErr.message : 'Failed to send WhatsApp invoice' });
});

app.get('/api/whatsapp/activity', requireCompanionAuth, (req, res) => {
  res.json(activityLogs);
});

app.get('/api/whatsapp/debug-inspect', requireCompanionAuth, async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ ok: false, error: 'Debug endpoint disabled in production' });
  }
  try {
    if (!client || !client.pupPage) return res.json({ error: 'No client or pupPage' });
    const targetPhone = String(req.query.phone || '').replace(/\D/g, '');
    const data = await client.pupPage.evaluate(async (targetPhone) => {
      try {
        const chats = window.require('WAWebCollections').Chat.getModelsArray();
        const chatList = chats.map(c => ({
          id: c.id?._serialized,
          name: c.name || c.formattedTitle,
          isUser: c.id?.isUser ? c.id.isUser() : false,
          msgsCount: c.msgs?.length || 0
        }));

        const meWid = window.require('WAWebUserPrefsWid').getMaybeMeUser();
        const meUser = meWid?._serialized;

        // Find self chat or chat matching phone
        const matchingChats = chats.filter(c => c.id?._serialized.includes(targetPhone) || (meUser && c.id?._serialized === meUser));
        let msgs = [];
        let matchedId = null;
        if (matchingChats.length > 0) {
          const chat = matchingChats[0];
          matchedId = chat.id?._serialized;
          const msgModels = (chat.msgs && chat.msgs.getModelsArray) ? chat.msgs.getModelsArray() : [];
          msgs = msgModels.slice(-10).map(m => ({
            id: m.id?._serialized,
            type: m.type,
            subtype: m.subtype,
            body: m.body ? String(m.body).substring(0, 150) : '',
            caption: m.caption ? String(m.caption).substring(0, 150) : '',
            mimetype: m.mimetype,
            filename: m.filename,
            isMedia: m.isMedia,
            ack: m.ack,
            fromMe: m.id?.fromMe
          }));
        }

        return { meUser, chatList: chatList.slice(0, 15), matchedId, msgs };
      } catch (innerErr) {
        return { ok: false, error: innerErr.message };
      }
    }, targetPhone);

    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// No remote evaluation endpoint: accepting arbitrary JavaScript here would
// allow takeover of the authenticated WhatsApp browser session.

// ============================================================================
// LOCAL MULTI-USER INSTANT SYNC ENGINE (< 2ms LOCAL / LAN SYNC & DISK PERSISTENCE)
// ============================================================================
function safeReadJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    console.warn(`Failed reading ${path.basename(filePath)}:`, e.message);
    return fallback;
  }
}

function safeWriteJsonFile(filePath, data) {
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

app.get('/api/sync/events', requireCompanionAuth, (req, res) => {
  const origin = req.headers.origin;
  const corsOrigin = isAllowedCorsOrigin(origin) ? (origin || '*') : ALLOWED_ORIGINS[0];
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Vary', 'Origin');
  res.flushHeaders();

  syncSseClients.add(res);
  res.write(`data: ${JSON.stringify({ type: 'SYNC_CONNECTED', timestamp: Date.now() })}\n\n`);

  req.on('close', () => {
    syncSseClients.delete(res);
  });
});

app.get('/api/sync/state', requireCompanionAuth, (req, res) => {
  try {
    const invoices = safeReadJsonFile(invoicesPath, []);
    const products = safeReadJsonFile(productsPath, []);
    const parties = safeReadJsonFile(partiesPath, []);
    const settings = safeReadJsonFile(settingsPath, {});
    res.json({ ok: true, invoices, products, parties, settings, timestamp: Date.now() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sync/push', requireCompanionAuth, (req, res) => {
  const { action, type, payload, senderId } = req.body || {};
  try {
    if (action === 'save_invoice' && payload?.invoice && typeof payload.invoice === 'object') {
      const inv = payload.invoice;
      let invs = safeReadJsonFile(invoicesPath, []);
      if (!Array.isArray(invs)) invs = [];
      const idx = invs.findIndex(i => {
        if (!i) return false;
        if (inv.id && i.id === inv.id) return true;
        if (inv.invoiceNo && i.invoiceNo === inv.invoiceNo) return true;
        return false;
      });
      if (idx > -1) invs[idx] = inv;
      else invs.push(inv);
      safeWriteJsonFile(invoicesPath, invs);
    }
    if (payload?.products && Array.isArray(payload.products)) {
      safeWriteJsonFile(productsPath, payload.products);
    }
    if (payload?.parties && Array.isArray(payload.parties)) {
      safeWriteJsonFile(partiesPath, payload.parties);
    }
    if (payload?.settings && typeof payload.settings === 'object') {
      safeWriteJsonFile(settingsPath, payload.settings);
    }
    if (action === 'delete_record') {
      const recType = payload?.type || type;
      if (recType === 'invoice') {
        let invs = safeReadJsonFile(invoicesPath, []);
        if (!Array.isArray(invs)) invs = [];
        const delId = String(payload?.id || payload?.recordId || '').trim().toLowerCase();
        const delNo = String(payload?.invoiceNo || '').trim().toLowerCase();
        invs = invs.filter(i => {
          if (!i) return false;
          const iId = String(i.id || '').trim().toLowerCase();
          const iNo = String(i.invoiceNo || (i.details && i.details.invoiceNo) || '').trim().toLowerCase();
          if (delId && (iId === delId || iId.replace(/^inv_/, '') === delId.replace(/^inv_/, '') || iNo === delId || iNo.replace(/^#/, '') === delId)) return false;
          if (delNo && (iNo === delNo || iNo.replace(/^#/, '') === delNo.replace(/^#/, ''))) return false;
          return true;
        });
        safeWriteJsonFile(invoicesPath, invs);
      } else if (recType === 'product' && payload?.id !== undefined) {
        let prods = safeReadJsonFile(productsPath, []);
        if (!Array.isArray(prods)) prods = [];
        prods = prods.filter(p => p && p.id !== payload.id);
        safeWriteJsonFile(productsPath, prods);
      } else if (recType === 'party' && payload?.id !== undefined) {
        let parts = safeReadJsonFile(partiesPath, []);
        if (!Array.isArray(parts)) parts = [];
        parts = parts.filter(p => p && p.id !== payload.id);
        safeWriteJsonFile(partiesPath, parts);
      }
    }
    // Broadcast mutation to all other connected clients immediately
    broadcastSyncMutation({ action, type, payload, senderId, timestamp: Date.now() });
    res.json({ ok: true, syncedAt: Date.now() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Block sensitive internal files, session data, dotfiles, and server scripts before serving static assets
const BOT_BLOCKED_EXACT = new Set([
  'server.js', 'whatsapp-bot.js', 'electron-main.js', 'preload.js',
  'build_icons.js', 'generate_test_bills.js', 'test_scenarios.js',
  'code.js', 'code.gs', 'package.json', 'package-lock.json',
  'supabase_schema.sql', 'security_setup.md', 'deployment_guide.md',
  'readme.md', 'dockerfile', 'procfile', 'railway.toml', 'render.yaml',
  'netlify.toml', 'vercel.json', '_redirects'
]);
const BOT_BLOCKED_EXTS = ['.gs', '.bat', '.vbs', '.sql', '.md', '.toml', '.yaml', '.yml', '.log'];
app.use((req, res, next) => {
  let reqPath = String(req.path || '/');
  try { reqPath = decodeURIComponent(reqPath); } catch (e) { return res.status(400).send('Bad Request'); }
  const segments = reqPath.split('/').filter(Boolean);
  const baseLower = (segments[segments.length - 1] || '').toLowerCase();
  const topLower = (segments[0] || '').toLowerCase();
  if (
    segments.some(s => s.startsWith('.') || s === '..') ||
    ['data', 'node_modules', 'backend', 'scratch', 'dist', 'build'].includes(topLower) ||
    BOT_BLOCKED_EXACT.has(baseLower) ||
    BOT_BLOCKED_EXTS.some(ext => baseLower.endsWith(ext))
  ) {
    return res.status(403).send('Forbidden');
  }
  next();
});

// Serve full billing application (with built-in WhatsApp QR scanner modal)
app.use(express.static(__dirname, { dotfiles: 'deny' }));

// Standalone companion card
app.get('/companion', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Aaryan Aqua Needs - WhatsApp Bot Companion</title>
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; max-width: 440px; width: 100%; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    h2 { margin: 0 0 4px 0; color: #38bdf8; font-size: 20px; }
    p.sub { color: #94a3b8; font-size: 13px; margin: 0 0 20px 0; }
    .qr-box { background: #ffffff; padding: 14px; border-radius: 12px; display: inline-flex; justify-content: center; align-items: center; min-width: 250px; min-height: 250px; margin-bottom: 18px; box-shadow: 0 8px 24px rgba(0,0,0,0.3); }
    .qr-box img { width: 240px; height: 240px; display: block; }
    .status-pill { display: inline-flex; align-items: center; gap: 8px; padding: 6px 14px; border-radius: 20px; font-size: 12px; font-weight: 600; margin-bottom: 16px; }
    .status-pill.connected { background: #064e3b; color: #34d399; }
    .status-pill.waiting { background: #451a03; color: #fbbf24; }
    .status-pill.loading { background: #1e3a8a; color: #60a5fa; }
    .btn { background: #0284c7; color: white; border: none; padding: 10px 18px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 13px; transition: 0.2s; }
    .btn:hover { background: #0369a1; }
    .instructions { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; text-align: left; font-size: 12px; color: #cbd5e1; margin-top: 16px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div style="font-size: 36px; color: #22c55e; margin-bottom: 8px;"><i class="fa-brands fa-whatsapp"></i></div>
    <h2>Aaryan Aqua Needs</h2>
    <p class="sub">Office PC WhatsApp Bot Companion</p>

    <div id="status-pill" class="status-pill loading">
      <i class="fa-solid fa-spinner fa-spin"></i> <span id="status-text">Initializing WhatsApp Web...</span>
    </div>

    <div class="qr-box" id="qr-container">
      <div id="loading-spinner" style="color: #64748b;"><i class="fa-solid fa-spinner fa-spin fa-2x"></i><br><span style="font-size: 12px; display: block; margin-top: 8px;">Generating QR Code...</span></div>
      <img id="qr-image" style="display: none;" alt="WhatsApp QR Code">
    </div>

    <div id="connected-box" style="display: none; margin-bottom: 16px;">
      <div style="font-size: 40px; color: #22c55e; margin-bottom: 8px;"><i class="fa-solid fa-circle-check"></i></div>
      <h3 style="margin: 0; color: #34d399; font-size: 16px;">WhatsApp Successfully Linked!</h3>
      <p style="font-size: 12px; color: #94a3b8; margin: 4px 0 14px 0;" id="device-info">Invoices will now be sent automatically in background.</p>
      <button class="btn" onclick="disconnectBot()" style="background: #dc2626;"><i class="fa-solid fa-right-from-bracket"></i> Disconnect / Unlink</button>
    </div>

    <div style="display: flex; gap: 8px; justify-content: center; margin-bottom: 14px;" id="actions-bar">
      <button class="btn" onclick="forceRefreshQR()"><i class="fa-solid fa-rotate"></i> Refresh QR</button>
    </div>

    <div class="instructions">
      <strong>📲 How to Pair:</strong><br>
      1. Open <strong>WhatsApp</strong> on your phone.<br>
      2. Tap <strong>Menu (⋮)</strong> or <strong>Settings</strong> &gt; <strong>Linked Devices</strong>.<br>
      3. Tap <strong>Link a Device</strong> and point your camera at this QR code.<br>
      <em>(Session is saved permanently on this computer - you only scan once!)</em>
    </div>
  </div>

  <script>
    async function checkStatus() {
      try {
        const res = await fetch('/api/whatsapp/status');
        const data = await res.json();
        const pill = document.getElementById('status-pill');
        const statusText = document.getElementById('status-text');
        const qrImg = document.getElementById('qr-image');
        const qrLoading = document.getElementById('loading-spinner');
        const qrContainer = document.getElementById('qr-container');
        const connectedBox = document.getElementById('connected-box');
        const actionsBar = document.getElementById('actions-bar');

        if (data.status === 'CONNECTED') {
          pill.className = 'status-pill connected';
          statusText.textContent = 'Active & Connected (' + (data.clientInfo?.phone ? '+' + data.clientInfo.phone : 'Bot') + ')';
          qrContainer.style.display = 'none';
          actionsBar.style.display = 'none';
          connectedBox.style.display = 'block';
          if (data.clientInfo?.pushname) {
            document.getElementById('device-info').textContent = 'Linked as ' + data.clientInfo.pushname + ' (+' + data.clientInfo.phone + '). Silent background dispatch is active!';
          }
        } else if (data.status === 'QR_READY' && data.qrCodeDataUrl) {
          pill.className = 'status-pill waiting';
          statusText.textContent = 'Point Phone Camera at QR Code';
          qrContainer.style.display = 'inline-flex';
          qrLoading.style.display = 'none';
          qrImg.src = data.qrCodeDataUrl;
          qrImg.style.display = 'block';
          connectedBox.style.display = 'none';
          actionsBar.style.display = 'flex';
        } else if (data.status === 'AUTHENTICATING') {
          pill.className = 'status-pill loading';
          statusText.textContent = 'Authenticating Session...';
          qrLoading.style.display = 'block';
          qrImg.style.display = 'none';
        } else {
          pill.className = 'status-pill loading';
          statusText.textContent = 'Starting WhatsApp Engine...';
          qrLoading.style.display = 'block';
          qrImg.style.display = 'none';
        }
      } catch (e) {}
    }

    async function forceRefreshQR() {
      try {
        await fetch('/api/whatsapp/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceClean: true })
        });
        checkStatus();
      } catch (e) {}
    }

    async function disconnectBot() {
      if (!confirm('Are you sure you want to disconnect WhatsApp?')) return;
      try {
        await fetch('/api/whatsapp/disconnect', { method: 'POST' });
        location.reload();
      } catch (e) {}
    }

    setInterval(checkStatus, 2000);
    checkStatus();
  </script>
</body>
</html>`);
});

// Start Server & Initialize Client
// This companion is local-only; other network devices must not control it.
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`\n======================================================`);
  console.log(`🚀 AARYAN AQUA NEEDS - WhatsApp Bot Companion Running!`);
  console.log(`📡 Web Dashboard: http://localhost:${PORT}`);
  console.log(`======================================================\n`);
  
  // Launch initial client
  initClient();

  // Launch Cloud Mesh MQTT Bridge
  initMqttBridge();

  // Only open browser if explicitly instructed via AUTO_OPEN='true' and not in daemon mode
  if (process.env.NO_AUTO_OPEN !== 'true' && process.env.DAEMON !== 'true' && process.env.AUTO_OPEN === 'true') {
    const startCmd = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    exec(`${startCmd} http://localhost:${PORT}`);
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} is already in use by another WhatsApp Bot instance. Exiting duplicate process.`);
    process.exit(0);
  }
  console.error('Server error:', err);
});

function publishShutdownStatus() {
  if (mqttBridgeClient && mqttBridgeClient.connected) {
    try {
      mqttBridgeClient.publish(WA_STATUS_TOPIC, JSON.stringify({
        status: 'DISCONNECTED',
        isReady: false,
        lastHeartbeat: 0,
        timestamp: 0,
        desc: 'Bot host stopped'
      }), { qos: 1, retain: true });
    } catch (e) {}
  }
}

async function cleanupOnExit() {
  isShuttingDown = true;
  if (mqttReconnectTimer) { clearTimeout(mqttReconnectTimer); mqttReconnectTimer = null; }
  if (global.authReadyCheck) { clearInterval(global.authReadyCheck); global.authReadyCheck = null; }
  if (global.waHeartbeatInterval) { clearInterval(global.waHeartbeatInterval); global.waHeartbeatInterval = null; }
  publishShutdownStatus();
  if (mqttBridgeClient) {
    try { mqttBridgeClient.end(true); } catch (e) {}
    mqttBridgeClient = null;
  }
  if (client) {
    try {
      if (client.pupBrowser) {
        const proc = client.pupBrowser.process();
        if (Number.isInteger(proc?.pid)) {
          try {
            if (process.platform === 'win32') {
              const { execSync } = require('child_process');
              execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: 'ignore' });
            } else {
              process.kill(proc.pid, 'SIGKILL');
            }
          } catch(e){}
        }
        await client.pupBrowser.close().catch(() => {});
      }
    } catch(e){}
    try { await client.destroy().catch(() => {}); } catch(e){}
    client = null;
  }
  try { server.close(); } catch (e) {}
  cleanChromiumLocks(authPath);
}

process.on('SIGINT', async () => { await cleanupOnExit(); process.exit(0); });
process.on('SIGTERM', async () => { await cleanupOnExit(); process.exit(0); });
process.on('exit', () => { cleanChromiumLocks(authPath); });


const { app, BrowserWindow, Menu, shell, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ALLOWED_OAUTH_REDIRECTS = [
  'https://kandukurijagan1.github.io/fish-billing/',
  'https://aaryanaqua.netlify.app/',
  'http://localhost:3000'
];

function isGoogleAccountsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com';
  } catch (e) {
    return false;
  }
}

function isAllowedOAuthRedirectUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_OAUTH_REDIRECTS.some((allowed) => {
      const a = new URL(allowed);
      return parsed.origin === a.origin && parsed.pathname.startsWith(a.pathname);
    });
  } catch (e) {
    return false;
  }
}

// Hardware Acceleration & Chromium GPU Performance Switches
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization,WebAssemblySimd');
app.commandLine.appendSwitch('enable-fast-unload');

// Ensure single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

let mainWindow = null;
let didInitialLock = false;

// Window state preservation helper
function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const p = getWindowStatePath();
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (e) {}
  return { width: 1366, height: 860, isMaximized: false };
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  try {
    const isMaximized = mainWindow.isMaximized();
    const bounds = mainWindow.getBounds();
    const state = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized
    };
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state));
  } catch (e) {}
}

function createWindow() {
  const savedState = loadWindowState();

  mainWindow = new BrowserWindow({
    x: savedState.x,
    y: savedState.y,
    width: savedState.width || 1366,
    height: savedState.height || 860,
    minWidth: 1024,
    minHeight: 700,
    title: "Aaryan Aqua Needs - GST Billing System",
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#0f172a',
    show: false, // Show gracefully after ready-to-show
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  if (savedState.isMaximized) {
    mainWindow.maximize();
  }

  // Load the application
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  // v421: Force lock screen once on initial Electron launch (do not lock out mid-session reloads)
  mainWindow.webContents.on('did-finish-load', () => {
    if (didInitialLock) return;
    didInitialLock = true;
    mainWindow.webContents.executeJavaScript(`
      try {
        sessionStorage.removeItem('session_authenticated');
        localStorage.setItem('app_locked', 'true');
      } catch(e) {}
    `).catch(() => {});
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Restrict main window navigation strictly to local app bundle (never arbitrary remote origins)
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!String(targetUrl || '').startsWith('file://')) {
      event.preventDefault();
      try {
        const parsed = new URL(targetUrl);
        if (['https:', 'http:'].includes(parsed.protocol)) shell.openExternal(parsed.toString());
      } catch (_) {}
    }
  });

  // Open external links safely in user's default browser (allow Google OAuth child window)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isGoogleAccountsUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 650,
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true
          }
        }
      };
    }
    if (url.startsWith('https://wa.me') || 
        url.startsWith('https://t.me') || 
        url.startsWith('https://web.whatsapp.com') ||
        url.startsWith('http://') || 
        url.startsWith('https://')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('did-create-window', (childWindow) => {
    childWindow.webContents.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36");
    childWindow.webContents.on('will-redirect', (e, redirectUrl) => {
      if (redirectUrl && isAllowedOAuthRedirectUrl(redirectUrl) && redirectUrl.includes('access_token=')) {
        try {
          const hashPart = redirectUrl.split('#')[1] || '';
          const params = new URLSearchParams(hashPart);
          const token = params.get('access_token');
          if (token && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.executeJavaScript(`
              if (typeof window.handleGoogleOAuthAccessToken === 'function') {
                window.handleGoogleOAuthAccessToken(${JSON.stringify(token)});
              }
            `).catch(() => {});
            setTimeout(() => { try { if (!childWindow.isDestroyed()) childWindow.close(); } catch(_) {} }, 100);
          }
        } catch (err) {}
      }
    });
  });

  mainWindow.on('close', () => {
    saveWindowState();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// macOS & Windows Application Menu
function createMenu() {
  const isMac = process.platform === 'darwin';

  const template = [
    ...(isMac ? [{
      label: 'Aaryan Aqua Needs',
      submenu: [
        { role: 'about', label: 'About Aaryan Aqua Needs' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: 'Hide Aaryan Aqua Needs' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit Aaryan Aqua Needs' }
      ]
    }] : []),
    {
      label: 'Billing',
      submenu: [
        {
          label: 'New Invoice',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            if (mainWindow) mainWindow.webContents.executeJavaScript(`if (typeof switchTab === 'function') switchTab('billing');`);
          }
        },
        {
          label: 'Invoice History',
          accelerator: 'CmdOrCtrl+H',
          click: () => {
            if (mainWindow) mainWindow.webContents.executeJavaScript(`if (typeof switchTab === 'function') switchTab('history');`);
          }
        },
        {
          label: 'Dashboard Overview',
          accelerator: 'CmdOrCtrl+D',
          click: () => {
            if (mainWindow) mainWindow.webContents.executeJavaScript(`if (typeof switchTab === 'function') switchTab('dashboard');`);
          }
        },
        { type: 'separator' },
        {
          label: 'Save Active Invoice',
          accelerator: 'CmdOrCtrl+S',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.executeJavaScript(`if (typeof window.saveCurrentInvoiceRecord === 'function') window.saveCurrentInvoiceRecord('save_only');`);
            }
          }
        },
        {
          label: 'Print Active Invoice',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            if (mainWindow) mainWindow.webContents.print();
          }
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        {
          label: 'Sync Database Now',
          accelerator: 'F5',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.executeJavaScript(`if (typeof triggerDatabaseSync === 'function') triggerDatabaseSync(true);`);
          }
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [
          { type: 'separator' },
          { role: 'front' },
          { type: 'separator' },
          { role: 'window' }
        ] : [
          { role: 'close' }
        ])
      ]
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'Aaryan Aqua Online Cloud Portal',
          click: async () => {
            await shell.openExternal('https://kandukurijagan1.github.io/fish-billing/');
          }
        },
        {
          label: 'WhatsApp Companion Console',
          click: async () => {
            await shell.openExternal('http://localhost:3001');
          }
        },
        { type: 'separator' },
        {
          label: 'Developer Tools',
          accelerator: 'F12',
          click: () => {
            if (mainWindow) mainWindow.webContents.toggleDevTools();
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ----------------------------------------------------------------------------
// HIGH-SPEED NATIVE IPC COMMUNICATION & DISK CACHE BUS (< 1ms)
// ----------------------------------------------------------------------------
const cacheDir = path.join(app.getPath('userData'), 'fast_cache');
try {
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }
} catch (e) {}

function validateIpcSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || !event || !event.sender) return false;
  if (event.sender.id !== mainWindow.webContents.id) return false;
  if (event.senderFrame && event.senderFrame !== mainWindow.webContents.mainFrame) return false;
  return true;
}

ipcMain.handle('fast-save-cache', async (event, payload) => {
  if (!validateIpcSender(event)) return { ok: false, error: 'Unauthorized IPC sender' };
  try {
    const { key, data } = (payload && typeof payload === 'object') ? payload : {};
    const safeKey = String(key || 'cache').replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(cacheDir, `${safeKey}.json`);
    const payloadStr = JSON.stringify(data || {});
    if (payloadStr.length > 50 * 1024 * 1024) return { ok: false, error: 'Payload exceeds 50MB limit' };
    await fs.promises.writeFile(filePath, payloadStr, 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fast-read-cache', async (event, payload) => {
  if (!validateIpcSender(event)) return { ok: false, error: 'Unauthorized IPC sender' };
  try {
    const { key } = (payload && typeof payload === 'object') ? payload : {};
    const safeKey = String(key || 'cache').replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(cacheDir, `${safeKey}.json`);
    if (fs.existsSync(filePath)) {
      const content = await fs.promises.readFile(filePath, 'utf8');
      return { ok: true, data: JSON.parse(content) };
    }
  } catch (err) {}
  return { ok: false };
});

ipcMain.handle('load-initial-db', async (event) => {
  if (!validateIpcSender(event)) return { ok: false, error: 'Unauthorized IPC sender' };
  try {
    const candidates = [
      path.join(__dirname, 'initial_db.json'),
      path.join(app.getAppPath ? app.getAppPath() : __dirname, 'initial_db.json'),
      path.join(process.resourcesPath || '', 'app.asar', 'initial_db.json'),
      path.join(process.resourcesPath || '', 'initial_db.json')
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const content = await fs.promises.readFile(p, 'utf8');
        return { ok: true, data: JSON.parse(content) };
      }
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: false, error: 'initial_db.json not found' };
});

ipcMain.on('print-invoice', (event, options) => {
  if (!validateIpcSender(event)) return;
  if (mainWindow) {
    mainWindow.webContents.print({
      silent: false,
      printBackground: true,
      color: true,
      ...(options || {})
    });
  }
});

ipcMain.handle('print-to-pdf', async (event, options) => {
  if (!validateIpcSender(event)) return { ok: false, error: 'Unauthorized IPC sender' };
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'No active window' };
  try {
    const pdfOptions = {
      pageSize: 'A4',
      printBackground: true,
      margins: { marginType: 'default' },
      ...(options && typeof options === 'object' ? options : {})
    };
    const pdfData = await mainWindow.webContents.printToPDF(pdfOptions);
    return { ok: true, data: pdfData.toString('base64') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.on('open-external', (event, url) => {
  if (!validateIpcSender(event) || typeof url !== 'string') return;
  try {
    const parsed = new URL(url);
    if (['https:', 'mailto:', 'tel:'].includes(parsed.protocol)) {
      shell.openExternal(parsed.toString());
    }
  } catch (e) {}
});

// Native Google OAuth Modal for Desktop App
ipcMain.handle('start-google-oauth', async (event) => {
  if (!validateIpcSender(event)) return { ok: false, error: 'Unauthorized IPC sender' };
  return new Promise((resolve) => {
    const clientId = '902168382803-6gof845v72ku6k4lp4mecsgr3l1uc3s0.apps.googleusercontent.com';
    const redirectUri = 'https://kandukurijagan1.github.io/fish-billing/';
    const expectedState = crypto.randomBytes(16).toString('hex');
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&response_type=token&scope=${encodeURIComponent('email profile openid')}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(expectedState)}&prompt=select_account`;

    const authWin = new BrowserWindow({
      width: 520,
      height: 650,
      parent: mainWindow || undefined,
      modal: true,
      show: true,
      title: "Sign in with Google - Aaryan Aqua Needs",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true
      }
    });

    authWin.webContents.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36");

    let isResolved = false;

    function handleRedirect(url) {
      if (!isResolved && url && isAllowedOAuthRedirectUrl(url) && url.includes('access_token=')) {
        isResolved = true;
        try {
          const hashPart = url.split('#')[1] || url.split('?')[1] || '';
          const params = new URLSearchParams(hashPart);
          const returnedState = params.get('state');
          const accessToken = params.get('access_token');
          if (returnedState !== expectedState) {
            if (!authWin.isDestroyed()) authWin.destroy();
            resolve({ error: 'OAuth state mismatch' });
            return;
          }
          if (accessToken) {
            if (!authWin.isDestroyed()) authWin.destroy();
            resolve({ accessToken });
            return;
          }
        } catch (e) {
          if (!authWin.isDestroyed()) authWin.destroy();
          resolve({ error: e.message });
          return;
        }
      }
    }

    authWin.webContents.on('will-redirect', (event, url) => {
      handleRedirect(url);
    });

    authWin.webContents.on('will-navigate', (event, url) => {
      handleRedirect(url);
    });

    authWin.webContents.on('did-navigate', (event, url) => {
      handleRedirect(url);
    });

    authWin.on('closed', () => {
      if (!isResolved) {
        resolve({ cancelled: true });
      }
    });

    authWin.loadURL(authUrl);
  });
});

if (gotTheLock) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}


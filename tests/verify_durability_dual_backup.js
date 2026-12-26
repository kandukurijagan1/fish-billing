const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const codeGs = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name} -> ${err.stack || err.message}`);
    failed++;
  }
}

(async () => {
  await test('Code.gs parseBackupRecipients handles comma/semicolon/array/invalid/duplicates', () => {
    const sandbox = { Logger: { log: () => {} } };
    vm.runInNewContext(codeGs, sandbox);
    const out = sandbox.parseBackupRecipients([
      'ADMIN@Example.com, bad-email; client@example.com',
      ['admin@example.com', 'client2@test.in']
    ]);
    assert.deepStrictEqual(Array.from(out), ['admin@example.com', 'client@example.com', 'client2@test.in']);
  });

  await test('Code.gs handleEmailBackupRequest sends individually to Admin & Client and survives partial failure', () => {
    const sentTo = [];
    const sandbox = {
      Logger: { log: () => {} },
      Utilities: {
        formatDate: () => '26-Dec-2026 12:50',
        newBlob: (data, mime, name) => ({ data, mime, name }),
        base64Decode: s => Buffer.from(s, 'base64')
      },
      ContentService: {
        MimeType: { JSON: 'application/json' },
        createTextOutput: (txt) => ({ setMimeType: () => txt })
      },
      MailApp: {
        sendEmail: (opts) => {
          if (opts.to === 'bounce@example.com') throw new Error('Mailbox unavailable');
          sentTo.push(opts.to);
        }
      }
    };
    vm.runInNewContext(codeGs, sandbox);
    const resStr = sandbox.handleEmailBackupRequest({
      adminEmail: 'admin@aaryanaqua.com',
      clientEmail: 'bounce@example.com, client@aaryanaqua.com',
      backup: { invoices: [], products: [], parties: [], settings: { company: { name: 'Aaryan Aqua' } } }
    });
    const res = JSON.parse(resStr);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(sentTo, ['admin@aaryanaqua.com', 'client@aaryanaqua.com']);
    assert.deepStrictEqual(res.delivered, ['admin@aaryanaqua.com', 'client@aaryanaqua.com']);
    assert.strictEqual(res.failed.length, 1);
    assert.strictEqual(res.failed[0].email, 'bounce@example.com');
  });

  await test('Code.gs handleSetupBackupSchedule stores admin, client, and combined recipients', () => {
    const propsStore = {};
    const sandbox = {
      Logger: { log: () => {} },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: k => propsStore[k] || null,
          setProperty: (k, v) => { propsStore[k] = String(v); },
          deleteProperty: k => { delete propsStore[k]; }
        })
      },
      ScriptApp: {
        WeekDay: { SATURDAY: 'SAT' },
        getProjectTriggers: () => [],
        newTrigger: () => ({
          timeBased: () => ({
            onWeekDay: () => ({ atHour: () => ({ nearMinute: () => ({ inTimezone: () => ({ create: () => {} }) }) }) }),
            onMonthDay: () => ({ atHour: () => ({ nearMinute: () => ({ inTimezone: () => ({ create: () => {} }) }) }) })
          })
        })
      },
      ContentService: {
        MimeType: { JSON: 'application/json' },
        createTextOutput: (txt) => ({ setMimeType: () => txt })
      }
    };
    vm.runInNewContext(codeGs, sandbox);
    const res = JSON.parse(sandbox.handleSetupBackupSchedule({
      frequency: 'weekly',
      adminEmail: 'kandukurijagan99@gmail.com',
      clientEmail: 'client@example.com'
    }));
    assert.strictEqual(res.ok, true);
    assert.strictEqual(propsStore.BACKUP_TARGET_EMAIL, 'kandukurijagan99@gmail.com');
    assert.strictEqual(propsStore.BACKUP_CLIENT_EMAIL, 'client@example.com');
    assert.strictEqual(propsStore.BACKUP_RECIPIENTS, 'kandukurijagan99@gmail.com,client@example.com');
  });

  await test('TurboOutboxQueue merges products/settings, checks delete result, and never drops data after 3 failures', async () => {
    const start = indexSrc.indexOf('const TurboOutboxQueue = {');
    const end = indexSrc.indexOf('// Online / Offline Connectivity Listeners');
    assert(start > 0 && end > start, 'Could not locate TurboOutboxQueue');
    const lsMap = new Map();
    const sandbox = {
      console, Date, Math, JSON, Promise, Map, Array, Object, String, setTimeout, clearTimeout, setInterval: () => {},
      navigator: { onLine: true },
      localStorage: {
        getItem: k => lsMap.get(k) || null,
        setItem: (k, v) => lsMap.set(k, String(v)),
        removeItem: k => lsMap.delete(k)
      },
      window: {
        addEventListener: () => {},
        updateCloudSyncBadge: () => {},
        SupabaseDB: {
          isConfigured: () => true,
          upsertInvoice: async () => ({ ok: false, error: 'offline' }),
          saveAllProducts: async () => ({ ok: false, error: 'offline' }),
          deleteProduct: async () => ({ ok: false, error: 'offline' }),
          getPendingWriteCount: () => 0
        }
      },
      showFloatingToast: () => {},
      pushDirectToGoogleDatabaseRaw: async () => ({ ok: false })
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    const q = sandbox.window.TurboOutboxQueue;

    // Prevent auto-flush race during enqueue merge test
    sandbox.navigator.onLine = false;
    q.enqueue('save_products', { products: [{ id: 'p1', stock: 21 }] });
    q.enqueue('save_products', { products: [{ id: 'p2', stock: 50 }] });
    const prodEntry = q.getItems().find(i => i.action === 'save_products');
    assert.strictEqual(prodEntry.payload.products.length, 2, 'Should merge p1 and p2 instead of overwriting!');

    q.enqueue('save_settings', { settings: { a: 1 } });
    q.enqueue('save_settings', { settings: { b: 2 } });
    const stEntry = q.getItems().find(i => i.action === 'save_settings');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(stEntry.payload.settings)), { a: 1, b: 2 });

    // Enqueue failing delete and flush 5 times -> must STILL stay in queue!
    q.setItems([{ id: 'del_1', action: 'delete_record', payload: { type: 'product', id: 'p9' }, attempts: 0 }]);
    sandbox.navigator.onLine = true;
    for (let i = 0; i < 5; i++) {
      await q.flush();
    }
    assert.strictEqual(q.getItems().length, 1, 'Failed delete must NEVER be dropped after 3 attempts!');
    assert.strictEqual(q.getItems()[0].attempts, 5);

    // persistWithOutbox queues on { ok: false }
    await sandbox.window.persistWithOutbox(Promise.resolve({ ok: false, error: '500' }), 'save_invoice', { invoice: { id: 'inv_99' } }, 'invoice');
    assert(q.getItems().some(i => i.action === 'save_invoice' && i.payload.invoice.id === 'inv_99'));
  });

  await test('Code.gs authenticateRequest verifies Supabase staff JWT and rejects anonymous/suspended/missing tokens', () => {
    const props = {
      SUPABASE_URL: 'https://ynlkftlvksptaxtpmhkg.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test'
    };
    const fakeJwt = 'hdr.pay.sig';
    let mockUser = { email: 'kandukurijagan99@gmail.com', is_anonymous: false };
    let mockAllow = [{ email: 'kandukurijagan99@gmail.com', role: 'super_admin', is_active: true }];
    const sandbox = {
      Logger: { log: () => {} },
      PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null }) },
      UrlFetchApp: {
        fetch: (url) => ({
          getResponseCode: () => 200,
          getContentText: () => url.includes('/auth/v1/user') ? JSON.stringify(mockUser) : JSON.stringify(mockAllow)
        })
      }
    };
    vm.runInNewContext(codeGs, sandbox);
    assert.strictEqual(sandbox.authenticateRequest({}, { supabaseToken: fakeJwt }).ok, true);
    mockUser = { email: 'anon@example.com', is_anonymous: true };
    assert.strictEqual(sandbox.authenticateRequest({}, { supabaseToken: fakeJwt }).ok, false);
    mockUser = { email: 'suspended@example.com', is_anonymous: false };
    mockAllow = [{ email: 'suspended@example.com', role: 'admin', is_active: false }];
    assert.strictEqual(sandbox.authenticateRequest({}, { supabaseToken: fakeJwt }).ok, false);
    mockUser = { email: 'viewer@example.com', is_anonymous: false };
    mockAllow = [{ email: 'viewer@example.com', role: 'viewer', is_active: true }];
    assert.strictEqual(sandbox.authenticateRequest({}, { supabaseToken: fakeJwt }).ok, false);
    assert.strictEqual(sandbox.authenticateRequest({}, {}).ok, false);
  });

  await test('index.html has Admin & Client backup email inputs and versioned cache busters', () => {
    assert(htmlSrc.includes('id="backup-target-email"'));
    assert(htmlSrc.includes('id="backup-client-email"'));
    assert(htmlSrc.includes('Admin Backup Email:'));
    assert(htmlSrc.includes('Client Backup Email(s):'));
    assert(/supabase-adapter\.js\?v=5\.5\.\d+/.test(htmlSrc));
    assert(/index_v5\.js\?v=5\.5\.\d+/.test(htmlSrc));
  });

  console.log(`\n=== DURABILITY & DUAL BACKUP VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
  process.exit(0);
})();

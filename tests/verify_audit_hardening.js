const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');
const netlifySrc = fs.readFileSync(path.join(root, 'netlify.toml'), 'utf8');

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
  await test('Zero hardcoded PIN/password backdoors remain in index_v5.js login handlers', () => {
    assert(!indexSrc.includes('["1234", "2026", "2024", "0000"]'));
    assert(!indexSrc.includes('["admin123", "admin", "Aaryan@2026"'));
    assert(!indexSrc.includes('Default: <strong>admin / admin123</strong>'));
    assert(!indexSrc.includes('Default: <strong>1234</strong>'));
  });

  await test('_isPermanentPermissionError distinguishes RLS 403/42501 from offline/JWT expiry', () => {
    const start = indexSrc.indexOf('window._isPermanentPermissionError = function');
    const end = indexSrc.indexOf('// Durable write helper:');
    const sandbox = { String, Number, Boolean, window: {} };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    const fn = sandbox.window._isPermanentPermissionError;
    assert.strictEqual(fn({ code: '42501', message: 'permission denied' }), true);
    assert.strictEqual(fn({ status: 403, message: 'Forbidden' }), true);
    assert.strictEqual(fn({ message: 'new row violates row-level security policy' }), true);
    assert.strictEqual(fn({ status: 401, message: 'JWT expired' }), false);
    assert.strictEqual(fn({ message: 'Failed to fetch' }), false);
  });

  await test('persistWithOutbox marks RLS denial as permission_denied instead of queueing offline', async () => {
    const start = indexSrc.indexOf('window._isPermanentPermissionError = function');
    const end = indexSrc.indexOf('// Warn before closing tab');
    let queued = 0;
    let badge = null;
    const sandbox = {
      console, Promise, String, Number, Boolean, navigator: { onLine: true },
      showFloatingToast: () => {},
      window: {
        TurboOutboxQueue: { enqueue: () => { queued++; }, getItems: () => [] },
        updateCloudSyncBadge: (s) => { badge = s; }
      }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    const r = await sandbox.window.persistWithOutbox(
      Promise.resolve({ ok: false, error: { code: '42501', message: 'new row violates row-level security policy' } }),
      'save_invoice',
      { invoice: { id: 'inv_1' } },
      'invoice'
    );
    assert.strictEqual(r.permissionDenied, true);
    assert.strictEqual(queued, 0, 'Must NOT queue permanent RLS denials as Saved Offline!');
    assert.strictEqual(badge, 'permission_denied');
  });

  await test('Early boot fetchSettings() requires active authenticated session (no login-screen 401 noise)', () => {
    assert(indexSrc.includes('const loadSettingsIfAuthed = async () => {'));
    assert(indexSrc.includes('if (!u || u.is_anonymous) return;'));
  });

  await test('netlify.toml sets baseline Content-Security-Policy and dead deleted_customer_ids removed', () => {
    assert(netlifySrc.includes('Content-Security-Policy = "object-src \'none\''));
    assert(!indexSrc.includes('deleted_customer_ids'));
  });

  console.log(`\n=== AUDIT HARDENING VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

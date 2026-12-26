const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const adapterSrc = fs.readFileSync(path.join(root, 'supabase-adapter.js'), 'utf8');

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
  await test('Zero remaining silent admin->customer downgrades in index_v5.js', () => {
    assert(!indexSrc.includes('role !== "super_admin" && matchedUser.role !== "admin"'));
    assert(!indexSrc.includes('role !== "super_admin" && matched.role !== "admin"'));
    assert(!indexSrc.includes("role !== 'super_admin' && u.role !== 'admin'"));
    assert(!indexSrc.includes('u.role === "super_admin" || u.role === "admin"'));
    assert(!indexSrc.includes('sess.role === "super_admin" || sess.role === "admin"'));
  });

  await test('resolveAllowedUserRole keeps admin/operator/customer intact and locks super_admin', () => {
    const start = indexSrc.indexOf('window.resolveAllowedUserRole = function');
    const end = indexSrc.indexOf('window._getUserActivityMap = function');
    const sandbox = { String, window: {} };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    const r = sandbox.window.resolveAllowedUserRole;
    assert.strictEqual(r('admin', false), 'admin');
    assert.strictEqual(r('full_access', false), 'admin');
    assert.strictEqual(r('operator', false), 'operator');
    assert.strictEqual(r('staff', false), 'operator');
    assert.strictEqual(r('customer', false), 'customer');
    assert.strictEqual(r('super_admin', false), 'customer');
    assert.strictEqual(r('customer', true), 'super_admin');
  });

  await test('Dashboard Margin Margin & #EST- prefix bugs fixed', () => {
    assert(!indexSrc.includes('`${profitPct}% Margin`'));
    assert(indexSrc.includes('`${profitPct}%`'));
    const estChecks = indexSrc.match(/String\(inv\.invoiceNo \|\| ""\)\.startsWith\("EST-"\)/g) || [];
    assert.strictEqual(estChecks.length, 0, `Found un-normalized EST- checks: ${estChecks.length}`);
  });

  await test('updateUserLastLogin persists to SupabaseDB.recordUserLogin and throttles duplicate calls', () => {
    const start = indexSrc.indexOf('window.updateUserLastLogin = function');
    const end = indexSrc.indexOf('// Clear session activity');
    const recorded = [];
    let settingsSaves = 0;
    let tableRenders = 0;
    const lsMap = new Map();
    const sandbox = {
      Date, JSON, console, String, Array, Object,
      localStorage: { getItem: k => lsMap.get(k) || null, setItem: (k, v) => lsMap.set(k, String(v)) },
      globalSettings: { authorizedUsers: [{ email: 'client@example.com', name: 'Ramesh', role: 'admin', status: 'active', lastLogin: null }] },
      window: {
        AUTHORIZED_LOGIN_EMAIL: 'kandukurijagan99@gmail.com',
        _getUserActivityMap: function() { this._userActivityMap = this._userActivityMap || {}; return this._userActivityMap; },
        getAuthorizedUsersList: () => sandbox.globalSettings.authorizedUsers,
        persistWithOutbox: (p) => p,
        SupabaseDB: {
          recordUserLogin: async (em, nm, rl) => { recorded.push({ em, nm, rl }); return { ok: true }; },
          saveSettings: async () => { settingsSaves++; return { ok: true }; }
        },
        renderUserManagerTable: () => { tableRenders++; }
      }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    sandbox.window.updateUserLastLogin('client@example.com', 'Ramesh', 'admin');
    sandbox.window.updateUserLastLogin('client@example.com', 'Ramesh', 'admin'); // throttled
    assert.strictEqual(recorded.length, 1);
    assert.strictEqual(recorded[0].rl, 'admin');
    assert.strictEqual(settingsSaves, 1);
    assert.strictEqual(tableRenders, 1);
    assert(sandbox.window._userActivityMap['client@example.com']);
  });

  await test('Realtime handler updates user_activity map on UPSERT and DELETE', () => {
    const start = indexSrc.indexOf('window._handleSupabaseRealtimeEvent = function(event)');
    const end = indexSrc.indexOf('window.initSupabaseRealtimeStream = function()');
    const lsMap = new Map();
    let renders = 0;
    const sandbox = {
      console, Date, Number, String, Boolean, Array, Object, JSON,
      localStorage: { getItem: k => lsMap.get(k) || null, setItem: (k, v) => lsMap.set(k, String(v)) },
      document: { querySelector: () => ({ id: 'view-settings' }), activeElement: null, getElementById: () => null },
      navigator: { onLine: true },
      productsDb: [], invoicesDb: [], partiesDb: [], globalSettings: {},
      window: {
        _userActivityMap: {},
        _getUserActivityMap: function() { return this._userActivityMap; },
        _lastServerUpdatedAtByRecord: {}, _lastBroadcastSeqByClient: {}, _localMutationMeta: {},
        renderUserManagerTable: () => { renders++; }
      }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'user_activity', eventType: 'UPSERT', source: 'broadcast', clientId: 'dev_B',
      newRow: { email: 'kandukurijagan642@gmail.com', last_login_at: '2026-12-26T06:59:20.000Z' }
    });
    assert.strictEqual(sandbox.window._userActivityMap['kandukurijagan642@gmail.com'], '2026-12-26T06:59:20.000Z');
    assert.strictEqual(renders, 1);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'user_activity', eventType: 'DELETE', source: 'broadcast', clientId: 'dev_B',
      oldRow: { email: 'kandukurijagan642@gmail.com' }
    });
    assert.strictEqual(sandbox.window._userActivityMap['kandukurijagan642@gmail.com'], undefined);
    assert.strictEqual(renders, 2);
  });

  await test('showUserSupabaseSqlHelper escapes quotes and maps roles accurately', () => {
    const start = indexSrc.indexOf('window.showUserSupabaseSqlHelper = function');
    const end = indexSrc.indexOf('window.saveUserAccessSubmit = async function');
    const box = { style: { display: 'none' } };
    const codeEl = { textContent: '' };
    const sandbox = {
      String,
      document: { getElementById: id => id === 'user-supabase-sql-helper' ? box : (id === 'user-supabase-sql-code' ? codeEl : null) },
      window: {}
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    sandbox.window.showUserSupabaseSqlHelper("o'brien@example.com", 'admin', true);
    assert.strictEqual(box.style.display, 'block');
    assert(codeEl.textContent.includes("'o''brien@example.com'"));
    assert(codeEl.textContent.includes("'admin', true"));
    sandbox.window.showUserSupabaseSqlHelper('staff@example.com', 'operator', true);
    assert(codeEl.textContent.includes("'operator', true"));
    sandbox.window.showUserSupabaseSqlHelper('cust@example.com', 'customer', false);
    assert(codeEl.textContent.includes("'viewer', false"));
  });

  await test('index.html has exactly one SQL helper, Full Access Client option, optional password, bumped cache buster', () => {
    assert.strictEqual((htmlSrc.match(/id="user-supabase-sql-helper"/g) || []).length, 1);
    assert(htmlSrc.includes('Full Access Client / Admin'));
    assert(!htmlSrc.includes('id="user-input-password" required'));
    assert(/supabase-adapter\.js\?v=5\.5\.\d+/.test(htmlSrc));
    assert(/index_v5\.js\?v=5\.5\.\d+/.test(htmlSrc));
  });

  await test('supabase-adapter.js auto-syncs all Settings users into public.authorized_users safely', () => {
    assert(adapterSrc.includes('async upsertAuthorizedUser('));
    assert(adapterSrc.includes('async deleteAuthorizedUserRow('));
    assert(adapterSrc.includes('async syncAuthorizedUsersAllowlist('));
    assert(adapterSrc.includes('backup-bot@aaryanaqua.internal'));
    assert(indexSrc.includes('syncAuthorizedUsersAllowlist('));
    assert(indexSrc.includes('upsertAuthorizedUser('));
    assert(indexSrc.includes('deleteAuthorizedUserRow('));
  });

  await test('supabase-adapter.js includes recordUserLogin, fetchUserActivity, clearUserActivity, and user_activity stream', () => {
    assert(adapterSrc.includes('async recordUserLogin('));
    assert(adapterSrc.includes('async fetchUserActivity('));
    assert(adapterSrc.includes('async clearUserActivity('));
    assert(adapterSrc.includes("table: 'user_activity'"));
  });

  console.log(`\n=== USER ACCESS & LOGIN VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

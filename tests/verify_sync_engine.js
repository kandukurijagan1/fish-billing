const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const adapterSrc = fs.readFileSync(path.join(root, 'supabase-adapter.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');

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
  await test('SupabaseDB.getSyncHealth() returns live diagnostic snapshot', () => {
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null },
      window: { createClient: () => null, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const h = sandbox.window.SupabaseDB.getSyncHealth();
    assert.strictEqual(h.configured, true);
    assert.strictEqual(typeof h.realtimeStatus, 'string');
    assert.strictEqual(typeof h.pendingWrites, 'number');
    assert.strictEqual(typeof h.inFlightReads, 'number');
    assert(h.clientId.startsWith('dev_'));
  });

  await test('SupabaseDB.fetchAllData times out cleanly instead of hanging forever', async () => {
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => ({
        select: () => ({
          eq: () => ({
            order: () => new Promise(() => {}),
            maybeSingle: () => new Promise(() => {})
          })
        })
      })
    };
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null },
      window: { createClient: () => mockClient, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const res = await sandbox.window.SupabaseDB.fetchAllData({ timeoutMs: 30 });
    assert.strictEqual(res.invoicesRes.timeout, true);
    assert.strictEqual(res.productsRes.timeout, true);
    assert.strictEqual(res.customersRes.timeout, true);
    assert.strictEqual(res.settingsRes.timeout, true);
  });

  await test('TurboIndexedDB.saveInvoice is local-only (no duplicate/echo Supabase upsert)', () => {
    const start = indexSrc.indexOf('async saveInvoice(inv)');
    const end = indexSrc.indexOf('async saveAllInvoices(invoices)');
    const block = indexSrc.slice(start, end);
    assert(!block.includes('SupabaseDB.upsertInvoice'), 'Local cache helper must not echo back to Supabase!');
  });

  await test('Unified sync scheduler removes duplicate timers & GAS mirror traffic when Supabase is active', () => {
    assert(indexSrc.includes('const deltaInterval = isRealtimeLive ? 45000 : 15000;'));
    assert(indexSrc.includes('const fullInterval = 90000;'));
    assert(indexSrc.includes('window._syncCursors = window._syncCursors || { invoices: null, products: null, customers: null };'));
    assert(indexSrc.includes('window._activeSyncStartedAt'));
    assert(indexSrc.includes('window._lastSyncLatencyMs'));
    assert(!indexSrc.includes('setInterval(function(){ self.postMessage(\'tick\'); }, 15000);'));
    assert(!indexSrc.includes('window.SupabaseDB.saveSettings(globalSettings).catch(console.warn)'));
    assert(indexSrc.includes('if (!(window.SupabaseDB && window.SupabaseDB.isConfigured())) {\n          try { pushDirectToGoogleDatabaseRaw'));
  });

  await test('deleteAuthorizedUser persists settings once and saveSettings uses persistWithOutbox', () => {
    assert(indexSrc.includes('window.persistWithOutbox(window.SupabaseDB.saveSettings(globalSettings), "save_settings"'));
    assert(!indexSrc.includes('Failed to persist deleteAuthorizedUser to Supabase'));
  });

  console.log(`\n=== TURBO SYNC ENGINE VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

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
  await test('public.customers is single normalized source: full columns, PGRST204 fallback, no parties_list overwrite', async () => {
    const upserted = [];
    let failExtendedOnce = true;
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: (table) => ({
        upsert: async (row) => {
          upserted.push({ table, row });
          if (table === 'customers' && 'customer_type' in row && failExtendedOnce) {
            failExtendedOnce = false;
            return { error: { code: 'PGRST204', message: "Could not find the 'customer_type' column" } };
          }
          return { data: [row], error: null };
        },
        select: () => ({
          eq: () => ({
            order: async () => ({
              data: [
                { id: 'recv_1', name: 'DEVI FISHERIES LIMITED', customer_type: 'receiver', state: 'Andhra Pradesh', state_code: '37' },
                { id: 'cons_1', name: 'DEVI FISHERIES LIMITED', customer_type: 'consignee', state: 'Andhra Pradesh', state_code: '37' }
              ],
              error: null
            })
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
    const res = await sandbox.window.SupabaseDB.upsertCustomer({
      id: 'cons_1', name: 'DEVI FISHERIES LIMITED', type: 'consignee', company: 'Devi Co', city: 'Repalle', state: 'AP', stateCode: '37'
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(upserted.filter(u => u.table === 'settings').length, 0, 'Must NOT clobber settings.parties_list on upsertCustomer!');
    assert.strictEqual(upserted[0].row.customer_type, 'consignee');
    assert.strictEqual(upserted.length, 2, 'Should retry with base columns on PGRST204');

    const fetched = await sandbox.window.SupabaseDB.fetchCustomers();
    assert.strictEqual(fetched.ok, true);
    assert.strictEqual(fetched.customers.length, 2);
    assert.strictEqual(fetched.customers[0].type, 'receiver');
    assert.strictEqual(fetched.customers[1].type, 'consignee');
  });

  await test('deleteCustomer deletes ONLY the matching ID from customers AND legacy parties_list', async () => {
    let custRows = [
      { id: 'recv_1', name: 'DEVI FISHERIES LIMITED', customer_type: 'receiver' },
      { id: 'cons_1', name: 'DEVI FISHERIES LIMITED', customer_type: 'consignee' }
    ];
    let partiesList = custRows.slice();
    let lastOrFilter = '';
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: (table) => ({
        update: () => ({ or: async (f) => { lastOrFilter = f; return { error: null }; } }),
        delete: () => ({
          or: async (f) => {
            lastOrFilter = f;
            const m = f.match(/id\.eq\."([^"]+)"/);
            if (m) custRows = custRows.filter(r => r.id !== m[1]);
            return { error: null };
          }
        }),
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { value: partiesList }, error: null }),
            order: async () => ({ data: custRows, error: null }),
            or: async (f) => {
              const m = f.match(/id\.eq\."([^"]+)"/);
              const rem = m ? custRows.filter(r => r.id === m[1]).length : 0;
              return { count: rem, error: null };
            }
          })
        }),
        upsert: async (row) => {
          if (table === 'settings' && row.key === 'parties_list') partiesList = row.value;
          return { error: null };
        }
      })
    };
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: { getItem: () => JSON.stringify(['DEVI FISHERIES LIMITED']), setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null },
      window: { createClient: () => mockClient, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const res = await sandbox.window.SupabaseDB.deleteCustomer('cons_1', 'DEVI FISHERIES LIMITED');
    assert.strictEqual(res.ok, true);
    assert(lastOrFilter.includes('id.eq."cons_1"'));
    assert(!lastOrFilter.includes('name.eq.'));
    assert.strictEqual(custRows.length, 1);
    assert.strictEqual(custRows[0].id, 'recv_1');
    assert.strictEqual(partiesList.length, 1);
    assert.strictEqual(partiesList[0].id, 'recv_1');
  });

  await test('fetchCustomers falls back to legacy settings.parties_list ONLY when public.customers is empty', async () => {
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: (table) => ({
        select: () => ({
          eq: () => ({
            order: async () => ({ data: [], error: null }),
            maybeSingle: async () => ({ data: table === 'settings' ? { value: [{ id: 'legacy_1', name: 'Old Party', type: 'receiver' }] } : null, error: null })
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
    const res = await sandbox.window.SupabaseDB.fetchCustomers();
    assert.strictEqual(res.customers.length, 1);
    assert.strictEqual(res.customers[0].id, 'legacy_1');
  });

  await test('Public MQTT disabled for DB events when Supabase is active; heartbeat runs full reconciliation', () => {
    assert(indexSrc.includes("const isDbMeshMsg = ['DATABASE_MUTATED'"));
    assert(indexSrc.includes('if (!useSupabasePrimary || !isDbMeshMsg)'));
    assert(indexSrc.includes('window.triggerDatabaseSync(true);'));
    assert(indexSrc.includes('window.triggerDatabaseSync(false);'));
    assert(indexSrc.includes('const fullInterval = 90000;'));
    assert(!indexSrc.includes("hasLocalImported"));
    assert(indexSrc.includes("const clearProdRes = await window.SupabaseDB.clearAllProducts();"));
  });

  await test('Realtime BULK_SYNC cleared:true on invoices resets all devices to 0 and #0001 immediately', () => {
    const start = indexSrc.indexOf('window._handleSupabaseRealtimeEvent = function(event)');
    const end = indexSrc.indexOf('window.initSupabaseRealtimeStream = function()');
    let suggested = null;
    let histRendered = null;
    let dashUpdated = 0;
    const lsMap = new Map([['invoices', '[{"id":"old"}]'], ['database_history_cleared', 'true']]);
    const sandbox = {
      console, Date, Number, String, Boolean, Array, Object, JSON,
      localStorage: { getItem: k => lsMap.get(k) || null, setItem: (k, v) => lsMap.set(k, String(v)), removeItem: k => lsMap.delete(k) },
      document: { querySelector: () => ({ id: 'view-history' }), activeElement: null, getElementById: () => null },
      navigator: { onLine: true },
      invoicesDb: [{ id: 'old_1', invoiceNo: '0005' }],
      productsDb: [], partiesDb: [], globalSettings: {},
      elements: { historyCount: { textContent: '1' } },
      window: { _lastServerUpdatedAtByRecord: {}, _lastBroadcastSeqByClient: {}, _localMutationMeta: {}, renderCustomersDirectoryView: () => {} },
      renderHistoryTableRows: (rows) => { histRendered = rows; },
      updateDashboardOverview: () => { dashUpdated++; },
      autoSuggestInvoiceNo: (force, prefer) => { suggested = { force, prefer }; }
    };
    vm.runInNewContext(indexSrc.slice(start, end), sandbox);
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'invoices', eventType: 'BULK_SYNC', cleared: true, source: 'broadcast', clientId: 'dev_A'
    });
    assert.strictEqual(sandbox.invoicesDb.length, 0);
    assert.strictEqual(sandbox.elements.historyCount.textContent, '0');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(histRendered)), []);
    assert.strictEqual(dashUpdated, 1);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(suggested)), { force: true, prefer: '0001' });
    assert.strictEqual(lsMap.has('database_history_cleared'), false);
  });

  console.log(`\n=== SINGLE SOURCE OF TRUTH VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

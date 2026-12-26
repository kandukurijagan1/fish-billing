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

function createMockSupabase() {
  const sentBroadcasts = [];
  const upsertedRows = [];
  const setAuthCalls = [];
  const handlers = { broadcast: {}, postgres_changes: [] };
  let subscribeCb = null;
  let channelConfig = null;
  let channelName = null;
  let authListener = null;
  let upsertDelay = 0;

  const channelObj = {
    on(type, filter, cb) {
      if (type === 'broadcast') handlers.broadcast[filter.event] = cb;
      if (type === 'postgres_changes') handlers.postgres_changes.push({ filter, cb });
      return channelObj;
    },
    subscribe(cb) {
      subscribeCb = cb;
      if (cb) cb('SUBSCRIBED');
      return channelObj;
    },
    send(msg) {
      sentBroadcasts.push(msg);
      return Promise.resolve('ok');
    },
    unsubscribe() {}
  };

  const client = {
    auth: {
      getSession: async () => ({
        data: { session: { access_token: 'jwt_tok_1', user: { email: 'kandukurijagan99@gmail.com', is_anonymous: false } } }
      }),
      onAuthStateChange(cb) {
        authListener = cb;
        return { data: { subscription: { unsubscribe() {} } } };
      }
    },
    realtime: {
      setAuth(tok) {
        setAuthCalls.push(tok);
        return Promise.resolve();
      }
    },
    channel(name, opts) {
      channelName = name;
      channelConfig = opts;
      return channelObj;
    },
    removeChannel() {},
    from(table) {
      return {
        upsert(row) {
          const snapshot = JSON.parse(JSON.stringify(row));
          return new Promise((resolve) => {
            const delay = typeof upsertDelay === 'function' ? upsertDelay(snapshot) : upsertDelay;
            setTimeout(() => {
              upsertedRows.push({ table, row: snapshot });
              resolve({ data: [snapshot], error: null });
            }, delay);
          });
        }
      };
    }
  };

  return {
    client,
    sentBroadcasts,
    upsertedRows,
    setAuthCalls,
    handlers,
    getChannelMeta: () => ({ name: channelName, config: channelConfig }),
    triggerStatus: (st) => subscribeCb && subscribeCb(st),
    triggerAuth: (ev, sess) => authListener && authListener(ev, sess),
    setUpsertDelay: (d) => { upsertDelay = d; }
  };
}

function loadAdapterWithMock(mock) {
  const localStorageMap = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    navigator: { onLine: true },
    localStorage: {
      getItem: k => localStorageMap.has(k) ? localStorageMap.get(k) : null,
      setItem: (k, v) => localStorageMap.set(k, String(v)),
      removeItem: k => localStorageMap.delete(k)
    },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    window: {
      createClient: () => mock.client,
      updateCloudSyncBadge: () => {},
      isDemoMode: () => false,
      isViewOnlyUser: () => false
    }
  };
  vm.runInNewContext(adapterSrc, sandbox);
  return sandbox.window.SupabaseDB;
}

function extractRealtimeHandler(supabaseDb) {
  const start = indexSrc.indexOf('window._handleSupabaseRealtimeEvent = function(event)');
  const end = indexSrc.indexOf('window.initSupabaseRealtimeStream = function()');
  assert(start > 0 && end > start, 'Could not locate _handleSupabaseRealtimeEvent in index_v5.js');
  const handlerCode = indexSrc.slice(start, end);

  const calls = { domFast: [], renderProds: 0, billing: 0, dashboard: 0, sync: 0, toasts: [], partiesRender: 0, custRender: 0, userMgr: 0 };
  const lsMap = new Map();
  const sandbox = {
    console,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    localStorage: {
      getItem: k => lsMap.has(k) ? lsMap.get(k) : null,
      setItem: (k, v) => lsMap.set(k, String(v))
    },
    document: {
      querySelector: () => ({ id: 'view-products' }),
      activeElement: { tagName: 'INPUT' }, // simulate user typing in search box!
      getElementById: () => null
    },
    navigator: { onLine: true },
    productsDb: [{ id: 'p1', description: 'BioShield', stock: 20, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS' }],
    invoicesDb: [],
    partiesDb: [],
    globalSettings: { company: { name: 'Aaryan Aqua' } },
    window: {
      SupabaseDB: supabaseDb,
      _recentLocalWrites: {},
      _lastServerUpdatedAtByRecord: {},
      _lastBroadcastSeqByClient: {},
      _localMutationMeta: {},
      triggerDatabaseSync: () => { calls.sync++; },
      renderCustomersDirectoryView: () => { calls.custRender++; },
      renderUserManagerTable: () => { calls.userMgr++; }
    },
    updateProductDomRowFast: (id, stock, status) => calls.domFast.push({ id, stock, status }),
    renderProductsTable: () => { calls.renderProds++; },
    renderPartiesLists: () => { calls.partiesRender++; },
    renderHistoryTableRows: () => {},
    populateBillingSelectors: () => { calls.billing++; },
    updateDashboardOverview: () => { calls.dashboard++; },
    autoSuggestInvoiceNo: () => {},
    recalculateProductTotalsAndKpisFast: () => {},
    showFloatingToast: (msg) => calls.toasts.push(msg)
  };
  sandbox.window.productsDb = sandbox.productsDb;
  sandbox.window.invoicesDb = sandbox.invoicesDb;
  sandbox.window.partiesDb = sandbox.partiesDb;
  sandbox.window.globalSettings = sandbox.globalSettings;
  vm.runInNewContext(handlerCode, sandbox);
  return { sandbox, calls, lsMap };
}

(async () => {
  await test('Adapter subscribes private channel aaryan_aqua_live_sync with setAuth()', async () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    db.onRealtimeEvent(() => {});
    await new Promise(r => setTimeout(r, 20));
    assert.deepStrictEqual(mock.setAuthCalls, ['jwt_tok_1']);
    const meta = mock.getChannelMeta();
    assert.strictEqual(meta.name, 'aaryan_aqua_live_sync');
    assert.strictEqual(meta.config.config.private, true);
    assert.strictEqual(meta.config.config.broadcast.self, false);
    assert.strictEqual(db.isRealtimeSubscribed(), true);
  });

  await test('TOKEN_REFRESHED updates socket auth token', async () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    db.onAuthStateChange(() => {});
    db.onRealtimeEvent(() => {});
    await new Promise(r => setTimeout(r, 20));
    mock.triggerAuth('TOKEN_REFRESHED', { access_token: 'jwt_tok_refreshed' });
    await new Promise(r => setTimeout(r, 10));
    assert(mock.setAuthCalls.includes('jwt_tok_refreshed'));
  });

  await test('Rapid +1 clicks (20->21->22->23) serialize & coalesce so DB ends strictly at 23', async () => {
    const mock = createMockSupabase();
    // Make first write slower than later ones to prove no out-of-order overwrite
    mock.setUpsertDelay((row) => row.stock === 21 ? 60 : (row.stock === 22 ? 40 : 5));
    const db = loadAdapterWithMock(mock);
    db.onRealtimeEvent(() => {});
    await new Promise(r => setTimeout(r, 20));

    const p1 = db.upsertProduct({ id: 'p1', description: 'BioShield', stock: 21, rate: 100, price: 100 });
    const p2 = db.upsertProduct({ id: 'p1', description: 'BioShield', stock: 22, rate: 100, price: 100 });
    const p3 = db.upsertProduct({ id: 'p1', description: 'BioShield', stock: 23, rate: 100, price: 100 });

    assert.strictEqual(db.hasPendingWrite('product:p1'), true);
    // All 3 optimistic broadcasts fired immediately before HTTP returned
    assert.strictEqual(mock.sentBroadcasts.length, 3);
    assert.strictEqual(mock.sentBroadcasts[2].payload.newRow.stock, 23);

    await Promise.all([p1, p2, p3]);
    assert.strictEqual(db.hasPendingWrite('product:p1'), false);
    // Coalesced: 21 ran, 22 was coalesced into 23 -> final row in DB is strictly 23!
    const persisted = mock.upsertedRows.map(r => r.row.stock);
    assert.strictEqual(persisted[persisted.length - 1], 23);
    assert.strictEqual(persisted.length, 2, `Expected coalesced [21,23], got ${JSON.stringify(persisted)}`);
  });

  await test('Device B updates stock 20->21 via broadcast even while typing in search input', () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    const { sandbox, calls } = extractRealtimeHandler(db);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products',
      eventType: 'UPSERT',
      source: 'broadcast',
      clientId: 'dev_OTHER',
      seq: 1,
      updatedAt: '2026-12-26T07:00:01.000Z',
      newRow: { id: 'p1', description: 'BioShield', stock: 21, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS', updated_at: '2026-12-26T07:00:01.000Z' }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 21);
    assert.deepStrictEqual(calls.domFast, [{ id: 'p1', stock: 21, status: 'In Stock' }]);
    assert.strictEqual(calls.billing, 1);
    assert.strictEqual(calls.dashboard, 1);
    assert.strictEqual(calls.toasts.length, 1);

    // Duplicate postgres_changes confirmation with same stock 21 does NOT pop a second toast
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products',
      eventType: 'UPDATE',
      source: 'postgres_changes',
      newRow: { id: 'p1', description: 'BioShield', stock: 21, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS', updated_at: '2026-12-26T07:00:01.500Z' }
    });
    assert.strictEqual(calls.toasts.length, 1);
  });

  await test('Stale out-of-order broadcast (seq 1 after seq 2) & stale WAL event rejected', () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    const { sandbox } = extractRealtimeHandler(db);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPSERT', source: 'broadcast', clientId: 'dev_A', seq: 2,
      newRow: { id: 'p1', description: 'BioShield', stock: 21, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS' }
    });
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPSERT', source: 'broadcast', clientId: 'dev_A', seq: 1,
      newRow: { id: 'p1', description: 'BioShield', stock: 20, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS' }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 21);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { id: 'p1', description: 'BioShield', stock: 22, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS', updated_at: '2026-12-26T07:00:05.000Z' }
    });
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { id: 'p1', description: 'BioShield', stock: 20, status: 'In Stock', rate: 100, discount: 0, price: 100, unit: 'NOS', updated_at: '2026-12-26T07:00:01.000Z' }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 22);
  });

  await test('Self echo ignored, other device update right after is NOT blocked by 15s lock', () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    const { sandbox } = extractRealtimeHandler(db);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPSERT', source: 'broadcast', clientId: db.getClientId(), seq: 1,
      newRow: { id: 'p1', description: 'BioShield', stock: 99, status: 'In Stock', rate: 100, price: 100 }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 20);

    // Other device writes 22 immediately after local write stamp
    sandbox.window._recentLocalWrites['p1'] = Date.now();
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPSERT', source: 'broadcast', clientId: 'dev_B', seq: 1,
      newRow: { id: 'p1', description: 'BioShield', stock: 22, status: 'In Stock', rate: 100, price: 100 }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 22);
  });

  await test('In-flight pending write blocks earlier postgres_changes echo from reverting stock', async () => {
    const mock = createMockSupabase();
    mock.setUpsertDelay(80);
    const db = loadAdapterWithMock(mock);
    const { sandbox } = extractRealtimeHandler(db);

    const writePromise = db.upsertProduct({ id: 'p1', description: 'BioShield', stock: 22, rate: 100, price: 100 });
    sandbox.productsDb[0].stock = 22;
    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'products', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { id: 'p1', description: 'BioShield', stock: 21, status: 'In Stock', rate: 100, price: 100, updated_at: '2026-12-26T07:00:09.000Z' }
    });
    assert.strictEqual(sandbox.productsDb[0].stock, 22);
    await writePromise;
  });

  await test('settings stream routes parties_list to partiesDb without polluting globalSettings', () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    const { sandbox, calls } = extractRealtimeHandler(db);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'settings', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { key: 'parties_list', value: [{ id: 'c1', name: 'Ravi Aqua' }], updated_at: '2026-12-26T07:00:02.000Z' }
    });
    assert.strictEqual(sandbox.partiesDb.length, 1);
    assert.strictEqual(sandbox.partiesDb[0].name, 'Ravi Aqua');
    assert.strictEqual(sandbox.globalSettings[0], undefined);
    assert.strictEqual(calls.billing, 1);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'settings', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { key: 'submitted_inquiry_emails', value: ['spam@example.com'], updated_at: '2026-12-26T07:00:03.000Z' }
    });
    assert.strictEqual(sandbox.globalSettings[0], undefined);

    sandbox.window._handleSupabaseRealtimeEvent({
      table: 'settings', eventType: 'UPDATE', source: 'postgres_changes',
      newRow: { key: 'global_settings', value: { bankName: 'SBI' }, updated_at: '2026-12-26T07:00:04.000Z' }
    });
    assert.strictEqual(sandbox.globalSettings.bankName, 'SBI');
    assert.strictEqual(sandbox.globalSettings.company.name, 'Aaryan Aqua');
    assert.strictEqual(calls.userMgr, 1);
  });

  await test('RECONNECTED status & BULK_SYNC trigger delta catch-up sync', () => {
    const mock = createMockSupabase();
    const db = loadAdapterWithMock(mock);
    const { sandbox, calls } = extractRealtimeHandler(db);

    sandbox.window._handleSupabaseRealtimeEvent({ type: 'STATUS', status: 'RECONNECTED', source: 'system' });
    sandbox.window._handleSupabaseRealtimeEvent({ table: 'products', eventType: 'BULK_SYNC', source: 'broadcast', clientId: 'dev_B' });
    assert.strictEqual(calls.sync, 2);
  });

  await test('Every product mutation function in index_v5.js routes through persistProductToSupabase', () => {
    const fns = ['saveProductModal', 'quickRestockProduct', 'adjustProductStock', 'setProductStockDirect', 'updateProductDiscountInline', 'updateProductPriceAfterDiscountInline'];
    for (let i = 0; i < fns.length; i++) {
      const fnName = fns[i];
      const idx = indexSrc.indexOf(`window.${fnName} = function`);
      assert(idx > 0, `Missing ${fnName}`);
      const nextIdx = i + 1 < fns.length ? indexSrc.indexOf(`window.${fns[i + 1]} = function`, idx + 1) : idx + 3500;
      const slice = indexSrc.slice(idx, nextIdx > idx ? nextIdx : idx + 3500);
      assert(slice.includes('persistProductToSupabase('), `${fnName} does not call persistProductToSupabase`);
    }
  });

  console.log(`\n=== REALTIME SYNC VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

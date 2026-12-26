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

function makeSandbox(mockClient) {
  const sandbox = {
    console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null },
    window: { createClient: () => mockClient, isDemoMode: () => false, isViewOnlyUser: () => false }
  };
  vm.runInNewContext(adapterSrc, sandbox);
  return sandbox;
}

(async () => {
  await test('clearAllInvoices FAILS loudly and skips broadcast when PostgREST silently leaves 9 rows (RLS block)', async () => {
    const broadcasts = [];
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => ({
        update: () => ({ not: async () => ({ error: null }) }),
        delete: () => ({ not: async () => ({ error: null }) }),
        select: () => ({
          eq: () => ({ not: async () => ({ count: 9, error: null }) }),
          not: async () => ({ count: 9, error: null })
        })
      })
    };
    const sandbox = makeSandbox(mockClient);
    const db = sandbox.window.SupabaseDB;
    db.broadcastMutation = (p) => broadcasts.push(p);
    const res = await db.clearAllInvoices();
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.remaining, 9);
    assert(String(res.error.message).includes('9 row(s) still remain'));
    assert.strictEqual(broadcasts.length, 0, 'Must NOT broadcast cleared:true when rows still remain!');
  });

  await test('clearAllInvoices SUCCEEDS and broadcasts cleared:true when 0 active rows remain', async () => {
    const broadcasts = [];
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => ({
        update: () => ({ not: async () => ({ error: null }) }),
        delete: () => ({ not: async () => ({ error: null }) }),
        select: () => ({
          eq: () => ({ not: async () => ({ count: 0, error: null }) }),
          not: async () => ({ count: 0, error: null })
        })
      })
    };
    const sandbox = makeSandbox(mockClient);
    const db = sandbox.window.SupabaseDB;
    db.broadcastMutation = (p) => broadcasts.push(p);
    const res = await db.clearAllInvoices();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.remaining, 0);
    assert.strictEqual(broadcasts.length, 1);
    assert.strictEqual(broadcasts[0].cleared, true);
  });

  await test('deleteInvoice, deleteProduct, deleteCustomer fail cleanly & skip DELETE broadcast when row still exists', async () => {
    const broadcasts = [];
    const chain = {
      update: () => ({ or: async () => ({ error: null }), eq: async () => ({ error: null }) }),
      delete: () => ({ or: async () => ({ error: null }), eq: async () => ({ error: null }) }),
      select: () => ({
        eq: () => ({
          or: async () => ({ count: 1, error: null }),
          eq: async () => ({ count: 1, error: null }),
          maybeSingle: async () => ({ data: null, error: null })
        })
      })
    };
    const mockClient = { auth: { getSession: async () => ({ data: { session: null } }) }, from: () => chain };
    const sandbox = makeSandbox(mockClient);
    const db = sandbox.window.SupabaseDB;
    db.broadcastMutation = (p) => broadcasts.push(p);

    const invRes = await db.deleteInvoice('inv_1', '0001');
    const prodRes = await db.deleteProduct('p_1');
    const custRes = await db.deleteCustomer('c_1');
    assert.strictEqual(invRes.ok, false);
    assert.strictEqual(prodRes.ok, false);
    assert.strictEqual(custRes.ok, false);
    assert.strictEqual(broadcasts.length, 0);
  });

  await test('cancelPendingWrites drops queued saves so cleared table cannot resurrect', async () => {
    let releaseFirst;
    const firstDone = new Promise(r => { releaseFirst = r; });
    const upserts = [];
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => ({
        upsert: async (row) => {
          upserts.push(row.id);
          if (upserts.length === 1) await firstDone;
          return { data: [row], error: null };
        }
      })
    };
    const sandbox = makeSandbox(mockClient);
    const db = sandbox.window.SupabaseDB;
    const p1 = db.upsertInvoice({ id: 'inv_1', invoiceNo: '0001', total: 100 });
    const p2 = db.upsertInvoice({ id: 'inv_1', invoiceNo: '0001', total: 200 });
    const cancelled = db.cancelPendingWrites('invoice:');
    assert.strictEqual(cancelled, 1);
    releaseFirst();
    await p1;
    const r2 = await p2;
    assert.strictEqual(r2.cancelled, true);
    assert.strictEqual(upserts.length, 1);
  });

  await test('index_v5.js guards double-clicks, invalidates stale sync via _syncEpoch, and listens to invoices_cleared / products_cleared', () => {
    assert(indexSrc.includes('window._isClearingInvoices'));
    assert(indexSrc.includes('window._isClearingProducts'));
    assert(indexSrc.includes('if ((window._syncEpoch || 0) !== myEpoch)'));
    assert(indexSrc.includes("msg.type === 'invoices_cleared'"));
    assert(indexSrc.includes("msg.type === 'products_cleared'"));
    assert(indexSrc.includes("if (event.cleared === true && table === 'products')"));
    assert(indexSrc.includes("if (event.cleared === true && table === 'customers')"));
    assert(indexSrc.includes('window.deleteSavedInvoice = async function('));
    assert(indexSrc.includes('window.deleteProductRowDb = async function('));
    assert(indexSrc.includes('prevInvoicesSnapshot'));
  });

  await test('index_v5.js NEVER resurrects hardcoded INITIAL_BOOTSTRAP_SNAPSHOT invoices/products/parties', () => {
    assert(!indexSrc.includes('mergeInvoicesNonDestructively(invoicesDb, INITIAL_BOOTSTRAP_SNAPSHOT.invoices)'));
    assert(!indexSrc.includes('invoicesDb = JSON.parse(JSON.stringify(INITIAL_BOOTSTRAP_SNAPSHOT.invoices))'));
    assert(!indexSrc.includes('productsDb = JSON.parse(JSON.stringify(INITIAL_BOOTSTRAP_SNAPSHOT.products))'));
    assert(!indexSrc.includes('partiesDb = JSON.parse(JSON.stringify(INITIAL_BOOTSTRAP_SNAPSHOT.parties))'));
    assert(!indexSrc.includes('p.stock = master.stock || 100'));
  });

  console.log(`\n=== VERIFIED DELETES SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

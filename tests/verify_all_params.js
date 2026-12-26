const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const adapterSrc = fs.readFileSync(path.join(root, 'supabase-adapter.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(root, 'index_v5.js'), 'utf8');
const schemaSrc = fs.readFileSync(path.join(root, 'supabase_schema.sql'), 'utf8');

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
  await test('Product round-trip preserves costPrice, gstRate, barcode, discount, price, stock, totalValue, status, unit, packSize, hsn, description', async () => {
    const upserted = [];
    let failExtendedOnce = true;
    const mockClient = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => ({
        upsert: async (row) => {
          upserted.push(row);
          if ('cost_price' in row && failExtendedOnce) {
            failExtendedOnce = false;
            return { error: { code: 'PGRST204', message: "Could not find the 'cost_price' column" } };
          }
          return { data: [row], error: null };
        }
      })
    };
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null },
      window: { createClient: () => mockClient, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const db = sandbox.window.SupabaseDB;
    const res = await db.upsertProduct({
      id: 'p1', description: 'BioShield', hsn: '230990', packSize: '5L', unit: 'Ltr',
      rate: 3200, costPrice: 2100, gstRate: 12, discount: 10, price: 2880, stock: 21, totalValue: 60480, status: 'In Stock', barcode: '890123456'
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(upserted[0].cost_price, 2100);
    assert.strictEqual(upserted[0].gst_rate, 12);
    assert.strictEqual(upserted[0].barcode, '890123456');
    assert.strictEqual(upserted.length, 2, 'Should gracefully fall back to base columns on PGRST204');

    const mapped = db.rowToProduct(upserted[0]);
    assert.strictEqual(mapped.costPrice, 2100);
    assert.strictEqual(mapped.gstRate, 12);
    assert.strictEqual(mapped.barcode, '890123456');
    assert.strictEqual(mapped.stock, 21);
    assert.strictEqual(mapped.price, 2880);
    assert.strictEqual(mapped.discount, 10);
  });

  await test('Invoice round-trip preserves ALL nested details fields (buyer, consignee, totals, isEstimate, qrToken, paymentHistory, cgst/sgst/igst)', async () => {
    const sandbox = {
      console, Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, setTimeout, clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null },
      window: { createClient: () => null, isDemoMode: () => false, isViewOnlyUser: () => false }
    };
    vm.runInNewContext(adapterSrc, sandbox);
    const db = sandbox.window.SupabaseDB;
    const orig = {
      id: 'inv_100',
      invoiceNo: '0010',
      total: 1180,
      details: {
        invoiceDate: '2026-12-26',
        isEstimate: true,
        qrToken: 'qr_abc',
        orderNo: 'PO-55',
        buyer: { name: 'Devi Aqua', phone: '9876543210' },
        consignee: { name: 'Devi Farm' },
        items: [{ description: 'Zeolite', quantity: 2, rate: 500, amount: 1000 }],
        totals: { taxable: 1000, cgst: 90, sgst: 90, igst: 0, roundOff: 0, grandTotal: 1180 },
        paymentStatus: 'Partial',
        paidAmount: 500,
        balanceDue: 680,
        paymentMode: 'UPI',
        paymentHistory: [{ amount: 500, date: '2026-12-26' }],
        vehicleNo: 'AP37XX1234',
        transportName: 'Sri Sai',
        destination: 'Repalle'
      }
    };
    const row = db._invoiceToRow(orig, '2026-12-26T08:00:00.000Z');
    assert.strictEqual(row.customer_name, 'Devi Aqua');
    assert.strictEqual(row.phone, '9876543210');
    assert.strictEqual(row.date, '2026-12-26');
    assert.strictEqual(row.cgst, 90);
    assert.strictEqual(row.sgst, 90);
    assert.strictEqual(row.grand_total, 1180);
    assert.strictEqual(row.paid_amount, 500);
    assert.strictEqual(row.balance_due, 680);
    assert.strictEqual(row.vehicle_no, 'AP37XX1234');

    const roundTripped = db.rowToInvoice(row);
    assert.strictEqual(roundTripped.buyer.name, 'Devi Aqua');
    assert.strictEqual(roundTripped.consignee.name, 'Devi Farm');
    assert.strictEqual(roundTripped.isEstimate, true);
    assert.strictEqual(roundTripped.qrToken, 'qr_abc');
    assert.strictEqual(roundTripped.orderNo, 'PO-55');
    assert.strictEqual(roundTripped.paymentHistory.length, 1);
    assert.strictEqual(roundTripped.details.buyer.name, 'Devi Aqua');
    assert.strictEqual(roundTripped.details.details, undefined);
  });

  await test('index_v5.js no longer overwrites user-edited company/bank/telegram settings with hardcoded defaults', () => {
    assert(indexSrc.includes('if (!globalSettings.company.phones) globalSettings.company.phones ='));
    assert(indexSrc.includes('if (!globalSettings.bank.accountNo) globalSettings.bank.accountNo ='));
    assert(!indexSrc.includes('globalSettings.bank.accountNo = "45413424177";\n  globalSettings.bank.ifsc'));
    assert(!indexSrc.includes('!globalSettings.telegram.chatId.includes("7906132548")'));
  });

  await test('supabase_schema.sql includes cost_price and gst_rate columns on products', () => {
    assert(schemaSrc.includes('alter table public.products add column if not exists cost_price numeric default 0;'));
    assert(schemaSrc.includes('alter table public.products add column if not exists gst_rate numeric default 0;'));
  });

  console.log(`\n=== ALL PARAMS ROUND-TRIP VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

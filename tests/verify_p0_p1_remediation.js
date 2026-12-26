const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const cp = require('child_process');
const EventEmitter = require('events');

const root = path.resolve(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
const IU = require(path.join(root, 'invoice_utils_v5.js'));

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
  await test('SEC-01/05/14: initial_db.json & initial_db.js are completely sanitized (0 records)', () => {
    const j = JSON.parse(rd('initial_db.json'));
    assert.strictEqual(j.invoices.length, 0);
    assert.strictEqual(j.products.length, 0);
    assert.strictEqual(j.parties.length, 0);
    const sb = {};
    vm.runInNewContext(rd('initial_db.js'), sb);
    assert.strictEqual(sb.INITIAL_BOOTSTRAP_SNAPSHOT.invoices.length, 0);
    assert.strictEqual(sb.INITIAL_BOOTSTRAP_SNAPSHOT.products.length, 0);
    assert.strictEqual(sb.INITIAL_BOOTSTRAP_SNAPSHOT.parties.length, 0);
  });

  await test('SEC-01/05/14: build-dist.js builds strict allowlist dist/ excluding backend, SQL, lockfiles, initial_db.json, debug_wa_view.png', () => {
    cp.execFileSync(process.execPath, [path.join(root, 'build-dist.js')], { stdio: 'pipe' });
    const distFiles = fs.readdirSync(path.join(root, 'dist'));
    assert(distFiles.includes('index.html'));
    assert(distFiles.includes('index_v5.js'));
    assert(distFiles.includes('supabase-adapter.js'));
    for (const bad of ['initial_db.json', 'debug_wa_view.png', 'server.js', 'whatsapp-bot.js', 'supabase_schema.sql', 'package-lock.json', 'Code.gs', 'Code.js', 'electron-main.js', 'preload.js']) {
      assert(!distFiles.includes(bad), `Forbidden file leaked into dist/: ${bad}`);
    }
  });

  await test('SEC-02: InvoiceUtils rejects all legacy hardcoded PINs & passwords', () => {
    for (const pin of ['1234', '2026', '2024', '0000', 'admin', 'admin123', 'Aaryan@2026', 'Aaryan@2024']) {
      assert.strictEqual(IU.validatePin(pin, {}), false, `PIN ${pin} must be rejected!`);
    }
    for (const pwd of ['admin123', 'admin', 'Aaryan@2026', 'Aaryan@2024', 'password', '123456']) {
      assert.strictEqual(IU.validatePassword('admin', pwd, {}).valid, false, `Password ${pwd} must be rejected!`);
    }
  });

  await test('SEC-03/04: whatsapp-bot.js strips QR/pairingCode/phone from MQTT and requires timing-safe auth token on companion APIs', () => {
    const wb = rd('whatsapp-bot.js');
    assert(wb.includes('function requireCompanionRole(') || wb.includes('function requireCompanionAuth('));
    assert(wb.includes('crypto.timingSafeEqual'));
    assert(wb.includes('mqttBridgeClient.publish(WA_STATUS_TOPIC, publicStatus'));
    assert(/app\.post\('\/api\/whatsapp\/send-invoice', requireCompanion(Auth|Role)/.test(wb));
    assert(/app\.post\('\/api\/whatsapp\/pair-code', requireCompanion(Auth|Role)/.test(wb));
    assert(/app\.post\('\/api\/whatsapp\/disconnect', requireCompanion(Auth|Role)/.test(wb));
    assert(/app\.post\('\/api\/sync\/push', requireCompanion(Auth|Role)/.test(wb));
    assert(/app\.get\('\/api\/sync\/state', requireCompanion(Auth|Role)/.test(wb));
    assert(/app\.get\('\/api\/whatsapp\/debug-inspect', requireCompanion(Auth|Role)/.test(wb));
  });

  await test('SEC-08 (all 6 failed financial tests): rejects negative qty, discount >100%, negative payment, overpayment, tampered amount, and preserves negative profit', () => {
    assert.throws(() => IU.calculateInvoiceBreakdown([{ quantity: -2, rate: 100 }], '37', '37'), RangeError);
    assert.throws(() => IU.calculateInvoiceBreakdown([{ quantity: 1, rate: 100, discount: 150 }], '37', '37'), RangeError);
    assert.throws(() => IU.calculateInvoiceBreakdown([{ quantity: 2, rate: 100, discount: 0, amount: 50 }], '37', '37'), RangeError);
    assert.throws(() => IU.calculatePaymentSummary(1000, 'Partial', -100, 0), RangeError);
    assert.throws(() => IU.calculatePaymentSummary(1000, 'Partial', 1500, 0), RangeError);
    assert.strictEqual(IU.calculatePaymentSummary(1000, 'Partial', 1500, 0, { allowCredit: true }).balanceDue, 0);

    // Valid GST calculations still pass!
    const intra = IU.calculateInvoiceBreakdown([{ quantity: 2, rate: 500, gstRate: 18 }], '37', '37');
    assert.strictEqual(intra.taxableVal, 1000);
    assert.strictEqual(intra.totalCgst, 90);
    assert.strictEqual(intra.totalSgst, 90);
    assert.strictEqual(intra.totalIgst, 0);
    assert.strictEqual(intra.roundedGrandTotal, 1180);

    const inter = IU.calculateInvoiceBreakdown([{ quantity: 2, rate: 500, gstRate: 18 }], '37', '29');
    assert.strictEqual(inter.totalIgst, 180);
    assert.strictEqual(inter.totalCgst, 0);

    // Negative profit reporting MUST show negative loss, not 0!
    const loss = IU.calculateDashboardAnalytics(
      [{ id: '1', invoiceNo: '0001', total: 800, paidAmount: 800, balanceDue: 0, paymentStatus: 'Paid', items: [{ description: 'Item', quantity: 1, rate: 800, costPrice: 1000, amount: 800 }] }],
      []
    );
    assert.strictEqual(loss.estProfit, -200);
    assert.strictEqual(loss.profitPct, '-25.0');
  });

  await test('SEC-16 & allowlist: isolated server.js handler blocks initial_db.json, debug_wa_view.png, signature.png, and returns 405 for PUT/DELETE', async () => {
    let handler = null;
    const mockHttp = {
      createServer: (fn) => {
        handler = fn;
        return { listen: () => {} };
      },
      request: () => { const e = new EventEmitter(); e.destroy = () => {}; return e; }
    };
    const mockNet = { Socket: function() { this.setTimeout=()=>{}; this.on=()=>{}; this.connect=()=>{}; this.destroy=()=>{}; } };
    const sandbox = {
      require: (m) => m === 'http' ? mockHttp : (m === 'net' ? mockNet : (m === 'child_process' ? { spawn: () => ({ on: () => {} }), execSync: () => {} } : require(m))),
      process: { env: {}, platform: 'win32', on: () => {}, execPath: process.execPath },
      __dirname: root,
      console: { log: () => {}, error: () => {}, warn: () => {} },
      setInterval: () => {},
      setTimeout: () => {},
      URL
    };
    vm.runInNewContext(rd('server.js'), sandbox);
    assert(typeof handler === 'function');

    const call = (method, url) => new Promise(resolve => {
      const req = Object.assign(new EventEmitter(), { method, url, headers: {}, socket: { remoteAddress: '127.0.0.1' }, pipe: () => {} });
      const res = {
        status: 0, headers: {}, body: '', headersSent: false, writableEnded: false,
        writeHead(s, h) { this.status = s; this.headers = h || {}; this.headersSent = true; },
        end(b) { this.body = b ? String(b) : ''; this.writableEnded = true; resolve(this); }
      };
      handler(req, res);
    });

    assert.strictEqual((await call('GET', '/index.html')).status, 200);
    assert.strictEqual((await call('GET', '/health')).status, 200);
    assert.strictEqual((await call('GET', '/initial_db.json')).status, 403);
    assert.strictEqual((await call('GET', '/debug_wa_view.png')).status, 403);
    assert.strictEqual((await call('GET', '/signature.png')).status, 403);
    assert.strictEqual((await call('GET', '/server.js')).status, 403);
    assert.strictEqual((await call('GET', '/supabase_schema.sql')).status, 403);
    assert.strictEqual((await call('DELETE', '/index.html')).status, 405);
    assert.strictEqual((await call('PUT', '/index.html')).status, 405);
  });

  await test('SEC-15 & migration: electron-main.js hardened & 001_hardening_rls_transactions.sql ready', () => {
    const em = rd('electron-main.js');
    assert(em.includes('sandbox: true'));
    assert(em.includes('webSecurity: true'));
    assert(em.includes("mainWindow.webContents.on('will-navigate'"));
    const mig = rd('supabase_migrations/001_hardening_rls_transactions.sql');
    assert(mig.includes('Admins only delete invoices'));
    assert(mig.includes('uq_invoices_active_no'));
    assert(mig.includes('next_invoice_number'));
    assert(mig.includes('verify_invoice_token'));
    assert(mig.includes('record_invoice_payment_atomic'));
    assert(mig.includes('financial_audit_log'));
    assert(mig.includes('idempotency_keys'));
  });

  console.log(`\n=== P0/P1 REMEDIATION VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();

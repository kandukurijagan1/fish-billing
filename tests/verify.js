const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

// 1. Code.gs & Code.js hash equality + backend/*.gs syntax
test('Code.gs and Code.js are identical', () => {
  const h1 = crypto.createHash('sha256').update(rd('Code.gs')).digest('hex');
  const h2 = crypto.createHash('sha256').update(rd('Code.js')).digest('hex');
  assert.strictEqual(h1, h2);
});

test('Code.gs and backend/*.gs parse cleanly', () => {
  new vm.Script(rd('Code.gs'), { filename: 'Code.gs' });
  for (const f of fs.readdirSync(path.join(root, 'backend'))) {
    new vm.Script(rd('backend/' + f), { filename: 'backend/' + f });
  }
});

// 2. Code.gs bug/security checks (run inside mocked GAS sandbox)
test('Code.gs has no readGlobalSettings or unguarded ssMaster||ss or safeFilename bug', () => {
  const cg = rd('Code.gs');
  assert(!cg.includes('readGlobalSettings'), 'readGlobalSettings still present');
  assert(!cg.includes('ssMaster || ss'), 'ssMaster || ss still present');
  assert(!cg.includes('uploadRes.safeFilename'), 'uploadRes.safeFilename still present');
  assert(!rd('backend/ApiRouter.gs').includes('uploadRes.safeFilename'), 'ApiRouter.gs safeFilename still present');
});

test('Code.gs places email_backup & setup_backup_schedule AFTER authenticateRequest', () => {
  const cg = rd('Code.gs');
  const postBody = cg.slice(cg.indexOf('function handleApiPost'));
  const authIdx = postBody.indexOf('var auth = authenticateRequest(e, data);');
  const emailIdx = postBody.indexOf('action === "email_backup"');
  const schedIdx = postBody.indexOf('action === "setup_backup_schedule"');
  assert(authIdx > 0 && emailIdx > authIdx && schedIdx > authIdx, `authIdx=${authIdx}, emailIdx=${emailIdx}, schedIdx=${schedIdx}`);
});

test('Code.gs escapeHtmlGs and OTP verify rate-limit logic work', () => {
  const store = {};
  const cacheStore = {};
  const sandbox = {
    CacheService: { getScriptCache: () => ({
      get: k => cacheStore[k] || null,
      put: (k, v) => { cacheStore[k] = String(v); },
      remove: k => { delete cacheStore[k]; }
    })},
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => store[k] || null,
      setProperty: (k, v) => { store[k] = String(v); },
      deleteProperty: k => { delete store[k]; }
    })},
    Utilities: { base64EncodeWebSafe: s => Buffer.from(s).toString('base64url') },
    Logger: { log: () => {} }
  };
  vm.runInNewContext(rd('Code.gs'), sandbox);
  assert.strictEqual(
    sandbox.escapeHtmlGs(`<script>alert("x&'y")</script>`),
    '&lt;script&gt;alert(&quot;x&amp;&#039;y&quot;)&lt;/script&gt;'
  );
  const email = 'user@example.com';
  store['AUTH_OTP_' + email] = '123456';
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(sandbox.allowOtpVerifyAttempt(email), true);
    sandbox.recordOtpVerifyFailure(email);
  }
  assert.strictEqual(sandbox.allowOtpVerifyAttempt(email), false);
  assert.strictEqual(store['AUTH_OTP_' + email], undefined, 'OTP should be cleared after 5 failures');
});

test('Code.gs deleteInvoiceFromSheet does not delete "2A" when targeting "2"', () => {
  const rows = [
    ['Invoice No', 'Date', 'Customer', 'Items', 'Total', 'Status', 'Mode', 'Paid', 'Bal', 'Order', 'Trans', 'Dest', 'PDF', 'Upd', 'JSON'],
    ['2A', '', '', 1, 100, '', '', 0, 0, '', '', '', '', '', '{"id":"inv_2A","invoiceNo":"2A"}'],
    ['0002', '', '', 1, 200, '', '', 0, 0, '', '', '', '', '', '{"id":"inv_2","invoiceNo":"0002"}'],
  ];
  const deletedRows = [];
  const fakeSheet = {
    getLastRow: () => rows.length,
    getLastColumn: () => rows[0].length,
    getRange: (r, c, nr, nc) => ({
      getValues: () => rows.slice(r - 1, r - 1 + nr).map(row => row.slice(c - 1, c - 1 + nc))
    }),
    deleteRow: (r) => { deletedRows.push(rows[r - 1][0]); }
  };
  const sandbox = {
    SpreadsheetApp: {}, DriveApp: {}, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    Logger: { log: () => {} }
  };
  vm.runInNewContext(rd('Code.gs'), sandbox);
  sandbox.deleteInvoiceFromSheet('2', { getSheetByName: () => fakeSheet });
  assert.deepStrictEqual(deletedRows, ['0002']);
});

// 3. InvoiceUtils tests (including existing test_scenarios.js offline cases + new bugfixes)
const InvoiceUtils = require(path.join(root, 'invoice_utils_v5.js'));

test('InvoiceUtils.calculatePaymentSummary is case-insensitive', () => {
  assert.strictEqual(InvoiceUtils.calculatePaymentSummary(1000, 'PAID', 0, 0).paidAmount, 1000);
  assert.strictEqual(InvoiceUtils.calculatePaymentSummary(1000, 'Paid', 0, 0).balanceDue, 0);
  assert.strictEqual(InvoiceUtils.calculatePaymentSummary(1000, 'PARTIAL', 400, 100).balanceDue, 500);
});

test('InvoiceUtils.calculateDashboardAnalytics handles unpaid paidAmount=0 and #EST-', () => {
  const res = InvoiceUtils.calculateDashboardAnalytics([
    { id: '1', invoiceNo: '#0001', total: 1000, paidAmount: 0, balanceDue: 1000, paymentStatus: 'Unpaid', items: [] },
    { id: '2', invoiceNo: '#EST-0002', total: 50000, paidAmount: 50000, balanceDue: 0, items: [] },
    { id: '3', invoiceNo: '#0002', total: 2000, paidAmount: 500, balanceDue: 1500, paymentStatus: 'Partial', items: [] }
  ], []);
  assert.strictEqual(res.gstCount, 2);
  assert.strictEqual(res.estCount, 1);
  assert.strictEqual(res.totalRevenue, 3000);
  assert.strictEqual(res.totalCollected, 500);
  assert.strictEqual(res.totalBalanceDue, 2500);
});

test('InvoiceUtils.validateGoogleOAuthRedirectUri rejects localhost subdomain bypass', () => {
  assert.strictEqual(InvoiceUtils.validateGoogleOAuthRedirectUri('https://localhost.evil.com'), 'https://aaryanaqua.netlify.app/');
  assert.strictEqual(InvoiceUtils.validateGoogleOAuthRedirectUri('http://localhost:3000'), 'http://localhost:3000');
  assert.strictEqual(InvoiceUtils.validateGoogleOAuthRedirectUri('https://aaryanaqua.netlify.app'), 'https://aaryanaqua.netlify.app/');
});

test('InvoiceUtils.validatePassword rejects empty username matching staff password', () => {
  const staff = [{ email: 'staff@example.com', password: 'unique-staff-pass', role: 'operator', status: 'active' }];
  assert.strictEqual(InvoiceUtils.validatePassword('', 'unique-staff-pass', {}, staff).valid, false);
  assert.strictEqual(InvoiceUtils.validatePassword('staff@example.com', 'unique-staff-pass', {}, staff).valid, true);
});

test('InvoiceUtils Test Cases 8/9/10 compatibility (hardcoded PIN/password defaults REMOVED)', () => {
  assert.strictEqual(InvoiceUtils.validatePin('1234', {}), false);
  assert.strictEqual(InvoiceUtils.validatePin('2026', {}), false);
  assert.strictEqual(InvoiceUtils.validatePin('admin123', {}), false);
  assert.strictEqual(InvoiceUtils.validatePin('9999', {}), false);
  assert.strictEqual(InvoiceUtils.validatePin('582914', { securityPin: '582914' }), true);
  assert.strictEqual(InvoiceUtils.validatePassword('admin', 'admin123', {}).valid, false);
  assert.strictEqual(InvoiceUtils.validatePassword('admin', 'Aaryan@2026', {}).valid, false);
  assert.strictEqual(InvoiceUtils.validatePassword('kandukurijagan99@gmail.com', 'StrongCustom#99', { username: 'kandukurijagan99@gmail.com', password: 'StrongCustom#99' }).valid, true);
  assert.strictEqual(InvoiceUtils.validateDirectMailAuth('kandukurijagan99@gmail.com'), true);
  assert.strictEqual(InvoiceUtils.isMainAdminEmail('kandukurijagan99@gmail.com'), true);
  assert.strictEqual(InvoiceUtils.isMainAdminEmail('kandukurijagan7@gmail.com'), false);
  const url = InvoiceUtils.buildGoogleOAuthUrl();
  assert(url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
  assert(url.includes('response_type=token'));
});

// 4. supabase-adapter.js tests (mocked client, zero network calls)
test('supabase-adapter.js rowToInvoice does not recursively nest details', () => {
  const sbAdapter = require(path.join(root, 'supabase-adapter.js'));
  const row = {
    id: 'inv_1', invoice_no: '0001', date: '2026-12-01', customer_name: 'Test', phone: '9876543210',
    grand_total: 1000, paid_amount: 0, balance_due: 1000, payment_status: 'Unpaid', payment_mode: 'Cash',
    items: [], raw_data: { id: 'inv_1', details: { details: { stale: true } } }
  };
  const inv = sbAdapter.rowToInvoice(row);
  assert.strictEqual(inv.details.details, undefined);
});

test('supabase-adapter.js blocks deleteProduct & saveAllCustomers in demo mode', async () => {
  // Check source directly for demo guard in both methods
  const src = rd('supabase-adapter.js');
  const dpBlock = src.slice(src.indexOf('async deleteProduct(id)'), src.indexOf('async clearAllProducts()'));
  const scBlock = src.slice(src.indexOf('async saveAllCustomers(customers)'), src.indexOf('async fetchCustomers('));
  assert(dpBlock.includes('if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };'));
  assert(scBlock.includes('if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };'));
  assert(src.includes('quotePgVal(rawId)'));
  assert(src.includes('quotePgVal(targetId)'));
  assert(src.includes('is_deleted: Boolean(safeInv.isDeleted || safeInv._deleted)'));
});

// 5. server.js security and BOT_PORT checks
test('server.js enforces BOT_PORT, path.sep containment, error handler, and protected file blocking', () => {
  const srv = rd('server.js');
  assert(srv.includes('PORT: String(BOT_PORT)'), 'missing explicit BOT_PORT spawn env');
  assert(srv.includes("botProcess.on('error'"), 'missing botProcess error handler');
  assert(srv.includes('resolvedPath.startsWith(safeBaseDir + path.sep)'), 'missing path.sep boundary check');
  assert(srv.includes("'server.js'") && srv.includes("'whatsapp-bot.js'") && srv.includes("'code.gs'"));
  assert(srv.includes('decodeURIComponent(reqPath)'));
});

// 6. whatsapp-bot.js checks
test('whatsapp-bot.js CORS, SSRF, Express 5 req.body, and static blocking fixes present', () => {
  const wb = rd('whatsapp-bot.js');
  assert(!wb.includes("origin.startsWith('http://localhost')"), 'unsafe CORS startsWith remains');
  assert(wb.includes('req.body || {}'), 'Express 5 req.body guard missing');
  assert(wb.includes('isPrivateOrBlockedHost'), 'SSRF guard missing');
  assert(wb.includes('BOT_BLOCKED_EXACT'), 'static file guard missing');
  assert(!wb.includes('918367047947'), 'hardcoded personal phone still present');
  assert(wb.includes('safeWriteJsonFile'), 'atomic JSON write missing');
});

// 7. electron-main.js checks
test('electron-main.js fixes missing handleSaveInvoice, accelerator conflict, OAuth checks', () => {
  const em = rd('electron-main.js');
  assert(!em.includes('handleSaveInvoice'), 'missing handleSaveInvoice still referenced');
  assert(em.includes("window.saveCurrentInvoiceRecord('save_only')"));
  assert(!em.includes("accelerator: 'CmdOrCtrl+R'"), 'conflicting CmdOrCtrl+R still present');
  assert(em.includes('didInitialLock'), 'didInitialLock missing');
  assert(em.includes('isGoogleAccountsUrl(url)'), 'URL check missing');
  assert(em.includes('isAllowedOAuthRedirectUrl('), 'OAuth redirect allowlist missing');
  assert(em.includes('returnedState !== expectedState'), 'OAuth state check missing');
  assert(em.includes("margins: { marginType: 'default' }"), 'deprecated marginsType remains');
  assert(!em.includes('enableRemoteModule'), 'deprecated enableRemoteModule remains');
});

// 8. customer-timeline.js checks
test('customer-timeline.js single printCustomerStatement, XSS escaping, phone normalization', () => {
  const ct = rd('customer-timeline.js');
  assert.strictEqual((ct.match(/window\.printCustomerStatement\s*=/g) || []).length, 1);
  assert(ct.includes('function normalizeWaPhone('));
  assert(!ct.includes('wa.me/91${cleanPhone}'));
  assert(!ct.includes('wa.me/91${phone}'));
  assert(!ct.includes('title="${c.name}">${c.name}'));
  assert(!ct.includes('history for ${c.name}'));
});

// 9. index_v5.js checks
test('index_v5.js fixes generatedCode ReferenceError, OTP bypass, demo UPI, message origin, verification recursion', () => {
  const iv5 = rd('index_v5.js');
  assert(!iv5.includes('otp: generatedCode'), 'otp: generatedCode still present');
  assert(!iv5.includes('sessionStorage.setItem("pending_login_otp"'), 'client OTP storage still present');
  assert(!iv5.includes('kandukurijagan88@ybl'), 'personal UPI in demo snapshot still present');
  assert.strictEqual((iv5.match(/window\.toggleLoginPasswordVisibility\s*=/g) || []).length, 1);
  assert(iv5.includes('if (!allowedOrigins.includes(event.origin)) return;'));
  assert(iv5.includes('window.openInvoiceVerificationModal = function(invoiceNo, rawUrl = "", skipCloudFetch = false)'));
  assert(iv5.includes('vData && vData.ok === true && vData.verified === true'));
});

// 10. build_icons.js EncodedCommand check + CI workflow + Build_Windows_App.bat
test('build_icons.js uses EncodedCommand & CI runs build:icons & bat shows 5.4.0', () => {
  assert(rd('build_icons.js').includes('-EncodedCommand'));
  assert(rd('.github/workflows/build-desktop-apps.yml').includes('npm run build:icons'));
  assert(rd('Build_Windows_App.bat').includes('5.4.0'));
  assert(!rd('Build_Windows_App.bat').includes('5.3.0'));
});

// 11. sw.js returns Response fallback instead of undefined
test('sw.js handles offline GET safely without returning undefined', () => {
  const sw = rd('sw.js');
  assert(sw.includes("req.method !== 'GET'"));
  assert(sw.includes('new Response('));
});

// 12. supabase_schema.sql security invariants (Option A: Supabase Auth + RLS allowlist + Realtime + user_activity)
test('supabase_schema.sql keeps RLS locked with no anon access, allowlist policies, user_activity, and Realtime setup', () => {
  const sqlRaw = rd('supabase_schema.sql');
  const sql = sqlRaw.replace(/--.*$/gm, '');
  assert(sql.includes('revoke all on public.invoices from anon;'));
  assert(sql.includes('revoke all on public.products from anon;'));
  assert(sql.includes('revoke all on public.customers from anon;'));
  assert(sql.includes('revoke all on public.settings from anon;'));
  assert(sql.includes('revoke all on public.user_activity from anon;'));
  assert(sql.includes('revoke all on public.authorized_users from anon, authenticated;'));
  assert(!/grant\s+.*to\s+anon/i.test(sql));
  assert(!/auth\.role\(\)/i.test(sql));
  assert(!/user_metadata/i.test(sql));
  assert(!/security\s+definer/i.test(sql));
  assert(!/using\s*\(\s*true\s*\)/i.test(sql));
  assert((sql.match(/create policy /gi) || []).length === 26);
  assert(sql.includes('Owner inserts authorized_users'));
  assert(sql.includes('Owner updates authorized_users'));
  assert(sql.includes('Owner deletes authorized_users'));
  assert(sql.includes("'cashier', 'operator', 'viewer'"));
  assert(sql.includes('security invoker'));
  assert(sql.includes("set search_path = ''"));
  assert(sql.includes("pubname = 'supabase_realtime'"));
  assert(sql.includes("'user_activity'"));
  assert(sql.includes("alter publication supabase_realtime add table public.%I"));
  assert(!/alter\s+table\s+realtime\.messages\s+enable\s+row\s+level\s+security/i.test(sql));
  assert(sql.includes("realtime.topic() = 'aaryan_aqua_live_sync'"));
  assert(sql.includes("realtime.messages.extension = 'broadcast'"));
});

console.log(`\n=== VERIFY SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);

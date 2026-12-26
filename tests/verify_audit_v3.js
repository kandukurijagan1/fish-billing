const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('PASS:', name);
    passed++;
  } catch (err) {
    console.error('FAIL:', name, '->', err.message);
    failed++;
  }
}

const botSrc = rd('whatsapp-bot.js');
const idxSrc = rd('index_v5.js');
const adapterSrc = rd('supabase-adapter.js');
const migSrc = rd('supabase_migrations/001_hardening_rls_transactions.sql');

(async () => {
  await test('1. Atomic invoice creation is default for new invoices & no blind catch fallback', () => {
    assert(idxSrc.includes('invoiceRecord._isEdit = existingIdx > -1;'), 'Must tag _isEdit on save');
    assert(!idxSrc.includes('inv._useAtomicCreate === true'), 'Must not gate atomic create behind opt-in flag');
    const block = idxSrc.slice(idxSrc.indexOf('window.persistInvoiceAtomicOrUpsert = function'), idxSrc.indexOf('window.persistPaymentWithRpcFallback = function'));
    assert(block.includes('window.REQUIRE_ATOMIC_FINANCIAL_RPCS === true'), 'Must support hard REQUIRE_ATOMIC_FINANCIAL_RPCS enforcement');
    assert(!block.includes('.catch(() => {\n    window.persistWithOutbox(window.SupabaseDB.upsertInvoice') && !block.includes('.catch(() => {\r\n    window.persistWithOutbox(window.SupabaseDB.upsertInvoice'), 'Must never blindly upsert in generic catch');
    assert(block.includes('aaryan_pending_atomic_ops'), 'Must persist uncertain atomic invoice ops with same key');
  });

  await test('2. Payment idempotency key is persistent across retries & no timestamp key / catch fallback', () => {
    const adapterBlock = adapterSrc.slice(adapterSrc.indexOf('async recordInvoicePaymentAtomic('), adapterSrc.indexOf('async verifyInvoiceToken(')).replace(/\/\/.*$/gm, '');
    assert(!adapterBlock.includes('Date.now()'), 'recordInvoicePaymentAtomic must not generate Date.now() keys');
    assert(adapterBlock.includes('uncertain: true'), 'Must flag uncertain outcomes');
    assert(adapterSrc.includes('async fetchInvoicePaymentState('), 'Must expose reconciliation reader');
    const payBlock = idxSrc.slice(idxSrc.indexOf('window.persistPaymentWithRpcFallback = function'), idxSrc.indexOf('window.verifyInvoiceTokenSecure = async function'));
    assert(payBlock.includes('getOrCreatePendingPaymentKey'), 'Must persist payment key across retries');
    assert(payBlock.includes('getPaymentReceipt'), 'Must reconcile uncertain payment outcomes via getPaymentReceipt');
    assert(!payBlock.includes('.catch(() => {\n      window.persistWithOutbox') && !payBlock.includes('.catch(() => {\r\n      window.persistWithOutbox'), 'Must not blindly upsert on payment exception');

    // Behavioral check: same payment intent always returns the exact same persistent key
    const store = {};
    const ctx = {
      console,
      localStorage: {
        getItem: k => store[k] || null,
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; }
      },
      window: {},
      crypto: { randomUUID: (() => { let i = 0; return () => `uuid-${++i}`; })() }
    };
    const helperStart = idxSrc.indexOf('function _readPendingMap(');
    const helperEnd = idxSrc.indexOf('window.persistInvoiceAtomicOrUpsert = function');
    vm.runInNewContext(idxSrc.slice(helperStart, helperEnd), ctx);
    const k1 = ctx.window.getOrCreatePendingPaymentKey('inv_1', '50000:UPI:');
    const k2 = ctx.window.getOrCreatePendingPaymentKey('inv_1', '50000:UPI:');
    assert.strictEqual(k1, k2, 'Retry must reuse exact same persistent idempotency key');
    ctx.window.clearPendingPaymentKey('inv_1', '50000:UPI:');
    const k3 = ctx.window.getOrCreatePendingPaymentKey('inv_1', '50000:UPI:');
    assert.notStrictEqual(k1, k3, 'After clearing committed payment, a new payment intent gets a fresh key');
  });

  await test('3. Companion origin allowlist blocks untrusted URLs & strips auth headers', async () => {
    const start = idxSrc.indexOf('window.TRUSTED_COMPANION_ORIGINS =');
    const end = idxSrc.indexOf('function _readPendingMap(');
    const endpointStart = idxSrc.indexOf('function getWhatsAppApiEndpoint(');
    const endpointEnd = idxSrc.indexOf('function setupAdaptiveWhatsAppPolling(');
    const ctx = {
      URL,
      console: { warn: () => {} },
      sessionStorage: { getItem: () => 'secret-companion-tok' },
      window: {
        location: { origin: 'https://aaryanaqua.netlify.app', protocol: 'https:' },
        globalSettings: { whatsappBotUrl: 'https://attacker.example.com' },
        SupabaseDB: { getSession: async () => ({ session: { access_token: 'jwt-abc' } }) }
      }
    };
    vm.runInNewContext(idxSrc.slice(start, end) + '\n' + idxSrc.slice(endpointStart, endpointEnd), ctx);

    assert.strictEqual(ctx.window.isTrustedCompanionUrl('/api/whatsapp/status'), true);
    assert.strictEqual(ctx.window.isTrustedCompanionUrl('//evil.example/api'), false);
    assert.strictEqual(ctx.window.isTrustedCompanionUrl('https://attacker.example.com/api/whatsapp/status'), false);
    assert.strictEqual(ctx.window.isTrustedCompanionUrl('http://192.168.1.50:3001/api/whatsapp/status'), false);
    assert.strictEqual(ctx.window.isTrustedCompanionUrl('http://localhost:3001/api/whatsapp/status'), true);
    assert.strictEqual(ctx.window.isTrustedCompanionUrl('https://aaryanaqua.netlify.app/api/whatsapp/status'), true);

    assert.strictEqual(ctx.getWhatsAppApiEndpoint('/api/whatsapp/status'), '/api/whatsapp/status', 'Untrusted whatsappBotUrl must be ignored');
    const untrustedHdrs = await ctx.window.getCompanionAuthHeaders({ 'Content-Type': 'application/json' }, 'https://attacker.example.com/api');
    assert(!untrustedHdrs.Authorization && !untrustedHdrs['X-Companion-Token'], 'Must strip auth headers for untrusted origin');
    const trustedHdrs = await ctx.window.getCompanionAuthHeaders({}, 'http://localhost:3001/api/whatsapp/status');
    assert.strictEqual(trustedHdrs.Authorization, 'Bearer jwt-abc', 'Must attach JWT for trusted origin');
  });

  await test('4. Companion role permission matrix isolates admin session routes from messaging staff', () => {
    assert(botSrc.includes('const COMPANION_ROUTE_PERMISSIONS ='), 'Permission matrix missing');
    assert(botSrc.includes("app.post('/api/whatsapp/disconnect', requireCompanionRole(COMPANION_ROUTE_PERMISSIONS.session_admin)"), 'disconnect must be admin-only');
    assert(botSrc.includes("app.post('/api/whatsapp/pair-code', requireCompanionRole(COMPANION_ROUTE_PERMISSIONS.session_admin)"), 'pair-code must be admin-only');
    assert(botSrc.includes("app.post('/api/whatsapp/connect', requireCompanionRole(COMPANION_ROUTE_PERMISSIONS.session_admin)"), 'connect must be admin-only');
    assert(botSrc.includes("app.get('/api/whatsapp/activity', requireCompanionRole(COMPANION_ROUTE_PERMISSIONS.activity_read)"), 'activity must be admin-only');
    assert(botSrc.includes("app.post('/api/whatsapp/send-invoice', requireCompanionRole(COMPANION_ROUTE_PERMISSIONS.messaging)"), 'send-invoice must use messaging role check');
    assert(botSrc.includes('COMPANION_ROUTE_PERMISSIONS.sync_delete.has('), 'sync delete_record must enforce admin role');
    assert(botSrc.includes('res.status(403)'), 'Must return HTTP 403 for insufficient role');
  });

  await test('5. Invoice sequence formatter does NOT truncate at 9999 -> 10000 boundary', () => {
    assert(migSrc.includes('when length(v_next::text) >= v_width then v_next::text') || migSrc.includes('when length(v_next::text) >= greatest(4, least(10, coalesce(p_pad, 4))) then v_next::text'), 'SQL next_invoice_number must bypass lpad when number exceeds min width');
    // Simulate SQL expression behavior across 1, 9999, 10000, 123456
    const fmt = (n, pad = 4, prefix = '') => {
      const s = String(n);
      const w = Math.max(4, Math.min(10, pad));
      return prefix + (s.length >= w ? s : s.padStart(w, '0'));
    };
    assert.strictEqual(fmt(1), '0001');
    assert.strictEqual(fmt(9999), '9999');
    assert.strictEqual(fmt(10000), '10000');
    assert.strictEqual(fmt(100000, 4, 'EST-'), 'EST-100000');
  });

  await test('6. Private MQTT validator requires TLS (mqtts/wss), explicit host allowlist, and credentials', () => {
    const start = botSrc.indexOf('function getAllowedMqttHosts()');
    const end = botSrc.indexOf('function publishSanitizedAck(');
    const makeValidator = (env) => {
      const ctx = { URL, process: { env } };
      vm.runInNewContext(botSrc.slice(start, end), ctx);
      return ctx.isPrivateMqttBrokerUrl;
    };
    assert.strictEqual(makeValidator({})('mqtts://mybroker.internal:8883'), false, 'Must fail closed without allowlist or creds');
    assert.strictEqual(makeValidator({ MQTT_ALLOWED_HOSTS: 'mybroker.internal', MQTT_USERNAME: 'u', MQTT_PASSWORD: 'p' })('mqtt://mybroker.internal:1883'), false, 'Must reject unencrypted mqtt://');
    assert.strictEqual(makeValidator({ MQTT_ALLOWED_HOSTS: 'mybroker.internal', MQTT_USERNAME: 'u', MQTT_PASSWORD: 'p' })('ws://mybroker.internal:8080/mqtt'), false, 'Must reject unencrypted ws://');
    assert.strictEqual(makeValidator({ MQTT_ALLOWED_HOSTS: 'mybroker.internal', MQTT_USERNAME: 'u', MQTT_PASSWORD: 'p' })('mqtts://evil.example:8883'), false, 'Must reject non-allowlisted host');
    assert.strictEqual(makeValidator({ MQTT_ALLOWED_HOSTS: 'mybroker.internal', MQTT_USERNAME: 'u', MQTT_PASSWORD: 'p' })('mqtts://mybroker.internal:8883'), true, 'Must accept TLS + allowlisted + authenticated broker');
    assert(botSrc.includes('mqttOpts.rejectUnauthorized = true;'), 'Must enforce TLS certificate verification');
  });

  console.log(`\nAudit v3 checks: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();

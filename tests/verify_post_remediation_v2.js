const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('PASS:', name);
    passed++;
  } catch (err) {
    console.error('FAIL:', name, '->', err.message);
    failed++;
  }
}

const botSrc = rd('whatsapp-bot.js');
const idxSrc = rd('index_v5.js');
const ctSrc = rd('customer-timeline.js');
const adapterSrc = rd('supabase-adapter.js');
const migSrc = rd('supabase_migrations/001_hardening_rls_transactions.sql');
const htmlSrc = rd('index.html');
const scenariosSrc = rd('test_scenarios.js');

test('1. Public MQTT command execution is disabled in whatsapp-bot.js & sanitized ACKs drop phone', () => {
  assert(botSrc.includes('isPrivateMqttBrokerUrl'), 'Must validate private broker URL');
  assert(botSrc.includes('ENABLE_PUBLIC_MQTT_HEARTBEAT'), 'Public MQTT must be opt-in only');
  assert(botSrc.includes('if (isPrivateBroker) {\n        mqttBridgeClient.subscribe(WA_COMMANDS_TOPIC') || botSrc.includes('if (isPrivateBroker) {\r\n        mqttBridgeClient.subscribe(WA_COMMANDS_TOPIC'), 'Only subscribe to commands on private broker');
  assert(botSrc.includes("safeTokenEquals(cmd?.authToken, COMPANION_API_TOKEN)"), 'Private MQTT commands must require constant-time authToken');
  assert(botSrc.includes('function publishSanitizedAck(commandId, deliveryStatus)'), 'Must use sanitized ACK helper');
  const ackBlock = botSrc.slice(botSrc.indexOf('function publishSanitizedAck'), botSrc.indexOf('function initMqttBridge')).replace(/\/\/.*$/gm, '');
  assert(!ackBlock.includes('phone'), 'ACK payload must never include customer phone number');
  assert(!ackBlock.includes('error'), 'ACK payload must never include raw internal error');
});

test('2. Dual-mode companion auth (Supabase JWT + active staff allowlist OR X-Companion-Token)', () => {
  assert(botSrc.includes('async function verifySupabaseStaffJwt'), 'Must verify Supabase JWT server-side');
  assert(botSrc.includes('/auth/v1/user'), 'Must verify JWT with Supabase Auth server');
  assert(botSrc.includes('/rest/v1/authorized_users'), 'Must verify active staff allowlist via RLS');
  assert(botSrc.includes('async function verifyCompanionRequest'), 'Must have unified dual-mode auth verifier');
  assert(botSrc.includes("app.get('/api/whatsapp/status', async (req, res)"), 'Status endpoint must verify caller asynchronously');
  assert(botSrc.includes('X-Companion-Token'), 'CORS must allow X-Companion-Token');
  assert(botSrc.includes('saveCompanionToken'), '/companion HTML must prompt for token instead of hardcoding secrets');
});

test('3. Frontend index_v5.js attaches companion auth headers & sends zero public MQTT commands', () => {
  assert(idxSrc.includes('window.getCompanionAuthHeaders = async function'), 'Frontend helper missing');
  assert(!idxSrc.includes("realtimeMeshClient.publish('aaryan_aqua_gst_billing_2026/whatsapp_commands'"), 'Must not publish commands over public MQTT');
  assert(!idxSrc.includes("new EventSource(getWhatsAppApiEndpoint('/api/whatsapp/events'))"), 'Unauthenticated WhatsApp EventSource must be removed');
  assert(!idxSrc.includes('localCompanionSource = new EventSource(endpoint)'), 'Unauthenticated sync EventSource must be removed');
  assert(!idxSrc.includes("headers: { 'Content-Type': 'application/json' },\n      body: JSON.stringify({ phone, text: testMsg })"), 'send-message must send auth headers');
  assert(!idxSrc.includes("fetch(getWhatsAppApiEndpoint('/api/whatsapp/disconnect'), { method: 'POST' })"), 'disconnect must send auth headers');
  assert(idxSrc.includes('window.persistPaymentWithRpcFallback'), 'Payment RPC fallback helper must exist');
  assert(idxSrc.includes('window.persistInvoiceAtomicOrUpsert'), 'Atomic invoice helper must exist');
  assert(idxSrc.includes('window.verifyInvoiceTokenSecure'), 'Token verification helper must exist');
  assert(ctSrc.includes('window.persistPaymentWithRpcFallback'), 'customer-timeline.js must wire payment RPC helper');
});

test('4. Supabase Migration 001 v2 fixes all 7 audit gaps', () => {
  assert(migSrc.includes("insert into public.invoice_sequences (series_key, last_number, updated_at)") && migSrc.includes('regexp_replace(invoice_no'), 'Sequence initialization from existing invoices required');
  assert(migSrc.includes("status text not null default 'IN_PROGRESS'") && migSrc.includes('for update;'), 'Race-free atomic idempotency reservation required');
  assert(migSrc.includes('revoke all on public.financial_audit_log from anon, authenticated;'), 'Direct authenticated INSERT on audit log must be revoked');
  assert(!migSrc.includes('create policy "Staff append own audit log"'), 'Staff direct audit insert policy must be removed');
  assert(migSrc.includes('revoke all on public.idempotency_keys from anon, authenticated;'), 'Direct authenticated INSERT on idempotency_keys must be revoked');
  assert(migSrc.includes('Staff update active invoices no soft delete') && migSrc.includes('with check (') && migSrc.includes('and is_deleted = false'), 'Soft-delete UPDATE RLS protection required');
  assert(migSrc.includes('create or replace function public.enforce_soft_delete_admin_only()'), 'Soft-delete defense-in-depth trigger required');
  assert(migSrc.includes('create or replace function public.create_invoice_atomic('), 'Atomic invoice-and-inventory RPC required');
  assert(migSrc.includes('from public.products where id = v_prod_id and is_deleted = false for update'), 'Stock decrement must lock product row FOR UPDATE');
  assert(migSrc.includes('verification_token = replace(pg_catalog.gen_random_uuid()::text'), 'Verification tokens must be backfilled with CSPRNG UUIDs');
});

test('5. SupabaseDB adapter exposes all 4 RPCs with rpcMissing-only detection', () => {
  assert(adapterSrc.includes('_isMissingRpcErr'), 'Adapter must distinguish PGRST202 missing RPC from real errors');
  assert(adapterSrc.includes('async nextInvoiceNumber('), 'nextInvoiceNumber wrapper missing');
  assert(adapterSrc.includes('async createInvoiceAtomic('), 'createInvoiceAtomic wrapper missing');
  assert(adapterSrc.includes('async recordInvoicePaymentAtomic('), 'recordInvoicePaymentAtomic wrapper missing');
  assert(adapterSrc.includes('async verifyInvoiceToken('), 'verifyInvoiceToken wrapper missing');
});

test('6. Template placeholders cleaned & test_scenarios.js enforces negative auth + exit code', () => {
  assert(!htmlSrc.includes('DEVI FISHERIES LIMITED'), 'Static DEVI FISHERIES LIMITED placeholders must be removed from index.html');
  assert(scenariosSrc.includes("assert(InvoiceUtils.validatePin('1234', {}) === false"), 'Hardcoded PIN 1234 test must expect rejection');
  assert(scenariosSrc.includes('assert(defaultPassResult.valid === false'), 'Hardcoded admin123 test must expect rejection');
  assert(scenariosSrc.includes('if (failed > 0) process.exit(1);'), 'test_scenarios.js must exit 1 on failure');
});

console.log(`\nPost-remediation v2 checks: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

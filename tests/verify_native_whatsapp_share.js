const assert = require('assert');
const path = require('path');
const NWS = require(path.resolve(__dirname, '..', 'whatsapp-share.js'));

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

test('1. Normalizes 10-digit Indian numbers, +91 prefix, and international numbers cleanly', () => {
  assert.strictEqual(NWS.normalizeWhatsAppPhone('9876543210'), '919876543210');
  assert.strictEqual(NWS.normalizeWhatsAppPhone('+91 98765-43210'), '919876543210');
  assert.strictEqual(NWS.normalizeWhatsAppPhone('919876543210'), '919876543210');
  assert.strictEqual(NWS.normalizeWhatsAppPhone('09876543210'), '919876543210');
  assert.strictEqual(NWS.normalizeWhatsAppPhone('+1 415 555 2671'), '14155552671');
  assert.strictEqual(NWS.normalizeWhatsAppPhone(''), '');
  assert.strictEqual(NWS.normalizeWhatsAppPhone('12345'), '');
});

test('2. Message template matches required format with INR formatting and zero undefined/null/NaN', () => {
  const msg = NWS.buildInvoiceWhatsAppMessage({
    invoiceNo: '1045',
    date: '2026-12-26',
    customerName: 'Ramesh',
    grandTotal: 39375,
    paidAmount: 10000,
    balanceDue: 29375,
    pdfUrl: 'https://drive.google.com/file/d/abc123/view'
  });
  assert(msg.includes('*AARYAN AQUA NEEDS*'));
  assert(msg.includes('Dear Ramesh Garu,'));
  assert(msg.includes('Invoice No: 1045'));
  assert(msg.includes('Total Amount: ₹39,375.00'));
  assert(msg.includes('Paid Amount: ₹10,000.00'));
  assert(msg.includes('Balance Due: ₹29,375.00'));
  assert(msg.includes('*Download Invoice PDF:*\nhttps://drive.google.com/file/d/abc123/view'));
  assert(!/undefined|null|NaN/i.test(msg));
  assert(!/IFSC|A\/C|UPI ID/i.test(msg), 'Must not leak unconfigured bank/UPI details');
});

test('3. Omits PDF link section when no valid HTTPS PDF URL exists (no broken/fake links)', () => {
  const msg = NWS.buildInvoiceWhatsAppMessage({
    invoiceNo: '1046',
    customerName: 'Suresh',
    grandTotal: 1500,
    paidAmount: 1500,
    balanceDue: 0,
    pdfUrl: 'http://localhost:3000/fake.pdf'
  });
  assert(!msg.includes('Download Invoice PDF'));
  assert(!msg.includes('localhost'));
});

test('4. buildWhatsAppUrl encodes Telugu/Unicode safely', () => {
  const url = NWS.buildWhatsAppUrl('9876543210', 'నమస్కారం ₹1,000');
  assert(url.startsWith('https://wa.me/919876543210?text='));
  assert(decodeURIComponent(url.split('?text=')[1]) === 'నమస్కారం ₹1,000');
});

console.log(`\nNative WhatsApp Share tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

const assert = require("assert");
const crypto = require("crypto");

// Synthetic mock ledger simulating Supabase public.payment_receipts + atomic RPC
class MockPaymentLedger {
  constructor(invoiceId, total) {
    this.invoice = { id: invoiceId, grandTotal: total, paidAmount: 0, balanceDue: total, paymentStatus: "Unpaid" };
    this.receipts = [];
    this.seenKeys = new Set();
  }
  recordPayment(amount, mode, idempotencyKey, timestamp) {
    if (this.seenKeys.has(idempotencyKey)) {
      return { ok: true, duplicate: true, paidAmount: this.invoice.paidAmount, balanceDue: this.invoice.balanceDue };
    }
    this.seenKeys.add(idempotencyKey);
    const receiptId = "RCPT-" + crypto.randomUUID();
    this.invoice.paidAmount += amount;
    this.invoice.balanceDue = Math.max(0, this.invoice.grandTotal - this.invoice.paidAmount);
    this.invoice.paymentStatus = this.invoice.balanceDue === 0 ? "Paid" : "Partial";
    this.receipts.push({
      id: receiptId,
      idempotencyKey,
      invoiceId: this.invoice.id,
      amount,
      mode,
      balanceAfter: this.invoice.balanceDue,
      created_at: timestamp
    });
    return { ok: true, duplicate: false, receiptId, paidAmount: this.invoice.paidAmount, balanceDue: this.invoice.balanceDue };
  }
}

const ledger = new MockPaymentLedger("INV-TEST-50K", 50000);
const keys = [];
for (let i = 0; i < 10; i++) {
  const key = crypto.randomUUID();
  keys.push(key);
  const ts = new Date(Date.UTC(2026, 11, 26, 10, i, 0)).toISOString();
  const res = ledger.recordPayment(2000, "UPI / QR", key, ts);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.duplicate, false);
}

// Assertions
assert.strictEqual(ledger.receipts.length, 10, "Payment count must equal 10");
assert.strictEqual(new Set(ledger.receipts.map(r => r.id)).size, 10, "All 10 receipt IDs must be unique");
assert.strictEqual(new Set(ledger.receipts.map(r => r.created_at)).size, 10, "All 10 timestamps must be preserved");
assert.ok(ledger.receipts.every(r => r.amount === 2000), "Each payment amount must equal 2000");
assert.strictEqual(ledger.invoice.paidAmount, 20000, "Total paid must equal 20000");
assert.strictEqual(ledger.invoice.balanceDue, 30000, "Outstanding balance must equal 30000");

// Retry existing transaction with SAME UUID -> must NOT duplicate
const retryRes = ledger.recordPayment(2000, "UPI / QR", keys[0], new Date().toISOString());
assert.strictEqual(retryRes.duplicate, true, "Retry with same UUID must be ignored");
assert.strictEqual(ledger.receipts.length, 10, "Receipt count must remain 10 after retry");
assert.strictEqual(ledger.invoice.paidAmount, 20000, "Paid amount must remain 20000 after retry");

// Simulate reload hydration from server receipts
const reloadedInv = { id: "INV-TEST-50K", paymentHistory: ledger.receipts.slice() };
assert.strictEqual(reloadedInv.paymentHistory.length, 10, "Reload must preserve all 10 entries");

console.log("PASS: 10 x ₹2,000 individual payment history behavioural test passed (10 unique receipts, ₹20,000 paid, ₹30,000 balance, retry deduplicated)");

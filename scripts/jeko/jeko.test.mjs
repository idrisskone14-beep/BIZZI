// Tests hors ligne de api/_lib/jeko.js (base et API Jèko simulees). Usage : node --test scripts/jeko/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  handleCheckout, handleStatus, handleWebhook, toAmountCents, fromCents, validReference, verifyJekoSignature,
} from "../../api/_lib/jeko.js";

const config = { apiKey: "k", apiKeyId: "kid", storeId: "59ae202a-f583-4a15-970f-9e99bd1e0baa", baseUrl: "https://api.jeko.test", appUrl: "https://zeyds.test" };
const REF = "BZ-EMP-20261128-PRO-4921-A1B2C";
const SECRET = "secret-webhook";
const sign = (raw) => createHmac("sha256", SECRET).update(raw).digest("hex");

function fakeDb(records = { [REF]: { amount: 15000 } }) {
  const state = { sessions: {}, transactions: {}, events: [], paid: [], failed: [] };
  return {
    state,
    async findRecord(kind, ref) { return records[ref] || null; },
    async getSession(ref) { return state.sessions[ref] || null; },
    async saveSession(row) {
      if (state.sessions[row.reference]?.status === "paid") return;
      state.sessions[row.reference] = { transaction_reference: row.reference, payment_type: row.kind, amount: row.amount, status: row.status, payment_url: row.paymentUrl, payload: row.payload };
    },
    async findSessionByJeko(id, jekoRef) {
      return Object.values(state.sessions).find((s) => s.payload.attempts.some((a) => a.id === id || a.jekoReference === jekoRef)) || null;
    },
    async getTransaction(ref) { return state.transactions[ref] || null; },
    async logEvent(row) { state.events.push(row); },
    async markFailed(ref, reason) { state.failed.push({ ref, reason }); },
    async markPaid(row) { state.transactions[row.reference] = { status: "paid" }; state.sessions[row.reference].status = "paid"; state.paid.push(row); },
  };
}

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const next = responses.shift();
    return new Response(JSON.stringify(next.body), { status: next.status || 200 });
  };
  fn.calls = calls;
  return fn;
}

test("conversions et references", () => {
  assert.equal(toAmountCents(15000), 1500000);
  assert.equal(toAmountCents(0), 0);
  assert.equal(fromCents(1500000), 15000);
  assert.equal(validReference(REF), REF);
  assert.equal(validReference("ab"), "");
  assert.equal(validReference("x'; drop table"), "");
});

test("signature : HMAC hex du corps brut, refus si alteree", () => {
  const raw = '{"a":1}';
  assert.equal(verifyJekoSignature(raw, sign(raw), SECRET), true);
  assert.equal(verifyJekoSignature(raw, sign(raw).toUpperCase(), SECRET), true);
  assert.equal(verifyJekoSignature('{"a":2}', sign(raw), SECRET), false);
  assert.equal(verifyJekoSignature(raw, "", SECRET), false);
  assert.equal(verifyJekoSignature(raw, sign(raw), ""), false);
});

test("checkout : montant lu en base, requete Jèko conforme, URL de retour", async () => {
  const db = fakeDb();
  const f = fakeFetch([{ body: { id: "pr-1", redirectUrl: "https://pay.jeko.africa/pay_request/pr/pr-1", status: "pending" } }]);
  const res = await handleCheckout({ kind: "job_offer", reference: REF, method: "wave", amount: 1 }, { config, db, fetch: f });
  assert.equal(res.status, 200);
  assert.equal(res.body.redirect_url, "https://pay.jeko.africa/pay_request/pr/pr-1");
  const sent = f.calls[0];
  assert.equal(sent.url, "https://api.jeko.test/partner_api/payment_requests");
  assert.equal(sent.init.headers["X-API-KEY"], "k");
  assert.equal(sent.init.headers["X-API-KEY-ID"], "kid");
  assert.equal(sent.body.amountCents, 1500000, "le montant du navigateur est ignore");
  assert.equal(sent.body.currency, "XOF");
  assert.equal(sent.body.reference, `${REF}-J1`);
  assert.equal(sent.body.paymentDetails.type, "redirect");
  assert.equal(sent.body.paymentDetails.data.paymentMethod, "wave");
  assert.match(sent.body.paymentDetails.data.successUrl, /^https:\/\/zeyds\.test\/index\.html\?jeko=succes&kind=job_offer&ref=BZ-EMP/);
  assert.equal(db.state.sessions[REF].status, "redirect_ready");

  // Nouvelle tentative : nouvelle reference Jèko (sinon 409).
  const f2 = fakeFetch([{ body: { id: "pr-2", redirectUrl: "https://pay.jeko.africa/pay_request/pr/pr-2" } }]);
  await handleCheckout({ kind: "job_offer", reference: REF, method: "orange" }, { config, db, fetch: f2 });
  assert.equal(f2.calls[0].body.reference, `${REF}-J2`);
  assert.equal(db.state.sessions[REF].payload.attempts.length, 2);
});

test("checkout : refus propres", async () => {
  const db = fakeDb();
  assert.equal((await handleCheckout({ kind: "job_offer", reference: REF, method: "wave" }, { config: null, db })).status, 503);
  assert.equal((await handleCheckout({ kind: "inconnu", reference: REF, method: "wave" }, { config, db })).status, 400);
  assert.equal((await handleCheckout({ kind: "job_offer", reference: REF, method: "paypal" }, { config, db })).status, 400);
  assert.equal((await handleCheckout({ kind: "job_offer", reference: "BZ-AUTRE-0000", method: "wave" }, { config, db })).status, 404);
  const f = fakeFetch([{ status: 400, body: { id: "monthly_collection_limit_exceeded", message: "Monthly collection limit exceeded" } }]);
  const res = await handleCheckout({ kind: "job_offer", reference: REF, method: "wave" }, { config, db, fetch: f });
  assert.equal(res.status, 502);
  assert.equal(res.body.error, "monthly_collection_limit_exceeded");
  assert.match(res.body.message, /paiement manuel/);
});

async function openedSession() {
  const db = fakeDb();
  const f = fakeFetch([{ body: { id: "pr-1", redirectUrl: "https://pay.jeko.africa/x" } }]);
  await handleCheckout({ kind: "job_offer", reference: REF, method: "wave" }, { config, db, fetch: f });
  return db;
}

const txn = (status = "success", amount = 1500000) => ({
  id: "txn_1", amount: { amount, currency: "XOF" }, fees: { amount: 100, currency: "XOF" }, status,
  counterpartIdentifier: "+2250701234567", paymentMethod: "wave", transactionType: "payment",
  executedAt: "2026-11-28 14:30:25", transactionDetails: { id: "pr-1", reference: `${REF}-J1` },
});

test("webhook : signature exigee, paiement enregistre une seule fois", async () => {
  const db = await openedSession();
  const raw = JSON.stringify(txn());
  const bad = await handleWebhook(raw, { signature: "00", event: "TRANSACTION_COMPLETED" }, { secret: SECRET, db });
  assert.equal(bad.status, 401);
  assert.equal(db.state.paid.length, 0);

  const ok = await handleWebhook(raw, { signature: sign(raw), event: "TRANSACTION_COMPLETED" }, { secret: SECRET, db });
  assert.equal(ok.status, 200);
  assert.equal(db.state.paid.length, 1);
  assert.equal(db.state.paid[0].amount, 15000);
  assert.equal(db.state.paid[0].amountOk, true);
  assert.equal(db.state.paid[0].kind, "job_offer");

  const again = await handleWebhook(raw, { signature: sign(raw), event: "TRANSACTION_COMPLETED" }, { secret: SECRET, db });
  assert.equal(again.body.duplicate, true);
  assert.equal(db.state.paid.length, 1);
});

test("webhook : montant insuffisant signale, autres evenements ignores", async () => {
  const db = await openedSession();
  const raw = JSON.stringify(txn("success", 100000));
  await handleWebhook(raw, { signature: sign(raw), event: "TRANSACTION_COMPLETED" }, { secret: SECRET, db });
  assert.equal(db.state.paid[0].amountOk, false);

  const transfer = JSON.stringify({ ...txn(), transactionType: "transfer" });
  const r = await handleWebhook(transfer, { signature: sign(transfer), event: "TRANSACTION_COMPLETED" }, { secret: SECRET, db });
  assert.equal(r.body.ignored, "TRANSACTION_COMPLETED");
  const escrow = JSON.stringify({ event: "ESCROW_HELD" });
  assert.equal((await handleWebhook(escrow, { signature: sign(escrow), event: "ESCROW_HELD" }, { secret: SECRET, db })).body.ignored, "ESCROW_HELD");
});

test("statut : interroge Jèko quand le webhook manque (succes puis echec)", async () => {
  let db = await openedSession();
  let f = fakeFetch([{ body: { id: "pr-1", status: "success", paymentMethod: "wave", transaction: txn() } }]);
  let res = await handleStatus(REF, { config, db, fetch: f });
  assert.equal(res.body.status, "paid");
  assert.equal(f.calls[0].url, "https://api.jeko.test/partner_api/payment_requests/pr-1");
  assert.equal(db.state.paid.length, 1);
  res = await handleStatus(REF, { config, db, fetch: fakeFetch([]) });
  assert.equal(res.body.status, "paid", "pas de nouvel appel Jèko une fois paye");

  db = await openedSession();
  f = fakeFetch([{ body: { id: "pr-1", status: "error", errorReason: "Insufficient balance" } }]);
  res = await handleStatus(REF, { config, db, fetch: f });
  assert.equal(res.body.status, "failed");
  assert.equal(db.state.failed[0].reason, "Insufficient balance");

  assert.equal((await handleStatus("BZ-INCONNUE-1", { config, db, fetch: fakeFetch([]) })).status, 404);
});

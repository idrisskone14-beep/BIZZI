// Paiements Jèko (Partner API, mode redirect) pour les dossiers Zeyds deja enregistres en base.
// Doc : https://docs.jeko.africa (checkout, webhooks). Guide Zeyds : docs/guide-paiement-jeko-zeyds.md
//
// Principe : le client cree son dossier (forfait, offre, evenement, livraison) avec une reference
// Zeyds, puis /api/jeko-checkout lit le MONTANT EN BASE (jamais celui du navigateur) et ouvre une
// demande de paiement Jèko. Le webhook signe (ou /api/jeko-status) enregistre le paiement comme
// "paye et verifie Jèko" ; l'activation reste une decision de l'admin, comme pour un paiement manuel.
//
// Variables Vercel : JEKO_API_KEY, JEKO_API_KEY_ID, JEKO_STORE_ID, JEKO_WEBHOOK_SECRET,
// JEKO_API_URL (defaut https://api.jeko.africa), APP_URL (defaut : domaine de la requete).
// Ne journalise jamais les cles ni le secret.
import { createHmac, timingSafeEqual } from "node:crypto";

export const JEKO_METHODS = ["wave", "orange", "mtn", "moov", "djamo"];

// Type de paiement Zeyds -> table du dossier. Le meme nom sert de payment_type dans
// payment_transactions / payment_checkout_sessions / payment_webhook_events.
export const PAYMENT_KINDS = {
  provider_subscription: { table: "payments", label: "Forfait prestataire" },
  job_offer: { table: "job_offers", label: "Offre d'emploi" },
  event_promotion: { table: "event_promotions", label: "Promotion d'evenement" },
  delivery: { table: "delivery_requests", label: "Livraison" },
};

export function jekoConfig(env = process.env) {
  const apiKey = String(env.JEKO_API_KEY || "").trim();
  const apiKeyId = String(env.JEKO_API_KEY_ID || "").trim();
  const storeId = String(env.JEKO_STORE_ID || "").trim();
  if (!apiKey || !apiKeyId || !storeId) return null;
  return {
    apiKey,
    apiKeyId,
    storeId,
    webhookSecret: String(env.JEKO_WEBHOOK_SECRET || "").trim(),
    baseUrl: String(env.JEKO_API_URL || "https://api.jeko.africa").trim().replace(/\/+$/, ""),
    appUrl: String(env.APP_URL || "").trim().replace(/\/+$/, ""),
  };
}

export function jekoWebhookSecret(env = process.env) {
  return String(env.JEKO_WEBHOOK_SECRET || "").trim();
}

function clean(value, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Reference Zeyds acceptable (celles de l'app : BZ-EMP-..., BZ-EVT-..., BZ-LIV-..., BZ-PAY-...). */
export function validReference(value) {
  const ref = clean(value, 120);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{4,89}$/.test(ref) ? ref : "";
}

/** FCFA entiers -> amountCents Jèko (1 XOF = 100 centimes, multiple de 100, minimum 100). */
export function toAmountCents(amountFcfa) {
  const value = Math.round(Number(amountFcfa));
  return Number.isFinite(value) && value >= 1 ? value * 100 : 0;
}

/** Montant Jèko (centimes) -> FCFA. */
export function fromCents(cents) {
  const value = Number(cents);
  return Number.isFinite(value) ? Math.round(value / 100) : 0;
}

/** Signature Jèko : HMAC-SHA256 du corps brut, hexadecimal minuscule, compare en temps constant. */
export function verifyJekoSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody, "utf8").digest("hex"), "utf8");
  const given = Buffer.from(String(signature).trim().toLowerCase(), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(response) {
  const raw = await response.text().catch(() => "");
  try { return JSON.parse(raw); } catch { return { message: raw.slice(0, 300) }; }
}

function jekoHeaders(config) {
  return { "X-API-KEY": config.apiKey, "X-API-KEY-ID": config.apiKeyId, "Content-Type": "application/json" };
}

export async function createJekoPaymentRequest(config, body, fetchImpl = fetch) {
  const response = await fetchImpl(`${config.baseUrl}/partner_api/payment_requests`, {
    method: "POST",
    headers: jekoHeaders(config),
    body: JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, data: await readJson(response) };
}

export async function getJekoPaymentRequest(config, id, fetchImpl = fetch) {
  const response = await fetchImpl(`${config.baseUrl}/partner_api/payment_requests/${encodeURIComponent(id)}`, {
    headers: jekoHeaders(config),
  });
  return { ok: response.ok, status: response.status, data: await readJson(response) };
}

// Messages clients pour les erreurs Jèko documentees (pages failure-reasons).
const JEKO_ERRORS = {
  monthly_collection_limit_exceeded: "Le paiement en ligne est momentanément indisponible (plafond atteint). Utilisez le paiement manuel.",
  operating_balance_limit_exceeded: "Le paiement en ligne est momentanément indisponible (plafond atteint). Utilisez le paiement manuel.",
  payment_request_exists_with_reference: "Une demande de paiement existe déjà pour ce dossier. Réessayez dans un instant.",
  validation_error: "Le paiement n'a pas pu être préparé (données refusées par Jèko).",
  unauthorized: "Paiement en ligne mal configuré. Utilisez le paiement manuel.",
  business_not_enabled_for_api_access: "Paiement en ligne pas encore activé. Utilisez le paiement manuel.",
  store_not_found: "Paiement en ligne mal configuré. Utilisez le paiement manuel.",
  unsupported_payment_method: "Ce moyen de paiement n'est pas disponible. Choisissez-en un autre.",
};

export function jekoErrorMessage(data, status) {
  const id = clean(data?.id, 80);
  return JEKO_ERRORS[id] || (status >= 500 ? "Jèko ne répond pas pour le moment. Réessayez ou utilisez le paiement manuel." : "Le paiement en ligne n'a pas pu être lancé. Utilisez le paiement manuel.");
}

function returnUrl(base, outcome, kind, reference) {
  const params = new URLSearchParams({ jeko: outcome, kind, ref: reference });
  return `${base}/index.html?${params.toString()}`;
}

/**
 * POST /api/jeko-checkout { kind, reference, method }
 * deps : { config, fetch, db: { findRecord(kind, ref), getSession(ref), saveSession(row) } }
 */
export async function handleCheckout(body, deps, requestOrigin = "") {
  const { config, db } = deps;
  if (!config) return { status: 503, body: { ok: false, error: "jeko_not_configured", message: "Paiement en ligne pas encore activé. Utilisez le paiement manuel." } };
  const kind = clean(body?.kind, 40);
  const reference = validReference(body?.reference);
  const method = clean(body?.method, 20).toLowerCase();
  if (!PAYMENT_KINDS[kind]) return { status: 400, body: { ok: false, error: "invalid_kind" } };
  if (!reference) return { status: 400, body: { ok: false, error: "invalid_reference" } };
  if (!JEKO_METHODS.includes(method)) return { status: 400, body: { ok: false, error: "invalid_method" } };

  const record = await db.findRecord(kind, reference);
  if (!record) return { status: 404, body: { ok: false, error: "record_not_found", message: "Dossier introuvable ou déjà réglé. Rechargez la page puis réessayez." } };
  const amount = Math.round(Number(record.amount || 0));
  const amountCents = toAmountCents(amount);
  if (!amountCents) return { status: 400, body: { ok: false, error: "nothing_to_pay", message: "Ce dossier n'a rien à payer." } };

  const session = await db.getSession(reference);
  if (session?.status === "paid") {
    return { status: 409, body: { ok: false, error: "already_paid", message: "Ce dossier est déjà payé via Jèko." } };
  }
  const attempts = Array.isArray(session?.payload?.attempts) ? session.payload.attempts : [];
  // Jèko refuse deux demandes avec la meme reference (409) : une tentative = un suffixe.
  const jekoReference = `${reference}-J${attempts.length + 1}`.slice(0, 100);
  const base = config.appUrl || requestOrigin;
  if (!/^https:\/\//.test(base)) return { status: 500, body: { ok: false, error: "missing_app_url" } };

  const request = {
    storeId: config.storeId,
    amountCents,
    currency: "XOF",
    reference: jekoReference,
    paymentDetails: {
      type: "redirect",
      data: {
        paymentMethod: method,
        successUrl: returnUrl(base, "succes", kind, reference),
        errorUrl: returnUrl(base, "echec", kind, reference),
      },
    },
  };
  const result = await createJekoPaymentRequest(config, request, deps.fetch);
  const now = new Date().toISOString();
  if (!result.ok || !result.data?.redirectUrl || !result.data?.id) {
    await db.saveSession({
      reference, kind, amount, status: "failed", paymentUrl: session?.payment_url || null,
      payload: { ...(session?.payload || {}), source: "jeko", attempts },
      response: { status: result.status, id: clean(result.data?.id, 80), message: clean(result.data?.message, 300) },
    });
    return { status: 502, body: { ok: false, error: clean(result.data?.id, 80) || "jeko_error", message: jekoErrorMessage(result.data, result.status) } };
  }
  attempts.push({ id: result.data.id, jekoReference, method, amountCents, createdAt: now });
  await db.saveSession({
    reference, kind, amount, status: "redirect_ready", paymentUrl: result.data.redirectUrl,
    payload: { ...(session?.payload || {}), source: "jeko", attempts: attempts.slice(-20) },
    response: result.data,
  });
  return { status: 200, body: { ok: true, reference, redirect_url: result.data.redirectUrl, payment_request_id: result.data.id } };
}

/**
 * Enregistre un paiement Jèko reussi (idempotent). Ne valide PAS le dossier : il reste "pending"
 * pour l'admin, avec paid_at renseigne et une ligne payment_transactions status = "paid".
 */
export async function recordJekoSuccess(db, session, txn) {
  const amountFcfa = fromCents(txn?.amount?.amount);
  const expected = Math.round(Number(session.amount || 0));
  const amountOk = amountFcfa >= expected;
  const method = clean(txn?.paymentMethod, 20) || "jeko";
  const already = await db.getTransaction(session.transaction_reference);
  if (already?.status === "paid") return { duplicate: true, reference: session.transaction_reference };
  await db.markPaid({
    reference: session.transaction_reference,
    kind: session.payment_type,
    amount: amountFcfa,
    expectedAmount: expected,
    amountOk,
    method,
    phone: clean(txn?.counterpartIdentifier, 40),
    executedAt: clean(txn?.executedAt, 40),
    transaction: txn,
  });
  return { duplicate: false, reference: session.transaction_reference, amountOk };
}

/**
 * POST /api/jeko-webhook (Jèko) : signature verifiee sur le corps brut avant toute lecture.
 * deps : { secret, db: { findSessionByJeko(id, jekoRef), getTransaction(ref), markPaid(row), logEvent(row) } }
 */
export async function handleWebhook(rawBody, headers, deps) {
  if (!deps.secret) return { status: 503, body: { ok: false, error: "webhook_not_configured" } };
  if (!verifyJekoSignature(rawBody, headers.signature, deps.secret)) {
    return { status: 401, body: { ok: false, error: "invalid_signature" } };
  }
  let payload;
  try { payload = JSON.parse(rawBody); } catch { return { status: 400, body: { ok: false, error: "invalid_json" } }; }
  const event = clean(headers.event, 60) || "TRANSACTION_COMPLETED";
  // Seuls les encaissements reussis nous concernent ; le reste est accuse sans traitement.
  if (event !== "TRANSACTION_COMPLETED" || payload?.transactionType !== "payment") {
    return { status: 200, body: { ok: true, ignored: event } };
  }
  const details = payload.transactionDetails || {};
  const session = await deps.db.findSessionByJeko(clean(details.id, 80), clean(details.reference, 120));
  await deps.db.logEvent({
    reference: session?.transaction_reference || clean(details.reference, 120) || clean(payload.id, 80) || "inconnue",
    kind: session?.payment_type || "inconnu",
    status: clean(payload.status, 20),
    amount: fromCents(payload.amount?.amount),
    payload,
  });
  if (!session) return { status: 200, body: { ok: true, ignored: "unknown_reference" } };
  if (payload.status !== "success") return { status: 200, body: { ok: true, status: payload.status } };
  const result = await recordJekoSuccess(deps.db, session, payload);
  return { status: 200, body: { ok: true, ...result } };
}

/**
 * GET /api/jeko-status?ref=... : statut pour la page de retour ; interroge Jèko si le webhook
 * n'est pas encore arrive (un echec n'envoie aucun webhook). Ne renvoie aucune donnee personnelle.
 */
export async function handleStatus(reference, deps) {
  const ref = validReference(reference);
  if (!ref) return { status: 400, body: { ok: false, error: "invalid_reference" } };
  const session = await deps.db.getSession(ref);
  if (!session || session.payload?.source !== "jeko") return { status: 404, body: { ok: false, error: "unknown_reference" } };
  const done = await deps.db.getTransaction(ref);
  if (done?.status === "paid" || session.status === "paid") return { status: 200, body: { ok: true, status: "paid", kind: session.payment_type } };
  const last = (session.payload?.attempts || []).at(-1);
  if (!deps.config || !last?.id) return { status: 200, body: { ok: true, status: "pending", kind: session.payment_type } };
  const result = await getJekoPaymentRequest(deps.config, last.id, deps.fetch);
  if (!result.ok) return { status: 200, body: { ok: true, status: "pending", kind: session.payment_type } };
  const jekoStatus = clean(result.data?.status, 20);
  if (jekoStatus === "success" && result.data?.transaction) {
    await recordJekoSuccess(deps.db, session, { ...result.data.transaction, paymentMethod: result.data.paymentMethod });
    return { status: 200, body: { ok: true, status: "paid", kind: session.payment_type } };
  }
  if (jekoStatus === "error") {
    await deps.db.markFailed(ref, clean(result.data?.errorReason, 200));
    return { status: 200, body: { ok: true, status: "failed", kind: session.payment_type, reason: clean(result.data?.errorReason, 200) || null } };
  }
  return { status: 200, body: { ok: true, status: "pending", kind: session.payment_type } };
}

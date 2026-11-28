// Acces Neon pour les paiements Jèko (tables existantes : payment_checkout_sessions,
// payment_transactions, payment_webhook_events + tables des dossiers). Aucune migration requise.
import { sql } from "./http.js";

const NOTE = (method, amount) => `Payé et vérifié via Jèko (${method}, ${amount} FCFA).`;

export const jekoDb = {
  /** Dossier encore a payer, par reference Zeyds. Le montant vient d'ici, pas du navigateur. */
  async findRecord(kind, reference) {
    const db = sql();
    let rows = [];
    if (kind === "provider_subscription") {
      rows = await db`select amount from public.payments
        where transaction_reference = ${reference} and status = 'pending' order by created_at desc limit 1`;
    } else if (kind === "job_offer") {
      rows = await db`select amount from public.job_offers
        where transaction_reference = ${reference} and payment_status = 'pending' order by created_at desc limit 1`;
    } else if (kind === "event_promotion") {
      rows = await db`select amount from public.event_promotions
        where transaction_reference = ${reference} and payment_status = 'pending' order by created_at desc limit 1`;
    } else if (kind === "delivery") {
      // Les livraisons sont validees automatiquement a l'insertion (payment_status = approved)
      // sans encaissement reel : on accepte donc aussi approved, mais jamais les especes.
      rows = await db`select amount from public.delivery_requests
        where transaction_reference = ${reference} and payment_status in ('pending', 'unpaid', 'approved')
          and coalesce(payment_method, '') <> 'cash' and status not in ('cancelled', 'canceled')
        order by created_at desc limit 1`;
    }
    return rows[0] || null;
  },

  async getSession(reference) {
    const rows = await sql()`select transaction_reference, payment_type, amount, status, payment_url, payload
      from public.payment_checkout_sessions where transaction_reference = ${reference} limit 1`;
    return rows[0] || null;
  },

  async saveSession({ reference, kind, amount, status, paymentUrl, payload, response }) {
    await sql()`insert into public.payment_checkout_sessions
        (transaction_reference, payment_type, amount, currency, status, payment_url, payload, aggregator_response, updated_at)
      values (${reference}, ${kind}, ${amount}, 'FCFA', ${status}, ${paymentUrl}, ${JSON.stringify(payload)}::jsonb,
        ${JSON.stringify(response || {})}::jsonb, now())
      on conflict (transaction_reference) do update set payment_type = excluded.payment_type,
        amount = excluded.amount, status = excluded.status, payment_url = excluded.payment_url,
        payload = excluded.payload, aggregator_response = excluded.aggregator_response, updated_at = now()
      where public.payment_checkout_sessions.status <> 'paid'`;
  },

  /** Retrouve le dossier depuis l'ID de la demande Jèko (transactionDetails.id) ou sa reference. */
  async findSessionByJeko(id, jekoReference) {
    const db = sql();
    if (id) {
      const rows = await db`select transaction_reference, payment_type, amount, status, payload
        from public.payment_checkout_sessions
        where payload @> ${JSON.stringify({ attempts: [{ id }] })}::jsonb limit 1`;
      if (rows[0]) return rows[0];
    }
    if (jekoReference) {
      const rows = await db`select transaction_reference, payment_type, amount, status, payload
        from public.payment_checkout_sessions
        where payload @> ${JSON.stringify({ attempts: [{ jekoReference }] })}::jsonb limit 1`;
      if (rows[0]) return rows[0];
    }
    return null;
  },

  async getTransaction(reference) {
    const rows = await sql()`select status from public.payment_transactions where transaction_reference = ${reference} limit 1`;
    return rows[0] || null;
  },

  async logEvent({ reference, kind, status, amount, payload }) {
    await sql()`insert into public.payment_webhook_events (provider_name, payment_type, transaction_reference, normalized_status, amount, payload)
      values ('jeko', ${kind}, ${reference}, ${status || "inconnu"}, ${amount || 0}, ${JSON.stringify(payload)}::jsonb)`;
  },

  async markFailed(reference, reason) {
    await sql()`update public.payment_checkout_sessions
      set status = 'failed', payload = payload || ${JSON.stringify({ lastError: reason || "error" })}::jsonb, updated_at = now()
      where transaction_reference = ${reference} and status <> 'paid'`;
  },

  /**
   * Paiement confirme : trace "paid" + paid_at sur le dossier. Le statut du dossier ne change pas :
   * l'admin valide (activation du forfait, publication de l'offre ou de l'evenement, livraison).
   */
  async markPaid({ reference, kind, amount, expectedAmount, amountOk, method, phone, executedAt, transaction }) {
    const db = sql();
    const raw = JSON.stringify({ source: "jeko", expectedAmount, amountOk, executedAt, transaction });
    const inserted = await db`insert into public.payment_transactions
        (payment_type, transaction_reference, status, amount, method, provider_phone, raw_payload, updated_at)
      values (${kind}, ${reference}, 'paid', ${amount}, ${`jeko_${method}`}, ${phone || null}, ${raw}::jsonb, now())
      on conflict (transaction_reference) do update set status = 'paid', amount = excluded.amount,
        method = excluded.method, provider_phone = excluded.provider_phone, raw_payload = excluded.raw_payload, updated_at = now()
      where public.payment_transactions.status <> 'paid'
      returning id`;
    if (!inserted.length) return; // deja enregistre par un appel concurrent
    await db`update public.payment_checkout_sessions set status = 'paid', updated_at = now()
      where transaction_reference = ${reference}`;
    const note = amountOk ? NOTE(method, amount) : `${NOTE(method, amount)} ATTENTION : montant attendu ${expectedAmount} FCFA.`;
    if (kind === "provider_subscription") {
      await db`update public.payments set paid_at = now(),
          admin_note = ${note} || coalesce(' ' || nullif(admin_note, ''), ''), updated_at = now()
        where transaction_reference = ${reference} and status = 'pending'`;
    } else if (kind === "job_offer") {
      await db`update public.job_offers set paid_at = now(), updated_at = now()
        where transaction_reference = ${reference} and payment_status = 'pending'`;
    } else if (kind === "event_promotion") {
      await db`update public.event_promotions set paid_at = now(),
          admin_note = ${note} || coalesce(' ' || nullif(admin_note, ''), ''), updated_at = now()
        where transaction_reference = ${reference} and payment_status = 'pending'`;
    } else if (kind === "delivery") {
      await db`update public.delivery_requests set paid_at = now(), updated_at = now()
        where transaction_reference = ${reference} and payment_status in ('pending', 'unpaid', 'approved')`;
    }
  },
};

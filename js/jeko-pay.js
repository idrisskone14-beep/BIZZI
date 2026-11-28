// Paiement en ligne Jèko (Wave, Orange Money, MTN, Moov, Djamo) pour un dossier Zeyds deja envoye.
// ZeydsJeko.offer({ kind, reference, amount, label, method }) ouvre le choix de l'operateur, puis
// redirige vers la page de paiement Jèko. Au retour (?jeko=succes|echec&ref=...), le statut est
// verifie aupres du serveur (/api/jeko-status). Le paiement manuel reste toujours possible.
// Serveur : api/jeko-checkout.js, api/jeko-status.js, api/jeko-webhook.js.
(function () {
  "use strict";

  const OPERATORS = [
    { id: "wave", label: "Wave" },
    { id: "orange", label: "Orange Money" },
    { id: "mtn", label: "MTN MoMo" },
    { id: "moov", label: "Moov Money" },
    { id: "djamo", label: "Djamo" },
  ];
  // Libelles des moyens de paiement de l'app -> operateur Jèko.
  const FROM_APP_METHOD = { wave: "wave", "orange money": "orange", orange_money: "orange", "mtn money": "mtn", mtn_money: "mtn", mtn: "mtn", "moov money": "moov", moov: "moov", djamo: "djamo" };

  function cfg() {
    return globalThis.BizziConfig?.payments?.jeko || {};
  }

  function endpoint(name, fallback) {
    return cfg()[name] || fallback;
  }

  let availability = null;
  /** Vrai quand le serveur a ses cles Jèko (une seule question par page). */
  function available() {
    if (cfg().enabled === false) return Promise.resolve(false);
    if (location.protocol !== "https:" && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return Promise.resolve(false);
    availability ||= fetch(endpoint("statusEndpoint", "/api/jeko-status"), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => Boolean(data?.configured))
      .catch(() => false);
    return availability;
  }

  function formatFcfa(amount) {
    const value = Number(amount || 0);
    return value > 0 ? `${value.toLocaleString("fr-FR")} FCFA` : "";
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) if (child) node.append(child);
    return node;
  }

  let overlay = null;
  let lastFocus = null;

  function close() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.removeEventListener("keydown", onKey);
    lastFocus?.focus?.();
  }

  function onKey(event) {
    if (event.key === "Escape") close();
  }

  function openDialog(title, body) {
    close();
    lastFocus = document.activeElement;
    const titleId = "jekoDialogTitle";
    overlay = el("div", { class: "cash-dialog-overlay jeko-overlay", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, onclick: (e) => { if (e.target === overlay) close(); } }, [
      el("div", { class: "cash-dialog jeko-dialog" }, [
        el("div", { class: "cash-dialog-head" }, [
          el("h3", { id: titleId, text: title }),
          el("button", { class: "cash-dialog-close", type: "button", "aria-label": "Fermer", text: "×", onclick: close }),
        ]),
        el("div", { class: "cash-dialog-body" }, body),
      ]),
    ]);
    document.body.append(overlay);
    document.addEventListener("keydown", onKey);
    (overlay.querySelector(".jeko-operator.is-preferred") || overlay.querySelector(".cash-dialog-body button") || overlay.querySelector("button"))?.focus();
  }

  async function startCheckout({ kind, reference }, method, status, buttons) {
    buttons.forEach((b) => { b.disabled = true; });
    status.className = "jeko-status";
    status.textContent = "Ouverture du paiement sécurisé Jèko…";
    try {
      const response = await fetch(endpoint("checkoutEndpoint", "/api/jeko-checkout"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, reference, method }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.redirect_url) throw new Error(data.message || "Le paiement en ligne n'a pas pu être lancé. Utilisez le paiement manuel.");
      try { sessionStorage.setItem("zeyds-jeko-pending", JSON.stringify({ kind, reference, at: Date.now() })); } catch { /* stockage indisponible */ }
      location.assign(data.redirect_url);
    } catch (error) {
      status.className = "jeko-status is-error";
      status.textContent = error.message;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  /** Propose de payer en ligne un dossier deja enregistre en base. */
  async function offer(item = {}) {
    if (!item.kind || !item.reference) return false;
    if (!(await available())) return false;
    const preferred = FROM_APP_METHOD[String(item.method || "").trim().toLowerCase()] || "";
    const status = el("p", { class: "jeko-status", role: "status" });
    const buttons = OPERATORS.map((op) => el("button", {
      type: "button",
      class: `jeko-operator${op.id === preferred ? " is-preferred" : ""}`,
      "data-jeko-method": op.id,
      text: op.label,
      onclick: () => startCheckout(item, op.id, status, buttons),
    }));
    const amount = formatFcfa(item.amount);
    openDialog("Payer en ligne avec Jèko", [
      el("p", { class: "jeko-lead", text: `${item.label || "Votre dossier"}${amount ? ` : ${amount}` : ""}. Payez maintenant depuis votre téléphone, la confirmation est automatique.` }),
      el("p", { class: "jeko-ref", text: `Référence Zeyds : ${item.reference}` }),
      el("div", { class: "jeko-operators", role: "group", "aria-label": "Moyen de paiement" }, buttons),
      status,
      el("button", { type: "button", class: "jeko-later", text: "Payer plus tard ou manuellement", onclick: close }),
      el("p", { class: "jeko-note", text: "Paiement sécurisé par Jèko. Vous serez redirigé vers votre application Mobile Money, puis ramené sur Zeyds. Un admin Zeyds valide ensuite votre dossier." }),
    ]);
    return true;
  }

  async function fetchStatus(reference) {
    const url = `${endpoint("statusEndpoint", "/api/jeko-status")}?ref=${encodeURIComponent(reference)}`;
    const response = await fetch(url, { cache: "no-store" });
    return response.json().catch(() => ({}));
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Retour depuis Jèko : verifie le paiement (le webhook peut arriver quelques secondes apres). */
  async function handleReturn() {
    const params = new URLSearchParams(location.search);
    const outcome = params.get("jeko");
    const reference = params.get("ref") || "";
    const kind = params.get("kind") || "";
    if (!outcome || !reference) return;
    params.delete("jeko"); params.delete("ref"); params.delete("kind");
    const query = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    try { sessionStorage.removeItem("zeyds-jeko-pending"); } catch { /* stockage indisponible */ }

    const message = el("p", { class: "jeko-lead", role: "status", text: "Vérification de votre paiement auprès de Jèko…" });
    const actions = el("div", { class: "jeko-actions" });
    openDialog("Paiement Jèko", [message, el("p", { class: "jeko-ref", text: `Référence Zeyds : ${reference}` }), actions]);

    let result = {};
    const tries = outcome === "succes" ? 6 : 2;
    for (let i = 0; i < tries; i += 1) {
      result = await fetchStatus(reference).catch(() => ({}));
      if (result.status === "paid" || result.status === "failed") break;
      await wait(4000);
    }
    if (!overlay) return;
    if (result.status === "paid") {
      message.className = "jeko-lead is-success";
      message.textContent = "Paiement reçu et vérifié. Votre dossier est transmis à l'équipe Zeyds pour validation.";
      actions.append(el("button", { type: "button", class: "primary", text: "Continuer", onclick: close }));
    } else if (result.status === "failed" || outcome === "echec") {
      message.className = "jeko-lead is-error";
      message.textContent = "Le paiement n'a pas abouti. Aucun montant n'a été validé. Vous pouvez réessayer ou payer manuellement.";
      if (kind) actions.append(el("button", { type: "button", class: "primary", text: "Réessayer", onclick: () => offer({ kind, reference }) }));
      actions.append(el("button", { type: "button", class: "jeko-later", text: "Fermer", onclick: close }));
    } else {
      message.textContent = "Paiement en cours de confirmation. Si vous avez validé sur votre téléphone, il sera enregistré automatiquement dans quelques minutes.";
      actions.append(el("button", { type: "button", class: "primary", text: "Compris", onclick: close }));
    }
  }

  globalThis.ZeydsJeko = Object.freeze({ available, offer, handleReturn });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", handleReturn, { once: true });
  else handleReturn();
})();

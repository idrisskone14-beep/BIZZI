/* Zeyds - Confirmation d'un numero de telephone sur l'appareil (migration SQL 124).
 *
 * Le serveur n'ouvre les donnees d'un numero (Zeyds Cash, favoris, contacts, demandes recues par un
 * prestataire) que sur un appareil confirme. Un numero neuf est confirme tout de suite. Un numero qui
 * a deja des donnees doit etre confirme :
 * - par un code recu par SMS (BizziConfig.notifications.phoneOtpEnabled, fonction /api/phone-otp) ;
 * - sinon, ou si le SMS n'arrive pas, par l'equipe Zeyds : la personne envoie un code par WhatsApp.
 */
(function () {
  "use strict";

  const otpEnabled = () => Boolean(globalThis.BizziConfig?.notifications?.phoneOtpEnabled);
  const OTP_PENDING_MESSAGE = "Confirmez votre numéro avec le code reçu par SMS pour continuer.";
  const PENDING_MESSAGE = "Ce numéro a déjà un compte. Envoyez-nous le code affiché par WhatsApp pour l’activer sur ce téléphone.";
  const PENDING_RETRY_MS = 60 * 1000;
  const PHONE_ARGS = ["p_requester_phone", "p_solver_phone", "p_opened_by_phone", "p_reviewer_phone", "p_provider_phone", "provider_phone", "p_user_phone", "p_phone"];
  // Fonctions publiques qui recoivent un numero sans ouvrir de donnees privees.
  const PUBLIC_RPC = new Set(["phone_claim", "bizzi_find_provider_exact", "bizzi_submit_review"]);
  // Fonctions appelees en arriere-plan : pas de bandeau si le numero est en attente.
  const QUIET_RPC = /^(favorite_|contact_log_)/;

  const claims = new Map();
  const dismissed = new Set();

  const digits = (phone) => String(phone || "").replace(/\D/g, "");

  async function requestClaim(phone) {
    const neon = globalThis.ZeydsNeon;
    const response = await fetch(neon.restUrl("rpc/phone_claim"), {
      method: "POST",
      headers: await neon.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ p_phone: phone }),
    });
    // Base pas encore mise a jour : l'application continue comme avant.
    if (response.status === 404) return { status: "approved", code: "" };
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.message || "Vérification du numéro impossible. Réessayez.");
    return { status: data?.status === "approved" ? "approved" : "pending", code: String(data?.code || "") };
  }

  /** Demande (une fois par visite) si cet appareil est confirme pour ce numero. */
  function claim(phone) {
    if (!globalThis.ZeydsNeon?.enabled?.() || !digits(phone)) return Promise.resolve({ status: "approved", code: "" });
    const key = digits(phone);
    const known = claims.get(key);
    if (known && (known.status !== "pending" || Date.now() - known.at < PENDING_RETRY_MS)) return known.promise;
    const entry = { status: "", at: Date.now() };
    entry.promise = requestClaim(phone)
      .then((result) => {
        entry.status = result.status;
        if (result.status === "approved") hideNotice(key);
        return result;
      })
      .catch((error) => {
        claims.delete(key);
        throw error;
      });
    claims.set(key, entry);
    return entry.promise;
  }

  function hideNotice(key) {
    const notice = document.querySelector("#phoneAccessNotice");
    if (notice?.dataset.phone === key) notice.remove();
  }

  function whatsappUrl(phone, code) {
    const support = digits(globalThis.BizziConfig?.official?.supportWhatsapp);
    const message = `Bonjour Zeyds, je confirme mon numéro ${phone}. Code : ${code}`;
    return `https://wa.me/${support}?text=${encodeURIComponent(message)}`;
  }

  function element(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function showNotice(phone, code) {
    if (document.querySelector("#phoneAccessNotice")) return;
    const notice = element("aside", { id: "phoneAccessNotice", className: "phone-access-notice" });
    notice.dataset.phone = digits(phone);
    notice.setAttribute("role", "status");
    if (otpEnabled()) renderOtpSend(notice, phone, code);
    else renderWhatsapp(notice, phone, code);
    document.body.appendChild(notice);
  }

  function closeButton(notice, label = "Plus tard") {
    const close = element("button", { type: "button", className: "secondary", textContent: label });
    close.addEventListener("click", () => {
      dismissed.add(notice.dataset.phone);
      notice.remove();
    });
    return close;
  }

  /* --- Confirmation par WhatsApp (equipe Zeyds) --- */
  function renderWhatsapp(notice, phone, code) {
    const title = element("strong", { textContent: "Ce numéro a déjà un compte Zeyds" });
    const text = element("p", { textContent: `C’est bien vous ? Envoyez-nous ce code avec le WhatsApp du ${phone}. À faire une seule fois.` });
    const codeLine = element("b", { className: "phone-access-code", textContent: code });
    const send = element("a", { className: "primary", href: whatsappUrl(phone, code), target: "_blank", rel: "noopener", textContent: "Ouvrir WhatsApp" });
    const close = closeButton(notice);
    send.addEventListener("click", () => {
      title.textContent = "Avez-vous envoyé le message ?";
      text.textContent = "Si oui, c’est terminé pour vous. Zeyds vérifie, puis active votre compte. Rouvrez l’application un peu plus tard.";
      send.textContent = "Renvoyer";
      close.textContent = "C’est fait";
    });
    notice.replaceChildren(title, text, codeLine, element("div", {}, send, close));
  }

  /* --- Confirmation par code SMS --- */
  async function callOtp(payload) {
    try {
      const response = await fetch(globalThis.ZeydsNeon.endpoint("phone-otp"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bizzi-Client-Token": globalThis.BizziPrivacy?.token?.() || "" },
        body: JSON.stringify(payload),
      });
      return (await response.json().catch(() => null)) || { state: "unavailable" };
    } catch {
      return { state: "offline" };
    }
  }

  function approved(notice) {
    notice.replaceChildren(
      element("strong", { textContent: "Numéro confirmé" }),
      element("p", { textContent: "C’est terminé. Vous pouvez continuer." }),
    );
    claims.set(notice.dataset.phone, { status: "approved", at: Date.now(), promise: Promise.resolve({ status: "approved", code: "" }) });
    setTimeout(() => notice.remove(), 2500);
  }

  function whatsappFallback(notice, phone, code, label) {
    const button = element("button", { type: "button", className: "phone-access-link", textContent: label });
    button.addEventListener("click", () => renderWhatsapp(notice, phone, code));
    return button;
  }

  /** Demande un SMS ; renvoie un message d'erreur, ou "" si l'ecran a change. */
  async function sendOtp(notice, phone, code) {
    const result = await callOtp({ action: "send", phone });
    if (result.state === "approved") approved(notice);
    else if (result.state === "sent") renderOtpCode(notice, phone, code);
    else if (result.state === "wait") {
      if (!notice.querySelector("input")) renderOtpCode(notice, phone, code);
      return `Un code vient d’être envoyé. Attendez ${Number(result.seconds) || 60} secondes pour en demander un autre.`;
    } else if (result.state === "offline") return "Pas de connexion. Réessayez.";
    else if (result.state === "limit") return "Trop de codes demandés. Réessayez demain ou utilisez WhatsApp.";
    else return "Le SMS n’a pas pu partir. Utilisez WhatsApp.";
    return "";
  }

  function renderOtpSend(notice, phone, code) {
    const error = element("p", { className: "phone-access-error" });
    error.setAttribute("role", "alert");
    const send = element("button", { type: "button", className: "primary", textContent: "Recevoir le code" });
    send.addEventListener("click", async () => {
      send.disabled = true;
      const message = await sendOtp(notice, phone, code);
      send.disabled = false;
      showError(notice, message);
    });
    notice.replaceChildren(
      element("strong", { textContent: "Confirmez votre numéro" }),
      element("p", { textContent: `Nous envoyons un code par SMS au ${phone}. À faire une seule fois sur ce téléphone.` }),
      error,
      element("div", {}, send, closeButton(notice)),
      whatsappFallback(notice, phone, code, "Confirmer par WhatsApp"),
    );
  }

  function showError(notice, message) {
    const error = notice.querySelector(".phone-access-error");
    if (error) error.textContent = message;
  }

  function renderOtpCode(notice, phone, code) {
    const error = element("p", { className: "phone-access-error" });
    error.setAttribute("role", "alert");
    const input = element("input", { type: "text", inputMode: "numeric", autocomplete: "one-time-code", maxLength: 6, required: true, pattern: "[0-9]{6}", placeholder: "000000" });
    input.setAttribute("aria-label", "Code à 6 chiffres reçu par SMS");
    const submit = element("button", { type: "submit", className: "primary", textContent: "Valider" });
    const form = element("form", {}, input, error, element("div", {}, submit, closeButton(notice)));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      const result = await callOtp({ action: "verify", phone, code: input.value });
      submit.disabled = false;
      if (result.state === "approved") return approved(notice);
      showError(notice, {
        wrong: "Ce code n’est pas le bon. Vérifiez le SMS.",
        expired: "Ce code n’est plus valable. Demandez-en un autre.",
        offline: "Pas de connexion. Réessayez.",
      }[result.state] || "Vérification impossible. Utilisez WhatsApp.");
      input.select();
    });
    const resend = element("button", { type: "button", className: "phone-access-link", textContent: "Renvoyer le code" });
    resend.addEventListener("click", async () => {
      resend.disabled = true;
      const message = await sendOtp(notice, phone, code);
      resend.disabled = false;
      showError(notice, message);
    });
    notice.replaceChildren(
      element("strong", { textContent: "Entrez le code reçu" }),
      element("p", { textContent: `SMS envoyé au ${phone}. Le code est valable 10 minutes.` }),
      form,
      resend,
      whatsappFallback(notice, phone, code, "Pas reçu ? Utiliser WhatsApp"),
    );
    input.focus();
  }

  /** Verifie le numero avant une action ; leve une erreur claire s'il n'est pas confirme. */
  async function ensure(phone, { quiet = false } = {}) {
    const result = await claim(phone);
    if (result.status === "approved") return;
    if (!quiet) showNotice(phone, result.code);
    const error = new Error(otpEnabled() ? OTP_PENDING_MESSAGE : PENDING_MESSAGE);
    error.code = "phone_not_confirmed";
    throw error;
  }

  /** A appeler avant une fonction de la base : ne fait rien si elle ne concerne pas un numero. */
  async function beforeRpc(name, args = {}, { quiet = false } = {}) {
    if (PUBLIC_RPC.has(name) || /^(cash_)?admin_/.test(name)) return;
    // Le detail d'une mission reste public : un numero non confirme est simplement ignore.
    if (name === "cash_get_mission_detail") {
      if (args.p_caller_phone) await claim(args.p_caller_phone).catch(() => null);
      return;
    }
    const arg = PHONE_ARGS.find((key) => args[key]);
    if (!arg) return;
    // Apres « Plus tard », les simples lectures ne rouvrent pas le bandeau ; une action, si.
    const background = quiet || QUIET_RPC.test(name) || (/_list_|_summary$/.test(name) && dismissed.has(digits(args[arg])));
    await ensure(args[arg], { quiet: background });
  }

  globalThis.ZeydsPhoneAccess = Object.freeze({ claim, ensure, beforeRpc });
})();

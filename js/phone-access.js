/* Zeyds - Confirmation d'un numero de telephone sur l'appareil (migration SQL 124).
 *
 * Le serveur n'ouvre les donnees d'un numero (Zeyds Cash, favoris, contacts, demandes recues par un
 * prestataire) que sur un appareil confirme. Un numero neuf est confirme tout de suite. Un numero qui
 * a deja des donnees doit etre confirme par l'equipe Zeyds : la personne envoie un code par WhatsApp
 * depuis ce numero.
 */
(function () {
  "use strict";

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

  function showNotice(phone, code) {
    if (document.querySelector("#phoneAccessNotice")) return;
    const notice = document.createElement("aside");
    notice.id = "phoneAccessNotice";
    notice.className = "phone-access-notice";
    notice.dataset.phone = digits(phone);
    notice.setAttribute("role", "status");
    const title = document.createElement("strong");
    title.textContent = "Ce numéro a déjà un compte Zeyds";
    const text = document.createElement("p");
    text.textContent = `C’est bien vous ? Envoyez-nous ce code avec le WhatsApp du ${phone}. À faire une seule fois.`;
    const codeLine = document.createElement("b");
    codeLine.className = "phone-access-code";
    codeLine.textContent = code;
    const actions = document.createElement("div");
    const send = document.createElement("a");
    send.className = "primary";
    send.href = whatsappUrl(phone, code);
    send.target = "_blank";
    send.rel = "noopener";
    send.textContent = "Ouvrir WhatsApp";
    send.addEventListener("click", () => {
      title.textContent = "Avez-vous envoyé le message ?";
      text.textContent = "Si oui, c’est terminé pour vous. Zeyds vérifie, puis active votre compte. Rouvrez l’application un peu plus tard.";
      send.textContent = "Renvoyer";
      close.textContent = "C’est fait";
    });
    const close = document.createElement("button");
    close.type = "button";
    close.className = "secondary";
    close.textContent = "Plus tard";
    close.addEventListener("click", () => {
      dismissed.add(notice.dataset.phone);
      notice.remove();
    });
    actions.append(send, close);
    notice.append(title, text, codeLine, actions);
    document.body.appendChild(notice);
  }

  /** Verifie le numero avant une action ; leve une erreur claire s'il n'est pas confirme. */
  async function ensure(phone, { quiet = false } = {}) {
    const result = await claim(phone);
    if (result.status === "approved") return;
    if (!quiet) showNotice(phone, result.code);
    const error = new Error(PENDING_MESSAGE);
    error.code = "phone_not_confirmed";
    throw error;
  }

  /** A appeler avant une fonction de la base : ne fait rien si elle ne concerne pas un numero. */
  async function beforeRpc(name, args = {}) {
    if (PUBLIC_RPC.has(name) || /^(cash_)?admin_/.test(name)) return;
    // Le detail d'une mission reste public : un numero non confirme est simplement ignore.
    if (name === "cash_get_mission_detail") {
      if (args.p_caller_phone) await claim(args.p_caller_phone).catch(() => null);
      return;
    }
    const arg = PHONE_ARGS.find((key) => args[key]);
    if (!arg) return;
    // Apres « Plus tard », les simples lectures ne rouvrent pas le bandeau ; une action, si.
    const background = QUIET_RPC.test(name) || (/_list_|_summary$/.test(name) && dismissed.has(digits(args[arg])));
    await ensure(args[arg], { quiet: background });
  }

  globalThis.ZeydsPhoneAccess = Object.freeze({ claim, ensure, beforeRpc });
})();

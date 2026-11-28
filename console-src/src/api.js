// Acces Neon pour la console admin : Neon Auth (session par cookie, comme le SDK officiel) et
// Data API (PostgREST). Toutes les regles de securite restent dans la base (RLS + fonctions admin).

const AUTH_URL = "https://ep-dry-night-bgn2xvtv.neonauth.c-9.eu-central-1.aws.neon.tech/neondb/auth";
const DATA_URL = "https://ep-dry-night-bgn2xvtv.apirest.c-9.eu-central-1.aws.neon.tech/neondb/rest/v1";
const MARGIN_MS = 60 * 1000;

let access = { token: "", exp: 0 };
let pending = null;

export function claims(token = access.token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(part + "=".repeat((4 - (part.length % 4)) % 4))))) || {};
  } catch {
    return {};
  }
}

function frenchAuthError(payload, status) {
  const code = String(payload?.code || "");
  if (code === "INVALID_EMAIL_OR_PASSWORD") return "E-mail ou mot de passe incorrect.";
  if (code === "INVALID_OTP" || code === "OTP_EXPIRED") return "Code incorrect ou expiré. Demandez un nouveau code.";
  if (code === "TOO_MANY_ATTEMPTS" || status === 429) return "Trop de tentatives. Patientez quelques minutes.";
  if (code === "PASSWORD_TOO_SHORT") return "Mot de passe trop court (8 caractères minimum).";
  return payload?.message || `Connexion impossible (${status}).`;
}

async function auth(path, { method = "GET", body } = {}) {
  const response = await fetch(`${AUTH_URL}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    credentials: "include",
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(frenchAuthError(payload, response.status));
    error.status = response.status;
    throw error;
  }
  return { payload, response };
}

// Juste apres l'emission d'un jeton, la Data API Neon traite parfois une premiere requete comme
// un visiteur (lignes vides, « Admin only »). On confirme donc chaque nouveau jeton par un appel
// is_admin avant de l'utiliser (3 essais max ; un compte non admin passe simplement a la suite).
async function warmUp(token) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`${DATA_URL}/rpc/is_admin`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: "{}",
        cache: "no-store",
      });
      if (response.ok && (await response.json()) === true) return;
    } catch {
      /* reseau : on reessaie */
    }
    await new Promise((resolve) => { setTimeout(resolve, 250 * (attempt + 1)); });
  }
}

/** Jeton d'acces (~15 min) tire du cookie de session Neon Auth ; "" si pas de session. */
export async function accessToken({ force = false } = {}) {
  if (!force && access.token && access.exp - MARGIN_MS > Date.now()) return access.token;
  if (!pending) {
    pending = (async () => {
      let token = "";
      try {
        token = (await auth("/token")).payload?.token || "";
      } catch {
        try {
          const { response } = await auth("/get-session");
          token = response.headers.get("set-auth-jwt") || "";
        } catch {
          token = "";
        }
      }
      if (token) await warmUp(token);
      access = { token, exp: token ? Number(claims(token).exp || 0) * 1000 : 0 };
      return token;
    })().finally(() => { pending = null; });
  }
  return pending;
}

export async function signIn(email, password) {
  await auth("/sign-in/email", { method: "POST", body: { email, password, rememberMe: true } });
  const token = await accessToken({ force: true });
  if (!token) throw new Error("Session refusée : votre navigateur bloque peut-être les cookies de connexion.");
  return token;
}

export async function signOut() {
  await auth("/sign-out", { method: "POST", body: {} }).catch(() => null);
  access = { token: "", exp: 0 };
}

export const requestPasswordCode = (email) => auth("/email-otp/request-password-reset", { method: "POST", body: { email } });
export const resetPassword = (email, otp, password) => auth("/email-otp/reset-password", { method: "POST", body: { email, otp, password } });

function frenchDataError(payload, status) {
  const message = String(payload?.message || payload?.error || "");
  if (/admin only|super admin only/i.test(message)) return "Action réservée aux administrateurs autorisés.";
  if (/jwt|token/i.test(message) || status === 401) return "Session expirée : reconnectez-vous.";
  if (/row-level security/i.test(message)) return "Action refusée par les règles de sécurité de la base.";
  return message || `Erreur ${status}`;
}

async function data(path, { method = "GET", body, headers = {} } = {}) {
  const token = await accessToken();
  if (!token) {
    const error = new Error("Session expirée : reconnectez-vous.");
    error.status = 401;
    throw error;
  }
  const response = await fetch(`${DATA_URL}/${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!response.ok) {
    const error = new Error(frenchDataError(payload, response.status));
    error.status = response.status;
    throw error;
  }
  return { payload, response };
}

export async function rpc(name, args = {}) {
  return (await data(`rpc/${name}`, { method: "POST", body: args })).payload;
}

export async function select(query) {
  return (await data(query)).payload || [];
}

/** Lignes + nombre total (en-tete Content-Range de PostgREST). */
export async function selectCount(query) {
  const { payload, response } = await data(query, { headers: { Prefer: "count=exact" } });
  const total = Number(String(response.headers.get("content-range") || "").split("/")[1]);
  return { rows: payload || [], total: Number.isFinite(total) ? total : (payload || []).length };
}

export async function count(table, filter = "") {
  const { total } = await selectCount(`${table}?select=id&limit=1${filter ? `&${filter}` : ""}`);
  return total;
}

export async function update(table, filter, values) {
  return (await data(`${table}?${filter}`, { method: "PATCH", body: values, headers: { Prefer: "return=representation" } })).payload;
}

/** Trace d'audit (best effort : ne bloque jamais l'action). */
export function audit(action, targetId, payload = {}, success = true, errorMessage = null) {
  rpc("admin_log_action", {
    p_action: action, p_target_id: targetId ? String(targetId) : null, p_success: success,
    p_error_message: errorMessage, p_payload: payload,
  }).catch(() => null);
}

/** Appel d'une fonction Vercel reservee aux admins (/api/<name>). */
export async function adminApi(name, { method = "GET", body } = {}) {
  const token = await accessToken();
  const response = await fetch(`/api/${name}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Erreur ${response.status}`);
  return payload;
}

/** Justificatif prive (stockage Vercel Blob prive) -> URL locale temporaire. */
export async function privateFileUrl(path) {
  const token = await accessToken();
  const response = await fetch(`/api/private-file?path=${encodeURIComponent(path)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(response.status === 403 ? "Accès refusé." : "Fichier introuvable.");
  return URL.createObjectURL(await response.blob());
}

export const eq = (value) => `eq.${encodeURIComponent(value)}`;

/** Paiements en ligne Jèko confirmes (webhook signe), par reference Zeyds : Map ref -> ligne. */
export async function jekoPaid(references) {
  const refs = [...new Set((references || []).map((ref) => String(ref || "").trim()).filter((ref) => /^[A-Za-z0-9._-]{5,90}$/.test(ref)))];
  if (!refs.length) return new Map();
  const list = refs.map((ref) => `"${ref}"`).join(",");
  const rows = await select(`payment_transactions?select=transaction_reference,amount,method,updated_at&status=eq.paid&transaction_reference=in.(${encodeURIComponent(list)})`).catch(() => []);
  return new Map((rows || []).map((row) => [row.transaction_reference, row]));
}

export const JEKO_METHODS = { jeko_wave: "Wave", jeko_orange: "Orange Money", jeko_mtn: "MTN MoMo", jeko_moov: "Moov Money", jeko_djamo: "Djamo" };
export const jekoLabel = (row) => `Payé via Jèko${row?.method ? ` (${JEKO_METHODS[row.method] || row.method.replace(/^jeko_/, "")})` : ""}`;
export const like = (value) => `*${String(value).replace(/[*,()]/g, " ").trim()}*`;

// Logique de /api/phone-otp, isolee pour les tests (les acces base sont injectes).
//
// { action: "send", phone }          -> envoie un code a 6 chiffres par SMS (LeTexto).
// { action: "verify", phone, code }  -> confirme le numero sur cet appareil.
// L'appareil est identifie par l'en-tete X-Bizzi-Client-Token, comme pour la base (SQL 124).
// Plafonds, duree de validite et nombre d'essais : sql-copie-bizzi/125-code-sms-numero-v307.sql.
// Le code n'est ni journalise ni conserve en clair.
import { createHash, createHmac, randomInt } from "node:crypto";
import { json, normalizeIvorianPhone, text } from "./http.js";
import { dlrUrlFor, letextoConfig, sendSms } from "./letexto.js";

const TOKEN = /^[A-Za-z0-9_-]{32,160}$/;

export const otpMessage = (code) => `Zeyds : votre code est ${code}. Valable 10 minutes. Ne le donnez à personne.`;

/** deps : { env, fetch, newCode?, start(row), failed(id), verify(row), record(row) } */
export async function handlePhoneOtp(request, deps) {
  const sms = letextoConfig(deps.env);
  if (!sms) return json({ state: "unavailable" }, 503);

  const token = text(request.headers.get("x-bizzi-client-token"));
  const body = (await request.json().catch(() => null)) || {};
  const phone = normalizeIvorianPhone(body.phone);
  if (!TOKEN.test(token)) return json({ state: "refused" }, 400);
  if (!phone) return json({ state: "unavailable" }, 400);

  const tokenHash = createHash("sha256").update(token).digest("hex");
  const keyed = (purpose, value) => createHmac("sha256", sms.apiKey).update(`zeyds-otp:${purpose}:${value}`).digest("hex");
  const codeHash = (code) => keyed("code", `${phone}:${tokenHash}:${code}`);

  try {
    if (body.action === "verify") {
      const code = text(String(body.code ?? "")).replace(/\s/g, "");
      if (!/^\d{6}$/.test(code)) return json({ state: "wrong" });
      return json(await deps.verify({ phone, tokenHash, codeHash: codeHash(code) }));
    }
    if (body.action !== "send") return json({ state: "refused" }, 400);

    const code = deps.newCode ? deps.newCode() : String(randomInt(0, 1_000_000)).padStart(6, "0");
    const ip = text(request.headers.get("x-real-ip")) || text((request.headers.get("x-forwarded-for") || "").split(",")[0]);
    const daily = Number.parseInt(String(deps.env.OTP_DAILY_LIMIT ?? ""), 10);
    const started = await deps.start({
      phone, tokenHash, codeHash: codeHash(code), ipHash: ip ? keyed("ip", ip) : "", daily: daily > 0 ? daily : 200,
    });
    if (started.state !== "ok") return json(started);

    const result = await sendSms(sms, phone, otpMessage(code), deps.fetch, { dlrUrl: dlrUrlFor(request, sms) });
    if (!result.ok) await deps.failed(started.id);
    // Le journal ne doit jamais empecher la personne de saisir son code.
    await deps.record({
      phone,
      status: result.ok ? "sent" : "failed",
      letexto_id: result.ok ? result.id || null : null,
      parts: result.ok ? result.parts : null,
      error: result.ok ? null : String(result.error || "").slice(0, 300),
    }).catch((error) => console.error(JSON.stringify({ where: "phone-otp-log", message: String(error?.message || error).slice(0, 200) })));
    return result.ok ? json({ state: "sent" }) : json({ state: "unavailable" }, 502);
  } catch (error) {
    console.error(JSON.stringify({ where: "phone-otp", message: String(error?.message || error).slice(0, 200) }));
    return json({ state: "unavailable" }, 502);
  }
}

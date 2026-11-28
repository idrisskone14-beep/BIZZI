// POST /api/jeko-checkout { kind, reference, method } : ouvre un paiement Jèko pour un dossier Zeyds
// deja enregistre (montant lu en base). Renvoie { redirect_url } vers la page de paiement Jèko.
// Logique et variables : api/_lib/jeko.js.
import { json } from "./_lib/http.js";
import { handleCheckout, jekoConfig } from "./_lib/jeko.js";
import { jekoDb } from "./_lib/jeko-db.js";

export async function POST(request) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ ok: false, error: "invalid_json" }, 400);
  try {
    const result = await handleCheckout(body, { config: jekoConfig(), db: jekoDb, fetch }, new URL(request.url).origin);
    return json(result.body, result.status);
  } catch (error) {
    console.error(JSON.stringify({ where: "jeko-checkout", message: String(error?.message || error).slice(0, 200) }));
    return json({ ok: false, error: "server_error", message: "Le paiement en ligne n'a pas pu être lancé. Utilisez le paiement manuel." }, 500);
  }
}

// POST /api/jeko-webhook : notifications Jèko (en-tetes Jeko-Signature et Jeko-Event).
// A declarer dans le Dashboard Jèko Business > Parametres > API & Webhooks ; le secret affiche une
// seule fois va dans la variable Vercel JEKO_WEBHOOK_SECRET. Logique : api/_lib/jeko.js.
import { json } from "./_lib/http.js";
import { handleWebhook, jekoWebhookSecret } from "./_lib/jeko.js";
import { jekoDb } from "./_lib/jeko-db.js";

export async function POST(request) {
  const rawBody = await request.text(); // corps brut : la signature porte dessus, pas sur le JSON reparse
  const headers = {
    signature: request.headers.get("jeko-signature") || "",
    event: request.headers.get("jeko-event") || "",
  };
  try {
    const result = await handleWebhook(rawBody, headers, { secret: jekoWebhookSecret(), db: jekoDb });
    return json(result.body, result.status);
  } catch (error) {
    // 500 : Jèko reessaiera (15 echecs consecutifs desactivent le webhook : surveiller ces logs).
    console.error(JSON.stringify({ where: "jeko-webhook", message: String(error?.message || error).slice(0, 200) }));
    return json({ ok: false, error: "server_error" }, 500);
  }
}

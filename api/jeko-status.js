// GET /api/jeko-status?ref=<reference Zeyds> : statut d'un paiement Jèko (paid, pending, failed)
// pour la page de retour de l'app. Interroge Jèko si le webhook n'est pas encore arrive.
import { json } from "./_lib/http.js";
import { handleStatus, jekoConfig, jekoWebhookSecret } from "./_lib/jeko.js";
import { jekoDb } from "./_lib/jeko-db.js";

export async function GET(request) {
  const ref = new URL(request.url).searchParams.get("ref");
  // Sans ref : l'app demande seulement si le paiement en ligne est branche (cles + webhook).
  if (!ref) return json({ ok: true, configured: Boolean(jekoConfig() && jekoWebhookSecret()) });
  try {
    const result = await handleStatus(ref, { config: jekoConfig(), db: jekoDb, fetch });
    return json(result.body, result.status);
  } catch (error) {
    console.error(JSON.stringify({ where: "jeko-status", message: String(error?.message || error).slice(0, 200) }));
    return json({ ok: false, error: "server_error" }, 500);
  }
}

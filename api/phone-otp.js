// POST /api/phone-otp : code SMS pour confirmer un numero sur un appareil. Logique : api/_lib/phone-otp.js.
// Variables Vercel : LETEXTO_API_KEY, LETEXTO_SENDER (defaut ZEYDS), OTP_DAILY_LIMIT (defaut 200), DATABASE_URL.
import { sql } from "./_lib/http.js";
import { handlePhoneOtp } from "./_lib/phone-otp.js";

export function POST(request) {
  return handlePhoneOtp(request, {
    env: process.env,
    fetch,
    async start({ phone, tokenHash, ipHash, codeHash, daily }) {
      const rows = await sql()`select public.phone_otp_start(${phone}, ${tokenHash}, ${ipHash}, ${codeHash}, ${daily}::int) as r`;
      return rows[0].r;
    },
    async failed(id) {
      await sql()`select public.phone_otp_failed(${id}::uuid)`;
    },
    async verify({ phone, tokenHash, codeHash }) {
      const rows = await sql()`select public.phone_otp_verify(${phone}, ${tokenHash}, ${codeHash}) as r`;
      return rows[0].r;
    },
    async record(row) {
      await sql()`insert into public.sms_log (event, phone, status, letexto_id, parts, error)
        values ('otp', ${row.phone}, ${row.status}, ${row.letexto_id}, ${row.parts}, ${row.error})`;
    },
  });
}

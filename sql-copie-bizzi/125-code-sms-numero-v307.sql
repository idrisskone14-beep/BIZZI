-- Zeyds V307 - Code SMS (OTP) pour confirmer un numero sur un appareil.
--
-- A executer sur NEON (zeyds-prod), apres 124. Complete public.phone_devices : au lieu d'attendre la
-- confirmation manuelle dans la console, la personne recoit un code par SMS (fonction Vercel
-- /api/phone-otp) et le saisit. La confirmation manuelle reste possible.
-- Seule la fonction serveur (connexion proprietaire) utilise cette table et ces fonctions.
-- Le code n'est jamais conserve en clair : uniquement une empreinte HMAC calculee par le serveur.

create table if not exists public.phone_otps (
  id uuid primary key default gen_random_uuid(),
  phone_key text not null,
  token_hash text not null,
  ip_hash text not null default '',
  code_hash text not null,
  status text not null default 'active' check (status in ('active', 'used', 'replaced', 'failed')),
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create index if not exists phone_otps_phone_idx on public.phone_otps (phone_key, created_at desc);
create index if not exists phone_otps_created_idx on public.phone_otps (created_at desc);
alter table public.phone_otps enable row level security;
revoke all on public.phone_otps from public, anon, anonymous, authenticated;

-- Reserve un envoi. Etats : ok, approved, refused, wait, limit.
-- Sur 24 h : 4 codes par appareil et numero, 8 par numero, 10 par connexion Internet, p_daily au total.
create or replace function public.phone_otp_start(
  p_phone text, p_token_hash text, p_ip_hash text, p_code_hash text, p_daily integer
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  key text := public.bizzi_phone_canonical(p_phone);
  device_status text;
  last_at timestamptz;
  n_device integer;
  n_phone integer;
  n_ip integer;
  n_total integer;
  new_id uuid;
begin
  select status into device_status from public.phone_devices where phone_key = key and token_hash = p_token_hash;
  if device_status = 'approved' then return jsonb_build_object('state', 'approved'); end if;
  -- Appareil inconnu (phone_claim non appele) ou refuse par l'equipe Zeyds.
  if device_status is distinct from 'pending' then return jsonb_build_object('state', 'refused'); end if;

  -- Un seul comptage a la fois : les plafonds ne peuvent pas etre depasses par des appels simultanes.
  perform pg_advisory_xact_lock(hashtext('phone_otp_start'));
  delete from public.phone_otps where created_at < now() - interval '2 days';

  select max(created_at) filter (where phone_key = key and token_hash = p_token_hash and status <> 'failed'),
    count(*) filter (where phone_key = key and token_hash = p_token_hash),
    count(*) filter (where phone_key = key),
    count(*) filter (where p_ip_hash <> '' and ip_hash = p_ip_hash),
    count(*)
  into last_at, n_device, n_phone, n_ip, n_total
  from public.phone_otps where created_at > now() - interval '24 hours';

  if last_at > now() - interval '60 seconds' then
    return jsonb_build_object('state', 'wait', 'seconds', ceil(extract(epoch from last_at + interval '60 seconds' - now()))::int);
  end if;
  if n_device >= 4 or n_phone >= 8 or n_ip >= 10 or n_total >= p_daily then
    return jsonb_build_object('state', 'limit');
  end if;

  update public.phone_otps set status = 'replaced' where phone_key = key and token_hash = p_token_hash and status = 'active';
  insert into public.phone_otps (phone_key, token_hash, ip_hash, code_hash)
  values (key, p_token_hash, p_ip_hash, p_code_hash) returning id into new_id;
  return jsonb_build_object('state', 'ok', 'id', new_id);
end;
$$;

-- L'envoi a echoue : le code ne peut plus servir et la personne peut reessayer sans attendre.
create or replace function public.phone_otp_failed(p_id uuid)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.phone_otps set status = 'failed' where id = p_id and status = 'active';
$$;

-- Verifie un code. Etats : approved, wrong (avec le nombre d'essais restants), expired, refused.
create or replace function public.phone_otp_verify(p_phone text, p_token_hash text, p_code_hash text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  key text := public.bizzi_phone_canonical(p_phone);
  otp public.phone_otps%rowtype;
begin
  select * into otp from public.phone_otps
  where phone_key = key and token_hash = p_token_hash and status = 'active'
  order by created_at desc limit 1 for update;
  if not found or otp.expires_at <= now() or otp.attempts >= 5 then
    return jsonb_build_object('state', 'expired');
  end if;
  if otp.code_hash is distinct from p_code_hash then
    update public.phone_otps set attempts = attempts + 1 where id = otp.id;
    return jsonb_build_object('state', case when otp.attempts + 1 >= 5 then 'expired' else 'wrong' end, 'left', 4 - otp.attempts);
  end if;
  update public.phone_otps set status = 'used' where id = otp.id;
  -- Un appareil refuse par l'equipe Zeyds entre-temps reste refuse.
  update public.phone_devices set status = 'approved', updated_at = now()
  where phone_key = key and token_hash = p_token_hash and status in ('pending', 'approved');
  if not found then return jsonb_build_object('state', 'refused'); end if;
  return jsonb_build_object('state', 'approved');
end;
$$;

revoke execute on function public.phone_otp_start(text, text, text, text, integer), public.phone_otp_failed(uuid),
  public.phone_otp_verify(text, text, text) from public, anon, anonymous, authenticated;

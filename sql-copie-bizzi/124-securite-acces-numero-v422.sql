-- 124 - Securite : fermeture des fonctions internes au public et verification du numero de telephone.
--
-- A executer en une seule transaction. Peut etre rejoue sans risque.
--
-- Partie 1 : les fonctions admin / internes ne sont plus appelables par un visiteur.
-- Partie 2 : les vues publiques et l'inscription ne permettent plus d'ecrire des valeurs reservees.
-- Partie 3 : un numero de telephone n'ouvre ses donnees que sur un appareil confirme
--            (jeton d'appareil envoye dans l'en-tete X-Bizzi-Client-Token).
--
-- Regle de la partie 3 :
--   - numero sans aucune donnee : le premier appareil qui l'utilise est confirme automatiquement ;
--   - numero qui a deja des donnees (prestataire, Zeyds Cash, favoris, contacts) : demande en attente,
--     confirmee dans la console admin apres reception du code par WhatsApp depuis ce numero.

begin;

------------------------------------------------------------------------------------------------
-- 1. Fonctions admin et internes
------------------------------------------------------------------------------------------------
do $mig$
declare
  fn record;
  body text;
begin
  -- 1a. Appelees par la console : reservees aux comptes connectes ET administrateurs.
  for fn in
    select p.oid, p.oid::regprocedure as sig, p.prosrc
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('admin_suspend_provider', 'admin_reactivate_provider', 'admin_set_provider_visibility')
  loop
    if fn.prosrc !~ 'is_admin\(\)' then
      body := regexp_replace(pg_get_functiondef(fn.oid), '(\n\s*begin\s*\r?\n)',
        E'\\1  if not public.is_admin() then\n    raise exception ''Compte admin requis'' using errcode = ''42501'';\n  end if;\n', 'i');
      if body !~ 'is_admin\(\)' then raise exception 'Garde admin non inseree dans %', fn.sig; end if;
      execute body;
    end if;
    execute format('revoke execute on function %s from public, anon, anonymous', fn.sig);
    execute format('grant execute on function %s to authenticated', fn.sig);
  end loop;

  -- 1b. Internes ou inutilisees : plus aucun acces direct par l'API. Les autres fonctions
  --     (security definer) et les declencheurs continuent de les utiliser.
  for fn in
    select p.oid::regprocedure as sig
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in (
        'approve_payment', 'credit_driver_wallet', 'expire_unpaid_providers', 'refresh_provider_rating',
        'refresh_provider_visibility', 'rls_auto_enable', 'bizzi_assign_primary_service',
        'public_find_provider_for_renewal', 'cash_grant_credit', 'cash_distribute_reward', 'cash_notify',
        'cash_refresh_solver_stats', 'cash_setting_numeric', 'cash_get_solver_profile',
        'cash_apply_wallet_delta', 'cash_reviews_refresh_stats', 'provider_reviews_refresh_rating',
        -- Livraison (desactivee) : validaient un paiement ou acceptaient une course sans controle.
        'bizzi_auto_validate_delivery_order', 'bizzi_dispatch_delivery_request',
        'bizzi_accept_delivery_request', 'bizzi_accept_dispatch_offer', 'bizzi_update_courier_location'
      )
  loop
    execute format('revoke execute on function %s from public, anon, anonymous, authenticated', fn.sig);
  end loop;
end
$mig$;

-- 1c. Deux adresses e-mail donnaient les droits admin sans etre dans la liste des administrateurs.
create or replace function public.bizzi_admin_request_allowed()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select public.is_admin();
$$;

------------------------------------------------------------------------------------------------
-- 2. Vues et regles d'ecriture
------------------------------------------------------------------------------------------------
-- Ces vues passent outre les regles de securite des tables : lecture seule pour tout le monde.
do $mig$
declare
  v record;
begin
  for v in
    select c.oid::regclass as name
    from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
      and pg_get_userbyid(c.relowner) = current_user
  loop
    execute format('revoke insert, update, delete, truncate on %s from public, anon, anonymous, authenticated', v.name);
  end loop;
end
$mig$;
revoke all on public.admin_operations_dashboard, public.bizzi_delivery_coherence_v184 from public, anon, anonymous, authenticated;

-- Aucun prestataire n'utilise de compte connecte (0 fiche liee) : ces regles laissaient un visiteur
-- creer ou modifier une fiche deja approuvee, avec un abonnement ou un paiement deja valide.
drop policy if exists "provider can create own profile" on public.providers;
drop policy if exists "provider can update own profile" on public.providers;
drop policy if exists "provider can create own payment" on public.payments;
drop policy if exists "provider can create own advertisement" on public.advertisements;

-- L'inscription publique ne peut plus se donner un badge, une note, un boost ou un abonnement.
alter policy "public submit pending provider simple" on public.providers
with check (
  auth_user_id is null
  and status = 'pending'::provider_status
  and visibility_status = 'trial'::provider_visibility_status
  and is_verified = false
  and subscription_ends_at is null
  and boost_ends_at is null
  and average_rating = 0
  and review_count = 0
  and call_count = 0
  and (trial_ends_at is null or trial_ends_at <= now() + interval '40 days')
);

------------------------------------------------------------------------------------------------
-- 3. Numeros confirmes par appareil
------------------------------------------------------------------------------------------------
create table if not exists public.phone_devices (
  id uuid primary key default gen_random_uuid(),
  phone_key text not null,
  token_hash text not null,
  code text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_by uuid,
  unique (phone_key, token_hash)
);
create index if not exists phone_devices_status_idx on public.phone_devices (status, updated_at desc);
alter table public.phone_devices enable row level security;
revoke all on public.phone_devices from public, anon, anonymous, authenticated;

-- Empreinte du jeton d'appareil de la requete (le jeton lui-meme n'est jamais conserve).
create or replace function public.phone_request_token_hash()
returns text
language sql
stable
security definer
set search_path to 'public'
as $$
  select case when t.token ~ '^[A-Za-z0-9_-]{32,160}$'
    then encode(sha256(convert_to(t.token, 'UTF8')), 'hex') end
  from (select nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-bizzi-client-token' as token) t;
$$;

create or replace function public.phone_access_ok(p_phone text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select public.bizzi_phone_canonical(p_phone) <> '' and exists (
    select 1 from public.phone_devices d
    where d.phone_key = public.bizzi_phone_canonical(p_phone)
      and d.token_hash = public.phone_request_token_hash()
      and d.status = 'approved'
  );
$$;

create or replace function public.phone_require_access(p_phone text)
returns void
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not public.phone_access_ok(p_phone) then
    raise exception 'Numéro à confirmer sur cet appareil' using errcode = '42501', hint = 'phone_not_confirmed';
  end if;
end;
$$;

create or replace function public.phone_has_data(p_key text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select exists (select 1 from public.providers where public.bizzi_phone_canonical(phone) = p_key or public.bizzi_phone_canonical(whatsapp) = p_key)
    or exists (select 1 from public.cash_missions where public.bizzi_phone_canonical(requester_phone) = p_key)
    or exists (select 1 from public.cash_solutions where public.bizzi_phone_canonical(solver_phone) = p_key)
    or exists (select 1 from public.cash_credits where public.bizzi_phone_canonical(user_phone) = p_key)
    or exists (select 1 from public.cash_wallets where public.bizzi_phone_canonical(user_phone) = p_key)
    or exists (select 1 from public.cash_transactions where public.bizzi_phone_canonical(user_phone) = p_key)
    or exists (select 1 from public.cash_notifications where public.bizzi_phone_canonical(user_phone) = p_key)
    or exists (select 1 from public.service_requests where public.bizzi_phone_canonical(assigned_provider_phone) = p_key)
    or exists (select 1 from public.favorites where public.bizzi_phone_canonical(user_phone) = p_key)
    or exists (select 1 from public.contact_log where public.bizzi_phone_canonical(user_phone) = p_key);
$$;

-- Appelee par l'application avant toute operation liee a un numero.
create or replace function public.phone_claim(p_phone text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  key text := public.bizzi_phone_canonical(p_phone);
  hash text := public.phone_request_token_hash();
  row_found public.phone_devices%rowtype;
begin
  if hash is null then
    raise exception 'Appareil non reconnu' using errcode = '42501';
  end if;
  if length(key) not between 8 and 15 then
    raise exception 'Numéro invalide';
  end if;

  perform pg_advisory_xact_lock(hashtext('phone_claim:' || key));

  select * into row_found from public.phone_devices where phone_key = key and token_hash = hash;
  if not found then
    -- Limite les demandes en attente : au-dela de 10 par numero, la plus ancienne est retiree.
    delete from public.phone_devices where id in (
      select id from public.phone_devices where phone_key = key and status = 'pending'
      order by created_at desc offset 9
    );
    insert into public.phone_devices (phone_key, token_hash, code, status)
    values (
      key, hash, upper(substr(hash, 1, 8)),
      case when exists (select 1 from public.phone_devices where phone_key = key and status in ('approved', 'revoked'))
             or public.phone_has_data(key)
        then 'pending' else 'approved' end
    )
    returning * into row_found;
  end if;

  return jsonb_build_object('status', case when row_found.status = 'approved' then 'approved' else 'pending' end, 'code', row_found.code);
end;
$$;

-- Console admin.
create or replace function public.admin_list_phone_devices()
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then
    raise exception 'Compte admin requis' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(to_jsonb(x) order by (x.status = 'pending') desc, x.updated_at desc)
    from (
      select d.id, d.phone_key as phone, d.code, d.status, d.created_at, d.updated_at,
        (select p.full_name from public.providers p where public.bizzi_phone_canonical(p.phone) = d.phone_key limit 1) as provider_name,
        (select count(*) from public.phone_devices o where o.phone_key = d.phone_key and o.status = 'approved' and o.id <> d.id) as other_devices
      from public.phone_devices d
      order by (d.status = 'pending') desc, d.updated_at desc
      limit 300
    ) x
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_set_phone_device(p_id uuid, p_approved boolean)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then
    raise exception 'Compte admin requis' using errcode = '42501';
  end if;
  update public.phone_devices
  set status = case when p_approved then 'approved' else 'revoked' end, updated_at = now(), decided_by = auth.uid()
  where id = p_id;
  if not found then raise exception 'Demande introuvable'; end if;
  perform public.admin_log_action(case when p_approved then 'approve_phone_device' else 'revoke_phone_device' end, p_id::text, true, null, '{}'::jsonb);
end;
$$;

revoke execute on function public.phone_request_token_hash(), public.phone_access_ok(text),
  public.phone_require_access(text), public.phone_has_data(text) from public, anon, anonymous, authenticated;
revoke execute on function public.phone_claim(text), public.admin_list_phone_devices(),
  public.admin_set_phone_device(uuid, boolean) from public, anon, anonymous;
grant execute on function public.phone_claim(text) to anonymous, authenticated;
grant execute on function public.admin_list_phone_devices(), public.admin_set_phone_device(uuid, boolean) to authenticated;

-- Ajoute le controle en tete de chaque fonction qui se contentait du numero.
do $mig$
declare
  item record;
  fn record;
  def text;
begin
  for item in
    select * from (values
      ('cash_create_mission_draft', 'p_requester_phone'), ('cash_declare_mission_payment', 'p_requester_phone'),
      ('cash_use_credit_for_mission', 'p_requester_phone'), ('cash_select_solution', 'p_requester_phone'),
      ('cash_confirm_completion', 'p_requester_phone'), ('cash_submit_solution', 'p_solver_phone'),
      ('cash_withdraw_solution', 'p_solver_phone'), ('cash_solver_finalize_mission', 'p_solver_phone'),
      ('cash_open_dispute', 'p_opened_by_phone'), ('cash_submit_review', 'p_reviewer_phone'),
      ('cash_list_my_credits', 'p_phone'), ('cash_list_my_missions', 'p_phone'),
      ('cash_list_my_notifications', 'p_phone'), ('cash_list_my_solutions', 'p_phone'),
      ('cash_wallet_summary', 'p_phone'),
      ('favorite_list', 'p_user_phone'), ('favorite_add', 'p_user_phone'), ('favorite_remove', 'p_user_phone'),
      ('contact_log_list', 'p_user_phone'), ('contact_log_touch', 'p_user_phone'),
      ('provider_list_service_requests', 'provider_phone'), ('provider_list_proposal_opportunities', 'provider_phone'),
      ('provider_accept_service_request', 'p_provider_phone'), ('provider_decline_service_request', 'p_provider_phone'),
      ('provider_advance_service_request', 'p_provider_phone'), ('provider_submit_proposal', 'p_provider_phone'),
      ('public_activate_provider_trial', 'provider_phone'), ('public_link_provider_service', 'provider_phone')
    ) as t(name, arg)
  loop
    select p.oid, p.prosrc, l.lanname, p.proargnames into strict fn
    from pg_proc p join pg_language l on l.oid = p.prolang
    where p.pronamespace = 'public'::regnamespace and p.proname = item.name;
    if not (item.arg = any(fn.proargnames)) then raise exception 'Argument % absent de %', item.arg, item.name; end if;
    continue when fn.prosrc ~ 'phone_require_access';

    def := pg_get_functiondef(fn.oid);
    if fn.lanname = 'sql' then
      def := replace(def, '$function$' || fn.prosrc || '$function$',
        '$function$' || format(E'\n  select public.phone_require_access(%I);\n', item.arg) || fn.prosrc || '$function$');
    else
      def := replace(def, fn.prosrc, regexp_replace(fn.prosrc, '(^|\n)begin\s*\r?\n',
        format(E'\\1begin\n  perform public.phone_require_access(%I);\n', item.arg), 'i'));
    end if;
    if def !~ 'phone_require_access' then raise exception 'Controle non insere dans %', item.name; end if;
    execute def;
  end loop;

  -- Detail d'une mission : reste public, mais le numero n'est pris en compte que s'il est confirme,
  -- et un litige n'est montre qu'aux deux parties (il contient un numero de telephone).
  select p.oid, p.prosrc into strict fn from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.proname = 'cash_get_mission_detail';
  if fn.prosrc !~ 'phone_access_ok' then
    def := pg_get_functiondef(fn.oid);
    def := replace(def, 'caller_norm text := public.bizzi_normalize_phone_digits(p_caller_phone);',
      'caller_norm text := case when public.phone_access_ok(p_caller_phone) then public.bizzi_normalize_phone_digits(p_caller_phone) end;');
    def := replace(def, 'where d.mission_id = p_mission_id order by',
      'where d.mission_id = p_mission_id and (is_owner or exists (select 1 from public.cash_solutions sel where sel.id = mission_row.selected_solution_id and public.bizzi_normalize_phone_digits(sel.solver_phone) = caller_norm)) order by');
    def := replace(def, '''is_owner'', is_owner', '''is_owner'', coalesce(is_owner, false)');
    if def !~ 'phone_access_ok' or def !~ 'sel\.solver_phone' then raise exception 'cash_get_mission_detail non modifiee'; end if;
    execute def;
  end if;
end
$mig$;

notify pgrst, 'reload schema';

commit;

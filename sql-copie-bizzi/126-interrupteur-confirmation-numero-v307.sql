-- Zeyds V307 - Interrupteur de la confirmation des numeros (complete 124).
--
-- Demande du proprietaire : pas de confirmation tant que LeTexto n'a pas valide l'expediteur ZEYDS.
-- ATTENTION : confirmation desactivee = toute personne qui saisit un numero voit les donnees de ce
-- numero (demandes recues, Zeyds Cash, favoris). A remettre a true des que les SMS sont livres.
--
-- Pour reactiver (rien d'autre a changer) :
--   create or replace function public.phone_confirmation_required() returns boolean
--   language sql immutable set search_path to 'public' as $$ select true $$;
-- Les appareils non confirmes restent notes 'pending' : ils devront alors confirmer leur numero.
-- Un appareil refuse par l'equipe Zeyds ('revoked') reste bloque dans les deux cas.

create or replace function public.phone_confirmation_required()
returns boolean
language sql
immutable
set search_path to 'public'
as $$ select false $$;

create or replace function public.phone_access_ok(p_phone text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select public.bizzi_phone_canonical(p_phone) <> '' and public.phone_request_token_hash() is not null
    and case when public.phone_confirmation_required() then exists (
      select 1 from public.phone_devices d
      where d.phone_key = public.bizzi_phone_canonical(p_phone)
        and d.token_hash = public.phone_request_token_hash()
        and d.status = 'approved'
    ) else not exists (
      select 1 from public.phone_devices d
      where d.phone_key = public.bizzi_phone_canonical(p_phone)
        and d.token_hash = public.phone_request_token_hash()
        and d.status = 'revoked'
    ) end;
$$;

-- phone_claim : meme logique, seule la reponse tient compte de l'interrupteur.
do $do$
declare
  def text := pg_get_functiondef('public.phone_claim(text)'::regprocedure);
begin
  if def !~ 'phone_confirmation_required' then
    def := replace(def, $a$case when row_found.status = 'approved' then$a$,
      $b$case when row_found.status = 'approved' or (row_found.status = 'pending' and not public.phone_confirmation_required()) then$b$);
    if def !~ 'phone_confirmation_required' then raise exception 'phone_claim non modifiee'; end if;
    execute def;
  end if;
end;
$do$;

revoke execute on function public.phone_confirmation_required() from public, anon, anonymous, authenticated;

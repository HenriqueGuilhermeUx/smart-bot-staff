-- Teto diário + medição de custo das funções assistentes da Maya/Staff.
--
-- Aplica no Supabase do Staff (mesmo projeto de staff_web_actions).
-- Enquanto NÃO aplicada, as funções usam o fallback em memória da
-- instância (log `store:"memory"`) e nada quebra. Depois de aplicar,
-- recomenda-se STAFF_ASSISTANT_USAGE_REQUIRED=true no Netlify para o
-- teto virar fail-closed também quando o store cair.
--
-- Privacidade: só hash do sujeito (sha256 truncado, por produto),
-- contagens, tokens e custo estimado. Nenhum conteúdo de conversa,
-- nenhum dado clínico/financeiro, nenhum id cru de usuário.
-- Acesso: somente service_role (funções Netlify). RLS ligada sem
-- policies para anon/authenticated = ninguém mais lê nem escreve.

begin;

create table if not exists public.staff_assistant_usage_daily (
  product text not null check (product ~ '^[a-z0-9_-]{1,40}$'),
  day date not null,
  subject_hash text not null check (subject_hash ~ '^[a-f0-9]{16,64}$'),
  requests integer not null default 0 check (requests >= 0),
  blocked_requests integer not null default 0 check (blocked_requests >= 0),
  prompt_tokens bigint not null default 0 check (prompt_tokens >= 0),
  completion_tokens bigint not null default 0 check (completion_tokens >= 0),
  estimated_cost_usd numeric(14, 8) not null default 0 check (estimated_cost_usd >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (product, day, subject_hash)
);

create index if not exists staff_assistant_usage_daily_product_day_idx
  on public.staff_assistant_usage_daily (product, day);

alter table public.staff_assistant_usage_daily enable row level security;

revoke all privileges on table public.staff_assistant_usage_daily
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.staff_assistant_usage_daily to service_role;

comment on table public.staff_assistant_usage_daily is
  'Uso diário agregado das assistentes Maya/Staff por produto e sujeito hasheado: teto de custo + medição. Sem conteúdo de conversa.';
comment on column public.staff_assistant_usage_daily.subject_hash is
  'sha256 truncado de produto+sujeito (usuário/workspace). Não é PII reversível e não concede acesso.';
comment on column public.staff_assistant_usage_daily.estimated_cost_usd is
  'Custo estimado por preço público de lista do modelo; não é fatura.';

-- Consome 1 unidade do teto (usuário + produto) atomicamente.
-- Advisory lock por produto/dia serializa a checagem do teto do produto
-- (soma das linhas) com o incremento — sem corrida entre instâncias.
create or replace function public.staff_assistant_usage_consume(
  p_product text,
  p_subject_hash text,
  p_day date,
  p_user_limit integer,
  p_product_limit integer
)
returns table (
  allowed boolean,
  reason text,
  user_count integer,
  product_count integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_count integer;
  v_product_count integer;
begin
  if p_product is null or p_product !~ '^[a-z0-9_-]{1,40}$'
     or p_subject_hash is null or p_subject_hash !~ '^[a-f0-9]{16,64}$'
     or p_day is null
     or p_user_limit is null or p_user_limit < 0 or p_user_limit > 1000000
     or p_product_limit is null or p_product_limit < 0 or p_product_limit > 1000000 then
    raise exception 'invalid_assistant_usage_input';
  end if;

  perform pg_advisory_xact_lock(hashtext('staff_assistant_usage:' || p_product || ':' || p_day::text));

  select coalesce(sum(requests), 0)::integer
    into v_product_count
    from public.staff_assistant_usage_daily
   where product = p_product and day = p_day;

  select coalesce(requests, 0)
    into v_user_count
    from public.staff_assistant_usage_daily
   where product = p_product and day = p_day and subject_hash = p_subject_hash;
  v_user_count := coalesce(v_user_count, 0);

  if v_user_count >= p_user_limit then
    insert into public.staff_assistant_usage_daily (product, day, subject_hash, blocked_requests)
    values (p_product, p_day, p_subject_hash, 1)
    on conflict (product, day, subject_hash)
    do update set blocked_requests = public.staff_assistant_usage_daily.blocked_requests + 1,
                  updated_at = now();
    return query select false, 'user_daily_limit'::text, v_user_count, v_product_count;
    return;
  end if;

  if v_product_count >= p_product_limit then
    insert into public.staff_assistant_usage_daily (product, day, subject_hash, blocked_requests)
    values (p_product, p_day, p_subject_hash, 1)
    on conflict (product, day, subject_hash)
    do update set blocked_requests = public.staff_assistant_usage_daily.blocked_requests + 1,
                  updated_at = now();
    return query select false, 'product_daily_limit'::text, v_user_count, v_product_count;
    return;
  end if;

  insert into public.staff_assistant_usage_daily (product, day, subject_hash, requests)
  values (p_product, p_day, p_subject_hash, 1)
  on conflict (product, day, subject_hash)
  do update set requests = public.staff_assistant_usage_daily.requests + 1,
                updated_at = now();

  return query select true, null::text, v_user_count + 1, v_product_count + 1;
end;
$$;

-- Registra tokens/custo da chamada já consumida (agregado do dia).
create or replace function public.staff_assistant_usage_record(
  p_product text,
  p_subject_hash text,
  p_day date,
  p_prompt_tokens bigint,
  p_completion_tokens bigint,
  p_estimated_cost_usd numeric
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_product is null or p_product !~ '^[a-z0-9_-]{1,40}$'
     or p_subject_hash is null or p_subject_hash !~ '^[a-f0-9]{16,64}$'
     or p_day is null then
    raise exception 'invalid_assistant_usage_input';
  end if;

  insert into public.staff_assistant_usage_daily (
    product, day, subject_hash, prompt_tokens, completion_tokens, estimated_cost_usd
  )
  values (
    p_product, p_day, p_subject_hash,
    greatest(coalesce(p_prompt_tokens, 0), 0),
    greatest(coalesce(p_completion_tokens, 0), 0),
    greatest(coalesce(p_estimated_cost_usd, 0), 0)
  )
  on conflict (product, day, subject_hash)
  do update set
    prompt_tokens = public.staff_assistant_usage_daily.prompt_tokens
      + greatest(coalesce(p_prompt_tokens, 0), 0),
    completion_tokens = public.staff_assistant_usage_daily.completion_tokens
      + greatest(coalesce(p_completion_tokens, 0), 0),
    estimated_cost_usd = public.staff_assistant_usage_daily.estimated_cost_usd
      + greatest(coalesce(p_estimated_cost_usd, 0), 0),
    updated_at = now();
end;
$$;

revoke all on function public.staff_assistant_usage_consume(text, text, date, integer, integer)
  from public, anon, authenticated;
revoke all on function public.staff_assistant_usage_record(text, text, date, bigint, bigint, numeric)
  from public, anon, authenticated;
grant execute on function public.staff_assistant_usage_consume(text, text, date, integer, integer)
  to service_role;
grant execute on function public.staff_assistant_usage_record(text, text, date, bigint, bigint, numeric)
  to service_role;

commit;

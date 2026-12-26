-- Service-only exchange tables. Auth users are created by Supabase Auth.
create schema if not exists px;
revoke all on schema px from public, anon, authenticated;
create table px.version (lock_key boolean primary key check(lock_key), revision bigint not null);
insert into px.version values(true,0);

create table px.accounts (
  id text primary key,
  data jsonb not null check (data->>'id' = id),
  balance bigint generated always as ((data->>'balance')::bigint) stored not null check(balance>=0)
);
create table px.markets (
  id text primary key, data jsonb not null check(data->>'id'=id),
  closes_at bigint generated always as ((data->>'ends')::bigint) stored not null,
  result integer generated always as ((data->>'result')::integer) stored
);
create table px.positions (
  account text references px.accounts, market text references px.markets,
  outcome integer, side text check(side in ('YES','NO')),
  lots bigint not null check(lots>0), cost bigint not null check(cost>=0),
  primary key(account,market,outcome,side)
);
create table px.entries (
  id text primary key, seq bigint generated always as identity unique,
  data jsonb not null check(data->>'id'=id),
  account text generated always as (data->>'user') stored not null references px.accounts,
  market text generated always as (data->>'market') stored not null references px.markets,
  outcome integer generated always as ((data->>'option')::integer) stored not null,
  side text generated always as (data->>'side') stored not null check (side in ('YES','NO')),
  kind text generated always as (data->>'type') stored not null check(kind in ('buy','sell','settle')),
  amount bigint generated always as ((data->>'amount')::bigint) stored not null check(amount>=0)
);
create unique index single_settlement on px.entries(account,market,outcome,side) where kind='settle';
create index account_history on px.entries(account,seq desc);
create index market_history on px.entries(market,seq desc);
create table px.comments(id text primary key, data jsonb not null,
  market text generated always as (data->>'market') stored not null references px.markets);
create table px.commands(id text primary key);
create function public.px_read() returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'revision',revision,
  'markets',coalesce((select jsonb_agg(data order by (data->>'created')::bigint desc) from px.markets),'[]'),
  'users',coalesce((select jsonb_agg(data) from px.accounts),'[]'),
  'positions',coalesce((select jsonb_agg(jsonb_build_object('user',account,'market',market,'option',outcome,'side',side,'lots',lots,'cost',cost)) from px.positions),'[]'),
  'entries',coalesce((select jsonb_agg(data order by seq) from px.entries),'[]'),
  'comments',coalesce((select jsonb_agg(data order by (data->>'time')::bigint desc) from px.comments),'[]'),
  'requests',coalesce((select jsonb_agg(id) from px.commands),'[]')
 ) from px.version where lock_key;
$$;

-- Each command is one transaction. Changed account/market records plus new
-- journal entries travel together; stale writers must replay on fresh data.
create function public.px_commit(expected bigint, patch jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update px.version set revision=revision+1 where lock_key and revision=expected;
 if not found then return false; end if;
 insert into px.commands select value from jsonb_array_elements_text(patch->'requests');
 insert into px.accounts select x->>'id',x from jsonb_array_elements(patch->'users') x
 on conflict (id) do update set data=excluded.data;
 insert into px.markets select x->>'id',x from jsonb_array_elements(patch->'markets') x
 on conflict (id) do update set data=excluded.data where px.markets.result is null;
 if patch ? 'positions' then
  delete from px.positions;
  insert into px.positions select x->>'user',x->>'market',(x->>'option')::integer,x->>'side',
     (x->>'lots')::bigint,(x->>'cost')::bigint from jsonb_array_elements(patch->'positions') x;
 end if;
 insert into px.entries(id,data) select x->>'id',x from jsonb_array_elements(patch->'entries') x;
 insert into px.comments(id,data) select x->>'id',x from jsonb_array_elements(patch->'comments') x;
 return true;
end $$;
revoke all on function public.px_read() from public, anon, authenticated;
revoke all on function public.px_commit(bigint,jsonb) from public, anon, authenticated;
grant execute on function public.px_read() to service_role;
grant execute on function public.px_commit(bigint,jsonb) to service_role;

-- TelegramHub schema. Everything is prefixed th_ so it can live in an existing project.
-- RLS is on with zero policies: only the service role (the Worker) can read or write.
-- All functions take the time as unix seconds (p_now) so behaviour is testable.

create table public.th_app_config (
  key text primary key,
  value text not null
);

create table public.th_business_connections (
  id text primary key,
  owner_user_id bigint not null,
  owner_chat_id bigint not null,
  can_reply boolean not null,
  is_enabled boolean not null,
  updated_at timestamptz not null
);

create table public.th_customers (
  id uuid primary key default gen_random_uuid(),
  group_id bigint not null,
  business_connection_id text not null,
  chat_id bigint not null,
  telegram_user_id bigint not null,
  first_name text not null,
  last_name text,
  username text,
  language_code text,
  thread_id bigint,
  topic_state text not null default 'creating' check (topic_state in ('creating', 'open', 'closed')),
  info_message_id bigint,
  last_inbound_at timestamptz not null,
  window_expires_at timestamptz not null,
  flood_alerted_at timestamptz,
  created_at timestamptz not null,
  -- Keyed by chat, not by connection id: reconnecting the bot must reuse the topic.
  unique (group_id, chat_id),
  unique (group_id, thread_id)
);
create index th_customers_expiry on public.th_customers (group_id, topic_state, window_expires_at);

create table public.th_messages (
  id bigint generated always as identity primary key,
  customer_id uuid not null references public.th_customers (id) on delete cascade,
  direction text not null check (direction in ('in', 'out', 'owner_phone')),
  customer_msg_id bigint,
  group_msg_id bigint,
  sender_telegram_id bigint,
  kind text not null,
  text text,
  file_id text,
  status text not null check (status in ('sending', 'sent', 'failed', 'dropped')),
  error text,
  created_at timestamptz not null,
  unique (customer_id, customer_msg_id),
  unique (customer_id, group_msg_id)
);
create index th_messages_recent on public.th_messages (customer_id, created_at);
create index th_messages_created on public.th_messages (created_at);

create table public.th_inbound_updates (
  update_id bigint primary key,
  chat_key text not null,
  payload jsonb,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null,
  locked_until timestamptz,
  last_error text,
  received_at timestamptz not null
);
create index th_inbound_open on public.th_inbound_updates (chat_key, update_id)
  where status in ('pending', 'processing', 'failed');
create index th_inbound_received on public.th_inbound_updates (received_at);

alter table public.th_app_config enable row level security;
alter table public.th_business_connections enable row level security;
alter table public.th_customers enable row level security;
alter table public.th_messages enable row level security;
alter table public.th_inbound_updates enable row level security;

-- Queue ----------------------------------------------------------------------

create function public.th_enqueue_update(p_update_id bigint, p_chat_key text, p_payload jsonb, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_inbound_updates (update_id, chat_key, payload, next_attempt_at, received_at)
  values (p_update_id, p_chat_key, p_payload, to_timestamp(p_now), to_timestamp(p_now))
  on conflict (update_id) do nothing;
  return to_jsonb(found);
end $$;

-- Hands out the oldest unfinished update of a chat. Returns {busy: true} while
-- someone else is working on it, and null if there is nothing to do yet
-- (empty, or backing off). This is what keeps a chat in order.
create function public.th_claim_next(p_chat_key text, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare v public.th_inbound_updates%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext(p_chat_key));
  select * into v from public.th_inbound_updates
    where chat_key = p_chat_key and status in ('pending', 'processing', 'failed')
    order by update_id limit 1;
  if not found then return null; end if;
  if v.status = 'processing' and v.locked_until > to_timestamp(p_now) then
    return jsonb_build_object('busy', true);
  end if;
  if v.next_attempt_at > to_timestamp(p_now) then return null; end if;
  update public.th_inbound_updates
    set status = 'processing', attempts = attempts + 1, locked_until = to_timestamp(p_now + 60)
    where update_id = v.update_id
    returning * into v;
  return jsonb_build_object('update_id', v.update_id, 'payload', v.payload, 'attempts', v.attempts);
end $$;

-- Fenced to the claim: a worker whose lease expired (and whose update was
-- reclaimed, so attempts moved on) can no longer complete or fail it.
create function public.th_complete_update(p_update_id bigint, p_attempts int)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_inbound_updates
    set status = 'done', payload = null, locked_until = null, last_error = null
    where update_id = p_update_id and status = 'processing' and attempts = p_attempts;
  return null;
end $$;

create function public.th_fail_update(
  p_update_id bigint, p_attempts int, p_error text, p_retry_at bigint, p_count_attempt boolean, p_max_attempts int)
returns jsonb language plpgsql set search_path = '' as $$
declare v_status text;
begin
  update public.th_inbound_updates
    set attempts = case when p_count_attempt then attempts else greatest(attempts - 1, 0) end,
        status = case when p_count_attempt and attempts >= p_max_attempts then 'dead' else 'failed' end,
        next_attempt_at = to_timestamp(p_retry_at),
        locked_until = null,
        last_error = left(p_error, 200)
    where update_id = p_update_id and status = 'processing' and attempts = p_attempts
    returning status into v_status;
  return jsonb_build_object('dead', coalesce(v_status = 'dead', false));
end $$;

create function public.th_due_chat_keys(p_now bigint, p_limit int)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(d.chat_key order by d.update_id), '[]'::jsonb) from (
    select h.chat_key, h.update_id from (
      select distinct on (chat_key) chat_key, update_id, status, next_attempt_at, locked_until
      from public.th_inbound_updates
      where status in ('pending', 'processing', 'failed')
      order by chat_key, update_id
    ) h
    where h.next_attempt_at <= to_timestamp(p_now)
      and (h.status <> 'processing' or h.locked_until <= to_timestamp(p_now))
    order by h.update_id
    limit p_limit
  ) d
$$;

-- Business connections -------------------------------------------------------

create function public.th_get_connection(p_id text)
returns jsonb language sql set search_path = '' as $$
  select to_jsonb(c) - 'updated_at' from public.th_business_connections c where c.id = p_id
$$;

create function public.th_upsert_connection(
  p_id text, p_owner_user_id bigint, p_owner_chat_id bigint, p_can_reply boolean, p_is_enabled boolean, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_business_connections (id, owner_user_id, owner_chat_id, can_reply, is_enabled, updated_at)
  values (p_id, p_owner_user_id, p_owner_chat_id, p_can_reply, p_is_enabled, to_timestamp(p_now))
  on conflict (id) do update set
    owner_user_id = excluded.owner_user_id, owner_chat_id = excluded.owner_chat_id,
    can_reply = excluded.can_reply, is_enabled = excluded.is_enabled, updated_at = excluded.updated_at;
  return null;
end $$;

-- Customers ------------------------------------------------------------------

create function public.th_customer_json(c public.th_customers)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'business_connection_id', c.business_connection_id, 'chat_id', c.chat_id,
    'first_name', c.first_name, 'last_name', c.last_name, 'username', c.username,
    'language_code', c.language_code, 'thread_id', c.thread_id, 'topic_state', c.topic_state,
    'window_expires_at', floor(extract(epoch from c.window_expires_at))::bigint,
    'created_at', floor(extract(epoch from c.created_at))::bigint)
$$;

-- One round trip for everything an incoming customer message needs.
create function public.th_inbound_context(
  p_group_id bigint, p_connection_id text, p_chat_id bigint, p_user jsonb, p_message_ts bigint,
  p_customer_msg_id bigint, p_reply_to bigint, p_flood_limit int, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare
  c public.th_customers%rowtype;
  v_duplicate boolean;
  v_reply bigint;
  v_flood boolean := false;
  v_flood_alert boolean := false;
begin
  insert into public.th_customers as t (
    group_id, business_connection_id, chat_id, telegram_user_id, first_name, last_name, username,
    language_code, last_inbound_at, window_expires_at, created_at)
  values (
    p_group_id, p_connection_id, p_chat_id, (p_user ->> 'id')::bigint,
    coalesce(p_user ->> 'first_name', 'Customer'), p_user ->> 'last_name', p_user ->> 'username',
    p_user ->> 'language_code', to_timestamp(p_message_ts), to_timestamp(p_message_ts + 86400),
    to_timestamp(p_now))
  on conflict (group_id, chat_id) do update set
    business_connection_id = excluded.business_connection_id,
    first_name = excluded.first_name, last_name = excluded.last_name,
    username = excluded.username, language_code = excluded.language_code,
    -- greatest(): a delayed old message must never move the window backwards.
    last_inbound_at = greatest(t.last_inbound_at, excluded.last_inbound_at),
    window_expires_at = greatest(t.window_expires_at, excluded.window_expires_at)
  returning * into c;

  v_duplicate := exists (
    select 1 from public.th_messages m where m.customer_id = c.id and m.customer_msg_id = p_customer_msg_id);

  select m.group_msg_id into v_reply from public.th_messages m
    where m.customer_id = c.id and m.customer_msg_id = p_reply_to;

  if not v_duplicate and (
    select count(*) from public.th_messages m
    where m.customer_id = c.id and m.direction = 'in' and m.created_at > to_timestamp(p_now - 60)
  ) >= p_flood_limit then
    v_flood := true;
    if c.flood_alerted_at is null or c.flood_alerted_at <= to_timestamp(p_now - 60) then
      v_flood_alert := true;
      update public.th_customers set flood_alerted_at = to_timestamp(p_now) where id = c.id;
    end if;
  end if;

  return jsonb_build_object(
    'customer', public.th_customer_json(c), 'duplicate', v_duplicate, 'reply_group_msg_id', v_reply,
    'flood', v_flood, 'flood_alert', v_flood_alert);
end $$;

create function public.th_find_customer_by_chat(p_group_id bigint, p_chat_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_customer_json(c) from public.th_customers c
  where c.group_id = p_group_id and c.chat_id = p_chat_id
$$;

create function public.th_find_customer_by_thread(p_group_id bigint, p_thread_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_customer_json(c) from public.th_customers c
  where c.group_id = p_group_id and c.thread_id = p_thread_id
$$;

create function public.th_set_topic(p_customer_id uuid, p_thread_id bigint, p_state text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set thread_id = p_thread_id, topic_state = p_state where id = p_customer_id;
  return null;
end $$;

create function public.th_set_info_message(p_customer_id uuid, p_message_id bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set info_message_id = p_message_id where id = p_customer_id;
  return null;
end $$;

create function public.th_expired_customers(p_group_id bigint, p_now bigint, p_limit int)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(public.th_customer_json(c)), '[]'::jsonb)
  from public.th_customers c
  where c.id in (
    select id from public.th_customers
    where group_id = p_group_id and topic_state = 'open' and thread_id is not null
      and window_expires_at <= to_timestamp(p_now)
    order by window_expires_at limit p_limit)
$$;

-- Returns false if the customer wrote again while the topic was being closed.
create function public.th_mark_closed(p_customer_id uuid, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set topic_state = 'closed'
    where id = p_customer_id and window_expires_at <= to_timestamp(p_now);
  return to_jsonb(found);
end $$;

-- Messages -------------------------------------------------------------------

create function public.th_message_json(m public.th_messages)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', m.id, 'direction', m.direction, 'customer_msg_id', m.customer_msg_id,
    'group_msg_id', m.group_msg_id, 'kind', m.kind, 'text', m.text, 'file_id', m.file_id, 'status', m.status)
$$;

create function public.th_find_by_customer_msg(p_customer_id uuid, p_customer_msg_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_message_json(m) from public.th_messages m
  where m.customer_id = p_customer_id and m.customer_msg_id = p_customer_msg_id
$$;

create function public.th_find_by_group_msg(p_customer_id uuid, p_group_msg_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_message_json(m) from public.th_messages m
  where m.customer_id = p_customer_id and m.group_msg_id = p_group_msg_id
$$;

create function public.th_record_message(p_message jsonb, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_messages (
    customer_id, direction, customer_msg_id, group_msg_id, sender_telegram_id, kind, text, file_id, status, created_at)
  values (
    (p_message ->> 'customer_id')::uuid, p_message ->> 'direction', (p_message ->> 'customer_msg_id')::bigint,
    (p_message ->> 'group_msg_id')::bigint, (p_message ->> 'sender_telegram_id')::bigint,
    p_message ->> 'kind', p_message ->> 'text', p_message ->> 'file_id', 'sent', to_timestamp(p_now))
  on conflict do nothing;
  return null;
end $$;

-- Written before sending to the customer, so a retry can never send twice.
create function public.th_reserve_outbound(
  p_customer_id uuid, p_group_msg_id bigint, p_sender_id bigint, p_kind text, p_text text, p_file_id text, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare m public.th_messages%rowtype;
begin
  insert into public.th_messages (
    customer_id, direction, group_msg_id, sender_telegram_id, kind, text, file_id, status, created_at)
  values (p_customer_id, 'out', p_group_msg_id, p_sender_id, p_kind, p_text, p_file_id, 'sending', to_timestamp(p_now))
  on conflict (customer_id, group_msg_id) do nothing
  returning * into m;
  if found then
    return jsonb_build_object('state', 'reserved', 'message', public.th_message_json(m));
  end if;
  select * into m from public.th_messages where customer_id = p_customer_id and group_msg_id = p_group_msg_id;
  return jsonb_build_object('state', 'exists', 'message', public.th_message_json(m));
end $$;

create function public.th_finish_outbound(p_id bigint, p_status text, p_customer_msg_id bigint, p_error text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_messages
    set status = p_status, customer_msg_id = p_customer_msg_id, error = left(p_error, 200)
    where id = p_id;
  return null;
end $$;

create function public.th_release_outbound(p_id bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  delete from public.th_messages where id = p_id and status = 'sending';
  return null;
end $$;

create function public.th_update_message(p_id bigint, p_text text, p_file_id text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_messages set text = p_text, file_id = p_file_id where id = p_id;
  return null;
end $$;

-- Config and retention -------------------------------------------------------

create function public.th_config_get(p_key text)
returns jsonb language sql set search_path = '' as $$
  select to_jsonb(value) from public.th_app_config where key = p_key
$$;

-- Returns whichever value won, so two racing writers agree.
create function public.th_config_set_if_absent(p_key text, p_value text)
returns jsonb language plpgsql set search_path = '' as $$
declare v text;
begin
  insert into public.th_app_config (key, value) values (p_key, p_value) on conflict (key) do nothing;
  select value into v from public.th_app_config where key = p_key;
  return to_jsonb(v);
end $$;

create function public.th_config_delete(p_key text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  delete from public.th_app_config where key = p_key;
  return null;
end $$;

create function public.th_purge(p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare v_messages int; v_updates int;
begin
  delete from public.th_messages where created_at < to_timestamp(p_now - 90 * 86400);
  get diagnostics v_messages = row_count;
  -- Only finished updates: a pending or processing one is still owed work.
  delete from public.th_inbound_updates
    where status in ('done', 'dead') and received_at < to_timestamp(p_now - 7 * 86400);
  get diagnostics v_updates = row_count;
  return jsonb_build_object('messages', v_messages, 'updates', v_updates);
end $$;

-- Privileges -----------------------------------------------------------------

revoke all on table
  public.th_app_config, public.th_business_connections, public.th_customers,
  public.th_messages, public.th_inbound_updates
from anon, authenticated;

grant usage on schema public to service_role;
grant select, insert, update, delete on table
  public.th_app_config, public.th_business_connections, public.th_customers,
  public.th_messages, public.th_inbound_updates
to service_role;

do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as signature from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'th\_%'
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.signature);
    execute format('grant execute on function %s to service_role', f.signature);
  end loop;
end $$;

-- Identity sequences get Supabase's default grants; take them back too.
do $$
declare s record;
begin
  for s in
    select n.nspname, c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'S' and c.relname like 'th\_%'
  loop
    execute format('revoke all on sequence %I.%I from anon, authenticated', s.nspname, s.relname);
  end loop;
end $$;

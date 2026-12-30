-- presence. - invitation links, and a safe copy of everybody's seeks
-- Paste into Supabase > SQL Editor > Run. Safe to run again.
--
-- No phone number is stored here. Guests are scrambled on the host's phone, with a
-- key that is only in the link. Seeks are kept under a random key.

create table if not exists presence_keep (
  key   text primary key,
  data  jsonb not null,
  at    date not null default current_date
);

create table if not exists presence_links (
  id        text primary key,
  private   boolean not null,
  data      jsonb not null,
  host      text not null default '',
  strangers int not null default 0,
  closed    boolean not null default false,
  until     date not null
);

create table if not exists presence_guests (
  link    text not null references presence_links(id) on delete cascade,
  who     text not null,
  phone   text,                       -- the one phone this guest opened it on
  state   text not null default 'invited' check (state in ('invited', 'opened', 'going', 'no')),
  name    text not null default '',
  second  int not null default 0,     -- tries from another phone
  primary key (link, who)
);

alter table presence_keep   enable row level security;
alter table presence_links  enable row level security;
alter table presence_guests enable row level security;

-- ---------- seeks ----------
create or replace function presence_keep_put(p_key text, p_data jsonb) returns void language sql as $$
  insert into presence_keep values (p_key, p_data, current_date)
  on conflict (key) do update set data = excluded.data, at = excluded.at;
$$;
create or replace function presence_keep_get(p_key text) returns jsonb language sql as $$
  update presence_keep set at = current_date where key = p_key returning data;
$$;
create or replace function presence_keep_drop(p_key text) returns void language sql as $$
  delete from presence_keep where key = p_key;
$$;

-- ---------- links ----------
create or replace function presence_link_make(p_id text, p_private boolean, p_data jsonb, p_host text, p_until date) returns boolean
language plpgsql as $$
begin
  insert into presence_links (id, private, data, host, until) values (p_id, p_private, p_data, p_host, p_until) on conflict do nothing;
  return found;
end $$;

-- A public link opens for everybody. Of a private one it only says that it is private.
create or replace function presence_link_look(p_id text) returns jsonb language sql stable as $$
  select case when closed or until < current_date then jsonb_build_object('is', 'over')
              when private then jsonb_build_object('is', 'private')
              else jsonb_build_object('is', 'public', 'data', data) end
  from presence_links where id = p_id
$$;

-- A guest knocks. First knock ties the number to this phone.
create or replace function presence_guest_open(p_id text, p_who text, p_phone text) returns jsonb
language plpgsql as $$
declare l presence_links; g presence_guests;
begin
  select * into l from presence_links where id = p_id and private;
  if not found or l.until < current_date then return jsonb_build_object('is', 'over'); end if;
  select * into g from presence_guests where link = p_id and who = p_who for update;
  if not found then
    update presence_links set strangers = strangers + 1 where id = p_id;
    return jsonb_build_object('is', 'stranger');
  end if;
  if g.phone is not null and g.phone <> p_phone then
    update presence_guests set second = second + 1 where link = p_id and who = p_who;
    return jsonb_build_object('is', 'second');
  end if;
  if l.closed then return jsonb_build_object('is', 'cancelled'); end if;
  if g.phone is null then
    update presence_guests set phone = p_phone, state = case when state = 'invited' then 'opened' else state end
    where link = p_id and who = p_who returning * into g;
  end if;
  return jsonb_build_object('is', 'guest', 'state', g.state,
    'data', case when g.state = 'going' then l.data else l.data - 'address' - 'lat' - 'lng' end);
end $$;

create or replace function presence_guest_answer(p_id text, p_who text, p_phone text, p_going boolean, p_name text) returns jsonb
language plpgsql as $$
begin
  update presence_guests g set state = case when p_going then 'going' else 'no' end, name = p_name
  from presence_links l where g.link = p_id and g.who = p_who and g.phone = p_phone
    and l.id = g.link and not l.closed and l.until >= current_date;
  if not found then return jsonb_build_object('is', 'over'); end if;
  return presence_guest_open(p_id, p_who, p_phone);
end $$;

-- ---------- for the host ----------
create or replace function presence_host_view(p_id text, p_host text) returns jsonb language sql stable as $$
  select jsonb_build_object('closed', l.closed, 'strangers', l.strangers, 'guests',
    coalesce((select jsonb_agg(jsonb_build_object('who', who, 'state', state, 'name', name, 'second', second))
              from presence_guests where link = l.id), '[]'))
  from presence_links l where l.id = p_id and l.host = p_host and l.private
$$;
-- p_do: add (many), remove, free (let this guest open it on a new phone), close, seen (alarms read)
create or replace function presence_host_do(p_id text, p_host text, p_do text, p_who jsonb) returns jsonb
language plpgsql as $$
begin
  perform 1 from presence_links where id = p_id and host = p_host and private for update;
  if not found then return null; end if;
  if p_do = 'add' then
    insert into presence_guests (link, who) select p_id, x from jsonb_array_elements_text(p_who) x on conflict do nothing;
    if (select count(*) from presence_guests where link = p_id) > 300 then raise exception 'too many guests'; end if;
  elsif p_do = 'remove' then
    delete from presence_guests where link = p_id and who in (select jsonb_array_elements_text(p_who));
  elsif p_do = 'free' then
    update presence_guests set phone = null, second = 0 where link = p_id and who in (select jsonb_array_elements_text(p_who));
  elsif p_do = 'close' then
    update presence_links set closed = true where id = p_id;
  elsif p_do = 'seen' then
    update presence_links set strangers = 0 where id = p_id;
    update presence_guests set second = 0 where link = p_id;
  end if;
  return presence_host_view(p_id, p_host);
end $$;

-- Links and guest lists go a week after the event, unused copies of seeks after 13 months
create or replace function presence_links_cleanup() returns void language sql as $$
  delete from presence_links where until < current_date - 7;
  delete from presence_keep where at < current_date - 395;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'presence_keep_put(text,jsonb)', 'presence_keep_get(text)', 'presence_keep_drop(text)',
    'presence_link_make(text,boolean,jsonb,text,date)', 'presence_link_look(text)',
    'presence_guest_open(text,text,text)', 'presence_guest_answer(text,text,text,boolean,text)',
    'presence_host_view(text,text)', 'presence_host_do(text,text,text,jsonb)', 'presence_links_cleanup()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
revoke all on presence_keep, presence_links, presence_guests from anon, authenticated;
grant all on presence_keep, presence_links, presence_guests to service_role;
notify pgrst, 'reload schema';

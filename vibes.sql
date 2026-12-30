-- presence. - shared vibe checks
-- Paste into Supabase > SQL Editor > Run. Safe to run again.
--
-- A vote is an event, a number from 0 to 100 and a time. Nothing says whose it is.

create table if not exists presence_votes (
  id     bigint generated always as identity primary key,
  event  text not null,
  value  smallint not null check (value between 0 and 100),
  at     timestamptz not null default now()
);
create index if not exists presence_votes_at on presence_votes(at);

alter table presence_votes enable row level security;

create or replace function presence_vote(p_event text, p_value int) returns void
language sql as $$
  insert into presence_votes (event, value) values (p_event, p_value);
  delete from presence_votes where at < now() - interval '90 days';
$$;

-- The last two hours: { event: [[value, minutes ago], ...] }, newest first
create or replace function presence_vibes() returns jsonb
language sql stable as $$
  select coalesce(jsonb_object_agg(event, v), '{}') from (
    select event, jsonb_agg(jsonb_build_array(value, ago) order by ago) as v from (
      select event, value, floor(extract(epoch from now() - at) / 60)::int as ago,
             row_number() over (partition by event order by at desc) as rn
      from presence_votes where at > now() - interval '2 hours'
    ) x where rn <= 300 group by event
  ) y
$$;

revoke all on function presence_vote(text, int), presence_vibes() from public, anon, authenticated;
grant execute on function presence_vote(text, int), presence_vibes() to service_role;
revoke all on presence_votes from anon, authenticated;
grant all on presence_votes to service_role;
notify pgrst, 'reload schema';

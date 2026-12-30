-- presence. - anonymous totals
-- Paste into Supabase > SQL Editor > Run. Safe to run again.
--
-- One table of daily totals. It holds no phone number, no ID and no name:
-- only "in this city, on this day, this happened so many times".

create table if not exists presence_usage (
  day     date not null,
  city    text not null default '',
  what    text not null,
  detail  text not null default '',
  n       integer not null default 0,
  primary key (day, city, what, detail)
);

-- Locked: only the backend's secret key gets in, never the public key in the app.
alter table presence_usage enable row level security;

create or replace function presence_today() returns date
language sql stable as $$ select (now() at time zone 'Europe/Budapest')::date $$;

create or replace function presence_count(p_rows jsonb) returns void
language sql as $$
  insert into presence_usage (day, city, what, detail, n)
  select presence_today(), r->>'c', r->>'w', coalesce(r->>'d', ''), sum((r->>'n')::int)
  from jsonb_array_elements(p_rows) r group by 2, 3, 4
  on conflict (day, city, what, detail) do update set n = presence_usage.n + excluded.n
$$;

-- Everything the dashboard shows, in one answer.
create or replace function presence_stats(p_days int, p_city text) returns jsonb
language plpgsql stable as $$
declare
  t date := presence_today();
  d0 date := presence_today() - p_days + 1;
  out jsonb;
begin
  with c as (
    select day, what, detail, sum(n)::int as n from presence_usage
    where p_city = '' or city = p_city group by 1, 2, 3
  ), daily as (
    select g::date as day,
      coalesce((select n from c where c.day = g::date and what = 'new' and detail = ''), 0) as fresh,
      coalesce((select n from c where c.day = g::date and what = 'back' and detail = ''), 0) as back
    from generate_series(d0, t, interval '1 day') g
  ), j as (
    -- totals per week of joining; "detail" is the Monday of that week
    select what, detail::date as wk, sum(n)::int as n from c
    where what in ('joined', 'ret_day', 'ret_week', 'ret_month', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6',
                   'days2', 'days4', 'days8', 'days20')
    group by 1, 2
  ), g as (
    select wk, n as size from j where what = 'joined'
  ), u as (
    select what, detail,
      coalesce(sum(n) filter (where day >= d0), 0) as n,
      coalesce(sum(n) filter (where day < d0), 0) as prev
    from c where day >= d0 - p_days
      and what not in (select distinct what from j)
    group by what, detail
  )
  select jsonb_build_object(
    'today', t, 'days', p_days,
    'everyone', (select coalesce(sum(size), 0) from g),
    'daily', (select jsonb_agg(jsonb_build_object('d', day, 'fresh', fresh, 'back', back) order by day) from daily),
    'month', (select coalesce(sum(n), 0) from c where what = 'month' and day >= date_trunc('month', t)::date),
    'monthPrev', (select coalesce(sum(n), 0) from c where what = 'month'
        and day >= (date_trunc('month', t) - interval '1 month')::date and day < date_trunc('month', t)::date),
    -- only groups whose waiting time is fully over
    'returned', (select jsonb_object_agg(r.k, jsonb_build_array(
        (select coalesce(sum(j.n), 0) from j where j.what = r.k and j.wk + 6 + r.wait < t),
        (select coalesce(sum(g.size), 0) from g where g.wk + 6 + r.wait < t)))
      from (values ('ret_day', 1), ('ret_week', 7), ('ret_month', 30)) as r(k, wait)),
    'freq', (select jsonb_agg((select coalesce(sum(j.n), 0) from j where j.what = f.k) order by f.i)
      from (values (1, 'days2'), (2, 'days4'), (3, 'days8'), (4, 'days20')) as f(i, k)),
    'cohorts', coalesce((select jsonb_agg(jsonb_build_object('wk', g.wk, 'size', g.size, 'k',
        (select jsonb_agg(case when g.wk + 6 + 7 * i + 6 < t
            then coalesce((select j.n from j where j.wk = g.wk and j.what = 'w' || i), 0) end order by i)
         from generate_series(1, 6) i)) order by g.wk)
      from g where g.wk >= date_trunc('week', t)::date - 49), '[]'),
    'usage', coalesce((select jsonb_object_agg(what, jsonb_build_array(n, prev)) from u where detail = ''), '{}'),
    'details', coalesce((select jsonb_agg(jsonb_build_array(what, detail, n)) from (
        select what, detail, n, row_number() over (partition by what order by n desc, detail) as rn
        from u where detail <> '' and n > 0) q where rn <= 60), '[]'),
    'cities', (select coalesce(jsonb_agg(city order by city), '[]') from
        (select distinct city from presence_usage where city <> '') q)
  ) into out;
  return out;
end $$;

revoke all on function presence_count(jsonb), presence_stats(int, text) from public, anon, authenticated;
grant execute on function presence_count(jsonb), presence_stats(int, text) to service_role;
revoke all on presence_usage from anon, authenticated;
grant all on presence_usage to service_role;
notify pgrst, 'reload schema';

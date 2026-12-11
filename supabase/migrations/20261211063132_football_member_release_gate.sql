-- Keep football member release disabled by default and enforce it at the data RPC layer.
-- The football UI currently reads footballRecords from the shared prediction-ledger dataset.
-- Preserve the existing NBA records release filter unchanged.

create table if not exists public.football_access_settings (
  singleton boolean primary key default true check (singleton),
  members_enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

insert into public.football_access_settings(singleton, members_enabled)
values (true, false)
on conflict (singleton) do nothing;

alter table public.football_access_settings enable row level security;
revoke all on public.football_access_settings from anon, authenticated;

create or replace function public.get_football_member_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select s.members_enabled
    from public.football_access_settings s
    where s.singleton = true
  ), false);
$$;

revoke all on function public.get_football_member_access() from public, anon;
grant execute on function public.get_football_member_access() to authenticated;

create or replace function public.admin_set_football_member_access(p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if not public.is_admin() then
    raise exception 'Administrator permission required' using errcode = '42501';
  end if;

  update public.football_access_settings
  set members_enabled = coalesce(p_enabled, false),
      updated_at = now(),
      updated_by = auth.uid()
  where singleton = true;

  if not found then
    insert into public.football_access_settings(singleton, members_enabled, updated_at, updated_by)
    values (true, coalesce(p_enabled, false), now(), auth.uid());
  end if;

  return coalesce(p_enabled, false);
end;
$$;

revoke all on function public.admin_set_football_member_access(boolean) from public, anon;
grant execute on function public.admin_set_football_member_access(boolean) to authenticated;

create or replace function public.get_member_dataset(p_dataset_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_is_admin boolean := false;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  v_is_admin := public.is_admin();

  if not v_is_admin and not public.has_active_membership() then
    raise exception 'Active membership required' using errcode = '42501';
  end if;

  if p_dataset_key not in (
    'odds','odds-history','team-form','injuries','rosters',
    'team-metrics','backtest','prediction-ledger'
  ) then
    raise exception 'Unknown dataset' using errcode = '22023';
  end if;

  select d.payload into v_payload
  from public.member_datasets d
  where d.dataset_key = p_dataset_key;

  if v_payload is null then
    raise exception 'Dataset not published yet' using errcode = 'P0002';
  end if;

  if p_dataset_key = 'prediction-ledger' then
    if not v_is_admin then
      -- Keep the existing NBA daily-release behavior.
      with records as materialized (
        select
          item as record,
          ((item->>'date')::timestamptz at time zone 'Asia/Taipei')::date as game_day,
          (item->>'date')::timestamptz as game_time
        from jsonb_array_elements(coalesce(v_payload->'records', '[]'::jsonb)) as source(item)
      ),
      daily_release as (
        select game_day, min(game_time) as first_game_time
        from records
        group by game_day
      ),
      released_records as (
        select r.record
        from records r
        join daily_release d using (game_day)
        where d.first_game_time <= now() + interval '24 hours'
      )
      select jsonb_set(
        v_payload,
        '{records}',
        coalesce((select jsonb_agg(record) from released_records), '[]'::jsonb),
        true
      ) into v_payload;

      -- Football records remain unavailable until the admin release switch is enabled.
      if not public.get_football_member_access() then
        v_payload := jsonb_set(v_payload, '{footballRecords}', '[]'::jsonb, true);
      else
        v_payload := jsonb_set(
          v_payload,
          '{footballRecords}',
          coalesce((
            select jsonb_agg(item)
            from jsonb_array_elements(coalesce(v_payload->'footballRecords', '[]'::jsonb)) as football(item)
            where (item->>'lockedAt')::timestamptz <= now()
              and (((item->>'date')::timestamptz at time zone 'Asia/Taipei')::date)
                    <= ((now() at time zone 'Asia/Taipei')::date + 1)
          ), '[]'::jsonb),
          true
        );
      end if;
    end if;
  end if;

  return v_payload;
end;
$$;

revoke all on function public.get_member_dataset(text) from public, anon;
grant execute on function public.get_member_dataset(text) to authenticated;

-- Chunked prediction ledger (2027-01-01).
--
-- Why: the prediction ledger grew into a single 22.6 MB member_datasets
-- row. Every service-role upsert of that row died with HTTP 520 / read
-- timeouts, which blocked the 21:00 freeze publish and, because the
-- publisher aborted on ledger failure, also starved the odds datasets.
-- The publisher now splits the ledger into small per-date chunk rows
-- (prediction-ledger:chunk:<taiwan-date>[:part] and
-- prediction-ledger:fchunk:<n> for football records) and stores only a
-- lightweight manifest under the original 'prediction-ledger' key.
--
-- This migration (apply once in the Supabase SQL Editor):
--   1. Allows the chunk dataset keys in the member_datasets CHECK.
--   2. Adds assembled_prediction_ledger(), which rebuilds the legacy
--      payload shape from manifest + chunks (and returns the stored
--      payload unchanged when no chunk manifest exists, so pre-chunk
--      data keeps working).
--   3. Re-points get_member_dataset() and get_member_prediction_ledger()
--      at the assembled payload; all membership checks, release windows
--      and field filtering are unchanged.

alter table public.member_datasets
  drop constraint if exists member_datasets_dataset_key_check;

alter table public.member_datasets
  add constraint member_datasets_dataset_key_check check (
    dataset_key in (
      'odds','odds-history','team-form','injuries','rosters','team-metrics',
      'backtest','prediction-ledger','football-prediction-ledger'
    )
    or dataset_key like 'prediction-ledger:chunk:%'
    or dataset_key like 'prediction-ledger:fchunk:%'
  );

create or replace function public.assembled_prediction_ledger()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_key text;
  v_chunk jsonb;
  v_records jsonb;
  v_football jsonb;
begin
  select d.payload into v_payload
  from public.member_datasets d
  where d.dataset_key = 'prediction-ledger';

  if v_payload is null
     or coalesce(v_payload->>'ledgerFormat', '') <> 'chunked-v1' then
    return v_payload;
  end if;

  v_records := '[]'::jsonb;
  for v_key in
    select jsonb_array_elements_text(coalesce(v_payload->'chunkKeys', '[]'::jsonb))
  loop
    select c.payload->'records' into v_chunk
    from public.member_datasets c
    where c.dataset_key = v_key;
    v_records := v_records || coalesce(v_chunk, '[]'::jsonb);
  end loop;
  v_payload := jsonb_set(v_payload, '{records}', v_records, true);

  if v_payload ? 'footballChunkKeys' then
    v_football := '[]'::jsonb;
    for v_key in
      select jsonb_array_elements_text(coalesce(v_payload->'footballChunkKeys', '[]'::jsonb))
    loop
      select c.payload->'records' into v_chunk
      from public.member_datasets c
      where c.dataset_key = v_key;
      v_football := v_football || coalesce(v_chunk, '[]'::jsonb);
    end loop;
    v_payload := jsonb_set(v_payload, '{footballRecords}', v_football, true);
  end if;

  return v_payload;
end;
$$;

revoke all on function public.assembled_prediction_ledger() from public, anon, authenticated;

-- get_member_dataset(): identical to the 202612200001 version (work_mem,
-- daily release window, football filtering) except the prediction-ledger
-- payload comes from assembled_prediction_ledger().
create or replace function public.get_member_dataset(p_dataset_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set work_mem = '16MB'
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
    'odds',
    'odds-history',
    'team-form',
    'injuries',
    'rosters',
    'team-metrics',
    'backtest',
    'prediction-ledger'
  ) then
    raise exception 'Unknown dataset' using errcode = '22023';
  end if;

  if p_dataset_key = 'prediction-ledger' then
    v_payload := public.assembled_prediction_ledger();
  else
    select d.payload into v_payload
    from public.member_datasets d
    where d.dataset_key = p_dataset_key;
  end if;

  if v_payload is null then
    raise exception 'Dataset not published yet' using errcode = 'P0002';
  end if;

  if p_dataset_key = 'prediction-ledger' and not v_is_admin then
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

    if not public.get_football_member_access() then
      v_payload := jsonb_set(v_payload, '{footballRecords}', '[]'::jsonb, true);
    else
      v_payload := jsonb_set(
        v_payload,
        '{footballRecords}',
        coalesce((
          select jsonb_agg(item)
          from jsonb_array_elements(coalesce(v_payload->'footballRecords', '[]'::jsonb)) as football(item)
          where coalesce(item->>'competition', 'ucl') in ('ucl', 'premier', 'championship', 'leagueOne')
            and coalesce(item->>'source', '') <> 'retrospective_backfill'
            and (item->>'lockedAt')::timestamptz <= now()
        ), '[]'::jsonb),
        true
      );
    end if;
  end if;

  return v_payload;
end;
$$;

revoke all on function public.get_member_dataset(text) from public, anon;
grant execute on function public.get_member_dataset(text) to authenticated;

-- get_member_prediction_ledger(): identical to the 202612200002 version
-- except the payload comes from assembled_prediction_ledger().
create or replace function public.get_member_prediction_ledger(p_game_date date)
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

  v_payload := public.assembled_prediction_ledger();

  if v_payload is null then
    raise exception 'Prediction ledger is unavailable' using errcode = 'P0002';
  end if;

  if v_is_admin then
    return v_payload;
  end if;

  with day_records as materialized (
    select item as record, (item->>'date')::timestamptz as game_time
    from jsonb_array_elements(coalesce(v_payload->'records', '[]'::jsonb)) as source(item)
    where ((item->>'date')::timestamptz at time zone 'Asia/Taipei')::date = p_game_date
  ),
  day_release as (
    select min(game_time) as first_game_time from day_records
  ),
  released_records as (
    select record - 'analysisChangeHistory' as record from day_records
    where (select first_game_time from day_release) <= now() + interval '24 hours'
  )
  select jsonb_set(
    v_payload,
    '{records}',
    coalesce((select jsonb_agg(record) from released_records), '[]'::jsonb),
    true
  ) into v_payload;

  v_payload := jsonb_set(v_payload, '{footballRecords}', '[]'::jsonb, true);
  return v_payload;
end;
$$;

revoke all on function public.get_member_prediction_ledger(date) from public, anon;
grant execute on function public.get_member_prediction_ledger(date) to authenticated;

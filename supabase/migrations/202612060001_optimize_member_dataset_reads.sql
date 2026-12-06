-- Reduce repeated JSON parsing in member prediction-ledger reads.
-- Keep the same 24-hour whole-slate release rule and published-record filter.
create or replace function public.get_member_dataset(p_dataset_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if not public.has_active_membership() then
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

  select d.payload into v_payload
  from public.member_datasets d
  where d.dataset_key = p_dataset_key;

  if v_payload is null then
    raise exception 'Dataset not published yet' using errcode = 'P0002';
  end if;

  if p_dataset_key = 'prediction-ledger' and not public.is_admin() then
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
      where (
        r.record->>'analysisStatus' in ('preliminary', 'final')
        or r.record->>'stage' = 'official'
      )
      and d.first_game_time <= now() + interval '24 hours'
    )
    select jsonb_set(
      v_payload,
      '{records}',
      coalesce((select jsonb_agg(record) from released_records), '[]'::jsonb),
      true
    ) into v_payload;
  end if;

  return v_payload;
end;
$$;

revoke all on function public.get_member_dataset(text) from public, anon;
grant execute on function public.get_member_dataset(text) to authenticated;

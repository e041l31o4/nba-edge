-- Date-scoped member ledger endpoint.
-- Members receive only the selected Taiwan game date; admins retain the full immutable ledger.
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

  select d.payload into v_payload
  from public.member_datasets d
  where d.dataset_key = 'prediction-ledger';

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
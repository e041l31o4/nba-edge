-- Admin date-scoped prediction ledger RPC (2027-01-02). Performance fix only.
--
-- Problem: get_member_prediction_ledger() sent admins through
-- assembled_prediction_ledger() (all 492 records, ~22 MB, 67 chunks) on
-- every call. On the throttled production project that exceeds the
-- frontend's 15 s timeout, so the admin view stays in the loading state
-- and the page falls back to live-recomputed preliminary numbers
-- (e.g. model score 111:99) instead of the frozen snapshot (114:107).
--
-- Fix: the admin path now uses assembled_prediction_ledger_for_date()
-- like the member path, keeping the admin privileges: no daily release
-- window and analysisChangeHistory is NOT stripped. Records are still
-- filtered to the requested Taiwan date. assembled_prediction_ledger()
-- and get_member_dataset() are unchanged. No data is written; frozen
-- chunks and V2.5 are untouched. Idempotent: CREATE OR REPLACE.

create or replace function public.get_member_prediction_ledger(p_game_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_manifest jsonb;
  v_is_admin boolean := false;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  v_is_admin := public.is_admin();
  if not v_is_admin and not public.has_active_membership() then
    raise exception 'Active membership required' using errcode = '42501';
  end if;

  select d.payload into v_manifest
  from public.member_datasets d
  where d.dataset_key = 'prediction-ledger';

  if v_manifest is null then
    raise exception 'Prediction ledger is unavailable' using errcode = 'P0002';
  end if;

  if coalesce(v_manifest->>'ledgerFormat', '') = 'chunked-v1' then
    v_payload := public.assembled_prediction_ledger_for_date(p_game_date);
  else
    v_payload := v_manifest;
  end if;

  if v_is_admin then
    -- Admin: same date-scoped payload, no release window, keep
    -- analysisChangeHistory; only the requested date's records.
    select jsonb_set(
      v_payload,
      '{records}',
      coalesce((
        select jsonb_agg(item)
        from jsonb_array_elements(coalesce(v_payload->'records', '[]'::jsonb)) as item
        where ((item->>'date')::timestamptz at time zone 'Asia/Taipei')::date = p_game_date
      ), '[]'::jsonb),
      true
    ) into v_payload;
    v_payload := jsonb_set(v_payload, '{footballRecords}', '[]'::jsonb, true);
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

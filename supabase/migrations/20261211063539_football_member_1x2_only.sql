-- Member release is intentionally limited to validated 1X2 analysis.
-- Exclude Europa, retrospective backfills, total-goals picks, correct-score picks and their settlement fields.
-- Keep the NBA records release logic unchanged.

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

  if p_dataset_key = 'prediction-ledger' and not v_is_admin then
    -- Preserve the existing NBA daily-release behavior.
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
          select jsonb_agg(
            case
              when item ? 'settlement' then
                jsonb_set(
                  item - 'totalPick' - 'correctScores' - 'sportsLotteryOdds',
                  '{settlement}',
                  jsonb_build_object('moneyline', item->'settlement'->'moneyline'),
                  true
                )
              else item - 'totalPick' - 'correctScores' - 'sportsLotteryOdds'
            end
          )
          from jsonb_array_elements(coalesce(v_payload->'footballRecords', '[]'::jsonb)) as football(item)
          where coalesce(item->>'competition','ucl') in ('ucl','premier','championship','leagueOne')
            and coalesce(item->>'source','') <> 'retrospective_backfill'
            and (item->>'lockedAt')::timestamptz <= now()
            and (((item->>'date')::timestamptz at time zone 'Asia/Taipei')::date)
                  <= ((now() at time zone 'Asia/Taipei')::date + 1)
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

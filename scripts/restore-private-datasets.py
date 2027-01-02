import json
import os
import pathlib
import time
import urllib.error
import urllib.parse
import urllib.request

# --- Supabase sync time gate (2026-12-31) -----------------------------------
# The update-data workflow runs every 5 minutes around the clock, and every
# run restored and republished all private datasets. That constant full sync
# is the main driver behind the Supabase usage-quota overage (project
# restriction warning effective 2027-01-04). Sync only inside the windows
# that contain real work (Asia/Taipei):
#   07:30-15:30  morning games, post-game settlement, 13:00 odds refresh
#   20:30-23:00  21:00 freeze window (including late re-runs)
# Outside those windows this script exits 0 before contacting Supabase; the
# rest of the workflow continues unchanged. Set NBA_EDGE_FORCE_SYNC=1 to
# bypass the gate for a manual recovery run.
import datetime as _gate_dt
from zoneinfo import ZoneInfo as _GateZoneInfo


def _sync_window_open(now):
    minutes = now.hour * 60 + now.minute
    return (7 * 60 + 30 <= minutes < 15 * 60 + 30) or (
        20 * 60 + 30 <= minutes < 23 * 60
    )


# Recovery exception (2027-01-02): the 2027-01-03 slate's 13:00 update was
# blocked all afternoon because PlaySport had not opened the UTA@OKC
# moneyline, and Wang instructed at 17:27 (Asia/Taipei) to publish the other
# games first via a user-provided snapshot. The manual recovery runs at
# 16:25 and 17:31 fell in the 15:30-20:30 dead zone: this gate skipped the
# restore, record-predictions then ran with no ledger in the checkout and
# died on its 2026-11-24 rollback guard (run #1067). Keep the gate open
# until 23:00 today so the preliminary update and the regular 21:00 freeze
# both flow. This exception is date-bound and expires on its own; the
# regular windows are unchanged.
_RECOVERY_UNTIL = _gate_dt.datetime(
    2027, 1, 2, 23, 0, tzinfo=_GateZoneInfo("Asia/Taipei")
)


def _recovery_open(now):
    return now < _RECOVERY_UNTIL


_gate_now = _gate_dt.datetime.now(_GateZoneInfo("Asia/Taipei"))
if (
    os.environ.get("NBA_EDGE_FORCE_SYNC", "").strip() != "1"
    and not _sync_window_open(_gate_now)
    and not _recovery_open(_gate_now)
):
    print(
        "Outside Supabase sync windows (Asia/Taipei 07:30-15:30 / 20:30-23:00); "
        "skipping Supabase sync for this run. Set NBA_EDGE_FORCE_SYNC=1 to override."
    )
    raise SystemExit(0)
# --- end Supabase sync time gate --------------------------------------------

base = os.environ.get("SUPABASE_URL", "").rstrip("/")
service_key = "".join(os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").split())
if not base or not service_key:
    raise SystemExit("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
if any(ord(ch) < 33 or ord(ch) > 126 for ch in service_key):
    raise SystemExit("SUPABASE_SERVICE_ROLE_KEY contains invalid characters")

mapping = {
    "odds": "odds.json",
    "odds-history": "odds-history.jsonl",
    "team-form": "team-form.json",
    "injuries": "injuries.json",
    "rosters": "rosters.json",
    "team-metrics": "team-metrics.json",
    "backtest": "backtest.json",
    "prediction-ledger": "prediction-ledger.json",
}

# Fetch one dataset per request. The previous single query returned every
# payload (including the large prediction ledger and odds history) in one
# response and failed outright in runs #1036/#1037 on 2026-12-30, blocking
# the Dec 31 freeze re-run after the Supabase publish outage in #1035.
# Per-key reads keep each response small; transient gateway/server/network
# errors are retried. A dataset that still cannot be restored fails the
# step: proceeding without the ledger (or with a truncated odds history
# that would later be republished) would corrupt the official record.
headers = {
    "apikey": service_key,
    "Authorization": "Bearer " + service_key,
    "Accept": "application/json",
}


def fetch_dataset(key):
    query = urllib.parse.urlencode(
        {"select": "dataset_key,payload", "dataset_key": "eq." + key}
    )
    url = base + "/rest/v1/member_datasets?" + query
    last_error = None
    for attempt in range(3):
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                rows = json.load(response)
            if not isinstance(rows, list):
                raise SystemExit(
                    f"Unexpected Supabase response for {key}: expected a list"
                )
            return rows[0].get("payload") if rows else None
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:500]
            last_error = f"HTTP {error.code}: {detail}"
            if error.code not in (500, 502, 503, 504, 520, 522, 524):
                break
        except (urllib.error.URLError, TimeoutError) as error:
            last_error = f"{type(error).__name__}: {error}"
        if attempt < 2:
            delay = 10 * (attempt + 1)
            print(
                f"Transient Supabase restore error for {key} ({last_error}); "
                f"retrying in {delay}s (attempt {attempt + 2}/3)."
            )
            time.sleep(delay)
    raise SystemExit(f"Supabase restore failed for {key}: {last_error}")


def reassemble_ledger(payload):
    """Rebuild the original ledger payload from its chunk rows.

    Since 2027-01-01 the publisher splits the (22.6 MB and growing)
    prediction ledger into per-date chunk rows because the single-row
    upsert died with HTTP 520 / read timeouts. The 'prediction-ledger'
    row itself is then only a manifest: every non-records field plus the
    ordered chunk key lists. Fetch each chunk and concatenate its records
    so downstream steps keep consuming the exact legacy payload shape.
    Legacy (pre-chunk) payloads have no ledgerFormat marker and are
    returned unchanged. A missing chunk is fatal: restoring a partial
    ledger and later republishing it would silently destroy history."""
    if not isinstance(payload, dict) or payload.get("ledgerFormat") != "chunked-v1":
        return payload
    rebuilt = {
        k: v
        for k, v in payload.items()
        if k
        not in (
            "ledgerFormat",
            "chunkedAt",
            "chunkKeys",
            "footballChunkKeys",
            "recordCount",
            "footballRecordCount",
        )
    }

    def collect(chunk_keys):
        records = []
        for chunk_key in chunk_keys or []:
            chunk = fetch_dataset(chunk_key)
            if chunk is None:
                raise SystemExit(
                    f"Supabase restore failed for prediction-ledger: "
                    f"chunk row {chunk_key} referenced by the manifest is missing"
                )
            if not isinstance(chunk, dict) or not isinstance(chunk.get("records"), list):
                raise SystemExit(
                    f"Supabase restore failed for prediction-ledger: "
                    f"chunk row {chunk_key} has an invalid payload"
                )
            records.extend(chunk["records"])
        return records

    rebuilt["records"] = collect(payload.get("chunkKeys"))
    if "footballChunkKeys" in payload:
        rebuilt["footballRecords"] = collect(payload.get("footballChunkKeys"))
    print(
        "Reassembled chunked prediction ledger: "
        f"{len(rebuilt['records'])} records from "
        f"{len(payload.get('chunkKeys') or [])} chunks."
    )
    return rebuilt


def _parse_timestamp(value):
    try:
        parsed = _gate_dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=_gate_dt.timezone.utc)
    return parsed


def checked_in_odds_is_newer(path, payload):
    """True when the checked-in public/data/odds.json is a verified
    PlaySport snapshot newer than the Supabase odds payload.

    Root cause (run #1057, 2027-01-01): PlaySport returns HTTP 403 from
    GitHub runners, so the odds refresh falls back to a fresh, complete,
    date-matched snapshot already on disk. An operator-pushed snapshot for
    the 2027-01-02 slate (commit 995ce7b, captured 17:30 Taipei) was in
    the checkout, but this restore step unconditionally overwrote it with
    the older Supabase odds (target 20270101) before the refresh step
    ran, so the fallback found no snapshot for 20270102 and the gate
    failed. Compare (targetTaiwanDate, updatedAt): keep the checked-in
    file only when it is a PlaySport snapshot that is strictly newer.
    Anything ambiguous (missing target date, unparseable timestamps,
    non-PlaySport source) falls back to the Supabase payload, so normal
    runs are unchanged."""
    try:
        local = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return False
    if not isinstance(local, dict) or not isinstance(payload, dict):
        return False
    if "playsport" not in str(local.get("source", "")).lower():
        return False
    local_target = str(local.get("targetTaiwanDate", "") or "")
    remote_target = str(payload.get("targetTaiwanDate", "") or "")
    if not local_target:
        return False
    if local_target != remote_target:
        return local_target > remote_target
    local_ts = _parse_timestamp(local.get("updatedAt"))
    remote_ts = _parse_timestamp(payload.get("updatedAt"))
    if local_ts is None:
        return False
    if remote_ts is None:
        return True
    return local_ts > remote_ts


def merge_checked_in_history(restored_rows, path):
    """Union the restored odds-history rows with any checked-in rows.

    Odds history is append-only: an operator-pushed snapshot carries
    history rows that exist nowhere else yet (they are published only
    after the gate passes), while Supabase holds the full older history.
    Overwriting either side would lose rows -- losing the checked-in
    snapshot rows makes the publish gate fail with missing history, and
    losing the restored rows would truncate the published history.
    Dedupe on the exact row content and order by capture time."""
    if not path.exists():
        return restored_rows
    local_rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except Exception:
            continue
        if isinstance(row, dict):
            local_rows.append(row)
    if not local_rows:
        return restored_rows
    seen = set()
    merged = []
    for row in list(restored_rows) + local_rows:
        marker = json.dumps(row, ensure_ascii=False, sort_keys=True)
        if marker in seen:
            continue
        seen.add(marker)
        merged.append(row)
    merged.sort(key=lambda r: str(r.get("capturedAt", "")))
    if len(merged) != len(restored_rows):
        print(
            f"Merged checked-in odds-history rows: {len(restored_rows)} restored "
            f"+ {len(local_rows)} checked-in -> {len(merged)} rows."
        )
    return merged


root = pathlib.Path("public/data")
root.mkdir(parents=True, exist_ok=True)
restored = []
# Ledger first: it is the critical official record for the freeze.
for key in sorted(mapping, key=lambda k: 0 if k == "prediction-ledger" else 1):
    payload = fetch_dataset(key)
    if payload is None:
        print(f"No Supabase dataset found for {key}; skipping.")
        continue
    if key == "prediction-ledger":
        payload = reassemble_ledger(payload)
    if key == "odds" and checked_in_odds_is_newer(root / mapping[key], payload):
        print(
            "Keeping checked-in PlaySport odds snapshot "
            f"(target {json.loads((root / mapping[key]).read_text(encoding='utf-8')).get('targetTaiwanDate')}); "
            "it is newer than the Supabase odds payload."
        )
        restored.append(key)
        continue
    if key == "odds-history":
        if not isinstance(payload, list):
            raise SystemExit("Invalid odds-history payload: expected a list")
        payload = merge_checked_in_history(payload, root / mapping[key])
    path = root / mapping[key]
    if key == "odds-history":
        if not isinstance(payload, list):
            raise SystemExit("Invalid odds-history payload: expected a list")
        path.write_text(
            "".join(json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\n" for item in payload),
            encoding="utf-8",
        )
    else:
        path.write_text(
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
    restored.append(key)
    print(f"Restored dataset: {key} ({path.stat().st_size} bytes)")

if restored:
    print("Restored private datasets from Supabase: " + ", ".join(sorted(restored)))
else:
    print("No private datasets found in Supabase yet; workflow will continue with generated data.")

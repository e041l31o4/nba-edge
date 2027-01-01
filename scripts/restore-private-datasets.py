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


# Recovery exception (2027-01-01): the 2026-12-31 21:00 freeze failed
# because every Publish private datasets step died on the prediction-ledger
# upsert while Supabase was overloaded. Wang restarted the Supabase project
# on 2027-01-01 ~16:29 (Asia/Taipei); keep the gate open until 18:00 the
# same day so the publish path can be verified against the restarted
# project and the 2027-01-02 slate odds can flow. This exception is
# date-bound and expires on its own; the regular windows are unchanged.
_RECOVERY_UNTIL = _gate_dt.datetime(
    2027, 1, 1, 18, 0, tzinfo=_GateZoneInfo("Asia/Taipei")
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


root = pathlib.Path("public/data")
root.mkdir(parents=True, exist_ok=True)
restored = []
# Ledger first: it is the critical official record for the freeze.
for key in sorted(mapping, key=lambda k: 0 if k == "prediction-ledger" else 1):
    payload = fetch_dataset(key)
    if payload is None:
        print(f"No Supabase dataset found for {key}; skipping.")
        continue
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

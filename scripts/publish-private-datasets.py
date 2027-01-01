import datetime
import json
import os
import pathlib
import time
import urllib.error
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


# One-night recovery exception (2027-01-01): the 2026-12-31 21:00 freeze
# failed because every Publish private datasets step died on the
# prediction-ledger upsert while Supabase was overloaded, and the regular
# gate would keep sync off until 07:30, leaving the 2027-01-01 slate's
# live settlement unpublished overnight. Keep the gate open until the
# regular morning window starts so the repaired publish path can be
# verified and settlements can flow. This exception is date-bound and
# expires on its own; the regular windows are unchanged.
_RECOVERY_UNTIL = _gate_dt.datetime(
    2027, 1, 1, 7, 30, tzinfo=_GateZoneInfo("Asia/Taipei")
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
    raise SystemExit("SUPABASE_SERVICE_ROLE_KEY contains invalid characters; re-copy the key from Supabase API Keys without quotes.")

# Older workflow runs can finish after a newer commit has already been pushed.
# Refuse to publish from a stale checkout so an old in-memory ledger cannot
# overwrite datasets produced by the newer model/data pipeline.
repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
run_sha = os.environ.get("GITHUB_SHA", "").strip()
github_ref = os.environ.get("GITHUB_REF", "").strip()
github_token = os.environ.get("GITHUB_TOKEN", "").strip()
if repo and run_sha and github_ref.startswith("refs/heads/"):
    branch = github_ref.removeprefix("refs/heads/")
    head_url = f"https://api.github.com/repos/{repo}/commits/{branch}"
    head_headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "NBA-EDGE-dataset-publisher",
    }
    if github_token:
        head_headers["Authorization"] = "Bearer " + github_token
    head_request = urllib.request.Request(head_url, headers=head_headers)
    try:
        with urllib.request.urlopen(head_request, timeout=20) as response:
            current_head = json.load(response).get("sha", "")
    except Exception as error:
        # The early odds-publish step runs without a GitHub token, so this
        # unauthenticated head check can hit the shared runner IP rate
        # limit and fail fast (run #1038, 2026-12-30), which blocked the
        # ledger freeze step behind it. The workflow concurrency group
        # already serializes dataset writers, and a verified head mismatch
        # below still skips publishing; an unverifiable head must not
        # abort the 21:00 freeze. Warn and continue.
        print(
            f"WARNING: cannot verify current GitHub branch head "
            f"({type(error).__name__}: {error}); continuing publish."
        )
        current_head = run_sha
    if current_head != run_sha:
        print(
            f"Skipping stale dataset publish: workflow SHA {run_sha[:8]} "
            f"is behind {branch} HEAD {str(current_head)[:8]}."
        )
        raise SystemExit(0)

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

only_keys = {key.strip() for key in os.environ.get("DATASET_KEYS", "").split(",") if key.strip()}
rows = []
for key, filename in mapping.items():
    if only_keys and key not in only_keys:
        continue
    path = pathlib.Path("public/data") / filename
    if not path.exists():
        print(f"Skipping missing dataset: {filename}")
        continue
    raw = path.read_text(encoding="utf-8")
    if filename.endswith(".jsonl"):
        payload = [json.loads(line) for line in raw.splitlines() if line.strip()]
    else:
        payload = json.loads(raw)
    rows.append({"dataset_key": key, "payload": payload, "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat()})

if not rows:
    raise SystemExit("No datasets found to publish")

# Publish one dataset per request. The previous bulk upsert sent the large
# prediction ledger and odds history in the same transaction and repeatedly
# hit the database statement timeout. Small independent upserts reduce lock
# duration and identify the exact dataset if a publish fails. Keep the SQL
# updated_at column current as well as any timestamp embedded in the payload.
url = base + "/rest/v1/member_datasets?on_conflict=dataset_key"
headers = {
    "apikey": service_key,
    "Authorization": "Bearer " + service_key,
    "Content-Type": "application/json",
    "Prefer": "resolution=merge-duplicates,return=minimal",
}

published = []
failed = []
rows.sort(key=lambda r: 0 if r["dataset_key"] == "prediction-ledger" else 1)
for row in rows:
    body = json.dumps([row], ensure_ascii=False).encode("utf-8")
    print(f"Publishing dataset: {row['dataset_key']} ({len(body)} bytes)")
    # Large private ledgers can intermittently receive a Cloudflare 520 even
    # when the same idempotent upsert succeeds for smaller datasets. Retry
    # transient gateway/server errors; never retry validation or auth errors.
    # On 2026-12-31 the ledger upsert failed all day under Supabase overload
    # with only 2 attempts and a 45s timeout, so a slow-but-alive database
    # never got the write through. Four attempts with 15s/30s/60s backoff
    # and a 90s timeout give an overloaded-but-recovering database room to
    # accept the write.
    backoff = (15, 30, 60)
    for attempt in range(4):
        request = urllib.request.Request(url, data=body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                if response.status not in (200, 201, 204):
                    raise SystemExit(f"Supabase publish failed for {row['dataset_key']}: HTTP {response.status}")
            break
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:2000]
            if error.code in (500, 502, 503, 504, 520, 522, 524) and attempt < 3:
                delay = backoff[attempt]
                print(f"Transient Supabase HTTP {error.code} for {row['dataset_key']}; retrying in {delay}s (attempt {attempt + 2}/4).")
                time.sleep(delay)
                continue
            failed.append(f"{row['dataset_key']}: HTTP {error.code}: {detail}"); break
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt < 3:
                delay = backoff[attempt]
                print(f"Transient Supabase network error for {row['dataset_key']}; retrying in {delay}s (attempt {attempt + 2}/4): {error}")
                time.sleep(delay)
                continue
            failed.append(f"{row['dataset_key']}: {type(error).__name__}: {error}"); break
        except Exception as error:
            failed.append(f"{row['dataset_key']}: {type(error).__name__}: {error}"); break
    if any(f.startswith(row["dataset_key"] + ":") for f in failed):
        print(f"WARNING: dataset publish failed, continuing: {failed[-1]}")
        if row["dataset_key"] == "prediction-ledger":
            # Ledger is published first; if it cannot get through, Supabase
            # is unreachable/overloaded. Stop instead of hammering it with
            # the remaining large datasets for many more minutes.
            print("Aborting remaining dataset publishes: prediction-ledger failed.")
            break
        continue
    published.append(row["dataset_key"])
    print(f"Published dataset: {row['dataset_key']}")

print("Published private datasets: " + ", ".join(published))
if failed:
    print("FAILED dataset publishes: " + " | ".join(failed))
    # The 21:00 freeze ledger is the critical record: only fail the step if
    # the ledger itself could not be published. A failed odds/odds-history
    # upsert must not block the freeze ledger step that follows.
    if any(f.startswith("prediction-ledger:") for f in failed):
        raise SystemExit("Supabase publish failed for prediction-ledger")

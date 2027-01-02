import datetime
import json
import os
import pathlib
import time
import urllib.error
import urllib.request
# Trigger: verify chunked ledger publish after migration 202701010001 applied 2027-01-01 17:17 Asia/Taipei.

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

TRANSIENT_CODES = (500, 502, 503, 504, 520, 522, 524)
BACKOFF = (15, 30, 60)


def upsert_row(row):
    """Upsert one member_datasets row. Returns None on success, else an
    error string. Large private datasets can intermittently receive a
    Cloudflare 520 even when the same idempotent upsert succeeds for
    smaller datasets. Retry transient gateway/server errors; never retry
    validation or auth errors. Four attempts with 15s/30s/60s backoff and
    a 90s timeout give an overloaded-but-recovering database room to
    accept the write."""
    body = json.dumps([row], ensure_ascii=False).encode("utf-8")
    print(f"Publishing dataset: {row['dataset_key']} ({len(body)} bytes)")
    for attempt in range(4):
        request = urllib.request.Request(url, data=body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                if response.status not in (200, 201, 204):
                    return f"HTTP {response.status}"
            print(f"Published dataset: {row['dataset_key']}")
            return None
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:2000]
            if error.code in TRANSIENT_CODES and attempt < 3:
                delay = BACKOFF[attempt]
                print(f"Transient Supabase HTTP {error.code} for {row['dataset_key']}; retrying in {delay}s (attempt {attempt + 2}/4).")
                time.sleep(delay)
                continue
            return f"HTTP {error.code}: {detail}"
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt < 3:
                delay = BACKOFF[attempt]
                print(f"Transient Supabase network error for {row['dataset_key']}; retrying in {delay}s (attempt {attempt + 2}/4): {error}")
                time.sleep(delay)
                continue
            return f"{type(error).__name__}: {error}"
        except Exception as error:
            return f"{type(error).__name__}: {error}"
    return "retry budget exhausted"


def rest_request(method, query, body=None):
    """Small helper for the manifest read / stale-chunk cleanup calls.
    Returns (status, parsed_json_or_text). Never raises on HTTP errors."""
    req_url = base + "/rest/v1/member_datasets?" + query
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req_headers = {
        "apikey": service_key,
        "Authorization": "Bearer " + service_key,
        "Accept": "application/json",
    }
    if data is not None:
        req_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(req_url, data=data, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read().decode("utf-8", errors="replace")
            try:
                return response.status, json.loads(raw) if raw.strip() else None
            except json.JSONDecodeError:
                return response.status, raw
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:2000]
        return error.code, detail
    except Exception as error:
        return None, f"{type(error).__name__}: {error}"


# --- Chunked prediction-ledger publish (2027-01-01) -------------------------
# Root cause, verified from the workflow log: the prediction ledger had
# grown to a single 22.6 MB member_datasets row. Every upsert of that row
# died with HTTP 520 / read timeouts (4 attempts x 90s exhausted) while
# smaller datasets published fine, and because the ledger was published
# first and aborted the step, the 2027-01-02 odds never reached the site.
#
# Fix: split the ledger into small per-date chunk rows
# (prediction-ledger:chunk:<taiwan-date>[:part]) plus a lightweight
# manifest stored under the original 'prediction-ledger' key holding every
# other payload field and the ordered chunk key list. Each chunk upsert is
# ~1 MB, far below whatever made the 22.6 MB row time out. The matching
# restore script reassembles the chunks into the original payload shape,
# and supabase/migrations/202701010001_chunked_prediction_ledger.sql makes
# the member RPCs reassemble chunks server-side. Until that migration is
# applied, the member_datasets dataset_key CHECK constraint rejects chunk
# keys (Postgres 23514); when that happens we fall back to the legacy
# single-row upsert so behaviour is no worse than before, and print a
# loud warning that the migration is still pending.
LEDGER_KEY = "prediction-ledger"
CHUNK_PREFIX = "prediction-ledger:chunk:"
FCHUNK_PREFIX = "prediction-ledger:fchunk:"
MAX_CHUNK_BYTES = 1_500_000
_TAIPEI = _GateZoneInfo("Asia/Taipei")


def _record_taiwan_date(record):
    raw = str(record.get("date", ""))
    try:
        parsed = datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=datetime.timezone.utc)
        return parsed.astimezone(_TAIPEI).date().isoformat()
    except ValueError:
        return raw[:10] or "unknown"


def _pack_chunks(items, key_for, payload_for):
    """Pack items into chunks whose serialized row body stays under
    MAX_CHUNK_BYTES. key_for(group_label, part_index) -> dataset_key;
    payload_for(group_items) -> chunk payload dict."""
    chunks = []
    current = []
    current_label = None
    part = 0

    def flush():
        nonlocal current, part
        if not current:
            return
        chunks.append((key_for(current_label, part), payload_for(current)))
        current = []
        part += 1

    for label, item in items:
        if label != current_label:
            flush()
            current_label = label
            part = 0
        candidate = current + [item]
        body = json.dumps([{"dataset_key": "x", "payload": payload_for(candidate)}], ensure_ascii=False).encode("utf-8")
        if len(body) > MAX_CHUNK_BYTES and current:
            flush()
            current_label = label
        current = current + [item]
    flush()
    return chunks


def build_ledger_chunks(payload):
    """Split a ledger payload into (chunk_rows, manifest_payload)."""
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    manifest = {k: v for k, v in payload.items() if k not in ("records", "footballRecords")}

    record_items = [(_record_taiwan_date(r), r) for r in payload.get("records") or []]
    record_chunks = _pack_chunks(
        record_items,
        lambda label, part: f"{CHUNK_PREFIX}{label}" + (f":{part}" if part else ""),
        lambda items: {"records": items},
    )
    manifest["records"] = []
    manifest["chunkKeys"] = [key for key, _ in record_chunks]
    manifest["recordCount"] = len(record_items)

    chunk_rows = [
        {"dataset_key": key, "payload": chunk_payload, "updated_at": now_iso}
        for key, chunk_payload in record_chunks
    ]

    if "footballRecords" in payload:
        football_items = [("all", r) for r in payload.get("footballRecords") or []]
        football_chunks = _pack_chunks(
            football_items,
            lambda label, part: f"{FCHUNK_PREFIX}{part}",
            lambda items: {"records": items},
        )
        manifest["footballRecords"] = []
        manifest["footballChunkKeys"] = [key for key, _ in football_chunks]
        manifest["footballRecordCount"] = len(football_items)
        chunk_rows += [
            {"dataset_key": key, "payload": chunk_payload, "updated_at": now_iso}
            for key, chunk_payload in football_chunks
        ]

    manifest["ledgerFormat"] = "chunked-v1"
    manifest["chunkedAt"] = now_iso
    return chunk_rows, manifest


def _is_chunk_key_rejection(error_text):
    return error_text is not None and (
        "23514" in error_text or "member_datasets_dataset_key_check" in error_text
    )


def publish_ledger(row):
    """Publish the prediction ledger in chunks. Returns None on success,
    else an error string."""
    payload = row["payload"]
    if not isinstance(payload, dict) or not isinstance(payload.get("records"), list):
        return upsert_row(row)
    chunk_rows, manifest = build_ledger_chunks(payload)
    if not chunk_rows:
        return upsert_row(row)

    # Read the previous manifest so chunks that no longer exist (a date
    # fully removed) can be cleaned up after the new manifest lands.
    import urllib.parse as _urlparse

    old_chunk_keys = []
    status, existing = rest_request(
        "GET", "select=payload&dataset_key=eq." + _urlparse.quote(LEDGER_KEY, safe="")
    )
    if status == 200 and isinstance(existing, list) and existing:
        old_payload = existing[0].get("payload") or {}
        if isinstance(old_payload, dict) and old_payload.get("ledgerFormat") == "chunked-v1":
            old_chunk_keys = list(old_payload.get("chunkKeys") or []) + list(
                old_payload.get("footballChunkKeys") or []
            )

    for chunk_row in chunk_rows:
        error = upsert_row(chunk_row)
        if error is not None:
            if _is_chunk_key_rejection(error):
                print(
                    "WARNING: Supabase rejected chunk dataset keys "
                    "(migration 202701010001_chunked_prediction_ledger.sql "
                    "not applied yet). Falling back to the legacy single-row "
                    "ledger upsert for this run."
                )
                return upsert_row(row)
            return error

    manifest_row = {
        "dataset_key": LEDGER_KEY,
        "payload": manifest,
        "updated_at": row["updated_at"],
    }
    error = upsert_row(manifest_row)
    if error is not None:
        return error

    new_keys = {r["dataset_key"] for r in chunk_rows}
    for stale_key in old_chunk_keys:
        if stale_key not in new_keys:
            status, detail = rest_request(
                "DELETE", "dataset_key=eq." + _urlparse.quote(stale_key, safe="")
            )
            if status not in (200, 204):
                print(f"WARNING: could not delete stale ledger chunk {stale_key}: HTTP {status}: {detail}")
            else:
                print(f"Deleted stale ledger chunk: {stale_key}")
    print(
        f"Published chunked prediction ledger: {len(chunk_rows)} chunks, "
        f"{manifest.get('recordCount')} records."
    )
    return None


published = []
failed = []
rows.sort(key=lambda r: 0 if r["dataset_key"] == "prediction-ledger" else 1)
for row in rows:
    if row["dataset_key"] == "prediction-ledger":
        error = publish_ledger(row)
    else:
        error = upsert_row(row)
    if error is not None:
        # Continue with the remaining datasets: one failing dataset (even
        # the ledger) must not starve the others the way the old
        # abort-on-ledger-failure ordering starved the odds publish. The
        # step still exits non-zero below if the ledger itself failed.
        failed.append(f"{row['dataset_key']}: {error}")
        print(f"WARNING: dataset publish failed, continuing: {failed[-1]}")
        continue
    published.append(row["dataset_key"])

print("Published private datasets: " + ", ".join(published))
if failed:
    print("FAILED dataset publishes: " + " | ".join(failed))
    # The 21:00 freeze ledger is the critical record: only fail the step if
    # the ledger itself could not be published. A failed odds/odds-history
    # upsert must not block the freeze ledger step that follows.
    if any(f.startswith("prediction-ledger:") for f in failed):
        raise SystemExit("Supabase publish failed for prediction-ledger")

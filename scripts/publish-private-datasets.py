import datetime
import json
import os
import pathlib
import urllib.error
import urllib.request

base = os.environ.get("SUPABASE_URL", "").rstrip("/")
service_key = "".join(os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").split())
if not base or not service_key:
    raise SystemExit("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
if any(ord(ch) < 33 or ord(ch) > 126 for ch in service_key):
    raise SystemExit("SUPABASE_SERVICE_ROLE_KEY contains invalid characters; re-copy the key from Supabase API Keys without quotes.")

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
for row in rows:
    body = json.dumps([row], ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            if response.status not in (200, 201, 204):
                raise SystemExit(f"Supabase publish failed for {row['dataset_key']}: HTTP {response.status}")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:2000]
        raise SystemExit(f"Supabase publish failed for {row['dataset_key']}: HTTP {error.code}: {detail}") from error
    except Exception as error:
        raise SystemExit(f"Supabase publish failed for {row['dataset_key']}: {type(error).__name__}: {error}") from error
    published.append(row["dataset_key"])
    print(f"Published dataset: {row['dataset_key']}")

print("Published private datasets: " + ", ".join(published))

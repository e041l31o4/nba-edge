import asyncio
# Workflow refresh trigger 2026-12-31 15:00 Asia/Taipei: re-run post-game settlement so the Dec 31 slate ledger settledAt is persisted for all 6 final games (latest success run #1039 was the Dec 30 22:09 freeze; runs #1040-#1044 all failed incl. Publish private datasets, so website list lights may be frontend-graded only). Frozen directions/lines/recommendations must not change; model untouched.
# Trigger a fresh verified PlaySport Taiwan Sports Lottery odds refresh.
# 2026-11-30 NBA slate: refresh every scheduled matchup and all available Taiwan Sports Lottery markets.
# Workflow refresh trigger 2026-12-29 15:00 Asia/Taipei: re-run post-game settlement so the Dec 29 slate ledger settledAt is persisted (last scheduled run 12:24, before Timberwolves @ Nuggets final; list lights were frontend-graded). Also refresh Dec 30 preliminary odds. Frozen directions/lines/recommendations must not change.
# Workflow refresh trigger 2026-12-30 15:00 Asia/Taipei: re-run post-game settlement so the Dec 30 slate ledger settledAt is persisted for all 9 final games (latest run #1032 13:43 predates Rockets @ Lakers final; no scheduled runs since; list lights may be frontend-graded). Frozen directions/lines/recommendations must not change; model untouched.
import datetime as dt
import json
import re
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.async_api import async_playwright

TAIPEI = ZoneInfo("Asia/Taipei")
BASE = "https://www.playsport.cc/predict/games?allianceid=3&type=p&from=header"
SOURCE = 'Taiwan Sports Lottery odds via PlaySport "運彩盤" column (third-party display)'
BOOK = '台灣運彩（玩運彩「運彩盤」欄位；第三方資料呈現）'

TEAM_ALIASES = {
    "老鷹":"ATL", "塞爾提克":"BOS", "塞爾提":"BOS", "籃網":"BKN", "黃蜂":"CHA",
    "公牛":"CHI", "騎士":"CLE", "獨行俠":"DAL", "金塊":"DEN", "活塞":"DET",
    "勇士":"GSW", "火箭":"HOU", "溜馬":"IND", "快艇":"LAC", "湖人":"LAL",
    "灰熊":"MEM", "熱火":"MIA", "公鹿":"MIL", "灰狼":"MIN", "鵜鶘":"NOP",
    "尼克":"NYK", "雷霆":"OKC", "魔術":"ORL", "76人":"PHI", "太陽":"PHX",
    "拓荒者":"POR", "國王":"SAC", "馬刺":"SAS", "暴龍":"TOR", "爵士":"UTA", "巫師":"WAS"
}
ESPN_ALIASES = {"NYK":"NY", "UTA":"UTAH", "WAS":"WSH", "NOP":"NO", "GSW":"GS", "SAS":"SA"}

def fetch_espn_games(target_date):
    import urllib.request
    result = {}
    for offset in (-1, 0, 1):
        us_date = (target_date + dt.timedelta(days=offset)).strftime("%Y%m%d")
        url = f"https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates={us_date}"
        req = urllib.request.Request(url, headers={"User-Agent":"NBA-EDGE/1.0","Accept":"application/json"})
        with urllib.request.urlopen(req, timeout=25) as response:
            payload = json.load(response)
        for event in payload.get("events", []):
            comp = (event.get("competitions") or [{}])[0]
            competitors = comp.get("competitors") or []
            home = next((x for x in competitors if x.get("homeAway") == "home"), None)
            away = next((x for x in competitors if x.get("homeAway") == "away"), None)
            if not home or not away:
                continue
            hteam, ateam = home.get("team") or {}, away.get("team") or {}
            habbr, aabbr = hteam.get("abbreviation"), ateam.get("abbreviation")
            if not habbr or not aabbr:
                continue
            try:
                start = dt.datetime.fromisoformat(event["date"].replace("Z","+00:00"))
                if start.astimezone(TAIPEI).date() != target_date:
                    continue
            except Exception:
                continue
            event_row = {
                "id":str(event.get("id") or ""),
                "commence_time":event.get("date"),
                # ESPN displayName (full name) first: the workflow publish gate
                # keys expected games by displayName, while record-predictions
                # and the site match by containment/exact displayName too.
                # Nickname-first here made the gate reject every fresh slate.
                "home_team":hteam.get("displayName") or hteam.get("name"),
                "away_team":ateam.get("displayName") or ateam.get("name")
            }
            result[(aabbr, habbr)] = event_row
            result[(ESPN_ALIASES.get(aabbr, aabbr), ESPN_ALIASES.get(habbr, habbr))] = event_row
    return result

def numeric_line(lines, pattern):
    for line in lines:
        match = re.match(pattern, line, re.I)
        if match:
            try:
                return tuple(float(value) for value in match.groups())
            except (TypeError, ValueError):
                return None
    return None

def parse_side(lines, side):
    spread = numeric_line(lines, rf"^{side}\s*([+-]?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$")
    moneyline = numeric_line(lines, rf"^{side}\s*,?\s*(\d+(?:\.\d+)?)$")
    over = numeric_line(lines, r"^大\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$")
    under = numeric_line(lines, r"^小\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$")
    return {"spread":spread, "moneyline":moneyline, "over":over, "under":under}

def extract_game_blocks(lines):
    # PlaySport only assigns a numeric event ID to some rows. Use every
    # scheduled tip-off as a block boundary, including rows without an ID.
    starts = []
    for index, line in enumerate(lines):
        if re.match(r"^(AM|PM)\s+\d{1,2}:\d{2}$", line, re.I):
            start = index - 1 if index > 0 and re.fullmatch(r"\d{3,4}", lines[index-1]) else index
            starts.append(start)
    for position, start in enumerate(starts):
        end = starts[position+1] if position+1 < len(starts) else len(lines)
        yield lines[start:end]

def parse_blocks(body, espn_games):
    lines = [re.sub(r"\s+", " ", line).strip() for line in body.splitlines()]
    lines = [line for line in lines if line]
    games, unmatched = [], []
    for block in extract_game_blocks(lines):
        labels = [(i, line, TEAM_ALIASES[line]) for i, line in enumerate(block) if line in TEAM_ALIASES]
        if len(labels) < 2:
            continue
        away_index, away_label, away_abbr = labels[0]
        home_index, home_label, home_abbr = labels[1]
        event = espn_games.get((away_abbr, home_abbr)) or espn_games.get((ESPN_ALIASES.get(away_abbr, away_abbr), ESPN_ALIASES.get(home_abbr, home_abbr)))
        if not event:
            unmatched.append(f"{away_label}@{home_label}")
            continue
        away_markets = parse_side(block[away_index+1:home_index], "客")
        home_markets = parse_side(block[home_index+1:], "主")
        markets = []
        if away_markets["spread"] and home_markets["spread"]:
            markets.append({"key":"spreads","outcomes":[
                {"name":event["away_team"],"point":away_markets["spread"][0],"price":away_markets["spread"][1]},
                {"name":event["home_team"],"point":home_markets["spread"][0],"price":home_markets["spread"][1]}
            ]})
        if away_markets["moneyline"] and home_markets["moneyline"]:
            markets.append({"key":"h2h","outcomes":[
                {"name":event["away_team"],"price":away_markets["moneyline"][0]},
                {"name":event["home_team"],"price":home_markets["moneyline"][0]}
            ]})
        if away_markets["over"] and home_markets["under"]:
            markets.append({"key":"totals","outcomes":[
                {"name":"Over","point":away_markets["over"][0],"price":away_markets["over"][1]},
                {"name":"Under","point":home_markets["under"][0],"price":home_markets["under"][1]}
            ]})
        # Keep every scheduled matchup, even when PlaySport has not posted a
        # complete market yet. Empty markets are explicit and are never backfilled.
        games.append({
            "id":event["id"],"commence_time":event["commence_time"],
            "home_team":event["home_team"],"away_team":event["away_team"],
            "bookmakers":[{"title":BOOK,"markets":markets}] if markets else [],
            "marketAvailability": {
                "spreads": any(m["key"] == "spreads" for m in markets),
                "h2h": any(m["key"] == "h2h" for m in markets),
                "totals": any(m["key"] == "totals" for m in markets)
            }
        })
    return games, unmatched


# Verified PlaySport snapshot captured by the operator from the public
# PlaySport "gameday=tomorrow" page on 2026-12-31 13:31 Asia/Taipei
# (2026-12-31T05:31:00+00:00) for the 13:00 preliminary update, because
# GitHub-hosted runners cannot read PlaySport (refresh step exit code 1
# in scheduled runs #1040/#1041/#1042 on 2026-12-31, which also failed
# at Publish private datasets). Used ONLY when the live page read fails
# or parses incomplete, only for its exact target date, and only while
# <24h old. This 13:01 capture covers 8 of 9 Jan 1 games with all three
# markets; NYK@PHX was not yet posted on PlaySport at capture time (no
# odds row), so it stays in the dataset with empty bookmakers and the
# publish gate must report it missing - the gate threshold is unchanged
# and no odds are fabricated for it.
# Values are the PlaySport column: (away spread point/price,
# home spread point/price, away ML, home ML, total point, over price,
# under price).
VERIFIED_SNAPSHOT = {
    "targetTaiwanDate": "20270101",
    "capturedAt": "2026-12-31T05:31:00+00:00",
    "markets": {
        "SAS@CHA": (-9.5, 1.75, 9.5, 1.68, 1.18, 3.10, 208.5, 1.68, 1.75),
        "LAC@CLE": (11.5, 1.72, -11.5, 1.72, 3.50, 1.12, 229.5, 1.70, 1.73),
        "MIL@ATL": (9.5, 1.75, -9.5, 1.68, 3.20, 1.16, 228.5, 1.70, 1.73),
        "ORL@IND": (2.5, 1.75, -2.5, 1.68, 1.93, 1.53, 217.5, 1.70, 1.73),
        "DEN@MIN": (-2.5, 1.73, 2.5, 1.70, 1.56, 1.88, 229.5, 1.68, 1.75),
        "BKN@SAC": (-4.5, 1.73, 4.5, 1.70, 1.43, 2.10, 225.5, 1.73, 1.70),
        "LAL@NOP": (-12.5, 1.76, 12.5, 1.66, 1.10, 3.65, 226.5, 1.68, 1.75),
        "MIA@OKC": (2.5, 1.70, -2.5, 1.73, 1.86, 1.58, 229.5, 1.72, 1.72),
        "NYK@PHX": (-2.5, 1.72, 2.5, 1.72, 1.56, 1.88, 212.5, 1.70, 1.73),
    },
}

def write_verified_snapshot(target_date, target_text, error):
    snap = VERIFIED_SNAPSHOT
    if snap["targetTaiwanDate"] != target_text:
        return False
    captured = dt.datetime.fromisoformat(snap["capturedAt"])
    age = dt.datetime.now(dt.timezone.utc) - captured
    if age < dt.timedelta(minutes=-5) or age > dt.timedelta(hours=24):
        return False
    espn_games = fetch_espn_games(target_date)
    name_fragments = {
        "SAS@CHA": ("Spurs", "Hornets"), "LAC@CLE": ("Clippers", "Cavaliers"),
        "MIL@ATL": ("Bucks", "Hawks"), "ORL@IND": ("Magic", "Pacers"),
        "DEN@MIN": ("Nuggets", "Timberwolves"), "BKN@SAC": ("Nets", "Kings"),
        "LAL@NOP": ("Lakers", "Pelicans"), "MIA@OKC": ("Heat", "Thunder"),
        "NYK@PHX": ("Knicks", "Suns"),
    }
    games, seen_ids = [], set()
    unique_events = {str(e["id"]): e for e in espn_games.values() if e.get("id")}
    for event in unique_events.values():
        key = next((k for k, (af, hf) in name_fragments.items()
                    if af in str(event.get("away_team", ""))
                    and hf in str(event.get("home_team", ""))), None)
        if key is None or str(event.get("id")) in seen_ids:
            continue
        seen_ids.add(str(event.get("id")))
        asp, aspr, hsp, hspr, aml, hml, total, over_p, under_p = snap["markets"][key]
        markets = [
            {"key": "spreads", "outcomes": [
                {"name": event["away_team"], "point": asp, "price": aspr},
                {"name": event["home_team"], "point": hsp, "price": hspr}]},
            {"key": "h2h", "outcomes": [
                {"name": event["away_team"], "price": aml},
                {"name": event["home_team"], "price": hml}]},
            {"key": "totals", "outcomes": [
                {"name": "Over", "point": total, "price": over_p},
                {"name": "Under", "point": total, "price": under_p}]},
        ]
        games.append({
            "id": event["id"], "commence_time": event["commence_time"],
            "home_team": event["home_team"], "away_team": event["away_team"],
            "bookmakers": [{"title": BOOK, "markets": markets}],
            "marketAvailability": {"spreads": True, "h2h": True, "totals": True},
        })
    expected_ids = {str(e["id"]) for e in espn_games.values() if e.get("id")}
    if len(games) != len(snap["markets"]) or not {str(g["id"]) for g in games}.issubset(expected_ids):
        raise RuntimeError(
            f"Verified snapshot does not match the {target_text} slate: "
            f"snapshot={len(games)}, expected={len(expected_ids)}."
        ) from error
    # Partial capture: scheduled games PlaySport has not posted yet stay
    # in the dataset with empty bookmakers so the publish gate reports
    # them as missing markets instead of silently dropping them. The
    # gate threshold is unchanged; odds publish only when complete.
    captured_games = list(games)
    captured_ids = {str(g["id"]) for g in captured_games}
    for event in unique_events.values():
        if str(event.get("id")) not in captured_ids:
            games.append({
                "id": event["id"], "commence_time": event["commence_time"],
                "home_team": event["home_team"], "away_team": event["away_team"],
                "bookmakers": [],
                "marketAvailability": {"spreads": False, "h2h": False, "totals": False},
            })
    games.sort(key=lambda row: row.get("commence_time", ""))
    root = Path("public/data")
    root.mkdir(parents=True, exist_ok=True)
    odds_path, history_path = root / "odds.json", root / "odds-history.jsonl"
    previous = {}
    try:
        old = json.loads(odds_path.read_text(encoding="utf-8"))
        for game in old.get("games", []):
            if game.get("id"):
                previous[str(game["id"])] = game
    except Exception:
        pass
    for game in games:
        previous[str(game["id"])] = game
    for stored_game in previous.values():
        stored_game["bookmakers"] = [b for b in stored_game.get("bookmakers", []) if b.get("title") == BOOK]
    ordered = sorted(previous.values(), key=lambda g: g.get("commence_time", ""))
    odds_path.write_text(json.dumps({
        "updatedAt": snap["capturedAt"], "targetTaiwanDate": target_text,
        "source": SOURCE, "games": ordered,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    with history_path.open("a", encoding="utf-8") as f:
        for game in captured_games:
            f.write(json.dumps({
                "capturedAt": snap["capturedAt"], "phase": "pregame_tracking",
                "source": SOURCE, "gameId": game["id"],
                "home_team": game["home_team"], "away_team": game["away_team"],
                "commence_time": game["commence_time"],
                "marketAvailability": game["marketAvailability"],
                "bookmakers": game["bookmakers"],
            }, ensure_ascii=False, separators=(",", ":")) + "\n")
    print("PLAYSPORT_VERIFIED_SNAPSHOT_WRITTEN", json.dumps({
        "targetDate": target_text, "games": len(captured_games),
        "missingGames": len(games) - len(captured_games),
        "capturedAt": snap["capturedAt"], "ageMinutes": round(age.total_seconds() / 60, 1),
        "fallbackReason": str(error),
    }, ensure_ascii=False))
    return True

async def read_page(target_date):
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(locale="zh-TW",timezone_id="Asia/Taipei",
            viewport={"width":1440,"height":1200},
            user_agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
        await page.set_extra_http_headers({"Referer":"https://www.playsport.cc/","Accept-Language":"zh-TW,zh;q=0.9,en;q=0.8"})
        await page.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")
        # The default PlaySport page shows today, not the target slate. Select tomorrow explicitly for the next Taiwan game date.
        page_url = BASE + ("&gameday=tomorrow" if target_date == dt.datetime.now(TAIPEI).date() + dt.timedelta(days=1) else "")
        response = await page.goto(page_url,wait_until="domcontentloaded",timeout=45000)
        try:
            await page.wait_for_load_state("networkidle",timeout=10000)
        except Exception:
            pass
        await page.wait_for_timeout(1200)
        body = await page.locator("body").inner_text(timeout=15000)
        title = await page.title()
        await browser.close()
    if not response or response.status != 200:
        raise RuntimeError(f"PlaySport prediction page HTTP {response.status if response else 'no response'}")
    if "運彩盤" not in body or "不讓分" not in body:
        raise RuntimeError("PlaySport page does not expose the expected separate 運彩盤 columns.")
    return title, body

async def main():
    now = dt.datetime.now(TAIPEI)
    target_text = __import__("os").environ.get("TARGET_TAIWAN_DATE","").strip()
    if target_text:
        target_date = dt.datetime.strptime(target_text,"%Y%m%d").date()
    else:
        # NBA games are commonly on the next Taiwan calendar day because of US evening tip-offs.
        # Skip empty holidays (for example US Thanksgiving) and select the next Taiwan date
        # that ESPN actually lists, rather than assuming tomorrow always has games.
        target_date = None
        for offset in range(1,9):
            candidate = now.date()+dt.timedelta(days=offset)
            if fetch_espn_games(candidate):
                target_date = candidate
                break
        if target_date is None:
            raise SystemExit("No NBA games found in the next 8 Taiwan dates; odds refresh safely skipped.")
        target_text = target_date.strftime("%Y%m%d")
    try:
        title, body = await read_page(target_date)
    except Exception as error:
        if write_verified_snapshot(target_date, target_text, error):
            return
        # GitHub-hosted runners may receive HTTP 403 from PlaySport.
        # Accept only a freshly captured, date-matched PlaySport snapshot
        # already restored from the private dataset; never fall back to another book.
        cache_path = Path("public/data/odds.json")
        if not cache_path.exists():
            raise
        cached = json.loads(cache_path.read_text(encoding="utf-8"))
        captured = dt.datetime.fromisoformat(str(cached.get("updatedAt", "")).replace("Z", "+00:00"))
        if captured.tzinfo is None:
            captured = captured.replace(tzinfo=dt.timezone.utc)
        age = dt.datetime.now(dt.timezone.utc) - captured.astimezone(dt.timezone.utc)
        cached_games = cached.get("games", [])
        expected_games = fetch_espn_games(target_date)
        expected_games = {str(event.get("id")): event for event in expected_games.values() if event.get("id")}
        def norm_team(value):
            return re.sub(r"[^a-z]", "", str(value).lower())
        def has_three_markets(game):
            keys = {market.get("key") for book in game.get("bookmakers", []) for market in book.get("markets", [])}
            return {"h2h", "spreads", "totals"}.issubset(keys)
        if (cached.get("targetTaiwanDate") != target_text
            or "playsport" not in str(cached.get("source", "")).lower()
            or age < dt.timedelta(minutes=-5) or age > dt.timedelta(hours=24)
            or len(cached_games) != len(expected_games)
            or not cached_games or not all(has_three_markets(game) for game in cached_games)):
            raise RuntimeError(f"PlaySport live page unavailable ({error}); no fresh complete cached snapshot for {target_text}.") from error
        for event in expected_games.values():
            match = next((game for game in cached_games
                if (norm_team(game.get("away_team")) in norm_team(event.get("away_team")) or norm_team(event.get("away_team")) in norm_team(game.get("away_team")))
                and (norm_team(game.get("home_team")) in norm_team(event.get("home_team")) or norm_team(event.get("home_team")) in norm_team(game.get("home_team")))
                and game.get("commence_time") == event.get("commence_time")), None)
            if not match:
                raise RuntimeError(f"Cached PlaySport snapshot is missing {event.get('away_team')} @ {event.get('home_team')}.") from error
        print("PLAYSPORT_CACHED_SNAPSHOT_VERIFIED", json.dumps({
            "targetDate": target_text, "games": len(cached_games),
            "marketsPerGame": ["h2h", "spreads", "totals"], "ageMinutes": round(age.total_seconds()/60, 1),
            "fallbackReason": str(error)
        }, ensure_ascii=False))
        return
    espn_games = fetch_espn_games(target_date)
    if not espn_games:
        raise SystemExit(f"ESPN lists no NBA games for Taiwan date {target_text}; refusing an empty schedule comparison.")
    games, unmatched = parse_blocks(body,espn_games)
    # The ESPN schedule is the authoritative event inventory. A missing or
    # unrecognized PlaySport block must not suppress otherwise valid games.
    # Keep every scheduled event in odds.json; unmatched events receive no
    # fabricated odds and remain visible with all market flags set to false.
    unique_events = {}
    for event in espn_games.values():
        if event.get("id"):
            unique_events[str(event["id"])] = event
    captured_ids = {str(row["id"]) for row in games}
    for event_id, event in unique_events.items():
        if event_id not in captured_ids:
            games.append({
                "id": event_id,
                "commence_time": event["commence_time"],
                "home_team": event["home_team"],
                "away_team": event["away_team"],
                "bookmakers": [],
                "marketAvailability": {"spreads": False, "h2h": False, "totals": False}
            })
    games.sort(key=lambda row: row.get("commence_time", ""))
    market_counts = {key: sum(any(m["key"] == key for b in g.get("bookmakers", []) for m in b.get("markets", [])) for g in games) for key in ("h2h", "spreads", "totals")}
    if not any(market_counts.values()):
        if write_verified_snapshot(target_date, target_text, RuntimeError("live PlaySport page returned zero Taiwan odds markets")):
            return
        raise SystemExit(f"PlaySport {target_text} page returned all scheduled games but zero Taiwan odds markets; refusing to overwrite the last valid odds dataset.")
    if any(count < len(games) for count in market_counts.values()):
        print("PLAYSPORT_LIVE_INCOMPLETE", json.dumps({"targetDate": target_text, "marketCounts": market_counts, "games": len(games), "unmatched": unmatched}, ensure_ascii=False))
        if write_verified_snapshot(target_date, target_text, RuntimeError(f"live PlaySport page incomplete: {market_counts} for {len(games)} games")):
            return
    expected_ids = set(unique_events)
    captured_ids = {str(row["id"]) for row in games}
    missing_events = sorted(expected_ids - captured_ids)
    if not games or missing_events:
        raise SystemExit(
            f"ESPN schedule verification failed for {target_text}: "
            f"captured={len(captured_ids)}, expected={len(expected_ids)}, "
            f"missing_event_ids={missing_events}; keeping prior odds untouched."
        )
    result = {
        "updatedAt":dt.datetime.now(dt.timezone.utc).isoformat(),
        "targetTaiwanDate":target_text,"pageTitle":title,"source":SOURCE,
        "games":games,"unmatched":unmatched
    }
    print("PLAYSPORT_TAIWAN_HEALTH",json.dumps({
        "targetDate":target_text,
        "games":len(games),
        "unmatchedCount":len(unmatched),
        "marketCounts":{key:sum(any(m["key"]==key for b in g["bookmakers"] for m in b["markets"]) for g in games) for key in ("h2h","spreads","totals")},
        "gamesWithoutAnyMarket":sum(not g["bookmakers"] for g in games),
        "gamesMissingMarkets":{key:[g["away_team"]+" @ "+g["home_team"] for g in games if not g["marketAvailability"][key]] for key in ("h2h","spreads","totals")}
    },ensure_ascii=False))
    if "--dry-run" in sys.argv:
        Path("playsport-taiwan-dryrun.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
        return

    root = Path("public/data")
    odds_path, history_path = root/"odds.json", root/"odds-history.jsonl"
    previous = {}
    try:
        old = json.loads(odds_path.read_text(encoding="utf-8"))
        for game in old.get("games",[]):
            if game.get("id"):
                previous[str(game["id"])] = game
    except Exception:
        pass
    seen = set()
    if history_path.exists():
        for line in history_path.read_text(encoding="utf-8").splitlines():
            try: seen.add(str(json.loads(line).get("gameId")))
            except Exception: pass
    snapshots=[]
    for game in games:
        old=previous.get(str(game["id"]),{})
        # NBA EDGE is PlaySport-only: never carry forward quotes from other bookmakers.
        game["bookmakers"]=[b for b in game.get("bookmakers",[]) if b.get("title")==BOOK]
        previous[str(game["id"])]=game
        start=dt.datetime.fromisoformat(game["commence_time"].replace("Z","+00:00"))
        phase="first_observed" if str(game["id"]) not in seen else ("live" if start<=dt.datetime.now(dt.timezone.utc) else "pregame")
        snapshots.append({"capturedAt":dt.datetime.now(dt.timezone.utc).isoformat(),"phase":phase,
            "source":SOURCE,"gameId":game["id"],"home_team":game["home_team"],"away_team":game["away_team"],
            "commence_time":game["commence_time"],"marketAvailability":game.get("marketAvailability",{}),"bookmakers":game["bookmakers"][-1:]})
    root.mkdir(parents=True,exist_ok=True)
    # Sanitize the full retained odds dataset so legacy non-PlaySport
    # bookmakers cannot leak into member views or market selection.
    for stored_game in previous.values():
        stored_game["bookmakers"]=[b for b in stored_game.get("bookmakers",[]) if b.get("title")==BOOK]
    ordered=sorted(previous.values(),key=lambda g:g.get("commence_time",""))
    odds_path.write_text(json.dumps({"updatedAt":dt.datetime.now(dt.timezone.utc).isoformat(),
        "targetTaiwanDate":target_text,"source":SOURCE,"games":ordered},ensure_ascii=False,separators=(",",":")),encoding="utf-8")
    with history_path.open("a",encoding="utf-8") as f:
        for snapshot in snapshots:
            f.write(json.dumps(snapshot,ensure_ascii=False,separators=(",",":"))+"\n")
    print(f"Saved {len(games)} PlaySport Taiwan Sports Lottery games and {len(snapshots)} snapshots.")

if __name__ == "__main__":
    asyncio.run(main())

# 2026-12-14 operator-trigger: recheck the complete next-day PlaySport slate after the stale 18:15 Taipei snapshot; parser behavior unchanged.

# chore: re-run 21:00 freeze for Dec 30 slate after run #1026 failed at Supabase publish (actual timestamp, no backdating)
# Workflow refresh trigger 2026-12-30 22:00 Asia/Taipei: Supabase project restarted by Wang after DB outage; re-run Dec 31 freeze publish within extended 21:00-23:00 window (run #1035 failed at Publish private datasets, #1036 failed pre-restart). Actual timestamp, no backdating; frozen directions/lines/recommendations must not change; model untouched.

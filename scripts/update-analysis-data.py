import json, re, datetime, urllib.request, pathlib, html, sys, time, unicodedata, math

BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba'
HEAD = {'User-Agent': 'Mozilla/5.0 NBA-EDGE/1.1'}

def get(url):
    req = urllib.request.Request(url, headers=HEAD)
    with urllib.request.urlopen(req, timeout=25) as response:
        return json.load(response)

def save(path, data):
    pathlib.Path(path).parent.mkdir(parents=True, exist_ok=True)
    pathlib.Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')

def extract_events(payload):
    if isinstance(payload, dict):
        if isinstance(payload.get('events'), list):
            return payload['events']
        for key in ('schedule', 'team', 'data'):
            value = payload.get(key)
            if isinstance(value, dict) and isinstance(value.get('events'), list):
                return value['events']
    return []

def completed_event(event):
    competition = (event.get('competitions') or [{}])[0]
    status = event.get('status') or competition.get('status') or {}
    typ = status.get('type') or {}
    state = str(typ.get('state') or '').lower()
    name = str(typ.get('name') or status.get('name') or '').lower()
    return typ.get('completed') is True or state in ('post', 'final') or 'final' in name

def score_value(value):
    if isinstance(value, dict):
        value = value.get('value', value.get('displayValue'))
    try:
        return float(value)
    except (TypeError, ValueError):
        return None

def event_row(event, team_id):
    competitions = event.get('competitions') or []
    comp = competitions[0] if competitions else event
    competitors = comp.get('competitors') or []
    own = next((x for x in competitors if str((x.get('team') or {}).get('id') or x.get('id')) == str(team_id)), None)
    opponent = next((x for x in competitors if x is not own), None)
    if not own or not opponent:
        return None
    pf, pa = score_value(own.get('score')), score_value(opponent.get('score'))
    if pf is None or pa is None:
        return None
    return {
        'date': event.get('date') or comp.get('date'),
        'pointsFor': pf,
        'pointsAgainst': pa,
        'win': pf > pa,
        'opponent': (opponent.get('team') or {}).get('displayName', ''),
        'opponentId': str((opponent.get('team') or {}).get('id') or opponent.get('id') or ''),
        'homeAway': str(own.get('homeAway') or '').lower()
    }

def event_game(event):
    competitions = event.get('competitions') or []
    comp = competitions[0] if competitions else event
    competitors = comp.get('competitors') or []
    home = next((x for x in competitors if str(x.get('homeAway') or '').lower() == 'home'), None)
    away = next((x for x in competitors if str(x.get('homeAway') or '').lower() == 'away'), None)
    if not home or not away:
        return None
    home_id = str((home.get('team') or {}).get('id') or home.get('id') or '')
    away_id = str((away.get('team') or {}).get('id') or away.get('id') or '')
    home_score, away_score = score_value(home.get('score')), score_value(away.get('score'))
    if not home_id or not away_id or home_score is None or away_score is None or not completed_event(event):
        return None
    event_season = event.get('season') or {}
    competition_season = comp.get('season') or {}
    season_type = event_season.get('type') or competition_season.get('type')
    if season_type is not None and str(season_type) != '2':
        return None
    return {'id':str(event.get('id') or ''),'date':event.get('date') or comp.get('date'),'homeId':home_id,'awayId':away_id,'homeScore':home_score,'awayScore':away_score}


def compute_current_season_elo(events):
    ratings = {}
    ordered = sorted(events, key=lambda row: row.get('date') or '')
    for event in ordered:
        game = event_game(event)
        if not game:
            continue
        home_rating = ratings.get(game['homeId'], 1500.0)
        away_rating = ratings.get(game['awayId'], 1500.0)
        expected_home = 1.0 / (1.0 + 10 ** (-((home_rating + 65.0) - away_rating) / 400.0))
        actual_home = 1.0 if game['homeScore'] > game['awayScore'] else 0.5 if game['homeScore'] == game['awayScore'] else 0.0
        margin = abs(game['homeScore'] - game['awayScore'])
        mov_multiplier = math.log(margin + 1.0) * (2.2 / (2.2 + 0.001 * abs(home_rating - away_rating))) if margin else 1.0
        delta = 20.0 * mov_multiplier * (actual_home - expected_home)
        ratings[game['homeId']] = home_rating + delta
        ratings[game['awayId']] = away_rating - delta
    return ratings


now = datetime.datetime.now(datetime.timezone.utc)
season = now.year + 1 if now.month >= 7 else now.year
league = get(BASE + '/teams?limit=40')
teams = league.get('sports', [{}])[0].get('leagues', [{}])[0].get('teams', [])
forms = {}
all_events_by_id = {}
roster_map = {}
rosters_by_team = {}

def normalize_player_name(value):
    value = unicodedata.normalize('NFKD', str(value or ''))
    value = ''.join(ch for ch in value if not unicodedata.combining(ch))
    return re.sub(r'[^a-z0-9]', '', value.lower())


for item in teams:
    team = item.get('team', {})
    team_id = str(team.get('id') or '')
    if not team_id:
        continue
    try:
        schedule = get(f'{BASE}/teams/{team_id}/schedule?season={season}')
        events = extract_events(schedule)
        # ESPN sometimes omits the completion boolean while retaining state=post.
        if not events:
            schedule = get(f'{BASE}/teams/{team_id}/schedule')
            events = extract_events(schedule)
        for event in events:
            event_id = str(event.get('id') or '')
            if event_id:
                all_events_by_id[event_id] = event
        rows = []
        for event in events:
            if not completed_event(event):
                continue
            event_season = event.get('season') or {}
            competition_season = ((event.get('competitions') or [{}])[0].get('season') or {})
            season_type = event_season.get('type') or competition_season.get('type')
            if season_type is not None and str(season_type) != '2':
                continue
            row = event_row(event, team_id)
            if row:
                rows.append(row)
        rows.sort(key=lambda row: row.get('date') or '', reverse=True)
        forms[team_id] = {
            'teamId': team_id,
            'team': team.get('displayName'),
            'abbreviation': team.get('abbreviation'),
            'last10': rows[:10]
        }
        try:
            roster = get(f'{BASE}/teams/{team_id}/roster')
            team_roster = []
            seen_roster_ids = set()
            def walk_roster(node):
                if isinstance(node, list):
                    for value in node:
                        walk_roster(value)
                elif isinstance(node, dict):
                    name = node.get('displayName') or node.get('fullName') or node.get('name')
                    athlete_id = node.get('id')
                    if isinstance(name, str) and athlete_id:
                        position = node.get('position') or {}
                        position_abbr = position.get('abbreviation', '') if isinstance(position, dict) else str(position or '')
                        # ESPN roster payloads contain nested taxonomy nodes (e.g. school and position labels).
                        # Keep only actual player records with a recognized basketball position.
                        if position_abbr.upper() in ('PG', 'SG', 'SF', 'PF', 'C', 'G', 'F'):
                            roster_entry = {
                                'team': team.get('abbreviation', ''),
                                'player': name.strip(),
                                'athleteId': str(athlete_id),
                                'position': position_abbr.upper(),
                                'jersey': node.get('jersey')
                            }
                            roster_map[name.strip().lower()] = roster_entry
                            roster_map[f"{team.get('abbreviation', '').upper()}|{normalize_player_name(name)}"] = roster_entry
                            if str(athlete_id) not in seen_roster_ids:
                                team_roster.append(roster_entry)
                                seen_roster_ids.add(str(athlete_id))
                    for key, value in node.items():
                        if key not in ('statistics', 'stats'):
                            walk_roster(value)
            walk_roster(roster)
            if team_roster:
                rosters_by_team[team.get('abbreviation', '')] = team_roster
        except Exception as error:
            print('roster skipped', team_id, str(error)[:100])
    except Exception as error:
        print('schedule skipped', team_id, str(error)[:120])


current_season_elo = compute_current_season_elo(list(all_events_by_id.values()))
for team_id, form in forms.items():
    form['eloRating'] = round(current_season_elo.get(str(team_id), 1500.0), 2)


# Current-season team efficiency metrics from ESPN's public Core API.
# Display as context only until historical backtesting validates use in prediction.
def expand_espn_refs(node, depth=0, budget=None):
    # ESPN Core API frequently returns reference-only objects (notably splits).
    # Resolve a small, bounded number of references instead of treating the
    # wrapper response as if it already contained the statistics.
    if budget is None:
        budget = {'remaining': 12, 'seen': set()}
    if depth > 4:
        return node
    if isinstance(node, list):
        return [expand_espn_refs(value, depth + 1, budget) for value in node]
    if not isinstance(node, dict):
        return node
    ref = node.get('$ref')
    if isinstance(ref, str) and ref.startswith('https://') and budget['remaining'] > 0 and ref not in budget['seen']:
        budget['remaining'] -= 1
        budget['seen'].add(ref)
        try:
            resolved = get(ref)
            if isinstance(resolved, dict):
                merged = dict(node)
                merged.update(resolved)
                node = merged
        except Exception as error:
            print('ESPN reference resolution skipped:', str(error)[:120])
    return {key: expand_espn_refs(value, depth + 1, budget) if isinstance(value, (dict, list)) else value
            for key, value in node.items()}

def extract_team_metrics(payload):
    found = {}
    aliases = {
        # ESPN Core API exposes points per estimated possession, not an OffRtg label.
        'offensiveRating': {'offensiverating', 'offensiveefficiency', 'offensiveefficiencyrating', 'offrtg', 'pointsperestimatedpossessions'},
        'defensiveRating': {'defensiverating', 'defensiveefficiency', 'defensiveefficiencyrating', 'defrtg'},
        'estimatedPossessionsPerGame': {'avgestimatedpossessions'},
        'netRating': {'netrating', 'netefficiency', 'netrtg'},
        'pace': {'pace', 'pacefactor'},
        'trueShootingPct': {'trueshootingpct', 'trueshootingpercentage', 'tspct'},
        'turnoverPct': {'turnoverpct', 'turnoverpercentage', 'tovpct'},
        'reboundPct': {'reboundpct', 'reboundpercentage', 'rebpct'},
        'gamesPlayed': {'gamesplayed', 'games', 'gp'}
    }
    def visit(node):
        if isinstance(node, list):
            for value in node: visit(value)
        elif isinstance(node, dict):
            label = next((node.get(k) for k in ('name', 'abbreviation', 'displayName', 'shortDisplayName') if node.get(k)), None)
            if label is not None:
                normalized = re.sub(r'[^a-z0-9]', '', str(label).lower())
                for target, accepted in aliases.items():
                    if normalized in accepted and target not in found:
                        raw_value = node.get('value', node.get('displayValue'))
                        try: parsed = float(str(raw_value).replace(',', '').replace('%', '').strip())
                        except (TypeError, ValueError): parsed = None
                        if parsed is not None: found[target] = parsed
            for value in node.values():
                if isinstance(value, (dict, list)): visit(value)
    visit(payload)
    return found

team_metrics = {}
previous_metrics = {}
try:
    previous_metrics = json.loads(pathlib.Path('public/data/team-metrics.json').read_text(encoding='utf-8')).get('teams', {})
except Exception:
    pass

for item in teams:
    team = item.get('team', {})
    team_id = str(team.get('id') or '')
    abbreviation = str(team.get('abbreviation') or '')
    if not team_id or not abbreviation: continue
    try:
        stats_url = f'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/seasons/{season}/types/2/teams/{team_id}/statistics?lang=en&region=us'
        payload = get(stats_url)
        expanded_payload = expand_espn_refs(payload)
        metrics = extract_team_metrics(expanded_payload)
        # Normalize ESPN's points-per-estimated-possession ratio to points per 100 possessions.
        if isinstance(metrics.get('offensiveRating'), (int, float)) and 0 < metrics['offensiveRating'] <= 3:
            metrics['offensiveRating'] *= 100
        # Derive season defensive efficiency from completed regular-season team schedules
        # divided by ESPN's average estimated possessions per game.
        possessions = metrics.get('estimatedPossessionsPerGame')
        if isinstance(possessions, (int, float)) and possessions > 0:
            season_rows = [
                event_row(event, team_id)
                for event in all_events_by_id.values()
                if completed_event(event)
                and str(((event.get('season') or {}).get('type') or ((event.get('competitions') or [{}])[0].get('season') or {}).get('type') or '2')) == '2'
            ]
            season_rows = [row for row in season_rows if row]
            if season_rows:
                metrics['defensiveRating'] = (sum(row['pointsAgainst'] for row in season_rows) / len(season_rows)) / possessions * 100
            metrics.pop('estimatedPossessionsPerGame', None)
        if abbreviation == str((teams[0].get('team') or {}).get('abbreviation') or ''):
            categories = ((expanded_payload.get('splits') or {}).get('categories') or expanded_payload.get('categories', [])) if isinstance(expanded_payload, dict) else []
            category_names = [str(x.get('name') or x.get('displayName') or '') for x in categories if isinstance(x, dict)]
            category_stats = []
            for category in categories[:5]:
                if isinstance(category, dict):
                    for stat in (category.get('stats') or [])[:8]:
                        if isinstance(stat, dict):
                            category_stats.append({'name': stat.get('name'), 'abbreviation': stat.get('abbreviation'), 'displayName': stat.get('displayName'), 'value': stat.get('value'), 'displayValue': stat.get('displayValue')})
            print('TEAM_METRICS_RAW_DIAGNOSTIC', json.dumps({'topKeys': list(expanded_payload.keys())[:20] if isinstance(expanded_payload, dict) else str(type(expanded_payload)), 'categoryNames': category_names, 'allStatNames': [stat.get('name') for category in categories if isinstance(category, dict) for stat in (category.get('stats') or []) if isinstance(stat, dict)], 'sampleStats': category_stats[:20]}, ensure_ascii=False)[:7000])
        if len(metrics) >= 2:
            metrics.update({'teamId': team_id, 'abbreviation': abbreviation, 'updatedAt': now.isoformat(), 'stale': False})
            team_metrics[abbreviation] = metrics
        elif abbreviation in previous_metrics:
            old = dict(previous_metrics[abbreviation]); old['stale'] = True; team_metrics[abbreviation] = old
            print('team metrics insufficient; prior snapshot marked stale', abbreviation)
    except Exception as error:
        if abbreviation in previous_metrics:
            old = dict(previous_metrics[abbreviation]); old['stale'] = True; team_metrics[abbreviation] = old
        print('team metrics skipped', abbreviation, str(error)[:120])
    time.sleep(0.15)

if team_metrics:
    save('public/data/team-metrics.json', {
        'updatedAt': now.isoformat(), 'season': str(season),
        'source': 'ESPN public Core API team season statistics',
        'status': 'available' if any(not row.get('stale') for row in team_metrics.values()) else 'stale',
        'teams': team_metrics
    })
else:
    print('No verified current-season team efficiency metrics; preserving prior dataset.')

# If the per-team schedule endpoint shape changes, use one league-wide date-range scoreboard.
games_found = sum(len(x['last10']) for x in forms.values())
if games_found == 0:
    start = (now - datetime.timedelta(days=45)).strftime('%Y%m%d')
    end = now.strftime('%Y%m%d')
    try:
        board = get(f'{BASE}/scoreboard?dates={start}-{end}&limit=1000')
        for event in board.get('events', []):
            if not completed_event(event):
                continue
            event_season = event.get('season') or {}
            if event_season.get('type') is not None and str(event_season.get('type')) != '2':
                continue
            comp = (event.get('competitions') or [{}])[0]
            for competitor in comp.get('competitors', []):
                team_id = str(competitor.get('id') or (competitor.get('team') or {}).get('id') or '')
                if team_id not in forms:
                    continue
                row = event_row(event, team_id)
                if row:
                    forms[team_id]['last10'].append(row)
        for value in forms.values():
            value['last10'].sort(key=lambda row: row.get('date') or '', reverse=True)
            value['last10'] = value['last10'][:10]
        games_found = sum(len(x['last10']) for x in forms.values())
    except Exception as error:
        print('league scoreboard fallback unavailable:', str(error)[:160])

if not forms or games_found == 0:
    raise SystemExit('No completed NBA team results parsed; refusing to overwrite valid team-form data with empty arrays.')

save('public/data/team-form.json', {
    'updatedAt': now.isoformat(),
    'source': 'ESPN public team schedules / scoreboard',
    'teams': forms
})

injuries = []
team_report_status = {}
injury_source = 'NBA Official Injury Report'
injury_url = 'https://official.nba.com/nba-injury-report-2026-27-season/'
try:
    page = urllib.request.urlopen(urllib.request.Request(injury_url, headers=HEAD), timeout=25).read().decode('utf-8', 'ignore')
    links = re.findall(r"""href=["']([^"']+\.pdf)["']""", page, re.I)
    urls = []
    for link in links:
        if link.startswith('/'):
            link = 'https://official.nba.com' + link
        elif link.startswith('//'):
            link = 'https:' + link
        elif not link.startswith('http'):
            link = 'https://official.nba.com/' + link.lstrip('/')
        urls.append(html.unescape(link))
    urls = [url for url in urls if 'injury' in url.lower() and 'report' in url.lower()]
    if urls:
        injury_url = urls[-1]
        pdf = urllib.request.urlopen(urllib.request.Request(injury_url, headers=HEAD), timeout=30).read()
        pathlib.Path('/tmp/nba-injury.pdf').write_bytes(pdf)
        import pypdf
        pdf_text = '\n'.join(page.extract_text() or '' for page in pypdf.PdfReader('/tmp/nba-injury.pdf').pages)
        team_names = {
            'Atlanta Hawks':'ATL','Boston Celtics':'BOS','Brooklyn Nets':'BKN','Charlotte Hornets':'CHA',
            'Chicago Bulls':'CHI','Cleveland Cavaliers':'CLE','Dallas Mavericks':'DAL','Denver Nuggets':'DEN',
            'Detroit Pistons':'DET','Golden State Warriors':'GSW','Houston Rockets':'HOU','Indiana Pacers':'IND',
            'LA Clippers':'LAC','Los Angeles Clippers':'LAC','Los Angeles Lakers':'LAL','Memphis Grizzlies':'MEM',
            'Miami Heat':'MIA','Milwaukee Bucks':'MIL','Minnesota Timberwolves':'MIN','New Orleans Pelicans':'NOP',
            'New York Knicks':'NYK','Oklahoma City Thunder':'OKC','Orlando Magic':'ORL','Philadelphia 76ers':'PHI',
            'Phoenix Suns':'PHX','Portland Trail Blazers':'POR','Sacramento Kings':'SAC','San Antonio Spurs':'SAS',
            'Toronto Raptors':'TOR','Utah Jazz':'UTA','Washington Wizards':'WAS'
        }
        ordered_team_names = sorted(team_names, key=len, reverse=True)
        import pdfplumber
        current_team = None
        seen_official_rows = set()
        submitted_teams = set()
        not_submitted_teams = set()
        teams_with_player_rows = set()
        with pdfplumber.open('/tmp/nba-injury.pdf') as pdf_doc:
            for pdf_page in pdf_doc.pages:
                page_width = pdf_page.width
                words = pdf_page.extract_words(x_tolerance=1, y_tolerance=3, keep_blank_chars=False)
                visual_lines = []
                for word in sorted(words, key=lambda item: (item['top'], item['x0'])):
                    if visual_lines and abs(word['top'] - visual_lines[-1]['top']) <= 2.5:
                        visual_lines[-1]['words'].append(word)
                    else:
                        visual_lines.append({'top': word['top'], 'words': [word]})
                for visual_line in visual_lines:
                    row_words = visual_line['words']
                    line_text = ' '.join(w['text'] for w in row_words).strip()
                    team_text = ' '.join(w['text'] for w in row_words if 0.31 * page_width <= w['x0'] < 0.50 * page_width).strip()
                    player_text = ' '.join(w['text'] for w in row_words if 0.50 * page_width <= w['x0'] < 0.69 * page_width).strip()
                    status_text = ' '.join(w['text'] for w in row_words if 0.69 * page_width <= w['x0'] < 0.79 * page_width).strip()
                    detail = ' '.join(w['text'] for w in row_words if w['x0'] >= 0.79 * page_width).strip()
                    matched_team = next((name for name in ordered_team_names if team_text.lower() == name.lower()), None)
                    if not matched_team:
                        matched_team = next((name for name in ordered_team_names if re.search(r'(?<![A-Za-z])' + re.escape(name) + r'(?![A-Za-z])', line_text, re.I)), None)
                    if re.search(r'NOT\s+YET\s+SUBMITTED', line_text, re.I):
                        not_submitted_team = matched_team or current_team
                        if not_submitted_team:
                            not_submitted_teams.add(team_names[not_submitted_team])
                            submitted_teams.discard(team_names[not_submitted_team])
                        current_team = None
                        continue
                    if matched_team:
                        current_team = matched_team
                        submitted_teams.add(team_names[matched_team])
                    status_match = re.match(r'^(Out|Doubtful|Questionable|Probable|Available)\b', status_text, re.I)
                    if not current_team or not status_match or ',' not in player_text:
                        continue
                    player_name = player_text.strip()
                    name_parts = [part.strip() for part in player_name.split(',')]
                    if len(name_parts) >= 3:
                        last, suffix, first = name_parts[0], name_parts[1], name_parts[2]
                        reordered_name = f"{first} {last} {suffix}"
                    else:
                        last, first = name_parts[0], name_parts[1]
                        reordered_name = f"{first} {last}"
                    row_key = (team_names[current_team], normalize_player_name(reordered_name))
                    if row_key in seen_official_rows:
                        continue
                    seen_official_rows.add(row_key)
                    roster_info = (
                        roster_map.get(f"{team_names[current_team]}|{normalize_player_name(reordered_name)}")
                        or roster_map.get(reordered_name.lower(), {})
                        or roster_map.get(player_name.lower(), {})
                    )
                    injuries.append({
                        'team': team_names[current_team], 'player': reordered_name,
                        'status': status_match.group(1).title(), 'detail': detail,
                        'athleteId': roster_info.get('athleteId'), 'position': roster_info.get('position'),
                        'sourceUrl': injury_url
                    })
                    teams_with_player_rows.add(team_names[current_team])
        submitted_teams.update(teams_with_player_rows)
        not_submitted_teams.difference_update(teams_with_player_rows)
        team_report_status = {
            abbreviation: ('not_submitted' if abbreviation in not_submitted_teams else 'submitted' if abbreviation in submitted_teams else 'unknown')
            for abbreviation in team_names.values()
        }
        print('OFFICIAL_INJURY_PDF_DIAGNOSTIC', json.dumps({
            'url': injury_url, 'pdfCharacters': len(pdf_text),
            'parsedPlayers': len(injuries), 'teamsWithPlayerRows': sorted(teams_with_player_rows), 'submittedTeams': sorted(submitted_teams),
            'notSubmittedTeams': sorted(not_submitted_teams),
            'unknownTeams': sorted(k for k,v in team_report_status.items() if v == 'unknown'),
            'preview': pdf_text[:350]
        }, ensure_ascii=False))
        if injuries:
            injury_source = 'NBA Official Injury Report'
        else:
            print('Official injury report contained no parseable player rows; using ESPN fallback.')
            injuries = []
except Exception as error:
    print('Official injury report unavailable:', str(error)[:160])

if not injuries:
    try:
        injury_url = BASE + '/injuries'
        payload = get(injury_url)
        def walk_injuries(node, team_hint=''):
            if isinstance(node, list):
                for value in node:
                    walk_injuries(value, team_hint)
            elif isinstance(node, dict):
                team_obj = node.get('team') or {}
                if not isinstance(team_obj, dict):
                    team_obj = {}
                team = team_obj.get('abbreviation') or team_obj.get('shortDisplayName') or team_obj.get('displayName') or team_hint
                athlete = node.get('athlete') or node.get('player') or {}
                if isinstance(athlete, dict):
                    name = athlete.get('displayName') or athlete.get('fullName') or athlete.get('name')
                    records = node.get('injuries') or [node]
                    if isinstance(records, dict):
                        records = [records]
                    if isinstance(name, str) and isinstance(records, list):
                        for record in records:
                            if not isinstance(record, dict):
                                continue
                            raw_status = record.get('status')
                            if isinstance(raw_status, dict):
                                raw_status = raw_status.get('description') or raw_status.get('name')
                            raw_type = record.get('type')
                            status = raw_status or record.get('description') or (raw_type.get('description') if isinstance(raw_type, dict) else raw_type)
                            raw_detail = record.get('details') or record.get('longComment') or record.get('comment') or ''
                            if isinstance(raw_detail, dict):
                                detail = ' · '.join(str(raw_detail.get(k)) for k in ('type', 'location', 'detail', 'side', 'returnDate') if raw_detail.get(k))
                            else:
                                detail = str(raw_detail)
                            roster_info = roster_map.get(name.strip().lower(), {})
                            team = team or roster_info.get('team', '')
                            if status:
                                row = {
                                    'team': str(team or '球隊待確認'),
                                    'player': name,
                                    'status': str(status),
                                    'detail': detail,
                                    'athleteId': roster_info.get('athleteId'),
                                    'position': roster_info.get('position'),
                                    'sourceUrl': injury_url
                                }
                                if not any(existing['team'] == row['team'] and existing['player'] == row['player'] for existing in injuries):
                                    injuries.append(row)
                for key, value in node.items():
                    if key not in ('athlete', 'player', 'team'):
                        walk_injuries(value, str(team or team_hint))
        walk_injuries(payload)
        if injuries:
            injury_source = 'ESPN public injury feed (fallback)'
    except Exception as error:
        print('ESPN injury fallback unavailable:', str(error)[:160])

# Enrich listed players with per-game box-score rates and usage where the public source provides them. The model only uses PPG/MPG for its current conservative absence estimate; other rates are shown as context until independently validated.
def numeric_stat(value):
    try:
        return float(str(value).replace(',', '').replace('%', '').strip())
    except (TypeError, ValueError):
        return None

def extract_player_averages(payload):
    found = {
        'pointsPerGame': None, 'minutesPerGame': None,
        'reboundsPerGame': None, 'assistsPerGame': None,
        'stealsPerGame': None, 'blocksPerGame': None,
        'turnoversPerGame': None, 'usageRate': None,
        'gamesPlayed': None
    }
    keys = {
        'pointsPerGame': {'pts', 'avgpoints', 'points', 'pointspergame'},
        'minutesPerGame': {'min', 'avgminutes', 'minutes', 'minutespergame'},
        'reboundsPerGame': {'reb', 'trb', 'avgrebounds', 'rebounds', 'reboundspergame'},
        'assistsPerGame': {'ast', 'avgassists', 'assists', 'assistspergame'},
        'stealsPerGame': {'stl', 'avgsteals', 'steals', 'stealspergame'},
        'blocksPerGame': {'blk', 'avgblocks', 'blocks', 'blockspergame'},
        'turnoversPerGame': {'to', 'tov', 'avgturnovers', 'turnovers', 'turnoverspergame'},
        'usageRate': {'usg%', 'usg', 'usage', 'usagerate', 'usage%'},
        'gamesPlayed': {'gp', 'games', 'gamesplayed'}
    }
    def visit(node):
        if isinstance(node, list):
            for value in node:
                visit(value)
        elif isinstance(node, dict):
            labels = node.get('labels') or node.get('names') or []
            values = node.get('displayValues') or node.get('values') or node.get('totals') or []
            if isinstance(labels, list) and isinstance(values, list):
                for index, label in enumerate(labels):
                    if index < len(values):
                        normalized = re.sub(r'[^a-z0-9%]', '', str(label).strip().lower())
                        for target, accepted in keys.items():
                            if normalized in accepted and found[target] is None:
                                found[target] = numeric_stat(values[index])
            label = next((node.get(k) for k in ('name', 'abbreviation', 'displayName', 'shortDisplayName') if node.get(k)), None)
            if label is not None:
                normalized = re.sub(r'[^a-z0-9%]', '', str(label).strip().lower())
                for target, accepted in keys.items():
                    if normalized in accepted and found[target] is None:
                        for value_key in ('value', 'displayValue', 'displayvalue'):
                            if node.get(value_key) is not None:
                                found[target] = numeric_stat(node.get(value_key))
                                break
            for value in node.values():
                if isinstance(value, (dict, list)):
                    visit(value)
    visit(payload)
    return found

# Estimate how much of a player's production is already represented in the team's recent-form baseline.
# The production model weights last 10 games at 60% and last 5 at 40%.
def extract_played_game_dates(payload):
    played = set()
    found_schema = False
    def event_date(event):
        date = event.get('date') or event.get('gameDate') or event.get('eventDate')
        nested = event.get('event')
        if not date and isinstance(nested, dict):
            date = nested.get('date') or nested.get('gameDate')
        competitions = event.get('competitions')
        if not date and isinstance(competitions, list) and competitions and isinstance(competitions[0], dict):
            date = competitions[0].get('date')
        return date[:10] if isinstance(date, str) and len(date) >= 10 else None
    def event_minutes(event, minute_index=None):
        stats = event.get('stats') or event.get('statistics') or event.get('values') or []
        minutes = None
        if isinstance(stats, list):
            if minute_index is not None and minute_index < len(stats):
                minutes = numeric_stat(stats[minute_index])
            if minutes is None:
                for item in stats:
                    if isinstance(item, dict):
                        label = re.sub(r'[^a-z0-9]', '', str(item.get('name') or item.get('label') or item.get('displayName') or '').lower())
                        if label in ('min', 'minutes', 'minutesplayed', 'avgminutes'):
                            minutes = numeric_stat(item.get('value') if item.get('value') is not None else item.get('displayValue'))
                            break
        elif isinstance(stats, dict):
            for key, value in stats.items():
                label = re.sub(r'[^a-z0-9]', '', str(key).lower())
                if label in ('min', 'minutes', 'minutesplayed', 'avgminutes'):
                    minutes = numeric_stat(value)
                    break
        if minutes is None:
            for key in ('minutes', 'min', 'minutesPlayed'):
                if event.get(key) is not None:
                    minutes = numeric_stat(event.get(key))
                    break
        return minutes
    def walk(node, inherited_minute_index=None):
        nonlocal found_schema
        if isinstance(node, dict):
            labels = node.get('labels') or node.get('displayNames') or node.get('names') or []
            minute_index = inherited_minute_index
            if isinstance(labels, list):
                normalized = [re.sub(r'[^a-z0-9]', '', str(x).lower()) for x in labels]
                local_index = next((i for i, value in enumerate(normalized) if value in ('min', 'minutes', 'avgminutes')), None)
                if local_index is not None:
                    minute_index = local_index
            events = node.get('events') or node.get('eventLog') or []
            if isinstance(events, dict):
                events = list(events.values())
            if isinstance(events, list) and events and minute_index is not None:
                found_schema = True
                for event in events:
                    if isinstance(event, dict):
                        minutes = event_minutes(event, minute_index)
                        date = event_date(event)
                        if minutes is not None and minutes > 0 and date:
                            played.add(date)
            if any(node.get(key) is not None for key in ('minutes', 'min', 'minutesPlayed')) and event_date(node):
                found_schema = True
                minutes = event_minutes(node, minute_index)
                if minutes is not None and minutes > 0:
                    played.add(event_date(node))
            for key, value in node.items():
                if key not in ('events', 'eventLog'):
                    walk(value, minute_index)
        elif isinstance(node, list):
            for item in node:
                walk(item, inherited_minute_index)
    walk(payload)
    return played if found_schema else None

team_form_by_abbr = {}
for team_form in forms.values():
    abbr = str(team_form.get('abbreviation') or '').upper()
    if abbr:
        team_form_by_abbr[abbr] = team_form
team_abbr_aliases = {'GS': 'GSW', 'SA': 'SAS', 'NO': 'NOP', 'NY': 'NYK', 'UTAH': 'UTA', 'PHO': 'PHX'}
recent_presence_enriched = 0
recent_presence_fallback = 0

# Keep previously verified player averages when ESPN's athlete overview/stats endpoint is unavailable.
previous_players = {}
try:
    previous_data = json.loads(pathlib.Path('public/data/injuries.json').read_text(encoding='utf-8'))
    for previous in previous_data.get('players', []):
        key = previous.get('athleteId') or (str(previous.get('team', '')).upper() + '|' + str(previous.get('player', '')).strip().lower())
        if key:
            previous_players[key] = previous
except Exception as error:
    print('Previous injury metrics unavailable:', str(error)[:120])

for player in injuries:
    key = player.get('athleteId') or (str(player.get('team', '')).upper() + '|' + str(player.get('player', '')).strip().lower())
    previous = previous_players.get(key, {})
    for field in ('pointsPerGame', 'minutesPerGame', 'reboundsPerGame', 'assistsPerGame', 'stealsPerGame', 'blocksPerGame', 'turnoversPerGame', 'usageRate', 'gamesPlayed'):
        if player.get(field) is None and previous.get(field) is not None:
            player[field] = previous[field]
    status = str(player.get('status') or '').lower()
    is_absent_or_uncertain = any(term in status for term in ('out', 'inactive', 'suspended', 'doubtful', 'questionable', 'game-time', 'day-to-day'))
    athlete_id = player.get('athleteId')
    if athlete_id:
        overview_averages = extract_player_averages({})
        overview_error = None
        try:
            overview = get(f'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/{athlete_id}/overview')
            overview_averages = extract_player_averages(overview)
        except Exception as error:
            overview_error = str(error)[:100]
        # Prefer the requested current regular-season split; overview can mix career and season categories.
        stats_source = 'ESPN athlete overview fallback'
        averages = overview_averages
        try:
            stats_url = f'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/{athlete_id}/stats?season={season}&seasontype=2'
            season_payload = get(stats_url)
            season_averages = extract_player_averages(season_payload)
            if any(season_averages.get(field) is not None for field in ('pointsPerGame', 'minutesPerGame')):
                averages = {field: season_averages[field] if season_averages.get(field) is not None else overview_averages.get(field) for field in overview_averages}
                stats_source = 'ESPN current-season regular-season stats'
        except Exception as error:
            if overview_error:
                print('player stats unavailable', player.get('player'), 'overview:', overview_error, 'season stats:', str(error)[:100])
            else:
                print('player season stats unavailable', player.get('player'), str(error)[:100])
        player['statsSource'] = stats_source
        player['statsSeason'] = season
        player.update({key: value for key, value in averages.items() if value is not None})
        is_rotation_player = float(player.get('pointsPerGame') or 0) >= 10 or float(player.get('minutesPerGame') or 0) >= 24
        if is_absent_or_uncertain and is_rotation_player:
            team_abbr = team_abbr_aliases.get(str(player.get('team') or '').upper(), str(player.get('team') or '').upper())
            team_form = team_form_by_abbr.get(team_abbr)
            team_games = (team_form or {}).get('last10') or []
            if len(team_games) >= 5:
                try:
                    gamelog = get(f'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/{athlete_id}/gamelog?season={season}&seasontype=2')
                    played_dates = extract_played_game_dates(gamelog)
                    if played_dates is not None:
                        last10_dates = [str(game.get('date') or '')[:10] for game in team_games[:10]]
                        last5_dates = last10_dates[:5]
                        played10 = sum(1 for date in last10_dates if date and date in played_dates)
                        played5 = sum(1 for date in last5_dates if date and date in played_dates)
                        weight10 = played10 / max(1, len(last10_dates))
                        weight5 = played5 / max(1, len(last5_dates))
                        player['recentFormPresenceWeight'] = round(0.6 * weight10 + 0.4 * weight5, 3)
                        player['recentTeamGamesPlayed'] = played10
                        player['recentTeamGamesSample'] = len(last10_dates)
                        player['recentFormPresenceSource'] = 'ESPN current-season gamelog'
                        recent_presence_enriched += 1
                except Exception as error:
                    print('player recent gamelog unavailable', player.get('player'), str(error)[:100])
    if is_absent_or_uncertain and (float(player.get('pointsPerGame') or 0) > 0 or float(player.get('minutesPerGame') or 0) > 0) and 'recentFormPresenceWeight' not in player:
        player['recentFormPresenceWeight'] = 0.5
        player['recentFormPresenceSource'] = 'conservative fallback; recent presence unavailable'
        recent_presence_fallback += 1

save('public/data/rosters.json', {
    'updatedAt': now.isoformat(),
    'source': 'ESPN public team roster',
    'teams': rosters_by_team,
    'status': 'available' if rosters_by_team else 'unavailable'
})

enriched_with_ppg = sum(isinstance(x.get('pointsPerGame'), (int, float)) and x.get('pointsPerGame') > 0 for x in injuries)
enriched_with_mpg = sum(isinstance(x.get('minutesPerGame'), (int, float)) and x.get('minutesPerGame') > 0 for x in injuries)
matched_athlete_ids = sum(bool(x.get('athleteId')) for x in injuries)
print('INJURY_ENRICHMENT_DIAGNOSTIC', json.dumps({
    'injuryRows': len(injuries),
    'matchedAthleteIds': matched_athlete_ids,
    'missingAthleteIds': len(injuries) - matched_athlete_ids,
    'withPPG': enriched_with_ppg,
    'withMPG': enriched_with_mpg,
    'recentFormPresenceEnriched': recent_presence_enriched,
    'recentFormPresenceFallback': recent_presence_fallback,
    'currentSeasonStats': sum(x.get('statsSource') == 'ESPN current-season regular-season stats' for x in injuries),
    'source': injury_source
}, ensure_ascii=False))

save('public/data/injuries.json', {
    'updatedAt': now.isoformat(),
    'source': injury_source,
    'sourceUrl': injury_url,
    'players': injuries,
    'status': 'available' if injuries else 'unavailable',
    'teamReportStatus': team_report_status if injury_source == 'NBA Official Injury Report' and injuries else {}
})
sample_counts = [len(row.get('last10', [])) for row in forms.values()]
valid_efficiency = [abbr for abbr, row in team_metrics.items() if not row.get('stale') and isinstance(row.get('offensiveRating'), (int, float)) and isinstance(row.get('defensiveRating'), (int, float))]
print('TEAM_FORM_DIAGNOSTIC', json.dumps({'teams': len(forms), 'teamsWith3Plus': sum(1 for count in sample_counts if count >= 3), 'teamsWith10': sum(1 for count in sample_counts if count >= 10), 'minRecentGames': min(sample_counts) if sample_counts else 0, 'maxRecentGames': max(sample_counts) if sample_counts else 0}, ensure_ascii=False))
print('TEAM_METRICS_DIAGNOSTIC', json.dumps({'teams': len(team_metrics), 'validOffDef': len(valid_efficiency), 'validTeams': valid_efficiency[:30]}, ensure_ascii=False))
elo_values = [row.get('eloRating') for row in forms.values() if isinstance(row.get('eloRating'), (int, float))]
print('Saved team form for', len(forms), 'teams;', games_found, 'completed team results; Elo ratings:', len(elo_values), 'teams, range:', (min(elo_values), max(elo_values)) if elo_values else 'n/a', '; injury rows:', len(injuries), 'source:', injury_source)

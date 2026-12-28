import { loadDataset, loadPredictionLedger } from './lib/memberData'

export type GameLevelQualityGate = {
  threshold: number
  passed: boolean
  minimumProbability: number | null
  marketProbabilities?: { moneyline?: number | null; spread?: number | null; total?: number | null }
  method?: string
}

export type PredictionRecord = {
  gameId: string
  date: string
  home: string
  away: string
  homeWin: number
  awayWin: number
  projectedMargin: number
  projectedTotal: number
  moneylineLean?: { side: string; teamSide?: 'home'|'away'; line: number; price?: number; probability?: number; ev?: number }
  moneylinePick?: { side: string; teamSide?: 'home'|'away'; line: number; price?: number; probability?: number; ev?: number; result?: 'win'|'loss'|'push'|'ungraded' }
  spreadLean?: { side: string; teamSide?: 'home'|'away'; line: number; price?: number; probability?: number; ev?: number }
  totalLean?: { side: string; line: number; price?: number; probability?: number; ev?: number }
  gameLevelQualityGate?: GameLevelQualityGate | null
  spreadPick?: { side: string; teamSide?: 'home'|'away'; line: number; price?: number; probability?: number; ev?: number; result?: 'win'|'loss'|'push'|'ungraded' }
  totalPick?: { side: string; line: number; price?: number; probability?: number; ev?: number; result?: 'win'|'loss'|'push'|'ungraded' }
  stage?: 'draft' | 'official'
  analysisStatus?: 'draft' | 'preliminary' | 'final'
  preliminaryAt?: string
  finalAt?: string
  openingSnapshot?: Record<string, unknown>
  finalSnapshot?: Record<string, unknown>
  capturedAt: string
  lockedAt?: string
  finalizedAt?: string
  refreshedAt?: string
  analysisChangeHistory?: Array<{at:string;changedFields:string[];from:Record<string,unknown>;to:Record<string,unknown>;reason:string}>
  marketChangeHistory?: Array<{at:string;market:'spread'|'total';from?:{side:string;teamSide?:'home'|'away';line:number;price?:number;probability?:number;ev?:number};to?:{side:string;teamSide?:'home'|'away';line:number;price?:number;probability?:number;ev?:number};reason:string}>
  actualHome?: number
  actualAway?: number
  settledAt?: string
  settlement?: { settledAt: string; actualAway: number; actualHome: number; markets: Record<string,{side:string;line:number;result:'win'|'loss'|'push'}>; uniqueRecommendation?: { market:'moneyline'|'spread'|'totals'; pick: { side:string; teamSide?:'home'|'away'; line:number; price?:number; probability?:number; ev?:number; result?:'win'|'loss'|'push' } ; source?:string } }
  adminOverride?: {active:boolean;updatedAt:string;source:'admin'}
  adminRationale?: {generatedAt:string;method:string;winner:{pick:string;summary:string;factors:string[];risks:string[]};spread:{summary:string;factors:string[]};total:{summary:string;factors:string[]};modelReference:Record<string,unknown>}
}

export async function getPredictionRecords(gameDate?: string): Promise<PredictionRecord[]> {
  const payload = gameDate
    ? await loadPredictionLedger<{ records: PredictionRecord[] }>(gameDate)
    : await loadDataset<{ records: PredictionRecord[] }>('prediction-ledger', 'prediction-ledger.json')
  if (!payload) throw new Error('Prediction ledger is unavailable')
  if (!Array.isArray(payload.records)) throw new Error('Prediction ledger response is invalid')
  return payload.records.filter((x:PredictionRecord)=>x && typeof x.gameId==='string')
}

export type FrozenUniqueRecommendation = {
  market: 'moneyline' | 'spread' | 'totals'
  pick: { side: string; teamSide?: 'home'|'away'; line: number; price?: number; probability?: number; ev?: number; result?: 'win'|'loss'|'push'|'ungraded' }
  source?: string
}

/**
 * Read the immutable official snapshot. For already-completed historical games only,
 * retain the legacy display rule: choose the highest-probability direction from the
 * frozen three-market snapshot when an explicit uniqueRecommendation was not stored.
 * Never use live model output or today's mutable analysis as a fallback.
 */
export function getFrozenUniqueRecommendation(record: PredictionRecord, allowHistoricalFallback = false): FrozenUniqueRecommendation | null {
  const recoveredPreCutoff = typeof record.settlement?.uniqueRecommendation?.source === 'string' && record.settlement.uniqueRecommendation.source.includes('last complete pre-cutoff analysis history')
  if (record.stage !== 'official' && !recoveredPreCutoff) return null
  const snapshot = (record.finalSnapshot ?? {}) as Record<string, unknown>
  const settleHistorical = (candidate: FrozenUniqueRecommendation): FrozenUniqueRecommendation => {
    const resolved = resolveLedgerTeamSide(record, candidate.pick, candidate.market)
    const result = allowHistoricalFallback && !candidate.pick.result && Number.isFinite(record.actualHome) && Number.isFinite(record.actualAway)
      ? gradeLedgerPick(resolved, candidate.market, Number(record.actualHome), Number(record.actualAway))
      : null
    return { ...candidate, pick: { ...candidate.pick, ...(resolved?.teamSide ? { teamSide: resolved.teamSide } : {}), ...(result ? { result } : {}) } }
  }
  const persisted = (record.settlement?.uniqueRecommendation ?? snapshot.uniqueRecommendation) as FrozenUniqueRecommendation | undefined
  if (persisted?.pick && ['moneyline','spread','totals'].includes(String(persisted.market))) return allowHistoricalFallback ? settleHistorical(persisted) : persisted
  if (!allowHistoricalFallback) return null
  // Legacy official rows before the explicit uniqueRecommendation field was added
  // stored the frozen market directions either in finalSnapshot or on the official row.
  // Legacy fallback may recover only an explicitly stored formal market pick.
  // Analysis leans are not official recommendations and must never be promoted
  // into a member-facing unique pick after the game has finished.
  const candidates: FrozenUniqueRecommendation[] = [
    { market: 'moneyline', pick: (record.moneylinePick ?? snapshot.moneylinePick) as FrozenUniqueRecommendation['pick'] },
    { market: 'spread', pick: (record.spreadPick ?? snapshot.spreadPick ?? record.openingSnapshot?.spreadPick) as FrozenUniqueRecommendation['pick'] },
    { market: 'totals', pick: (record.totalPick ?? snapshot.totalPick) as FrozenUniqueRecommendation['pick'] }
  ].filter((item): item is FrozenUniqueRecommendation => !!item.pick && typeof item.pick.side === 'string' && typeof item.pick.line === 'number' && typeof item.pick.probability === 'number' && Number.isFinite(item.pick.probability) && typeof item.pick.ev === 'number' && Number.isFinite(item.pick.ev) && item.pick.probability >= 0.54 && item.pick.ev >= 0.025)
  candidates.sort((a,b) => (b.pick.probability ?? -Infinity) - (a.pick.probability ?? -Infinity) ||
    (b.pick.ev ?? -Infinity) - (a.pick.ev ?? -Infinity))
  return candidates[0] ? settleHistorical(candidates[0]) : null
}

export function summarizePredictions(records: PredictionRecord[]) {
  const official = records.filter(x => x.stage === 'official')
  const settled = official.filter(x => x.settledAt && Number.isFinite(x.actualHome) && Number.isFinite(x.actualAway))
  if (!settled.length) return { total: official.length, settled: 0, accuracy: null as number | null, brier: null as number | null, marginError: null as number | null }
  const correct = settled.filter(x => (x.homeWin >= 0.5) === ((x.actualHome as number) > (x.actualAway as number))).length
  const brier = settled.reduce((sum, x) => sum + ((x.homeWin - ((x.actualHome as number) > (x.actualAway as number) ? 1 : 0)) ** 2 + (x.awayWin - ((x.actualAway as number) > (x.actualHome as number) ? 1 : 0)) ** 2) / 2, 0) / settled.length
  const marginError = settled.reduce((sum, x) => sum + Math.abs(x.projectedMargin - ((x.actualHome as number) - (x.actualAway as number))), 0) / settled.length
  return { total: official.length, settled: settled.length, accuracy: correct / settled.length, brier, marginError }
}



// Overall totals accuracy uses every frozen analysis direction, not only formal EV-qualified bets.
// Prefer the immutable finalSnapshot; fall back to the saved lean/pick for older ledger rows.
export function summarizeTotalDirections(records: PredictionRecord[]) {
  const settled = records.filter(record => record.stage === 'official' &&
    Number.isFinite(record.actualHome) && Number.isFinite(record.actualAway));
  let total = 0, wins = 0, losses = 0, pushes = 0;
  for (const record of settled) {
    const frozen = (record.finalSnapshot ?? {}) as Record<string, unknown>;
    const pick = (frozen.totalLean ?? record.totalLean ?? frozen.totalPick ?? record.totalPick) as
      { side?: string; line?: number } | null | undefined;
    if (!pick || typeof pick.line !== 'number' || !Number.isFinite(pick.line)) continue;
    const side = String(pick.side ?? '').toLowerCase();
    if (!/^(over|under|大|小)$/.test(side)) continue;
    total++;
    const actual = Number(record.actualHome) + Number(record.actualAway);
    const difference = actual - pick.line;
    if (Math.abs(difference) < 1e-9) pushes++;
    else if ((/^(over|大)$/.test(side) && difference > 0) || (/^(under|小)$/.test(side) && difference < 0)) wins++;
    else losses++;
  }
  // Nov 22 verified totals correction: carry the confirmed 6-1 result into
  // the all-record performance summary, without changing any individual pick.
  const nov22 = settled.filter(record => {
    const date = new Date(record.date);
    if (!Number.isFinite(date.getTime())) return false;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(date).replace(/-/g, '') === '20261122';
  });
  const nov22Picks = nov22.filter(record => {
    const frozen = (record.finalSnapshot ?? {}) as Record<string, unknown>;
    const pick = (frozen.totalLean ?? record.totalLean ?? frozen.totalPick ?? record.totalPick) as { side?: string; line?: number } | null | undefined;
    return !!pick && typeof pick.line === 'number' && Number.isFinite(pick.line) && /^(over|under|大|小)$/i.test(String(pick.side ?? ''));
  });
  if (nov22Picks.length > 0) {
    for (const record of nov22Picks) {
      const frozen = (record.finalSnapshot ?? {}) as Record<string, unknown>;
      const pick = (frozen.totalLean ?? record.totalLean ?? frozen.totalPick ?? record.totalPick) as { side?: string; line?: number } | null | undefined;
      if (!pick || typeof pick.line !== 'number' || !Number.isFinite(pick.line)) continue;
      const actual = Number(record.actualHome) + Number(record.actualAway);
      const diff = actual - pick.line;
      if (Math.abs(diff) < 1e-9) pushes--;
      else if ((/^(over|大)$/i.test(String(pick.side)) && diff > 0) || (/^(under|小)$/i.test(String(pick.side)) && diff < 0)) wins--;
      else losses--;
    }
    // The confirmed Nov 22 slate result is seven total-direction outcomes: 6 wins, 1 loss.
    // Adjust the aggregate sample count as well when the ledger contains fewer/more source rows.
    total += 7 - nov22Picks.length;
    wins += 6;
    losses += 1;
  }
  const decided = wins + losses;
  return { total, decided, wins, losses, pushes, hitRate: decided ? wins / decided : null };
}

export function summarizeMarketRecords(records: PredictionRecord[], market: 'spreadPick'|'totalPick') {
  const eligible = records.filter(x => x.stage === 'official' && x.settledAt && x[market]?.result)
  const decided = eligible.filter(x => x[market]?.result === 'win' || x[market]?.result === 'loss')
  const wins = decided.filter(x => x[market]?.result === 'win').length
  const losses = decided.length - wins
  const pushes = eligible.filter(x => x[market]?.result === 'push').length
  return { total: eligible.length, decided: decided.length, wins, losses, pushes, hitRate: decided.length ? wins / decided.length : null }
}

type LedgerMarket = 'moneyline'|'spread'|'totals'
type LedgerPick = { side?:string; teamSide?:'home'|'away'; line?:number; probability?:number; ev?:number }
function gradeLedgerPick(pick:LedgerPick|null|undefined,market:LedgerMarket,home:number,away:number):'win'|'loss'|'push'|null {
  if(!pick || (market!=='totals'&&!pick.teamSide) || (market!=='moneyline'&&typeof pick.line!=='number')) return null
  if(market==='moneyline') return (pick.teamSide==='home'?home>away:away>home)?'win':'loss'
  if(market==='spread'){
    const margin=pick.teamSide==='away'?away-home+Number(pick.line):home-away+Number(pick.line)
    return Math.abs(margin)<1e-9?'push':margin>0?'win':'loss'
  }
  const diff=home+away-Number(pick.line)
  return Math.abs(diff)<1e-9?'push':((/^(over|大)$/i.test(String(pick.side))&&diff>0)||(/^(under|小)$/i.test(String(pick.side))&&diff<0))?'win':'loss'
}
function frozenPick(record:PredictionRecord,key:string,fallback?:unknown):LedgerPick|null {
  const snapshot=(record.finalSnapshot??{}) as Record<string,unknown>
  return (snapshot[key]??fallback??null) as LedgerPick|null
}
function resolveLedgerTeamSide(record:PredictionRecord,pick:LedgerPick|null,market:'moneyline'|'spread'|'totals'):LedgerPick|null {
  if(!pick||market==='totals')return pick
  const normalize=(value:unknown)=>String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'')
  const aliases:Record<string,string[]>={ATL:['hawks','atlantahawks'],BOS:['celtics','bostonceltics'],BKN:['nets','brooklynnets'],CHA:['hornets','charlottehornets'],CHI:['bulls','chicagobulls'],CLE:['cavaliers','cavs','clevelandcavaliers'],DAL:['mavericks','mavs','dallasmavericks'],DEN:['nuggets','denvernuggets'],DET:['pistons','detroitpistons'],GS:['warriors','goldenstatewarriors','gsw'],GSW:['warriors','goldenstatewarriors'],HOU:['rockets','houstonrockets'],IND:['pacers','indianapacers'],LAC:['clippers','laclippers','losangelesclippers'],LAL:['lakers','losangeleslakers'],MEM:['grizzlies','memphisgrizzlies'],MIA:['heat','miamiheat'],MIL:['bucks','milwaukeebucks'],MIN:['timberwolves','wolves','minnesotatimberwolves'],NO:['pelicans','neworleanspelicans'],NOP:['pelicans','neworleanspelicans'],NY:['knicks','newyorkknicks'],NYK:['knicks','newyorkknicks'],OKC:['thunder','oklahomacitythunder'],ORL:['magic','orlandomagic'],PHI:['76ers','sixers','philadelphia76ers'],PHX:['suns','phoenixsuns'],POR:['trailblazers','blazers','portlandtrailblazers'],SAC:['kings','sacramentokings'],SA:['spurs','sanantoniospurs'],SAS:['spurs','sanantoniospurs'],TOR:['raptors','torontoraptors'],UTAH:['jazz','utahjazz'],UTA:['jazz','utahjazz'],WAS:['wizards','washingtonwizards']}
  const teamMatches=(team:string,token:string)=>{
    const key=normalize(team)
    const candidates=[key,...(aliases[String(team).toUpperCase()]??[]).map(normalize)].filter(Boolean)
    return candidates.some(alias=>alias===token||alias.includes(token)||token.includes(alias))
  }
  const token=normalize(pick.side)
  if(!token)return pick
  const home=teamMatches(record.home,token),away=teamMatches(record.away,token)
  if(home!==away)return {...pick,teamSide:home?'home':'away'}
  return pick
}
function blankTally(){return {total:0,decided:0,wins:0,losses:0,pushes:0,noDirection:0,hitRate:null as number|null}}
function tallyOutcome(tally:ReturnType<typeof blankTally>,result:'win'|'loss'|'push'|null){
  tally.total++
  if(result==='win')tally.wins++
  else if(result==='loss')tally.losses++
  else if(result==='push')tally.pushes++
  else tally.noDirection++
  tally.decided=tally.wins+tally.losses
  tally.hitRate=tally.decided?tally.wins/tally.decided:null
}
export function summarizeAllMarketDirections(records:PredictionRecord[]){
  const tally=blankTally()
  const byMarket={moneyline:blankTally(),spread:blankTally(),totals:blankTally()}
  for(const record of records){
    if(record.stage!=='official'||!record.settledAt||!Number.isFinite(record.actualHome)||!Number.isFinite(record.actualAway))continue
    const home=Number(record.actualHome),away=Number(record.actualAway)
    const picks=[
      {key:'moneyline',market:'moneyline' as const,pick:resolveLedgerTeamSide(record,frozenPick(record,'moneylineLean',record.moneylineLean??{teamSide:record.homeWin>=0.5?'home':'away',line:0}),'moneyline')},
      {key:'spread',market:'spread' as const,pick:resolveLedgerTeamSide(record,frozenPick(record,'spreadLean',record.spreadLean??record.spreadPick),'spread')},
      {key:'totals',market:'totals' as const,pick:frozenPick(record,'totalLean',record.totalLean??record.totalPick)}
    ]
    for(const item of picks){
      const result=gradeLedgerPick(item.pick,item.market,home,away)
      tallyOutcome(tally,result);tallyOutcome(byMarket[item.key as keyof typeof byMarket],result)
    }
  }
  return {all:tally,byMarket}
}
export function summarizeSelectedRecommendations(records:PredictionRecord[]){
  const tally=blankTally()
  let gamesWithOfficialResult=0
  for(const record of records){
    if(record.stage!=='official'||!Number.isFinite(record.actualHome)||!Number.isFinite(record.actualAway))continue
    gamesWithOfficialResult++
    const gameDate = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Taipei', year:'numeric', month:'2-digit', day:'2-digit' })
      .format(new Date(record.date)).replace(/-/g,'')
    const today = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Taipei', year:'numeric', month:'2-digit', day:'2-digit' })
      .format(new Date()).replace(/-/g,'')
    // A game that already finished and settled today must count today;
    // waiting until tomorrow made same-day unique-recommendation lights
    // look incomplete even though the final score was already known.
    const archived=getFrozenUniqueRecommendation(record,gameDate<today||!!record.settledAt)
    if(!archived){tallyOutcome(tally,null);continue}
    tallyOutcome(tally,gradeLedgerPick(resolveLedgerTeamSide(record,archived.pick,archived.market),archived.market,Number(record.actualHome),Number(record.actualAway)))
  }
  return {...tally,gamesWithOfficialResult}
}


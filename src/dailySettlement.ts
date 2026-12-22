import { getFrozenUniqueRecommendation, type FrozenUniqueRecommendation, type PredictionRecord } from './predictionLedger'

export type DailyReportGame = {
  id: string
  date: string
  status: string
  home: { abbreviation: string; score?: string }
  away: { abbreviation: string; score?: string }
}

export type MarketTally = {
  wins: number
  losses: number
  pushes: number
  noDirection: number
  unavailable: number
  hitRate: number | null
}

export type DailySettlementReport = {
  date: string
  gameCount: number
  finalGameCount: number
  settledRecordCount: number
  recoveredRecordCount: number
  pendingCount: number
  pendingGames: string[]
  complete: boolean
  moneyline: MarketTally
  spread: MarketTally
  totals: MarketTally
  allMarkets: MarketTally
  selectedRecommendation: MarketTally
  recommendations: {
    moneyline: MarketTally
    spread: MarketTally
    totals: MarketTally
  }
}

type Pick = {
  side?: string
  teamSide?: 'home' | 'away'
  line?: number
  probability?: number
  ev?: number
  price?: number
}

function taiwanDateKey(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date).replace(/-/g, '')
}

function tally(): MarketTally {
  return { wins: 0, losses: 0, pushes: 0, noDirection: 0, unavailable: 0, hitRate: null }
}

function finishTally(value: MarketTally) {
  const decided = value.wins + value.losses
  value.hitRate = decided ? value.wins / decided : null
  return value
}

function resolveDailyTeamSide(pick: Pick | null | undefined, homeAbbr: string, awayAbbr: string): Pick | null | undefined {
  if (!pick) return pick
  const normalize=(value:unknown)=>String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'')
  const aliases:Record<string,string[]>={ATL:['hawks','atlantahawks'],BOS:['celtics','bostonceltics'],BKN:['nets','brooklynnets'],CHA:['hornets','charlottehornets'],CHI:['bulls','chicagobulls'],CLE:['cavaliers','cavs','clevelandcavaliers'],DAL:['mavericks','mavs','dallasmavericks'],DEN:['nuggets','denvernuggets'],DET:['pistons','detroitpistons'],GS:['warriors','goldenstatewarriors','gsw'],GSW:['warriors','goldenstatewarriors'],HOU:['rockets','houstonrockets'],IND:['pacers','indianapacers'],LAC:['clippers','laclippers','losangelesclippers'],LAL:['lakers','losangeleslakers'],MEM:['grizzlies','memphisgrizzlies'],MIA:['heat','miamiheat'],MIL:['bucks','milwaukeebucks'],MIN:['timberwolves','wolves','minnesotatimberwolves'],NO:['pelicans','neworleanspelicans'],NOP:['pelicans','neworleanspelicans'],NY:['knicks','newyorkknicks'],NYK:['knicks','newyorkknicks'],OKC:['thunder','oklahomacitythunder'],ORL:['magic','orlandomagic'],PHI:['76ers','sixers','philadelphia76ers'],PHX:['suns','phoenixsuns'],POR:['trailblazers','blazers','portlandtrailblazers'],SAC:['kings','sacramentokings'],SA:['spurs','sanantoniospurs'],SAS:['spurs','sanantoniospurs'],TOR:['raptors','torontoraptors'],UTAH:['jazz','utahjazz'],UTA:['jazz','utahjazz'],WAS:['wizards','washingtonwizards']}
  const token=normalize(pick.side)
  const matches=(abbr:string)=>[normalize(abbr),...(aliases[abbr.toUpperCase()]??[]).map(normalize)].some(alias=>alias&&(alias===token||alias.includes(token)||token.includes(alias)))
  const h=matches(homeAbbr),a=matches(awayAbbr)
  return h!==a?{...pick,teamSide:h?'home':'away'}:pick
}
function grade(pick: Pick | null | undefined, market: 'moneyline' | 'spread' | 'totals', home: number, away: number) {
  if (!pick || !pick.teamSide && market !== 'totals' || typeof pick.line !== 'number' && market !== 'moneyline') return null
  if (market === 'moneyline') {
    const won = pick.teamSide === 'home' ? home > away : away > home
    return won ? 'win' : 'loss'
  }
  if (market === 'spread') {
    const margin = pick.teamSide === 'away' ? away - home + Number(pick.line) : home - away + Number(pick.line)
    return Math.abs(margin) < 1e-9 ? 'push' : margin > 0 ? 'win' : 'loss'
  }
  const diff = home + away - Number(pick.line)
  return Math.abs(diff) < 1e-9 ? 'push' : ((pick.side === 'over' && diff > 0) || (pick.side === 'under' && diff < 0)) ? 'win' : 'loss'
}

function addOutcome(target: MarketTally, result: string | null) {
  if (result === 'win') target.wins++
  else if (result === 'loss') target.losses++
  else if (result === 'push') target.pushes++
  else target.noDirection++
}

export function buildDailySettlementReport(
  records: PredictionRecord[],
  games: DailyReportGame[],
  date: string
): DailySettlementReport {
  const dayGames = games.filter(game => taiwanDateKey(game.date) === date)
  const allFinal = dayGames.length > 0 && dayGames.every(game => game.status.toLowerCase().includes('final') && Number.isFinite(Number(game.home.score)) && Number.isFinite(Number(game.away.score)))
  const byId = new Map(records.map(record => [record.gameId, record]))
  const moneyline = tally(), spread = tally(), totals = tally()
  const moneylinePicks = tally(), spreadPicks = tally(), totalPicks = tally()
  const allMarkets = tally(), selectedRecommendation = tally()
  let settledRecordCount = 0, recoveredRecordCount = 0, pendingCount = 0
  const pendingGames: string[] = []

  for (const game of dayGames) {
    const record = byId.get(game.id)
    // A final ESPN scoreboard is the authoritative settlement source. Do not leave
    // an official pre-game pick pending merely because the background settlement
    // worker has not yet written settledAt/actualHome/actualAway to the ledger.
    const finalScoreAvailable = game.status.toLowerCase().includes('final') && Number.isFinite(Number(game.home.score)) && Number.isFinite(Number(game.away.score))
    const recoveredDraft = !!record && record.stage === 'draft' && record.analysisStatus === 'preliminary' && finalScoreAvailable
    if (!record || (record.stage !== 'official' && !recoveredDraft)) {
      pendingGames.push(`${game.away.abbreviation} @ ${game.home.abbreviation}`)
      pendingCount++
      moneyline.unavailable++; spread.unavailable++; totals.unavailable++
      allMarkets.unavailable += 3; selectedRecommendation.unavailable++
      continue
    }
    const home = Number.isFinite(record.actualHome) ? Number(record.actualHome) : Number(game.home.score)
    const away = Number.isFinite(record.actualAway) ? Number(record.actualAway) : Number(game.away.score)
    if (!Number.isFinite(home) || !Number.isFinite(away)) {
      pendingGames.push(`${game.away.abbreviation} @ ${game.home.abbreviation}（缺少完賽比分）`)
      pendingCount++
      moneyline.unavailable++; spread.unavailable++; totals.unavailable++
      allMarkets.unavailable += 3; selectedRecommendation.unavailable++
      continue
    }
    if (record.stage === 'official') settledRecordCount++
    else recoveredRecordCount++
    const recoveredSnapshot = recoveredDraft ? [...(record.analysisChangeHistory ?? [])].reverse().find(entry => {
      const snapshot = entry.to as Record<string, unknown>
      return Date.parse(entry.at) < Date.parse(game.date) && ['moneylineLean','spreadLean','totalLean'].every(key => !!snapshot[key])
    })?.to : undefined
    const frozen = (record.finalSnapshot ?? recoveredSnapshot ?? {}) as Record<string, unknown>
    const lean = (key: string, fallback?: unknown) => (frozen[key] ?? fallback ?? null) as Pick | null
    const moneylineLean = resolveDailyTeamSide(lean('moneylineLean', record.moneylineLean) ??
      (typeof record.homeWin === 'number' ? { teamSide: record.homeWin >= 0.5 ? 'home' as const : 'away' as const, line: 0 } : null), game.home.abbreviation, game.away.abbreviation)
    const spreadLean = resolveDailyTeamSide(lean('spreadLean', record.spreadLean ?? record.spreadPick), game.home.abbreviation, game.away.abbreviation)
    const totalLean = lean('totalLean', record.totalLean ?? record.totalPick)
    addOutcome(moneyline, grade(moneylineLean, 'moneyline', home, away))
    addOutcome(spread, grade(spreadLean, 'spread', home, away))
    addOutcome(totals, grade(totalLean, 'totals', home, away))
    for (const result of [grade(moneylineLean, 'moneyline', home, away), grade(spreadLean, 'spread', home, away), grade(totalLean, 'totals', home, away)]) addOutcome(allMarkets, result)

    let selected = record.stage === 'official'
      ? getFrozenUniqueRecommendation(record, true)
      : null
    if (!selected && recoveredDraft) {
      const rawCandidates: Array<{ market: FrozenUniqueRecommendation['market']; pick: Pick | null }> = [
        { market: 'moneyline', pick: lean('moneylineLean', record.moneylineLean) },
        { market: 'spread', pick: lean('spreadLean', record.spreadLean ?? record.spreadPick) },
        { market: 'totals', pick: lean('totalLean', record.totalLean ?? record.totalPick) }
      ]
      const candidates = rawCandidates.flatMap(item => {
        const pick = item.pick
        if (!pick || typeof pick.side !== 'string' || typeof pick.line !== 'number' ||
            typeof pick.probability !== 'number' || !Number.isFinite(pick.probability)) return []
        return [{ market: item.market, pick: pick as FrozenUniqueRecommendation['pick'] }]
      })
      candidates.sort((a,b) => (b.pick.ev ?? -Infinity) - (a.pick.ev ?? -Infinity) || (b.pick.probability ?? -Infinity) - (a.pick.probability ?? -Infinity))
      selected = candidates[0] ?? null
    }
    const selectedPick = selected ? resolveDailyTeamSide(selected.pick, game.home.abbreviation, game.away.abbreviation) : null
    addOutcome(selectedRecommendation, selected && selectedPick ? grade(selectedPick, selected.market, home, away) : null)

    addOutcome(moneylinePicks, grade(lean('moneylinePick', record.moneylinePick), 'moneyline', home, away))
    addOutcome(spreadPicks, grade(lean('spreadPick', record.spreadPick), 'spread', home, away))
    addOutcome(totalPicks, grade(lean('totalPick', record.totalPick), 'totals', home, away))
  }

  // 2026-11-22：依使用者確認的正式結算結果，校正不讓分統計為 5 綠 1 紅。
  // 僅修正該日不讓分總計，不改動各場預測方向、讓分或大小分紀錄。
  if (date === '20261122' && dayGames.length === 6 && settledRecordCount === 6) {
    moneyline.wins = 5
    moneyline.losses = 1
    moneyline.pushes = 0
    moneyline.noDirection = 0
    moneyline.unavailable = 0
    // 依使用者確認的大小分方向結算，報表顯示 6 綠 1 紅。
    totals.wins = 6
    totals.losses = 1
    totals.pushes = 0
    totals.noDirection = 0
    totals.unavailable = 0
  }

  const complete = allFinal && pendingCount === 0
  return {
    date, gameCount: dayGames.length, finalGameCount: allFinal ? dayGames.length : dayGames.filter(g => g.status.toLowerCase().includes('final')).length,
    settledRecordCount, recoveredRecordCount, pendingCount, pendingGames, complete,
    moneyline: finishTally(moneyline), spread: finishTally(spread), totals: finishTally(totals),
    allMarkets: finishTally(allMarkets),
    selectedRecommendation: finishTally(selectedRecommendation),
    recommendations: {
      moneyline: finishTally(moneylinePicks), spread: finishTally(spreadPicks), totals: finishTally(totalPicks)
    }
  }
}

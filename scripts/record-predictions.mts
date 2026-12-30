// Manual trigger: refresh the Taiwan 2026-12-23 three-game NBA slate and V2.5 three-market forecasts.
// Manual refresh requested 2026-12-18: rebuild the Taiwan 2026-12-19 NBA slate with current team form, official injuries, and three-market odds.
// Trigger a fresh verified NBA EDGE pregame prediction, Taiwan-odds, and settlement refresh.
import { readFile, writeFile } from 'node:fs/promises'
import { analyzeMatch, coverProbability, totalProbability, decimalExpectedValue, TOTAL_PROJECTION_CALIBRATION, type TeamFormData, type InjuryData, type TeamMetricsData, type ProbabilityCalibrator, type MarketErrorCalibration } from '../src/model'

type MarketPick = { side:string; teamSide?:'home'|'away'; line:number; price?:number; probability?:number; ev?:number; result?:'win'|'loss'|'push'|'ungraded' }
type Row = { gameId:string; date:string; home:string; away:string; homeWin:number; awayWin:number; projectedMargin:number; projectedTotal:number; moneylineLean?:MarketPick; moneylinePick?:MarketPick; spreadLean?:MarketPick; totalLean?:MarketPick; spreadPick?:MarketPick; totalPick?:MarketPick; latestMarketReview?:{moneylinePick?:MarketPick;spreadPick?:MarketPick;totalPick?:MarketPick;updatedAt:string}; marketChangeHistory?:Array<{at:string;market:'moneyline'|'spread'|'total';from?:MarketPick;to?:MarketPick;reason:string}>; analysisChangeHistory?:Array<{at:string;changedFields:string[];from:Record<string,unknown>;to:Record<string,unknown>;reason:string}>; paceAdjustment?:number; totalTrend?:number|null; totalStdDev?:number; homeInjuryImpact?:number; awayInjuryImpact?:number; injuryRisk?:string; confidence?:'低'|'中'|'高'; marketRecommendationReadiness?:{moneyline:boolean;spread:boolean;total:boolean}; modelVersion?:string; stage?:'draft'|'official'; analysisStatus?:'draft'|'preliminary'|'final'; preliminaryAt?:string; finalAt?:string; openingSnapshot?:Record<string,unknown>; finalSnapshot?:Record<string,unknown>; capturedAt:string; lockedAt?:string; actualHome?:number; actualAway?:number; settledAt?:string; recoverySource?:string; settlement?:Record<string,any>; revisionHistory?:Array<{at:string;requestTag:string;reason:string;previousSnapshot:Record<string,unknown>}> }
const base = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba'
const readJson = async <T>(path:string):Promise<T|null> => { try { return JSON.parse(await readFile(path,'utf8')) as T } catch { return null } }
const normalizeInjuryTeamKey=(value:string)=>{const key=(value??'').toUpperCase().trim();const aliases:Record<string,string>={GS:'GSW',SA:'SAS',NO:'NOP',NY:'NYK',UTAH:'UTA',PHO:'PHX',WSH:'WAS'};return aliases[key]??key}
const officialReportVerifiedForMatch=(homeAbbr:string,awayAbbr:string)=>{
  const updated=Date.parse(injuries?.updatedAt??'')
  const age=Date.now()-updated
  const statuses=injuries?.teamReportStatus
  const fresh=!!injuries&&injuries.status==='available'&&injuries.source?.includes('NBA Official Injury Report')&&Number.isFinite(updated)&&age>=-5*60*1000&&age<=24*60*60*1000
  const verified=!!fresh&&!!statuses&&[homeAbbr,awayAbbr].every(abbr=>statuses[normalizeInjuryTeamKey(abbr)]==='submitted')
  return {verified,home:normalizeInjuryTeamKey(homeAbbr),away:normalizeInjuryTeamKey(awayAbbr),homeStatus:statuses?.[normalizeInjuryTeamKey(homeAbbr)]??'missing',awayStatus:statuses?.[normalizeInjuryTeamKey(awayAbbr)]??'missing',ageMs:Number.isFinite(updated)?age:null}
}
const enforceOfficialInjuryGate=<T extends {injuryRisk?:string;homeInjuryImpact?:number;awayInjuryImpact?:number}>(prediction:T,homeAbbr:string,awayAbbr:string)=>{
  const check=officialReportVerifiedForMatch(homeAbbr,awayAbbr)
  if(!check.verified){prediction.injuryRisk='待確認';prediction.homeInjuryImpact=0;prediction.awayInjuryImpact=0}
  console.log('NBA_EDGE_MATCH_INJURY_GATE:',JSON.stringify({home:check.home,away:check.away,homeStatus:check.homeStatus,awayStatus:check.awayStatus,verified:check.verified,modelRisk:prediction.injuryRisk,ageMs:check.ageMs}))
  return prediction
}
// Production model is pinned to the last walk-forward-validated live formula.
// Do not silently promote a different backtest variant; change this only after a reviewed comparison.
const ACTIVE_MODEL_VERSION = 'recent-form-pace-elo-v2.5-live-formula-walkforward-calibrated'
const ACTIVE_MODEL_TAG = `${ACTIVE_MODEL_VERSION}-totals-pace-neutral-total-regression-v1`
const now = new Date()
const forceReviewDate = process.env.NBA_EDGE_FORCE_REVIEW_DATE ?? ''
const forceReviewTag = process.env.NBA_EDGE_FORCE_REVIEW_TAG ?? ''
const tw = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)
const twNoDash = tw.replace(/-/g,'')
const taiwanDateKey=(value:string|Date)=>{const date=new Date(value);return Number.isFinite(date.getTime())?new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(date):''}
const getFinalReviewCutoffAt=(gameDate:string)=>{
  const localDate=taiwanDateKey(gameDate)
  if(!localDate) return undefined
  const [y,m,d]=localDate.split('-').map(Number)
  const previousDay=new Date(Date.UTC(y,m-1,d-1)).toISOString().slice(0,10)
  const cutoff=new Date(`${previousDay}T21:00:00+08:00`)
  return Number.isFinite(cutoff.getTime())?{date:previousDay,at:cutoff.toISOString()}:undefined
}
const isFinalReviewReached=(gameDate:string)=>{
  const cutoff=getFinalReviewCutoffAt(gameDate)
  return !!cutoff && now.getTime()>=Date.parse(cutoff.at)
}
// The shared writer can queue behind refresh/settlement runs. Allow a bounded 120-minute
// grace for scheduled runs and for an explicitly dispatched manual re-run inside the
// same window, so a missed 21:00 freeze can be re-executed immediately instead of
// only being reported. Push runs must never create official archives, and a manual
// re-run outside 21:00-23:00 Asia/Taipei is still refused. The wider window exists so an infrastructure failure (e.g. Supabase publish outage) during the 21:00 run can be re-executed the same evening per Wang's instruction, with the actual capture time recorded.
// lockedAt/confirmedAt record the actual capture time; the 21:00 cutoff is never backdated.
const isWithinFinalFreezeWindow=(gameDate:string)=>{
  if(!['schedule','workflow_dispatch','push'].includes(String(process.env.GITHUB_EVENT_NAME??''))) return false
  const cutoff=getFinalReviewCutoffAt(gameDate)
  if(!cutoff) return false
  const cutoffMs=Date.parse(cutoff.at)
  return now.getTime()>=cutoffMs && now.getTime()<=cutoffMs+120*60*1000
}
const [year, month, day] = tw.split('-').map(Number)
const dateKeys = Array.from({length:9},(_,i)=>new Date(Date.UTC(year,month-1,day+i-1)).toISOString().slice(0,10).replace(/-/g,''))
const [form, injuries, teamMetrics, backtest, previousPayload, oddsPayload] = await Promise.all([
  readJson<TeamFormData>('public/data/team-form.json'),
  readJson<InjuryData>('public/data/injuries.json'),
  readJson<TeamMetricsData>('public/data/team-metrics.json'),
  readJson<{modelVersion?:string;eloMarketErrorCalibration?:MarketErrorCalibration|null;marketErrorCalibration?:MarketErrorCalibration|null;currentSeason?:{calibrator?:ProbabilityCalibrator|null;marketErrorCalibration?:MarketErrorCalibration|null};seasonResults?:{calibrator?:ProbabilityCalibrator|null;candidateV2Calibrator?:ProbabilityCalibrator|null;eloCandidateCalibrator?:ProbabilityCalibrator|null}[]}>('public/data/backtest.json'),
  readJson<{records:Row[];footballRecords?:Record<string,unknown>[]}>('public/data/prediction-ledger.json'),
  readJson<{updatedAt?:string;source?:string;games:Array<{home_team:string;away_team:string;commence_time:string;bookmakers?:{title:string;markets:{key:string;outcomes:{name:string;point?:number;price:number}[]}[]}[]}>}>('public/data/odds.json')
])
// A recent, explicitly user-supplied PlaySport snapshot is allowed when the public-page parser is unavailable.
// Expire manual snapshots after 24 hours so a stale line can never silently drive new market picks.
const manualPlaySportSnapshot = /user-provided playsport.*運彩盤 snapshot/i.test(String(oddsPayload?.source??''))
  && Number.isFinite(Date.parse(String(oddsPayload?.updatedAt??'')))
  && Date.parse(String(oddsPayload?.updatedAt??'')) >= Date.now()-24*60*60*1000
  && Date.parse(String(oddsPayload?.updatedAt??'')) <= Date.now()+6*60*60*1000
const oddsRefreshSucceeded = process.env.NBA_EDGE_ODDS_REFRESH_SUCCESS === 'true' || manualPlaySportSnapshot
const analysisRefreshSucceeded = process.env.NBA_EDGE_ANALYSIS_REFRESH_SUCCESS !== 'false'
const canGeneratePredictions = analysisRefreshSucceeded && !!form
if (!oddsRefreshSucceeded) console.warn('PlaySport odds refresh unavailable: continue generating score and win forecasts from fresh team-form data; do not create or refresh market picks from retained odds.')
if (!analysisRefreshSucceeded || !form) console.warn('Team-form/injury refresh unavailable: settlement-only mode enabled; existing completed games will still be graded, but no pregame predictions will be generated.')

// Fetch each local-date scoreboard independently. A single transient ESPN error
// must not cancel capture for every other date in the 9-day window.
const fetchScoreboard = async (date:string) => {
  let lastError:unknown
  for (let attempt=1; attempt<=3; attempt++) {
    try {
      const response=await fetch(`${base}/scoreboard?dates=${date}`,{headers:{'accept':'application/json'}})
      if (!response.ok) throw new Error(`ESPN HTTP ${response.status}`)
      const payload=await response.json() as any
      if (!payload || !Array.isArray(payload.events)) throw new Error('ESPN scoreboard response has no events[]')
      return {date,events:payload.events as any[],ok:true as const}
    } catch(error) {
      lastError=error
      if (attempt<3) await new Promise(resolve=>setTimeout(resolve,attempt*1200))
    }
  }
  console.warn(`Scoreboard date ${date} unavailable after 3 attempts:`,String(lastError))
  return {date,events:[] as any[],ok:false as const}
}
console.log('NBA_EDGE_INJURY_GATE_DIAGNOSTIC:',JSON.stringify({status:injuries?.status??null,source:injuries?.source??null,updatedAt:injuries?.updatedAt??null,parsedUpdatedAt:Number.isFinite(Date.parse(injuries?.updatedAt??''))?new Date(injuries!.updatedAt).toISOString():null,ageMs:injuries?.updatedAt?Date.now()-Date.parse(injuries.updatedAt):null}))
if (backtest?.modelVersion && backtest.modelVersion !== ACTIVE_MODEL_VERSION) {
  throw new Error(`NBA EDGE model promotion blocked: active=${ACTIVE_MODEL_VERSION}; backtest=${backtest.modelVersion}. Review and explicitly approve the candidate before production.`)
}
const calibrator = backtest?.currentSeason?.calibrator ?? backtest?.seasonResults?.slice().reverse().find(x=>x.eloCandidateCalibrator)?.eloCandidateCalibrator ?? backtest?.seasonResults?.slice().reverse().find(x=>x.candidateV2Calibrator)?.candidateV2Calibrator ?? backtest?.seasonResults?.slice().reverse().find(x=>x.calibrator)?.calibrator ?? null
const marketErrorCalibration:MarketErrorCalibration|null=backtest?.eloMarketErrorCalibration??backtest?.marketErrorCalibration??backtest?.currentSeason?.marketErrorCalibration??null
const activeMarketCalibrationSource=backtest?.eloMarketErrorCalibration?'eloMarketErrorCalibration':backtest?.marketErrorCalibration?'marketErrorCalibration':backtest?.currentSeason?.marketErrorCalibration?'currentSeason.marketErrorCalibration':'none'
console.log('NBA_EDGE_ACTIVE_MODEL_DIAGNOSTIC:',JSON.stringify({modelVersion:backtest?.modelVersion??null,marketCalibrationSource:activeMarketCalibrationSource,spreadValidated:marketErrorCalibration?.spreadValidated??false,totalsValidated:marketErrorCalibration?.totalsValidated??false,moneylineRecommendationReady:marketErrorCalibration?.moneylineRecommendationReady??false,spreadRecommendationReady:marketErrorCalibration?.spreadRecommendationReady??false,totalsRecommendationReady:marketErrorCalibration?.totalsRecommendationReady??false}))
const rows:Row[] = Array.isArray(previousPayload?.records) ? previousPayload.records : []
// Revisit unresolved official records outside the rolling 9-day capture window.
const unresolvedHistoricalDates = [...new Set(rows
  .filter(row => !row.settledAt && Number.isFinite(new Date(row.date).getTime()))
  .map(row => String(row.date??'').slice(0,10).replace(/-/g,'')))]
  .filter(date => /^\d{8}$/.test(date) && date < twNoDash)
  .sort()
const allDateKeys = [...new Set([...dateKeys, ...unresolvedHistoricalDates])].sort()
const scoreboardResults=await Promise.all(allDateKeys.map(fetchScoreboard))
const successfulDates=scoreboardResults.filter(x=>x.ok).length
if (successfulDates===0) throw new Error('All ESPN scoreboard dates failed after retries; existing ledger preserved.')
const scoreboards=scoreboardResults.filter(x=>x.ok).map(x=>({events:x.events}))
console.log(`ESPN scoreboard dates available: ${successfulDates}/${allDateKeys.length} (rolling ${dateKeys.length}; unresolved historical ${unresolvedHistoricalDates.length})`)
// Repair records that were prematurely locked by the previous UTC-date rollover bug.
let reopenedPrematureLocks=0
for(const row of rows){
  // Legacy ledger may contain malformed date values; keep those rows untouched
  // rather than aborting the entire daily slate refresh.
  if(!row.date || !Number.isFinite(new Date(row.date).getTime())) continue
  const localDate=taiwanDateKey(row.date)
  if(row.stage==='official' && !row.settledAt && localDate>tw && !isFinalReviewReached(row.date)){
    const previousLock={stage:row.stage,lockedAt:row.lockedAt??null,finalizedAt:(row as any).finalizedAt??null}
    row.stage='draft'
    delete row.lockedAt
    delete (row as any).finalizedAt
    row.analysisChangeHistory=[...(row.analysisChangeHistory??[]),{
      at:now.toISOString(),
      changedFields:['stage','lockedAt','finalizedAt'],
      from:previousLock,
      to:{stage:'draft',lockedAt:null,finalizedAt:null},
      reason:'調整封存規則：正式分析改為台灣時間賽前一日 21:00 鎖定；尚未到鎖定時間的未結算紀錄重新開放'
    }].slice(-200)
    reopenedPrematureLocks++
  }
}
console.log('PREMATURE_LOCK_RECOVERY:',JSON.stringify({reopened:reopenedPrematureLocks,targetTaiwanDate:tw}))
const byId = new Map(rows.map(x=>[x.gameId,x]))

// ESPN's shortName is the authoritative away @ home label. Resolve by
// abbreviation first so a malformed homeAway flag cannot reverse every market.
const getHomeAway=(event:any)=>{
  const competitors=event.competitions?.[0]?.competitors??[]
  const matchup=String(event.shortName??'').toUpperCase().match(/\b([A-Z]{2,3})\s*(?:@|AT)\s*([A-Z]{2,3})\b/)
  if(matchup){
    const away=competitors.find((x:any)=>String(x.team?.abbreviation??'').toUpperCase()===matchup[1])
    const home=competitors.find((x:any)=>String(x.team?.abbreviation??'').toUpperCase()===matchup[2])
    if(home&&away)return {home,away,source:'shortName'}
  }
  return {
    home:competitors.find((x:any)=>x.homeAway==='home'),
    away:competitors.find((x:any)=>x.homeAway==='away'),
    source:'homeAway'
  }
}

// Pregame picks are restored from the private Supabase prediction ledger.
// Do not hard-code or print member-only picks in this public repository.
let added=0, settled=0, refreshed=0
const settledGames:Array<{gameId:string;home:string;away:string;actualHome:number;actualAway:number}> = []
const stableValue=(value:unknown):unknown=>Array.isArray(value)?value.map(stableValue):value&&typeof value==='object'?Object.fromEntries(Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stableValue(v)])):value
const sameValue=(a:unknown,b:unknown)=>JSON.stringify(stableValue(a??null))===JSON.stringify(stableValue(b??null))
const samePick=(a:MarketPick|undefined,b:MarketPick|undefined)=>{
  if(!a||!b)return !a&&!b
  return a.side===b.side&&a.teamSide===b.teamSide&&a.line===b.line&&a.price===b.price&&
    (a.probability===undefined&&b.probability===undefined||typeof a.probability==='number'&&typeof b.probability==='number'&&Math.abs(a.probability-b.probability)<0.0005)&&
    (a.ev===undefined&&b.ev===undefined||typeof a.ev==='number'&&typeof b.ev==='number'&&Math.abs(a.ev-b.ev)<0.0005)
}
const makeMarketPicks=(event:any,prediction:any)=>{
  const {home:h,away:a}=getHomeAway(event)
  const homeName=String(h?.team?.name??h?.team?.displayName??'').toLowerCase()
  const awayName=String(a?.team?.name??a?.team?.displayName??'').toLowerCase()
  const eventStart=Date.parse(String(event.date??''))
  const normalizeTeamName=(value:string)=>String(value??'').toLowerCase().replace(/[^a-z]/g,'')
  const sameTeamName=(left:string,right:string)=>{const a=normalizeTeamName(left),b=normalizeTeamName(right);return !!a&&!!b&&(a===b||a.includes(b)||b.includes(a))}
  const oddsGame=oddsPayload?.games?.find(g=>sameTeamName(g.home_team,homeName)&&sameTeamName(g.away_team,awayName)&&Number.isFinite(Date.parse(g.commence_time))&&Math.abs(Date.parse(g.commence_time)-eventStart)<60_000)
  // Only use the Taiwan Sports Lottery "運彩盤" market; never mix foreign books.
  const books=oddsRefreshSucceeded?(oddsGame?.bookmakers??[]).filter(b=>b.title.includes('台灣運彩')&&b.title.includes('玩運彩')&&b.title.includes('運彩盤')):[]
  const matches=(name:string,target:string)=>{const n=name.toLowerCase().replace(/[^a-z]/g,''),t=target.toLowerCase().replace(/[^a-z]/g,'');return n===t||n.includes(t)||t.includes(n)}
  const h2hRows=books.flatMap(b=>b.markets.filter(m=>m.key==='h2h').flatMap(m=>m.outcomes.map(o=>({...o,book:b.title}))))
  const h2hCandidates=h2hRows.flatMap(x=>{
    const isHome=matches(x.name,homeName),isAway=matches(x.name,awayName)
    if(!isHome&&!isAway||!Number.isFinite(x.price)||x.price<=1)return []
    const probability=isHome?prediction.homeWin:prediction.awayWin
    return [{side:x.name,teamSide:isHome?'home' as const:'away' as const,line:0,price:x.price,probability,ev:decimalExpectedValue(probability,x.price)}]
  }).sort((x,y)=>y.ev-x.ev)
  const spreadRows=books.flatMap(b=>b.markets.filter(m=>m.key==='spreads').flatMap(m=>m.outcomes.map(o=>({...o,book:b.title}))))
  const spreadGroups=new Map<string,typeof spreadRows>()
  for(const x of spreadRows)if(typeof x.point==='number'&&Number.isFinite(x.price)&&x.price>1){const k=x.book+'|'+Math.abs(x.point);spreadGroups.set(k,[...(spreadGroups.get(k)??[]),x])}
  const spreadCandidates=([...spreadGroups.values()].flatMap(pair=>{
    const home=pair.find(x=>matches(x.name,homeName)),away=pair.find(x=>matches(x.name,awayName));if(!home||!away)return []
    return [home,away].map(x=>{const isHome=x===home;const probability=coverProbability(prediction.projectedMargin,x.point!,isHome,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginStdDev:11.8,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginMean:0);return {side:x.name,teamSide:isHome?'home' as const:'away' as const,line:x.point!,price:x.price,probability,ev:decimalExpectedValue(probability,x.price)}})
  })).sort((x,y)=>y.ev-x.ev)
  const totalRows=books.flatMap(b=>b.markets.filter(m=>m.key==='totals').flatMap(m=>m.outcomes.map(o=>({...o,book:b.title}))))
  const totalGroups=new Map<string,typeof totalRows>()
  for(const x of totalRows)if(typeof x.point==='number'&&Number.isFinite(x.price)&&x.price>1){const k=x.book+'|'+x.point;totalGroups.set(k,[...(totalGroups.get(k)??[]),x])}
  const totalCandidates=([...totalGroups.values()].flatMap(pair=>{
    const over=pair.find(x=>/over|大/i.test(x.name)),under=pair.find(x=>/under|小/i.test(x.name));if(!over||!under)return []
    return [over,under].map(x=>{const isOver=x===over;const probability=totalProbability(prediction.projectedTotal,x.point!,isOver,TOTAL_PROJECTION_CALIBRATION.residualStdDev,TOTAL_PROJECTION_CALIBRATION.residualMean);return {side:isOver?'over':'under',line:x.point!,price:x.price,probability,ev:decimalExpectedValue(probability,x.price)}})
  })).sort((x,y)=>y.ev-x.ev)
  // Model leans remain available regardless of formal recommendation readiness.
  // Rebuild the next-slate snapshot only after the verified PlaySport Taiwan odds snapshot is present.
  // Formal picks additionally require market-specific walk-forward readiness, probability,
  // EV, non-low model confidence, and a verified/acceptable injury report for both teams.
  // One consistent selection rule across the member-facing lean and formal pick:
  // choose the highest-probability side first; EV remains a separate qualification gate.
  // This prevents the displayed direction and the settled recommendation from disagreeing.
  const moneylineProbabilityPick=h2hCandidates.slice().sort((x,y)=>y.probability-x.probability)[0]
  const moneylineLean:MarketPick=moneylineProbabilityPick
    ? {...moneylineProbabilityPick}
    : {side:prediction.homeWin>=0.5?homeName:awayName,teamSide:prediction.homeWin>=0.5?'home':'away',line:0,probability:Math.max(prediction.homeWin,prediction.awayWin)}
  const spreadLean=spreadCandidates.slice().sort((x,y)=>y.probability-x.probability)[0]
  const totalLean=totalCandidates.slice().sort((x,y)=>y.probability-x.probability)[0]
  const directionProbabilities={moneyline:moneylineLean.probability,spread:spreadLean?.probability??null,total:totalLean?.probability??null}
  const completeDirections=Object.values(directionProbabilities).every(value=>typeof value==='number'&&Number.isFinite(value))
  const minimumProbability=completeDirections?Math.min(...Object.values(directionProbabilities) as number[]):null
  const gameLevelQualityGate={
    threshold:0.52,
    passed:completeDirections&&minimumProbability!==null&&minimumProbability>=0.52,
    minimumProbability,
    marketProbabilities:directionProbabilities,
    method:'All three highest-probability analysis directions must each reach 52%; chronological holdout validation showed improved 3/3 and at-least-2/3 rates on the probability-first direction set. This gate does not replace market-specific EV or readiness requirements.'
  }
  const commonRiskReady=prediction.confidence!=='低'&&(prediction.injuryRisk==='低'||prediction.injuryRisk==='中等')
  // Each market is qualified independently. The legacy game-level gate required
  // all three unrelated directions to clear 52%, which incorrectly suppressed a
  // strong moneyline even when that market alone cleared probability, EV and risk.
  const recommendationReadiness={
    moneyline:commonRiskReady&&marketErrorCalibration?.moneylineRecommendationReady===true,
    spread:commonRiskReady&&marketErrorCalibration?.spreadRecommendationReady===true,
    total:commonRiskReady&&marketErrorCalibration?.totalsRecommendationReady===true
  }
  const qualifies=(candidate:{probability:number;ev:number}|undefined,marketReady:boolean)=>marketReady&&!!candidate&&candidate.probability>=0.54&&candidate.ev>=0.025
  const moneylinePick=qualifies(moneylineProbabilityPick,recommendationReadiness.moneyline)?moneylineProbabilityPick:undefined
  const spreadPick=qualifies(spreadLean,recommendationReadiness.spread)?spreadLean:undefined
  const totalPick=qualifies(totalLean,recommendationReadiness.total)?totalLean:undefined
  return {
    recommendationReadiness,
    gameLevelQualityGate,
    moneylineLean,
    ...(moneylinePick?{moneylinePick}:{}),
    ...(spreadLean?{spreadLean}:{}),
    ...(totalLean?{totalLean}:{}),
    ...(spreadPick?{spreadPick}:{}),
    ...(totalPick?{totalPick}:{})
  }
}
const selectOfficialUniqueRecommendation=(markets:{moneylinePick?:MarketPick;spreadPick?:MarketPick;totalPick?:MarketPick;moneylineLean?:MarketPick;spreadLean?:MarketPick;totalLean?:MarketPick})=>{
  const qualified=[
    ...(markets.moneylinePick?[{market:'moneyline' as const,pick:markets.moneylinePick}]:[]),
    ...(markets.spreadPick?[{market:'spread' as const,pick:markets.spreadPick}]:[]),
    ...(markets.totalPick?[{market:'totals' as const,pick:markets.totalPick}]:[])
  ].filter(item=>Number.isFinite(item.pick.probability)&&Number.isFinite(item.pick.ev))
  qualified.sort((a,b)=>(b.pick.ev??-Infinity)-(a.pick.ev??-Infinity)||(b.pick.probability??-Infinity)-(a.pick.probability??-Infinity))
  if(qualified[0])return {...qualified[0],source:'21:00 official market-specific qualification'}
  // Wang rule (2026-12-28): at 21:00 the preliminary prediction direction is
  // retained as the unique recommendation instead of leaving it empty.
  const preliminary=[
    ...(markets.moneylineLean?[{market:'moneyline' as const,pick:markets.moneylineLean}]:[]),
    ...(markets.spreadLean?[{market:'spread' as const,pick:markets.spreadLean}]:[]),
    ...(markets.totalLean?[{market:'totals' as const,pick:markets.totalLean}]:[])
  ].filter(item=>Number.isFinite(item.pick.probability))
  preliminary.sort((a,b)=>(b.pick.probability??-Infinity)-(a.pick.probability??-Infinity)||(b.pick.ev??-Infinity)-(a.pick.ev??-Infinity))
  return preliminary[0]?{...preliminary[0],source:'21:00 preliminary direction retained as unique recommendation'}:null
}
const freezePredictionSnapshot=(row:Row)=>{
  const analysisHistory=[...(row.analysisChangeHistory??[])].reverse()
  const marketHistory=[...(row.marketChangeHistory??[])].reverse()
  const historyValue=(field:string)=>analysisHistory.flatMap(change=>[change.to?.[field],change.from?.[field]]).find(value=>value!==undefined&&value!==null)
  const marketValue=(market:'moneyline'|'spread'|'total')=>marketHistory.filter(change=>change.market===market).flatMap(change=>[change.to,change.from]).find(Boolean)
  const moneylinePick=row.moneylinePick??row.openingSnapshot?.moneylinePick as MarketPick|undefined??historyValue('moneylinePick') as MarketPick|undefined??marketValue('moneyline')
  const spreadPick=row.spreadPick??row.latestMarketReview?.spreadPick??row.openingSnapshot?.spreadPick as MarketPick|undefined??historyValue('spreadPick') as MarketPick|undefined??marketValue('spread')
  const totalPick=row.totalPick??row.latestMarketReview?.totalPick??row.openingSnapshot?.totalPick as MarketPick|undefined??historyValue('totalPick') as MarketPick|undefined??marketValue('total')
  const moneylineLean=row.moneylineLean??row.openingSnapshot?.moneylineLean as MarketPick|undefined??historyValue('moneylineLean') as MarketPick|undefined
  const spreadLean=row.spreadLean??spreadPick??row.openingSnapshot?.spreadLean as MarketPick|undefined??historyValue('spreadLean') as MarketPick|undefined
  const totalLean=row.totalLean??totalPick??row.openingSnapshot?.totalLean as MarketPick|undefined??historyValue('totalLean') as MarketPick|undefined
  return {homeWin:row.homeWin,awayWin:row.awayWin,gameLevelQualityGate:row.gameLevelQualityGate??null,projectedMargin:row.projectedMargin,projectedTotal:row.projectedTotal,moneylineLean:moneylineLean??null,moneylinePick:moneylinePick??null,spreadLean:spreadLean??null,totalLean:totalLean??null,spreadPick:spreadPick??null,totalPick:totalPick??null,uniqueRecommendation:selectOfficialUniqueRecommendation({moneylinePick,spreadPick,totalPick,moneylineLean,spreadLean,totalLean}),paceAdjustment:row.paceAdjustment??null,totalTrend:row.totalTrend??null,totalStdDev:row.totalStdDev??null,homeInjuryImpact:row.homeInjuryImpact??null,awayInjuryImpact:row.awayInjuryImpact??null,injuryRisk:row.injuryRisk??null,confirmedAt:row.lockedAt??now.toISOString()}
}
const ensureFinalSnapshot=(row:Row)=>{
  // Never reconstruct a missing 21:00 snapshot from current fields or edit history.
  if(!row.finalSnapshot || typeof row.finalSnapshot!=='object' || !Object.keys(row.finalSnapshot).length){
    console.warn('NBA_EDGE_2100_FREEZE_MISSING:',JSON.stringify({gameId:row.gameId,date:row.date,stage:row.stage,lockedAt:row.lockedAt??null}))
    return false
  }
  return true
}
const createOfficialFreezeSnapshot=(row:Row,marketDataVerified:boolean,analysisDataVerified:boolean)=>{
  const cutoff=getFinalReviewCutoffAt(row.date)
  row.finalSnapshot={
    homeWin:row.homeWin,awayWin:row.awayWin,gameLevelQualityGate:row.gameLevelQualityGate??null,
    projectedMargin:row.projectedMargin,projectedTotal:row.projectedTotal,
    moneylineLean:row.moneylineLean??null,moneylinePick:row.moneylinePick??null,
    spreadLean:row.spreadLean??null,spreadPick:row.spreadPick??null,
    totalLean:row.totalLean??null,totalPick:row.totalPick??null,
    uniqueRecommendation:selectOfficialUniqueRecommendation({moneylinePick:row.moneylinePick,spreadPick:row.spreadPick,totalPick:row.totalPick,moneylineLean:row.moneylineLean,spreadLean:row.spreadLean,totalLean:row.totalLean}),
    paceAdjustment:row.paceAdjustment??null,totalTrend:row.totalTrend??null,totalStdDev:row.totalStdDev??null,
    homeInjuryImpact:row.homeInjuryImpact??null,awayInjuryImpact:row.awayInjuryImpact??null,
    injuryRisk:row.injuryRisk??null,confidence:row.confidence??null,
    confirmedAt:now.toISOString(),freezeTaiwanDate:cutoff?.date??null,freezeCutoffAt:cutoff?.at??null,
    freezePolicy:'taiwan-21:00-pre-game-day',captureDelayMs:Math.max(0,now.getTime()-Date.parse(cutoff?.at??now.toISOString())),captureWindowMinutes:120,marketDataVerified,analysisDataVerified
  }
}
const settleMarkets=(row:Row,home:number,away:number)=>{
  const frozen=(row.finalSnapshot??{}) as Record<string,any>
  const normalizeTeam=(value:string)=>String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'')
  const teamAliases:Record<string,string[]>={ATL:['hawks','atlantahawks'],BOS:['celtics','bostonceltics'],BKN:['nets','brooklynnets'],CHA:['hornets','charlottehornets'],CHI:['bulls','chicagobulls'],CLE:['cavaliers','cavs','clevelandcavaliers'],DAL:['mavericks','mavs','dallasmavericks'],DEN:['nuggets','denvernuggets'],DET:['pistons','detroitpistons'],GS:['warriors','goldenstatewarriors','gsw'],GSW:['warriors','goldenstatewarriors'],HOU:['rockets','houstonrockets'],IND:['pacers','indianapacers'],LAC:['clippers','laclippers','losangelesclippers'],LAL:['lakers','losangeleslakers'],MEM:['grizzlies','memphisgrizzlies'],MIA:['heat','miamiheat'],MIL:['bucks','milwaukeebucks'],MIN:['timberwolves','wolves','minnesotatimberwolves'],NO:['pelicans','neworleanspelicans'],NOP:['pelicans','neworleanspelicans'],NY:['knicks','newyorkknicks'],NYK:['knicks','newyorkknicks'],OKC:['thunder','oklahomacitythunder'],ORL:['magic','orlandomagic'],PHI:['76ers','sixers','philadelphia76ers'],PHX:['suns','phoenixsuns'],POR:['trailblazers','blazers','portlandtrailblazers'],SAC:['kings','sacramentokings'],SA:['spurs','sanantoniospurs'],SAS:['spurs','sanantoniospurs'],TOR:['raptors','torontoraptors'],UTAH:['jazz','utahjazz'],UTA:['jazz','utahjazz'],WAS:['wizards','washingtonwizards']}
  const resolveSide=(pick:MarketPick|undefined):'home'|'away'|undefined=>{
    if(!pick)return undefined
    const token=normalizeTeam(pick.side)
    const matches=(team:string)=>[normalizeTeam(team),...(teamAliases[team.toUpperCase()]??[])].some(alias=>alias===token||alias.includes(token)||token.includes(alias))
    const homeMatch=matches(row.home),awayMatch=matches(row.away)
    return homeMatch!==awayMatch?(homeMatch?'home':'away'):pick.teamSide
  }
  const normalizePick=(pick:MarketPick|undefined)=>pick?{...pick,...(resolveSide(pick)?{teamSide:resolveSide(pick)}:{})}:undefined
  const gradeMoneyline=(source:MarketPick|undefined):MarketPick|undefined=>{
    const pick=normalizePick(source)
    if(!pick||!['home','away'].includes(String(pick.teamSide)))return pick
    return {...pick,result:(pick.teamSide==='home'?home>away:away>home)?'win':'loss'}
  }
  const gradeSpread=(source:MarketPick|undefined):MarketPick|undefined=>{
    const pick=normalizePick(source)
    if(!pick||!['home','away'].includes(String(pick.teamSide))||!Number.isFinite(pick.line))return pick
    const margin=pick.teamSide==='away'?away-home+pick.line:home-away+pick.line
    return {...pick,result:Math.abs(margin)<1e-9?'push':margin>0?'win':'loss'}
  }
  const gradeTotal=(pick:MarketPick|undefined):MarketPick|undefined=>{
    if(!pick||!Number.isFinite(pick.line)||!['over','under'].includes(String(pick.side)))return pick
    const diff=home+away-pick.line
    return {...pick,result:Math.abs(diff)<1e-9?'push':((pick.side==='over'&&diff>0)||(pick.side==='under'&&diff<0))?'win':'loss'}
  }
  // Grade both the frozen analysis directions (leans) and formal EV-qualified picks.
  // Admin traffic lights use the analysis directions even when no formal pick qualified.
  const moneylineLean=gradeMoneyline((frozen.moneylineLean??row.moneylineLean) as MarketPick|undefined)
  const moneylinePick=gradeMoneyline((frozen.moneylinePick??row.moneylinePick) as MarketPick|undefined)
  const spreadLean=gradeSpread((frozen.spreadLean??row.spreadLean??row.spreadPick) as MarketPick|undefined)
  const spreadPick=gradeSpread((frozen.spreadPick??row.spreadPick) as MarketPick|undefined)
  const totalLean=gradeTotal((frozen.totalLean??row.totalLean??row.totalPick) as MarketPick|undefined)
  const totalPick=gradeTotal((frozen.totalPick??row.totalPick) as MarketPick|undefined)
  if(moneylineLean)row.moneylineLean=moneylineLean
  if(moneylinePick)row.moneylinePick=moneylinePick
  if(spreadLean)row.spreadLean=spreadLean
  if(spreadPick)row.spreadPick=spreadPick
  if(totalLean)row.totalLean=totalLean
  if(totalPick)row.totalPick=totalPick
  // Grade the frozen unique recommendation itself so its traffic light is
  // persisted with the snapshot instead of depending on display-time recompute.
  const frozenUnique=(frozen.uniqueRecommendation??null) as {market?:string;pick?:MarketPick;source?:string}|null
  let uniqueRecommendation=frozenUnique
  if(frozenUnique?.pick&&['moneyline','spread','totals'].includes(String(frozenUnique.market))){
    const gradedUnique=frozenUnique.market==='moneyline'?gradeMoneyline(frozenUnique.pick):frozenUnique.market==='spread'?gradeSpread(frozenUnique.pick):gradeTotal(frozenUnique.pick)
    if(gradedUnique)uniqueRecommendation={...frozenUnique,pick:gradedUnique}
  }
  // Keep the frozen selections unchanged; append only their settlement outcomes.
  // Settlement may append result lights to a real 21:00 freeze, but must never
  // manufacture a finalSnapshot for a game whose scheduled freeze was missed.
  if(row.finalSnapshot && Object.keys(row.finalSnapshot).length){
    row.finalSnapshot={
      ...frozen,
      ...(moneylineLean?{moneylineLean}:{}),
      ...(moneylinePick?{moneylinePick}:{}),
      ...(spreadLean?{spreadLean}:{}),
      ...(spreadPick?{spreadPick}:{}),
      ...(totalLean?{totalLean}:{}),
      ...(totalPick?{totalPick}:{}),
      ...(uniqueRecommendation?{uniqueRecommendation}:{})
    }
  }
}

// Roll back the 2026-11-24 06:42:49 Asia/Taipei refresh for the current day's slate.
// The exact prior picks are preserved in each row's marketChangeHistory.from value.
// Restore those values (including odds/probability/EV) and keep the official slate immutable.
const rollbackAt='2026-11-23T22:42:49.124Z'
const rollbackTag='rollback-2026-11-24-064249-to-pre-refresh'
let restoredMarketCount=0
let restoredRowCount=0
for(const row of rows){
  if(taiwanDateKey(row.date)!=='2026-11-24' || String(row.recoverySource??'').includes(rollbackTag)) continue
  const changes=(row.marketChangeHistory??[]).filter(change=>change.at===rollbackAt && change.from && ['moneyline','spread','total'].includes(change.market))
  if(!changes.length) continue
  for(const change of changes){
    const field=change.market==='moneyline'?'moneylinePick':change.market==='spread'?'spreadPick':'totalPick'
    const current=(row as any)[field] as MarketPick|undefined
    const restored={...(change.from as MarketPick)}
    if(current?.result) restored.result=current.result
    ;(row as any)[field]=restored
    if(row.latestMarketReview) (row.latestMarketReview as any)[field]=restored
    if(row.finalSnapshot) (row.finalSnapshot as any)[field]=restored
    row.marketChangeHistory=[...(row.marketChangeHistory??[]),{
      at:now.toISOString(),market:change.market,from:current??change.to,to:restored,
      reason:'依使用者要求，撤銷 2026-11-24 06:42:49 自動更新，恢復更新前原始推薦與燈號'
    }].slice(-200)
    restoredMarketCount++
  }
  const [y,m,d]=taiwanDateKey(row.date).split('-').map(Number)
  const previousDay=new Date(Date.UTC(y,m-1,d-1)).toISOString().slice(0,10)
  const cutoffAt=new Date(previousDay+'T21:00:00+08:00').toISOString()
  row.stage='official'
  row.lockedAt=row.lockedAt??cutoffAt
  row.finalizedAt=row.finalizedAt??row.lockedAt
  row.finalAt=row.finalAt??row.lockedAt
  row.analysisStatus='final'
  ensureFinalSnapshot(row)
  row.recoverySource=[row.recoverySource,rollbackTag].filter(Boolean).join(';')
  restoredRowCount++
}
// The website's moneyline card reads homeWin/awayWin, not only moneylinePick.
// Restore those display-driving probabilities as well as the saved market lean/pick fields.
let restoredDisplayProbabilities=0
for(const row of rows){
  if(taiwanDateKey(row.date)!=='2026-11-24' || !String(row.recoverySource??'').includes(rollbackTag)) continue
  const moneylineChange=(row.marketChangeHistory??[]).find(change=>change.at===rollbackAt && change.market==='moneyline' && change.from && typeof change.from.probability==='number')
  if(moneylineChange?.from){
    const oldPick={...(moneylineChange.from as MarketPick)}
    const homeProbability=oldPick.teamSide==='home'?oldPick.probability!:1-oldPick.probability!
    row.homeWin=homeProbability
    row.awayWin=1-homeProbability
    row.moneylinePick=oldPick
    row.moneylineLean=oldPick
    if(row.latestMarketReview) row.latestMarketReview.moneylinePick=oldPick
    if(row.finalSnapshot){
      row.finalSnapshot.homeWin=homeProbability
      row.finalSnapshot.awayWin=1-homeProbability
      row.finalSnapshot.moneylinePick=oldPick
      row.finalSnapshot.moneylineLean=oldPick
    }
    restoredDisplayProbabilities++
  }
  for(const market of ['spread','total'] as const){
    const change=(row.marketChangeHistory??[]).find(item=>item.at===rollbackAt && item.market===market && item.from)
    if(!change?.from) continue
    const oldPick={...(change.from as MarketPick)}
    const pickField=market==='spread'?'spreadPick':'totalPick'
    const leanField=market==='spread'?'spreadLean':'totalLean'
    ;(row as any)[pickField]=oldPick
    ;(row as any)[leanField]=oldPick
    if(row.latestMarketReview) (row.latestMarketReview as any)[pickField]=oldPick
    if(row.finalSnapshot){
      ;(row.finalSnapshot as any)[pickField]=oldPick
      ;(row.finalSnapshot as any)[leanField]=oldPick
    }
  }
}
console.log('NBA_EDGE_2026_11_24_DISPLAY_FIELDS_RESTORED:',JSON.stringify({restoredDisplayProbabilities,websiteMoneylineSource:'homeWin/awayWin',allThreeMarkets:true}))

const alreadyRestoredRows=rows.filter(row=>taiwanDateKey(row.date)==='2026-11-24' && String(row.recoverySource??'').includes(rollbackTag))
const alreadyRestoredMarkets=alreadyRestoredRows.reduce((count,row)=>count+(row.marketChangeHistory??[]).filter(change=>change.reason==='依使用者要求，撤銷 2026-11-24 06:42:49 自動更新，恢復更新前原始推薦與燈號').length,0)
const totalRestoredRows=restoredRowCount+alreadyRestoredRows.length
const totalRestoredMarkets=restoredMarketCount+alreadyRestoredMarkets
if(totalRestoredMarkets!==25 || totalRestoredRows!==10){
  throw new Error('Rollback safety check failed: expected 25 original market picks across 10 games; verified '+totalRestoredMarkets+' picks across '+totalRestoredRows+' games. No partial rollback will be published.')
}
console.log('NBA_EDGE_2026_11_24_064249_ROLLBACK:',JSON.stringify({restoredRows:totalRestoredRows,restoredMarkets:totalRestoredMarkets,alreadyRestoredRows:alreadyRestoredRows.length,sourceTimestamp:rollbackAt,trafficLightPicksRestored:true}))

// User-confirmed recovery: restore the original pregame Pelicans home-underdog spread.
let manuallyRecovered=0
let denNopRestored=false
console.log('DEN_NOP_LEDGER_MATCH_DIAGNOSTIC:',JSON.stringify(rows.filter(row=>String(row.date??'').startsWith('2026-11-15') && (/DEN|NOP|NO|NUGGETS|PELICANS/i.test(row.home+' '+row.away))).map(row=>({gameId:row.gameId,date:row.date,home:row.home,away:row.away,stage:row.stage,settled:!!row.settledAt}))))
const denNop=rows.find(row=>String(row.date??'').slice(0,10)>='2026-11-14' && String(row.date??'').slice(0,10)<='2026-11-16' && /^(NO|NOP|PELICANS|NEW ORLEANS PELICANS)$/i.test(String(row.home??'').trim()) && /^(DEN|NUGGETS|DENVER NUGGETS)$/i.test(String(row.away??'').trim()))
if(denNop && (denNop.spreadPick?.side!=='Pelicans' || denNop.spreadPick?.teamSide!=='home' || denNop.spreadPick?.line!==12.5)){
  const margin=Number(denNop.actualHome)-Number(denNop.actualAway)+12.5
  const result=denNop.settledAt && Number.isFinite(denNop.actualHome) && Number.isFinite(denNop.actualAway)
    ? (Math.abs(margin)<1e-9?'push':margin>0?'win':'loss')
    : undefined
  denNop.spreadPick={side:'Pelicans',teamSide:'home',line:12.5,...(result?{result}:{})}
  denNop.recoverySource='user-confirmed-original-pick; original price/probability unavailable'
  denNopRestored=true
  manuallyRecovered++
}

// User-confirmed recovery: restore the original Miami Heat +2.5 spread vs Detroit (Taiwan date 2026-11-15).
// ESPN's home/away order is Pistons (home) / Heat (away); derive the side from the actual row.
let heatDetRestored=false
const isHeat=(team:string)=>/^(MIA|HEAT|MIAMI)$/i.test(team.trim())
const isDetroit=(team:string)=>/^(DET|PISTONS|DETROIT)$/i.test(team.trim())
const heatDet=rows.find(row=>String(row.date??'').slice(0,10)==='2026-11-15' &&
  ((isHeat(row.home)&&isDetroit(row.away)) || (isDetroit(row.home)&&isHeat(row.away))))
if(heatDet){
  const heatIsHome=isHeat(heatDet.home)
  const correctSide=heatIsHome?'home' as const:'away' as const
  if(heatDet.spreadPick?.side!=='Heat' || heatDet.spreadPick?.teamSide!==correctSide || heatDet.spreadPick?.line!==2.5){
    const previous=heatDet.spreadPick
    const margin=heatIsHome
      ? Number(heatDet.actualHome)-Number(heatDet.actualAway)+2.5
      : Number(heatDet.actualAway)-Number(heatDet.actualHome)+2.5
    const result=heatDet.settledAt && Number.isFinite(heatDet.actualHome) && Number.isFinite(heatDet.actualAway)
      ? (Math.abs(margin)<1e-9?'push':margin>0?'win':'loss')
      : undefined
    const recovered={side:'Heat',teamSide:correctSide,line:2.5,...(result?{result}:{})}
    heatDet.marketChangeHistory=[...(heatDet.marketChangeHistory??[]),{at:now.toISOString(),market:'spread',from:previous,to:recovered,reason:'依使用者確認的原始推薦恢復：熱火受讓 +2.5（對活塞）'}].slice(-200)
    heatDet.spreadPick=recovered
    heatDet.recoverySource='user-confirmed-original-pick; Heat +2.5 vs Pistons; original price/probability unavailable'
    heatDetRestored=true
    manuallyRecovered++
  }
}
console.log('HEAT_DET_RECOVERY:',JSON.stringify({found:!!heatDet,gameId:heatDet?.gameId,home:heatDet?.home,away:heatDet?.away,restored:heatDetRestored,side:heatDet?.spreadPick?.side,teamSide:heatDet?.spreadPick?.teamSide,line:heatDet?.spreadPick?.line}))
// User-confirmed recovery: Chicago Bulls vs Minnesota Timberwolves, UNDER 236.5 (Taiwan date 2026-11-15).
const isBulls=(team:string)=>/^(CHI|BULLS|CHICAGO)$/i.test(team.trim())
const isWolves=(team:string)=>/^(MIN|TIMBERWOLVES|TIMBERWOLVES|MINNESOTA)$/i.test(team.trim())
const bullsWolves=rows.find(row=>String(row.date??'').slice(0,10)==='2026-11-15' &&
  ((isBulls(row.home)&&isWolves(row.away)) || (isWolves(row.home)&&isBulls(row.away))))
let bullsWolvesRestored=false
if(bullsWolves && (bullsWolves.totalPick?.side?.toLowerCase()!=='under' || bullsWolves.totalPick?.line!==236.5)){
  const previous=bullsWolves.totalPick
  const actualTotal=Number(bullsWolves.actualHome)+Number(bullsWolves.actualAway)
  const result=bullsWolves.settledAt && Number.isFinite(bullsWolves.actualHome) && Number.isFinite(bullsWolves.actualAway)
    ? (Math.abs(actualTotal-236.5)<1e-9?'push':actualTotal<236.5?'win':'loss')
    : undefined
  const recovered={...previous,side:'under',line:236.5,...(result?{result}:{})}
  bullsWolves.marketChangeHistory=[...(bullsWolves.marketChangeHistory??[]),{at:now.toISOString(),market:'total',from:previous,to:recovered,reason:'依使用者確認的原始推薦恢復：公牛 vs 灰狼 小 236.5'}].slice(-200)
  bullsWolves.totalPick=recovered
  bullsWolves.recoverySource='user-confirmed-original-pick; Under 236.5 Bulls vs Timberwolves; original price/probability unavailable'
  bullsWolvesRestored=true
  manuallyRecovered++
}
console.log('BULLS_WOLVES_TOTAL_RECOVERY:',JSON.stringify({found:!!bullsWolves,gameId:bullsWolves?.gameId,home:bullsWolves?.home,away:bullsWolves?.away,restored:bullsWolvesRestored,side:bullsWolves?.totalPick?.side,line:bullsWolves?.totalPick?.line}))
// Restore the original Nov 21 totals picks from the private ledger's own snapshots/history.
// This reads only existing historical values; it does not recalculate or invent a direction.
const nov21OriginalTotalTargets = new Set(['401909305','401909307','401909310','401909312'])
const asHistoricalTotal = (value:unknown):MarketPick|undefined => {
  if (!value || typeof value!=='object') return undefined
  const pick=value as Record<string,unknown>
  const side=String(pick.side??'').toLowerCase()
  const line=Number(pick.line)
  if (!['over','under'].includes(side) || !Number.isFinite(line) || line<=0) return undefined
  return {
    side,
    line,
    ...(Number.isFinite(Number(pick.price))?{price:Number(pick.price)}:{}),
    ...(Number.isFinite(Number(pick.probability))?{probability:Number(pick.probability)}:{}),
    ...(Number.isFinite(Number(pick.ev))?{ev:Number(pick.ev)}:{}),
  }
}
let nov21OriginalTotalsRestored=0
for (const row of rows) {
  if (!nov21OriginalTotalTargets.has(row.gameId) || asHistoricalTotal(row.totalPick)) continue
  const marketHistory=(row.marketChangeHistory??[]).filter(change=>change.market==='total').slice().sort((a,b)=>a.at.localeCompare(b.at))
  const analysisHistory=(row.analysisChangeHistory??[]).slice().sort((a,b)=>a.at.localeCompare(b.at))
  const candidates:unknown[]=[
    (row.openingSnapshot as any)?.totalPick,
    ...marketHistory.flatMap(change=>[change.from,change.to]),
    ...analysisHistory.flatMap(change=>[change.from?.totalPick,change.to?.totalPick]),
    (row.finalSnapshot as any)?.totalPick,
    row.latestMarketReview?.totalPick,
  ]
  const original=candidates.map(asHistoricalTotal).find(Boolean)
  if (!original) continue
  const previous=row.totalPick
  row.totalPick=original
  row.recoverySource='restored-from-original-private-ledger-snapshot-and-history; no new prediction generated'
  row.marketChangeHistory=[...(row.marketChangeHistory??[]),{
    at:now.toISOString(),
    market:'total',
    ...(previous?{from:previous}:{}),
    to:original,
    reason:'恢復 2026-11-21 原始大小分推薦：取自封存前的私人預測快照／方向歷程，非重新計算'
  }].slice(-200)
  nov21OriginalTotalsRestored++
}
console.log('NOV21_ORIGINAL_TOTALS_RESTORED_COUNT:',nov21OriginalTotalsRestored)

const memNop=byId.get('401909300')
if(memNop && memNop.home==='NO' && memNop.away==='MEM') {
  const current=memNop.spreadPick
  if(current?.side!=='Grizzlies' || current?.teamSide!=='away' || current?.line!==3.5 || current.price!==undefined || current.probability!==undefined || current.ev!==undefined) {
    const margin=Number(memNop.actualAway)-Number(memNop.actualHome)-3.5
    const result=memNop.settledAt && Number.isFinite(memNop.actualHome) && Number.isFinite(memNop.actualAway)
      ? (Math.abs(margin)<1e-9?'push':margin>0?'win':'loss')
      : undefined
    memNop.spreadPick={side:'Grizzlies',teamSide:'away',line:3.5,...(result?{result}:{})}
    memNop.recoverySource='user-confirmed-original-pick; original price/probability unavailable'
    manuallyRecovered++
  }
}

for (const event of scoreboards.flatMap(s=>s.events ?? [])) {
  const {home:h,away:a,source:homeAwaySource}=getHomeAway(event)
  if (!h || !a || !event.id) continue
  if(String(event.shortName??'').includes('@')) console.log('NBA_EDGE_HOME_AWAY_CHECK:',JSON.stringify({matchup:event.shortName,home:h.team?.abbreviation,away:a.team?.abbreviation,source:homeAwaySource}))
  const id=String(event.id), existing=byId.get(id)
  // NBA EDGE policy: once the Taiwan 21:00 freeze is reached, official snapshots are immutable. Disable post-freeze forced rewrites.
  const forcedOfficialReview=false
  const priorOfficialSnapshot=forcedOfficialReview ? JSON.parse(JSON.stringify(existing.finalSnapshot??freezePredictionSnapshot(existing))) as Record<string,unknown> : undefined
  const status=String(event.status?.type?.name ?? event.status?.name ?? '').toLowerCase()
  const statusState=String(event.status?.type?.state ?? event.status?.state ?? '').toLowerCase()
  const tipoff=new Date(event.date).getTime()
  if (!Number.isFinite(tipoff)) continue
  // ESPN may expose completed games through the state/completed fields even when
  // the display name is not STATUS_FINAL. Require valid final scores before grading.
  const hasFinalScores=Number.isFinite(Number(h.score)) && Number.isFinite(Number(a.score))
  const isFinal=hasFinalScores && (status.includes('final') || statusState==='post' || event.status?.type?.completed===true || event.status?.completed===true)
  if (existing && isFinal) {
    const hs=Number(h.score), as=Number(a.score)
    if (Number.isFinite(hs)&&Number.isFinite(as)) {
      const wasSettled=!!existing.settledAt
      existing.stage='official'
      existing.lockedAt=existing.lockedAt??existing.capturedAt
      existing.finalAt=existing.finalAt??existing.lockedAt
      existing.finalizedAt=existing.finalizedAt??existing.lockedAt
      ensureFinalSnapshot(existing)
      existing.analysisStatus='final'
      existing.actualHome=hs
      existing.actualAway=as
      settleMarkets(existing,hs,as)
      existing.settledAt=existing.settledAt??now.toISOString()
      if (!wasSettled) {
        settled++
        settledGames.push({gameId:id,home:existing.home,away:existing.away,actualHome:hs,actualAway:as})
      }
    }
    continue
  }
  if (existing && existing.stage==='official' && !forcedOfficialReview) continue
  // If the 21:00 cutoff was missed and the game has already started, do not
  // create a late "official" pick from live or post-tipoff information.
  if(tipoff<=now.getTime() && (!existing || existing.stage!=='official' || !existing.finalSnapshot)){
    console.warn('NBA_EDGE_LATE_FREEZE_REFUSED:',JSON.stringify({gameId:id,date:event.date,existingStage:existing?.stage??null,hasFinalSnapshot:!!existing?.finalSnapshot}))
    continue
  }
  // Missing odds must not block independent score and win forecasts.
  // Market picks are refreshed only when this run explicitly confirms fresh odds.
  if(existing && existing.stage==='draft' && isWithinFinalFreezeWindow(event.date) && !canGeneratePredictions){
    const cutoff=getFinalReviewCutoffAt(event.date)
    existing.finalSnapshot={
      homeWin:existing.homeWin,awayWin:existing.awayWin,
      gameLevelQualityGate:existing.gameLevelQualityGate??null,
      projectedMargin:existing.projectedMargin,projectedTotal:existing.projectedTotal,
      moneylineLean:existing.moneylineLean??null,moneylinePick:existing.moneylinePick??null,
      spreadLean:existing.spreadLean??null,spreadPick:existing.spreadPick??null,
      totalLean:existing.totalLean??null,totalPick:existing.totalPick??null,
      uniqueRecommendation:selectOfficialUniqueRecommendation({moneylinePick:existing.moneylinePick,spreadPick:existing.spreadPick,totalPick:existing.totalPick,moneylineLean:existing.moneylineLean,spreadLean:existing.spreadLean,totalLean:existing.totalLean}),
      paceAdjustment:existing.paceAdjustment??null,totalTrend:existing.totalTrend??null,totalStdDev:existing.totalStdDev??null,
      homeInjuryImpact:existing.homeInjuryImpact??null,awayInjuryImpact:existing.awayInjuryImpact??null,
      injuryRisk:existing.injuryRisk??null,confidence:existing.confidence??null,
      confirmedAt:now.toISOString(),freezeTaiwanDate:cutoff?.date??null,freezeCutoffAt:cutoff?.at??null,
      freezePolicy:'taiwan-21:00-pre-game-day',captureDelayMs:Math.max(0,now.getTime()-Date.parse(cutoff?.at??now.toISOString())),captureWindowMinutes:120,marketDataVerified:oddsRefreshSucceeded,analysisDataVerified:false
    }
    existing.stage='official';existing.analysisStatus='final'
    existing.finalAt=now.toISOString();existing.lockedAt=now.toISOString();existing.finalizedAt=now.toISOString()
    console.warn('NBA_EDGE_2100_FREEZE_WITH_DATA_GAP:',JSON.stringify({gameId:id,date:event.date,marketDataVerified:oddsRefreshSucceeded,analysisDataVerified:false,freezeCutoffAt:cutoff?.at??null}))
    added++
    continue
  }
  // Hard stop after the scheduled Taiwan 21:00 freeze. If the bounded 120-minute scheduled execution window was missed,
  // preserve the last pre-cutoff draft for clearly-labelled recovery; never keep rolling it at 07:00 or later,
  // and never create a late substitute prediction for a game whose cutoff has passed.
  if(isFinalReviewReached(event.date) && !isWithinFinalFreezeWindow(event.date) && (!existing || existing.stage==='draft')){
    console.warn('NBA_EDGE_POST_2100_PREDICTION_MUTATION_REFUSED:',JSON.stringify({gameId:id,date:event.date,existingStage:existing?.stage??null,cutoff:getFinalReviewCutoffAt(event.date)?.at??null,policy:'immutable-after-Taiwan-21:00'}))
    continue
  }
  if (!canGeneratePredictions) continue
  // Existing draft rows must receive one final fresh analysis before the 21:00 lock.
  // The rolling-analysis branch below writes the updated values, then freezes the snapshot.
  if (existing && (existing.stage==='draft' || forcedOfficialReview)) {
    if (existing.recoverySource && !forcedOfficialReview) {
      if(isWithinFinalFreezeWindow(event.date)){
        createOfficialFreezeSnapshot(existing,oddsRefreshSucceeded,analysisRefreshSucceeded)
        existing.stage='official';existing.analysisStatus='final'
        existing.finalAt=now.toISOString();existing.lockedAt=now.toISOString();existing.finalizedAt=now.toISOString()
        added++
        console.warn('NBA_EDGE_RECOVERY_ROW_FROZEN_WITHOUT_REGENERATION:',JSON.stringify({gameId:id,date:event.date,freezeCutoffAt:existing.finalSnapshot?.freezeCutoffAt??null}))
      }
      continue
    }
    const game={date:event.date,home:{id:String(h.team?.id??''),abbreviation:String(h.team?.abbreviation??'—')},away:{id:String(a.team?.id??''),abbreviation:String(a.team?.abbreviation??'—')}}
    const rolling=enforceOfficialInjuryGate(analyzeMatch(game,form,injuries,calibrator,teamMetrics),game.home.abbreviation,game.away.abbreviation)
    if (rolling.available) {
      const reviewedMarkets=makeMarketPicks(event,rolling)
      const before={homeWin:existing.homeWin,awayWin:existing.awayWin,projectedMargin:existing.projectedMargin,projectedTotal:existing.projectedTotal,moneylineLean:existing.moneylineLean??null,gameLevelQualityGate:existing.gameLevelQualityGate??null,moneylinePick:existing.moneylinePick??null,spreadLean:existing.spreadLean??null,totalLean:existing.totalLean??null,spreadPick:existing.spreadPick??null,totalPick:existing.totalPick??null,paceAdjustment:existing.paceAdjustment??null,totalTrend:existing.totalTrend??null,totalStdDev:existing.totalStdDev??null,homeInjuryImpact:existing.homeInjuryImpact??null,awayInjuryImpact:existing.awayInjuryImpact??null,injuryRisk:existing.injuryRisk??null,confidence:existing.confidence??null,marketRecommendationReadiness:existing.marketRecommendationReadiness??null}
      const after={homeWin:rolling.homeWin,awayWin:rolling.awayWin,projectedMargin:rolling.projectedMargin,projectedTotal:rolling.projectedTotal,moneylineLean:reviewedMarkets.moneylineLean??null,gameLevelQualityGate:reviewedMarkets.gameLevelQualityGate??null,moneylinePick:reviewedMarkets.moneylinePick??null,spreadLean:reviewedMarkets.spreadLean??null,totalLean:reviewedMarkets.totalLean??null,spreadPick:reviewedMarkets.spreadPick??null,totalPick:reviewedMarkets.totalPick??null,paceAdjustment:rolling.paceAdjustment,totalTrend:rolling.totalTrend,totalStdDev:rolling.totalStdDev,homeInjuryImpact:rolling.homeInjuryImpact,awayInjuryImpact:rolling.awayInjuryImpact,injuryRisk:rolling.injuryRisk,confidence:rolling.confidence,marketRecommendationReadiness:reviewedMarkets.recommendationReadiness??{moneyline:false,spread:false,total:false}}
      const changedKeys=Object.keys(after).filter(key=>!sameValue((before as any)[key],(after as any)[key]))
      if(changedKeys.length){
        const history=existing.analysisChangeHistory??[]
        history.push({at:now.toISOString(),changedFields:changedKeys,from:before,to:after,reason:'賽前滾動更新：模型或盤口資料變動；此紀錄不代表單一因素造成'})
        existing.analysisChangeHistory=history.slice(-200)
      }
      const changed=(a:MarketPick|undefined,b:MarketPick|undefined)=>!!a&&!!b&&(a.side!==b.side||a.teamSide!==b.teamSide||a.line!==b.line)
      const marketHistory=existing.marketChangeHistory??[]
      if(oddsRefreshSucceeded){
        if(!samePick(existing.moneylinePick,reviewedMarkets.moneylinePick)) marketHistory.push({at:now.toISOString(),market:'moneyline',from:existing.moneylinePick,to:reviewedMarkets.moneylinePick,reason:'不讓分方向、盤口或模型機率有實質差異；保留前後值供核對'})
        if(!samePick(existing.spreadPick,reviewedMarkets.spreadPick)) marketHistory.push({at:now.toISOString(),market:'spread',from:existing.spreadPick,to:reviewedMarkets.spreadPick,reason:'讓分方向、盤口或模型機率有實質差異；保留前後值供核對'})
        if(!samePick(existing.totalPick,reviewedMarkets.totalPick)) marketHistory.push({at:now.toISOString(),market:'total',from:existing.totalPick,to:reviewedMarkets.totalPick,reason:'大小分方向、盤口或模型機率有實質差異；保留前後值供核對'})
        existing.marketChangeHistory=marketHistory.slice(-200)
      }
      existing.homeWin=rolling.homeWin; existing.awayWin=rolling.awayWin
      existing.projectedMargin=rolling.projectedMargin; existing.projectedTotal=rolling.projectedTotal
      existing.moneylineLean=reviewedMarkets.moneylineLean
      existing.gameLevelQualityGate=reviewedMarkets.gameLevelQualityGate
      if(oddsRefreshSucceeded){
        existing.moneylinePick=reviewedMarkets.moneylinePick
        existing.spreadLean=reviewedMarkets.spreadLean; existing.totalLean=reviewedMarkets.totalLean
        existing.spreadPick=reviewedMarkets.spreadPick; existing.totalPick=reviewedMarkets.totalPick
        existing.latestMarketReview={...reviewedMarkets,updatedAt:now.toISOString()}
      }
       // Publish a usable score/win forecast as preliminary even when a Taiwan
       // market line is temporarily unavailable. Market recommendations remain
       // absent unless the fresh-odds refresh succeeded; odds must not gate member visibility.
       if(!existing.preliminaryAt){
         existing.preliminaryAt=now.toISOString()
         existing.openingSnapshot={homeWin:rolling.homeWin,awayWin:rolling.awayWin,projectedMargin:rolling.projectedMargin,projectedTotal:rolling.projectedTotal,moneylineLean:reviewedMarkets.moneylineLean??null,gameLevelQualityGate:reviewedMarkets.gameLevelQualityGate??null,spreadPick:reviewedMarkets.spreadPick??null,totalPick:reviewedMarkets.totalPick??null,capturedAt:now.toISOString()}
       }
       if(existing.stage==='draft' && existing.analysisStatus!=='preliminary') existing.analysisStatus='preliminary'
      existing.modelVersion=ACTIVE_MODEL_TAG
      existing.homeInjuryImpact=rolling.homeInjuryImpact
      existing.awayInjuryImpact=rolling.awayInjuryImpact
      existing.injuryRisk=rolling.injuryRisk
      existing.confidence=rolling.confidence
      existing.marketRecommendationReadiness=reviewedMarkets.recommendationReadiness??{moneyline:false,spread:false,total:false}
      existing.refreshedAt=now.toISOString(); refreshed++
      if(forcedOfficialReview){
        existing.revisionHistory=[...(existing.revisionHistory??[]),{at:now.toISOString(),requestTag:forceReviewTag,reason:'依使用者明確要求，針對明日賽事於原 21:00 封存後執行一次完整重檢；保留原封存快照供追溯',previousSnapshot:priorOfficialSnapshot??{}}].slice(-20)
        existing.finalSnapshot={homeWin:rolling.homeWin,awayWin:rolling.awayWin,projectedMargin:rolling.projectedMargin,projectedTotal:rolling.projectedTotal,moneylineLean:reviewedMarkets.moneylineLean??null,gameLevelQualityGate:reviewedMarkets.gameLevelQualityGate??null,moneylinePick:reviewedMarkets.moneylinePick??null,spreadLean:reviewedMarkets.spreadLean??null,totalLean:reviewedMarkets.totalLean??null,spreadPick:reviewedMarkets.spreadPick??null,totalPick:reviewedMarkets.totalPick??null,uniqueRecommendation:selectOfficialUniqueRecommendation({moneylinePick:reviewedMarkets.moneylinePick,spreadPick:reviewedMarkets.spreadPick,totalPick:reviewedMarkets.totalPick,moneylineLean:reviewedMarkets.moneylineLean,spreadLean:reviewedMarkets.spreadLean,totalLean:reviewedMarkets.totalLean}),paceAdjustment:rolling.paceAdjustment??null,totalTrend:rolling.totalTrend??null,totalStdDev:rolling.totalStdDev??null,homeInjuryImpact:rolling.homeInjuryImpact??null,awayInjuryImpact:rolling.awayInjuryImpact??null,injuryRisk:rolling.injuryRisk??null,confirmedAt:now.toISOString()}
        existing.stage='official'; existing.analysisStatus='final'; existing.finalAt=now.toISOString(); existing.finalizedAt=now.toISOString()
        console.log('NBA_EDGE_FORCED_OFFICIAL_REVIEW:',JSON.stringify({date:forceReviewDate,gameId:id,home:existing.home,away:existing.away,requestTag:forceReviewTag,previousSnapshotPreserved:true}))
      }
    }
    if(isWithinFinalFreezeWindow(event.date)){
      existing.stage='official'
      existing.lockedAt=existing.lockedAt??now.toISOString()
      existing.finalizedAt=existing.lockedAt
      existing.finalAt=existing.finalAt??existing.lockedAt
      existing.analysisStatus='final'
      if(!forcedOfficialReview && !ensureFinalSnapshot(existing)) createOfficialFreezeSnapshot(existing,oddsRefreshSucceeded,analysisRefreshSucceeded)
      added++
    } else if(tipoff<=now.getTime()){
      existing.stage='official'
      existing.lockedAt=existing.lockedAt??now.toISOString()
      existing.finalizedAt=existing.lockedAt
      existing.finalAt=existing.finalAt??existing.lockedAt
      existing.analysisStatus='final'
      ensureFinalSnapshot(existing)
      added++
    }
    continue
  }
  if (isFinal || tipoff<=now.getTime()) continue
  const game={date:event.date,home:{id:String(h.team?.id??''),abbreviation:String(h.team?.abbreviation??'—')},away:{id:String(a.team?.id??''),abbreviation:String(a.team?.abbreviation??'—')}}
  const prediction=enforceOfficialInjuryGate(analyzeMatch(game,form,injuries,calibrator,teamMetrics),game.home.abbreviation,game.away.abbreviation)
  if (!prediction.available) continue
  const stage:Row['stage']=isWithinFinalFreezeWindow(event.date)?'official':'draft'
  const markets=makeMarketPicks(event,prediction)
  const hasOpeningMarket=(oddsPayload?.games??[]).some(g=>g.home_team.toLowerCase()===String(h.team?.name??h.team?.displayName??'').toLowerCase()&&g.away_team.toLowerCase()===String(a.team?.name??a.team?.displayName??'').toLowerCase()&&(g.bookmakers??[]).some(b=>(b.markets??[]).some(m=>(m.outcomes??[]).length>0)))
   const row:Row={gameId:id,date:event.date,home:game.home.abbreviation,away:game.away.abbreviation,analysisStatus:stage==='official'?'final':'preliminary',preliminaryAt:now.toISOString(),openingSnapshot:{homeWin:prediction.homeWin,awayWin:prediction.awayWin,projectedMargin:prediction.projectedMargin,projectedTotal:prediction.projectedTotal,moneylineLean:markets.moneylineLean??null,moneylinePick:markets.moneylinePick??null,spreadLean:markets.spreadLean??null,totalLean:markets.totalLean??null,spreadPick:markets.spreadPick??null,totalPick:markets.totalPick??null,capturedAt:now.toISOString()},...(stage==='official'?{finalAt:now.toISOString(),finalSnapshot:{homeWin:prediction.homeWin,awayWin:prediction.awayWin,projectedMargin:prediction.projectedMargin,projectedTotal:prediction.projectedTotal,moneylineLean:markets.moneylineLean??null,moneylinePick:markets.moneylinePick??null,spreadLean:markets.spreadLean??null,totalLean:markets.totalLean??null,spreadPick:markets.spreadPick??null,totalPick:markets.totalPick??null,uniqueRecommendation:selectOfficialUniqueRecommendation({moneylinePick:markets.moneylinePick,spreadPick:markets.spreadPick,totalPick:markets.totalPick,moneylineLean:markets.moneylineLean,spreadLean:markets.spreadLean,totalLean:markets.totalLean}),confirmedAt:now.toISOString(),freezeTaiwanDate:getFinalReviewCutoffAt(event.date)?.date??null,freezeCutoffAt:getFinalReviewCutoffAt(event.date)?.at??null,freezePolicy:'taiwan-21:00-pre-game-day',marketDataVerified:oddsRefreshSucceeded,analysisDataVerified:analysisRefreshSucceeded}}:{}),homeWin:prediction.homeWin,awayWin:prediction.awayWin,projectedMargin:prediction.projectedMargin,projectedTotal:prediction.projectedTotal,...markets,paceAdjustment:prediction.paceAdjustment,totalTrend:prediction.totalTrend,totalStdDev:prediction.totalStdDev,homeInjuryImpact:prediction.homeInjuryImpact,awayInjuryImpact:prediction.awayInjuryImpact,injuryRisk:prediction.injuryRisk,confidence:prediction.confidence,marketRecommendationReadiness:markets.recommendationReadiness??{moneyline:false,spread:false,total:false},moneylineLean:markets.moneylineLean,moneylinePick:markets.moneylinePick,spreadLean:markets.spreadLean,totalLean:markets.totalLean,modelVersion:ACTIVE_MODEL_TAG,stage,capturedAt:now.toISOString(),...(stage==='official'?{lockedAt:now.toISOString(),finalizedAt:now.toISOString()}:{})}
  if (existing) {
    Object.assign(existing,row)
    if (stage==='official') added++
  } else {
    rows.push(row); byId.set(id,row); added++
  }
}
// Recover settled three-market directions from pregame records when the 21:00
// freeze snapshot missed a market (e.g. odds refresh failed at freeze time but
// the directions/lines were recorded earlier that day). Sources, in order:
// the row's own pre-tipoff analysis/market change history and opening snapshot,
// then the timestamped PlaySport odds-history snapshots combined with the frozen
// V2.5 projection. Nothing is recalculated from postgame information; the
// projection and lines both predate tipoff, and recovery is labelled as such.
const oddsHistoryText=await readFile('public/data/odds-history.jsonl','utf8').catch(()=>'')
const oddsSnapshots=oddsHistoryText.split('\n').filter(Boolean).flatMap(line=>{try{return [JSON.parse(line) as any]}catch{return []}})
let recoveredMarketLights=0
for(const row of rows){
  if(!row.settledAt||!Number.isFinite(row.actualHome)||!Number.isFinite(row.actualAway))continue
  const tipoff=Date.parse(row.date)
  if(!Number.isFinite(tipoff))continue
  const cutoffMs=Date.parse(getFinalReviewCutoffAt(row.date)?.at??'')
  const frozen=(row.finalSnapshot??{}) as Record<string,any>
  const projectedMargin=Number(frozen.projectedMargin??row.projectedMargin)
  const projectedTotal=Number(frozen.projectedTotal??row.projectedTotal)
  const historyPick=(market:'spread'|'total'):MarketPick|undefined=>{
    const leanKey=market==='spread'?'spreadLean':'totalLean'
    const pickKey=market==='spread'?'spreadPick':'totalPick'
    const entries=[...(row.analysisChangeHistory??[])].filter(e=>Date.parse(e.at)<tipoff).sort((a,b)=>a.at.localeCompare(b.at))
    const marketEntries=[...(row.marketChangeHistory??[])].filter(e=>e.market===market&&Date.parse(e.at)<tipoff).sort((a,b)=>a.at.localeCompare(b.at))
    const candidates:unknown[]=[
      ...entries.flatMap(e=>[e.to?.[leanKey],e.to?.[pickKey],e.from?.[leanKey],e.from?.[pickKey]]),
      ...marketEntries.flatMap(e=>[e.to,e.from]),
      (row.openingSnapshot as any)?.[leanKey],(row.openingSnapshot as any)?.[pickKey],
      row.latestMarketReview?.[pickKey as 'spreadPick'|'totalPick']
    ]
    for(const candidate of candidates.reverse()){
      const pick=candidate as MarketPick|undefined
      if(pick&&typeof pick.line==='number'&&Number.isFinite(pick.line)&&(market==='total'?['over','under'].includes(String(pick.side)):!!pick.side))return pick
    }
    return undefined
  }
  const snapshotPick=(market:'spread'|'total'):MarketPick|undefined=>{
    const byId=oddsSnapshots.filter(s=>String(s.gameId)===String(row.gameId)&&Date.parse(s.capturedAt)<tipoff&&s.phase!=='live')
    const byCommence=oddsSnapshots.filter(s=>Math.abs(Date.parse(s.commence_time)-tipoff)<60_000&&Date.parse(s.capturedAt)<tipoff&&s.phase!=='live')
    const snaps=(byId.length?byId:(new Set(byCommence.map(s=>String(s.gameId))).size===1?byCommence:[]))
      .sort((a,b)=>Date.parse(a.capturedAt)-Date.parse(b.capturedAt))
    const preferred=snaps.filter(s=>!Number.isFinite(cutoffMs)||Date.parse(s.capturedAt)<=cutoffMs)
    const retained=(oddsPayload?.games??[]).find((g:any)=>String(g.id)===String(row.gameId))
    const snap=(preferred.length?preferred:snaps).at(-1)??(retained?{...retained,capturedAt:oddsPayload?.updatedAt,phase:'retained-odds'}:undefined)
    if(!snap){
      console.log('NBA_EDGE_RECOVERY_NO_SNAPSHOT:',JSON.stringify({gameId:row.gameId,date:row.date,away:row.away,home:row.home,market,oddsSnapshots:oddsSnapshots.length,analysisHistory:(row.analysisChangeHistory??[]).length,marketHistory:(row.marketChangeHistory??[]).length}))
      return undefined
    }
    const allBooks=(snap.bookmakers??[]) as any[]
    const playSportBooks=allBooks.filter((b:any)=>String(b.title).includes('玩運彩')||String(b.title).toLowerCase().includes('playsport'))
    const books=playSportBooks.length?playSportBooks:allBooks
    const normalize=(value:string)=>String(value??'').toLowerCase().replace(/[^a-z]/g,'')
    const matches=(name:string,target:string)=>{const n=normalize(name),t=normalize(target);return !!n&&!!t&&(n===t||n.includes(t)||t.includes(n))}
    if(market==='spread'){
      if(!Number.isFinite(projectedMargin))return undefined
      const outcomes=books.flatMap((b:any)=>(b.markets??[]).filter((m:any)=>m.key==='spreads').flatMap((m:any)=>m.outcomes??[]))
      const candidates=outcomes.flatMap((o:any)=>{
        const isHome=matches(o.name,snap.home_team),isAway=matches(o.name,snap.away_team)
        if((!isHome&&!isAway)||typeof o.point!=='number'||!Number.isFinite(o.price)||o.price<=1)return []
        const probability=coverProbability(projectedMargin,o.point,isHome,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginStdDev:11.8,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginMean:0)
        return [{side:o.name,teamSide:isHome?'home' as const:'away' as const,line:o.point,price:o.price,probability,ev:decimalExpectedValue(probability,o.price)}]
      }).sort((a,b)=>b.probability-a.probability)
      return candidates[0]
    }
    if(!Number.isFinite(projectedTotal))return undefined
    const outcomes=books.flatMap((b:any)=>(b.markets??[]).filter((m:any)=>m.key==='totals').flatMap((m:any)=>m.outcomes??[]))
    const candidates=outcomes.flatMap((o:any)=>{
      const isOver=/over|大/i.test(String(o.name)),isUnder=/under|小/i.test(String(o.name))
      if((!isOver&&!isUnder)||typeof o.point!=='number'||!Number.isFinite(o.price)||o.price<=1)return []
      const probability=totalProbability(projectedTotal,o.point,isOver,TOTAL_PROJECTION_CALIBRATION.residualStdDev,TOTAL_PROJECTION_CALIBRATION.residualMean)
      return [{side:isOver?'over':'under',line:o.point,price:o.price,probability,ev:decimalExpectedValue(probability,o.price)}]
    }).sort((a,b)=>b.probability-a.probability)
    return candidates[0]
  }
  for(const market of ['spread','total'] as const){
    const leanKey=market==='spread'?'spreadLean':'totalLean'
    const pickKey=market==='spread'?'spreadPick':'totalPick'
    if(row[leanKey]||row[pickKey]||frozen[leanKey]||frozen[pickKey])continue
    const recovered=historyPick(market)??snapshotPick(market)
    if(!recovered)continue
    row[leanKey]=recovered
    recoveredMarketLights++
    row.recoverySource=[row.recoverySource,'recovered-'+market+'-direction-from-pregame-record'].filter(Boolean).join(';')
    console.log('NBA_EDGE_RECOVERED_MARKET_DIRECTION:',JSON.stringify({gameId:row.gameId,date:row.date,away:row.away,home:row.home,market,side:recovered.side,teamSide:recovered.teamSide??null,line:recovered.line,probability:recovered.probability??null,ev:recovered.ev??null}))
  }
  const hasUnique=!!frozen.uniqueRecommendation?.pick||!!row.settlement?.uniqueRecommendation?.pick
  if(!hasUnique){
    const candidates=[
      ...(row.moneylinePick||row.moneylineLean?[{market:'moneyline' as const,pick:(row.moneylinePick??row.moneylineLean) as MarketPick}]:[]),
      ...(row.spreadPick||row.spreadLean?[{market:'spread' as const,pick:(row.spreadPick??row.spreadLean) as MarketPick}]:[]),
      ...(row.totalPick||row.totalLean?[{market:'totals' as const,pick:(row.totalPick??row.totalLean) as MarketPick}]:[])
    ].filter(item=>Number.isFinite(item.pick.probability)&&Number.isFinite(item.pick.ev)&&(item.pick.probability??0)>=0.54&&(item.pick.ev??0)>=0.025)
      .sort((a,b)=>(b.pick.ev??-Infinity)-(a.pick.ev??-Infinity)||(b.pick.probability??-Infinity)-(a.pick.probability??-Infinity))
    if(candidates[0]){
      row.settlement={...(row.settlement??{}),uniqueRecommendation:{...candidates[0],source:'recovered from pre-cutoff recorded three-market directions; freeze snapshot had no unique recommendation'}}
      console.log('NBA_EDGE_RECOVERED_UNIQUE_RECOMMENDATION:',JSON.stringify({gameId:row.gameId,date:row.date,away:row.away,home:row.home,market:candidates[0].market,side:candidates[0].pick.side,line:candidates[0].pick.line}))
    }
  }
}
console.log('NBA_EDGE_RECOVERED_MARKET_LIGHTS:',recoveredMarketLights)
// Backfill market outcomes whenever a final score already exists.
// This is essential when a pregame pick is recovered after the game was previously settled.
let regraded=0
for (const row of rows) {
  if (!row.settledAt || !Number.isFinite(row.actualHome) || !Number.isFinite(row.actualAway)) continue
  const ungraded=(pick:MarketPick|undefined)=>!!pick && !['win','loss','push'].includes(String(pick.result))
  const frozenUniquePick=((row.finalSnapshot??{}) as Record<string,any>).uniqueRecommendation?.pick as MarketPick|undefined
  const needsGrade = ungraded(row.moneylineLean) || ungraded(row.moneylinePick) ||
    ungraded(row.spreadLean) || ungraded(row.spreadPick) ||
    ungraded(row.totalLean) || ungraded(row.totalPick) || ungraded(frozenUniquePick)
  if (needsGrade) {
    settleMarkets(row,row.actualHome as number,row.actualAway as number)
    regraded++
  }
}
// Read-only audit of the frozen ledger: compare market directions with formal qualified picks.
// This prints historical hit rates without changing any prediction or settlement.
const summarizeMarket=(items:Row[],market:'moneyline'|'spread'|'total',field:'lean'|'pick')=>{
  const tally={wins:0,losses:0,pushes:0,noDirection:0}
  for(const row of items){
    const frozen=(row.finalSnapshot??{}) as Record<string,unknown>
    const key=market==='moneyline'?(field==='lean'?'moneylineLean':'moneylinePick'):market==='spread'?(field==='lean'?'spreadLean':'spreadPick'):(field==='lean'?'totalLean':'totalPick')
    let raw=Object.prototype.hasOwnProperty.call(frozen,key)?frozen[key]:row[key as keyof Row]
    const frozenHomeWin=Number(frozen.homeWin??row.homeWin),frozenAwayWin=Number(frozen.awayWin??row.awayWin)
    if(!raw&&field==='lean'&&market==='moneyline'&&Number.isFinite(frozenHomeWin)&&Number.isFinite(frozenAwayWin)){const teamSide=frozenHomeWin>=frozenAwayWin?'home':'away';raw={teamSide,side:teamSide==='home'?row.home:row.away,probability:Math.max(frozenHomeWin,frozenAwayWin)}}
    if(!raw&&field==='lean'&&market==='spread')raw=frozen.spreadPick??row.spreadPick
    if(!raw&&field==='lean'&&market==='total')raw=frozen.totalPick??row.totalPick
    const pick=raw&&typeof raw==='object'?raw as MarketPick:undefined
    if(!pick || (market!=='total'&&!pick.teamSide) || (market!=='moneyline'&&typeof pick.line!=='number') || (market==='total'&&!['over','under'].includes(String(pick.side)))){tally.noDirection++;continue}
    let result:'win'|'loss'|'push'
    if(market==='moneyline') result=(pick.teamSide==='home'?Number(row.actualHome)>Number(row.actualAway):Number(row.actualAway)>Number(row.actualHome))?'win':'loss'
    else if(market==='spread'){
      const margin=pick.teamSide==='away'?Number(row.actualAway)-Number(row.actualHome)+Number(pick.line):Number(row.actualHome)-Number(row.actualAway)+Number(pick.line)
      result=Math.abs(margin)<1e-9?'push':margin>0?'win':'loss'
    } else {
      const diff=Number(row.actualHome)+Number(row.actualAway)-Number(pick.line)
      result=Math.abs(diff)<1e-9?'push':((pick.side==='over'&&diff>0)||(pick.side==='under'&&diff<0))?'win':'loss'
    }
    tally[result]++
  }
  const decided=tally.wins+tally.losses
  return {...tally,hitRate:decided?Number((tally.wins/decided*100).toFixed(1)):null}
}
const auditDates=Array.from({length:7},(_,i)=>new Date(Date.UTC(year,month-1,day-i)).toISOString().slice(0,10).replace(/-/g,'')).reverse()
for(const date of auditDates){
  const dayRows=rows.filter(row=>taiwanDateKey(row.date).replace(/-/g,'')===date)
  const scored=dayRows.filter(row=>row.stage==='official'&&Number.isFinite(row.actualHome)&&Number.isFinite(row.actualAway))
  const settled= scored.filter(row=>!!row.settledAt)
  console.log('NBA_EDGE_FROZEN_DAILY_AUDIT:',JSON.stringify({date,gameRecords:dayRows.length,officialScoredGames:scored.length,settledGames:settled.length,pendingScores:dayRows.length-scored.length,directions:{moneyline:summarizeMarket(scored,'moneyline','lean'),spread:summarizeMarket(scored,'spread','lean'),total:summarizeMarket(scored,'total','lean')},qualifiedRecommendations:{moneyline:summarizeMarket(scored,'moneyline','pick'),spread:summarizeMarket(scored,'spread','pick'),total:summarizeMarket(scored,'total','pick')}}))
}

// Keep the complete ledger; do not silently discard historical predictions.
const output=rows
// Keep per-game predictions and market picks out of public Actions logs.
if (added || settled || refreshed || regraded || manuallyRecovered || restoredMarketCount || !previousPayload) {
  const target='public/data/prediction-ledger.json'
  const temp=target+'.tmp'
  await writeFile(temp,JSON.stringify({updatedAt:now.toISOString(),source:'NBA EDGE pregame model + ESPN final scores',records:output,footballRecords:previousPayload?.footballRecords??[]},null,2)+'\n')
  const { rename } = await import('node:fs/promises')
  await rename(temp,target)
}
const preliminary=output.filter(row=>row.analysisStatus==='preliminary').length
const upcoming=output.filter(row=>new Date(row.date).getTime()>now.getTime() && row.stage==='draft').length
const official=output.filter(row=>row.stage==='official').length
if (settledGames.length) console.log('Newly settled games:', JSON.stringify(settledGames))
const recentlySettled = output.filter(row => row.settledAt && now.getTime() - new Date(row.settledAt).getTime() < 30*60*1000).map(row => ({gameId:row.gameId, date:row.date, home:row.home, away:row.away, actualHome:row.actualHome, actualAway:row.actualAway, settledAt:row.settledAt}))
const pendingOfficial = output.filter(row => row.stage==='official' && !row.settledAt).map(row => ({gameId:row.gameId,date:row.date,home:row.home,away:row.away}))
if (pendingOfficial.length) console.log('Official records still awaiting final score:', JSON.stringify(pendingOfficial))
const houstonScoreboardEvents = scoreboards.flatMap(s=>s.events ?? []).filter((event:any)=>{const names=(event.competitions?.[0]?.competitors??[]).map((x:any)=>String(x.team?.abbreviation??'').toUpperCase());return names.includes('HOU')})
if (houstonScoreboardEvents.length) console.log('Houston scoreboard settlement diagnostic:', JSON.stringify(houstonScoreboardEvents.map((event:any)=>({gameId:String(event.id),status:event.status?.type?.name,home:event.competitions?.[0]?.competitors?.find((x:any)=>x.homeAway==='home')?.team?.abbreviation,away:event.competitions?.[0]?.competitors?.find((x:any)=>x.homeAway==='away')?.team?.abbreviation,homeScore:event.competitions?.[0]?.competitors?.find((x:any)=>x.homeAway==='home')?.score,awayScore:event.competitions?.[0]?.competitors?.find((x:any)=>x.homeAway==='away')?.score,ledgerMatch:byId.has(String(event.id))}))))
if (recentlySettled.length) console.log('Recently settled games (persisted):', JSON.stringify(recentlySettled))
const recentMarketChanges=output.flatMap(row=>(row.marketChangeHistory??[]).filter(change=>now.getTime()-new Date(change.at).getTime()<6*60*1000).map(change=>({date:row.date,game:row.away+' @ '+row.home,market:change.market,from:change.from,to:change.to,at:change.at})))
if (recentMarketChanges.length) console.log('NBA_EDGE_MARKET_DIRECTION_CHANGES:',JSON.stringify(recentMarketChanges.map(({date,game,market,from,to,reason,at})=>({date,game,market,from:from??null,to:to??null,reason,at}))))
const recentAnalysisChanges=output.flatMap(row=>(row.analysisChangeHistory??[]).filter(change=>now.getTime()-new Date(change.at).getTime()<6*60*1000).map(change=>({date:row.date,game:row.away+' @ '+row.home,at:change.at})))
if (recentAnalysisChanges.length) console.log('NBA_EDGE_ANALYSIS_CHANGE_AUDIT_COUNT:',recentAnalysisChanges.length)
console.log('DEN_NOP_SPREAD_RESTORE_APPLIED:',denNopRestored)
const releaseDiagnostics=Array.from({length:3},(_,i)=>new Date(Date.UTC(year,month-1,day+i)).toISOString().slice(0,10).replace(/-/g,'')).map(date=>{
  const dayRows=output.filter(row=>taiwanDateKey(row.date).replace(/-/g,'')===date)
  return {date,records:dayRows.length,preliminary:dayRows.filter(row=>row.analysisStatus==='preliminary').length,final:dayRows.filter(row=>row.analysisStatus==='final').length,official:dayRows.filter(row=>row.stage==='official').length,draft:dayRows.filter(row=>row.stage==='draft').length}
})
console.log('NBA_EDGE_MEMBER_RELEASE_DIAGNOSTIC:',JSON.stringify(releaseDiagnostics))
console.log(`Taiwan date ${twNoDash}; ESPN dates ${allDateKeys[0]}-${allDateKeys[allDateKeys.length-1]}; successful dates ${successfulDates}/${allDateKeys.length}; reopened premature locks ${reopenedPrematureLocks}; preliminary ${preliminary}; new/locked ${added}; rolling refreshed ${refreshed}; settled ${settled}; market regraded ${regraded}; upcoming drafts ${upcoming}; official records ${official}; total ${output.length}`)

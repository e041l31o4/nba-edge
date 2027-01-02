// Freeze re-run trigger 2027-01-02 21:03 Asia/Taipei: 21:00 scheduled freeze run missed (last run #1068 at 17:47, no run after 20:30); re-executing 21:00 freeze for 2027-01-03 slate within 21:00-23:00 grace window per owner instruction (actual timestamp, no backdating, V2.5 untouched). Odds basis: user-provided PlaySport snapshot captured 2027-01-02 17:11 Asia/Taipei (9/10 complete; UTA@OKC moneyline still not opened as of 20:11 check).
// Manual snapshot re-run trigger 2027-01-02 17:31 Asia/Taipei: user-provided PlaySport snapshot 1230c00 (17:11 capture) in repo; 9/10 games complete plus UTA@OKC spread/total, moneyline pending; Wang instructed other games go live first, missing market to be completed later (actual timestamp, no backdating, V2.5 untouched).
// Snapshot re-run trigger 2027-01-02 14:50 Asia/Taipei: PlaySport snapshot 03226a8 (14:32 capture, 9/10 complete, UTA@OKC ML not yet opened) is in repo but did not trigger update-data; re-executing preliminary refresh for 2027-01-03 slate (actual timestamp, no backdating, V2.5 untouched).
// 13:00 preliminary re-run trigger 2027-01-02 13:40 Asia/Taipei: scheduled update-data runs missed since #1063 (09:31); re-execute preliminary refresh for 2027-01-03 slate (actual timestamp, no backdating, V2.5 untouched). PlaySport capture 13:37: 8/10 games complete; UTA@OKC ML and BOS@POR not yet opened by Taiwan Lottery.
// Freeze re-run trigger 2027-01-01 22:30 Asia/Taipei: verifying/re-executing 21:00 freeze for 2027-01-02 slate within 21:00-23:00 grace window (actual timestamp, no backdating, V2.5 untouched).
// Freeze re-run trigger 2027-01-01 21:07 Asia/Taipei: 21:00 scheduled run missed (last run #1059 at 20:33); re-executing freeze per owner instruction (actual timestamp, no backdating, V2.5 model untouched).
// Freeze re-run trigger 2026-12-28 21:13 Asia/Taipei: 21:00 scheduled run missed; re-executing per owner instruction (actual timestamp, no backdating, model untouched).
import { readFile } from 'node:fs/promises'
import { analyzeMatch, coverProbability, totalProbability, decimalExpectedValue, type TeamFormData, type InjuryData, type TeamMetricsData, type ProbabilityCalibrator } from '../src/model'

const read = async <T>(p:string):Promise<T> => JSON.parse(await readFile(p,'utf8')) as T
const [form,injuries,metrics,backtest,odds] = await Promise.all([
  read<TeamFormData>('public/data/team-form.json'),
  read<InjuryData>('public/data/injuries.json'),
  read<TeamMetricsData>('public/data/team-metrics.json'),
  read<{seasonResults?:{calibrator?:ProbabilityCalibrator|null}[]}>('public/data/backtest.json'),
  read<any>('public/data/odds.json')
])
const calibrator=backtest.seasonResults?.slice().reverse().find(x=>x.calibrator)?.calibrator??null
const taiwanDate=(value:string|Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value))
const taiwanToday=taiwanDate(new Date())
const targetTaiwanDate=process.env.TARGET_TAIWAN_DATE?.trim() || taiwanDate(new Date(new Date(`${taiwanToday}T00:00:00+08:00`).getTime()+24*60*60*1000)).replace(/-/g,'')
const targetIso=`${targetTaiwanDate.slice(0,4)}-${targetTaiwanDate.slice(4,6)}-${targetTaiwanDate.slice(6,8)}`
const targetMidnight=new Date(`${targetIso}T00:00:00+08:00`)
const utcDates=[-1,0,1].map(offset=>new Date(targetMidnight.getTime()+offset*24*60*60*1000).toISOString().slice(0,10).replace(/-/g,''))
const boards=await Promise.all(utcDates.map(async date=>{
 const res=await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${date}`)
 if(!res.ok) throw new Error(`ESPN scoreboard ${date} HTTP ${res.status}`)
 return await res.json() as any
}))
const events=[...new Map(boards.flatMap((board:any)=>board.events??[]).filter((event:any)=>taiwanDate(event.date)===targetIso).map((event:any)=>[String(event.id),event])).values()]
const games=events.map((e:any)=>{
 const teams=e.competitions?.[0]?.competitors??[], h=teams.find((x:any)=>x.homeAway==='home'), a=teams.find((x:any)=>x.homeAway==='away')
 return {id:String(e.id),date:e.date,home:{id:String(h?.team?.id??''),name:h?.team?.name,abbreviation:h?.team?.abbreviation},away:{id:String(a?.team?.id??''),name:a?.team?.name,abbreviation:a?.team?.abbreviation}}
})
const absenceProbability=(status:string)=>{const value=status.toLowerCase();if(/out|inactive|suspended/.test(value))return 1;if(/doubtful/.test(value))return 0.8;if(/questionable|game.time|day.to.day/.test(value))return 0.5;if(/probable/.test(value))return 0.15;return 0}
const replacementGap=(mpg:number|null)=>typeof mpg!=='number'||!Number.isFinite(mpg)||mpg<=0?0.35:0.25+0.20*Math.max(0,Math.min(1,mpg/36))
const majorAbsences=(rows:any[])=>[...new Map(rows.filter(x=>!/g league|two-way|on assignment/i.test(x.detail??'')&&(Number(x.pointsPerGame??0)>=10||Number(x.minutesPerGame??0)>=24)&&absenceProbability(x.status)>=0.5).map(x=>[x.athleteId?String(x.athleteId):String(x.player).trim().toLowerCase(),x])).values()]
const dynamicCap=(rows:any[])=>{const key=majorAbsences(rows);return Math.min(20,10+Math.max(0,key.length-1)*2+(key.some(x=>Number(x.pointsPerGame??0)>=25)?2:0))}
const rawInjuryImpact=(rows:any[])=>rows.filter(x=>!/g league|two-way|on assignment/i.test(x.detail??'')&&typeof x.pointsPerGame==='number'&&x.pointsPerGame>0).reduce((sum,x)=>sum+x.pointsPerGame*absenceProbability(x.status)*replacementGap(x.minutesPerGame??null)*(typeof x.recentFormPresenceWeight==='number'?Math.max(0,Math.min(1,x.recentFormPresenceWeight)):1),0)
const normalizeTeam=(value:string)=>({GS:'GSW',SA:'SAS',NO:'NOP',NY:'NYK',UTAH:'UTA',PHO:'PHX'} as Record<string,string>)[value.toUpperCase()]??value.toUpperCase()
const teamNickname=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]/g,'').split(/(?=[0-9])/)[0]
const output=[]
for(const game of games){
 const report=analyzeMatch(game,form,injuries,calibrator,metrics)
 const normalizeTeamName=(value:string)=>String(value??'').toLowerCase().replace(/[^a-z0-9]/g,'')
 const sameTeamName=(left:string,right:string)=>{const a=normalizeTeamName(left),b=normalizeTeamName(right);return !!a&&!!b&&(a===b||a.includes(b)||b.includes(a))}
 const market=odds.games?.find((g:any)=>sameTeamName(g.home_team,game.home.name)&&sameTeamName(g.away_team,game.away.name))
 const pairs=(market?.bookmakers??[]).flatMap((book:any)=>{
  const rows=book.markets?.filter((m:any)=>m.key==='totals').flatMap((m:any)=>m.outcomes.map((o:any)=>({...o,book:book.title})))??[]
  const grouped=new Map<string,any[]>()
  for(const x of rows){if(typeof x.point!=='number'||!(x.price>1))continue;const k=String(x.point);grouped.set(k,[...(grouped.get(k)??[]),x])}
  return [...grouped.entries()].flatMap(([line,pair])=>{
   const over=pair.find(x=>/over|大/i.test(x.name)),under=pair.find(x=>/under|小/i.test(x.name))
   if(!over||!under)return []
   return [over,under].map(x=>{const isOver=x===over;const p=totalProbability(report.projectedTotal,Number(line),isOver,report.totalStdDev);return {book:book.title,line:Number(line),side:isOver?'大':'小',price:x.price,probability:p,ev:decimalExpectedValue(p,x.price)}})
  })
 })
 const sorted=pairs.sort((a:any,b:any)=>b.ev-a.ev||b.probability-a.probability)
 const marketRows=(key:string)=>(market?.bookmakers??[]).flatMap((book:any)=>(book.markets??[]).filter((m:any)=>m.key===key).flatMap((m:any)=>(m.outcomes??[]).map((o:any)=>({...o,book:book.title}))))
 const moneyline=marketRows('h2h').map((o:any)=>{
  const n=o.name.toLowerCase(),homeName=game.home.name.toLowerCase(),awayName=game.away.name.toLowerCase()
  const isHome=homeName.endsWith(n)||homeName.includes(n)
  const isAway=awayName.endsWith(n)||awayName.includes(n)
  if(!isHome&&!isAway)return null
  const probability=isHome?report.homeWin:report.awayWin
  return {side:o.name,price:o.price,probability,ev:decimalExpectedValue(probability,o.price),book:o.book}
 }).filter(Boolean).sort((a:any,b:any)=>b.ev-a.ev)
 const spreads=marketRows('spreads').map((o:any)=>{
  if(typeof o.point!=='number'||!(o.price>1))return null
  const n=o.name.toLowerCase(),homeName=game.home.name.toLowerCase(),awayName=game.away.name.toLowerCase()
  const isHome=homeName.endsWith(n)||homeName.includes(n)
  const isAway=awayName.endsWith(n)||awayName.includes(n)
  if(!isHome&&!isAway)return null
  const probability=coverProbability(report.projectedMargin,o.point,isHome)
  return {side:o.name,handicap:o.point,price:o.price,probability,ev:decimalExpectedValue(probability,o.price),book:o.book}
 }).filter(Boolean).sort((a:any,b:any)=>b.ev-a.ev)
 const homeInjuryRows=(injuries.players??[]).filter((x:any)=>normalizeTeam(x.team)===normalizeTeam(game.home.abbreviation))
 const awayInjuryRows=(injuries.players??[]).filter((x:any)=>normalizeTeam(x.team)===normalizeTeam(game.away.abbreviation))
 const rawHomeImpact=rawInjuryImpact(homeInjuryRows),rawAwayImpact=rawInjuryImpact(awayInjuryRows)
 const capScenario=(homeCap:number,awayCap:number)=>{const homeScore=report.projectedHome-(Math.min(homeCap,rawHomeImpact)-report.homeInjuryImpact),awayScore=report.projectedAway-(Math.min(awayCap,rawAwayImpact)-report.awayInjuryImpact);return {away:Number(awayScore.toFixed(1)),home:Number(homeScore.toFixed(1)),margin:Number((homeScore-awayScore).toFixed(1)),total:Number((homeScore+awayScore).toFixed(1))}}
 const homeForm=form.teams[game.home.id],awayForm=form.teams[game.away.id]
 output.push({
  matchup:`${game.away.abbreviation}@${game.home.abbreviation}`,available:report.available,confidence:report.confidence,injuryRisk:report.injuryRisk,
  homeLast10:{n:homeForm?.last10?.length,ppg:report.homePpg,opp:report.homeOppPpg,record:report.homeRecord},
  awayLast10:{n:awayForm?.last10?.length,ppg:report.awayPpg,opp:report.awayOppPpg,record:report.awayRecord},
  predictedScore:{away:Number(report.projectedAway.toFixed(1)),home:Number(report.projectedHome.toFixed(1))},
  projectedTotal:Number(report.projectedTotal.toFixed(2)),lineAndPicks:sorted.map((x:any)=>({...x,probability:Number((x.probability*100).toFixed(1)),ev:Number((x.ev*100).toFixed(1))})),
  selected:sorted[0]?{side:sorted[0].side,line:sorted[0].line,book:sorted[0].book,probability:Number((sorted[0].probability*100).toFixed(1)),ev:Number((sorted[0].ev*100).toFixed(1))}:null,
  otherMarkets:{
   moneyline:moneyline.slice(0,2).map((x:any)=>({...x,probability:Number((x.probability*100).toFixed(1)),ev:Number((x.ev*100).toFixed(1))})),
   spread:spreads.slice(0,2).map((x:any)=>({...x,probability:Number((x.probability*100).toFixed(1)),ev:Number((x.ev*100).toFixed(1))}))
  },
  totalTrend:report.totalTrend===null?null:Number(report.totalTrend.toFixed(2)),stdDev:Number(report.totalStdDev.toFixed(2)),paceAdj:Number(report.paceAdjustment.toFixed(2)),
  injuryImpact:{
   home:Number(report.homeInjuryImpact.toFixed(2)),away:Number(report.awayInjuryImpact.toFixed(2)),rawHome:Number(rawHomeImpact.toFixed(2)),rawAway:Number(rawAwayImpact.toFixed(2)),dynamicCap:{home:dynamicCap(homeInjuryRows),away:dynamicCap(awayInjuryRows),homeMajorAbsences:majorAbsences(homeInjuryRows).length,awayMajorAbsences:majorAbsences(awayInjuryRows).length},capSensitivity:{cap10:capScenario(10,10),dynamic:capScenario(dynamicCap(homeInjuryRows),dynamicCap(awayInjuryRows)),cap15:capScenario(15,15),cap20:capScenario(20,20)},
   homePlayers:homeInjuryRows.map((x:any)=>({player:x.player,status:x.status,ppg:x.pointsPerGame??null,mpg:x.minutesPerGame??null,detail:x.detail??'',athleteId:x.athleteId??null,recentFormPresenceWeight:x.recentFormPresenceWeight??null,recentTeamGamesPlayed:x.recentTeamGamesPlayed??null,recentTeamGamesSample:x.recentTeamGamesSample??null})),
   awayPlayers:awayInjuryRows.map((x:any)=>({player:x.player,status:x.status,ppg:x.pointsPerGame??null,mpg:x.minutesPerGame??null,detail:x.detail??'',athleteId:x.athleteId??null}))
  }
 })
}
// Public repository Actions logs must never expose per-game member predictions or odds.
const auditSummary={
 date:`${targetTaiwanDate} Taiwan`,
 oddsSource:odds.source,
 formUpdatedAt:form.updatedAt,
 injuriesUpdatedAt:injuries.updatedAt,
 injurySource:injuries.source,
 teamMetricsUpdatedAt:metrics.updatedAt,
 teamsWithValidPace:Object.values(metrics.teams??{}).filter((x:any)=>!x.stale&&typeof x.pace==='number'&&x.pace>=80&&x.pace<=110).length,
 games:output.length,
 modelAvailable:output.filter((x:any)=>x.available).length,
 pairedTotals:output.filter((x:any)=>(x.lineAndPicks?.length??0)>=2).length,
 pairedSpreads:output.filter((x:any)=>(x.otherMarkets?.spread?.length??0)>=2).length,
 pairedMoneylines:output.filter((x:any)=>(x.otherMarkets?.moneyline?.length??0)>=2).length
}
console.log('NBA_EDGE_TOTALS_AUDIT_HEALTH '+JSON.stringify(auditSummary))

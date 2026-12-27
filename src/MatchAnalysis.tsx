import { useMemo } from 'react'
import { Activity, ArrowDownRight, ArrowUpRight, CircleAlert, ShieldCheck } from 'lucide-react'
import type { Game, OddsRecord, OddsSnapshot } from './lib'
import PlayerInjuryRow from './PlayerInjuryRow'
import AdminPredictionEditor from './AdminPredictionEditor'
import type { PredictionRecord } from './predictionLedger'
import { analyzeMatch, coverProbability, totalProbability, decimalImpliedProbability, decimalExpectedValue, type TeamFormData, type InjuryData, type RosterData, type TeamMetricsData, type ProbabilityCalibrator, type MarketErrorCalibration } from './model'

function marketSnapshotLabel(market:'moneyline'|'spread'|'total',value:Record<string,unknown>|undefined,game:Game){
 if(!value)return '未設定方向'
 if(market==='moneyline'){
  const p=typeof value.homeWin==='number'?value.homeWin:null
  if(p===null)return '勝負方向未設定'
  return `${p>=0.5?game.home.displayName:game.away.displayName} 勝（主勝 ${(p*100).toFixed(1)}%／客勝 ${((1-p)*100).toFixed(1)}%）`
 }
 const key=market==='spread'?'spreadPick':'totalPick'
 const pick=value[key] as {side?:string;teamSide?:string;line?:number;price?:number;probability?:number;ev?:number}|null|undefined
 if(!pick)return '未設定方向／盤口'
 const side=market==='total'?(pick.side==='over'?'大分':pick.side==='under'?'小分':pick.side??'方向未明'):(pick.side??(pick.teamSide==='home'?game.home.displayName:pick.teamSide==='away'?game.away.displayName:'隊伍未明'))
 const line=typeof pick.line==='number'?` ${pick.line>0&&market==='spread'?'+':''}${pick.line}`:''
 const probability=typeof pick.probability==='number'?`｜機率 ${(pick.probability*100).toFixed(1)}%`:''
 const price=typeof pick.price==='number'?`｜賠率 ${pick.price.toFixed(2)}`:''
 const ev=typeof pick.ev==='number'?`｜EV ${(pick.ev*100).toFixed(1)}%`:''
 return side+line+probability+price+ev
}
function sameValue(a:unknown,b:unknown){return JSON.stringify(a??null)===JSON.stringify(b??null)}
function teamNameMatches(value:string,team:{name:string;displayName:string;abbreviation:string}){
 const normalize=(text:string)=>text.toLowerCase().replace(/[^a-z0-9]/g,'')
 const candidate=normalize(value)
 const aliases=[team.name,team.displayName,team.abbreviation,team.name.split(' ').slice(-1)[0],team.displayName.split(' ').slice(-1)[0]].map(normalize).filter(x=>x.length>=3)
 return !!candidate&&aliases.some(alias=>candidate===alias||candidate.includes(alias)||alias.includes(candidate))
}
export default function MatchAnalysis({game,odds,oddsHistory,teamForm,injuryData,rosterData,teamMetrics,calibrator,marketErrorCalibration,marketBacktest,savedPrediction,isAdmin=false,onBack,onPredictionSaved}:{game:Game;odds:OddsRecord|null;oddsHistory:OddsSnapshot[];teamForm:TeamFormData|null;injuryData:InjuryData|null;rosterData:RosterData|null;teamMetrics:TeamMetricsData|null;calibrator:ProbabilityCalibrator|null;marketErrorCalibration?:MarketErrorCalibration|null;marketBacktest?:Partial<Record<'h2h'|'spreads'|'totals',{decided:number;sampleSize:number;hitRate:number|null;roi:number|null}>>|null;savedPrediction?:PredictionRecord;isAdmin?:boolean;onBack:()=>void;onPredictionSaved?:(record:PredictionRecord)=>void}){
 const market=useMemo(()=>{if(!odds?.source?.toLowerCase().includes('taiwan sports lottery'))return [];const normalize=(value:string)=>value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g,'');const matches=(source:string,targets:string[])=>{const a=normalize(source);return targets.map(normalize).filter(x=>x.length>=2).some(x=>a===x)};const candidates=odds.games.filter(x=>matches(x.home_team,[game.home.name,game.home.displayName,game.home.abbreviation])&&matches(x.away_team,[game.away.name,game.away.displayName,game.away.abbreviation])&&Number.isFinite(Date.parse(x.commence_time))&&Math.abs(Date.parse(x.commence_time)-Date.parse(game.date))<12*60*60*1000);const matched=candidates.length===1?candidates[0]:undefined;return (matched?.bookmakers??[]).filter(book=>book.title.includes('玩運彩「運彩盤」欄位')||book.title.includes('國際盤（使用者提供）'))},[odds,game])
 const gameSnapshots=(oddsHistory??[]).filter(x=>x.gameId===game.id).sort((a,b)=>new Date(a.capturedAt).getTime()-new Date(b.capturedAt).getTime())
 const latestSnapshot=gameSnapshots[gameSnapshots.length-1]
 const previousSnapshot=gameSnapshots.length>1?gameSnapshots[gameSnapshots.length-2]:null
 const snapshotMarkets=(snapshot:OddsSnapshot|null|undefined)=>new Map((snapshot?.bookmakers??[]).flatMap(book=>book.markets.flatMap(market=>market.outcomes.map(outcome=>[`${market.key}|${outcome.name}`,{market:market.key,name:outcome.name,point:outcome.point,price:outcome.price,book:book.title} ] as const))))
 const latestMarketMap=snapshotMarkets(latestSnapshot)
 const previousMarketMap=snapshotMarkets(previousSnapshot)
 const oddsMovements=[...latestMarketMap.entries()].map(([key,current])=>({key,...current,previous:previousMarketMap.get(key)??null})).filter(x=>x.previous&&(x.price!==x.previous.price||x.point!==x.previous.point))
 const spread=market.flatMap(b=>b.markets.filter(m=>m.key==='spreads').flatMap(m=>m.outcomes.map(o=>({book:b.title,...o}))))
 const totals=market.flatMap(b=>b.markets.filter(m=>m.key==='totals').flatMap(m=>m.outcomes.map(o=>({book:b.title,...o}))))
 const moneyline=market.flatMap(b=>b.markets.filter(m=>m.key==='h2h').flatMap(m=>m.outcomes.map(o=>({book:b.title,...o}))))
 const calculatedReport=analyzeMatch(game,teamForm,injuryData,calibrator,teamMetrics)
 const hasFrozenMemberPrediction=!isAdmin&&!!savedPrediction&&savedPrediction.stage==='official'
 // Members see the full analysis, while forecast values stay tied to the saved pregame snapshot.
 const frozenAnalysisSnapshot=(savedPrediction?.finalSnapshot??{}) as Record<string,unknown>
 const frozenAnalysisUsable=hasFrozenMemberPrediction&&frozenAnalysisSnapshot.analysisDataVerified===true&&
  Number.isFinite(savedPrediction?.projectedMargin)&&Number.isFinite(savedPrediction?.projectedTotal)
 const report=hasFrozenMemberPrediction?{
  ...calculatedReport,
  // An official, verified V2.5 snapshot remains a valid model input even if
  // today's supporting datasets are temporarily unavailable. This restores
  // missing market directions without changing the frozen member pick.
  available:calculatedReport.available||frozenAnalysisUsable,
  reason:frozenAnalysisUsable?undefined:calculatedReport.reason,
  confidence:['低','中','高'].includes(String(frozenAnalysisSnapshot.confidence))?frozenAnalysisSnapshot.confidence as '低'|'中'|'高':calculatedReport.confidence,
  injuryRisk:['待確認','偏高','中等','低'].includes(String(frozenAnalysisSnapshot.injuryRisk))?frozenAnalysisSnapshot.injuryRisk as '待確認'|'偏高'|'中等'|'低':calculatedReport.injuryRisk,
  homeWin:savedPrediction!.homeWin,awayWin:savedPrediction!.awayWin,
  projectedMargin:savedPrediction!.projectedMargin,projectedTotal:savedPrediction!.projectedTotal,
  projectedHome:(savedPrediction!.projectedTotal+savedPrediction!.projectedMargin)/2,
  projectedAway:(savedPrediction!.projectedTotal-savedPrediction!.projectedMargin)/2
 }:calculatedReport
 const homeInj=report.homeInjuries,awayInj=report.awayInjuries
 const normalizeTeam=(value:string)=>({GS:'GSW',SA:'SAS',NO:'NOP',NY:'NYK',UTAH:'UTA',PHO:'PHX'} as Record<string,string>)[value.toUpperCase()]??value.toUpperCase()
 const homeMetrics=teamMetrics?.teams?.[normalizeTeam(game.home.abbreviation)],awayMetrics=teamMetrics?.teams?.[normalizeTeam(game.away.abbreviation)]
 const resolveForm=(id:string,abbr:string)=>teamForm?.teams?.[String(id)]??Object.values(teamForm?.teams??{}).find(row=>row.abbreviation?.toUpperCase()===normalizeTeam(abbr))
 const homeRecentCount=resolveForm(game.home.id,game.home.abbreviation)?.last10?.length??0
 const awayRecentCount=resolveForm(game.away.id,game.away.abbreviation)?.last10?.length??0
 const homeEfficiencyReady=!!homeMetrics&&!homeMetrics.stale&&Number.isFinite(homeMetrics.offensiveRating)&&Number.isFinite(homeMetrics.defensiveRating)
 const awayEfficiencyReady=!!awayMetrics&&!awayMetrics.stale&&Number.isFinite(awayMetrics.offensiveRating)&&Number.isFinite(awayMetrics.defensiveRating)
 const homeModelLine=report.available?-report.projectedMargin:null
 const rotationSummary=(team:string)=>{
  const roster=rosterData?.teams?.[team]??[]
  const teamInjuries=(injuryData?.players??[]).filter(x=>x.team===team)
  const groups:{[key:string]:string}={PG:'後衛',SG:'後衛',G:'後衛',SF:'鋒線',PF:'鋒線',F:'鋒線',C:'中鋒'}
  const counts=new Map<string,{total:number;notListed:number;out:number;doubtful:number;questionable:number;probable:number;otherListed:number}>()
  roster.forEach(p=>{
   const group=groups[(p.position||'').toUpperCase()]||'其他'
   if(group==='其他')return
   const item=counts.get(group)||{total:0,notListed:0,out:0,doubtful:0,questionable:0,probable:0,otherListed:0}
   item.total++
   const injury=teamInjuries.find(x=>(Boolean(x.athleteId)&&p.athleteId===x.athleteId)||p.player.trim().toLowerCase()===x.player.trim().toLowerCase())
   if(!injury)item.notListed++
   else if(/out|inactive|suspended/i.test(injury.status))item.out++
   else if(/doubtful/i.test(injury.status))item.doubtful++
   else if(/questionable|day.to.day|game.time/i.test(injury.status))item.questionable++
   else if(/probable/i.test(injury.status))item.probable++
   else item.otherListed++
   counts.set(group,item)
  })
  const matchedInjuries=teamInjuries.filter(x=>roster.some(p=>(Boolean(x.athleteId)&&p.athleteId===x.athleteId)||p.player.trim().toLowerCase()===x.player.trim().toLowerCase()))
  const matched=matchedInjuries.length
  const statuses={out:matchedInjuries.filter(x=>/out|inactive|suspended/i.test(x.status)).length,doubtful:matchedInjuries.filter(x=>/doubtful/i.test(x.status)).length,questionable:matchedInjuries.filter(x=>/questionable|day.to.day|game.time/i.test(x.status)).length,probable:matchedInjuries.filter(x=>/probable/i.test(x.status)).length}
  return {total:roster.length,matched,unmatched:Math.max(0,teamInjuries.length-matched),statuses,groups:[...counts.entries()].map(([name,value])=>({name,...value}))}
 }
 const homeRotation=rotationSummary(game.home.abbreviation),awayRotation=rotationSummary(game.away.abbreviation)
 const hf=teamForm?.teams?.[String(game.home.id)]?.last10??[],af=teamForm?.teams?.[String(game.away.id)]?.last10??[]
 const injuryUpdated=injuryData?.updatedAt?new Date(injuryData.updatedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'}):'尚無資料'
 const homeSpread=spread.filter(x=>x.point!==undefined).map(x=>({...x,isHome:teamNameMatches(x.name,game.home)})).filter(x=>x.isHome||teamNameMatches(x.name,game.away))
 const hasOfficialFrozenMemberPrediction=!isAdmin&&!!savedPrediction&&savedPrediction.stage==='official'
 const marketPicks=useMemo(()=>{
  // Keep each existing official market pick immutable. If an official row is
  // incomplete (for example, only moneyline was frozen), calculate only the
  // missing spread/total display direction from the same V2.5 report + market
  // quotes used by the live analysis. Never copy the member unique pick into
  // another market, and never replace a market that already has a frozen pick.
  const frozenSpread=hasOfficialFrozenMemberPrediction&&savedPrediction
   ? (savedPrediction.finalSnapshot?.spreadPick as PredictionRecord['spreadPick']|undefined)??(savedPrediction.finalSnapshot?.spreadLean as PredictionRecord['spreadLean']|undefined)??savedPrediction.spreadPick??savedPrediction.spreadLean??(savedPrediction.openingSnapshot?.spreadLean as PredictionRecord['spreadLean']|undefined)??(savedPrediction.openingSnapshot?.spreadPick as PredictionRecord['spreadPick']|undefined)??null : null
  const frozenTotal=hasOfficialFrozenMemberPrediction&&savedPrediction
   ? (savedPrediction.finalSnapshot?.totalPick as PredictionRecord['totalPick']|undefined)??(savedPrediction.finalSnapshot?.totalLean as PredictionRecord['totalLean']|undefined)??savedPrediction.totalPick??savedPrediction.totalLean??(savedPrediction.openingSnapshot?.totalLean as PredictionRecord['totalLean']|undefined)??(savedPrediction.openingSnapshot?.totalPick as PredictionRecord['totalPick']|undefined)??null : null
  const frozenSpreadView=frozenSpread?{...frozenSpread,label:`${frozenSpread.side} ${frozenSpread.line>0?'+':''}${frozenSpread.line}`,qualified:!!savedPrediction?.spreadPick}:null
  const frozenTotalView=frozenTotal?{...frozenTotal,label:`${frozenTotal.side==='over'?'大分':'小分'} ${frozenTotal.line}`,qualified:!!savedPrediction?.totalPick}:null
  if(!report.available)return {
   spread:frozenSpreadView,total:frozenTotalView,blocked:!frozenSpreadView&&!frozenTotalView,
   spreadGrade:frozenSpreadView?.qualified?'推薦資格通過':'觀察方向（未達推薦門檻）',
   totalGrade:frozenTotalView?.qualified?'推薦資格通過':'觀察方向（未達推薦門檻）'
  }
  const spreadGroups=new Map<string,typeof homeSpread>()
   homeSpread.filter(x=>typeof x.point==='number'&&Number.isFinite(x.price)&&x.price>1).forEach(x=>{
    const key=String(x.book)+'|'+String(Math.abs(x.point!))
    const list=spreadGroups.get(key)??[]
    list.push(x);spreadGroups.set(key,list)
   })
   const spreadCandidates=[...spreadGroups.values()].flatMap(pair=>{
    const home=pair.find(x=>x.isHome)
    const away=pair.find(x=>!x.isHome)
    if(!home||!away)return []
    return [home,away].map(x=>{
     const probability=coverProbability(report.projectedMargin,x.point!,x.isHome,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginStdDev:11.8,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginMean:0)
     return {...x,probability,ev:decimalExpectedValue(probability,x.price),label:x.name+' '+(x.point!>0?'+':'')+x.point}
    })
   })
  // Require both sides at the same line from the same bookmaker before
  // selecting a totals direction; incomplete one-sided quotes are excluded.
  const totalGroups=new Map<string,any[]>()
  totals.filter(x=>typeof x.point==='number'&&Number.isFinite(x.price)&&x.price>1).forEach(x=>{
   const key=String(x.book)+'|'+String(x.point)
   const list=totalGroups.get(key)??[]
   list.push(x);totalGroups.set(key,list)
  })
  const totalCandidates=[...totalGroups.values()].flatMap(pair=>{
   const over=pair.find(x=>/over|大/i.test(String(x.name)))
   const under=pair.find(x=>/under|小/i.test(String(x.name)))
   if(!over||!under)return []
   return [over,under].map(x=>{
    const isOver=x===over
    const probability=totalProbability(report.projectedTotal,x.point,isOver,marketErrorCalibration?.totalsValidated?marketErrorCalibration.totalStdDev:report.totalStdDev,marketErrorCalibration?.totalsValidated?marketErrorCalibration.totalMean:0)
    return {...x,probability,ev:decimalExpectedValue(probability,x.price),label:(isOver?'大分':'小分')+' '+x.point}
   })
  })
  const choose=(items:any[],marketType:'spread'|'total')=>{
   const candidate=items.filter(x=>Number.isFinite(x.ev)&&Number.isFinite(x.probability)).sort((a,b)=>b.ev-a.ev||b.probability-a.probability)[0]??null
   if(!candidate)return null
   // Do not promote spread/total probabilities until the independent prior-season residual calibration passes its temporal holdout.
   const calibrationReady=marketType==='spread'?marketErrorCalibration?.spreadValidated===true:marketErrorCalibration?.totalsValidated===true
   const recommendationReady=marketType==='spread'?marketErrorCalibration?.spreadRecommendationReady===true:marketErrorCalibration?.totalsRecommendationReady===true
   const qualified=recommendationReady&&candidate.ev>=0.025&&candidate.probability>=0.54&&report.confidence!=='低'&&report.injuryRisk!=='偏高'&&report.injuryRisk!=='待確認'
   return {...candidate,qualified,calibrationReady,recommendationReady}
  }
  const calculatedSpread=choose(spreadCandidates,'spread'),calculatedTotal=choose(totalCandidates,'total')
  // A present official market value always wins; calculation is a fallback
  // only for the specific market whose frozen value is absent.
  const spread=frozenSpreadView??calculatedSpread
  const total=frozenTotalView??calculatedTotal
  const spreadBacktestCount=marketBacktest?.spreads?.decided??0
  const totalBacktestCount=marketBacktest?.totals?.decided??0
  const grade=(pick:any,count:number)=>{if(!pick)return '無完整配對盤口';const strong=pick.ev>=0.08&&pick.probability>=0.60&&report.confidence==='高'&&report.injuryRisk==='低';const risks:string[]=[];if(pick.ev<0.025)risks.push('EV偏低');if(pick.probability<0.54)risks.push('模型機率偏低');if(report.confidence==='低')risks.push('信心偏低');if(report.injuryRisk==='偏高')risks.push('傷兵風險偏高');if(report.injuryRisk==='待確認')risks.push('傷兵狀態待確認');if(!pick.calibrationReady)risks.push('市場機率尚未通過跨季校準');if(!pick.recommendationReady)risks.push('市場實績樣本／ROI 尚未達正式推薦門檻');const label='推薦資格｜'+(pick.qualified?'通過':'未通過；保留模型方向')+'｜信心'+(strong?'較強':'一般')+(risks.length?'（'+risks.join('、')+'）':'');return count<30?label+'（歷史回測 '+count+' 場，樣本持續累積）':label}
  return {spread,total,spreadGrade:grade(spread,spreadBacktestCount),totalGrade:grade(total,totalBacktestCount),blocked:false}
 },[report,homeSpread,totals,marketBacktest,marketErrorCalibration,hasOfficialFrozenMemberPrediction,savedPrediction])
 const preliminaryMoneyline=useMemo(()=>{
  if(!report.available)return null
  const candidates=moneyline.flatMap(x=>{
   const isHome=teamNameMatches(x.name,game.home)
   const isAway=teamNameMatches(x.name,game.away)
   if(isHome===isAway)return []
   const probability=isHome?report.homeWin:report.awayWin
   return [{...x,teamSide:isHome?'home' as const:'away' as const,probability,ev:decimalExpectedValue(probability,x.price)}]
  }).filter(x=>Number.isFinite(x.ev)&&Number.isFinite(x.probability))
  return candidates.sort((a,b)=>b.ev-a.ev||b.probability-a.probability)[0]??null
 },[report,moneyline,game])
 const singleRecommendation=useMemo(()=>{
  const candidates:any[]=[]
  const add=(marketName:string,label:string,probability:number|undefined,ev:number|undefined,result?:string)=>{if(typeof probability==='number'&&probability>=0.54&&typeof ev==='number'&&ev>=0.025)candidates.push({market:marketName,label,probability,ev,result})}
  if(hasFrozenMemberPrediction&&savedPrediction){
   const ml=savedPrediction.moneylinePick
   if(ml){const p=ml.probability??(ml.teamSide==='home'?savedPrediction.homeWin:ml.teamSide==='away'?savedPrediction.awayWin:undefined);const ev=ml.ev??(p!==undefined&&ml.price!==undefined?decimalExpectedValue(p,ml.price):undefined);add('不讓分',ml.side+' 勝',p,ev,ml.result)}
   const sp=savedPrediction.spreadPick
   if(sp)add('讓分',sp.side+' '+(sp.line>0?'+':'')+sp.line,sp.probability,sp.ev,sp.result)
   const tt=savedPrediction.totalPick
   if(tt)add('大小分',(tt.side==='over'?'大':'小')+' '+tt.line,tt.probability,tt.ev,tt.result)
  }else if(report.available&&report.confidence!=='低'&&report.injuryRisk!=='偏高'&&report.injuryRisk!=='待確認'){
   if(marketErrorCalibration?.moneylineRecommendationReady)moneyline.forEach(x=>{const home=teamNameMatches(x.name,game.home);const away=teamNameMatches(x.name,game.away);const p=home?report.homeWin:away?report.awayWin:undefined;if(p!==undefined)add('不讓分',x.name+' 勝',p,decimalExpectedValue(p,x.price))})
   if(marketPicks.spread?.qualified)add('讓分',marketPicks.spread.label,marketPicks.spread.probability,marketPicks.spread.ev)
   if(marketPicks.total?.qualified)add('大小分',marketPicks.total.label,marketPicks.total.probability,marketPicks.total.ev)
  }
  return candidates.sort((a,b)=>b.ev-a.ev||b.probability-a.probability)[0]??null
 },[hasFrozenMemberPrediction,savedPrediction,report,moneyline,game,marketPicks,marketErrorCalibration])
 const archivedSpreadPick=savedPrediction?.spreadPick??savedPrediction?.spreadLean
 const archivedTotalPick=savedPrediction?.totalPick??savedPrediction?.totalLean
 return <div className="analysis-detail"><button className="back-btn" onClick={onBack}>← 返回賽事列表</button>
 <div className="matchup-head"><div><span>{game.detail||'賽前資料'}</span><h3>{game.away.displayName} <em>@</em> {game.home.displayName}</h3><small>{new Date(game.date).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})}（台灣時間）</small></div></div>
 {isAdmin && <AdminPredictionEditor game={game} report={report} savedPrediction={savedPrediction} onSaved={record=>onPredictionSaved?.(record)}/>}
 {isAdmin && savedPrediction && <section className="analysis-panel"><div className="panel-title"><Activity size={17}/> 管理員專用｜完整分析變更紀錄</div><p className="method-note">只呈現實際變動的市場方向與盤口；不讓分、讓分、大小分分開比對。每筆保留台灣時間、變更前後與原始原因；方向未變但機率、賠率或盤口改變，也會列出。正式封存快照不會因這裡的補充分析而覆寫。</p>{(savedPrediction.analysisChangeHistory??[]).slice().reverse().map((change,index)=>{const from=change.from??{};const to=change.to??{};const markets=[{key:'moneyline' as const,label:'不讓分'},{key:'spread' as const,label:'讓分'},{key:'total' as const,label:'大小分'}];const changed=markets.filter(m=>m.key==='moneyline'?!sameValue(from.homeWin,to.homeWin)||!sameValue(from.awayWin,to.awayWin):!sameValue(from[m.key==='spread'?'spreadPick':'totalPick'],to[m.key==='spread'?'spreadPick':'totalPick']));return <div key={change.at+'-'+index} className="history-entry"><b>{new Date(change.at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})}</b><p>{change.reason}</p>{changed.length?changed.map(m=><div className="odds-line" key={m.key}><span>{m.label}｜{marketSnapshotLabel(m.key,from,game)} → {marketSnapshotLabel(m.key,to,game)}</span><b>方向／數值變更</b></div>):<p>本次沒有三個市場的方向、盤口、機率或賠率變動；其他分析欄位可能有更新。</p>}<details><summary>查看比分、勝率及全部欄位差異</summary><pre>{JSON.stringify({changedFields:change.changedFields,from,to},null,2)}</pre></details></div>})}{!(savedPrediction.analysisChangeHistory?.length)&&<span>目前沒有可顯示的變更紀錄。</span>}</section>}
 {isAdmin && savedPrediction && <section className="analysis-panel archived-pregame-panel"><div className="panel-title"><ShieldCheck size={17}/> 已保存的賽前分析｜不可覆寫快照</div><div className="form-compare"><div><b>獨贏預測</b><strong>{(savedPrediction.homeWin>=0.5?game.home.displayName:game.away.displayName)} 勝</strong><span>勝率 {(Math.max(savedPrediction.homeWin,savedPrediction.awayWin)*100).toFixed(1)}%</span></div><div><b>賽前預測比分</b><strong>{((savedPrediction.projectedTotal-savedPrediction.projectedMargin)/2).toFixed(0)} : {((savedPrediction.projectedTotal+savedPrediction.projectedMargin)/2).toFixed(0)}</strong><span>客隊 : 主隊 · 預測總分 {savedPrediction.projectedTotal.toFixed(1)}</span></div></div><div className="form-compare"><div><b>讓分封存方向</b>{archivedSpreadPick?<><strong>{archivedSpreadPick.side} {archivedSpreadPick.line>0?'+':''}{archivedSpreadPick.line}</strong>{archivedSpreadPick.probability!==undefined&&archivedSpreadPick.price!==undefined?<span>過盤率 {(archivedSpreadPick.probability*100).toFixed(1)}% · 賠率 {archivedSpreadPick.price.toFixed(2)}</span>:<span>已保存模型方向；盤口機率資料不足</span>}<span>{savedPrediction.spreadPick?'推薦資格：通過':'推薦資格：未通過，僅保留模型方向'}</span></>:<span>無賽前讓分盤口紀錄</span>}</div><div><b>大小分封存方向</b>{archivedTotalPick?<><strong>{archivedTotalPick.side==='over'?'大':'小'} {archivedTotalPick.line}</strong><span>{archivedTotalPick.probability!==undefined&&archivedTotalPick.price!==undefined?<span>模型機率 {(archivedTotalPick.probability*100).toFixed(1)}% · 賠率 {archivedTotalPick.price.toFixed(2)}</span>:<span>已保存模型方向；盤口機率資料不足</span>}</span><span>{savedPrediction.totalPick?'推薦資格：通過':'推薦資格：未通過，僅保留模型方向'}</span></>:<span>無賽前大小分盤口紀錄</span>}</div></div><p className="method-note">封存時間：{new Date(savedPrediction.finalizedAt??savedPrediction.lockedAt??savedPrediction.capturedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})}｜狀態：{savedPrediction.stage==='official'?'正式封存':'賽前初估紀錄'}。下方為目前同步的補充分析，不會取代這份賽前快照。</p></section>}
 {isAdmin && savedPrediction?.adminRationale && <section className="analysis-panel admin-rationale-member"><div className="panel-title">本場方向判讀理由</div><p>{savedPrediction.adminRationale.winner.summary}</p>{savedPrediction.adminRationale.winner.factors.map((x,index)=><p key={'w'+index}>・{x}</p>)}{savedPrediction.adminRationale.winner.risks.map((x,index)=><p key={'r'+index} className="method-note">風險提醒：{x}</p>)}<p><b>讓分：</b>{savedPrediction.adminRationale.spread.summary}</p>{savedPrediction.adminRationale.spread.factors.map((x,index)=><p key={'s'+index}>・{x}</p>)}<p><b>大小分：</b>{savedPrediction.adminRationale.total.summary}</p>{savedPrediction.adminRationale.total.factors.map((x,index)=><p key={'t'+index}>・{x}</p>)}<p className="method-note">{savedPrediction.adminRationale.method}</p></section>}
 <section className="model-overview"><div className="model-section-head"><div><span className="eyebrow">INDEPENDENT MODEL · ODDS BLIND</span><h3>比賽模型分析</h3></div><span className="model-confidence">信心等級：{report.confidence}</span></div>
 {report.available?<>{isAdmin && <div className="win-prob-grid"><div className="win-prob-card"><div className="win-team"><span>{game.home.abbreviation} 主場</span><b>{(report.homeWin*100).toFixed(1)}%</b></div><div className="prob-track"><i style={{width:(report.homeWin*100)+'%'}}/></div><small>主隊獨立勝率 · 跨季校準後</small></div><div className="win-prob-card"><div className="win-team"><span>{game.away.abbreviation} 客場</span><b>{(report.awayWin*100).toFixed(1)}%</b></div><div className="prob-track away"><i style={{width:(report.awayWin*100)+'%'}}/></div><small>客隊獨立勝率 · 跨季校準後</small></div></div>}<div className="projection-grid"><div><small>預測比分</small><b>{report.projectedAway.toFixed(0)} : {report.projectedHome.toFixed(0)}</b></div><div><small>預測分差（主隊）</small><b>{report.projectedMargin>0?'+':''}{report.projectedMargin.toFixed(1)}</b></div><div><small>預測總分</small><b>{report.projectedTotal.toFixed(1)}</b></div><div><small>模型樣本</small><b>{report.reason?.startsWith('近期樣本不足')?'本季效率備援 · '+report.sample+' 場':'近 '+report.sample+' 場'}</b></div><div><small>Elo 評級（主／客）</small><b>{report.homeEloRating===null?'—':report.homeEloRating.toFixed(0)}／{report.awayEloRating===null?'—':report.awayEloRating.toFixed(0)}</b></div><div><small>休息天數（主／客）</small><b>{report.homeRestDays??'—'}／{report.awayRestDays??'—'} 天</b></div></div><div className="form-factor-strip"><span>大小分獨立參考：近況總分趨勢 {report.totalTrend===null?'—':report.totalTrend.toFixed(1)}</span><span>節奏修正 Pace：{report.paceAdjustment>0?'+':''}{report.paceAdjustment.toFixed(1)} 分{report.paceAdjustment===0?'（目前未取得雙方有效 Pace）':''}</span><span>總分波動估計：±{report.totalStdDev.toFixed(1)} 分</span><span>總分預測採攻防得分基準 75%＋兩隊近期比賽總分環境 25%，再加可用 Pace 修正</span></div>{report.reason&&<div className="method-note">{report.reason}</div>}<div className="form-factor-strip"><span>近 72 小時出賽：{game.home.abbreviation} {report.homeGamesLast3Days} 場 ／ {game.away.abbreviation} {report.awayGamesLast3Days} 場</span><span>近 5 天出賽：{game.home.abbreviation} {report.homeGamesLast5Days} 場 ／ {game.away.abbreviation} {report.awayGamesLast5Days} 場</span><span>近 7 天出賽：{game.home.abbreviation} {report.homeGamesLast7Days} 場 ／ {game.away.abbreviation} {report.awayGamesLast7Days} 場</span><span>連續客場場次：{game.home.abbreviation} {report.homeRoadStreak} 場 ／ {game.away.abbreviation} {report.awayRoadStreak} 場</span></div><div className="form-factor-strip"><span>近5場走勢：{game.home.abbreviation} {report.homeLast5} ／ {game.away.abbreviation} {report.awayLast5}</span><span>近10場淨勝分：{report.homeNet>0?'+':''}{report.homeNet.toFixed(1)} ／ {report.awayNet>0?'+':''}{report.awayNet.toFixed(1)}</span><span>背靠背：{game.home.abbreviation} {report.homeBackToBack?'是':'否'} · {game.away.abbreviation} {report.awayBackToBack?'是':'否'}</span><span>傷兵風險：{report.injuryRisk==='待確認'?'資料待確認':report.injuryRisk==='偏高'?'偏高':report.injuryRisk==='中等'?'中等':'低'}</span><span>賽程強度（對手近況淨分）：{report.homeSOS===null||report.awaySOS===null?'樣本不足':report.homeSOS.toFixed(1)+' ／ '+report.awaySOS.toFixed(1)}</span></div><div className="injury-impact-strip"><b>傷兵量化修正（估算失分）</b><span>{game.home.abbreviation} 主隊：-{report.homeInjuryImpact.toFixed(1)} 分（{report.homeImpactPlayers} 位有場均數據球員；上限 {report.homeInjuryCap} 分）</span><span>{game.away.abbreviation} 客隊：-{report.awayInjuryImpact.toFixed(1)} 分（{report.awayImpactPlayers} 位有場均數據球員；上限 {report.awayInjuryCap} 分）</span><small>依球員場均得分、上場時間與狀態估算未被替補補上的產出；替補缺口係數依場均上場時間約 25%–45%，缺少上場時間時採 35% 保守值；傷兵修正上限依主要缺陣人數動態調整，基礎 10 分、最多 20 分；同一球員去重，G League、雙向合約及下放球員排除。近期已缺陣且已反映在球隊近況的部分，另依近期實際出賽比例折減。未取得場均得分者不計入，並非代表沒有影響。</small></div><p className="model-explain">勝負模型採近期攻防分差75%與本季Elo評級分差25%融合（雙方Elo資料有效時），並考慮主場、休息天數、背靠背疲勞、賽程強度及可量化的傷兵影響；近72小時、5天與7天出賽場次及連續客場場次另作賽程負荷觀察；目前不含實際飛行里程、時區變化或球隊移動路線，也不直接轉換成勝率加減分，待補齊行程資料並完成歷史回測後再評估；完全不讀取讓分與賠率。傷兵修正已加入場均上場時間的角色權重，但仍未納入真實使用率、球員正負值、替補深度、球員間共存效應及官方預計上場時間，因此不視為完整球員價值模型。</p></>:<div className="missing"><CircleAlert size={18}/><b>模型暫停輸出預測</b><span>{report.reason||'近期賽事樣本與本季攻防效率備援資料均未達可用條件。'}</span><span>近期樣本：{game.home.abbreviation} {homeRecentCount} 場／{game.away.abbreviation} {awayRecentCount} 場（雙方各至少 3 場才可使用近期模型）</span><span>本季攻防效率備援：{game.home.abbreviation} {homeEfficiencyReady?'可用':'缺少或已過期'}／{game.away.abbreviation} {awayEfficiencyReady?'可用':'缺少或已過期'}</span><small>這不是模型仍在運算；資料未達最低條件時，系統會停止輸出預測，不會用虛構分數補空白。</small></div>}</section>
 <section className="analysis-panel preliminary-market-panel"><div className="panel-title"><Activity size={17}/> 三市場初步分析｜V2.5 現有輸出</div>{report.available?<><div className="form-compare"><div><b>不讓分 ML</b>{hasOfficialFrozenMemberPrediction?(()=>{const lean=savedPrediction?.moneylinePick??savedPrediction?.moneylineLean??(frozenAnalysisSnapshot.moneylineLean as PredictionRecord['moneylineLean']);return lean?<><strong>{lean.side} 勝</strong><span>{typeof lean.probability==='number'?'模型勝率 '+(lean.probability*100).toFixed(1)+'% · ':''}{savedPrediction?.moneylinePick?'正式封存推薦':'已保存的 V2.5 初步方向'}</span></>:<span>封存資料未保存不讓分方向</span>})():preliminaryMoneyline?<><strong>{preliminaryMoneyline.name} 勝</strong><span>模型勝率 {(preliminaryMoneyline.probability*100).toFixed(1)}% · 賠率 {preliminaryMoneyline.price.toFixed(2)}</span><span>EV {(preliminaryMoneyline.ev*100).toFixed(1)}% · 初步觀察，非正式推薦</span></>:<span>缺少可配對的不讓分盤口</span>}</div><div><b>讓分 Spread</b>{marketPicks.spread?<><strong>{marketPicks.spread.label}</strong><span>模型過盤率 {typeof marketPicks.spread.probability==='number'?(marketPicks.spread.probability*100).toFixed(1)+'%':'—'} · 賠率 {typeof marketPicks.spread.price==='number'?marketPicks.spread.price.toFixed(2):'—'}</span><span>EV {typeof marketPicks.spread.ev==='number'?(marketPicks.spread.ev*100).toFixed(1)+'%':'—'} · {marketPicks.spread.qualified?'推薦資格通過':'觀察方向，未達正式推薦門檻'}</span></>:<span>{hasOfficialFrozenMemberPrediction?'正式封存未保存此市場方向':'缺少完整配對讓分盤口或模型資料'}</span>}</div><div><b>大小分 Total</b>{marketPicks.total?<><strong>{marketPicks.total.label}</strong><span>模型機率 {typeof marketPicks.total.probability==='number'?(marketPicks.total.probability*100).toFixed(1)+'%':'—'} · 賠率 {typeof marketPicks.total.price==='number'?marketPicks.total.price.toFixed(2):'—'}</span><span>EV {typeof marketPicks.total.ev==='number'?(marketPicks.total.ev*100).toFixed(1)+'%':'—'} · {marketPicks.total.qualified?'推薦資格通過':'觀察方向，未達正式推薦門檻'}</span></>:<span>{hasOfficialFrozenMemberPrediction?'正式封存未保存此市場方向':'缺少完整配對大小分盤口或模型資料'}</span>}</div></div><p className="model-explain">這裡顯示每場三個市場的初步觀察方向，沿用現有 V2.5 預測輸出及目前盤口；不修改模型權重、公式或校準。未通過市場回測／推薦門檻者只作觀察，不會升格為正式推薦。21:00 封存後則以封存紀錄為準。</p></>:<div className="missing"><CircleAlert size={18}/><b>模型資料不足，暫不提供三市場方向</b><span>{report.reason||'目前資料未達可用條件。'}</span></div>}</section>
 <section className="analysis-panel single-recommendation-panel"><div className="panel-title"><ShieldCheck size={17}/> NBA EDGE｜本場唯一推薦</div>{singleRecommendation?<><div className="single-pick-card"><small>{singleRecommendation.market}</small><strong>{singleRecommendation.label}</strong><b>{(singleRecommendation.probability*100).toFixed(1)}%</b><span>預期價值 EV +{(singleRecommendation.ev*100).toFixed(1)}%{singleRecommendation.result?' · '+(singleRecommendation.result==='win'?'結算勝':singleRecommendation.result==='loss'?'結算負':singleRecommendation.result==='push'?'和局':'未結算'):''}</span></div><p className="model-explain">系統比較不讓分、讓分、大小分後，只保留風險條件合格且模型機率至少 54%、EV 至少 +2.5% 的最佳一項。</p></>:<div className="missing"><CircleAlert size={18}/><b>本場目前沒有合格推薦</b><span>三個市場已納入評估，但沒有方向同時達到推薦門檻；不為了湊推薦而降低標準。</span></div>}</section>

 <section className="analysis-panel"><div className="panel-title"><Activity size={17}/> 球隊攻防效率與節奏（本季）</div>{homeMetrics&&!homeMetrics.stale&&awayMetrics&&!awayMetrics.stale?<><div className="form-compare"><div><b>{game.home.abbreviation} 主隊</b><span>進攻效率：{homeMetrics.offensiveRating?.toFixed(1)??'—'}</span><span>防守效率：{homeMetrics.defensiveRating?.toFixed(1)??'—'}</span><span>淨效率：{homeMetrics.netRating!==undefined?(homeMetrics.netRating>0?'+':'')+homeMetrics.netRating.toFixed(1):'—'}</span><span>節奏 Pace：{homeMetrics.pace?.toFixed(1)??'—'}</span><span>真實命中率：{homeMetrics.trueShootingPct!==undefined?(homeMetrics.trueShootingPct>1?homeMetrics.trueShootingPct:homeMetrics.trueShootingPct*100).toFixed(1)+'%':'—'}</span><small>樣本場次：{homeMetrics.gamesPlayed??'—'}</small></div><div><b>{game.away.abbreviation} 客隊</b><span>進攻效率：{awayMetrics.offensiveRating?.toFixed(1)??'—'}</span><span>防守效率：{awayMetrics.defensiveRating?.toFixed(1)??'—'}</span><span>淨效率：{awayMetrics.netRating!==undefined?(awayMetrics.netRating>0?'+':'')+awayMetrics.netRating.toFixed(1):'—'}</span><span>節奏 Pace：{awayMetrics.pace?.toFixed(1)??'—'}</span><span>真實命中率：{awayMetrics.trueShootingPct!==undefined?(awayMetrics.trueShootingPct>1?awayMetrics.trueShootingPct:awayMetrics.trueShootingPct*100).toFixed(1)+'%':'—'}</span><small>樣本場次：{awayMetrics.gamesPlayed??'—'}</small></div></div><p className="model-explain">來源：ESPN 公開球隊賽季統計；本季數據會隨賽事更新。目前資料源可取得 Pace、真實命中率與出賽場次；Offensive Rating、Defensive Rating、Net Rating 等欄位若來源未提供，會顯示「—」，不以場均得失分冒充效率值。開季樣本仍少，這些指標先作獨立觀察，尚未加入勝率公式。資料更新：{teamMetrics?.updatedAt?new Date(teamMetrics.updatedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'}):'—'}。</p></>:<div className="missing"><CircleAlert size={18}/><b>本季攻防效率資料尚未完整</b><span>目前不以近期得分代替 Offensive Rating、Defensive Rating 或 Pace。資料同步完成後才顯示。</span></div>}</section>
 <section className="analysis-panel"><div className="panel-title"><Activity size={17}/> 球隊輪替深度觀察</div>{rosterData?.status==='available'&&injuryData?.status==='available'?<><div className="form-compare"><div><b>{game.home.abbreviation} 主隊｜有效球員名單 {homeRotation.total} 人</b><span>傷兵狀態：Out {homeRotation.statuses.out} · Doubtful {homeRotation.statuses.doubtful} · Questionable／D-T-D {homeRotation.statuses.questionable} · Probable {homeRotation.statuses.probable}</span>{homeRotation.groups.map(x=><span key={x.name}>{x.name}：名單 {x.total} · 未列傷兵 {x.notListed} · Out {x.out} · Doubtful {x.doubtful} · Questionable／D-T-D {x.questionable} · Probable {x.probable}{x.otherListed ? ' · 其他狀態 ' + x.otherListed : ''}</span>)}{homeRotation.unmatched>0&&<small>另有 {homeRotation.unmatched} 位傷兵未能與目前球隊名單配對</small>}</div><div><b>{game.away.abbreviation} 客隊｜有效球員名單 {awayRotation.total} 人</b><span>傷兵狀態：Out {awayRotation.statuses.out} · Doubtful {awayRotation.statuses.doubtful} · Questionable／D-T-D {awayRotation.statuses.questionable} · Probable {awayRotation.statuses.probable}</span>{awayRotation.groups.map(x=><span key={x.name}>{x.name}：名單 {x.total} · 未列傷兵 {x.notListed} · Out {x.out} · Doubtful {x.doubtful} · Questionable／D-T-D {x.questionable} · Probable {x.probable}{x.otherListed ? ' · 其他狀態 ' + x.otherListed : ''}</span>)}{awayRotation.unmatched>0&&<small>另有 {awayRotation.unmatched} 位傷兵未能與目前球隊名單配對</small>}</div></div><p className="model-explain">此區以清理後的 ESPN 球員名單與傷兵名單交叉比對，依位置分組呈現名單人數、未列入傷兵名單人數，以及已配對球員的 Out、Doubtful、Questionable、Probable 狀態。未列入傷兵不等於官方確認可出賽；未能配對的傷兵另行提示。此資訊只作輪替觀察，不直接換算成勝率或分數。</p></>:<div className="missing"><CircleAlert size={18}/><b>{rosterData?.status!=='available'?'球隊名單尚未同步':'傷兵資料尚未同步'}</b><span>目前無法可靠交叉比對名單與出賽狀態，不推測替補深度。</span></div>}</section><div className="analysis-panels"><section className="analysis-panel"><div className="panel-title"><Activity size={17}/> 近期狀態與攻防表現</div>{report.available?<><div className="form-compare"><div><b>{game.home.abbreviation}</b><strong>{report.homeRecord}</strong><small>近 {hf.length} 場戰績</small><span>場均得分 {report.homePpg.toFixed(1)}</span><span>場均失分 {report.homeOppPpg.toFixed(1)}</span></div><div><b>{game.away.abbreviation}</b><strong>{report.awayRecord}</strong><small>近 {af.length} 場戰績</small><span>場均得分 {report.awayPpg.toFixed(1)}</span><span>場均失分 {report.awayOppPpg.toFixed(1)}</span></div></div><div className="recent-results"><b>最近賽事</b><div>{[...hf.slice(0,5).map(x=>({team:game.home.abbreviation,...x})),...af.slice(0,5).map(x=>({team:game.away.abbreviation,...x}))].map((x,i)=><span key={i}><b>{x.team}</b><i className={x.win?'win':'loss'}>{x.win?'W':'L'}</i><small>{x.pointsFor}-{x.pointsAgainst}</small></span>)}</div></div></>:<Missing/>}</section>
 <section className="analysis-panel"><div className="panel-title"><ShieldCheck size={17}/> 傷兵與出賽狀態</div><div className="injury-meta">來源：{injuryData?.source??'傷兵來源待同步'}｜更新：{injuryUpdated}</div><div className="injury-columns"><div><b>{game.home.abbreviation} 主隊</b>{homeInj.length?homeInj.map((x,i)=><PlayerInjuryRow key={i} player={x}/>):<p className="no-injury">{injuryData?.status==='available'?'目前來源未列出球員':'傷兵資料尚未同步，不能視為全員健康'}</p>}</div><div><b>{game.away.abbreviation} 客隊</b>{awayInj.length?awayInj.map((x,i)=><PlayerInjuryRow key={i} player={x}/>):<p className="no-injury">{injuryData?.status==='available'?'目前來源未列出球員':'傷兵資料尚未同步，不能視為全員健康'}</p>}</div></div><p className="model-explain">系統會在取得球員賽季場均得分時，依 Out、Doubtful、Questionable、Probable 等狀態估算缺陣機率，再套用替補折減係數；右側球員資料若顯示「暫不可用」，代表該球員沒有足夠數據可量化，不會硬塞一個分數。</p></section></div>
 {isAdmin && (<> <section className="analysis-panel"><div className="panel-title"><Activity size={17}/> 盤口異動追蹤</div>{latestSnapshot?<><div className="injury-meta">最近抓取：{new Date(latestSnapshot.capturedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})}｜來源更新：{latestSnapshot.sourcePageUpdatedAt??'來源未提供時間'}</div>{previousSnapshot?oddsMovements.length?oddsMovements.map((x,i)=><div className="odds-line" key={i}><span>{x.book} · {x.market==='h2h'?'不讓分':x.market==='spreads'?'讓分':'大小分'} · {x.name}</span><b>{x.point!==undefined?(x.point>0?'+':'')+x.point:'—'}</b><small>賠率 {x.previous?.price} → {x.price}（{x.price>x.previous!.price?'上升':x.price<x.previous!.price?'下降':'不變'}）{x.point!==x.previous?.point? `｜盤口 ${x.previous?.point??'—'} → ${x.point??'—'}`:''}</small></div>):<div className="no-injury">與前一次抓取相比，盤口及賠率沒有變動。</div>:<div className="no-injury">已開始累積盤口快照；下一次成功更新後即可比較異動。</div>}<p className="model-explain">此區比較同一場賽事最近兩次成功取得的台灣運彩公開盤口快照。來源暫無提供或市場暫停時不推測變動；資料為定時抓取，非逐秒即時報價。</p></>:<div className="missing"><CircleAlert size={18}/><b>尚無歷史盤口快照</b><span>等待下一次成功同步後開始累積。</span></div>}</section></>)}
 {isAdmin && (<> <section className="analysis-panel"><div className="panel-title"><ShieldCheck size={17}/> 不讓分勝負機率（台灣運彩盤口對照）</div>{report.available&&moneyline.length?moneyline.map((x,i)=>{const isHome=x.name.toLowerCase().includes(game.home.abbreviation.toLowerCase())||x.name.toLowerCase().includes(game.home.displayName.toLowerCase())||x.name.toLowerCase()===game.home.name.toLowerCase();const isAway=x.name.toLowerCase().includes(game.away.abbreviation.toLowerCase())||x.name.toLowerCase().includes(game.away.displayName.toLowerCase())||x.name.toLowerCase()===game.away.name.toLowerCase();const p=isHome?report.homeWin:isAway?report.awayWin:null;return <div className="odds-line" key={i}><span>{x.book} · {x.name}</span><b>{p===null?'隊伍未配對':(p*100).toFixed(1)+'%'}</b><small>模型勝率 {p===null?'—':(p*100).toFixed(1)+'%'} · 市場 {Number.isFinite(decimalImpliedProbability(x.price))?(decimalImpliedProbability(x.price)*100).toFixed(1)+'%':'—'} · EV {p===null||!Number.isFinite(decimalExpectedValue(p,x.price))?'—':(decimalExpectedValue(p,x.price)*100).toFixed(1)+'%' } · 盤口賠率 {x.price} · {p!==null&&p>=0.54&&decimalExpectedValue(p,x.price)>=0.025&&report.confidence!=='低'&&report.injuryRisk!=='偏高'&&report.injuryRisk!=='待確認'?'推薦資格｜通過':'觀察方向｜未達推薦門檻'}</small></div>}):<Missing/>}</section></>)}
 {isAdmin && (<> <div className="analysis-panels"><section className="analysis-panel"><div className="panel-title"><ArrowUpRight size={17}/> 讓分過盤機率（模型）</div>{report.available&&homeSpread.length?homeSpread.map((x,i)=>{const p=coverProbability(report.projectedMargin,x.point??0,x.isHome,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginStdDev:11.8,marketErrorCalibration?.spreadValidated?marketErrorCalibration.marginMean:0);return <div className="odds-line" key={i}><span>{x.book} · {x.name}</span><b>{(x.point??0)>0?'+':''}{x.point}</b><small>模型 {(p*100).toFixed(1)}% · 市場 {Number.isFinite(decimalImpliedProbability(x.price))?(decimalImpliedProbability(x.price)*100).toFixed(1)+'%':'—'} · EV {Number.isFinite(decimalExpectedValue(p,x.price))?(decimalExpectedValue(p,x.price)*100).toFixed(1)+'%':'—'}</small></div>}):<Missing/>}</section><section className="analysis-panel"><div className="panel-title"><ArrowDownRight size={17}/> 大小分機率（模型）</div>{report.available&&totals.length?totals.filter(x=>x.point!==undefined).map((x,i)=>{const over=x.name.toLowerCase().includes('over')||x.name.includes('大');const p=totalProbability(report.projectedTotal,x.point??0,over,marketErrorCalibration?.totalsValidated?marketErrorCalibration.totalStdDev:report.totalStdDev,marketErrorCalibration?.totalsValidated?marketErrorCalibration.totalMean:0);return <div className="odds-line" key={i}><span>{x.book} · {x.name}</span><b>{x.point}</b><small>模型 {(p*100).toFixed(1)}% · 市場 {Number.isFinite(decimalImpliedProbability(x.price))?(decimalImpliedProbability(x.price)*100).toFixed(1)+'%':'—'} · EV {Number.isFinite(decimalExpectedValue(p,x.price))?(decimalExpectedValue(p,x.price)*100).toFixed(1)+'%':'—'}</small></div>}):<Missing/>}</section></div></>)}
 {isAdmin && (<> <div className="analysis-panels"><section className="analysis-panel"><div className="panel-title"><ArrowUpRight size={17}/> 市場讓分盤參考</div>{spread.length?spread.slice(0,8).map((x,i)=><div className="odds-line" key={i}><span>{x.book} · {x.name}</span><b>{(x.point??0)>0?'+':''}{x.point??'—'}</b><small>{x.price>0?'+':''}{x.price}</small></div>):<><div className="missing"><CircleAlert size={18}/><b>目前沒有台灣運彩市場讓分資料</b><span>尚未取得可用的台灣運彩盤口；以下為模型預估，不是實際運彩盤口。</span></div>{report.available&&homeModelLine!==null&&<div className="odds-line model-line"><span>NBA EDGE 模型預估｜主隊</span><b>{homeModelLine>0?'+':''}{homeModelLine.toFixed(1)}</b><small>模型估計</small></div>}</>}</section><section className="analysis-panel"><div className="panel-title"><ArrowDownRight size={17}/> 市場大小分參考</div>{totals.length?totals.slice(0,8).map((x,i)=><div className="odds-line" key={i}><span>{x.book} · {x.name}</span><b>{x.point}</b><small>{x.price>0?'+':''}{x.price}</small></div>):<Missing/>}</section></div></>)}
 <div className="notice"><CircleAlert size={17}/>先判斷比賽，再看盤口；讓分深淺與賠率不會直接改寫勝負判斷。此版百分比是近期數據模型估計，勝率採前季資料訓練的 Platt 校準器調整；跨季測試有改善但仍需新賽季前瞻驗證，不等同已驗證命中率。傷兵若未同步，系統會明確警示。</div>
 <div className="data-check"><b>本場資料檢查</b><span><i className="ok"/> 賽程：已取得</span><span><i className={spread.length?'ok':'warn'}/> 盤口：{spread.length?'已取得':'尚未取得'}</span><span><i className={injuryData?.status==='available'?'ok':'warn'}/> 傷兵資料：{injuryData?.status==='available'?'已同步':'待同步'}</span><span><i className={teamForm?'ok':'warn'}/> 近期戰績：{teamForm&&Object.keys(teamForm.teams??{}).length>0?'已同步':'待同步'}</span></div></div>
}
function Missing(){return <div className="missing"><CircleAlert size={18}/><b>目前沒有可驗證的資料</b><span>資料尚未同步時不以估算值冒充來源數據。</span></div>}

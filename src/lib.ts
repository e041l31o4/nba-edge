import { loadDataset } from './lib/memberData'
export type Team = { id: string; name: string; abbreviation: string; displayName: string; logo?: string; score?: string }
export type Game = { id: string; date: string; name: string; shortName: string; status: string; detail: string; home: Team; away: Team; venue?: string }
export type OddsGame = { id?: string; commence_time: string; home_team: string; away_team: string; bookmakers?: { title: string; markets: { key: string; outcomes: { name: string; price: number; point?: number }[] }[] }[] }
export type OddsRecord = { updatedAt: string; games: OddsGame[]; source: string }
export type OddsSnapshot = { capturedAt: string; phase: string; source: string; gameId: string; home_team: string; away_team: string; commence_time: string; bookmakers: NonNullable<OddsGame['bookmakers']>; sourcePageUpdatedAt?: string }
export function taiwanDate(d = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).replace(/-/g, '') }
export function dateLabel(d: string) { return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', weekday: 'short' }).format(new Date(d)) }
export async function getScoreboard(date: string): Promise<Game[]> {
  // Route schedule requests through Supabase Edge Functions so member browsers do
  // not depend on direct cross-origin access to ESPN.
  const { supabase } = await import('./lib/supabase')
  if (!supabase) throw new Error('賽程服務尚未設定，請稍後再試')
  const { data, error } = await supabase.functions.invoke<{ games: Game[] }>('nba-scoreboard', {
    body: { date },
  })
  if (error) throw new Error('賽程服務暫時無法連線，請稍後重新整理')
  if (!data || !Array.isArray(data.games)) throw new Error('賽程服務回傳資料格式錯誤')
  return data.games
}

export async function getOdds(): Promise<OddsRecord | null> {
  try { const data = await loadDataset<OddsRecord>('odds', 'odds.json'); return data && Array.isArray(data.games) && data.games.length > 0 ? data : null } catch { return null }
}
export function marketFor(game: Game, odds: OddsRecord | null) {
  const gameStart=Date.parse(game.date)
  const matchesTeam=(source:string,team:Team)=>{const normalize=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]/g,'');const a=normalize(source);const aliases=[team.name,team.displayName,team.abbreviation,team.displayName.split(' ').slice(-1)[0]].map(normalize).filter(x=>x.length>=2);return aliases.some(alias=>a===alias||a.includes(alias)||alias.includes(a))};
  const found = odds?.games.find(g => matchesTeam(g.home_team,game.home) && matchesTeam(g.away_team,game.away) && Number.isFinite(Date.parse(g.commence_time)) && Math.abs(Date.parse(g.commence_time)-gameStart)<60_000)
  if (!found) return null
  const books = (found.bookmakers ?? []).filter(b => b.title.includes('玩運彩「運彩盤」欄位') || b.title.includes('國際盤（使用者提供）'))
  const spread = books.flatMap(b => b.markets.filter(m => m.key === 'spreads').flatMap(m => m.outcomes.map(o => ({ book: b.title, name: o.name, point: o.point, price: o.price }))))
  const total = books.flatMap(b => b.markets.filter(m => m.key === 'totals').flatMap(m => m.outcomes.map(o => ({ book: b.title, name: o.name, point: o.point, price: o.price }))))
  return { spread, total, bookCount: books.length }
}
export function teamInitials(abbr: string) { return abbr.slice(0, 3).toUpperCase() }
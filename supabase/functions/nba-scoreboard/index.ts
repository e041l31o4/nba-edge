const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "public, max-age=60, s-maxage=60" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const date = String(body?.date ?? "");
    if (!/^\d{8}$/.test(date)) return json({ error: "date must be YYYYMMDD (Taiwan date)" }, 400);
    const y = Number(date.slice(0, 4));
    const m = Number(date.slice(4, 6)) - 1;
    const d = Number(date.slice(6, 8));
    const taiwanDay = new Date(Date.UTC(y, m, d, 4, 0, 0));
    taiwanDay.setUTCDate(taiwanDay.getUTCDate() - 1);
    const usDate = taiwanDay.toISOString().slice(0, 10).replace(/-/g, "");
    const upstream = await fetch(\`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=\${usDate}\`, {
      headers: { "Accept": "application/json", "User-Agent": "NBA-EDGE/1.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (!upstream.ok) {
      console.error("ESPN scoreboard returned", upstream.status);
      return json({ error: "NBA schedule provider temporarily unavailable", upstreamStatus: upstream.status }, 502);
    }
    const payload = await upstream.json();
    const games = (payload.events ?? []).map((event: any) => {
      const competition = event.competitions?.[0];
      const competitors = competition?.competitors ?? [];
      const home = competitors.find((team: any) => team.homeAway === "home");
      const away = competitors.find((team: any) => team.homeAway === "away");
      const team = (item: any) => ({
        id: item?.team?.id ?? "", name: item?.team?.name ?? "資料待更新",
        displayName: item?.team?.displayName ?? item?.team?.name ?? "—",
        abbreviation: item?.team?.abbreviation ?? "—", logo: item?.team?.logo, score: item?.score,
      });
      return {
        id: String(event.id), date: event.date, name: event.name, shortName: event.shortName,
        status: event.status?.type?.name ?? "", detail: event.status?.type?.shortDetail ?? "",
        home: team(home), away: team(away), venue: competition?.venue?.fullName,
      };
    });
    return json({ games, requestedTaiwanDate: date, sourceDate: usDate, fetchedAt: new Date().toISOString() });
  } catch (error) {
    console.error("nba-scoreboard failed", error);
    return json({ error: error instanceof Error ? error.message : "Unexpected schedule error" }, 502);
  }
});
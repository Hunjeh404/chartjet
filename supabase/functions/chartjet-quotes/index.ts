// cHartJet 시세 중계: 허용 계정(chartjet_allowed 표)만 주식·CME 지연 캔들을 받는다.
const SB_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// 봉 주기 → 야후 간격·기간 (처음 / 갱신)
const TF: Record<string, [string, string, string]> = {
  '1m': ['1m', '5d', '1d'], '5m': ['5m', '1mo', '5d'], '15m': ['15m', '1mo', '5d'],
  '1H': ['60m', '6mo', '5d'], '4H': ['60m', '2y', '1mo'], '1D': ['1d', '2y', '1mo'], '1W': ['1wk', '10y', '3mo']
};

const allowCache = new Map<string, { email: string; allowed: boolean; until: number }>();
async function account(req: Request) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const hit = allowCache.get(token);
  if (hit && hit.until > Date.now()) return hit;
  const user = await fetch(SB_URL + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + token, apikey: ANON_KEY } });
  if (!user.ok) return null;
  const email = String((await user.json()).email || '').toLowerCase();
  if (!email) return null;
  const rows = await fetch(SB_URL + '/rest/v1/chartjet_allowed?select=email&email=eq.' + encodeURIComponent(email),
    { headers: { Authorization: 'Bearer ' + SERVICE_KEY, apikey: SERVICE_KEY } });
  const allowed = rows.ok && (await rows.json()).length > 0;
  const value = { email, allowed, until: Date.now() + 60000 };
  allowCache.set(token, value);
  return value;
}

const candleCache = new Map<string, { at: number; data: number[][] }>();
async function candles(symbol: string, tf: string, refresh: boolean) {
  const [interval, full, short] = TF[tf];
  const key = symbol + '|' + tf + '|' + refresh;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.data;
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) +
    '?interval=' + interval + '&range=' + (refresh ? short : full) + '&includePrePost=false';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('yahoo ' + res.status);
  const result = (await res.json())?.chart?.result?.[0];
  const q = result?.indicators?.quote?.[0];
  if (!result?.timestamp || !q) throw new Error('no data');
  let rows: number[][] = [];
  result.timestamp.forEach((t: number, i: number) => {
    const row = [t * 1000, q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i] ?? 0];
    if (row.slice(1, 5).every(v => Number.isFinite(v) && v > 0)) rows.push(row);
  });
  if (tf === '4H') {
    const groups = new Map<number, number[]>();
    for (const r of rows) {
      const b = Math.floor(r[0] / 14400000) * 14400000, g = groups.get(b);
      if (!g) groups.set(b, [b, r[1], r[2], r[3], r[4], r[5]]);
      else { g[2] = Math.max(g[2], r[2]); g[3] = Math.min(g[3], r[3]); g[4] = r[4]; g[5] += r[5]; }
    }
    rows = [...groups.values()];
  }
  candleCache.set(key, { at: Date.now(), data: rows });
  return rows;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const me = await account(req);
    if (!me) return json({ error: 'login' }, 401);
    if (!me.allowed) return json({ error: 'forbidden', email: me.email }, 403);
    if (body.action === 'check') return json({ allowed: true, email: me.email });
    const symbol = String(body.symbol || '');
    if (!/^[A-Z0-9^][A-Z0-9.=^-]{0,24}$/.test(symbol) || !TF[body.tf]) return json({ error: 'bad request' }, 400);
    return json({ candles: await candles(symbol, body.tf, !!body.refresh) });
  } catch (e) {
    return json({ error: String(e) }, 502);
  }
});

// cHartJet 시세 중계: 허용 계정(chartjet_allowed 표)만 주식·CME 지연 캔들을 받는다.
const SB_URL = Deno.env.get('SUPABASE_URL')!;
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
  '1H': ['60m', '6mo', '5d'], '4H': ['60m', '2y', '1mo'], '1D': ['1d', '2y', '1mo'], '1W': ['1wk', '10y', '3mo'],
  '1M': ['1mo', 'max', '1y'], '1Y': ['1mo', 'max', 'max']  // 1Y는 월봉을 해마다 묶음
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
  // 허용 여부는 데이터베이스 함수가 로그인 토큰의 이메일로 확인
  const check = await fetch(SB_URL + '/rest/v1/rpc/chartjet_is_allowed', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, apikey: ANON_KEY, 'Content-Type': 'application/json' }, body: '{}'
  });
  const allowed = check.ok && (await check.json()) === true;
  const value = { email, allowed, until: Date.now() + 60000 };
  allowCache.set(token, value);
  return value;
}

// 야후 일봉이 비어 있는 종목: 시간봉(최대 2년)을 현지 날짜로 묶어 일·주·월·연봉을 만든다
const FROM_HOURLY = new Set(['^KS200']);

// 장 시간: [프리 시작, 정규 시작, 정규 끝, 애프터 끝](초), 거래소 시간대. 가장 최근(선물은 다음) 거래일 기준
type Session = [number, number, number, number, string] | null;
const candleCache = new Map<string, { at: number; data: number[][]; session: Session }>();
async function candles(symbol: string, tf: string, refresh: boolean) {
  const fromHourly = FROM_HOURLY.has(symbol) && ['1D', '1W', '1M', '1Y'].includes(tf);
  const [interval, full, short] = fromHourly ? ['60m', '2y', tf === '1D' ? '5d' : tf === '1W' ? '1mo' : '2y'] : TF[tf];
  const key = symbol + '|' + tf + '|' + refresh;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit;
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
  if (fromHourly) {
    const offset = (result.meta?.gmtoffset ?? 0) * 1000, DAY = 86400000;
    const keyOf = (t: number) => {
      const d = new Date(t + offset);
      return tf === '1D' ? Math.floor((t + offset) / DAY)
        : tf === '1W' ? Math.floor((t + offset - 4 * DAY) / (7 * DAY))  // 월요일 시작
        : tf === '1M' ? d.getUTCFullYear() * 12 + d.getUTCMonth() : d.getUTCFullYear();
    };
    const groups = new Map<number, number[]>();
    for (const r of rows) {
      const k = keyOf(r[0]), g = groups.get(k);
      if (!g) groups.set(k, [...r]);
      else { g[2] = Math.max(g[2], r[2]); g[3] = Math.min(g[3], r[3]); g[4] = r[4]; g[5] += r[5]; }
    }
    rows = [...groups.values()];
  } else if (tf === '1Y') {
    // 거래소 현지 시각 기준 연도로 묶음 (예: 한국 1월 1일 0시 = UTC 전년 12월 31일)
    const offset = (result.meta?.gmtoffset ?? 0) * 1000;
    const years = new Map<number, number[]>();
    for (const r of rows) {
      const y = new Date(r[0] + offset).getUTCFullYear(), g = years.get(y);
      if (!g) years.set(y, [...r]);
      else { g[2] = Math.max(g[2], r[2]); g[3] = Math.min(g[3], r[3]); g[4] = r[4]; g[5] += r[5]; }
    }
    rows = [...years.values()];
  }
  const p = result.meta?.currentTradingPeriod;
  const session: Session = p?.regular ? [p.pre?.start ?? p.regular.start, p.regular.start, p.regular.end, p.post?.end ?? p.regular.end, String(result.meta?.exchangeTimezoneName || '')] : null;
  const value = { at: Date.now(), data: rows, session };
  candleCache.set(key, value);
  return value;
}

// 관심종목 목록용 현재가·전일 종가 (종목마다 30초 보관)
const quoteCache = new Map<string, { at: number; data: number[] }>();
async function quote(symbol: string) {
  const hit = quoteCache.get(symbol);
  if (hit && Date.now() - hit.at < 30000) return hit.data;
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=1d&range=1d';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('yahoo ' + res.status);
  const meta = (await res.json())?.chart?.result?.[0]?.meta;
  const price = meta?.regularMarketPrice, prev = meta?.chartPreviousClose ?? meta?.previousClose;
  if (!(price > 0) || !(prev > 0)) throw new Error('no quote');
  const data = [price, prev];
  quoteCache.set(symbol, { at: Date.now(), data });
  return data;
}

// 여러 종목을 한 번에 (야후 spark: 한 번에 최대 20종목). 종목마다 따로 동시에 부르면 일부가 거절돼 빠졌음
async function quotesFor(list: string[]) {
  const quotes: Record<string, number[]> = {};
  const need: string[] = [];
  for (const s of list) {
    const hit = quoteCache.get(s);
    if (hit && Date.now() - hit.at < 30000) quotes[s] = hit.data; else need.push(s);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < need.length; i += 20) chunks.push(need.slice(i, i + 20));
  await Promise.all(chunks.map(async chunk => {
    try {
      const url = 'https://query1.finance.yahoo.com/v8/finance/spark?symbols=' + chunk.map(encodeURIComponent).join(',') + '&range=1d&interval=1d';
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error('yahoo spark ' + res.status);
      const body = await res.json();
      for (const s of chunk) {
        const d = body?.[s];
        const price = [...(d?.close || [])].reverse().find((v: number) => v > 0), prev = d?.chartPreviousClose ?? d?.previousClose;
        if (price > 0 && prev > 0) { quotes[s] = [price, prev]; quoteCache.set(s, { at: Date.now(), data: quotes[s] }); }
      }
    } catch (e) { console.warn('spark failed', chunk.length, String(e)); }
  }));
  // 묶음에서 빠진 종목만 하나씩 (4개씩 차례로, 한꺼번에 몰리지 않게)
  const missing = need.filter(s => !quotes[s]);
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(missing.slice(i, i + 4).map(async s => { try { quotes[s] = await quote(s); } catch { /* 화면에서 '–' */ } }));
  }
  const failed = list.filter(s => !quotes[s]);
  if (failed.length) console.warn('quotes missing', failed.join(','));
  return quotes;
}

const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.=^-]{0,24}$/;

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const me = await account(req);
    if (!me) return json({ error: 'login' }, 401);
    if (!me.allowed) return json({ error: 'forbidden', email: me.email }, 403);
    if (body.action === 'check') return json({ allowed: true, email: me.email });
    if (body.action === 'quotes') {
      const list = [...new Set((Array.isArray(body.symbols) ? body.symbols : []).map(String).filter(s => SYMBOL_RE.test(s)))].slice(0, 200);
      return json({ quotes: await quotesFor(list) });
    }
    const symbol = String(body.symbol || '');
    if (!SYMBOL_RE.test(symbol) || !TF[body.tf]) return json({ error: 'bad request' }, 400);
    const { data, session } = await candles(symbol, body.tf, !!body.refresh);
    return json({ candles: data, session });
  } catch (e) {
    return json({ error: String(e) }, 502);
  }
});

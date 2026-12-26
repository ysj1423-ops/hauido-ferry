// 하의도 배편 자료 수집 + 예측 (GitHub Actions에서 30분마다 실행)
// 실행: node scripts/collect.mjs  (선택: NTFY_TOPIC=주제 → 공식 발표 변화 알림)
import fs from "node:fs";
import path from "node:path";
import { createOpenMeteo } from "./open-meteo.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA = path.join(ROOT, "docs", "data");
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const NTFY = (process.env.NTFY_TOPIC || "").trim();
const KEY = (process.env.DATA_GO_KR_KEY || "").trim();
fs.mkdirSync(DATA, { recursive: true });

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFileSync(path.join(DATA, f), JSON.stringify(v, null, f === "latest.json" ? 0 : 0));
// Cache writes must survive a failed/partial API request without truncating the last good file.
const writeAtomicJSON = (f, v) => {
  const target = path.join(DATA, f), temp = target + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(v));
  fs.renameSync(temp, target);
};
const om = createOpenMeteo({ point: CFG.point, readJSON, writeJSON: writeAtomicJSON });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sources = [];
const log = (...a) => console.log(...a);

// ---------- 시간(KST) ----------
const nowKst = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => ymd(new Date(Date.parse(s + "T00:00:00Z") + n * 86400e3));
const TODAY = ymd(nowKst());
const compact = s => s.replaceAll("-", "");

// 접속 자체가 안 된 사이트(연결 시간 초과)는 같은 실행에서 같은 컴퓨터로 다시 붙어도 대개 안 되므로, 이후 요청은 한 번만 시도
const deadHosts = new Set();
async function get(url, { tries = 4, json = true, timeout = 30000 } = {}) {
  const host = new URL(url).hostname;
  if (deadHosts.has(host)) tries = 1;
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
      const t = await r.text();
      return json ? JSON.parse(t) : t;
    } catch (e) {
      // 'fetch failed'만으로는 원인을 알 수 없어 내부 원인 코드(예: ECONNRESET, ETIMEDOUT)를 붙여 남김
      if (e.cause?.code && !String(e.message).includes(e.cause.code)) e.message += ` (${e.cause.code})`;
      last = e; if (e.status === 429 || (e.status >= 400 && e.status < 500)) break;
      // 짧은 네트워크 끊김이 몇 초~수십 초 이어지는 경우가 많아 간격을 늘려가며 재시도(2·6·15초 + 약간의 무작위)
      if (i < tries - 1) await sleep([2000, 6000, 15000][Math.min(i, 2)] + Math.floor(Math.random() * 1000));
    }
  }
  if (/CONNECT_TIMEOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(String(last?.message))) deadHosts.add(host);
  throw last;
}
async function source(key, name, fn) {
  const t0 = Date.now();
  try { const v = await fn(); sources.push({ key, name, ok: true, ms: Date.now() - t0 }); return v; }
  catch (e) { sources.push({ key, name, ok: false, error: String(e.message || e).slice(0, 200) }); log("FAIL", key, e.message); return null; }
}

// ---------- 1. KOMSA 공식 운항 정보 (한국해양교통안전공단 홈페이지, 목포운항관리센터 F) ----------
// - 확정 운항실적(날짜별): 정상/통제/비운 + 사유  → 학습 정답
// - 당일 운항현황: 정상/통제/비운 + 출항여부(출항전/운항중/완료)
// - 다음 날 운항예보(매일 17시경): 운항/결항/검토/대기·지연/비운항 + 사유
const ROUTES = CFG.routes; // 면허항로명
const vid = name => (CFG.vessels.find(v => v.name === name)?.id) || name;
function classify(s = "") {
  s = s.replace(/\s/g, "");
  if (/통제|결항/.test(s)) return "cancelled";
  if (/비운/.test(s)) return "nonoperating";
  if (/검토|대기|지연/.test(s)) return "pending";
  if (/정상|운항|증선|증회/.test(s)) return "operated";
  return "unknown";
}
const fmtTime = t => { t = String(t || "").replace(/[^0-9]/g, "").padStart(4, "0"); return t.slice(0, 2) + ":" + t.slice(2, 4); };
const cellsOf = html => [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(m =>
  [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim())).filter(c => c.length >= 6);
async function komsaPage(url) { await sleep(800); return get(url, { json: false, tries: 3 }); }

async function komsaConfirmed(date) {
  const h = await komsaPage(`https://komsa.or.kr/prog/crtfctSailing/kor/sub03_0206/list.do?searchJbcd=F&searchIlja=${date}`);
  if (!/crtfctNaviTable/.test(h)) throw new Error("확정 운항실적 표 없음");
  // [출항시간, 항로명, 여객선명, 출항지, 편도/왕복, 운항구분, 사유, ...]
  return cellsOf(h).filter(c => ROUTES.includes(c[1])).map(c => ({
    date, time: fmtTime(c[0]), route: c[1], vessel: c[2], vesselId: vid(c[2]), port: c[3], trip: c[4], status: c[5], reason: c[6] || "", outcome: classify(c[5]) }));
}
async function komsaToday() {
  const h = await komsaPage("https://komsa.or.kr/prog/pssgCurState/kor/sub03_0202/list.do?jbcd=F");
  // [출항시각, 여객선명, 운항항로명, 운항방향, 출항지, 항로구분, 운항구분, 사유, 출항여부, 면허항로]
  const rows = cellsOf(h).filter(c => c.length >= 10 && ROUTES.includes(c[9]));
  const m = /기준시간\s*(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/.exec(h.replace(/<[^>]+>/g, " "));
  const date = m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : TODAY;
  return { date, rows: rows.map(c => ({ date, time: fmtTime(c[0]), vessel: c[1], vesselId: vid(c[1]), detail: c[2], direction: c[3], port: c[4], trip: c[5], route: c[9],
    status: c[6], reason: c[7] || "", progress: c[8] || "", outcome: classify(c[6]) })) };
}
async function komsaTomorrow() {
  const h = await komsaPage("https://komsa.or.kr/prog/tmmrwSailing/kor/sub03_0207/list.do?searchJbcd=F");
  const t = h.replace(/<[^>]+>/g, " ");
  const m = /적용일\s*(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/.exec(t);
  if (!m) return { date: null, updated: null, rows: [] }; // 발표 전
  const date = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const up = /최종 업데이트 시간\s*:\s*([0-9:]+)/.exec(t)?.[1] || null;
  // [출항시간, 출항지명, 항로명, 여객선명, 운항구분, 사유] — 같은 표가 화면에 두 번 나와 중복 제거
  const seen = new Set(), rows = [];
  for (const c of cellsOf(h)) {
    if (!ROUTES.includes(c[2])) continue;
    const k = c[0] + c[3]; if (seen.has(k)) continue; seen.add(k);
    rows.push({ date, time: fmtTime(c[0]), port: c[1], route: c[2], vessel: c[3], vesselId: vid(c[3]), status: c[4], reason: c[5] || "", outcome: classify(c[4]) });
  }
  // 12시 발표 직후에는 표만 먼저 올라오고 운항 구분이 비어 있는 때가 있다 → 다 채워지기 전엔 '발표 전'으로 본다
  if (rows.length && rows.some(r => !r.status)) return { date: null, updated: up, rows: [], partial: true };
  return { date, updated: up, rows };
}

// ---------- 1-2. 왕복 배의 섬 출발 시각 (공공데이터포털 운항상태 API: 실제 움직임 기록) ----------
const RT = CFG.roundTrip;
const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
const toHM = m => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
// 공공데이터 API 하루 호출 예산: 한도(정확한 수치 확인 필요)를 넘지 않도록 하루 최대 API_DAILY_MAX회만 쓰고,
// 429(한도 초과)를 받으면 그날(한국 시각 자정까지)은 더 부르지 않는다.
const API_DAILY_MAX = 300;
let apiState = { date: TODAY, calls: 0, blocked: false };
function apiAllowed(n = 1) { return !apiState.blocked && apiState.calls + n <= API_DAILY_MAX; }
// 하루치 운항 기록을 배편(출항시각)별 사건 목록으로: [{st, port, at}]
async function apiEvents(date, vessel) {
  if (!apiAllowed()) throw Object.assign(new Error(apiState.blocked ? "오늘 호출 한도 초과(429) — 자정 이후 재개" : "오늘 호출 예산 소진"), { quota: true });
  apiState.calls++;
  const q = new URLSearchParams({ pageNo: "1", numOfRows: "1000", dataType: "JSON", rlvtYmd: compact(date), psnshpNm: vessel });
  const keyPart = KEY.includes("%") ? "serviceKey=" + KEY : "serviceKey=" + encodeURIComponent(KEY);
  let j;
  try { j = await get(`https://apis.data.go.kr/B554035/ferry-route-info-v4/get-ferry-route-info-v4?${keyPart}&${q}`, { tries: 2 }); }
  catch (e) { if (e.status === 429) apiState.blocked = true; throw e; }
  const r = j.response || j; let it = r.body?.items?.item ?? r.body?.items ?? []; if (!Array.isArray(it)) it = it ? [it] : [];
  const trips = {};
  for (const x of it) {
    if (!x.nvg_stts_chg_dt) continue;
    const via = fmtTime(x.sail_tm);
    (trips[via] ||= { dir: x.nvg_drc_nm || "", events: [] }).events.push({ st: x.nvg_stts_nm, port: x.portcl_nm || "", at: x.nvg_stts_chg_dt.slice(11, 16), ts: x.nvg_stts_chg_dt });
  }
  for (const t of Object.values(trips)) t.events.sort((a, b) => a.ts.localeCompare(b.ts));
  return trips;
}
// 배편 기록 → 들른 항구 순서와 각 항구 도착·출항 시각 ('완료' 이후 기록은 버림, 같은 항구 재방문은 따로)
function stopsOf(trip) {
  const stops = [];
  for (const e of trip.events) {
    if (!e.port) { if (/완료/.test(e.st) && stops.length) { stops.at(-1).arr ||= e.at; stops.at(-1).end = true; break; } continue; }
    let s = stops.at(-1);
    if (!s || s.port !== e.port) { s = { port: e.port, arr: null, dep: null }; stops.push(s); }
    if (/입항|도착|완료/.test(e.st) && !s.arr) s.arr = e.at;
    if (/출항/.test(e.st) && !s.dep) s.dep = e.at;
    if (/완료/.test(e.st)) { s.end = true; break; }
  }
  return stops;
}
const signedMin = d => ((d + 720) % 1440 + 1440) % 1440 - 720;
const median = a => { if (!a.length) return null; a = [...a].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
async function movementInfo(prevRt, todayRows) {
  const vessels = [...new Set([...CFG.vessels.map(v => v.name), ...RT.vessels])];
  const keep = { offsets: prevRt?.offsets || RT.defaultOffsetMin, basis: prevRt?.basis || "기본값", patterns: prevRt?.patterns || {}, computedOn: prevRt?.computedOn || null, today: {}, live: {} };
  if (!KEY) return keep;
  let { offsets, basis, patterns, computedOn } = keep;
  // 평소 경로·시간(지난 7일)은 하루 한 번만. 실패해도 전날 값을 그대로 쓴다.
  // 공공데이터 API는 하루 한 번, 12시대 실행에서만 부른다(평소 경로·섬 출발 시각 + 그 시각 위치 한 번).
  const noonRun = nowKst().getUTCHours() === 12 && computedOn !== TODAY;
  if (!noonRun) return { ...keep, live: prevRt?.liveDate === TODAY ? (prevRt.live || {}) : {}, today: prevRt?.liveDate === TODAY ? (prevRt.todayDep || {}) : {}, liveDate: prevRt?.liveDate || null, liveAt: prevRt?.liveAt || null };
  if (apiAllowed(vessels.length * 7)) {
    try {
      const samples = {}, pat = {};
      for (let i = 1; i <= 7; i++) for (const v of vessels) {
        const trips = await apiEvents(addDays(TODAY, -i), v);
        for (const [via, t] of Object.entries(trips)) {
          const stops = stopsOf(t);
          (pat[`${v}|${via}`] ||= { dir: t.dir, runs: [] }).runs.push(stops);
          if (RT.vessels.includes(v)) for (const s of stops) if (s.dep && s.port !== "목포") { const d = toMin(s.dep) - toMin(via); if (d > 0 && d < 240) (samples[s.port] ||= []).push(d); }
        }
        await sleep(400);
      }
      offsets = { ...RT.defaultOffsetMin };
      for (const [port, a] of Object.entries(samples)) if (a.length >= 3) offsets[port] = median(a);
      basis = `최근 7일 실제 운항기록 중앙값 (${Object.entries(samples).map(([p, a]) => p + " " + a.length + "회").join(", ") || "기록 없음"})`;
      patterns = {};
      for (const [key, { dir, runs }] of Object.entries(pat)) {
        const seqCount = {};
        for (const r of runs) { const k = r.map(s => s.port).join(">"); seqCount[k] = (seqCount[k] || 0) + 1; }
        const best = Object.entries(seqCount).sort((a, b) => b[1] - a[1])[0][0].split(">");
        const via = key.split("|")[1];
        patterns[key] = { dir, stops: best.map((port, idx) => {
          const arr = [], dep = [];
          for (const r of runs) { if (r.map(x => x.port).join(">") !== best.join(">")) continue; const s = r[idx];
            if (s.arr) arr.push(signedMin(toMin(s.arr) - toMin(via))); if (s.dep) dep.push(signedMin(toMin(s.dep) - toMin(via))); }
          return { port, arr: median(arr), dep: median(dep) };
        }) };
      }
      computedOn = TODAY;
    } catch (e) { if (!e.quota && e.status !== 429) throw e; }
  }
  // 오늘 위치: 지금 바다 위에 있을 법한 배만(출항 15분 전 ~ 출항 4시간 후) 부른다.
  const today = {}, live = {};
  const nowMin = nowKst().getUTCHours() * 60 + nowKst().getUTCMinutes();
  const active = [...new Set((todayRows || []).filter(r => r.outcome !== "nonoperating" && nowMin >= toMin(r.time) - 15 && nowMin <= toMin(r.time) + 240).map(r => r.vessel))];
  for (const v of active) {
    if (!apiAllowed()) break;
    try {
      const trips = await apiEvents(TODAY, v);
      for (const [via, t] of Object.entries(trips)) {
        const stops = stopsOf(t);
        for (const s of stops) if (s.dep) today[`${v}|${via}|${s.port}`] = s.dep;
        live[`${v}|${via}`] = position(t, stops, patterns[`${v}|${via}`], via);
      }
    } catch (e) { if (!e.quota && e.status !== 429) throw e; break; }
    await sleep(400);
  }
  // 이전 실행에서 받은 오늘 기록은 유지(이번에 못 받은 배)
  if (prevRt?.liveDate === TODAY) { for (const [k, v] of Object.entries(prevRt.live || {})) live[k] ??= v; for (const [k, v] of Object.entries(prevRt.todayDep || {})) today[k] ??= v; }
  return { offsets, basis, patterns, computedOn: TODAY, today, live, liveDate: TODAY, liveAt: new Date().toISOString() };
}
// 현재 위치 문장 + 항구별 진행 상황(지난 곳은 실제 시각, 남은 곳은 예상 시각)
function position(trip, stops, pat, via) {
  let done = stops.some(s => s.end);
  const order = pat?.stops?.length ? pat.stops : stops.map(s => ({ port: s.port }));
  // 평소 순서와 실제 기록을 앞에서부터 차례로 맞춤 (같은 항구 재방문 구분)
  let j = 0; const chain = [];
  for (const o of order) {
    let k = j; while (k < stops.length && stops[k].port !== o.port) k++;
    if (k < stops.length) { const s = stops[k]; j = k + 1;
      chain.push({ port: o.port, at: s.dep || s.arr, passed: !!s.dep || !!s.end, here: !s.dep && !s.end, plan: o }); }
    else chain.push({ port: o.port, passed: false, here: false, plan: o });
  }
  // 지연: 가장 최근 실제 기록과 평소 시각 차이
  let delay = 0;
  for (const c of chain) if (c.at && c.plan) { const pm = c.passed && c.plan.dep != null ? c.plan.dep : c.plan.arr; if (pm != null) delay = signedMin(toMin(c.at) - toMin(via)) - pm; }
  for (const c of chain) { if (!c.at && c.plan?.arr != null) c.eta = toHM(((toMin(via) + c.plan.arr + Math.max(0, delay)) % 1440 + 1440) % 1440); delete c.plan; }
  // 평소 경로의 마지막 항구에 도착 기록이 있으면 그 배편은 끝난 것으로 본다 (뒤에 붙은 다른 배편 기록 무시)
  let used = stops;
  if (pat?.stops?.length && chain.at(-1)?.at) { done = true; const endPort = chain.at(-1).port; const k = stops.findLastIndex(s => s.port === endPort); if (k >= 0) used = stops.slice(0, k + 1); }
  const lastStop = used.at(-1), lastEv = trip.events.filter(e => e.port || /완료/.test(e.st)).at(-1);
  const nextIdx = chain.findIndex(c => !c.passed && !c.here);
  const next = nextIdx >= 0 ? chain[nextIdx] : null;
  let text, at = lastStop?.dep || lastStop?.arr || null;
  if (!stops.length) text = "출항 전";
  else if (done) { text = `${lastStop.port} 도착 완료`; at = lastStop.arr; }
  else if (lastStop && !lastStop.dep) text = /입항/.test(trip.events.filter(e => e.port === lastStop.port).at(-1)?.st || "") ? `${lastStop.port} 들어가는 중` : `${lastStop.port}에 정박 중`;
  else if (/미수신/.test(trip.events.at(-1)?.st || "")) text = `위치 신호 없음 (마지막: ${lastStop?.port || "-"})`;
  else text = `${lastStop?.port || "출발지"} → ${next?.port || "다음 항구"} 가는 중`;
  return { text, at, state: !stops.length ? "before" : done ? "done" : "moving", delay: Math.round(delay), chain };
}
// 목포 출발 왕복편 → 섬 출발편 추가 (공식 상태는 원래 배편을 따름)
function expandRoundTrips(list, date, rt, isToday) {
  const rtVessels = new Set(RT.vessels);
  const extra = [];
  for (const s of list) {
    const stops = RT.routes[s.route];
    if (!stops || s.port !== "목포" || !rtVessels.has(s.vessel)) continue;
    if (s.trip && !/왕복|순환/.test(s.trip)) continue;
    if (s.official?.outcome === "nonoperating") continue;
    for (const port of stops) {
      const actual = isToday ? rt.today[`${s.vessel}|${s.time}|${port}`] : null;
      const off = rt.offsets[port] ?? RT.defaultOffsetMin[port];
      extra.push({ ...s, port, time: actual || toHM(toMin(s.time) + off), approx: !actual, via: s.time,
        official: s.official ? { ...s.official, progress: actual ? `${actual} 출항` : (s.official.progress === "완료" ? "완료" : ""), kind: s.official.kind } : null });
    }
  }
  return [...list, ...extra].sort((a, b) => a.time.localeCompare(b.time));
}

// ---------- 2. 기상청 해상예보 (단기, 전남중부서해앞바다) ----------
function parseKma(data) {
  return (data || []).map(d => {
    const m = /(\d{4})\.(\d{2})\.(\d{2})\s*(오전|오후|종일)?/.exec(d.annc_nm || "");
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, part: m[4] || "종일", windMin: d.ws_min_val, windMax: d.ws_max_val,
      waveMin: d.wh_min_val, waveMax: d.wh_max_val, sky: d.sky_sts_nm, dir: [d.wd_01_cmps_rose, d.wd_02_cmps_rose].filter(Boolean).join("→") } : null;
  }).filter(Boolean);
}
async function kmaIssue(annc) {
  const j = await get(`https://marine.kma.go.kr/mmis_marine_api/v1/kma/fct/sea/sterm/detail?annc_time=${annc}&zone_id=${CFG.kmaZone.id}`);
  return parseKma(j.data);
}
async function kmaLatest() {
  // 최근 발표 3회분을 합쳐 씀(최신 발표 우선). 당일 오전 구간은 이전 발표에만 있기 때문.
  const k = nowKst(); const today = ymd(k);
  const cands = [];
  for (let d = 0; d < 2; d++) for (const h of ["1700", "1100", "0500"]) cands.push(compact(addDays(today, -d)) + h);
  const got = [];
  for (const a of cands) {
    const hh = +a.slice(8, 10), day = `${a.slice(0, 4)}-${a.slice(4, 6)}-${a.slice(6, 8)}`;
    if (day === today && hh > k.getUTCHours()) continue;
    const p = await kmaIssue(a);
    if (p.length) got.push({ annc: a, periods: p });
    if (got.length >= 3) break;
  }
  if (!got.length) throw new Error("최근 해상예보 없음");
  const merged = new Map();
  for (const g of got) for (const p of g.periods) { const key = p.date + p.part; if (!merged.has(key)) merged.set(key, { ...p, annc: g.annc }); }
  return { annc: got[0].annc, periods: [...merged.values()] };
}
// 기상청 중기 해상예보(서해남부, 4~10일). 과거 발표분 조회가 안 되어 받을 때마다 저장해 둔다.
async function kmaMid() {
  const j = await get(`https://marine.kma.go.kr/mmis_marine_api/v1/kma/fct/sea/lterm/detail?annc_time=${compact(TODAY)}0600&zone_id=${CFG.kmaMidZone.id}`);
  return (j.data || []).map(d => {
    const m = /(\d{4})\.(\d{2})\.(\d{2})\s*(오전|오후)?/.exec(d.ef_nm || "");
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, part: m[4] || "종일", waveMin: d.wh_min_val, waveMax: d.wh_max_val, sky: d.sky_sts_nm } : null;
  }).filter(Boolean);
}
// 기상청 기상특보(풍랑·강풍): 현재 발효 중인 특보 목록에서 서해남부 바다(S123…)와 신안·목포 쪽 지역만 고름.
// 과거 특보 조회는 로그인이 필요해 받을 수 없어서, 받을 때마다 warn-archive.json에 쌓아 나중에 학습·검증에 씀.
function warnClearWindow(txt, base) {
  const m = /(\d{1,2})일\s*(\d{1,2})시\s*~\s*(\d{1,2})시/.exec(txt || "");
  if (!m) return null;
  let [y, mo] = base.split("-").map(Number); const day = +m[1];
  if (day < +base.slice(8, 10) - 15) { mo++; if (mo > 12) { mo = 1; y++; } }
  const d = `${y}-${String(mo).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { date: d, from: +m[2], to: +m[3] };
}
async function kmaWarn() {
  const j = await get("https://marine.kma.go.kr/mmis_marine_api/v1/kma/warn/list");
  if (!Array.isArray(j?.payload)) throw new Error("특보 목록 형식이 다름");
  return j.payload
    .filter(w => /^S123/.test(w.warn_zone_cd || "") || /흑산|신안|목포|무안/.test(w.warn_zone_nm || ""))
    .filter(w => /풍랑|강풍/.test(w.warn_tp_nm || "") && w.warn_cmd_nm !== "해제")
    .map(w => ({ zone: w.warn_zone_nm, zoneId: w.warn_zone_cd, type: w.warn_tp_nm, level: w.warn_lvl_nm, cmd: w.warn_cmd_nm,
      issued: w.tm_fc, effective: w.tm_ef, clearNotice: w.clr_ntc_tm || null, clear: warnClearWindow(w.clr_ntc_tm, TODAY) }));
}
const kmaFor = (periods, date, hour) => {
  const part = hour < 12 ? "오전" : "오후";
  return periods.find(p => p.date === date && p.part === part) || periods.find(p => p.date === date && p.part === "종일") || null;
};

// ---------- 3. Open-Meteo (모델 예보, 과거 예보 아카이브) ----------
const P = CFG.point;
async function omForecast() {
  const models = SKILL_MODELS;
  const w = await om.get(`https://api.open-meteo.com/v1/forecast?latitude=${P.lat}&longitude=${P.lon}&hourly=wind_speed_10m,wind_gusts_10m,visibility,temperature_2m,dew_point_2m,relative_humidity_2m,cloud_cover_low&models=${models.join(",")}&wind_speed_unit=ms&timezone=Asia%2FSeoul&forecast_days=10`);
  const m = await om.get(`https://marine-api.open-meteo.com/v1/marine?latitude=${P.lat}&longitude=${P.lon}&hourly=wave_height,sea_surface_temperature&timezone=Asia%2FSeoul&forecast_days=10&cell_selection=sea`);
  const idx = new Map(m.hourly.time.map((t, i) => [t, m.hourly.wave_height[i]]));
  const sst = new Map(m.hourly.time.map((t, i) => [t, m.hourly.sea_surface_temperature?.[i]]));
  const B = k => w.hourly[`${k}_best_match`] ?? w.hourly[k];
  const out = {};
  for (const mod of models) {
    const sfx = k => w.hourly[`${k}_${mod}`] ?? (mod === "best_match" ? w.hourly[k] : null);
    const ws = sfx("wind_speed_10m"); if (!ws) continue;
    const gs = sfx("wind_gusts_10m"), vs = sfx("visibility");
    const best_vs = w.hourly.visibility_best_match || w.hourly.visibility;
    out[mod] = {};
    const fogVal = (k, i) => sfx(k)?.[i] ?? B(k)?.[i];
    w.hourly.time.forEach((t, i) => { out[mod][t] = { wind: ws[i], gust: gs?.[i], vis: (vs?.[i] ?? best_vs?.[i]), wave: idx.get(t),
      temp: fogVal("temperature_2m", i), dew: fogVal("dew_point_2m", i), rh: fogVal("relative_humidity_2m", i), cloudLow: fogVal("cloud_cover_low", i), sst: sst.get(t) }; });
  }
  return out;
}
// 출항 1시간 전 ~ 2시간 후 구간의 가장 나쁜 값
function omFeat(hourly, date, time) {
  if (!hourly) return null;
  const at = h => { const d = h < 0 ? addDays(date, -1) : h > 23 ? addDays(date, 1) : date; const hh = ((h % 24) + 24) % 24; return hourly[`${d}T${String(hh).padStart(2, "0")}:00`]; };
  const h0 = +time.slice(0, 2); let wind = null, gust = null, wave = null, vis = null;
  for (let h = h0 - 1; h <= h0 + 2; h++) {
    const x = at(h); if (!x) continue;
    if (x.wind != null) wind = Math.max(wind ?? -1, x.wind);
    if (x.gust != null) gust = Math.max(gust ?? -1, x.gust);
    if (x.wave != null) wave = Math.max(wave ?? -1, x.wave);
    if (x.vis != null) vis = Math.min(vis ?? 1e9, x.vis);
  }
  if (wind == null) return null;
  // 안개 요인: 출항 3시간 전 ~ 2시간 후
  let dewDep = null, rh = null, airSea = null, cl = [], wl = [], ss = [];
  for (let h = h0 - 3; h <= h0 + 2; h++) {
    const x = at(h); if (!x) continue;
    if (x.temp != null && x.dew != null) dewDep = Math.min(dewDep ?? 99, x.temp - x.dew);
    if (x.rh != null) rh = Math.max(rh ?? 0, x.rh);
    if (x.temp != null && x.sst != null) airSea = Math.max(airSea ?? -99, x.temp - x.sst);
    if (x.cloudLow != null) cl.push(x.cloudLow);
    if (x.wind != null) wl.push(x.wind);
    if (x.sst != null) ss.push(x.sst);
  }
  const avg = a => a.length ? a.reduce((p, c) => p + c, 0) / a.length : null;
  // 그날 05~21시 가장 센 바람(KOMSA는 하루 바다 상태를 보고 정하는 경우가 많음), 출항 뒤 3시간 동안 바람이 세지는지
  let dayWind = null; for (let h = 5; h <= 21; h++) { const x = at(h); if (x?.wind != null) dayWind = Math.max(dayWind ?? 0, x.wind); }
  const w0 = at(h0)?.wind, w3 = at(h0 + 3)?.wind, trend = w0 != null && w3 != null ? w3 - w0 : null;
  const doy = (Date.parse(date + "T00:00:00Z") - Date.parse(date.slice(0, 4) + "-01-01T00:00:00Z")) / 864e5;
  return { sst: avg(ss), wind, gust, wave, vis, dayWind, trend, dayWindEx: dayWind == null ? null : Math.max(0, dayWind - 9), dewDep, rh, airSea, airSeaPos: airSea == null ? null : Math.max(0, airSea), seaFogIdx: (airSea == null || dewDep == null) ? null : Math.max(0, airSea) * (dewDep < 2 ? 1 : 0.3), cloudLow: avg(cl), windMean: avg(wl),
    season: Math.cos(2 * Math.PI * (doy - 191) / 365), morning: h0 < 9 ? 1 : 0, midday: h0 >= 10 && h0 <= 13 ? 1 : 0 };
}

// ---------- 3-2. 기상 모델별 실력 평가 (선행일별) ----------
// Open-Meteo는 모델별로 "며칠 전에 낸 예보"를 보관한다(2024-11~). 과거 실제 운항 결과와 맞춰 보며
// 선행일(1~7일)마다 어느 모델·어떤 조합이 결항을 가장 잘 맞혔는지 점수(Brier)를 매긴다.
const SKILL_MODELS = ["best_match", "ecmwf_ifs025", "gfs_seamless", "jma_seamless"];
const MODEL_KO = { best_match: "종합", ecmwf_ifs025: "유럽", gfs_seamless: "미국", jma_seamless: "일본", kma_seamless: "한국" };
async function omPrevRuns(model, start, end) {
  const days = [1, 2, 3, 4, 5, 6, 7];
  const V = ["wind_speed_10m", "wind_gusts_10m", "visibility", "relative_humidity_2m", "temperature_2m"];
  const vars = days.flatMap(d => V.map(v => `${v}_previous_day${d}`)).join(",");
  const out = {};
  // 한 번에 2년을 받으면 시간이 초과되어 3개월씩 나눠 받는다
  for (let a = start; a <= end; a = addDays(a, 60)) {
    const b = addDays(a, 59) < end ? addDays(a, 59) : end;
    const url = `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${P.lat}&longitude=${P.lon}&hourly=${vars}&models=${model}&wind_speed_unit=ms&timezone=Asia%2FSeoul&start_date=${a}&end_date=${b}`;
    let j = null;
    for (let t = 0; t < 4 && !j; t++) {
      try { j = await get(url, { timeout: 120000, tries: 1 }); }
      catch (e) { if (e.status && e.status < 500 && e.status !== 429) throw e; if (t === 3) throw e; await sleep(60000 * (t + 1)); } // 바쁘면 1~3분 쉬고 다시
    }
    const H = j.hourly, key = (v, d) => H[`${v}_previous_day${d}`] ?? H[`${v}_previous_day${d}_${model}`];
    const col = v => days.map(d => key(v, d));
    const cw = col("wind_speed_10m"), cg = col("wind_gusts_10m"), cv = col("visibility"), ch = col("relative_humidity_2m"), ct = col("temperature_2m");
    H.time.forEach((t, i) => { out[t] = { w: cw.map(a => a?.[i] ?? null), g: cg.map(a => a?.[i] ?? null), v: cv.map(a => a?.[i] ?? null), h: ch.map(a => a?.[i] ?? null), t: ct.map(a => a?.[i] ?? null) }; });
    await sleep(5000); // 요청 사이 5초 쉼
  }
  return out;
}
function prevFeat(prev, date, time, lead) {
  const h0 = +time.slice(0, 2); let wind = null, gust = null;
  for (let h = h0 - 1; h <= h0 + 2; h++) {
    const d = h < 0 ? addDays(date, -1) : h > 23 ? addDays(date, 1) : date, hh = ((h % 24) + 24) % 24;
    const x = prev[`${d}T${String(hh).padStart(2, "0")}:00`]; if (!x) continue;
    const w = x.w[lead - 1], g = x.g[lead - 1];
    if (w != null) wind = Math.max(wind ?? -1, w); if (g != null) gust = Math.max(gust ?? -1, g);
  }
  return wind == null ? null : { wind, gust };
}
function prevFogFeat(pm, pb, r, lead) {
  const h0 = +r.time.slice(0, 2); let vis = null, rh = null, temp = null; const wl = [];
  for (let h = h0 - 3; h <= h0 + 2; h++) {
    const d = h < 0 ? addDays(r.date, -1) : h > 23 ? addDays(r.date, 1) : r.date, hh = ((h % 24) + 24) % 24, k = `${d}T${String(hh).padStart(2, "0")}:00`;
    const x = pm[k], y = pb[k]; if (!x && !y) continue;
    const pick = f => x?.[f]?.[lead - 1] ?? y?.[f]?.[lead - 1] ?? null;
    const v = pick("v"), rr = pick("h"), t = pick("t"), w = pick("w");
    if (h >= h0 - 1 && v != null) vis = Math.min(vis ?? 1e9, v);
    if (rr != null) rh = Math.max(rh ?? 0, rr);
    if (t != null) temp = Math.max(temp ?? -99, t);
    if (w != null) wl.push(w);
  }
  if (!wl.length) return null;
  return { vis, visLog: visLog(vis), rh, windMean: wl.reduce((a, b) => a + b, 0) / wl.length,
    airSeaPos: temp == null || r.sst == null ? null : Math.max(0, temp - r.sst), morning: h0 < 9 ? 1 : 0, midday: h0 >= 10 && h0 <= 13 ? 1 : 0 };
}
// 선행일별로 모델 점수와 조합 방식 고르기(공통)
function scoreLeads(rows, start, prev, probOf) {
  const leads = {};
  for (let lead = 1; lead <= 7; lead++) {
    const sc = Object.fromEntries(SKILL_MODELS.map(m => [m, { se: 0, n: 0 }])); const pairs = [];
    for (const r of rows) {
      if (r.date < start) continue;
      const ps = {};
      for (const m of SKILL_MODELS) { const v = probOf(m, r, lead); if (v != null) ps[m] = v; }
      if (Object.keys(ps).length < SKILL_MODELS.length) continue;
      for (const m of SKILL_MODELS) { sc[m].se += (ps[m] - r.y) ** 2; sc[m].n++; }
      pairs.push({ ps, y: r.y });
    }
    if (!pairs.length) continue;
    const brier = Object.fromEntries(SKILL_MODELS.map(m => [m, sc[m].se / sc[m].n]));
    const inv = (k) => { const w = Object.fromEntries(SKILL_MODELS.map(m => [m, 1 / brier[m] ** k])); const t = Object.values(w).reduce((a, b) => a + b, 0); for (const m in w) w[m] /= t; return w; };
    const best = SKILL_MODELS.reduce((a, b) => brier[a] <= brier[b] ? a : b);
    const cand = { [`${MODEL_KO[best]}만`]: Object.fromEntries(SKILL_MODELS.map(m => [m, m === best ? 1 : 0])),
      "단순 평균": Object.fromEntries(SKILL_MODELS.map(m => [m, 1 / SKILL_MODELS.length])), "정확도 가중": inv(1), "정확도 강한 가중": inv(4) };
    const score = Object.fromEntries(Object.entries(cand).map(([name, w]) => [name, pairs.reduce((s, x) => s + (SKILL_MODELS.reduce((a, m) => a + w[m] * x.ps[m], 0) - x.y) ** 2, 0) / pairs.length]));
    let chosen = Object.entries(score).sort((a, b) => a[1] - b[1])[0][0];
    if (chosen.endsWith("만") && score["정확도 강한 가중"] <= score[chosen] * 1.03) chosen = "정확도 강한 가중";
    const rate = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
    leads[lead] = { n: pairs.length, cancellations: pairs.filter(x => x.y).length, baseline: rd(pairs.reduce((a, x) => a + (rate - x.y) ** 2, 0) / pairs.length, 5),
      brier: Object.fromEntries(Object.entries(brier).map(([m, v]) => [m, rd(v, 5)])),
      methods: Object.fromEntries(Object.entries(score).map(([k, v]) => [k, rd(v, 5)])), chosen,
      weights: Object.fromEntries(Object.entries(cand[chosen]).map(([m, v]) => [m, rd(v, 3)])) };
  }
  return leads;
}
async function modelSkill(rows, omModel, fogRows, fogModel) {
  const start = rows.map(r => r.date).filter(d => d >= "2024-11-08").sort()[0];
  if (!start) return null;
  const end = addDays(TODAY, -1), prev = {};
  for (const m of SKILL_MODELS) { prev[m] = await omPrevRuns(m, addDays(start, -1), end); await sleep(500); }
  const leads = scoreLeads(rows, start, prev, (m, r, lead) => { const f = prevFeat(prev[m], r.date, r.time, lead); if (!f) return null;
    return predict(omModel, addEx({ ...r, wind: f.wind, gust: f.gust })); });
  // 안개: 같은 방법으로 시정·습도·기온·바람을 모델별 '며칠 전 예보'로 바꿔 다시 맞혀 본다
  const fogLeads = fogModel ? scoreLeads(fogRows, start, prev, (m, r, lead) => { const f = prevFogFeat(prev[m], prev.best_match, r, lead); if (!f) return null;
    return predict(fogModel, { ...r, ...f, vesselId: "all" }); }) : null;
  return { computedOn: TODAY, from: start, to: end, leads, fogLeads };
}

// ---------- 4. 모델: 로지스틱 회귀 (배별 절편 + 공통 기울기) ----------
const visLog = v => v == null ? null : Math.log10(Math.max(v, 50) / 1000);
const FEATS = {
  // dayWindEx·trend: 2년 실적 시간순 3구간 검증에서 오차 0.0155→0.0143, 헛경보 37→27 (2026-12-11)
  full: ["wind", "gust", "wave", "visLog", "kmaWind", "kmaWave", "windEx", "gustEx", "kmaRough", "dayWindEx", "trend"],
  om: ["wind", "gust", "wave", "visLog", "windEx", "gustEx", "dayWindEx", "trend"],
  fog: ["visLog", "rh", "windMean", "airSeaPos", "morning", "midday"], // midday: 안개 통제가 10~13시에 몰림(2년 124편 중 85편)
};
// 문턱 효과: 일정 세기를 넘는 만큼만 커지는 값, 기상청 예보가 주의보 수준인지
const addEx = r => Object.assign(r, { windEx: r.wind == null ? null : Math.max(0, r.wind - 9), gustEx: r.gust == null ? null : Math.max(0, r.gust - 13),
  kmaRough: r.kmaWind == null ? null : ((r.kmaWind >= 13 || (r.kmaWave ?? 0) >= 2.5) ? 1 : 0) });
// 달별 안개 결항 비율(앞뒤 달 포함, 전체 평균 쪽으로 당겨 안정화) → 로짓 기준값
function monthPrior(rows) {
  const n = new Array(12).fill(0), k = new Array(12).fill(0);
  for (const r of rows) { const m = +r.date.slice(5, 7) - 1; n[m]++; k[m] += r.y; }
  const all = k.reduce((a, b) => a + b, 0) / Math.max(1, n.reduce((a, b) => a + b, 0));
  const rate = n.map((_, m) => { let nn = 0, kk = 0; for (const [d, wt] of [[-1, .5], [0, 1], [1, .5]]) { const j = (m + d + 12) % 12; nn += n[j] * wt; kk += k[j] * wt; } return (kk + 150 * all) / (nn + 150); });
  return { rate, fn: r => { const p = Math.min(Math.max(rate[+r.date.slice(5, 7) - 1], 1e-4), 0.5); return Math.log(p / (1 - p)); } };
}
const WIND_LAMBDA = 0.5; // 같은 검증에서 1보다 0.5가 더 정확
const FOG_LAMBDA = 5; // 안개 결항은 드물어서 규제를 세게
const isFog = r => /시계|안개|시정/.test(r.reason || "");
function fogRule(r) { // 안개 학습 자료가 부족할 때만
  if (r.vis != null && r.vis < 1000) return 0.5;
  if (r.dewDep != null && r.dewDep < 1 && (r.windMean ?? 9) < 5) return 0.15;
  return 0.02;
}
const FEAT_KO = { dayWindEx: "그날 가장 센 바람", trend: "출항 뒤 바람 세짐", midday: "한낮 시간대(10~13시)", airSeaPos: "바다안개 조건(기온>수온)", windEx: "강풍 초과분", gustEx: "돌풍 초과분", kmaRough: "기상청 주의보 수준", dewDep: "이슬점 차", rh: "습도", airSea: "기온-수온 차", cloudLow: "낮은 구름", windMean: "평균 풍속", season: "계절(여름)", morning: "아침 시간", wind: "모델 풍속", gust: "모델 돌풍", wave: "모델 파고", visLog: "시정", kmaWind: "기상청 풍속", kmaWave: "기상청 파고" };
function featVec(r, names, stats, vessels) {
  const x = names.map((n, i) => r[n] == null ? 0 : (r[n] - stats.mean[i]) / stats.sd[i]);
  for (const v of vessels) x.push(r.vesselId === v ? 1 : 0);
  return x;
}
function fitLogit(rows, names, lamOverride) {
  const vessels = [...new Set(rows.map(r => r.vesselId))];
  const mean = names.map(n => { const v = rows.map(r => r[n]).filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; });
  const sd = names.map((n, i) => { const v = rows.map(r => r[n]).filter(x => x != null); const s = Math.sqrt(v.reduce((a, b) => a + (b - mean[i]) ** 2, 0) / Math.max(1, v.length)); return s || 1; });
  const stats = { mean, sd };
  const X = rows.map(r => featVec(r, names, stats, vessels)), Y = rows.map(r => r.y);
  // 뉴턴법(IRLS) + 약한 L2 규제
  const d = X[0].length, n = X.length, lam = lamOverride ?? +(process.env.LAMBDA ?? 1);
  let w = new Array(d).fill(0);
  for (let it = 0; it < 30; it++) {
    const H = Array.from({ length: d }, () => new Array(d).fill(0)), g = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const p = sig(dot(w, X[i]) + (rows[i].offset || 0)), q = Math.max(p * (1 - p), 1e-6), e = Y[i] - p, x = X[i];
      for (let a = 0; a < d; a++) { if (!x[a]) continue; g[a] += e * x[a]; const qa = q * x[a]; for (let b = 0; b < d; b++) if (x[b]) H[a][b] += qa * x[b]; }
    }
    for (let a = 0; a < d; a++) { H[a][a] += lam + 1e-6; g[a] -= lam * w[a]; }
    const step = solve(H, g); let mx = 0;
    for (let a = 0; a < d; a++) { w[a] += step[a]; mx = Math.max(mx, Math.abs(step[a])); }
    if (mx < 1e-6) break;
  }
  return { names, vessels, stats, w };
}
const sig = z => 1 / (1 + Math.exp(-z));
const logitP = p => { const q = Math.min(0.999, Math.max(0.001, p)); return Math.log(q / (1 - q)); };
// 공식 예보 상태(운항·검토)별 기본값 + 날씨 위험 기울기. 뉴턴법 + 약한 L2
function fitOff(rows, lam = 1) {
  const X = rows.map(r => [r.st === "operated" ? 1 : 0, r.st === "pending" ? 1 : 0, r.lp]);
  let w = [0, 0, 1];
  for (let it = 0; it < 30; it++) {
    const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], g = [0, 0, 0];
    rows.forEach((r, i) => { const x = X[i], p = sig(dot(w, x)), q = Math.max(p * (1 - p), 1e-6);
      for (let a = 0; a < 3; a++) { g[a] += (r.y - p) * x[a]; for (let b = 0; b < 3; b++) H[a][b] += q * x[a] * x[b]; } });
    for (let a = 0; a < 3; a++) { H[a][a] += lam; g[a] -= lam * (w[a] - (a === 2 ? 1 : 0)); }
    const step = solve(H, g); let mx = 0;
    for (let a = 0; a < 3; a++) { w[a] += step[a]; mx = Math.max(mx, Math.abs(step[a])); }
    if (mx < 1e-7) break;
  }
  return w;
}
const offProb = (w, st, p) => sig((st === "operated" ? w[0] : w[1]) + w[2] * logitP(p));
const offPick = (b, w, st, p) => b.method === "weather" ? p : b.method === "official" ? b.rate : offProb(w, st, p);
function solve(A, b) { // 가우스 소거
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const v = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / v; if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
function predict(model, r) {
  if (!model) return null;
  if (!model.vessels.includes(r.vesselId)) return null;
  return sig(dot(model.w, featVec(r, model.names, model.stats, model.vessels)) + (model.offsetFn ? model.offsetFn(r) : 0));
}
function ruleProb(r) { // 자료가 부족할 때만: 풍랑주의보 기준(14 m/s, 3 m) 근처
  const w = r.kmaWind ?? r.wind, h = r.kmaWave ?? r.wave;
  if (w == null && h == null) return null;
  if ((w ?? 0) >= 14 || (h ?? 0) >= 3) return 0.8;
  if ((w ?? 0) >= 11 || (h ?? 0) >= 2) return 0.35;
  return 0.05;
}
function evaluate(rows, pfn) {
  let n = 0, pos = 0, brier = 0, hit = 0, miss = 0, fa = 0, base = 0;
  for (const r of rows) { const p = pfn(r); if (p == null) continue; n++; pos += r.y; brier += (p - r.y) ** 2; if (p >= 0.5 && r.y) hit++; else if (p < 0.5 && r.y) miss++; else if (p >= 0.5 && !r.y) fa++; }
  return n ? { n, cancellations: pos, brier: +(brier / n).toFixed(4), hit, miss, falseAlarm: fa } : null;
}

// ---------- 메인 ----------
(async () => {
  const prev = readJSON("latest.json", null);
  const act = readJSON("actuals.json", { rows: {}, done: {} });
  const kmaArc = readJSON("kma-archive.json", {});

  // 1) KOMSA 공식: 당일 현황, 다음 날 예보, 확정 실적(최근 + 과거 채우기)
  if (act.schema !== 2) { act.rows = {}; act.done = {}; act.schema = 2; }
  const live = { today: null, tomorrow: null };
  live.today = await source("komsaToday", "KOMSA 당일 운항현황", komsaToday);
  live.tomorrow = await source("komsaTomorrow", "KOMSA 다음 날 운항예보", komsaTomorrow);
  // 잠깐 접속이 실패하면 직전 값을 그대로 쓴다(KOMSA 3시간, 기상청 12시간 안). 공식 표시가 깜빡이지 않게.
  const ageH = t => t ? (Date.now() - Date.parse(t)) / 3600e3 : Infinity;
  const keepNote = (key, t) => { const x = sources.find(y => y.key === key); if (x) x.error = `${x.error} · ${Math.round(ageH(t) * 60)}분 전 자료 사용`; };
  const lc = prev?.liveCache || {};
  if (!live.today && lc.today?.date === TODAY && ageH(lc.at) < 3) { live.today = lc.today; keepNote("komsaToday", lc.at); }
  if (!live.tomorrow && lc.tomorrow?.date && lc.tomorrow.date > TODAY && ageH(lc.at) < 3) { live.tomorrow = lc.tomorrow; keepNote("komsaTomorrow", lc.at); }
  // 다음 날 운항예보를 날짜별로 보관 (자정이 지나 당일 현황이 '정상'(기본값)만 보여줄 때 전날 예보의 '검토·결항·비운항'을 잃지 않도록)
  const memo = Object.fromEntries(Object.entries(prev?.forecastMemo || {}).filter(([d]) => d >= TODAY));
  if (live.tomorrow?.date && live.tomorrow.rows.length) memo[live.tomorrow.date] = { updated: live.tomorrow.updated,
    rows: Object.fromEntries(live.tomorrow.rows.map(r => [`${r.time}|${r.vessel}|${r.port}`, { status: r.status, reason: r.reason, outcome: r.outcome }])) };
  if (prev?.apiState?.date === TODAY) apiState = { ...prev.apiState };
  let rt = await source("roundTrip", "배 위치·섬 출발 시각(실제 운항기록)", () => movementInfo(prev?.roundTrip, live.today?.date === TODAY ? live.today.rows : []));
  if (!rt) rt = { offsets: prev?.roundTrip?.offsets || RT.defaultOffsetMin, basis: prev?.roundTrip?.basis || "기본값", patterns: prev?.roundTrip?.patterns || {}, computedOn: prev?.roundTrip?.computedOn || null, today: {}, live: {} };
  if (KEY && (apiState.blocked || !apiAllowed())) {
    const src = sources.find(x => x.key === "roundTrip"); src.ok = false;
    src.error = apiState.blocked ? "오늘 호출 한도 초과(429) · 저장된 값 사용, 자정 이후 재개" : `오늘 호출 예산(${API_DAILY_MAX}회) 소진 · 저장된 값 사용`;
  }
  await source("komsaConfirmed", "KOMSA 확정 운항실적", async () => {
    const missing = [];
    for (let i = 3; i <= CFG.historyDays; i++) { const d = addDays(TODAY, -i); if (!act.done[d]) missing.push(d); }
    const backfill = process.env.BACKFILL === "0" ? 0 : CFG.backfillPerRun;
    const hourly = nowKst().getUTCMinutes() < 15; // 지난 이틀 확정 실적은 한 시간에 한 번만 다시 확인
    for (const d of [...(hourly ? [addDays(TODAY, -1), addDays(TODAY, -2)] : []), ...missing.slice(0, backfill)]) {
      const rows = await komsaConfirmed(d);
      for (const k of Object.keys(act.rows)) if (k.startsWith(d + "|")) delete act.rows[k];
      for (const r of rows) act.rows[`${r.date}|${r.time}|${r.vessel}|${r.port}`] = r;
      if (d < addDays(TODAY, -2)) act.done[d] = rows.length;
    }
  });

  // 2) 기상청 해상예보: 최신 + 과거 발표분(학습용, 전날 17시 발표)
  let kmaNow = await source("kma", "기상청 단기 해상예보", kmaLatest);
  let kmaMidNow = await source("kmaMid", "기상청 중기 해상예보(서해남부)", kmaMid);
  const kc = prev?.kmaCache || {};
  if (!kmaNow && kc.short && ageH(kc.shortAt) < 12) { kmaNow = kc.short; keepNote("kma", kc.shortAt); }
  if (!kmaMidNow && kc.mid && ageH(kc.midAt) < 12) { kmaMidNow = kc.mid; keepNote("kmaMid", kc.midAt); }
  let warnNow = await source("kmaWarn", "기상청 풍랑·강풍 특보", kmaWarn);
  if (!warnNow && prev?.warnings?.list && ageH(prev.warnings.at) < 6) { warnNow = prev.warnings.list; keepNote("kmaWarn", prev.warnings.at); }
  if (warnNow && sources.find(x => x.key === "kmaWarn")?.ok) {
    const arc = readJSON("warn-archive.json", {});
    for (const w of warnNow) { const k = `${w.zoneId}|${w.type}|${w.level}|${w.issued}`; arc[k] ||= { ...w, firstSeen: new Date().toISOString() }; arc[k].lastSeen = new Date().toISOString(); }
    writeJSON("warn-archive.json", arc);
  }
  if (kmaMidNow?.length) { const arc = readJSON("kma-mid-archive.json", {}); arc[TODAY] ||= kmaMidNow; writeJSON("kma-mid-archive.json", arc); }
  await source("kmaArchive", "기상청 해상예보 과거 발표분", async () => {
    const dates = [...new Set(Object.values(act.rows).map(r => r.date))].filter(d => d < TODAY).sort().reverse();
    let n = 0;
    for (const d of dates) {
      const a = compact(addDays(d, -1)) + "1700";
      if (kmaArc[a]) continue;
      kmaArc[a] = await kmaIssue(a); n++;
      if (n >= CFG.kmaBackfillPerRun) break;
      await sleep(200);
    }
  });

  // 3) 모델 예보
  // 9일 예보는 3시간에 한 번만 새로 받고(모델 자체가 6시간마다 갱신), 실패하면 48시간 안의 저장본을 쓴다.
  // 저장본은 저장소가 아니라 GitHub Actions 캐시(cache/)에 둔다.
  const CACHE = path.join(ROOT, "cache"); fs.mkdirSync(CACHE, { recursive: true });
  const fcFile = path.join(CACHE, "om-forecast-10d.json");
  let fc = null; try { fc = JSON.parse(fs.readFileSync(fcFile, "utf8")); } catch {}
  const fcAge = fc ? Date.now() - Date.parse(fc.fetchedAt) : Infinity;
  let omNow = null;
  // 3시간 안에 받은 예보가 있으면 그대로 쓴다(모델은 6시간마다 새로 나옴)
  if (fcAge < 175 * 60e3) { omNow = fc.data; sources.push({ key: "om", name: "Open-Meteo 9일 예보(4개 모델)", ok: true, note: `저장본 사용(${Math.round(fcAge / 60e3)}분 전 받음)` }); }
  else {
    omNow = await source("om", "Open-Meteo 9일 예보(4개 모델)", omForecast);
    if (omNow) { try { fs.writeFileSync(fcFile, JSON.stringify({ fetchedAt: new Date().toISOString(), data: omNow })); } catch {} }
    else if (fc && fcAge < 48 * 3600e3) { // 한도 초과 등으로 못 받으면 48시간 안의 예보를 대신 쓴다
      omNow = fc.data;
      const src = sources.find(x => x.key === "om"); src.error = `${src.error} · ${Math.round(fcAge / 60e3)}분 전 저장본으로 표시`;
    }
  }
  const actRows = Object.values(act.rows);
  const histDates = actRows.map(r => r.date).filter(d => d < TODAY).sort();
  let omHist = null;
  if (histDates.length) {
    let status;
    omHist = await source("omHist", "Open-Meteo 과거 예보 아카이브", async () => {
      const result = await om.history(addDays(histDates[0], -1), addDays(TODAY, -1));
      status = result.status;
      return result.hourly;
    });
    // Report an outage/incomplete cache while still using the available training history.
    if (status) Object.assign(sources.at(-1), status, {
      error: status.ok ? undefined : (status.errors.join("; ") || "과거 자료 일부 누락").slice(0, 200),
    });
  }

  // 4) 학습 자료 만들기: 바람·파도 결항과 안개(시계제한) 결항을 따로 학습
  for (const r of actRows) if (r.status) r.outcome = classify(r.status);
  const all = [];
  for (const r of actRows) {
    if (r.date >= TODAY || !["cancelled", "operated"].includes(r.outcome)) continue;
    const f = omFeat(omHist, r.date, r.time); if (!f) continue;
    const k = kmaFor(kmaArc[compact(addDays(r.date, -1)) + "1700"] || [], r.date, +r.time.slice(0, 2));
    all.push({ date: r.date, time: r.time, vesselId: r.vesselId, port: r.port, reason: r.reason, cancelled: r.outcome === "cancelled",
      ...f, visLog: visLog(f.vis), kmaWind: k?.windMax ?? null, kmaWave: k?.waveMax ?? null });
    addEx(all.at(-1));
  }
  all.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  // 바람·파도 모델: 안개 결항은 빼고 학습
  const train = all.filter(r => !(r.cancelled && isFog(r))).map(r => ({ ...r, y: r.cancelled ? 1 : 0 }));
  // 안개 모델: 바람·파도 결항은 빼고 학습 (배와 무관하게 공통)
  const trainFog = all.filter(r => !(r.cancelled && !isFog(r))).map(r => ({ ...r, vesselId: "all", y: r.cancelled ? 1 : 0 }));
  const positives = train.filter(r => r.y).length, fogPositives = trainFog.filter(r => r.y).length;
  const enough = positives >= 8 && train.length >= 200;
  const enoughFog = fogPositives >= 10 && trainFog.length >= 300;

  // 시간순 검증: 앞 70% 날짜로 학습, 뒤 30%로 평가
  let validation = null, fogValidation = null, models = {};
  const ds = [...new Set(all.map(r => r.date))];
  const cut = ds[Math.floor(ds.length * 0.7)];
  if (enough) {
    const tr = train.filter(r => r.date < cut), te = train.filter(r => r.date >= cut);
    if (tr.filter(r => r.y).length >= 5 && te.length) {
      const mFull = fitLogit(tr, FEATS.full, WIND_LAMBDA), mOm = fitLogit(tr, FEATS.om, WIND_LAMBDA);
      const baseRate = tr.reduce((s, r) => s + r.y, 0) / tr.length;
      validation = {
        trainFrom: tr[0].date, trainTo: tr.at(-1).date, testFrom: te[0].date, testTo: te.at(-1).date,
        full: evaluate(te, r => predict(mFull, r)),
        omOnly: evaluate(te, r => predict(mOm, r)),
        kmaRule: evaluate(te.filter(r => r.kmaWind != null), ruleProb),
        baseRate: evaluate(te, () => baseRate),
      };
    }
    models.full = fitLogit(train, FEATS.full, WIND_LAMBDA);
    models.om = fitLogit(train, FEATS.om, WIND_LAMBDA);
  }
  if (enoughFog) {
    const tr = trainFog.filter(r => r.date < cut), te = trainFog.filter(r => r.date >= cut);
    if (tr.filter(r => r.y).length >= 5 && te.length) {
      const mpT = monthPrior(tr); tr.forEach(r => r.offset = mpT.fn(r));
      const mFog = fitLogit(tr, FEATS.fog, FOG_LAMBDA); mFog.offsetFn = mpT.fn;
      const mPrior = { names: [], vessels: ["all"], stats: { mean: [], sd: [] }, w: [0], offsetFn: mpT.fn };
      const baseRate = tr.reduce((s, r) => s + r.y, 0) / tr.length;
      fogValidation = { trainFrom: tr[0].date, trainTo: tr.at(-1).date, testFrom: te[0].date, testTo: te.at(-1).date,
        model: evaluate(te, r => predict(mFog, r)), monthOnly: evaluate(te, r => predict(mPrior, r)), visRule: evaluate(te, fogRule), baseRate: evaluate(te, () => baseRate) };
    }
    const mp = monthPrior(trainFog); trainFog.forEach(r => r.offset = mp.fn(r));
    models.fog = fitLogit(trainFog, FEATS.fog, FOG_LAMBDA); models.fog.offsetFn = mp.fn; models.fogMonthRate = mp.rate.map(x => rd(x * 100, 2));
    trainFog.forEach(r => delete r.offset);
  }

  // 기상 모델별 실력: 일주일에 한 번 다시 계산(실패하면 지난 결과 유지)
  // 모델 성적 계산은 20분쯤 걸려 별도 작업(skill.yml, SKILL_ONLY=1)에서 하고, 평소 수집은 결과만 읽는다
  let skill = readJSON("model-skill.json", null);
  if (process.env.SKILL_ONLY === "1") {
    if (!enough) { log("학습 자료 부족 → 모델 성적 계산 생략"); return; }
    const fresh = await modelSkill(train, models.om, trainFog, enoughFog ? models.fog : null);
    if (fresh?.leads && Object.keys(fresh.leads).length) { writeJSON("model-skill.json", fresh); log("모델 성적 저장", fresh.computedOn); }
    return;
  }
  // 출항까지 남은 실제 시간(일)으로 앞뒤 선행일의 방식을 비율대로 섞는다 → 자정에 확률이 갑자기 뛰지 않음
  const blendSkill = (leads, date, time) => {
    if (!leads) return null;
    const L = Math.min(7, Math.max(1, (Date.parse(`${date}T${time}:00+09:00`) - Date.now()) / 864e5));
    const lo = Math.floor(L), hi = Math.min(7, lo + 1), f = L - lo, a = leads[lo], b = leads[hi];
    if (!a || !b || lo === hi || f < 0.01) return a || b || null;
    const weights = {};
    for (const m of new Set([...Object.keys(a.weights), ...Object.keys(b.weights)])) weights[m] = (1 - f) * (a.weights[m] || 0) + f * (b.weights[m] || 0);
    return { weights, chosen: f < 0.5 ? a.chosen : b.chosen };
  };
  const weightsFor = (date, time) => blendSkill(skill?.leads, date, time);
  const fogWeightsFor = (date, time) => blendSkill(skill?.fogLeads, date, time);

  // 배별 실적 요약
  const vesselStats = [...new Set(actRows.map(r => r.vessel))].map(name => {
    const rs = actRows.filter(r => r.vessel === name && r.date < TODAY);
    const reasons = {}; for (const r of rs) if (r.outcome === "cancelled") reasons[r.reason || "기타"] = (reasons[r.reason || "기타"] || 0) + 1;
    return { vessel: name, total: rs.length, operated: rs.filter(r => r.outcome === "operated").length,
      cancelled: rs.filter(r => r.outcome === "cancelled").length, nonoperating: rs.filter(r => r.outcome === "nonoperating").length,
      from: rs.map(r => r.date).sort()[0] || null, reasons };
  }).sort((a, b) => b.total - a.total);

  // 5) 앞으로 9일 배편 목록 (8~9일 뒤는 모델 성적표가 없어 7일 전 성적을 그대로 쓴다)
  const days = [];
  const HORIZON = 9;
  for (let i = 0; i < HORIZON; i++) days.push(addDays(TODAY, i));
  function scheduleFor(date) {
    const L = live.today?.date === date ? live.today : live.tomorrow?.date === date ? live.tomorrow : null;
    if (L && L.rows.length) return { basis: L === live.today ? "KOMSA 당일 운항현황" : `KOMSA 다음 날 운항예보${live.tomorrow.updated ? " (" + live.tomorrow.updated + " 발표)" : ""}`,
      list: L.rows.map(r => { const f = L === live.today ? memo[date]?.rows?.[`${r.time}|${r.vessel}|${r.port}`] : null;
        return { ...r, official: { status: r.status, outcome: r.outcome, reason: r.reason || "", progress: r.progress || "", kind: L === live.today ? "today" : "tomorrow",
          forecast: f && f.outcome !== "operated" ? { status: f.status, reason: f.reason, outcome: f.outcome, updated: memo[date].updated } : null } }; }) };
    for (let w = 1; w <= 4; w++) {
      const d = addDays(date, -7 * w);
      const past = actRows.filter(r => r.date === d && r.outcome !== "nonoperating");
      if (past.length) return { basis: `${d} 같은 요일 시간표`, list: past.map(r => ({ ...r, date, official: null })) };
    }
    return { basis: "기본 시간표", list: CFG.fallbackSchedule.sailings.map(s => ({ ...s, date, vesselId: vid(s.vessel), official: null })) };
  }
  // 공통 도구: 시각→분, 같은 왕복 묶음
  const mins = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
  const tripIds = rs => { const cur = {}, id = new Map(); for (const r of [...rs].sort((a, b) => a.time.localeCompare(b.time))) { if (r.port === "목포" || cur[r.vessel] == null) cur[r.vessel] = r.time; id.set(r, r.vessel + "|" + cur[r.vessel]); } return id; };
  const gapBand = g => g <= 120 ? "~2시간" : g <= 240 ? "2~4시간" : "4시간~";
  // 지연 연쇄: 안개 등으로 늦게 떠난 배(정규 시각이 아닌 출항)가 다음 정규편까지 2시간이 안 되면 다음 편이 통제됐는지
  const dayNo = d => Date.parse(d + "T00:00:00Z") / 864e5;
  const slotDays = {}; for (const r of actRows) (slotDays[`${r.vessel}|${r.port}|${r.time}`] ||= []).push(dayNo(r.date));
  const isRegular = (r, date) => (slotDays[`${r.vessel}|${r.port}|${r.time}`] || []).filter(x => Math.abs(x - dayNo(date)) <= 60 && x !== dayNo(date)).length >= 8;
  const DELAY_GAP = 120;
  const MAIN_V = new Set(CFG.vessels.map(v => v.name)); // 이 항로 배만(관광선 증선 등 제외)
  const delayChain = (() => {
    const byDate = {}; for (const r of actRows) if (r.date < TODAY) (byDate[r.date] ||= []).push(r);
    const st = { tight: { n: 0, cancelled: 0 }, loose: { n: 0, cancelled: 0 } };
    for (const [d, rs] of Object.entries(byDate)) for (const r of rs) {
      if (r.outcome !== "operated" || /증회|증선/.test(r.status || "") || !MAIN_V.has(r.vessel) || isRegular(r, d)) continue;
      const z = rs.filter(q => q.vessel === r.vessel && mins(q.time) > mins(r.time) && isRegular(q, d) && ["operated", "cancelled"].includes(q.outcome)).sort((a, b) => a.time.localeCompare(b.time))[0];
      if (!z) continue;
      const c = st[mins(z.time) - mins(r.time) < DELAY_GAP ? "tight" : "loose"]; c.n++; if (z.outcome === "cancelled") c.cancelled++;
    }
    for (const c of Object.values(st)) c.rate = rd((c.cancelled + 1) / (c.n + 2), 3);
    return st;
  })();
  const MODEL_NAMES = MODEL_KO;
  const out = [];
  for (const date of days) {
    const sch = scheduleFor(date);
    sch.list = expandRoundTrips(sch.list, date, rt, date === live.today?.date);
    const sailings = sch.list.map(s => {
      const hour = +s.time.slice(0, 2);
      const k = kmaNow ? kmaFor(kmaNow.periods, date, hour) : null;
      const feats = {}, probs = {}, windProbs = {}, fogProbs = {};
      let fogP = null, fogF = null;
      if (omNow) {
        const fb = omFeat(omNow.best_match || Object.values(omNow)[0], date, s.time);
        if (fb) { fogF = fb; const r = { ...fb, date, vesselId: "all", visLog: visLog(fb.vis) }; fogP = enoughFog ? predict(models.fog, r) : fogRule(r); }
        for (const [mod, hourly] of Object.entries(omNow)) {
          const f = omFeat(hourly, date, s.time); if (!f) continue;
          feats[mod] = f;
          const r = addEx({ vesselId: s.vesselId, ...f, visLog: visLog(f.vis), kmaWind: k?.windMax ?? null, kmaWave: k?.waveMax ?? null });
          const pw = enough ? predict(k ? models.full : models.om, r) : ruleProb(r);
          windProbs[mod] = pw;
          const rf = { ...f, date, vesselId: "all", visLog: visLog(f.vis) };
          fogProbs[mod] = enoughFog ? predict(models.fog, rf) : fogRule(rf);
          probs[mod] = pw == null ? null : 1 - (1 - pw) * (1 - (fogProbs[mod] ?? fogP ?? 0));
        }
      }
      const main = feats.best_match || Object.values(feats)[0] || null;
      const pv = Object.values(probs).filter(p => p != null);
      const sk = weightsFor(date, s.time);
      const wv = Object.values(windProbs).filter(x => x != null);
      let pWind = wv.length ? wv.reduce((a, b) => a + b, 0) / wv.length : null; // 바람·파도 확률도 같은 방식
      if (sk) { let ws = 0, acc = 0; for (const [m, w] of Object.entries(sk.weights)) if (windProbs[m] != null && w > 0) { acc += w * windProbs[m]; ws += w; } if (ws > 0) pWind = acc / ws; }
      // 안개 확률도 안개 성적으로 고른 방식으로
      const skf = fogWeightsFor(date, s.time);
      const fv = Object.values(fogProbs).filter(x => x != null);
      if (fv.length) fogP = fv.reduce((a, b) => a + b, 0) / fv.length;
      if (skf) { let ws = 0, acc = 0; for (const [m, w] of Object.entries(skf.weights)) if (fogProbs[m] != null && w > 0) { acc += w * fogProbs[m]; ws += w; } if (ws > 0) fogP = acc / ws; }
      // 최종 확률 = 바람·파도(바람 성적 방식)와 안개(안개 성적 방식) 중 하나라도 일어날 확률
      let p = pWind != null ? 1 - (1 - pWind) * (1 - (fogP ?? 0)) : null;
      if (p == null) p = pv.length ? pv.reduce((a, b) => a + b, 0) / pv.length : (k ? ruleProb({ kmaWind: k.windMax, kmaWave: k.waveMax }) : null);
      // 비슷한 과거 배편
      let similar = [];
      if (main && train.length) {
        const sc = { wind: 4, wave: 0.6, kmaWave: 1, kmaWind: 4, visLog: 0.5 };
        const q = { ...main, visLog: visLog(main.vis), kmaWind: k?.windMax ?? null, kmaWave: k?.waveMax ?? null };
        similar = train.filter(r => r.vesselId === s.vesselId).map(r => {
          let d = 0, n = 0; for (const [f, s2] of Object.entries(sc)) { if (q[f] == null || r[f] == null) continue; d += ((q[f] - r[f]) / s2) ** 2; n++; }
          return { r, d: n ? Math.sqrt(d / n) : 99 };
        }).sort((a, b) => a.d - b.d).slice(0, 8).map(({ r }) => ({ date: r.date, time: r.time, y: r.y, wind: rd(r.wind), wave: rd(r.wave), kmaWind: r.kmaWind, kmaWave: r.kmaWave }));
      }
      return {
        time: s.time, vessel: s.vessel, vesselId: s.vesselId, port: s.port, out: s.port === "목포", route: s.route, approx: !!s.approx, via: s.via || null,
        official: s.official,
        live: date === TODAY ? (rt.live?.[`${s.vessel}|${s.via || s.time}`] || null) : null,
        flags: [
          ...(pv.length > 1 && Math.max(...pv) - Math.min(...pv) >= 0.4 ? ["disagree"] : []),
          // (기상청 중기 파고 3m 이상 → 주의 규칙은 11/8~11/29 실제 결과와 맞지 않아 뺌: 3m 이상 2일 통제 0편, 3m 미만 16일 통제 27%)
        ],
        method: sk ? sk.chosen : "단순 평균", fogMethod: skf ? skf.chosen : "단순 평균",
        p: p == null ? null : rd(p, 3), pWind: rd(pWind, 3), pFog: rd(fogP, 3),
        fog: fogF ? { visKm: fogF.vis == null ? null : rd(fogF.vis / 1000), dewDep: rd(fogF.dewDep), rh: rd(fogF.rh, 0), airSea: rd(fogF.airSea), cloudLow: rd(fogF.cloudLow, 0), wind: rd(fogF.windMean) } : null,
        pRange: pv.length > 1 ? [rd(Math.min(...pv), 3), rd(Math.max(...pv), 3)] : null,
        byModel: Object.fromEntries(Object.entries(probs).map(([m, v]) => [MODEL_NAMES[m] || m, v == null ? null : rd(v, 3)])),
        weather: main ? { wind: rd(main.wind), gust: rd(main.gust), wave: rd(main.wave), visKm: main.vis == null ? null : rd(main.vis / 1000) } : null,
        kma: k ? { wind: `${k.windMin}~${k.windMax}`, wave: `${k.waveMin}~${k.waveMax}`, waveMax: k.waveMax, sky: k.sky, part: k.part, kind: "단기", area: CFG.kmaZone.name }
          : (() => { const m = kmaMidNow && kmaFor(kmaMidNow, date, hour); return m ? { wind: null, wave: `${m.waveMin}~${m.waveMax}`, waveMax: m.waveMax, sky: m.sky, part: m.part, kind: "중기", area: CFG.kmaMidZone.name } : null; })(),
        similar,
      };
    });
    // 왕복 묶기: 모든 배는 목포에서 나가 섬을 들러 목포로 돌아온다.
    // 같은 배의 목포 출발편과 그 뒤 섬 출발편(들)을 한 왕복으로 묶어,
    //  - 확률: 아직 출항하지 않은 구간 중 가장 위험한 구간의 확률을 왕복 전체에 같이 쓴다
    //    (같은 날 2~3시간 차이라 날씨가 거의 같아서, 서로 독립으로 곱하면 위험을 부풀린다)
    //  - 공식: 한쪽이 통제·비운이면 아직 출항 안 한 다른 쪽도 '결항 예상'으로 표시한다
    const departed = x => /운항중|완료/.test(x.official?.progress || "") || (x.official?.kind === "today" && rt.live?.[`${x.vessel}|${x.via || x.time}`]?.state && rt.live[`${x.vessel}|${x.via || x.time}`].state !== "before");
    // (시험 후 뺀 규칙) '같은 날 바람 통제 이어짐'·'같은 날 안개 이어짐': 과거 실적으로는 앞 편 통제 뒤 뒤 편 통제 비율이 높지만(바람 95%, 안개 36%),
    // KOMSA가 뒤 편을 '정상'으로 남겨 둔 실시간 상황만 다시 보면 실제 통제가 바람 1/16, 안개 0/8편이었다(2026-11~12 저장 자료). 한꺼번에 통제한 날이 비율을 부풀림 → 쓰지 않음.
    // 지연 연쇄(오늘만): ① 12시 배 위치 기록에서 정규 시각보다 30분 넘게 지났는데 아직 출항 기록이 없는 배, ② KOMSA 당일 목록의 정규 시각이 아닌 출항
    if (date === TODAY && delayChain.tight.n >= 10) {
      const id = tripIds(sailings), late = [];
      const at = rt.liveDate === TODAY && rt.liveAt ? (() => { const k = new Date(Date.parse(rt.liveAt) + 9 * 3600e3); return k.getUTCHours() * 60 + k.getUTCMinutes(); })() : null;
      for (const x of sailings) {
        if (x.official && ["cancelled", "nonoperating"].includes(x.official.outcome)) continue;
        if (at != null && x.port === "목포" && !x.via && mins(x.time) <= at - 30 && Object.keys(rt.today || {}).some(k => k.startsWith(x.vessel + "|"))
          && !rt.today?.[`${x.vessel}|${x.time}|${x.port}`] && (!rt.live?.[`${x.vessel}|${x.time}`] || rt.live[`${x.vessel}|${x.time}`].state === "before")
          // 위치 기록이 빠지거나 늦게 들어오는 경우가 있어(12/11 헛경보) 두 가지를 더 본다:
          //  ① KOMSA에 같은 왕복의 뒤 구간이 '운항중·완료'면 늦지 않은 것
          //  ② 지난 지연 연쇄는 모두 안개 낀 날 → 그날 아침 안개 낌새(안개 확률 5% 이상, 모델 시정 1 km 미만, 시계제한 발표)가 있어야 함
          && !sailings.some(y => id.get(y) === id.get(x) && y.time > x.time && departed(y))
          && sailings.some(y => (mins(y.time) <= mins(x.time) + 60 && ((y.pFog ?? 0) >= 0.05 || (y.weather?.visKm ?? 99) < 1)) || (y.official && isFog({ reason: y.official.reason })))) {
          const lag = at - mins(x.time); // 최소 지연(실제는 더 늦을 수 있음)
          for (const y of sailings.filter(y => id.get(y) === id.get(x))) late.push({ v: x.vessel, trip: id.get(x), est: mins(y.time) + lag, from: x, lag, how: `12시 배 위치 기록에 ${x.time} 목포 출항이 아직 없음(${lag}분 이상 늦음)` });
        } else if (x.official?.kind === "today" && x.official.outcome === "operated" && !/증회|증선/.test(x.official.status || "") && !x.via && !isRegular(x, date) && (slotDays[`${x.vessel}|${x.port}|${x.time}`] || []).length < 3)
          late.push({ v: x.vessel, trip: id.get(x), est: mins(x.time), from: x, lag: null, how: `KOMSA 당일 목록에 정규 시각이 아닌 ${x.time} ${x.port} 출항` });
      }
      for (const v of [...new Set(late.map(l => l.v))]) {
        const L = late.filter(l => l.v === v), E = L.reduce((a, b) => b.est > a.est ? b : a), trips = new Set(L.map(l => l.trip));
        const z = sailings.filter(y => y.vessel === v && !trips.has(id.get(y)) && mins(y.time) > E.est && !(y.official && ["cancelled", "nonoperating"].includes(y.official.outcome))).sort((a, b) => a.time.localeCompare(b.time))[0];
        if (!z) continue;
        const gap = mins(z.time) - E.est; if (gap >= DELAY_GAP) continue;
        for (const y of sailings.filter(y => id.get(y) === id.get(z))) {
          if (departed(y) || (y.official && ["cancelled", "nonoperating"].includes(y.official.outcome)) || (y.p ?? 0) >= delayChain.tight.rate) continue;
          y.delayChain = { from: `${E.from.time} ${E.from.port}`, how: E.how, gap, n: delayChain.tight.n, cancelled: delayChain.tight.cancelled, rate: delayChain.tight.rate, before: y.p };
          y.p = delayChain.tight.rate;
        }
      }
    }
    const groups = [];
    for (const v of [...new Set(sailings.map(x => x.vessel))]) {
      let cur = null;
      for (const x of sailings.filter(y => y.vessel === v).sort((a, b) => a.time.localeCompare(b.time))) {
        if (x.port === "목포" || !cur) { cur = []; groups.push(cur); }
        cur.push(x);
      }
    }
    for (const g of groups) {
      if (g.length < 2) continue;
      const tag = g.map(x => `${x.time} ${x.port}`).join(" → ");
      const live = g.filter(x => !departed(x));
      const ps = live.map(x => x.p).filter(x => x != null);
      const pTrip = ps.length ? Math.max(...ps) : null;
      const flags = [...new Set(g.flatMap(x => x.flags || []))];
      // 공식 통제·비운 중 '아직 출항 안 한' 구간에 영향
      const stop = g.find(x => x.official && ["cancelled", "nonoperating"].includes(x.official.outcome)) || g.find(x => x.official?.outcome === "pending");
      for (const x of g) {
        x.trip = { legs: g.map(y => ({ time: y.time, port: y.port, p: y.p == null ? null : rd(y.pSelf ?? y.p, 3) })), text: tag };
        if (departed(x)) continue;
        x.pSelf = x.p;
        if (pTrip != null) x.p = rd(pTrip, 3);
        x.flags = flags;
        if (stop && stop !== x && !(x.official && ["cancelled", "nonoperating", "pending"].includes(x.official.outcome)))
          x.linked = { time: stop.time, port: stop.port, status: stop.official.status, reason: stop.official.reason || "", outcome: stop.official.outcome };
      }
    }
    // 대기 배(엔젤): 주력 배(퍼스트엔젤)가 그날 비운항·통제일 때나, 공식으로 실제 운항할 때만 보여준다
    const offMain = new Set(Object.values(CFG.standby || {}).filter(m => sailings.some(x => x.vessel === m && x.official && ["nonoperating", "cancelled"].includes(x.official.outcome))));
    const shown = sailings.filter(x => { const main = CFG.standby?.[x.vessel]; if (!main) return true;
      return offMain.has(main) || (x.official && !["nonoperating"].includes(x.official.outcome)); });
    // 짙은 안개 예보(참고 정보): 배가 다니는 05~21시 중 기상 모델(종합) 시정이 1 km 미만인 시간대
    let fogForecast = null;
    const bm = omNow?.best_match;
    if (bm) {
      const hrs = [];
      for (let h = 5; h <= 21; h++) { const x = bm[`${date}T${String(h).padStart(2, "0")}:00`]; if (x?.vis != null && x.vis < 1000) hrs.push({ h, vis: x.vis }); }
      if (hrs.length) fogForecast = { minKm: rd(Math.min(...hrs.map(x => x.vis)) / 1000, 1), from: hrs[0].h, to: hrs.at(-1).h, hours: hrs.length };
    }
    out.push({ date, scheduleBasis: sch.basis, sailings: shown, fogForecast });
  }

  // 5-1) 날짜 거리 보정(2~4일 뒤, 공식 발표 전 배편만)
  // 먼 날짜일수록 모델 바람이 약하게 나와(6일 전 예보가 하루 전보다 평균 3 m/s 낮음) 확률이 실제보다 낮았다.
  // 11/18~12/21 저장본(34일, 1374편)으로 날짜 하나씩 빼고 시험: 그대로 밀기는 오차가 가장 작았지만 바람 많은 철 자료뿐이라
  // 절반만 밀기를 씀 → 오차(Brier) 0.0914→0.0761, 20%↑ 맞힘 133→156(헛경보 13→42), 50%↑ 맞힘 94→119(헛경보 3→7).
  // 7~8일 뒤는 보정이 오히려 나빠서 넣지 않음. 계절이 바뀌면 lead-archive.json으로 다시 검증할 것.
  const LEAD_SHIFT = { a: 0.893, c: 0.078 };
  const leadOf = date => Math.round((Date.parse(date) - Date.parse(TODAY)) / 864e5);
  for (const d of out) {
    const L = leadOf(d.date); if (L < 2 || L > 4) continue;
    for (const x of d.sailings) {
      if (x.official || x.p == null) continue;
      x.pRaw = x.p; x.p = rd(sig(logitP(x.p) + LEAD_SHIFT.a + LEAD_SHIFT.c * (L - 3)), 3); x.leadAdj = L;
    }
  }
  // 날짜 거리별 확률 기록(하루 한 번, 12시 이후 첫 실행): 보정을 나중에 다시 검증하는 데 씀
  if (nowKst().getUTCHours() >= 12) {
    const la = readJSON("lead-archive.json", {});
    if (!la[TODAY]) {
      la[TODAY] = {};
      for (const d of out) { const L = leadOf(d.date); if (L < 1) continue;
        la[TODAY][d.date] = Object.fromEntries(d.sailings.filter(x => (x.pRaw ?? x.p) != null).map(x => [`${x.time}|${x.vessel}|${x.port}`, x.pRaw ?? x.p])); }
      writeJSON("lead-archive.json", la);
    }
  }

  // 5-2) 어제 공단이 결항·검토로 예보한 배가 오늘 현황에 '정상'으로 있을 때, 그 '정상'이 실제 결정인지 배편마다 따로 판단
  // 공단은 당일 현황을 한꺼번에 고치지 않는다(12/25: 첫배가 떠난 뒤에도 10:30편부터는 기본값 '정상'으로 남아 있다가 07:30에 통제).
  // 그래서 '다른 배가 떠났다·통제됐다'는 근거로 쓰지 않고, 그 배가 (1) 오늘 통제됐다가 정상으로 돌아왔거나 (2) 같은 왕복의 배가 이미 떠났을 때만 믿는다.
  {
    const key = s => `${s.time}|${s.vessel}|${s.port}`, isDep = s => /운항중|완료/.test(s.official?.progress || "");
    const before = new Map((prev?.days?.find(d => d.date === TODAY)?.sailings || []).map(s => [key(s), s.official]));
    for (const d of out) {
      if (d.date !== TODAY) continue;
      const id = tripIds(d.sailings);
      for (const s of d.sailings) {
        const O = s.official; if (O?.kind !== "today") continue;
        const b = before.get(key(s));
        O.stopped = O.outcome === "cancelled" || (b?.kind === "today" && (b.outcome === "cancelled" || !!b.stopped));
        O.confirmed = O.outcome === "operated" && (O.stopped || isDep(s) || d.sailings.some(y => id.get(y) === id.get(s) && isDep(y)));
      }
    }
  }

  // 5-3) 당일 '통제'가 풀려 다시 뜰 가능성
  // 대상: 첫배(08:30 전)부터 모두 바람·파도로 통제된 날의 10시 이후 통제편. 오후에 새로 시작된 통제는 풀린 적이 없어 제외.
  // 과거 61일 545편, 하루씩 빼고 시험: Brier 0.0997(평균만 쓰면 0.1839), 예측 50%→실제 53%, 29%→35%, 93%→88%.
  // 공단이 '내일 결항'으로 예보한 배는 78편 중 1편만 떠서 표시하지 않는다.
  let restart = null;
  {
    const HM = t => +t.slice(0, 2) * 60 + +t.slice(3, 5), CAP = 0.8; // 바람이 약한 재개 사례는 며칠뿐이라 80%까지만
    const byDay = {}; for (const r of all) (byDay[r.date] ||= []).push(r);
    const rs = [];
    for (const R of Object.values(byDay)) {
      const am = R.filter(r => r.time < "08:30");
      if (am.length < 3 || !am.every(r => r.cancelled && !isFog(r))) continue;
      for (const r of R) if (r.time >= "10:00" && r.wind != null) rs.push({ date: r.date, wind: r.wind, vesselId: "all", y: r.cancelled ? 0 : 1 });
    }
    const pos = rs.filter(r => r.y).length;
    if (pos >= 20 && rs.length - pos >= 20) {
      const m = fitLogit(rs, ["wind"], 1), edges = [0, 9, 10.5, 11.5, 12.5, 14, 99];
      restart = { rows: rs.length, days: new Set(rs.map(r => r.date)).size, resumed: pos,
        bins: edges.slice(0, -1).map((a, i) => { const v = rs.filter(r => r.wind >= a && r.wind < edges[i + 1]); return { from: a, to: edges[i + 1], n: v.length, resumed: v.filter(r => r.y).length, days: new Set(v.map(r => r.date)).size }; }) };
      const d = out.find(x => x.date === TODAY), S = (d?.sailings || []).filter(x => x.official?.kind === "today");
      const am = S.filter(x => x.time < "08:30" && x.official.outcome !== "nonoperating");
      if (am.length >= 3 && am.every(x => x.official.outcome === "cancelled" && !isFog({ reason: x.official.reason }))) {
        const id = tripIds(d.sailings), nowM = nowKst().getUTCHours() * 60 + nowKst().getUTCMinutes();
        for (const x of S) if (x.time >= "10:00" && x.official.outcome === "cancelled" && !isFog({ reason: x.official.reason }) && x.weather?.wind != null)
          x.pRestart = Math.min(CAP, predict(m, { wind: x.weather.wind, vesselId: "all" }));
        // 왕복은 함께 움직이므로 가장 낮은 값을 쓰고, 왕복의 앞 배 시각이 이미 지났으면 표시하지 않음
        for (const t of new Set(id.values())) {
          const L = d.sailings.filter(x => id.get(x) === t), v = L.filter(x => x.pRestart != null);
          const from = L.map(x => x.time).sort()[0], ok = v.length === L.length && HM(from) > nowM;
          // 정오 전 출발은 예측 30% 이상이던 14편 중 7편만 다시 떠서 50%까지만
          const q = rd(Math.min(from < "12:00" ? 0.5 : CAP, ...v.map(x => x.pRestart)), 3);
          for (const x of L) { x.pRestart = ok ? q : undefined; x.restartFrom = ok ? from : undefined; }
        }
      }
    }
  }

  // 6) 공식 발표 변화 감지 + 알림
  const prevMap = new Map();
  const norm = st => ({ "운항": "정상", "비운항": "비운", "결항": "통제" })[(st || "").trim()] || (st || "").trim();
  for (const d of prev?.days || []) for (const s of d.sailings) if (s.official && !s.via) prevMap.set(`${d.date}|${s.vessel}|${s.time}|${s.port}`, norm(s.official.status));
  const changes = [];
  if (prev) for (const d of out) for (const s of d.sailings) {
    if (!s.official || s.via) continue;
    const before = prevMap.get(`${d.date}|${s.vessel}|${s.time}|${s.port}`);
    if (before === norm(s.official.status)) continue;
    if (before === undefined && s.official.kind === "today") continue; // 날짜가 넘어가며 생긴 당일 목록은 제외
    changes.push({ at: new Date().toISOString(), date: d.date, time: s.time, vessel: s.vessel, port: s.port, from: before ?? null, to: s.official.status, reason: s.official.reason, outcome: s.official.outcome });
  }
  const changeLog = [...changes, ...(prev?.changeLog || [])].slice(0, 60);
  if (NTFY && changes.length) {
    const byDate = {};
    for (const c of changes) (byDate[c.date] ||= []).push(c);
    const lines = Object.entries(byDate).map(([d, cs]) => {
      const bad = cs.filter(c => c.outcome !== "operated");
      return `${d.slice(5).replace("-", "/")}: ` + (bad.length ? bad.map(c => `${c.time} ${c.vessel}(${c.port}) ${c.to}${c.reason ? "-" + c.reason : ""}`).join(", ") : `${cs.length}편 ${cs[0].to}`);
    });
    await source("ntfy", "휴대폰 알림", async () => {
      // JSON으로 보내야 제목에 한글을 쓸 수 있다
      const r = await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic: NTFY, title: "하의도 배편 공식 발표", message: lines.join("\n"), tags: ["ship"], click: "https://ysj1423-ops.github.io/hauido-ferry/" }) });
      if (!r.ok) throw new Error("HTTP " + r.status);
    });
  }

  // 연속 전면 통제 뒤 운항 재개 통계(가설 확인용): 하루 전체가 통제된 날이 2일 이상 이어진 다음 날 1편이라도 떴는지
  const dayCnt = {};
  for (const r of actRows) { if (r.date >= TODAY) continue; const x = dayCnt[r.date] ||= { o: 0, c: 0 }; if (r.outcome === "operated") x.o++; else if (r.outcome === "cancelled") x.c++; }
  const susp = d => dayCnt[d] && dayCnt[d].o === 0 && dayCnt[d].c > 0;
  const streakBefore = d => { let k = 0; while (susp(addDays(d, -(k + 1)))) k++; return k; };
  // 비교: 전면 통제 1일 뒤 vs 2일 이상 뒤, 다음 날 1편이라도 운항했는지(같은 기준으로 비교해야 의미가 있다)
  const resume = { after1: [0, 0], after2: [0, 0], cases: [] };
  for (const d of Object.keys(dayCnt).sort()) {
    const k = streakBefore(d); if (!k) continue;
    const g = resume[k >= 2 ? "after2" : "after1"]; g[0]++; if (dayCnt[d].o > 0) g[1]++;
    if (k >= 2) resume.cases.push({ date: d, streak: k, operated: dayCnt[d].o, cancelled: dayCnt[d].c });
  }

  // KOMSA 다음 날 운항예보 보관(처음 발표·마지막 발표, 그때의 날씨 예상 확률 포함) → 실제 확정 결과와 비교
  let fArc = readJSON("forecast-archive.json", null);
  if (!fArc) { try { fArc = JSON.parse(fs.readFileSync(path.join(ROOT, "seed", "forecast-archive.json"), "utf8")); } catch { fArc = {}; } } // 첫 실행: 지난 기록에서 복원한 자료로 시작
  if (live.tomorrow?.date && live.tomorrow.rows.length) {
    const d = live.tomorrow.date, day = out.find(x => x.date === d);
    const snap = { updated: live.tomorrow.updated, at: new Date().toISOString(), rows: Object.fromEntries(live.tomorrow.rows.map(r => {
      const sx = day?.sailings.find(x => x.time === r.time && x.vessel === r.vessel && x.port === r.port && !x.via);
      return [`${r.time}|${r.vessel}|${r.port}`, { status: r.status, reason: r.reason || "", p: sx?.pSelf ?? sx?.p ?? null }]; })) };
    fArc[d] ||= {}; fArc[d].first ||= snap; fArc[d].last = snap;
  }
  writeJSON("forecast-archive.json", fArc);
  const fCheck = { days: 0, matrix: {}, misses: [], byRisk: {} };
  for (const [d, a] of Object.entries(fArc)) {
    if (d >= TODAY || !a.last) continue;
    const acts = actRows.filter(r => r.date === d); if (!acts.length) continue;
    fCheck.days++;
    for (const [k, f] of Object.entries(a.last.rows)) {
      const [time, vessel, port] = k.split("|"), act = acts.find(r => r.time === time && r.vessel === vessel && r.port === port); if (!act) continue;
      const fs = classify(f.status), as = act.outcome;
      fCheck.matrix[fs] ||= {}; fCheck.matrix[fs][as] = (fCheck.matrix[fs][as] || 0) + 1;
      if (fs === "operated" && as === "cancelled") fCheck.misses.push({ date: d, time, vessel, port, reason: act.reason, p: f.p == null ? null : rd(f.p, 2) });
      if (fs === "operated" && f.p != null && ["operated", "cancelled"].includes(as)) { const b = f.p >= 0.5 ? "50% 이상" : f.p >= 0.2 ? "20~50%" : "20% 미만"; const x = fCheck.byRisk[b] ||= { n: 0, cancelled: 0 }; x.n++; if (as === "cancelled") x.cancelled++; }
    }
  }
  fCheck.misses = fCheck.misses.slice(-15);

  // 공식 예보 + 날씨 위험 → 결항 가능성
  // 지난 KOMSA 전날 마지막 예보('운항'·'검토')와 그때 이 사이트의 날씨 위험(p)으로 실제 통제 여부를 학습한다.
  // 결항 가능성 = sigmoid(상태별 기본값 + 기울기 × logit(p)). '결항·통제' 예보는 지금까지 모두 실제 통제라 제외.
  const offRows = [];
  for (const [d, a] of Object.entries(fArc)) {
    if (d >= TODAY || !a.last) continue;
    for (const [k, f] of Object.entries(a.last.rows)) {
      const [time, vessel, port] = k.split("|"), act = actRows.find(r => r.date === d && r.time === time && r.vessel === vessel && r.port === port);
      const st = classify(f.status);
      if (!act || f.p == null || !["operated", "cancelled"].includes(act.outcome) || !["operated", "pending"].includes(st)) continue;
      offRows.push({ date: d, st, lp: logitP(f.p), p: f.p, y: act.outcome === "cancelled" ? 1 : 0 });
    }
  }
  let offModel = null;
  const nPend = offRows.filter(r => r.st === "pending").length;
  if (offRows.length >= 100 && nPend >= 8) {
    const w = fitOff(offRows);
    // 하루씩 빼고 맞혀 보기(검증). 공식 상태별로 '공식만(지난 비율) / 날씨만 / 공식+날씨' 중 오차가 가장 작은 방법을 쓴다
    const ds = [...new Set(offRows.map(r => r.date))].sort(), M = ["official", "weather", "combined"];
    const err = { operated: { official: 0, weather: 0, combined: 0, n: 0 }, pending: { official: 0, weather: 0, combined: 0, n: 0 } };
    const rateOf = (tr, st) => { const x = tr.filter(r => r.st === st); return (x.reduce((s, r) => s + r.y, 0) + 1) / (x.length + 2); };
    for (const d of ds) {
      const tr = offRows.filter(r => r.date !== d), wd = fitOff(tr), R = { operated: rateOf(tr, "operated"), pending: rateOf(tr, "pending") };
      for (const r of offRows.filter(r => r.date === d)) { const e = err[r.st]; e.n++;
        e.official += (R[r.st] - r.y) ** 2; e.weather += (r.p - r.y) ** 2; e.combined += (offProb(wd, r.st, r.p) - r.y) ** 2; }
    }
    const cnt = st => { const x = offRows.filter(r => r.st === st); return { n: x.length, cancelled: x.filter(r => r.y).length, days: new Set(x.map(r => r.date)).size }; };
    const by = {};
    for (const st of ["operated", "pending"]) { const e = err[st];
      const brier = Object.fromEntries(M.map(m => [m, rd(e[m] / e.n, 4)]));
      by[st] = { ...cnt(st), brier, method: M.reduce((a, b) => brier[b] < brier[a] ? b : a), rate: rd(rateOf(offRows, st), 3) }; }
    offModel = { rows: offRows.length, days: ds.length, from: ds[0], to: ds.at(-1), w: w.map(x => rd(x, 3)), by,
      table: [0.02, 0.1, 0.2, 0.35, 0.5, 0.8].map(p => ({ p, operated: rd(offPick(by.operated, w, "operated", p), 3), pending: rd(offPick(by.pending, w, "pending", p), 3) })) };
  }
  if (offModel) {
    for (const d of out) {
    for (const x of d.sailings) {
      const O = x.official; if (!O || x.p == null) continue;
      if (/운항중|완료/.test(O.progress || "") || (O.kind === "today" && x.live && x.live.state && x.live.state !== "before")) continue;
      if (["cancelled", "nonoperating"].includes(O.outcome) || (x.linked && x.linked.outcome !== "pending")) continue;
      const F = O.confirmed ? null : O.forecast; // 실제 결정으로 확인된 '정상'이면 전날 예보는 무시
      if (O.kind === "today" && F && F.outcome !== "pending") continue;
      const st = O.outcome === "pending" || F?.outcome === "pending" || x.linked?.outcome === "pending" ? "pending" : O.outcome === "operated" ? "operated" : null;
      if (st) { x.pOff = rd(offPick(offModel.by[st], offModel.w, st, x.p), 3); x.pOffMethod = offModel.by[st].method; }
    }
    }
  }

  // 7) 저장 — 주요 자료(KOMSA 당일·다음 날, 기상청, 모델 예보)가 한꺼번에 실패하면 일시적인 접속 장애로 보고 이전 자료를 그대로 둔다
  const core = ["komsaToday", "komsaTomorrow", "kma", "om"];
  if (prev && core.every(k => sources.find(x => x.key === k && !x.ok))) {
    log("주요 자료가 모두 실패 → 이전 자료 유지", sources.filter(x => !x.ok).map(x => x.key + ":" + x.error).join(", "));
    return;
  }

  writeJSON("actuals.json", act);
  writeJSON("kma-archive.json", kmaArc);
  const latest = {
    generatedAt: new Date().toISOString(), today: TODAY,
    kmaIssued: kmaNow?.annc || null, kmaZone: CFG.kmaZone.name, point: CFG.point,
    liveCache: { at: (live.today && sources.find(x => x.key === "komsaToday")?.ok) ? new Date().toISOString() : (prev?.liveCache?.at || null), today: live.today, tomorrow: live.tomorrow },
    kmaCache: { short: kmaNow, shortAt: sources.find(x => x.key === "kma")?.ok ? new Date().toISOString() : (prev?.kmaCache?.shortAt || null),
      mid: kmaMidNow, midAt: sources.find(x => x.key === "kmaMid")?.ok ? new Date().toISOString() : (prev?.kmaCache?.midAt || null) },
    warnings: warnNow ? { at: sources.find(x => x.key === "kmaWarn")?.ok ? new Date().toISOString() : (prev?.warnings?.at || null), list: warnNow } : null,
    days: out, changeLog, sources, forecastMemo: memo, forecastCheck: fCheck, offModel, delayChain, resume, restart,
    openMeteoRequests: om.stats,
    model: {
      mode: enough ? "학습 모델" : "기본 규칙(학습 자료 부족)",
      trainRows: train.length, trainCancelled: positives, trainFrom: train[0]?.date || null, trainTo: train.at(-1)?.date || null,
      weights: enough ? Object.fromEntries(models.full.names.map((n, i) => [FEAT_KO[n], rd(models.full.w[i], 3)])) : null,
      validation,
      fog: { mode: enoughFog ? "학습 모델" : "기본 규칙(학습 자료 부족)", trainRows: trainFog.length, trainCancelled: fogPositives,
        weights: enoughFog ? Object.fromEntries(models.fog.names.map((n, i) => [FEAT_KO[n] || n, rd(models.fog.w[i], 3)])) : null, validation: fogValidation,
        monthRatePct: models.fogMonthRate || null },
    },
    vesselStats,
    modelSkill: skill ? { computedOn: skill.computedOn, from: skill.from, to: skill.to, leads: skill.leads, fogLeads: skill.fogLeads || null } : null,
    historyCoverage: { daysCollected: Object.keys(act.done).length, target: CFG.historyDays },
    roundTrip: { offsets: rt.offsets, basis: rt.basis, computedOn: rt.computedOn || null, patterns: rt.patterns || {}, live: rt.live || {}, todayDep: rt.today || {}, liveDate: rt.liveDate || null, liveAt: rt.liveAt || null },
    apiState,
    tomorrowIssued: live.tomorrow ? { date: live.tomorrow.date, updated: live.tomorrow.updated } : null,
  };
  writeJSON("latest.json", latest);
  log("done", { train: train.length, positives, enough, changes: changes.length, sources: sources.map(s => s.key + ":" + (s.ok ? "ok" : "fail")).join(" ") });
})().catch(e => { console.error(e); process.exit(1); });

function rd(v, n = 1) { if (v == null || !isFinite(v)) return null; const m = 10 ** n; return Math.round(v * m) / m; }

// 두 사이트 비교용: 같은 시각에 '내일' 배편 예측을 함께 저장한다.
//  - 이 사이트: docs/data/latest.json (날씨 결항 확률 p, 공식 상태)
//  - ChatGPT 사이트: /api/dashboard?cached=1 의 savedHorizonTrials (배별 오전·오후 등급과 근거 비율)
// 저장 위치: docs/compare/snapshots.json  (docs/data 는 건드리지 않음)
import fs from "fs";
import path from "path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(ROOT, "docs", "compare", "snapshots.json");
const GPT = "https://haeon-ferry.ysj1423.chatgpt.site/api/dashboard?cached=1";
const kst = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);
const TODAY = ymd(kst()), TOMORROW = ymd(new Date(kst().getTime() + 864e5));
const target = process.env.TARGET || TOMORROW;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };

const L = read(path.join(ROOT, "docs", "data", "latest.json"), null);
const day = L?.days?.find(d => d.date === target);
const ours = {};
for (const s of day?.sailings || []) ours[`${s.time}|${s.vessel}|${s.port}`] = { vesselId: s.vesselId, p: s.p ?? null, pOff: s.pOff ?? null, official: s.official?.status || null };

let theirs = null, error = null;
try {
  const r = await fetch(GPT, { headers: { "user-agent": "ferry-compare/1.0" }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const g = await r.json();
  theirs = {};
  // 같은 날짜·오전/오후가 여러 번 있으면 가장 늦게 만든 것
  const trials = (g.savedHorizonTrials || []).filter(t => t.period?.date === target).sort((a, b) => String(a.asOf).localeCompare(String(b.asOf)));
  for (const t of trials) for (const h of t.horizonTrial || []) {
    const e = h.evidence || {}, n = (e.normal || 0) + (e.cancelled || 0);
    theirs[`${h.vesselId}|${t.period.part}`] = { grade: h.grade, prob: n ? +(e.cancelled / n).toFixed(3) : null, lead: h.lead, asOf: t.asOf, wind: `${t.period.windMin}~${t.period.windMax}`, wave: `${t.period.waveMin}~${t.period.waveMax}` };
  }
} catch (e) { error = String(e.message || e); }

const all = read(OUT, {});
const snap = { at: new Date().toISOString(), oursGenerated: L?.generatedAt || null, ours, theirs, error };
all[target] ||= {};
all[target].first ||= snap;
all[target].last = snap;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(all));
console.log(`${target} 저장 · 이 사이트 ${Object.keys(ours).length}편 · ChatGPT ${theirs ? Object.keys(theirs).length + "항목" : "실패 " + error}`);

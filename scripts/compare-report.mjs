// 저장해 둔 두 사이트 예측(전날 마지막 저장분)을 KOMSA 확정 실적과 맞춰 채점한다.
// 결과: docs/compare/report.json  (docs/compare.html 에서 보여줌)
import fs from "fs";
import path from "path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const snaps = read(path.join(ROOT, "docs", "compare", "snapshots.json"), {});
const acts = Object.values(read(path.join(ROOT, "docs", "data", "actuals.json"), { rows: {} }).rows);
const part = t => t < "12:00" ? "오전" : "오후"; // 기상청 해상예보 오전(0~12시)·오후(12~24시)
const notWeather = r => /안개|시정|정비|기타|선박|고장/.test(r || "");

const blank = () => ({ n: 0, cancelled: 0, brier: 0, hit: 0, alarm: 0, falseAlarm: 0, correct: 0 });
const add = (m, prob, warn, y) => { m.n++; m.cancelled += y; m.brier += (prob - y) ** 2; if (warn) { m.alarm++; if (y) m.hit++; else m.falseAlarm++; } if (warn === !!y) m.correct++; };
const fin = m => ({ ...m, brier: m.n ? +(m.brier / m.n).toFixed(4) : null, accuracy: m.n ? +(m.correct / m.n).toFixed(3) : null });

const res = { ours: blank(), theirs: blank(), komsa: blank(), weatherOnly: { ours: blank(), theirs: blank() } };
const days = [], rows = [];
for (const [date, s] of Object.entries(snaps).sort()) {
  const snap = s.last; if (!snap?.theirs) continue;
  const A = acts.filter(r => r.date === date && ["operated", "cancelled"].includes(r.outcome)); if (!A.length) continue;
  let used = 0;
  for (const a of A) {
    const o = snap.ours[`${a.time}|${a.vessel}|${a.port}`], t = snap.theirs[`${a.vesselId}|${part(a.time)}`];
    if (!o || o.p == null || !t || t.prob == null) continue; // 둘 다 예측이 있는 배편만(공정 비교)
    const y = a.outcome === "cancelled" ? 1 : 0;
    const oWarn = o.p >= 0.5, tWarn = t.grade === "high";
    add(res.ours, o.p, oWarn, y); add(res.theirs, t.prob, tWarn, y);
    if (o.official) { const k = /통제|결항/.test(o.official) ? 1 : /검토/.test(o.official) ? 0.5 : 0; add(res.komsa, k, k >= 0.5, y); }
    if (!(y && notWeather(a.reason))) { add(res.weatherOnly.ours, o.p, oWarn, y); add(res.weatherOnly.theirs, t.prob, tWarn, y); }
    rows.push({ date, time: a.time, vessel: a.vessel, port: a.port, actual: y ? `통제(${a.reason || "사유 없음"})` : "운항", ours: o.p, oursOfficial: o.official, theirsGrade: t.grade, theirsProb: t.prob });
    used++;
  }
  if (used) days.push({ date, n: used, savedAt: snap.at });
}
const out = { generatedAt: new Date().toISOString(), days, ours: fin(res.ours), theirs: fin(res.theirs), komsa: fin(res.komsa),
  weatherOnly: { ours: fin(res.weatherOnly.ours), theirs: fin(res.weatherOnly.theirs) }, rows: rows.slice(-300),
  pending: Object.keys(snaps).filter(d => !days.find(x => x.date === d)).sort() };
fs.writeFileSync(path.join(ROOT, "docs", "compare", "report.json"), JSON.stringify(out));
console.log(`채점 ${days.length}일 · ${res.ours.n}편 · 이 사이트 오차 ${out.ours.brier} · ChatGPT 오차 ${out.theirs.brier}`);

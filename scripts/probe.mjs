// 진단용(1회): KOMSA 다음 날 운항예보 표의 한 줄 모양 확인
const h = await (await fetch("https://komsa.or.kr/prog/tmmrwSailing/kor/sub03_0207/list.do?searchJbcd=F")).text();
const rows = [...h.matchAll(/<tr[^>]*>[\s\S]*?<\/tr>/g)].map(m => m[0]).filter(r => r.includes("천사1호"));
console.log("ROWS", rows.length);
for (const r of rows.slice(0, 2)) console.log("ROW", r.replace(/\s+/g, " ").slice(0, 1200));
const legend = h.match(/status[0-9][^"']*/g); console.log("CLASSES", [...new Set(legend || [])].join(" "));

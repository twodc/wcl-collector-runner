// 확인용 일회성 스크립트 (수집기와 별개, 아무것도 저장하지 않음)
// 옴니움 장서 5줄(Overload=핵심 룬 ×2, Residual Energy=Lingering ×2, Echoes=지연 폭발)을 추론할 수 있는지 본다
import fs from "node:fs";
import path from "node:path";

const API_URL = "https://www.warcraftlogs.com/api/v2/client";
const RL = "rateLimitData { pointsSpentThisHour }";
const RANK_DIR = path.resolve(process.env.RANKINGS_DIR ?? "rankings-repo/rankings");
const out = [];
const log = (...a) => { const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "); console.log(s); out.push(s); };
const r0 = await fetch("https://www.warcraftlogs.com/oauth/token", { method: "POST",
  headers: { Authorization: "Basic " + Buffer.from(`${process.env.WCL_CLIENT_ID}:${process.env.WCL_CLIENT_SECRET}`).toString("base64"),
    "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
const T = (await r0.json()).access_token;
async function q(query, variables = {}) {
  const res = await fetch(API_URL, { method: "POST", headers: { Authorization: `Bearer ${T}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }) });
  const b = await res.json();
  if (b.errors?.length) throw new Error(b.errors.map((e) => e.message).join("; ").slice(0, 300));
  return b.data;
}
const spent = async () => (await q(`{ ${RL} }`)).rateLimitData.pointsSpentThisHour;
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

const files = [];
(function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(p); } })(RANK_DIR);
const pick = (kind, n, skip, off) => files.filter((f) => f.includes(`/${kind}/`)).filter((_, i) => i % skip === off).slice(0, n)
  .map((f) => { const r = JSON.parse(fs.readFileSync(f, "utf8")); const e = r.rankings.find((x) => x.report?.code);
    return { kind, code: e.report.code, fid: e.report.fightID }; });
const picks = [...pick("mplus", 4, 71, 11), ...pick("raid", 3, 113, 7)];

const start = await spent();
const echoNames = new Map();
const rows = [];
for (const p of picks) {
  const md = await q(`query($code:String!){ reportData { report(code:$code) {
      masterData { abilities { gameID name type } actors(type:"Player") { id subType } } } } }`, { code: p.code });
  const abil = md.reportData.report.masterData.abilities;
  const pickIds = (re) => abil.filter((a) => a.gameID > 1200000 && re.test(a.name ?? "")).map((a) => a.gameID);
  const core = pickIds(/unleashed fire|void-touched orbs/i);
  const ling = pickIds(/^rune of lingering$/i);
  const echo = pickIds(/echo|residual|overload/i);
  for (const a of abil) if (echo.includes(a.gameID)) echoNames.set(a.gameID, a.name);
  const nameOf = new Map(abil.map((a) => [a.gameID, a.name]));
  const cls = new Map(md.reportData.report.masterData.actors.map((a) => [a.id, a.subType]));
  const ids = [...core, ...ling, ...echo];
  const per = new Map();
  const get = (id) => { if (!per.has(id)) per.set(id, { core: [], coreAll: 0, coreName: new Set(), ling: [], lingAll: 0, echo: {} }); return per.get(id); };
  let st = null, pages = 0;
  do {
    const d = await q(`query($code:String!,$fid:Int!,$flt:String!,$st:Float){ reportData { report(code:$code) {
        events(fightIDs:[$fid], dataType:All, filterExpression:$flt, limit:10000, startTime:$st) { data nextPageTimestamp } } } }`,
      { code: p.code, fid: p.fid, flt: `ability.id IN (${ids.join(",")})`, st });
    const ev = d.reportData.report.events;
    for (const e of ev.data ?? []) {
      if (!cls.has(e.sourceID)) continue;
      const x = get(e.sourceID);
      const amt = (e.amount ?? 0) + (e.absorbed ?? 0) + (e.overheal ?? 0);
      if (core.includes(e.abilityGameID) && (e.type === "damage" || e.type === "heal")) {
        x.coreAll++; x.coreName.add(nameOf.get(e.abilityGameID)); if (e.hitType === 1 && e.type === "damage" && amt > 0) x.core.push(amt);
      } else if (ling.includes(e.abilityGameID) && (e.type === "damage" || e.type === "heal")) {
        x.lingAll++; if (e.hitType === 1 && e.type === "damage" && amt > 0) x.ling.push(amt);
      } else if (echo.includes(e.abilityGameID)) {
        const k = `${nameOf.get(e.abilityGameID)}#${e.abilityGameID}:${e.type}`; x.echo[k] = (x.echo[k] ?? 0) + 1;
      }
    }
    st = ev.nextPageTimestamp ?? null; pages++;
  } while (st && pages < 6);
  for (const [id, x] of per) {
    const c = median(x.core), l = median(x.ling);
    rows.push({ kind: p.kind, cls: cls.get(id), core: [...x.coreName].join("/"), coreN: x.coreAll, lingN: x.lingAll,
      coreMed: c, lingMed: l, ratio: c && l ? +(c / l).toFixed(2) : null, echo: x.echo });
  }
  log(`[${p.kind}] 페이지 ${pages}, 핵심 ID ${core.length}, Lingering ID ${ling.length}, 후보 ID ${echo.length}`);
}
log("포인트 사용:", +((await spent()) - start).toFixed(1), "전투", picks.length);
log("후보 주문 이름(echo/residual/overload):", [...echoNames].map(([i, n]) => `${i}=${n}`));
rows.sort((a, b) => (a.ratio ?? 99) - (b.ratio ?? 99));
for (const r of rows) log(`${r.kind} ${r.cls} | ${r.core} ${r.coreN}회 중앙값 ${r.coreMed} | Lingering ${r.lingN}회 중앙값 ${r.lingMed} | 비율 ${r.ratio} | ${JSON.stringify(r.echo)}`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + out.join("\n") + "\n```\n");

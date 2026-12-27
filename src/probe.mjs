// 확인용 일회성 스크립트 (수집기와 별개, 아무것도 저장하지 않음)
// 옴니움 장서 룬 효과를 전투마다 가장 싸게 받는 방법과 비용을 잰다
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
async function measure(query, vars) {
  const b = await spent();
  const d = await q(query.replace(/}\s*$/, ` ${RL} }`), vars);
  return { d, cost: +(d.rateLimitData.pointsSpentThisHour - b).toFixed(2) };
}
const rlCost = -( (await spent()) - (await spent()) );
log("RL만 묻는 조회 비용", rlCost);

const RUNE_NAMES = /^(rune of .*|void-touched orbs|void-touched|unleashed fire|self-mending|void-tainted shell|lynxlike reflexes|lingering|critical power|burning haste|masterful cunning|versatile warrior|overload|residual energy|echoes|critical mass|empowerment)$/i;

// 표본: 신성 성기사·잠행 도적이 아닌 전문화의 1위 전투 (쐐기 3, 레이드 2)
const files = [];
(function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(p); } })(RANK_DIR);
const pick = (kind, n, skip) => files.filter((f) => f.includes(`/${kind}/`) && !/Paladin-Holy|Rogue-Subtlety/.test(f))
  .filter((_, i) => i % skip === 3).slice(0, n).map((f) => { const r = JSON.parse(fs.readFileSync(f, "utf8")); const e = r.rankings.find((x) => x.report?.code);
    return { kind, spec: `${r.classSlug}-${r.specSlug}`, code: e.report.code, fid: e.report.fightID }; });
const picks = [...pick("mplus", 3, 97), ...pick("raid", 2, 151)];

const costs = { abilities: [], filtered: [], tableSource: [] };
const coverage = [];
for (const p of picks) {
  // 1) 이 로그의 주문 목록에서 룬 이름인 주문 ID 찾기 (+ 플레이어 목록)
  const a = await measure(`query($code:String!){ reportData { report(code:$code) {
      masterData { abilities { gameID name } actors(type:"Player") { id name subType } } } } }`, { code: p.code });
  costs.abilities.push(a.cost);
  const abil = a.d.reportData.report.masterData.abilities.filter((x) => x.gameID > 1200000 && RUNE_NAMES.test(x.name ?? ""));
  const ids = abil.map((x) => x.gameID);
  const nameOf = new Map(abil.map((x) => [x.gameID, x.name]));
  const actors = new Map(a.d.reportData.report.masterData.actors.map((x) => [x.id, x.subType]));
  // 2) 그 주문들만 걸러서 이벤트 받기 (버프·피해·치유 모두)
  const filter = `ability.id IN (${ids.join(",")})`;
  let per = new Map(), pages = 0, cost = 0, start = null;
  do {
    const r = await measure(`query($code:String!,$fid:Int!,$flt:String!,$st:Float){ reportData { report(code:$code) {
        events(fightIDs:[$fid], dataType:All, filterExpression:$flt, limit:10000, startTime:$st) { data nextPageTimestamp } } } }`,
      { code: p.code, fid: p.fid, flt: filter, st: start });
    cost += r.cost; pages++;
    const ev = r.d.reportData.report.events;
    for (const e of ev.data ?? []) {
      const who = actors.has(e.sourceID) ? e.sourceID : (actors.has(e.targetID) && e.type?.includes("buff") ? e.targetID : null);
      if (who == null) continue;
      if (!per.has(who)) per.set(who, new Set());
      per.get(who).add(nameOf.get(e.abilityGameID) ?? e.abilityGameID);
    }
    start = ev.nextPageTimestamp ?? null;
  } while (start && pages < 5);
  costs.filtered.push({ kind: p.kind, cost, pages, players: actors.size, runeIds: ids.length });
  coverage.push({ kind: p.kind, spec: p.spec, players: actors.size,
    perPlayer: [...actors].map(([id, cls]) => `${cls}: ${[...(per.get(id) ?? [])].sort().join(", ") || "(없음)"}`) });
  // 3) 비교: 버프 표를 사람별로 (viewBy Source)
  try {
    const t = await measure(`query($code:String!,$fid:Int!){ reportData { report(code:$code) {
        table(fightIDs:[$fid], dataType:Buffs, viewBy:Source) } } }`, { code: p.code, fid: p.fid });
    costs.tableSource.push(t.cost);
  } catch (e) { costs.tableSource.push("실패: " + e.message.slice(0, 80)); }
}
log("주문 목록 조회 비용:", costs.abilities);
log("룬 효과만 거른 이벤트 비용:", costs.filtered);
log("버프 표(사람별) 비용:", costs.tableSource);
for (const c of coverage) { log(`[${c.kind}] ${c.spec} 전투, ${c.players}명`); for (const l of c.perPlayer) log("  " + l); }
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + out.join("\n") + "\n```\n");

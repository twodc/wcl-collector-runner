// 비용 측정용 일회성 스크립트 (수집기와 별개). 데이터를 저장하지 않고 결과만 로그와 실행 요약에 남긴다.
// 1) 순위 원본(includeCombatantInfo)에 실제 스탯·오라가 있는지 필드 이름만 확인
// 2) 전투 시작 정보(CombatantInfo)만 받을 때 1건당 포인트와, 스탯·오라가 들어 있는지 확인
import fs from "node:fs";
import path from "node:path";

const API_URL = "https://www.warcraftlogs.com/api/v2/client";
const RL = "rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }";
const RANK_DIR = path.resolve(process.env.RANKINGS_DIR ?? "rankings-repo/rankings");
const out = [];
const log = (...a) => { const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "); console.log(s); out.push(s); };

async function token() {
  const res = await fetch("https://www.warcraftlogs.com/oauth/token", {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${process.env.WCL_CLIENT_ID}:${process.env.WCL_CLIENT_SECRET}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error("토큰 요청 실패 HTTP " + res.status);
  return (await res.json()).access_token;
}
const T = await token();
async function q(query, variables = {}) {
  const res = await fetch(API_URL, { method: "POST", headers: { Authorization: `Bearer ${T}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }) });
  const b = await res.json();
  if (b.errors?.length) throw new Error(b.errors.map((e) => e.message).join("; ").slice(0, 200));
  return b.data;
}
const spent = async () => (await q(`{ ${RL} }`)).rateLimitData.pointsSpentThisHour;
async function measure(label, query, vars) {
  const before = await spent();
  const d = await q(query.replace(/}\s*$/, ` ${RL} }`), vars);
  const after = d.rateLimitData.pointsSpentThisHour;
  return { d, cost: +(after - before).toFixed(2) };
}

// RL만 묻는 조회 자체의 비용
const a0 = await spent(); const a1 = await spent();
log("RL 조회 비용", +(a1 - a0).toFixed(2), "| 시작 시점 사용", a1);

// 표본: 쐐기 3건, 레이드 3건 (서로 다른 던전·보스의 1위)
const files = [];
(function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(p); } })(RANK_DIR);
const picks = { mplus: [], raid: [] };
for (const f of files.sort()) {
  const r = JSON.parse(fs.readFileSync(f, "utf8"));
  const e = r.rankings.find((x) => x.report?.code && x.report.fightID != null);
  if (!e || picks[r.kind].length >= 3 || picks[r.kind].some((p) => p.enc === r.encounterId)) continue;
  picks[r.kind].push({ enc: r.encounterId, code: e.report.code, fid: e.report.fightID, cls: r.classSlug, spec: r.specSlug, diff: r.difficulty });
}

// 1) 순위 원본 한 건: 어떤 필드가 오는지
{
  const p = picks.raid[0];
  const { d, cost } = await measure("rank", `query($e:Int!,$c:String!,$s:String!,$df:Int){ worldData { encounter(id:$e) {
      characterRankings(className:$c, specName:$s, difficulty:$df, includeCombatantInfo:true, page:1) } } }`,
    { e: p.enc, c: p.cls, s: p.spec, df: p.diff });
  const r0 = d.worldData.encounter.characterRankings.rankings[0];
  log("순위 원본 필드:", Object.keys(r0), "| 비용", cost);
  log("순위 gear[0] 필드:", Object.keys(r0.gear?.[0] ?? {}), "| talents[0] 필드:", Object.keys(r0.talents?.[0] ?? {}));
  const flat = JSON.stringify(r0);
  log("순위에 스탯 단어 있음?", ["crit", "haste", "mastery", "versatility", "auras", "stats"].map((k) => `${k}:${flat.toLowerCase().includes(k)}`).join(" "));
}

// 2) 전투 시작 정보만
const costs = { events: [], playerDetails: [] };
for (const kind of ["mplus", "raid"]) {
  for (const p of picks[kind]) {
    const ev = await measure("ev", `query($code:String!,$fid:Int!){ reportData { report(code:$code) {
        events(fightIDs:[$fid], dataType:CombatantInfo, limit:100) { data nextPageTimestamp } } } }`, { code: p.code, fid: p.fid });
    const data = ev.d.reportData.report.events.data ?? [];
    costs.events.push({ kind, cost: ev.cost, players: data.length, more: ev.d.reportData.report.events.nextPageTimestamp != null });
    const pd = await measure("pd", `query($code:String!,$fid:Int!){ reportData { report(code:$code) {
        playerDetails(fightIDs:[$fid], includeCombatantInfo:true) } } }`, { code: p.code, fid: p.fid });
    costs.playerDetails.push({ kind, cost: pd.cost });
    if (kind === "mplus" && p === picks.mplus[0] && data[0]) {
      const e0 = data[0];
      log("CombatantInfo 필드:", Object.keys(e0));
      log("오라 수(사람별):", data.map((x) => x.auras?.length ?? 0));
      log("첫 사람 오라 이름 예:", (e0.auras ?? []).slice(0, 12).map((a) => a.name ?? a.ability));
      log("오라 항목 필드:", Object.keys(e0.auras?.[0] ?? {}));
    }
  }
}
log("CombatantInfo 이벤트 비용:", costs.events);
log("playerDetails 비용:", costs.playerDetails);
log("끝 시점 사용", await spent());
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + out.join("\n") + "\n```\n");

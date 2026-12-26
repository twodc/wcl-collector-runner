// 확인용 일회성 스크립트 (수집기와 별개, 아무것도 저장하지 않음)
// 옴니움 장서(룬) 선택 정보가 WCL 공개 API 어디에 있는지 본다
import fs from "node:fs";
import path from "node:path";

const API_URL = "https://www.warcraftlogs.com/api/v2/client";
const RANK_DIR = path.resolve(process.env.RANKINGS_DIR ?? "rankings-repo/rankings");
const out = [];
const log = (...a) => { const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "); console.log(s); out.push(s); };
const res0 = await fetch("https://www.warcraftlogs.com/oauth/token", {
  method: "POST",
  headers: { Authorization: "Basic " + Buffer.from(`${process.env.WCL_CLIENT_ID}:${process.env.WCL_CLIENT_SECRET}`).toString("base64"),
    "Content-Type": "application/x-www-form-urlencoded" },
  body: "grant_type=client_credentials",
});
const T = (await res0.json()).access_token;
async function q(query, variables = {}) {
  const res = await fetch(API_URL, { method: "POST", headers: { Authorization: `Bearer ${T}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }) });
  const b = await res.json();
  if (b.errors?.length) throw new Error(b.errors.map((e) => e.message).join("; ").slice(0, 300));
  return b.data;
}

// 1) 스키마에서 룬·장서 관련 이름 찾기
try {
  const d = await q(`{ __schema { types { name fields { name } } } }`);
  const hits = [];
  for (const t of d.__schema.types) {
    if (/rune|folio|omni|power/i.test(t.name)) hits.push(`type ${t.name}`);
    for (const f of t.fields ?? []) if (/rune|folio|omni|customPower/i.test(f.name)) hits.push(`${t.name}.${f.name}`);
  }
  log("스키마 검색:", hits.length ? hits : "없음");
} catch (e) { log("스키마 조회 실패:", e.message); }

// 2) 전투 시작 정보의 customPowerSet 등 내용 (쐐기 2건, 레이드 1건)
const files = [];
(function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(p); } })(RANK_DIR);
const picks = [];
for (const kind of ["mplus", "mplus", "raid"]) {
  const f = files.filter((x) => x.includes(`/${kind}/`))[picks.length * 37 % 100];
  const r = JSON.parse(fs.readFileSync(f, "utf8"));
  const e = r.rankings.find((x) => x.report?.code);
  picks.push({ kind, code: e.report.code, fid: e.report.fightID });
}
const SEEN = [1264426, 1287770, 1287771, 1287772, 1287773, 1287774, 1281559, 1287665, 1287955, 1287425, 1287978, 1280172,
  1279596, 1279599, 1279603, 1279604, 1279605, 1279614, 1279615, 1279616, 1287555];
for (const p of picks) {
  const d = await q(`query($code:String!,$fid:Int!){ reportData { report(code:$code) {
      events(fightIDs:[$fid], dataType:CombatantInfo, limit:50) { data }
      masterData { abilities { gameID name } } } } }`, { code: p.code, fid: p.fid });
  const evs = d.reportData.report.events.data ?? [];
  const e0 = evs[0] ?? {};
  log(`[${p.kind}] CombatantInfo 필드:`, Object.keys(e0));
  for (const k of ["customPowerSet", "secondaryCustomPowerSet", "tertiaryCustomPowerSet", "pvpTalents"]) {
    log(`[${p.kind}] ${k} 예 (사람 3명):`, evs.slice(0, 3).map((x) => JSON.stringify(x[k] ?? null).slice(0, 300)));
  }
  const ab = new Map((d.reportData.report.masterData.abilities ?? []).map((a) => [a.gameID, a.name]));
  log(`[${p.kind}] 주문 이름:`, SEEN.filter((id) => ab.has(id)).map((id) => `${id}=${ab.get(id)}`));
  const runeLike = [...ab].filter(([, n]) => /rune of|void-touched|unleashed fire|critical power|burning haste|masterful cunning|versatile warrior|overload|residual energy|echoes|lingering|self-mending|void-tainted|lynxlike|critical mass/i.test(n ?? ""));
  log(`[${p.kind}] 룬 비슷한 이름:`, runeLike.map(([id, n]) => `${id}=${n}`));
}
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + out.join("\n") + "\n```\n");

// WCL(Warcraft Logs) v2 수집기 — GitHub Actions에서 실행
//
// 필요한 Actions 시크릿 (저장소 Settings > Secrets and variables > Actions 에 직접 입력):
//   WCL_CLIENT_ID, WCL_CLIENT_SECRET
//
// 하는 일
//   1) 최신 확장팩의 현재 쐐기·레이드 구역을 찾아 (던전/보스 × 전문화) 대상 목록을 만든다
//   2) 대상마다 상위 50개 랭킹을 받는다 (가벼운 데이터: 점수, 특성, 장비 요약) → RANKINGS_DIR (기본 data/rankings/)
//      순위는 최신 것만 의미가 있어서, 실행 저장소에서는 비공개 저장소의 rankings 브랜치에 기록 없이 덮어쓴다
//   3) 그중 상위 20개는 로그를 열어 상세 데이터를 받는다 → data/details/
//      config.detailSpecs("직업:전문화")와 config.detailKinds("mplus","raid")에 든 것만 받는다
//   4-1) config.combatantStats가 켜져 있으면, 순위 상위 50위가 있는 전투마다 전투 시작 정보(CombatantInfo)를 받아
//      랭크된 플레이어 줄에 stats(주·2차 스탯), auras(음식·영약·버프)를 붙인다. 전투 하나에 모두가 들어 있어 전투 단위로 한 번만 받는다
//   5) 매 실행 끝에 status.json(설정, 전문화별 최신 순위 날짜, 상세 로그 수, 대기열)을 쓴다
//      전투 정보, 페이즈 전환, 파티 구성, 랭크된 플레이어의 특성·장비, 시전(자원 포함), 자기 몸의 버프 변화
//   4) WCL 시간당 포인트 한도의 일정 비율과 실행 시간 제한 안에서 멈추고, 다음 실행이 이어서 한다

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

// 키를 고르게 섞기 위한 안정적인 해시 (보스·던전·전문화가 한쪽으로 몰리지 않게)
const mix = (k) => parseInt(crypto.createHash("sha1").update(String(k)).digest("hex").slice(0, 8), 16);

// 데이터(config.json, data/, state/)가 있는 폴더. 공개 실행 저장소에서는 DATA_DIR로 비공개 저장소 경로를 넘긴다
const ROOT = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
// 순위 파일 폴더. 실행 저장소에서는 rankings 브랜치를 따로 받아 둔 폴더를 넘긴다
const RANK_ROOT = process.env.RANKINGS_DIR
  ? path.resolve(process.env.RANKINGS_DIR)
  : path.join(ROOT, "data", "rankings");
const TOKEN_URL = "https://www.warcraftlogs.com/oauth/token";
const API_URL = "https://www.warcraftlogs.com/api/v2/client";
const RL = "rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }";

const HEALER_SPECS = new Set([
  "Druid:Restoration", "Shaman:Restoration", "Paladin:Holy", "Priest:Holy",
  "Priest:Discipline", "Monk:Mistweaver", "Evoker:Preservation",
]);

class BudgetExhausted extends Error {}

// ---------- 파일 도우미 ----------
const p = (...xs) => path.join(ROOT, ...xs);
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(p(file), "utf8")); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(p(file)), { recursive: true });
  fs.writeFileSync(p(file), JSON.stringify(obj, null, 1) + "\n");
}
function readLines(file) {
  try { return fs.readFileSync(p(file), "utf8").split("\n").filter(Boolean); } catch { return []; }
}
function appendLine(file, obj) {
  fs.mkdirSync(path.dirname(p(file)), { recursive: true });
  fs.appendFileSync(p(file), JSON.stringify(obj) + "\n");
}
function writeRanking(rel, obj) {
  const f = path.join(RANK_ROOT, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 1) + "\n");
}
// 상세 로그를 받을 전문화인지. detailSpecs가 없으면 전부 받는다
function detailAllowed(cfg, kind, cls, spec) {
  const kinds = cfg.detailKinds ?? ["mplus", "raid"];
  if (!kinds.includes(kind)) return false;
  return !Array.isArray(cfg.detailSpecs) || cfg.detailSpecs.includes(`${cls}:${spec}`);
}
const countKey = (kind, cls, spec) => `${kind}:${cls}:${spec}`;

// ---------- 전투 시작 정보(2차 스탯·오라) ----------
const rowKey = (code, fid, name) => `${code}:${fid}:${name}`;
const STAT_KEYS = ["strength", "agility", "stamina", "intellect", "critMelee", "critRanged", "critSpell",
  "hasteMelee", "hasteRanged", "hasteSpell", "mastery", "versatilityDamageDone", "versatilityHealingDone",
  "versatilityDamageReduction", "leech", "avoidance", "speed", "armor", "dodge", "parry", "block"];
const CI_FIELDS = ["stats", "auras", "statsAt", "statsSpecID", "statsError"];
const ci = { pending: new Map(), updates: new Map(), failed: {}, fights: 0, rows: 0 };
function ciAddRow(cfg, rel, kind, row) {
  if (!cfg.combatantStats) return;
  if (row.rank > Number(cfg.combatantTop ?? 50)) return;
  if (!row.report?.code || row.report.fightID == null || row.stats || row.statsError) return;
  if (!row.name || row.name === "Anonymous") return;
  const fk = `${row.report.code}:${row.report.fightID}`;
  if ((ci.failed[fk]?.attempts ?? 0) >= 2) return;
  let f = ci.pending.get(fk);
  if (!f) ci.pending.set(fk, (f = { fk, code: row.report.code, fid: row.report.fightID, kind, minRank: row.rank, rows: [] }));
  f.minRank = Math.min(f.minRank, row.rank);
  if (!f.rows.some((r) => r.rel === rel && r.name === row.name)) f.rows.push({ rel, name: row.name, server: row.server });
}
function listRankingFiles() {
  const out = [];
  const walk = (d, rel) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d)) {
      const fp = path.join(d, f);
      if (fs.statSync(fp).isDirectory()) walk(fp, rel ? `${rel}/${f}` : f);
      else if (f.endsWith(".json")) out.push(rel ? `${rel}/${f}` : f);
    }
  };
  walk(RANK_ROOT, "");
  return out.sort();
}
function readRanking(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(RANK_ROOT, rel), "utf8")); } catch { return null; }
}
// 순위 파일 전체를 훑어 스탯이 아직 없는 줄의 전투를 대기열로
function ciScan(cfg) {
  if (!cfg.combatantStats) return;
  for (const rel of listRankingFiles()) {
    const obj = readRanking(rel);
    for (const row of obj?.rankings ?? []) ciAddRow(cfg, rel, obj.kind, row);
  }
}
const normServer = (x) => (x ?? "").replace(/[\s'-]/g, "").toLowerCase();
async function fetchCombatants(w, f) {
  const d = await w.q(
    `query($code:String!,$fid:Int!){ reportData { report(code:$code) {
        events(fightIDs:[$fid], dataType:CombatantInfo, limit:200) { data }
        masterData { actors(type:"Player") { id name server } } } }
      ${RL} }`,
    { code: f.code, fid: f.fid },
  );
  const rep = d.reportData.report;
  const byId = new Map((rep.masterData?.actors ?? []).map((a) => [a.id, a]));
  const at = nowIso();
  const put = (r, val) => {
    let m = ci.updates.get(r.rel);
    if (!m) ci.updates.set(r.rel, (m = new Map()));
    m.set(rowKey(f.code, f.fid, r.name), val);
  };
  const matched = new Set();
  for (const ev of rep.events?.data ?? []) {
    const a = byId.get(ev.sourceID);
    if (!a) continue;
    const stats = {};
    for (const k of STAT_KEYS) if (ev[k] != null) stats[k] = ev[k];
    // [주문 ID, 중첩, 자기가 건 것이면 1, 이름]
    const auras = (ev.auras ?? []).map((x) => [x.ability, x.stacks ?? 1, x.source === ev.sourceID ? 1 : 0, x.name ?? null]);
    for (const r of f.rows) {
      if (r.name !== a.name) continue;
      if (r.server && a.server && normServer(r.server) !== normServer(a.server)) continue;
      put(r, { stats, auras, statsAt: at, statsSpecID: ev.specID ?? null });
      matched.add(r);
      ci.rows++;
    }
  }
  // 전투 안에서 못 찾은 줄은 다시 받지 않게 표시
  for (const r of f.rows) if (!matched.has(r)) put(r, { statsError: "전투 시작 정보에서 플레이어를 못 찾음", statsAt: at });
  ci.fights++;
}
// 받은 스탯을 순위 파일에 반영 (파일마다 한 번만 읽고 쓴다)
function ciApply() {
  for (const [rel, m] of ci.updates) {
    const obj = readRanking(rel);
    if (!obj) continue;
    for (const row of obj.rankings ?? []) {
      const u = m.get(rowKey(row.report?.code, row.report?.fightID, row.name));
      if (u) Object.assign(row, u);
    }
    writeRanking(rel, obj);
  }
}
// status.json용: 전문화·모드별 순위 줄 수와 스탯이 붙은 줄 수
function ciCounts() {
  const c = {};
  for (const rel of listRankingFiles()) {
    const obj = readRanking(rel);
    if (!obj) continue;
    const k = countKey(obj.kind, obj.classSlug, obj.specSlug);
    const e = (c[k] ??= { rows: 0, withStats: 0, statsNewest: null });
    for (const row of obj.rankings ?? []) {
      e.rows++;
      if (row.stats) {
        e.withStats++;
        if (!e.statsNewest || row.statsAt > e.statsNewest) e.statsNewest = row.statsAt;
      }
    }
  }
  return c;
}
// 상세 로그 수를 전문화·모드별로 센다. 처음 한 번만 저장된 파일을 다 읽고, 이후엔 실행마다 더한다
function loadDetailCounts() {
  const saved = readJson("state/detail_counts.json", null);
  if (saved) return saved;
  const counts = {};
  const dir = p("data/details");
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d)) {
      const fp = path.join(d, f);
      if (fs.statSync(fp).isDirectory()) { walk(fp); continue; }
      if (!f.endsWith(".ndjson.gz")) continue;
      for (const line of zlib.gunzipSync(fs.readFileSync(fp)).toString().split("\n")) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        const k = countKey(r.kind, r.classSlug, r.specSlug);
        const c = (counts[k] ??= { n: 0, last: null });
        c.n++;
        if (!c.last || r.collectedAt > c.last) c.last = r.collectedAt;
      }
    }
  };
  walk(dir);
  return counts;
}
function buildStatus(cfg, targets, queue, failed, counts, summary, statCounts = {}) {
  const specs = new Map();
  const get = (cls, spec) => {
    const k = `${cls}:${spec}`;
    if (!specs.has(k)) specs.set(k, { class: cls, spec, detail: { mplus: false, raid: false }, modes: {} });
    return specs.get(k);
  };
  const mode = (s, kind) => (s.modes[kind] ??= {
    slots: 0, rankedSlots: 0, rankingsOldest: null, rankingsNewest: null, details: 0, detailsLast: null, queue: 0,
    rankRows: 0, statsRows: 0, statsNewest: null,
  });
  for (const t of targets) {
    const s = get(t.classSlug, t.specSlug);
    const m = mode(s, t.kind);
    s.detail[t.kind] = detailAllowed(cfg, t.kind, t.classSlug, t.specSlug);
    m.slots++;
    if (t.lastRankedAt) {
      m.rankedSlots++;
      if (!m.rankingsOldest || t.lastRankedAt < m.rankingsOldest) m.rankingsOldest = t.lastRankedAt;
      if (!m.rankingsNewest || t.lastRankedAt > m.rankingsNewest) m.rankingsNewest = t.lastRankedAt;
    }
  }
  for (const [k, c] of Object.entries(counts)) {
    const [kind, cls, spec] = k.split(":");
    const m = mode(get(cls, spec), kind);
    m.details = c.n;
    m.detailsLast = c.last;
  }
  for (const j of queue) mode(get(j.classSlug, j.specSlug), j.kind).queue++;
  let rankRows = 0, statsRows = 0;
  for (const [k, c] of Object.entries(statCounts)) {
    const [kind, cls, spec] = k.split(":");
    const m = mode(get(cls, spec), kind);
    m.rankRows = c.rows; m.statsRows = c.withStats; m.statsNewest = c.statsNewest;
    rankRows += c.rows; statsRows += c.withStats;
  }
  const ranked = targets.filter((t) => t.lastRankedAt).map((t) => t.lastRankedAt).sort();
  return {
    updatedAt: nowIso(),
    config: {
      detailSpecs: cfg.detailSpecs ?? null, detailKinds: cfg.detailKinds ?? ["mplus", "raid"],
      topLight: cfg.topLight, topDetail: cfg.topDetail, rankingsRefreshDays: cfg.rankingsRefreshDays,
      combatantStats: !!cfg.combatantStats, combatantTop: Number(cfg.combatantTop ?? 50),
      mplusZoneIds: cfg.mplusZoneIds, raidZoneIds: cfg.raidZoneIds,
    },
    totals: {
      slots: targets.length, rankedSlots: ranked.length, rankingsOldest: ranked[0] ?? null,
      rankingsNewest: ranked.at(-1) ?? null,
      details: Object.values(counts).reduce((a, c) => a + c.n, 0), queue: queue.length, failed: failed.length,
      rankRows, statsRows, statsFightsPending: summary.statsPending ?? null,
    },
    lastRun: summary,
    specs: [...specs.values()].sort((a, b) => (a.class + a.spec).localeCompare(b.class + b.spec)),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

// ---------- WCL 클라이언트 ----------
async function getToken() {
  const id = (process.env.WCL_CLIENT_ID ?? "").trim();
  const secret = (process.env.WCL_CLIENT_SECRET ?? "").trim();
  if (!id || !secret) throw new Error("WCL_CLIENT_ID / WCL_CLIENT_SECRET 시크릿이 비어 있어요");
  // 1차: 문서대로 HTTP Basic 인증
  let res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  // 2차: 본문에 client_id/secret 을 넣는 방식
  if (res.status === 401) {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }).toString(),
    });
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    console.error(`토큰 요청 실패 HTTP ${res.status}: ${body}`);
    console.error(`(확인용) client id 길이 ${id.length}자, secret 길이 ${secret.length}자`);
    throw new Error(`토큰 요청 실패: HTTP ${res.status}`);
  }
  return (await res.json()).access_token;
}

class DbExhausted extends Error {}

class Wcl {
  constructor(token, ratio) { this.token = token; this.ratio = ratio; this.rl = null; this.calls = 0; }
  budgetLeft() {
    if (!this.rl) return Infinity;
    return this.rl.limitPerHour * this.ratio - this.rl.pointsSpentThisHour;
  }
  async q(query, variables = {}) {
    if (this.budgetLeft() <= 0) throw new BudgetExhausted("우리 설정 한도(budgetRatio) 도달");
    await sleep(150);
    const res = await fetch(API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    this.calls++;
    if (res.status === 429) throw new BudgetExhausted(`WCL HTTP 429 ${(await res.text().catch(() => "")).slice(0, 200)}`);
    const body = await res.json().catch(() => ({}));
    if (body?.data?.rateLimitData) this.rl = body.data.rateLimitData;
    if (body.errors?.length) {
      const msg = body.errors.map((e) => e.message).join("; ");
      // 순위 조회는 시간당 포인트와 별도로 "database points" 한도가 있다. 이건 순위만 막고 상세는 계속 받는다
      if (/database points/i.test(msg)) throw new DbExhausted("WCL 오류: " + msg.slice(0, 200));
      if (/rate limit|too many|points/i.test(msg)) throw new BudgetExhausted("WCL 오류: " + msg.slice(0, 200));
      throw new Error(msg);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return body.data;
  }
}

// ---------- 1) 구역 찾기와 대상 만들기 ----------
async function discoverZones(w, cfg) {
  const d = await w.q(`{ worldData { expansions { id name zones { id name frozen
      difficulties { id name } encounters { id name } } } } ${RL} }`);
  const exp = [...d.worldData.expansions].sort((a, b) => b.id - a.id)[0];
  writeJson("data/meta/zones.json", { fetchedAt: nowIso(), expansion: exp });
  // PTR·베타 구역과 "Complete Raid"(레이드 전체 묶음) 구역은 뺀다
  const live = exp.zones.filter((z) => !z.frozen && !/\(PTR\)|\(Beta\)|complete raid/i.test(z.name));
  const mplus = live.filter((z) => /mythic\+/i.test(z.name));
  const raids = live.filter((z) => !/mythic\+/i.test(z.name) && (z.difficulties ?? []).some((x) => x.id === 5));
  if (!cfg.mplusZoneIds?.length) cfg.mplusZoneIds = mplus.map((z) => z.id);
  if (!cfg.raidZoneIds?.length) cfg.raidZoneIds = raids.map((z) => z.id);
  return { expansion: exp.name, mplus: mplus.map((z) => `${z.id} ${z.name}`), raids: raids.map((z) => `${z.id} ${z.name}`) };
}

async function seedTargets(w, cfg, targets) {
  const d = await w.q(`{ gameData { classes { slug specs { slug } } } ${RL} }`);
  const zonesFile = readJson("data/meta/zones.json", null);
  const zoneById = new Map((zonesFile?.expansion?.zones ?? []).map((z) => [z.id, z]));
  const have = new Set(targets.map((t) => t.key));
  let added = 0;
  const groups = [
    ...cfg.mplusZoneIds.map((id) => ["mplus", id, null]),
    ...cfg.raidZoneIds.map((id) => ["raid", id, cfg.raidDifficulty]),
  ];
  for (const [kind, zoneId, diff] of groups) {
    const zone = zoneById.get(zoneId);
    if (!zone) continue;
    for (const e of zone.encounters) {
      for (const c of d.gameData.classes) {
        for (const s of c.specs) {
          const key = `${kind}:${zoneId}:${e.id}:${diff ?? "-"}:${c.slug}:${s.slug}`;
          if (have.has(key)) continue;
          targets.push({ key, kind, zoneId, encounterId: e.id, encounterName: e.name, difficulty: diff,
            classSlug: c.slug, specSlug: s.slug, lastRankedAt: null });
          added++;
        }
      }
    }
  }
  return added;
}

// ---------- 2) 랭킹 (상위 50, 가벼운 데이터) ----------
function slimGear(gear) {
  if (!Array.isArray(gear)) return null;
  return gear.filter((g) => g && g.id).map((g) => ({
    slot: g.slot, id: g.id, ilvl: g.itemLevel, enchant: g.permanentEnchant ?? null,
    gems: (g.gems ?? []).map((x) => x.id), bonus: g.bonusIDs ?? null,
  }));
}
function slimTalents(t) {
  if (!Array.isArray(t)) return t ?? null;
  return t.map((x) => [x.talentID ?? x.id, x.points ?? x.rank ?? 1]);
}

async function rankTarget(w, cfg, t, queue, seen) {
  try {
    return await rankTargetInner(w, cfg, t, queue, seen);
  } catch (e) {
    if (e instanceof BudgetExhausted || e instanceof DbExhausted) throw e;
    t.lastRankedAt = nowIso();
    t.error = e.message;
    return 0;
  }
}

async function rankTargetInner(w, cfg, t, queue, seen) {
  const metric = t.kind === "raid" && HEALER_SPECS.has(`${t.classSlug}:${t.specSlug}`) ? "hps" : null;
  // null 값을 변수로 넘기면 WCL이 Internal server error를 내므로, 값이 있는 인자만 넣는다
  const defs = ["$eid:Int!", "$cls:String!", "$spec:String!"];
  const args = ["className:$cls", "specName:$spec"];
  const vars = { eid: t.encounterId, cls: t.classSlug, spec: t.specSlug };
  if (t.difficulty != null) { defs.push("$diff:Int"); args.push("difficulty:$diff"); vars.diff = t.difficulty; }
  if (metric) { defs.push("$metric:CharacterRankingMetricType"); args.push("metric:$metric"); vars.metric = metric; }
  const d = await w.q(
    `query(${defs.join(",")}){
       worldData { encounter(id:$eid) {
         characterRankings(${args.join(", ")}, includeCombatantInfo:true, page:1) } }
       ${RL} }`,
    vars,
  );
  const cr = d.worldData.encounter?.characterRankings ?? {};
  const list = (cr.rankings ?? []).slice(0, cfg.topLight);
  const rows = list.map((r, i) => ({
    rank: i + 1,
    name: r.name,
    server: r.server?.name ?? null,
    region: r.server?.region ?? null,
    amount: r.amount ?? null,
    score: r.score ?? null,
    duration: r.duration ?? null,
    keystoneLevel: r.hardModeLevel ?? r.bracketData ?? null,
    affixes: r.affixes ?? null,
    medal: r.medal ?? null,
    itemLevel: r.bracketData ?? null,
    report: r.report ? { code: r.report.code, fightID: r.report.fightID, startTime: r.report.startTime } : null,
    talents: slimTalents(r.talents),
    gear: slimGear(r.gear),
  }));
  // 같은 전투·같은 플레이어 줄에 이미 받은 스탯이 있으면 그대로 이어 붙인다
  const rel = `${t.kind}/${t.encounterId}/${t.classSlug}-${t.specSlug}.json`;
  const keep = new Map();
  for (const r of readRanking(rel)?.rankings ?? []) {
    if (!r.stats && !r.statsError) continue;
    const v = {};
    for (const f of CI_FIELDS) if (r[f] !== undefined) v[f] = r[f];
    keep.set(rowKey(r.report?.code, r.report?.fightID, r.name), v);
  }
  for (const row of rows) {
    const v = keep.get(rowKey(row.report?.code, row.report?.fightID, row.name));
    if (v) Object.assign(row, v);
  }
  for (const row of rows) ciAddRow(cfg, rel, t.kind, row);
  writeRanking(rel, {
    fetchedAt: nowIso(), kind: t.kind, zoneId: t.zoneId, encounterId: t.encounterId,
    encounterName: t.encounterName, difficulty: t.difficulty, classSlug: t.classSlug,
    specSlug: t.specSlug, metric: metric ?? "default", rankings: rows,
  });
  // 상위 N개는 상세 수집 대기열로 (설정한 전문화·모드만)
  const wantDetail = detailAllowed(cfg, t.kind, t.classSlug, t.specSlug);
  for (const r of wantDetail ? rows.slice(0, cfg.topDetail) : []) {
    if (!r.report?.code || r.report.fightID == null) continue;
    const key = `${r.report.code}:${r.report.fightID}:${r.name}`;
    if (seen.has(key) || queue.some((q) => q.key === key)) continue;
    queue.push({ key, targetKey: t.key, kind: t.kind, encounterId: t.encounterId, classSlug: t.classSlug,
      specSlug: t.specSlug, rank: r.rank, name: r.name, server: r.server, code: r.report.code,
      fightID: r.report.fightID, attempts: 0 });
  }
  t.lastRankedAt = nowIso();
  delete t.error;
  return rows.length;
}

// ---------- 3) 상세 (상위 20) ----------
async function pagedEvents(w, code, fid, st, et, args) {
  const out = [];
  let start = st;
  while (start != null) {
    const d = await w.q(
      `query($code:String!,$fid:Int!,$st:Float,$et:Float){ reportData { report(code:$code) {
          events(fightIDs:[$fid], startTime:$st, endTime:$et, limit:10000, ${args}) { data nextPageTimestamp } } }
        ${RL} }`,
      { code, fid, st: start, et },
    );
    const ev = d.reportData.report.events;
    out.push(...(ev.data ?? []));
    start = ev.nextPageTimestamp ?? null;
  }
  return out;
}

const BUFF_TYPE = { applybuff: 1, removebuff: 2, refreshbuff: 3, applybuffstack: 4, removebuffstack: 5 };

async function collectDetail(w, job) {
  const { code, fightID: fid } = job;
  const d = await w.q(
    `query($code:String!,$fid:Int!){ reportData { report(code:$code) {
        startTime zone { id name }
        fights(fightIDs:[$fid]) { id encounterID name difficulty kill startTime endTime
          keystoneLevel keystoneAffixes keystoneTime keystoneBonus averageItemLevel size
          phaseTransitions { id startTime } }
        playerDetails(fightIDs:[$fid], includeCombatantInfo:true)
        masterData { actors(type:"Player") { id name server subType } } } }
      ${RL} }`,
    { code, fid },
  );
  const rep = d.reportData.report;
  const f = rep.fights?.[0];
  if (!f) throw new Error("전투를 찾지 못했어요");
  const actors = rep.masterData?.actors ?? [];
  const norm = (s) => (s ?? "").replace(/[\s'-]/g, "").toLowerCase();
  const actor = actors.find((a) => a.name === job.name && (!job.server || !a.server || norm(a.server) === norm(job.server)))
    ?? actors.find((a) => a.name === job.name);
  if (!actor) throw new Error("로그에서 플레이어를 찾지 못했어요");
  const aid = actor.id;

  const pdRoot = rep.playerDetails?.data?.playerDetails ?? rep.playerDetails?.playerDetails ?? rep.playerDetails ?? {};
  const party = [];
  let me = null;
  for (const role of ["tanks", "healers", "dps"]) {
    for (const pl of pdRoot[role] ?? []) {
      party.push({ class: pl.type ?? null, spec: pl.specs?.[0]?.spec ?? null, role });
      if (pl.id === aid) me = { ...pl, role };
    }
  }

  let talentCode = null;
  try {
    const t = await w.q(
      `query($code:String!,$fid:Int!,$aid:Int!){ reportData { report(code:$code) {
          fights(fightIDs:[$fid]) { talentImportCode(actorID:$aid) } } } ${RL} }`,
      { code, fid, aid },
    );
    talentCode = t.reportData.report.fights?.[0]?.talentImportCode ?? null;
  } catch (e) {
    if (e instanceof BudgetExhausted) throw e;
    console.warn("talentImportCode 실패:", e.message);
  }

  const castEvents = await pagedEvents(w, code, fid, f.startTime, f.endTime,
    `sourceID:${aid}, dataType:Casts, includeResources:true`);
  const casts = [];
  for (const e of castEvents) {
    if (e.sourceID !== aid) continue;
    const res = Array.isArray(e.classResources)
      ? e.classResources.map((r) => [r.type, r.amount, r.max]) : null;
    casts.push([Math.round(e.timestamp - f.startTime), e.abilityGameID, e.targetID ?? null,
      e.type === "begincast" ? 1 : 0, res]);
  }

  const buffEvents = await pagedEvents(w, code, fid, f.startTime, f.endTime,
    `targetID:${aid}, dataType:Buffs`);
  const buffs = [];
  for (const e of buffEvents) {
    if (e.targetID !== aid || !BUFF_TYPE[e.type]) continue;
    buffs.push([Math.round(e.timestamp - f.startTime), e.abilityGameID, BUFF_TYPE[e.type], e.stack ?? null,
      e.sourceID === aid ? 1 : 0]);
  }

  const ci = me?.combatantInfo ?? {};
  return {
    collectedAt: nowIso(),
    kind: job.kind, encounterId: f.encounterID, classSlug: job.classSlug, specSlug: job.specSlug, rank: job.rank,
    report: code, fightID: fid, zone: rep.zone ?? null, reportStart: rep.startTime,
    fight: {
      name: f.name, difficulty: f.difficulty, kill: f.kill, durationMs: Math.round(f.endTime - f.startTime),
      keystoneLevel: f.keystoneLevel ?? null, keystoneAffixes: f.keystoneAffixes ?? null,
      keystoneTime: f.keystoneTime ?? null, keystoneBonus: f.keystoneBonus ?? null,
      avgItemLevel: f.averageItemLevel ?? null, size: f.size ?? null,
      phases: (f.phaseTransitions ?? []).map((x) => [x.id, Math.round(x.startTime - f.startTime)]),
    },
    party,
    player: {
      name: job.name, server: job.server, actorId: aid, role: me?.role ?? null,
      talentCode,
      talentTree: slimTalents(ci.talentTree ?? ci.talents),
      gear: slimGear(ci.gear),
      stats: ci.stats ?? null,
    },
    // casts: [ms(전투 시작 기준), spellId, targetId, 시전시작여부, [[자원종류, 양, 최대]]]
    casts,
    // buffs: [ms, spellId, 1적용 2제거 3갱신 4중첩+ 5중첩-, 중첩수, 내가건것여부]
    buffs,
  };
}

// ---------- 실행 ----------
async function main() {
  let started = Date.now();
  const cfg = readJson("config.json", {});
  const maxMs = Number(process.env.MAX_RUN_MINUTES ?? cfg.maxRunMinutes ?? 8) * 60_000;
  const targets = readJson("state/targets.json", []);
  const queue = readJson("state/queue.json", []);
  const seen = new Set(readLines("state/seen.txt"));
  const failed = readJson("state/failed.json", []);
  const counts = loadDetailCounts();
  ci.failed = readJson("state/ci_failed.json", {});
  ciScan(cfg);
  // 설정에서 뺀 전문화·모드의 대기열은 버린다 (다시 넣으면 다음 순위 갱신 때 들어온다)
  const queueBefore = queue.length;
  for (let i = queue.length - 1; i >= 0; i--) {
    const j = queue[i];
    if (!detailAllowed(cfg, j.kind, j.classSlug, j.specSlug)) queue.splice(i, 1);
  }
  const runId = nowIso().replace(/[:.]/g, "-");
  const details = [];
  const summary = { runId, rankings: 0, details: 0, failed: 0, note: "" };
  if (queueBefore !== queue.length) summary.queuePruned = queueBefore - queue.length;

  const w = new Wcl(await getToken(), Number(cfg.budgetRatio ?? 0.9));
  await w.q(`{ ${RL} }`);
  summary.pointsStart = w.rl?.pointsSpentThisHour;
  summary.limitPerHour = w.rl?.limitPerHour;
  summary.pointsResetIn = w.rl?.pointsResetIn;
  // WCL 포인트는 첫 사용 시점부터 1시간 단위로 다시 찬다. 정시 호출이 리셋 몇 분 전에 걸리면
  // 남은 포인트만 쓰고 끝나 버리므로, 남은 게 절반 미만이고 리셋이 곧이면 기다렸다가 시작한다.
  const maxWaitSec = Number(process.env.MAX_WAIT_MINUTES ?? 5) * 60;
  const full = (w.rl?.limitPerHour ?? 0) * Number(cfg.budgetRatio ?? 0.9);
  if (w.rl && w.budgetLeft() < full / 2 && w.rl.pointsResetIn > 0 && w.rl.pointsResetIn <= maxWaitSec) {
    const waitSec = w.rl.pointsResetIn + 3; // 여유를 크게 잡으면 매시 시작이 조금씩 밀려서 결국 5분 대기 한도를 넘는다
    console.log(`포인트 리셋까지 ${waitSec}초 기다려요`);
    await sleep(waitSec * 1000);
    w.rl = null; // 기다리기 전 값(소진 상태)으로 한도 검사에 걸리지 않게 비우고 다시 받는다
    try { await w.q(`{ ${RL} }`); }
    catch (e) { if (!(e instanceof BudgetExhausted)) throw e; console.log("리셋 확인 실패, 아래 수집에서 한도를 다시 확인해요"); }
    summary.waitedSec = waitSec;
    summary.pointsStart = w.rl?.pointsSpentThisHour;
    started = Date.now(); // 수집 시간은 기다린 뒤부터 센다
  }

  const timeLeft = () => maxMs - (Date.now() - started);
  try {
    const noZones = !cfg.mplusZoneIds?.length && !cfg.raidZoneIds?.length;
    if (noZones || !fs.existsSync(p("data/meta/zones.json")) || process.env.MODE === "discover") {
      summary.zones = await discoverZones(w, cfg);
      writeJson("config.json", cfg);
    }
    if (targets.length === 0 || process.env.MODE === "seed") {
      summary.seeded = await seedTargets(w, cfg, targets);
    }
    // 순서 번호: 18개(던전 8 + 보스 10)마다 모든 보스·던전이 한 번씩 나오고,
    // 각 보스·던전 안에서 전문화 순서는 해시로 섞는다
    const encs = [...new Set(targets.map((t) => `${t.kind}:${t.encounterId}`))].sort();
    const slot = new Map();
    for (const e of encs) {
      targets.filter((t) => `${t.kind}:${t.encounterId}` === e)
        .sort((a, b) => mix(a.key) - mix(b.key))
        .forEach((t, i) => slot.set(t.key, i * encs.length + encs.indexOf(e)));
    }
    const spread = (key) => slot.get(key) ?? 1e9;
    let dbOut = false; // 순위용 database points가 바닥나면 이번 실행에서는 순위를 건너뛴다
    const refreshMs = Number(cfg.rankingsRefreshDays ?? 7) * 86_400_000;
    while (timeLeft() > 60_000 && w.budgetLeft() > 0 && process.env.MODE !== "discover") {
      // 순위 먼저: 아직 안 받은 대상(보스·던전마다 돌아가며), 그다음 갱신할 때가 된 대상(오래된 순).
      // 순위는 시간당 database points 한도(약 50개)가 따로 있어서, 그게 바닥나면 남은 포인트로 상세를 받는다
      if (!dbOut) {
        const neverRanked = targets.filter((t) => !t.lastRankedAt).sort((a, b) => spread(a.key) - spread(b.key))[0];
        const due = neverRanked ? null : targets
          .filter((t) => Date.now() - Date.parse(t.lastRankedAt) > refreshMs)
          .sort((a, b) => Date.parse(a.lastRankedAt) - Date.parse(b.lastRankedAt))[0];
        const t = neverRanked ?? due;
        if (t) {
          try { await rankTarget(w, cfg, t, queue, seen); summary.rankings++; }
          catch (e) { if (!(e instanceof DbExhausted)) throw e; dbOut = true; summary.dbNote = e.message; }
          continue;
        }
      }
      // 전투 시작 정보(스탯·오라): 순위가 높은 전투부터
      if (cfg.combatantStats && ci.pending.size) {
        let f = null;
        for (const x of ci.pending.values()) if (!f || x.minRank < f.minRank) f = x;
        try {
          await fetchCombatants(w, f);
          ci.pending.delete(f.fk);
          delete ci.failed[f.fk];
        } catch (e) {
          if (e instanceof BudgetExhausted) throw e;
          if (e instanceof DbExhausted) throw new BudgetExhausted("전투 시작 정보도 database points 한도: " + e.message);
          const prev = ci.failed[f.fk] ?? { attempts: 0 };
          ci.failed[f.fk] = { attempts: prev.attempts + 1, error: e.message.slice(0, 120), at: nowIso() };
          ci.pending.delete(f.fk); // 이번 실행에서는 넘기고 다음 실행에 한 번 더
          summary.statsErrors = (summary.statsErrors ?? 0) + 1;
        }
        continue;
      }
      // 상세: 모든 대상의 1위부터, 그다음 2위… 순서로. 같은 순위 안에서는 섞어서
      // 며칠만 모아도 보스·던전·전문화마다 고르게 쌓인다
      const job = queue
        .filter((j) => j.attempts < 3)
        .sort((a, b) => a.attempts - b.attempts || a.rank - b.rank || spread(a.targetKey) - spread(b.targetKey))[0];
      if (job) {
        try {
          const rec = await collectDetail(w, job);
          details.push(rec);
          seen.add(job.key);
          queue.splice(queue.indexOf(job), 1);
          summary.details++;
          const c = (counts[countKey(job.kind, job.classSlug, job.specSlug)] ??= { n: 0, last: null });
          c.n++;
          c.last = rec.collectedAt ?? nowIso();
        } catch (e) {
          if (e instanceof BudgetExhausted) throw e;
          if (e instanceof DbExhausted) throw new BudgetExhausted("상세도 database points 한도: " + e.message);
          job.attempts++;
          job.error = e.message;
          if (job.attempts >= 3) {
            queue.splice(queue.indexOf(job), 1);
            failed.push({ ...job, failedAt: nowIso() });
            summary.failed++;
          }
        }
        continue;
      }
      summary.note = dbOut ? "상세 할 일 없음 (순위는 다음 시간에 이어서)" : "할 일 없음";
      break;
    }
    if (!summary.note) summary.note = timeLeft() <= 60_000 ? "실행 시간 다 씀" : "포인트 한도 도달";
  } catch (e) {
    if (!(e instanceof BudgetExhausted)) { summary.note = "오류: " + e.message; console.error(e); }
    else summary.note = "포인트 한도 도달: " + e.message;
  } finally {
    if (details.length) {
      const day = runId.slice(0, 10);
      const file = p("data/details", day.slice(0, 4), day.slice(5, 7), `${runId}.ndjson.gz`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, zlib.gzipSync(details.map((x) => JSON.stringify(x)).join("\n") + "\n", { level: 9 }));
    }
    writeJson("state/targets.json", targets);
    writeJson("state/queue.json", queue);
    writeJson("state/failed.json", failed);
    fs.writeFileSync(p("state/seen.txt"), [...seen].sort().join("\n") + "\n");
    writeJson("state/detail_counts.json", counts);
    if (cfg.combatantStats) {
      try { ciApply(); } catch (e) { console.error("스탯 반영 실패: " + e.message); summary.note += " / 스탯 반영 실패"; }
      writeJson("state/ci_failed.json", ci.failed);
      summary.statsFights = ci.fights;
      summary.statsRows = ci.rows;
      summary.statsPending = ci.pending.size;
    }
    summary.pointsEnd = w.rl?.pointsSpentThisHour;
    summary.calls = w.calls;
    summary.seconds = Math.round((Date.now() - started) / 1000);
    summary.queue = queue.length;
    summary.targetsRanked = targets.filter((t) => t.lastRankedAt).length;
    summary.targets = targets.length;
    appendLine("data/runs.ndjson", summary);
    try { writeJson("status.json", buildStatus(cfg, targets, queue, failed, counts, summary, cfg.combatantStats ? ciCounts() : {})); }
    catch (e) { console.error("status.json 쓰기 실패: " + e.message); }
    console.log(JSON.stringify(summary, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```json\n" + JSON.stringify(summary, null, 2) + "\n```\n");
    }
    if (summary.note.startsWith("오류")) process.exitCode = 1;
  }
}

main();

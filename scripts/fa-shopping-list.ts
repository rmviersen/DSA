import "dotenv/config";
import { makeSupabaseClient } from "../lib/supabase-client.js";
import { getLeagueId, resolveDefaultOrgId } from "../lib/league.js";
import { getFreeAgents } from "../lib/free-agency-query.js";
import { latestRefreshRunId } from "../lib/queries.js";
import { topNAvg, ROLE_HEALTH_ROWS } from "../lib/org-minors-query.js";
import {
  fetchLeagueRoster, enrichPlayers, roleValuesForOrg, bestExactPositionScore, candidateScoreForNeed, currentFloorForNeed,
  type LeaguePlayerRow, type RoleRankNeed,
} from "../lib/trade-finder-query.js";

// Free-agent shopping list under a budget (2026-11-14, Rees: "I have a budget of 20mm. I am looking to sign a strong backend reliever, a 3B
// upgrade as priorities, with the hope to get some SP & COF depth. Find as many potential signings that would maximize the improvement in the
// current OKC team").
//
// Everything is REUSED, nothing re-derived: the free-agent pool with asks and fair values is getFreeAgents() (the /free-agency page's own query,
// so already-signed players are already hidden); "what OKC can field today" is the Trade Finder's own injury-adjusted floor logic
// (lib/trade-finder-query.ts: roleValuesForOrg / currentFloorForNeed / candidateScoreForNeed, exported for this script on 2026-11-14).
//
// IMPROVEMENT = talent points added to a slot. For a slot that counts the best N players (SP 5, RP 5 [which includes SP overflow], COF 2 --
// ROLE_HEALTH_ROWS' topN), the k-th best signing replaces the k-th weakest of OKC's current top N, so he adds (his score - that player's score)
// if positive. 3B is a single starter slot (the exact-position composite: batting x0.8 + infield rating x0.2, with the real eligibility gates), so a
// signing adds (his score - OKC's best 3B today). Pitchers are scored on Overall, hitters (COF) on Batting -- exactly as the role-health rows are.
//
// DURABILITY (added the same day after Rees: "Porter is not a good option, he is wrecked injury rating and misses too much time"): a Fragile or
// Wrecked signing is not available all season, and the player he displaced covers the missing time. So his gain is multiplied by AVAILABILITY =
// 1 - the measured playing-time loss for his type and class (rating_weights' durability_{fragile,wrecked}_loss_{h,sp,rp}, the same constants the
// prospect Potential discount uses -- active set read from the database, not hardcoded). Wrecked hitter keeps ~18% of his time, Fragile ~81%.
// Budget = sum of the players' ASKS (their AAV; contract length is not in the export). Priced in $100K units. A free agent with no ask yet cannot
// be budgeted and is listed separately.
//
// Usage: npx tsx scripts/fa-shopping-list.ts [--budget=20000000] [--json]

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const BUDGET = Number(arg("budget") ?? 20_000_000);
const UNIT = 100_000;
let U = Math.floor(BUDGET / UNIT); // reassigned temporarily when a headline signing is forced (see solveHeadline)
const WANT_JSON = process.argv.includes("--json");

// COMMON SCALE (added after the first run): raw rating points are not comparable across slots (one point in a 5-man bullpen average is not one
// point at the single 3B spot). Every gain is therefore converted to "how much does this SLOT's rating improve, in league standard deviations":
// (points added / players counted in the slot) / (spread of that slot's rating across all 32 orgs). This is also what moves the league rank.
// Slot weights for the "priorities first" package: reliever and 3B count in full; SP / COF DEPTH counts for less (Rees's priority order).
// These are my assumption, not a measured value -- the "max total talent" package ignores them.
const WEIGHT_PRIORITY = 1.0;
const WEIGHT_DEPTH = 0.6;
const PAD_REPLACEMENT = 30; // value assumed for an empty top-N slot (only if OKC has fewer than N players at the role)

type SlotKey = "RP" | "3B" | "SP" | "COF";
interface Cand {
  id: number; name: string; age: number | null; role: string | null; score: number; ask: number; units: number;
  fair: number | null; gapPct: number | null; sign: string | null; injuredDays: number | null; war: number | null; ip: number | null; lastTeam: string | null;
  slots: SlotKey[];
  prone: string | null; avail: number;
}
interface Pick { c: Cand; slot: SlotKey; gain: number }

function needFor(role: string): RoleRankNeed {
  return { kind: "role-rank", role, rankPct: null, isNeed: false, rank: null, totalTeams: null, rating: null, leagueAvg: null, unadjustedRankPct: null, excludedInjuredPlayers: [] };
}
const fmtM = (d: number) => `$${(d / 1_000_000).toFixed(2)}M`;
const r1 = (x: number) => Math.round(x * 10) / 10;

// Best total gain per budget level for ONE slot: choose up to `jmax` candidates; candidates are processed best-first so the j-th chosen replaces
// the j-th weakest current player (baseAsc[j]).
function slotDP(cands: Cand[], baseAsc: number[], jmax: number, weight: number, exclude?: Set<number>): { gain: number; picks: Pick[]; slot: SlotKey }[][] {
  type St = { gain: number; picks: Pick[] } | null;
  const sorted = [...cands].filter((c) => !exclude?.has(c.id)).sort((a, b) => b.score - a.score);
  const dp: St[][] = Array.from({ length: jmax + 1 }, () => Array.from({ length: U + 1 }, () => null as St));
  for (let b = 0; b <= U; b++) dp[0][b] = { gain: 0, picks: [] };
  for (const c of sorted) {
    if (c.units > U) continue;
    for (let j = jmax - 1; j >= 0; j--) {
      if (c.score <= baseAsc[j]) continue;
      const g = (c.score - baseAsc[j]) * c.avail;
      for (let b = U; b >= c.units; b--) {
        const prev = dp[j][b - c.units];
        if (!prev) continue;
        const cur = dp[j + 1][b];
        const ng = prev.gain + g * weight;
        if (!cur || ng > cur.gain + 1e-9) dp[j + 1][b] = { gain: ng, picks: [...prev.picks, { c, slot: c.slots[0], gain: g }] };
      }
    }
  }
  // collapse to "at most budget b" per count j (>=1 variant kept separately for mandatory slots)
  return dp.map((row) => {
    const out: { gain: number; picks: Pick[]; slot: SlotKey }[] = [];
    let best: St = null;
    for (let b = 0; b <= U; b++) {
      const v = row[b];
      if (v && (!best || v.gain > best.gain)) best = v;
      out.push(best ? { gain: best.gain, picks: best.picks, slot: "RP" } : { gain: -Infinity, picks: [], slot: "RP" });
    }
    return out;
  });
}
type Curve = { gain: number; picks: Pick[] }[];
function bestOver(rows: { gain: number; picks: Pick[] }[][], minCount: number): Curve {
  const out: Curve = [];
  for (let b = 0; b <= U; b++) {
    let best = { gain: -Infinity, picks: [] as Pick[] };
    for (let j = minCount; j < rows.length; j++) if (rows[j][b].gain > best.gain) best = rows[j][b];
    out.push(best);
  }
  return out;
}
function convolve(a: Curve, b: Curve): Curve {
  const out: Curve = [];
  for (let t = 0; t <= U; t++) {
    let best = { gain: -Infinity, picks: [] as Pick[] };
    for (let x = 0; x <= t; x++) {
      const ga = a[x], gb = b[t - x];
      if (ga.gain === -Infinity || gb.gain === -Infinity) continue;
      if (ga.gain + gb.gain > best.gain) best = { gain: ga.gain + gb.gain, picks: [...ga.picks, ...gb.picks] };
    }
    out.push(best);
  }
  return out;
}

async function main() {
  const supabase = makeSupabaseClient();
  const leagueId = await getLeagueId(supabase);
  const orgId = await resolveDefaultOrgId(leagueId);
  const log = (...a: unknown[]) => { if (!WANT_JSON) console.log(...a); };

  const [{ rows: faRows, totalRealFreeAgents, hiddenAsSigned }, roster] = await Promise.all([getFreeAgents(leagueId, orgId), fetchLeagueRoster(leagueId)]);
  log(`League ${leagueId}, org ${orgId}. Free-agent pool on the page: ${faRows.length} (hidden as already signed: ${hiddenAsSigned}). Budget ${fmtM(BUDGET)}.`);

  // --- candidates: rating details, injuries, sign difficulty -------------------------------------------------------------------------------
  const ids = faRows.map((r) => r.player_id);
  const injById = new Map<number, { injured: boolean | null; left: number | null }>();
  const diffById = new Map<number, string | null>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { data, error } = await supabase.from("players").select("id,injury_is_injured,injury_left").eq("dsa_league_id", leagueId).in("id", chunk);
    if (error) throw error;
    (data as { id: number; injury_is_injured: boolean | null; injury_left: number | null }[]).forEach((p) => injById.set(p.id, { injured: p.injury_is_injured, left: p.injury_left }));
  }
  const { data: imp } = await supabase.from("free_agent_demand_imports").select("id").eq("dsa_league_id", leagueId).order("id", { ascending: false }).limit(1).single();
  const impId = (imp as { id: number }).id;
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.from("free_agent_demands").select("player_id,sign_difficulty").eq("import_id", impId).in("player_id", ids.slice(i, i + 500));
    if (error) throw error;
    (data as { player_id: number; sign_difficulty: string | null }[]).forEach((d) => diffById.set(d.player_id, d.sign_difficulty));
  }
  const enriched = await enrichPlayers(leagueId, faRows.map((r) => ({
    id: r.player_id, name: `${r.first_name} ${r.last_name}`, organization_id: -1,
    injury_is_injured: injById.get(r.player_id)?.injured ?? null, injury_left: injById.get(r.player_id)?.left ?? null,
  })));
  const enrichedById = new Map(enriched.map((e) => [e.id, e]));
  const runId = await latestRefreshRunId(leagueId);
  const proneById = new Map<number, string | null>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.from("player_ratings_snapshots").select("player_id,prone").eq("refresh_run_id", runId).in("player_id", ids.slice(i, i + 500));
    if (error) throw error;
    (data as { player_id: number; prone: string | null }[]).forEach((p) => proneById.set(p.player_id, p.prone));
  }
  const { data: wRow, error: wErr } = await supabase.from("rating_weights").select("*").eq("dsa_league_id", leagueId).eq("is_active", true).single();
  if (wErr || !wRow) throw new Error(`No active rating_weights set: ${wErr?.message}`);
  const W = wRow as Record<string, number | string | null>;
  const lossOf = (tier: "fragile" | "wrecked", g: "h" | "sp" | "rp"): number => {
    const v = W[`durability_${tier}_loss_${g}`];
    if (v === null || v === undefined) throw new Error(`Active weight set has no durability_${tier}_loss_${g} -- cannot value durability`);
    return Number(v);
  };
  const availabilityOf = (prone: string | null, ph: "H" | "P" | null, role: string | null): number => {
    const tier = prone === "Wrecked" ? "wrecked" : prone === "Fragile" ? "fragile" : null;
    if (tier === null) return 1;
    const g = ph === "H" ? "h" : role === "SP" ? "sp" : "rp";
    return 1 - lossOf(tier, g);
  };
  const rowById = new Map(faRows.map((r) => [r.player_id, r]));

  // --- OKC baseline per slot ---------------------------------------------------------------------------------------------------------------
  const topN = (label: string) => ROLE_HEALTH_ROWS.find((r) => r.label === label)!.topN;
  const baseAscFor = (label: "SP" | "RP" | "COF") => {
    const vals = roleValuesForOrg(roster, orgId, label, [label], true).map((v) => v.value).sort((a, b) => b - a).slice(0, topN(label));
    while (vals.length < topN(label)) vals.push(PAD_REPLACEMENT);
    return vals.sort((a, b) => a - b); // weakest first
  };
  const base: Record<SlotKey, number[]> = {
    SP: baseAscFor("SP"), RP: baseAscFor("RP"), COF: baseAscFor("COF"),
    "3B": [currentFloorForNeed(roster, orgId, needFor("3B"))],
  };
  const jmax: Record<SlotKey, number> = { RP: 3, SP: 3, COF: 2, "3B": 1 };

  const okcTop = (label: "SP" | "RP" | "COF") => roleValuesForOrg(roster, orgId, label, [label], true).sort((a, b) => b.value - a.value).slice(0, topN(label));
  log("\nOKC today (injury-adjusted, current active roster):");
  log(`  SP  top 5 : ${okcTop("SP").map((v) => `${v.name} ${r1(v.value)}`).join(", ")}`);
  log(`  RP  top 5 : ${okcTop("RP").map((v) => `${v.name} ${r1(v.value)}`).join(", ")}   (includes SP overflow, as the role-health rows do)`);
  log(`  COF top 2 : ${okcTop("COF").map((v) => `${v.name} ${r1(v.value)}`).join(", ")}`);
  const best3b = bestExactPositionScore(roster, orgId, "3B", true);
  log(`  3B        : ${best3b ? `${best3b.name} ${r1(best3b.score)}` : "nobody eligible"}`);

  const cands: Cand[] = [];
  const noAsk: { name: string; slot: string; score: number }[] = [];
  for (const r of faRows) {
    const e = enrichedById.get(r.player_id) as LeaguePlayerRow | undefined;
    if (!e) continue;
    const slots: SlotKey[] = [];
    let score = 0;
    if (e.ph === "P" && e.role === "RP" && e.overall !== null) { slots.push("RP"); score = e.overall; }
    else if (e.ph === "P" && e.role === "SP" && e.overall !== null) { slots.push("SP"); score = e.overall; }
    const s3b = candidateScoreForNeed(e, needFor("3B"));
    // COF depth uses the engine's own COF role and Batting (the role-health row's definition)
    if (e.ph === "H" && e.role === "COF" && e.batting !== null) slots.push("COF");
    if (slots.length === 0 && s3b === null) continue;
    const injuredDays = e.isLongInjured ? e.daysLeft : null;
    if (r.demandSalary === null) { if (slots.length || s3b !== null) noAsk.push({ name: e.name, slot: slots[0] ?? "3B", score: slots[0] === "COF" ? (e.batting as number) : (s3b ?? score) }); continue; }
    if (injuredDays !== null) continue; // 30+ day injury: no immediate help; reported below
    const mk = (slot: SlotKey, sc: number): Cand => ({
      id: r.player_id, name: e.name, age: r.age, role: e.role, score: sc, ask: r.demandSalary as number, units: Math.max(1, Math.ceil((r.demandSalary as number) / UNIT)),
      fair: r.fairValueAav, gapPct: r.valueGapPct, sign: diffById.get(r.player_id) ?? null, injuredDays, war: r.war, ip: r.ip, lastTeam: r.team_abbr, slots: [slot],
      prone: proneById.get(r.player_id) ?? null, avail: availabilityOf(proneById.get(r.player_id) ?? null, e.ph, e.role),
    });
    if (slots.includes("RP") || slots.includes("SP")) cands.push(mk(slots[0], score));
    if (slots.includes("COF")) cands.push(mk("COF", e.batting as number));
    if (s3b !== null) cands.push(mk("3B", s3b));
  }
  let excluded = new Set<number>();
  const by = (s: SlotKey) => cands.filter((c) => c.slots[0] === s && !excluded.has(c.id));

  // --- league ranks before/after ----------------------------------------------------------------------------------------------------------
  const orgIds = [...new Set(roster.map((r) => r.organization_id))];
  const leagueVals = (s: SlotKey, excludeOrg: number) => orgIds.filter((o) => o !== excludeOrg).map((o) => {
    if (s === "3B") return bestExactPositionScore(roster, o, "3B", true)?.score ?? null;
    const label = s;
    return topNAvg(roleValuesForOrg(roster, o, label, [label], true).map((v) => v.value), topN(label));
  }).filter((v): v is number => v !== null);
  const slotN: Record<SlotKey, number> = { RP: topN("RP"), SP: topN("SP"), COF: topN("COF"), "3B": 1 };
  const sdOf = (s: SlotKey) => {
    const vals = [...leagueVals(s, orgId), ourValRaw(s)];
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    return Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
  };
  const ourValRaw = (s: SlotKey) => (s === "3B" ? base["3B"][0] : base[s].reduce((a, b) => a + b, 0) / base[s].length);
  const sd: Record<SlotKey, number> = { RP: sdOf("RP"), SP: sdOf("SP"), COF: sdOf("COF"), "3B": sdOf("3B") };
  const scale = (s: SlotKey) => 1 / (slotN[s] * sd[s]);
  const rankOf = (s: SlotKey, ourVal: number) => 1 + leagueVals(s, orgId).filter((v) => v > ourVal).length;
  const ourVal = (s: SlotKey) => (s === "3B" ? base["3B"][0] : base[s].reduce((a, b) => a + b, 0) / base[s].length);
  function slotAfter(s: SlotKey, picks: Pick[]) {
    const mine = picks.filter((p) => p.slot === s).sort((a, b) => b.c.score - a.c.score);
    if (s === "3B") return mine.length && mine[0].c.score > base["3B"][0] ? base["3B"][0] + mine[0].c.avail * (mine[0].c.score - base["3B"][0]) : base["3B"][0];
    const vals = [...base[s]];
    mine.forEach((p, j) => { if (p.c.score > vals[j]) vals[j] = vals[j] + p.c.avail * (p.c.score - vals[j]); });
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  // --- optimisation -----------------------------------------------------------------------------------------------------------------------
  const wOf = (s: SlotKey, priority: boolean) => scale(s) * (!priority ? 1 : s === "RP" || s === "3B" ? WEIGHT_PRIORITY : WEIGHT_DEPTH);
  function solve(priority: boolean): { gain: number; picks: Pick[]; cost: number } {
    const rpRows = slotDP(by("RP"), base.RP, jmax.RP, wOf("RP", priority));
    const spRows = slotDP(by("SP"), base.SP, jmax.SP, wOf("SP", priority));
    const rp = bestOver(rpRows, priority ? 1 : 0);
    const sp = bestOver(spRows, 0);
    const rpsp = convolve(rp, sp);
    const threeB = [null, ...by("3B").sort((a, b) => b.score - a.score).slice(0, 25)];
    let best: { gain: number; picks: Pick[]; cost: number } = { gain: -Infinity, picks: [], cost: 0 };
    for (const o of threeB) {
      if (priority && o === null && by("3B").some((c) => c.score > base["3B"][0])) continue;
      const g3 = o ? (o.score - base["3B"][0]) * o.avail * wOf("3B", priority) : 0;
      if (o && o.score <= base["3B"][0]) continue;
      const cofRows = slotDP(by("COF"), base.COF, jmax.COF, wOf("COF", priority), o ? new Set([o.id]) : undefined);
      const cof = bestOver(cofRows, 0);
      const all = convolve(rpsp, cof);
      const left = U - (o ? o.units : 0);
      if (left < 0 || all[left].gain === -Infinity) continue;
      const total = all[left].gain + g3;
      if (total > best.gain) best = { gain: total, picks: [...all[left].picks, ...(o ? [{ c: o, slot: "3B" as SlotKey, gain: (o.score - base["3B"][0]) * o.avail }] : [])], cost: 0 };
    }
    best.cost = best.picks.reduce((a, p) => a + p.c.ask, 0);
    return best;
  }

  // Headline closer: force one top-tier reliever, then spend what is left on the best 3B + depth. The forced arm replaces OKC's weakest counted
  // reliever; any further reliever is then measured against the next-weakest.
  function solveHeadline(h: Cand): { gain: number; picks: Pick[]; cost: number } | null {
    const savedU = U, savedBase = base.RP, savedJ = jmax.RP, savedEx = excluded;
    try {
      U = savedU - h.units;
      if (U < 0) return null;
      base.RP = savedBase.slice(1);
      jmax.RP = 2;
      excluded = new Set(savedEx).add(h.id);
      const rest = solve(true);
      if (rest.gain === -Infinity) return null;
      const hp: Pick = { c: h, slot: "RP", gain: (h.score - savedBase[0]) * h.avail };
      return { gain: rest.gain + hp.gain * wOf("RP", true), picks: [hp, ...rest.picks], cost: rest.cost + h.ask };
    } finally { U = savedU; base.RP = savedBase; jmax.RP = savedJ; excluded = savedEx; }
  }
  const HEADLINE_MIN = base.RP[base.RP.length - 1] + 4; // clearly better than OKC's best reliever today
  const headlines = by("RP").filter((c) => c.score >= HEADLINE_MIN && c.units <= U).sort((a, b) => b.score - a.score);
  const headlineResults = headlines.map((h) => ({ h, r: solveHeadline(h) })).filter((x): x is { h: Cand; r: { gain: number; picks: Pick[]; cost: number } } => x.r !== null);
  const pkgA = solve(true);
  const pkgB = solve(false);

  const describe = (title: string, p: { picks: Pick[]; cost: number }) => {
    const slots: SlotKey[] = ["RP", "3B", "SP", "COF"];
    const rows = slots.flatMap((s) => p.picks.filter((x) => x.slot === s).sort((a, b) => b.c.score - a.c.score)).map((x) => ({
      slot: x.slot, name: x.c.name, age: x.c.age, role: x.c.role, score: r1(x.c.score), gain: r1(x.gain), ask: x.c.ask, fair: x.c.fair, gapPct: x.c.gapPct === null ? null : Math.round(x.c.gapPct),
      sign: x.c.sign, war: x.c.war, ip: x.c.ip, lastTeam: x.c.lastTeam, prone: x.c.prone, avail: Math.round(x.c.avail * 100) / 100,
    }));
    const impact = slots.map((s) => {
      const before = ourVal(s), after = slotAfter(s, p.picks);
      return { slot: s, before: r1(before), after: r1(after), sdGain: Math.round(((after - before) / sd[s]) * 100) / 100, rankBefore: rankOf(s, before), rankAfter: rankOf(s, after) };
    });
    return { title, total: p.cost, remaining: BUDGET - p.cost, rows, impact };
  };
  const headlineDescribed = headlineResults.sort((a, b) => b.r.gain - a.r.gain).map((x) => describe(`Closer: ${x.h.name}`, x.r));
  const A = describe("A: priorities first (reliever + 3B guaranteed, depth weighted 0.6)", pkgA);
  const B = describe("B: maximum total talent (all slots equal)", pkgB);

  const tables = (["RP", "3B", "SP", "COF"] as SlotKey[]).map((s) => ({
    slot: s, base: s === "3B" ? r1(base["3B"][0]) : base[s].map(r1),
    top: by(s).map((c) => ({ ...c, gain: Math.max(0, c.score - (s === "3B" ? base["3B"][0] : base[s][0])) * c.avail }))
      .filter((c) => c.score > (s === "3B" ? base["3B"][0] : base[s][0]))
      .sort((a, b) => b.score - a.score).slice(0, 14)
      .map((c) => ({ name: c.name, age: c.age, role: c.role, score: r1(c.score), gainVsFloor: r1(c.gain), sdGain: Math.round(c.gain * scale(s) * 100) / 100, sdPerM: Math.round((c.gain * scale(s)) / (c.ask / 1_000_000) * 1000) / 1000, ask: c.ask, fair: c.fair === null ? null : Math.round(c.fair), gapPct: c.gapPct === null ? null : Math.round(c.gapPct), sign: c.sign, war: c.war, ip: c.ip, lastTeam: c.lastTeam, prone: c.prone, avail: Math.round(c.avail * 100) / 100 })),
  }));
  noAsk.sort((a, b) => b.score - a.score);

  const result = { sd, budget: BUDGET, okcBase: { SP: base.SP.map(r1), RP: base.RP.map(r1), COF: base.COF.map(r1), "3B": r1(base["3B"][0]) }, packages: [A, B], headline: headlineDescribed, tables, noAsk: noAsk.slice(0, 12), pool: { total: faRows.length, candidates: cands.length, totalRealFreeAgents } };
  if (WANT_JSON) { console.log(JSON.stringify(result, null, 1)); return; }

  for (const p of [A, B, ...headlineDescribed.slice(0, 6)]) {
    log(`\n=== Package ${p.title} ===  spend ${fmtM(p.total)} of ${fmtM(BUDGET)} (left ${fmtM(p.remaining)})`);
    for (const r of p.rows) log(`  ${r.slot.padEnd(3)} ${r.name.padEnd(22)} age ${String(r.age).padEnd(3)} score ${String(r.score).padEnd(5)} +${String(r.gain).padEnd(5)} ask ${fmtM(r.ask).padEnd(8)} fair ${r.fair === null ? "?" : fmtM(r.fair)} gap ${r.gapPct ?? "?"}% sign:${r.sign ?? "?"} dur:${r.prone ?? "?"} (avail ${r.avail})`);
    for (const i of p.impact) log(`  ${i.slot.padEnd(3)} ${i.before} -> ${i.after}  (+${i.sdGain} SD)   league rank ${i.rankBefore} -> ${i.rankAfter}`);
  }
}

main().catch((e) => { console.error("fa-shopping-list failed:", e); process.exit(1); });

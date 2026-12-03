import "dotenv/config";
import { makeSupabaseClient } from "../lib/supabase-client.js";
import { getLeagueId } from "../lib/league.js";

// Trade comparables from the snapshot era (2026-12-02, Rees: "I am offering SP Hoenie and 2B Ramirez. Both are on the last year of the contract.
// Find comparable returns for the value individually and combined; look at all of the trades within our snapshot period").
//
// For every completed trade since ratings snapshots began, each moved player is reconstructed AS OF THE TRADE DATE: Overall/Potential/role and
// prospect rank from the newest ratings run on or before it; contract from the newest contract snapshot on or before it (earliest if the trade
// predates contract snapshots, flagged "*"); RENTAL = final contract year AND at least 6 years of MLB service then (current service minus
// seasons elapsed -- an approximation) AND no signed extension in that snapshot. WAR is the trade season's MLB total (Jan-Mar trades use the
// previous season), taken from the newest stats run for that year.
//
// Usage: npx tsx scripts/trade-comps.ts --ids=21121,33831
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];

type Run = { id: number; game_date: string };
type Comp = { overall: number | null; potential: number | null; role: string | null; ph: string | null; prospect_rank: number | null };
type Con = { years: number | null; current_year: number | null; salary: number | null; ext: boolean; early: boolean };
type P = { id: number; name: string; dob: string | null; pos: number | null; mlbService: number | null };
const POS: Record<number, string> = { 1: "P", 2: "C", 3: "1B", 4: "2B", 5: "3B", 6: "SS", 7: "LF", 8: "CF", 9: "RF", 10: "DH" };
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const m = (d: number | null) => (d == null ? "?" : `$${(d / 1e6).toFixed(1)}M`);
const r1 = (x: number | null | undefined) => (x == null ? "?" : String(Math.round(x * 10) / 10));

async function main() {
  const sb = makeSupabaseClient();
  const L = await getLeagueId(sb);
  const all = async <T,>(q: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> => {
    const out: T[] = [];
    for (let f = 0; ; f += 1000) {
      const { data, error } = await q(f, f + 999);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as T[];
      out.push(...rows);
      if (rows.length < 1000) return out;
    }
  };

  const runs = await all<Run & { status: string }>((f, t) => sb.from("refresh_runs").select("id,game_date,status").eq("dsa_league_id", L).eq("status", "succeeded").not("game_date", "is", null).order("game_date").order("id").range(f, t));
  const latest = runs[runs.length - 1];
  const events = await all<{ id: number; trade_date: string; team_a_name: string; team_b_name: string }>((f, t) => sb.from("trade_events").select("id,trade_date,team_a_name,team_b_name").eq("dsa_league_id", L).eq("status", "complete").gte("trade_date", "2031-06-23").order("trade_date").range(f, t));
  const items: { trade_event_id: number; player_id: number | null; side: string; pick_year: number | null; pick_round: number | null; pick_team_name: string | null; cash_amount: number | null; retained_salary_pct: number | null }[] = [];
  for (const c of chunk(events.map((e) => e.id), 100)) {
    items.push(...await all<(typeof items)[number]>((f, t) => sb.from("trade_event_items").select("trade_event_id,player_id,side,pick_year,pick_round,pick_team_name,cash_amount,retained_salary_pct").in("trade_event_id", c).order("id").range(f, t)));
  }

  const targets = (arg("ids") ?? "").split(",").filter(Boolean).map(Number);
  const ids = [...new Set([...items.map((i) => i.player_id).filter((x): x is number => x != null), ...targets])];
  const players = new Map<number, P>();
  for (const c of chunk(ids, 200)) {
    const { data, error } = await sb.from("players").select("id,first_name,last_name,date_of_birth,pos,mlb_service_years").eq("dsa_league_id", L).in("id", c);
    if (error) throw error;
    (data as { id: number; first_name: string; last_name: string; date_of_birth: string | null; pos: number | null; mlb_service_years: number | null }[])
      .forEach((p) => players.set(p.id, { id: p.id, name: `${p.first_name} ${p.last_name}`, dob: p.date_of_birth, pos: p.pos, mlbService: p.mlb_service_years }));
  }

  const conRuns = (await all<{ refresh_run_id: number }>((f, t) => sb.from("contract_snapshots").select("refresh_run_id").eq("dsa_league_id", L).eq("player_id", targets[0]).range(f, t))).map((r) => r.refresh_run_id);
  const conRunSet = new Set(conRuns);
  const conRunList = runs.filter((r) => conRunSet.has(r.id));
  const runAt = (list: Run[], d: string) => { let best: Run | null = null; for (const r of list) if (r.game_date <= d) best = r; return best; };

  // which (run -> players) we need
  const wantComp = new Map<number, Set<number>>(), wantCon = new Map<number, Set<number>>();
  const add = (mp: Map<number, Set<number>>, run: number, id: number) => { if (!mp.has(run)) mp.set(run, new Set()); mp.get(run)!.add(id); };
  const meta = new Map<string, { run: Run; conRun: Run; early: boolean }>();
  const evById = new Map(events.map((e) => [e.id, e]));
  for (const it of items) {
    if (it.player_id == null) continue;
    const d = evById.get(it.trade_event_id)!.trade_date;
    const run = runAt(runs, d) ?? runs[0];
    const cr = runAt(conRunList, d);
    const conRun = cr ?? conRunList[0];
    meta.set(`${it.trade_event_id}:${it.player_id}`, { run, conRun, early: !cr });
    add(wantComp, run.id, it.player_id); add(wantCon, conRun.id, it.player_id);
  }
  for (const id of targets) { add(wantComp, latest.id, id); add(wantCon, runAt(conRunList, latest.game_date)!.id, id); }

  const comp = new Map<string, Comp>(), prone = new Map<string, string | null>(), con = new Map<string, Omit<Con, "early">>();
  for (const [run, set] of wantComp) for (const c of chunk([...set], 200)) {
    const [a, b] = await Promise.all([
      sb.from("player_computed").select("player_id,overall,potential,role,ph,prospect_rank").eq("refresh_run_id", run).in("player_id", c),
      sb.from("player_ratings_snapshots").select("player_id,prone").eq("refresh_run_id", run).in("player_id", c),
    ]);
    if (a.error) throw a.error; if (b.error) throw b.error;
    (a.data as (Comp & { player_id: number })[]).forEach((x) => comp.set(`${run}:${x.player_id}`, x));
    (b.data as { player_id: number; prone: string | null }[]).forEach((x) => prone.set(`${run}:${x.player_id}`, x.prone));
  }
  for (const [run, set] of wantCon) for (const c of chunk([...set], 200)) {
    const cols = "player_id,years,current_year,salary0,salary1,salary2,salary3,salary4,salary5,salary6,salary7,salary8,salary9";
    const [a, b] = await Promise.all([
      sb.from("contract_snapshots").select(cols).eq("refresh_run_id", run).eq("dsa_league_id", L).in("player_id", c),
      sb.from("contract_extension_snapshots").select("player_id,years").eq("refresh_run_id", run).eq("dsa_league_id", L).in("player_id", c),
    ]);
    if (a.error) throw a.error; if (b.error) throw b.error;
    const ext = new Set((b.data as { player_id: number; years: number | null }[]).filter((x) => (x.years ?? 0) > 0).map((x) => x.player_id));
    (a.data as Record<string, number | null>[]).forEach((x) => {
      const cy = x.current_year ?? 0;
      con.set(`${run}:${x.player_id}`, { years: x.years, current_year: x.current_year, salary: (x[`salary${cy}`] as number | null) ?? null, ext: ext.has(x.player_id as number) });
    });
  }

  // season WAR
  const seasons = [...new Set(events.map((e) => seasonOf(e.trade_date)))];
  function seasonOf(d: string) { const y = Number(d.slice(0, 4)), mo = Number(d.slice(5, 7)); return mo < 4 ? y - 1 : y; }
  const war = new Map<string, { war: number; line: string }>();
  for (const y of seasons) {
    for (const [table, kind] of [["player_batting_stats_snapshots", "b"], ["player_pitching_stats_snapshots", "p"]] as const) {
      const top = await sb.from(table).select("refresh_run_id").eq("dsa_league_id", L).eq("year", y).eq("split_id", 1).order("refresh_run_id", { ascending: false }).limit(1).single();
      if (top.error) continue;
      const run = (top.data as { refresh_run_id: number }).refresh_run_id;
      for (const c of chunk(ids, 200)) {
        const cols = kind === "b" ? "player_id,war,pa" : "player_id,war,outs,gs";
        const { data, error } = await sb.from(table).select(cols).eq("refresh_run_id", run).eq("year", y).eq("split_id", 1).eq("level_id", 1).in("player_id", c);
        if (error) throw error;
        (data as unknown as { player_id: number; war: number | null; pa?: number; outs?: number; gs?: number }[]).forEach((s) => {
          const k = `${y}:${s.player_id}`, prev = war.get(k) ?? { war: 0, line: "" };
          prev.war += s.war ?? 0;
          if (kind === "p" && (s.outs ?? 0) > 0) prev.line = `${Math.round((s.outs ?? 0) / 3)}IP`;
          if (kind === "b" && (s.pa ?? 0) > 50) prev.line = `${s.pa}PA`;
          war.set(k, prev);
        });
      }
    }
  }

  interface Man { id: number; name: string; pos: string; age: number | null; ovr: number | null; pot: number | null; role: string | null; ph: string | null; prank: number | null; rental: boolean; ctrl: string; salary: number | null; prone: string | null; war: number | null; line: string; early: boolean }
  const ageAt = (dob: string | null, d: string) => { if (!dob) return null; const a = new Date(d), b = new Date(dob); let y = a.getUTCFullYear() - b.getUTCFullYear(); if (a.getUTCMonth() < b.getUTCMonth() || (a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() < b.getUTCDate())) y--; return y; };
  const latestSeason = Number(latest.game_date.slice(0, 4));
  function man(tradeId: number, pid: number, d: string): Man {
    const p = players.get(pid)!, mt = meta.get(`${tradeId}:${pid}`)!;
    const c = comp.get(`${mt.run.id}:${pid}`), k = con.get(`${mt.conRun.id}:${pid}`);
    const svcThen = p.mlbService == null ? null : p.mlbService - (latestSeason - Number(d.slice(0, 4)));
    const finalYear = !!k && (k.current_year ?? 0) >= (k.years ?? 1) - 1;
    const rental = finalYear && (svcThen ?? 0) >= 6 && !k!.ext;
    const ctrl = !k ? "no contract" : rental ? "RENTAL" : `${Math.max(1, (k.years ?? 1) - (k.current_year ?? 0))}yr deal${(svcThen ?? 9) < 6 ? `, ${Math.max(0, 6 - (svcThen ?? 0))}yr team control` : ""}${k.ext ? ", extended" : ""}`;
    const w = war.get(`${seasonOf(d)}:${pid}`);
    return { id: pid, name: p.name, pos: POS[p.pos ?? 0] ?? "?", age: ageAt(p.dob, d), ovr: c?.overall ?? null, pot: c?.potential ?? null, role: c?.role ?? null, ph: c?.ph ?? null, prank: c?.prospect_rank ?? null, rental, ctrl, salary: k?.salary ?? null, prone: prone.get(`${mt.run.id}:${pid}`) ?? null, war: w?.war ?? null, line: w?.line ?? "", early: mt.early };
  }
  const desc = (x: Man) => `${x.name} (${x.ph === "P" ? x.role : x.pos}, ${x.age}, ${r1(x.ovr)}/${r1(x.pot)}, ${x.ctrl}${x.early ? "*" : ""}, ${m(x.salary)}, ${x.war == null ? "no MLB WAR" : `${r1(x.war)} WAR ${x.line}`}${x.prone && x.prone !== "Normal" ? `, ${x.prone}` : ""}${x.age != null && x.age <= 24 && x.prank != null ? `, prospect #${x.prank}` : ""})`;

  const trades = events.map((e) => {
    const side = (s: "a" | "b") => {
      const its = items.filter((i) => i.trade_event_id === e.id && i.side === s);
      return {
        team: s === "a" ? e.team_a_name : e.team_b_name,
        men: its.filter((i) => i.player_id != null).map((i) => man(e.id, i.player_id!, e.trade_date)),
        picks: its.filter((i) => i.pick_year != null).map((i) => `${i.pick_year} R${i.pick_round}`),
        cash: its.reduce((a, i) => a + (i.cash_amount ?? 0), 0),
        retained: Math.max(0, ...its.map((i) => i.retained_salary_pct ?? 0)),
      };
    };
    return { e, a: side("a"), b: side("b") };
  });

  // targets today
  console.log("TARGETS (latest run " + latest.game_date + "):");
  const crNow = runAt(conRunList, latest.game_date)!;
  for (const id of targets) {
    const p = players.get(id)!, c = comp.get(`${latest.id}:${id}`), k = con.get(`${crNow.id}:${id}`);
    console.log(`  ${p.name} ${POS[p.pos ?? 0]} age ${ageAt(p.dob, latest.game_date)} ovr ${r1(c?.overall)} pot ${r1(c?.potential)} role ${c?.role} service ${p.mlbService} contract years=${k?.years} current=${k?.current_year} salary ${m(k?.salary ?? null)} extension=${k?.ext} prone ${prone.get(`${latest.id}:${id}`)}`);
  }

  const show = (title: string, test: (x: Man) => boolean) => {
    console.log(`\n########## ${title}`);
    let n = 0;
    for (const t of trades) for (const [mine, theirs] of [[t.a, t.b], [t.b, t.a]] as const) {
      const hit = mine.men.filter(test);
      if (!hit.length) continue;
      n++;
      const others = mine.men.filter((x) => !hit.includes(x));
      console.log(`\n${t.e.trade_date}  ${mine.team} -> ${theirs.team}`);
      console.log(`  COMP : ${hit.map(desc).join(" + ")}`);
      if (others.length || mine.picks.length || mine.cash || mine.retained) console.log(`  ALSO SENT: ${[...others.map(desc), ...mine.picks, mine.cash ? `cash ${m(mine.cash)}` : "", mine.retained ? `retained ${mine.retained}%` : ""].filter(Boolean).join(" | ")}`);
      console.log(`  GOT  : ${[...theirs.men.map(desc), ...theirs.picks, theirs.cash ? `cash ${m(theirs.cash)}` : "", theirs.retained ? `(they retained ${theirs.retained}%)` : ""].filter(Boolean).join(" | ") || "nothing listed"}`);
    }
    console.log(`  -> ${n} deals`);
  };

  const isSP = (x: Man) => x.ph === "P" && x.role === "SP";
  const isBat = (x: Man) => x.ph === "H";
  // --bats=51,60 : only the rental hitters in that Overall band (for pricing another trade chip), then stop.
  const bats = arg("bats")?.split(",").map(Number);
  if (bats) {
    show(`RENTAL hitters, Overall ${bats[0]}-${bats[1]}`, (x) => x.rental && isBat(x) && (x.ovr ?? 0) >= bats[0] && (x.ovr ?? 0) <= bats[1]);
    console.log(`\n${trades.length} trades examined, latest run ${latest.game_date}.`);
    return;
  }

  show("A. HOENIE comps: RENTAL starting pitchers, Overall 50-62", (x) => x.rental && isSP(x) && (x.ovr ?? 0) >= 50 && (x.ovr ?? 0) <= 62);
  show("B. RAMIREZ comps: RENTAL hitters, Overall 60+", (x) => x.rental && isBat(x) && (x.ovr ?? 0) >= 60);
  show("C. Wider net: RENTAL hitters 55-60", (x) => x.rental && isBat(x) && (x.ovr ?? 0) >= 55 && (x.ovr ?? 0) < 60);
  show("D. Upper bound: hitters Overall 63+ with MORE than a rental's control", (x) => !x.rental && isBat(x) && (x.ovr ?? 0) >= 63 && (x.age ?? 99) >= 25);

  console.log("\n########## E. Two or more rentals sent together (combined packages)");
  for (const t of trades) for (const [mine, theirs] of [[t.a, t.b], [t.b, t.a]] as const) {
    if (mine.men.filter((x) => x.rental && (x.ovr ?? 0) >= 50).length < 2) continue;
    console.log(`\n${t.e.trade_date}  ${mine.team} -> ${theirs.team}\n  SENT : ${[...mine.men.map(desc), ...mine.picks].join(" | ")}\n  GOT  : ${[...theirs.men.map(desc), ...theirs.picks, theirs.cash ? `cash ${m(theirs.cash)}` : ""].filter(Boolean).join(" | ")}`);
  }
  console.log(`\n${trades.length} trades examined, ${runs.length} ratings runs.`);
}

main().catch((e) => { console.error("trade-comps failed:", e); process.exit(1); });

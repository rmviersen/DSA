import { makeSupabaseClient } from "./supabase-client";
import { roundGrade, levelLabel, teamLogoUrl, effectiveLevel, CANONICAL_LEVELS, injuryStatus, type DataFreshness } from "./display-helpers";
import { getDefaultLeagueId } from "./league";

const supabase = makeSupabaseClient();

async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const all: T[] = [];
  let from = 0;
  const PAGE = 1000;
  while (true) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE) break;
    from += PAGE;
  }
  return all;
}

// For an `.in("col", ids)` fetch where `ids` itself might exceed 1000 --
// PostgREST caps a single response at 1000 rows regardless of how many ids
// are requested, and a bare `.in()` (no `.order()`+`.range()` semantics to
// paginate against) needs the id LIST chunked instead. Added 2026-09-04 for
// /free-agency's ~1800-id calls into fetchComputedPlayers -- every id-scoped
// query below this point in that function used to assume "at most a few
// hundred ids" and would have silently dropped rows past 1000 otherwise.
export async function fetchByIdsChunked<T>(ids: number[], build: (chunk: number[]) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const CHUNK = 900;
  const all: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await build(ids.slice(i, i + CHUNK));
    if (error) throw error;
    if (data) all.push(...data);
  }
  return all;
}

// PERFORMANCE FIX (2026-08-25): used to fetch the ENTIRE players table's
// organization_id column (up to ~45,757 rows across ~46 sequential pages,
// unfiltered) just to build a Set of which org ids actually have players --
// this ran on every load of /players, /prospects, /TBL/prospects (via
// getTeamRankings too), and was a second, separate contributor to the
// multi-second load times Rees flagged 2026-08-25 (see the note on
// fetchComputedPlayers below for the bigger one). Fixed by getting the
// small candidate team list FIRST (there are only ~30-40 parent-null
// "teams" rows total), then checking each candidate for at least one
// matching player IN PARALLEL (Promise.all) rather than scanning the
// whole players table -- wall-clock cost is now roughly one round trip,
// not 46 sequential ones.
export async function getOrgTeams(leagueId: number) {
  const { data, error } = await supabase.from("teams").select("id,name,nickname").eq("dsa_league_id", leagueId).is("parent_team_id", null).order("name");
  if (error) throw error;
  const candidateTeams = data as { id: number; name: string; nickname: string }[];

  // "MLB parent org" = has parent_team_id null AND actually has players
  // attributed to it as an organization — filters out placeholder/conference
  // rows (e.g. "ODC Fire Conference") that also have a null parent but no
  // real roster.
  const hasPlayersResults = await Promise.all(
    candidateTeams.map(async (t) => {
      const { data: pd, error: pErr } = await supabase.from("players").select("id").eq("dsa_league_id", leagueId).eq("organization_id", t.id).limit(1);
      if (pErr) throw pErr;
      return { id: t.id, hasPlayers: (pd?.length ?? 0) > 0 };
    })
  );
  const validIds = new Set(hasPlayersResults.filter((r) => r.hasPlayers).map((r) => r.id));
  return candidateTeams.filter((t) => validIds.has(t.id));
}

export async function latestRefreshRunId(leagueId: number): Promise<number> {
  const { data, error } = await supabase
    .from("player_computed").select("refresh_run_id").eq("dsa_league_id", leagueId).order("refresh_run_id", { ascending: false }).limit(1).single();
  if (error || !data) throw new Error(`No player_computed data found: ${error?.message}`);
  return (data as { refresh_run_id: number }).refresh_run_id;
}

// Small nav-bar label showing how current the data is (2026-08-24) --
// distinct from latestRefreshRunId(): this reads refresh_runs directly and
// tolerates a null game_date (a run whose game-date pull failed shouldn't
// crash the whole nav), rather than joining through player_computed.
export async function getLatestGameDate(leagueId: number): Promise<string | null> {
  const { data, error } = await supabase
    .from("refresh_runs")
    .select("game_date")
    .eq("dsa_league_id", leagueId)
    .eq("status", "succeeded")
    .not("game_date", "is", null)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (data as { game_date: string } | null)?.game_date ?? null;
}

// Status for the public header's data badge (2026-09-18, revised same day per Rees:
// "the status should show as good if the data is updated... stats, ratings, player
// info, contracts"). A refresh only ever becomes "succeeded" after ALL of those
// landed (players, contracts, stats, ratings, computed grades), so "current" means the
// latest succeeded refresh is the newest data we could have -- a FAILED attempt that
// is not for a NEWER in-game date (e.g. a retry of a sim we already ingested, which
// happened with run 62) does not downgrade the badge. "refreshing" = a run started
// in the last 30 minutes and hasn't finished; "delayed" = a newer sim's refresh
// failed (its game date is past the last success), or nothing has succeeded in 7 days.
export async function getDataFreshness(leagueId: number): Promise<DataFreshness> {
  const { data, error } = await supabase
    .from("refresh_runs").select("id,status,started_at,completed_at,game_date,ratings_included")
    .eq("dsa_league_id", leagueId).order("id", { ascending: false }).limit(15);
  if (error) throw error;
  const runs = (data ?? []) as { id: number; status: string; started_at: string; completed_at: string | null; game_date: string | null; ratings_included: boolean | null }[];
  const lastOk = runs.find((r) => r.status === "succeeded" && r.game_date !== null) ?? null;
  const latest = runs[0] ?? null;
  const now = Date.now();
  let state: DataFreshness["state"] = "current";
  if (latest && lastOk && latest.id > lastOk.id) {
    if (latest.status === "running" && now - new Date(latest.started_at).getTime() < 30 * 60 * 1000) state = "refreshing";
    else if (latest.status === "failed" && latest.game_date !== null && latest.game_date > (lastOk.game_date as string)) state = "delayed";
  }
  if (lastOk?.completed_at && now - new Date(lastOk.completed_at).getTime() > 7 * 24 * 3600 * 1000) state = "delayed";
  // Computed-ratings freshness (2026-10-06). "succeeded" only means the RAW pull landed; the ratings/rankings
  // the site actually shows come from player_computed, which a later step produces (and which can fail, or be
  // refused by compute-ratings' sanity gate). From 2026-09-24 to 2026-10-06 every refresh "succeeded" while
  // player_computed stayed stuck on run 67 -- and this badge still said Current. So if the newest
  // ratings-bearing succeeded run has no computed ratings of its own after a 45-minute grace period (the
  // compute step runs right after the run is marked succeeded), the data is NOT current.
  const lastOkRatings = runs.find((r) => r.status === "succeeded" && r.ratings_included === true) ?? null;
  if (lastOkRatings) {
    const { data: compRow, error: compErr } = await supabase
      .from("player_computed").select("refresh_run_id").eq("dsa_league_id", leagueId).order("refresh_run_id", { ascending: false }).limit(1).maybeSingle();
    if (compErr) throw compErr;
    const computedRunId = (compRow as { refresh_run_id: number } | null)?.refresh_run_id ?? 0;
    const finishedAt = new Date(lastOkRatings.completed_at ?? lastOkRatings.started_at).getTime();
    if (computedRunId < lastOkRatings.id && now - finishedAt > 45 * 60 * 1000) state = "delayed";
  }
  return { gameDate: lastOk?.game_date ?? null, completedAt: lastOk?.completed_at ?? null, state };
}

export interface TeamRankingRow {
  team_id: number;
  name: string;
  nickname: string;
  logoUrl: string | null;
  minorsRank: number | null;
  battingProspectRank: number | null;
  pitchingProspectRank: number | null;
  readinessRank: number | null;
  top100Count: number;
  // Org's own top 3 prospects (2026-08-20) -- always 0-3 entries, selected
  // and ordered by prospect_org_rank, but `rank` here is each player's
  // LEAGUEWIDE prospect_rank (per Rees's follow-up: the number shown should
  // be their overall rank, not their 1/2/3 org-relative slot). Highlighted
  // in the table's detail row instead of the old plain rank-summary text.
  topProspects: { rank: number | null; role: string | null; name: string }[];
}

// League-wide farm-system rankings, for the table next to /prospects.
// minorsRank/battingProspectRank/pitchingProspectRank/readinessRank all come
// straight from team_computed -- a faithful port of the original Power BI
// "RLB" methodology (see compute-team-ratings.ts's comments): minors/batting/
// pitching are avg Prospect Potential of the org's top 20/10-hitters/
// 10-pitchers by prospect_org_rank; readiness is avg CURRENT Overall of that
// same top-20 pool (how close the system already is, not its ceiling). Not
// something invented for this table -- reused as-is.
export async function getTeamRankings(leagueId: number): Promise<TeamRankingRow[]> {
  const refreshRunId = await latestRefreshRunId(leagueId);
  const orgTeams = await getOrgTeams(leagueId);
  const teamIds = orgTeams.map((t) => t.id);
  if (teamIds.length === 0) return [];

  const { data: tcData, error: tcErr } = await supabase.from("team_computed")
    .select("team_id,minors_rank,batting_prospect_rank,pitching_prospect_rank,tbl_readiness_rank")
    .eq("refresh_run_id", refreshRunId).in("team_id", teamIds);
  if (tcErr) throw tcErr;
  const tcByTeam = new Map((tcData as { team_id: number; minors_rank: number | null; batting_prospect_rank: number | null; pitching_prospect_rank: number | null; tbl_readiness_rank: number | null }[])
    .map((r) => [r.team_id, r]));

  // # of this org's players in the current leaguewide top 100 prospects.
  // "players!player_computed_player_id_fkey" (not the bare "players"
  // shorthand), 2026-08-31 gotcha: player_computed gained a SECOND foreign
  // key to players the same day (comp_player_id, for the player-comp
  // feature), so PostgREST can no longer infer which relationship a bare
  // "players(...)" embed means -- it started hard-erroring with PGRST201
  // ("more than one relationship was found") on every embedded join from
  // this table, breaking /prospects and /TBL/prospects outright. Every
  // embedded players(...) join off player_computed anywhere in this file
  // needs this same explicit constraint-name disambiguation now.
  const top100Rows = await fetchAll<{ player_id: number; players: { organization_id: number | null } | null }>((from, to) =>
    supabase.from("player_computed")
      .select("player_id,players!player_computed_player_id_fkey(organization_id)")
      .eq("refresh_run_id", refreshRunId).not("prospect_rank", "is", null).lte("prospect_rank", 100)
      .range(from, to) as never
  );
  const top100CountByOrg = new Map<number, number>();
  top100Rows.forEach((r) => {
    const orgId = r.players?.organization_id;
    if (orgId != null) top100CountByOrg.set(orgId, (top100CountByOrg.get(orgId) ?? 0) + 1);
  });

  // Each org's own top 3 prospects, SELECTED by prospect_org_rank (org-
  // relative, so no teamIds filter needed: the <=3 cutoff is already scoped
  // per org) but DISPLAYED with prospect_rank -- the leaguewide rank, per
  // Rees 2026-08-20 ("should be the prospect's overall rank, not just
  // 1,2,3"). org_rank still drives which 3 players and their order; it just
  // isn't the number shown next to them anymore.
  const top3Rows = await fetchAll<{ player_id: number; prospect_org_rank: number | null; prospect_rank: number | null; role: string | null; players: { first_name: string; last_name: string; organization_id: number | null } | null }>((from, to) =>
    supabase.from("player_computed")
      .select("player_id,prospect_org_rank,prospect_rank,role,players!player_computed_player_id_fkey(first_name,last_name,organization_id)")
      .eq("refresh_run_id", refreshRunId).not("prospect_org_rank", "is", null).lte("prospect_org_rank", 3)
      .range(from, to) as never
  );
  const top3ByOrg = new Map<number, { orgRank: number; rank: number | null; role: string | null; name: string }[]>();
  top3Rows.forEach((r) => {
    const orgId = r.players?.organization_id;
    if (orgId == null || r.prospect_org_rank == null || !r.players) return;
    const list = top3ByOrg.get(orgId) ?? [];
    list.push({ orgRank: r.prospect_org_rank, rank: r.prospect_rank, role: r.role, name: `${r.players.first_name} ${r.players.last_name}` });
    top3ByOrg.set(orgId, list);
  });
  top3ByOrg.forEach((list) => list.sort((a, b) => a.orgRank - b.orgRank));

  return orgTeams
    .map((t) => {
      const tc = tcByTeam.get(t.id);
      return {
        team_id: t.id,
        name: t.name,
        nickname: t.nickname,
        logoUrl: teamLogoUrl(t.name, t.nickname),
        minorsRank: tc?.minors_rank ?? null,
        battingProspectRank: tc?.batting_prospect_rank ?? null,
        pitchingProspectRank: tc?.pitching_prospect_rank ?? null,
        readinessRank: tc?.tbl_readiness_rank ?? null,
        top100Count: top100CountByOrg.get(t.id) ?? 0,
        topProspects: top3ByOrg.get(t.id) ?? [],
      };
    })
    .sort((a, b) => (a.minorsRank ?? 999) - (b.minorsRank ?? 999));
}

async function latestDraftClassImportId(leagueId: number): Promise<{ id: number; draft_year: number } | null> {
  const { data, error } = await supabase
    .from("draft_class_imports").select("id,draft_year").eq("dsa_league_id", leagueId).order("id", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data as { id: number; draft_year: number } | null;
}

interface RatingsSlice {
  cntct: number | null; pow: number | null; eye: number | null; speed: number | null;
  stf: number | null; mov: number | null; ctrl: number | null; stm: number | null;
  // Potential-side counterparts (2026-09-13, Rees's ask, for /draft -- an
  // amateur's CURRENT Con/Pow/Eye/Stf/Mov/Ctrl is close to meaningless next
  // to a rostered player's, so the draft board shows these instead). No
  // pot_speed/pot_stm exist in this data at all (confirmed against the real
  // schema) -- Speed/Stamina have no potential-side grade to swap to, which
  // is exactly why Rees's ask named only these three pairs, not all four.
  pot_cntct: number | null; pot_pow: number | null; pot_eye: number | null;
  pot_stf: number | null; pot_mov: number | null; pot_ctrl: number | null;
  pos: string | null;
  // Injury proneness (2026-09-09, Rees's ask -- a filter for /free-agency).
  // Real distinct values confirmed: "Iron Man"/"Durable"/"Normal"/"Fragile"/
  // "Wrecked" (best to worst) -- the same field rating-engine.ts's own
  // isBustRisk check already reads (`r.prone === "Fragile" || "Wrecked"`),
  // just not previously surfaced to any page.
  prone: string | null;
  // Makeup traits (2026-09-14, Rees's ask, for /draft's Work Ethic column
  // and Draft Value formula) -- real, already-categorical "H"/"N"/"L"
  // values confirmed directly against the schema, no mapping needed.
  // `int_` (not `int` -- avoids colliding with the SQL type name) is
  // Intelligence, consumed only by the Draft Value formula below, not shown
  // as its own column (Rees asked for a Work Ethic column specifically).
  wrkethic: string | null;
  int_: string | null;
}

export interface PlayerRow extends RatingsSlice {
  player_id: number;
  first_name: string;
  last_name: string;
  team_name: string | null;
  team_nickname: string | null;
  team_abbr: string | null;
  age: number | null;
  overall: number;
  potential: number;
  prospect_potential: number;
  prospect_rank: number | null;
  org_rank: number | null;
  prospect_org_rank: number | null;
  prospect_role_rank: number | null; // leaguewide rank within role bucket, by prospect_potential (2026-08-27)
  role: string | null; // projected defensive role grouping (SP/RP/INF/OF/C/UTIL) -- distinct from `pos` (raw current position)
  ph: "H" | "P" | null; // hitter/pitcher, from player_computed -- added 2026-08-27 for /players and /draft's H/P filter
  // Current-season, current-LEVEL only (2026-08-27) -- same convention
  // ProspectRow's seasonTotals already uses (see getTopProspectsDetailed).
  // war applies to both hitters and pitchers; ab is hitters-only, ip is
  // pitchers-only -- whichever doesn't apply to this player's ph is null.
  war: number | null;
  ab: number | null;
  ip: number | null;
  // Which level war/ab/ip actually came from (2026-09-04, Rees's ask) --
  // two players can show the same WAR number while one earned it in the
  // majors and the other in AAA, which is a completely different signal.
  // Null whenever war/ab/ip are also null (nothing to label).
  statLevel: string | null;
  // Free-agent value-vs-demand (2026-09-04, Rees's ask) -- null for every
  // consumer except /free-agency, which is the only place any of these
  // three actually gets populated (a rostered player has no demand to
  // compare against). demandSalary is the real AAV a free agent is asking
  // for (from the manual OOTP export -- see free_agent_demands); fairValueAav
  // is what the existing market-rate curve says that talent level/role is
  // actually worth; valueGapPct = (fairValueAav - demandSalary) / fairValueAav
  // * 100 -- positive means he's asking for LESS than he's worth (a bargain),
  // negative means he's asking for MORE (an overpay).
  // "Raw Bat/Pitch" (2026-12-23, /free-agency only): the model's Batting for hitters, lib/raw-pitching.ts for pitchers.
  rawBatPitch?: number | null;
  demandSalary: number | null;
  fairValueAav: number | null;
  valueGapPct: number | null;
  // "Sign" (2026-09-06, Rees's ask) -- null for every consumer except
  // /free-agency (same convention as the value-vs-demand fields above): would
  // signing this free agent improve OKC's own minor-league system at his
  // role/level? true/false when evaluable; null when there's no real stat-
  // based level to evaluate against (see free-agency-query.ts for the exact
  // rule). suggestedSignLevel is independent of the flag itself -- shown
  // whenever role+Overall are available, via the same role x level Overall
  // benchmark ladder the ETA calculation uses to find where a profile fits.
  signFlag: boolean | null;
  suggestedSignLevel: string | null;
  draft_year: number | null;
  draft_round: number | null;
  draft_overall_pick: number | null;
  // Nearest established-MLB-player comp (2026-08-31) -- see
  // scripts/compute-ratings.ts's "Player comp" section for the full
  // methodology. compPlayerId/compSimilarity come straight from
  // player_computed; compPlayerName is resolved here since the comp
  // target is often someone NOT already in this query's own result set
  // (an established veteran, not a fellow prospect). All null for anyone
  // with no comp -- a non-prospect (comps are only computed for the
  // prospect pool) or, in principle, a prospect whose role bucket had no
  // established candidates at all (not currently observed in real data).
  compPlayerId: number | null;
  compPlayerName: string | null;
  compSimilarity: number | null;
  // Injury status (2026-09-10, Rees's ask, from /free-agency: red name +
  // injury length, "in a small, discreet way so it doesn't add another
  // wide column"). Generic like Durability, not gated to /free-agency --
  // an injured prospect is relevant info on /players and /draft too.
  // isInjured drives the red name color; injuryBadge is the compact
  // "DTD"/"12d" text shown right next to it; injuryLabel is the fuller
  // sentence for its tooltip. See display-helpers.ts's injuryStatus() for
  // the shared logic (also used by /players/[id]'s bio section).
  isInjured: boolean;
  injuryBadge: string | null;
  injuryLabel: string;
  // Live draft status (2026-09-13, Rees's ask, mid-first-round) -- null for
  // every consumer except /draft (same "null everywhere else" convention as
  // demandSalary/signFlag above). NOT the same thing as draft_year/draft_
  // round/draft_overall_pick above -- those come from the player's own
  // `players` row, which StatsPlus doesn't populate until the WHOLE draft is
  // finalized, so they read blank for a player picked minutes ago in a draft
  // still in progress. draftedByTeam instead comes from the live draft_picks
  // table (kept current by `npm run check-draft-picks`, which reads the
  // public draftv2 feed directly) -- the only source that's actually correct
  // while a draft is live. Set in getTopDraftees, not fetchComputedPlayers.
  draftedByTeam: string | null;
  // The live pick behind draftedByTeam (2026-10-20, Rees: show the short team name and the round/pick): StatsPlus team code (e.g. "OKC", the same
  // team_batting_stats_snapshots.abbr source as team_abbr), round, and overall pick. All null for an undrafted player and everywhere but /draft.
  draftedByAbbr: string | null;
  livePickRound: number | null;
  livePickInRound: number | null;
  livePickOverall: number | null;
  // Real field positions this player clears eligibility for (2026-09-14,
  // Trade Finder's ask) -- the Lineup optimizer's own eligibility gates
  // (potential position grade, plus arm/range for SS/3B), computed and
  // populated externally (see trade-finder-query.ts's eligiblePositionsFor)
  // since fetchComputedPlayers doesn't fetch the raw pot_X/arm/range fields
  // needed -- empty array for every consumer that doesn't set it (same
  // "default everywhere else" convention as draftedByTeam above).
  eligiblePositions: string[];
  // Trade-block-specific info (2026-09-14, Rees's follow-up asks: "the
  // related note from the trade block" and "contract information") -- null/
  // empty for every consumer except /trade-finder's full block table, same
  // "default everywhere else" convention as draftedByTeam/eligiblePositions
  // above. tradeBlockNote is the listing GM's own free-text asking price
  // (often empty, matching trade_block_snapshots.note's own convention);
  // contractAav/controlYears are this player's REAL current contract, not a
  // Trade Finder-computed value -- populated externally in
  // trade-finder-query.ts's getTradeBlockMeta since fetchComputedPlayers
  // doesn't otherwise touch the contracts table at all.
  tradeBlockNote: string | null;
  contractAav: number | null;
  controlYears: number | null;
  // Draft-specific metrics (2026-09-14, Rees's ask) -- both null for every
  // consumer except /draft, computed in getTopDraftees. See that function's
  // own comment for the exact Draft Value formula and Hypothetical Prospect
  // Rank derivation.
  draftValue: number | null;
  hypotheticalProspectRank: number | null;
}

// PERFORMANCE FIX (2026-08-25): this function used to fetch `players` FIRST
// (unfiltered, up to the full ~45,757-row table when no orgId/playerIds
// scope applied -- the exact case /TBL/prospects and /prospects use by
// default), then chunk-fetch player_computed and player_ratings_snapshots
// for ALL of them in batches of 500, THEN finally sort and slice down to
// `opts.limit` in JS. For the unfiltered leaguewide case that was ~46
// pages just for `players`, plus ~92 more each for player_computed and
// player_ratings_snapshots -- 230+ sequential round trips to build a
// 500-row list, which is exactly what was making /TBL/prospects take
// 20+ seconds to load (confirmed in dev server logs all session, Rees
// flagged it live 2026-08-25). Fixed by querying player_computed FIRST,
// with the sort and limit applied IN the query (pushed down to Postgres)
// instead of in JS after the fact -- then only fetching players/ratings
// for that much smaller resulting set. Queries a small buffer beyond
// opts.limit (+50) and still re-sorts/re-slices in JS afterward as a
// safety net, in case a handful of player_computed rows lack a matching
// players/ratings row (shouldn't happen in healthy data, but the original
// code silently tolerated it by filtering those out, so this preserves
// that behavior rather than risking returning fewer than `limit` rows).
// Exported 2026-09-04 for /free-agency (lib/free-agency-query.ts) to reuse
// directly via its `playerIds` scope, rather than duplicating this whole
// player_computed + players + ratings + WAR/AB/IP join.
export async function fetchComputedPlayers(opts: { leagueId: number; orgId?: number; prospectsOnly?: boolean; playerIds?: number[]; limit: number }) {
  const refreshRunId = await latestRefreshRunId(opts.leagueId);

  // Org-scoped case: get that org's player IDs first. Cheap -- one org's
  // full roster + minors + international complex is at most a few hundred
  // players, nothing like the leaguewide ~45,757.
  let orgPlayerIds: number[] | undefined;
  if (opts.orgId) {
    const orgPlayers = await fetchAll<{ id: number }>((from, to) =>
      supabase.from("players").select("id").eq("dsa_league_id", opts.leagueId).eq("organization_id", opts.orgId).order("id").range(from, to) as never
    );
    orgPlayerIds = orgPlayers.map((p) => p.id);
    if (orgPlayerIds.length === 0) return [];
  }
  const idFilter = opts.playerIds ?? orgPlayerIds;

  // Paginated instead of one .limit() call (2026-09-04, fixed for
  // /free-agency, the first caller ever to request more than 1000 rows) --
  // Supabase/PostgREST silently caps a single request at 1000 rows
  // regardless of the requested .limit() value (the same "select() caps at
  // 1000 rows by default" gotcha documented elsewhere in this codebase,
  // just triggered here via .limit() instead of an unbounded .select()).
  // Every existing caller (getTopPlayers/getTopDraftees, limit <= 500) only
  // ever needed a single page and behaves identically -- this only changes
  // behavior for a request that actually exceeds 1000 rows.
  type ComputedRow = { player_id: number; overall: number; potential: number; prospect_potential: number; prospect_rank: number | null; org_rank: number | null; prospect_org_rank: number | null; prospect_role_rank: number | null; role: string | null; ph: "H" | "P" | null; comp_player_id: number | null; comp_similarity: number | null };
  const sortCol: "overall" | "prospect_potential" = opts.prospectsOnly ? "prospect_potential" : "overall";
  const targetCount = opts.limit + 50;
  const computed: ComputedRow[] = [];
  if (idFilter) {
    // Real bug found and fixed 2026-09-06: `.in("player_id", idFilter)` was
    // passed UNCHUNKED into a single request below -- fine for the small
    // org-scoped case (a few hundred ids), but /free-agency's full candidate
    // pool grew past ~2,100 ids the day this broke (adding real international
    // free agents like Jong-su Im, previously wrongly excluded -- see
    // free-agency-query.ts), and a ~2,100-id `.in()` filter serialized into a
    // GET request's query string blew past PostgREST's ~16KB URL/header
    // limit (real error: HeadersOverflowError, "Your request URL is 16940
    // characters"). `fetchByIdsChunked` (right above) exists for exactly
    // this and was already used for this function's OTHER id-scoped lookups
    // (ratings/batting/pitching) -- this was the one spot that still needed
    // it. Since idFilter already defines the exact universe of ids wanted,
    // there's no ordering/pagination to preserve per chunk -- fetch every
    // matching row across as many chunks as needed, then sort+trim to
    // targetCount in JS, which reproduces the exact same final `computed`
    // array the old single-query .order()+.range() approach would have
    // produced (same sort column, same targetCount cutoff), just without
    // the URL-length ceiling.
    const rows = await fetchByIdsChunked<ComputedRow>(idFilter, (chunk) => {
      let cq = supabase
        .from("player_computed")
        .select("player_id,overall,potential,prospect_potential,prospect_rank,org_rank,prospect_org_rank,prospect_role_rank,role,ph,comp_player_id,comp_similarity")
        .eq("refresh_run_id", refreshRunId)
        .in("player_id", chunk);
      if (opts.prospectsOnly) cq = cq.not("prospect_rank", "is", null);
      return cq as never;
    });
    rows.sort((a, b) => b[sortCol] - a[sortCol]);
    computed.push(...rows.slice(0, targetCount));
  } else {
    const PAGE = 1000;
    let from = 0;
    while (computed.length < targetCount) {
      let cq = supabase
        .from("player_computed")
        .select("player_id,overall,potential,prospect_potential,prospect_rank,org_rank,prospect_org_rank,prospect_role_rank,role,ph,comp_player_id,comp_similarity")
        .eq("refresh_run_id", refreshRunId)
        .order(sortCol, { ascending: false })
        .range(from, Math.min(from + PAGE, targetCount) - 1);
      if (opts.prospectsOnly) cq = cq.not("prospect_rank", "is", null);
      const { data, error } = await cq;
      if (error) throw error;
      if (!data || data.length === 0) break;
      computed.push(...(data as ComputedRow[]));
      if (data.length < PAGE) break;
      from += PAGE;
    }
  }
  const relevantIds = computed.map((c) => c.player_id);
  if (relevantIds.length === 0) return [];

  // Comp targets are frequently NOT in relevantIds at all (an established
  // veteran comp'd against a prospect is almost never also a top-200
  // prospect himself) -- a separate small lookup, not reusable with the
  // `players` fetch below.
  const compPlayerIds = [...new Set(computed.map((c) => c.comp_player_id).filter((id): id is number => id !== null))];
  const compNameById = new Map<number, string>();
  if (compPlayerIds.length > 0) {
    const { data: compPlayers, error: compErr } = await supabase
      .from("players").select("id,first_name,last_name").eq("dsa_league_id", opts.leagueId).in("id", compPlayerIds);
    if (compErr) throw compErr;
    (compPlayers as { id: number; first_name: string; last_name: string }[]).forEach((p) =>
      compNameById.set(p.id, `${p.first_name} ${p.last_name}`)
    );
  }

  // Real bug found 2026-09-10 while verifying the dsa_league_id threading
  // work: this comment used to claim "fits in one page/chunk in every
  // realistic case" -- wrong. getRule5DraftBoard's toDraftIds (every OTHER
  // org's eligible Rule 5 candidates, confirmed 1,800+ real players
  // leaguewide) passes through fetchComputedPlayers with a matching
  // opts.limit, so relevantIds itself can run well past 1,000 -- a plain
  // `.in("id", relevantIds)` unchunked then blows past PostgREST's ~16KB
  // URL/header limit (real error: HeadersOverflowError, "Your request URL
  // is 17145 characters"), same bug class already fixed for the
  // player_computed fetch above (2026-09-06) but never ported to this one.
  // fetchByIdsChunked, not fetchAll+.in() -- same fix, same reason.
  const players = await fetchByIdsChunked<{ id: number; first_name: string; last_name: string; age: number | null; organization_id: number | null; team_id: number | null; level: number | null; league_id: number | null; draft_year: number | null; draft_round: number | null; draft_overall_pick: number | null; injury_is_injured: boolean | null; is_on_dl: boolean | null; is_on_dl60: boolean | null; injury_left: number | null }>(
    relevantIds,
    (chunk) =>
      supabase.from("players").select("id,first_name,last_name,age,organization_id,team_id,level,league_id,draft_year,draft_round,draft_overall_pick,injury_is_injured,is_on_dl,is_on_dl60,injury_left").eq("dsa_league_id", opts.leagueId).in("id", chunk) as never
  );
  const playerById = new Map(players.map((p) => [p.id, p]));

  const teams = await fetchAll<{ id: number; name: string; nickname: string }>((from, to) =>
    supabase.from("teams").select("id,name,nickname").eq("dsa_league_id", opts.leagueId).range(from, to) as never
  );
  const teamById = new Map(teams.map((t) => [t.id, t]));

  // team_id -> abbreviation, same pattern getTopProspectsDetailed already
  // uses below -- teams itself has no abbr column; team_batting_stats_
  // snapshots does (StatsPlus's own "OKC"/"NY"-style codes). Ordered by
  // year descending so a relocated/rebranded team's CURRENT abbreviation
  // wins the dedup, not an arbitrary old one (see that other call site's
  // comment for the real Kingston->OKC case this was caught on).
  const abbrRows = await fetchAll<{ team_id: number; abbr: string }>((from, to) =>
    supabase.from("team_batting_stats_snapshots").select("team_id,abbr").eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).range(from, to) as never
  );
  const abbrByTeamId = new Map<number, string>();
  abbrRows.forEach((r) => { if (!abbrByTeamId.has(r.team_id)) abbrByTeamId.set(r.team_id, r.abbr); });

  const ratingsById = new Map<number, RatingsSlice>();
  const ratingsData = await fetchByIdsChunked<{ player_id: number } & RatingsSlice>(relevantIds, (chunk) =>
    supabase
      .from("player_ratings_snapshots")
      .select("player_id,cntct,pow,eye,speed,stf,mov,ctrl,stm,pos,prone,pot_cntct,pot_pow,pot_eye,pot_stf,pot_mov,pot_ctrl,wrkethic,int_")
      .eq("refresh_run_id", refreshRunId)
      .in("player_id", chunk) as never
  );
  ratingsData.forEach((r) => ratingsById.set(r.player_id, r));

  // WAR/AB/IP (2026-08-27, Rees's spec) -- current season, current LEVEL
  // only, same convention getTopProspectsDetailed's seasonTotals already
  // uses. relevantIds is at most opts.limit+50 (a few hundred at most), so
  // this is one direct query per stat table, not the chunked-by-500 pattern
  // getTopProspectsDetailed needs for its up-to-200-ID case plus historical
  // baseline lookups -- no real need for that here.
  const { data: statYearRow } = await supabase
    .from("player_batting_stats_snapshots").select("year")
    .eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).limit(1).maybeSingle();
  const statSeasonYear = (statYearRow as { year: number } | null)?.year ?? null;

  const warAbIpById = new Map<number, { war: number | null; ab: number | null; ip: number | null; statLevel: string | null }>();
  if (statSeasonYear !== null) {
    const batData = await fetchByIdsChunked<{ player_id: number; level_id: number; ab: number; war: number | null }>(relevantIds, (chunk) =>
      supabase
        .from("player_batting_stats_snapshots")
        .select("player_id,level_id,ab,war")
        .eq("refresh_run_id", refreshRunId).eq("year", statSeasonYear).eq("split_id", 1).in("player_id", chunk) as never
    );
    const pitData = await fetchByIdsChunked<{ player_id: number; level_id: number; ip: number; war: number | null }>(relevantIds, (chunk) =>
      supabase
        .from("player_pitching_stats_snapshots")
        .select("player_id,level_id,ip,war")
        .eq("refresh_run_id", refreshRunId).eq("year", statSeasonYear).eq("split_id", 1).in("player_id", chunk) as never
    );

    const batByPlayer = new Map<number, { level_id: number; ab: number; war: number | null }[]>();
    batData.forEach((r) => {
      const arr = batByPlayer.get(r.player_id) ?? [];
      arr.push(r);
      batByPlayer.set(r.player_id, arr);
    });
    const pitByPlayer = new Map<number, { level_id: number; ip: number; war: number | null }[]>();
    pitData.forEach((r) => {
      const arr = pitByPlayer.get(r.player_id) ?? [];
      arr.push(r);
      pitByPlayer.set(r.player_id, arr);
    });

    const sumStat = (arr: number[]) => arr.reduce((a, b) => a + b, 0);
    for (const c of computed) {
      const p = playerById.get(c.player_id);
      if (!p || p.level === null) continue;
      // Same label the player themself would show elsewhere (e.g. org-minors,
      // player detail) -- effectiveLevel resolves the level=4 A/A+ ambiguity
      // using this player's own league_id, not a guess.
      const statLevel = levelLabel(effectiveLevel(p.level, p.league_id, opts.leagueId));
      // A player can have more than one stint AT their current level in a
      // season (optioned/recalled, etc.) -- sum across matching stints
      // rather than taking the first, same fix as HANDOFF gotcha 15.
      if (c.ph === "H") {
        const stints = (batByPlayer.get(c.player_id) ?? []).filter((x) => x.level_id === p.level);
        if (stints.length > 0) {
          warAbIpById.set(c.player_id, {
            war: stints.some((x) => x.war !== null) ? sumStat(stints.map((x) => x.war ?? 0)) : null,
            ab: sumStat(stints.map((x) => x.ab)),
            ip: null,
            statLevel,
          });
        }
      } else if (c.ph === "P") {
        const stints = (pitByPlayer.get(c.player_id) ?? []).filter((x) => x.level_id === p.level);
        if (stints.length > 0) {
          warAbIpById.set(c.player_id, {
            war: stints.some((x) => x.war !== null) ? sumStat(stints.map((x) => x.war ?? 0)) : null,
            ab: null,
            ip: sumStat(stints.map((x) => x.ip)),
            statLevel,
          });
        }
      }
    }
  }

  const sortKey = opts.prospectsOnly ? "prospect_potential" : "overall";
  const rows: PlayerRow[] = computed
    .map((c) => {
      const p = playerById.get(c.player_id);
      const rt = ratingsById.get(c.player_id);
      const team = p?.team_id ? teamById.get(p.team_id) : undefined;
      const wai = warAbIpById.get(c.player_id);
      if (!p || !rt) return null;
      const inj = injuryStatus(p);
      return {
        player_id: c.player_id,
        first_name: p.first_name, last_name: p.last_name, age: p.age,
        team_name: team?.name ?? null, team_nickname: team?.nickname ?? null,
        team_abbr: p.team_id ? (abbrByTeamId.get(p.team_id) ?? null) : null,
        overall: c.overall, potential: c.potential, prospect_potential: c.prospect_potential,
        prospect_rank: c.prospect_rank, org_rank: c.org_rank, prospect_org_rank: c.prospect_org_rank,
        prospect_role_rank: c.prospect_role_rank, role: c.role, ph: c.ph,
        war: wai?.war ?? null, ab: wai?.ab ?? null, ip: wai?.ip ?? null, statLevel: wai?.statLevel ?? null,
        demandSalary: null as number | null, fairValueAav: null as number | null, valueGapPct: null as number | null,
        signFlag: null as boolean | null, suggestedSignLevel: null as string | null,
        // StatsPlus returns literal 0, not null, for players who were never
        // drafted (international signees, etc.) -- confirmed 2026-08-19.
        // Normalize to null here so every consumer of PlayerRow gets a
        // consistent "not drafted" signal instead of a misleading "0".
        draft_year: p.draft_year || null, draft_round: p.draft_round || null, draft_overall_pick: p.draft_overall_pick || null,
        compPlayerId: c.comp_player_id,
        compPlayerName: c.comp_player_id !== null ? (compNameById.get(c.comp_player_id) ?? null) : null,
        compSimilarity: c.comp_similarity,
        isInjured: inj.isInjured, injuryBadge: inj.badge, injuryLabel: inj.label,
        draftedByTeam: null as string | null,
        draftedByAbbr: null as string | null, livePickRound: null as number | null, livePickInRound: null as number | null, livePickOverall: null as number | null,
        eligiblePositions: [] as string[],
        tradeBlockNote: null as string | null, contractAav: null as number | null, controlYears: null as number | null,
        draftValue: null as number | null, hypotheticalProspectRank: null as number | null,
        ...rt,
      };
    })
    .filter((r): r is PlayerRow => r !== null)
    .sort((a, b) => b[sortKey] - a[sortKey])
    .slice(0, opts.limit);

  return rows;
}

export function getTopPlayers(leagueId: number, orgId?: number) {
  return fetchComputedPlayers({ leagueId, orgId, limit: 100 });
}

export function getTopProspects(leagueId: number, orgId?: number) {
  return fetchComputedPlayers({ leagueId, orgId, prospectsOnly: true, limit: 100 });
}

export interface RoleLevelBenchmarkCell {
  level: number;
  avgValue: number | null;
  n: number;
}
export interface RoleLevelBenchmarkRow {
  role: string;
  byLevel: RoleLevelBenchmarkCell[]; // always 8 entries, in canonical-level order (see display-helpers.ts's effectiveLevel/LEVEL_LABELS): MLB/AAA/AA/A+/A/A-/Rookie/International
}

// "overall" powers the original Role x Level table; "batting"/"fielding"
// (added 2026-08-24, Rees's spec) power two more built the exact same way,
// just averaging player_computed's batting/fielding column instead --
// requested alongside the catcher batting multiplier work, to see the
// batting/fielding pipelines on their own rather than only blended into
// Overall.
export type RoleLevelBenchmarkMetric = "overall" | "batting" | "fielding";

// Powers the Glossary page and the role-aware ETA model in
// scripts/compute-ratings.ts -- this is a read-only view of the exact same
// aggregation that script performs at refresh time, kept here so the page
// can show current numbers without needing a persisted table. Level 1 (MLB)
// is restricted to the real active roster (`is_active = true`) -- confirmed
// 2026-08-24 that `is_active` is a level-1-only concept in this data (every
// level 2-6 row has it false unconditionally), so this filter only ever
// affects the MLB row, never wipes out a minor-league level. Without it, the
// MLB row included ~1,400 non-active level-1 rows (DFA'd players, and
// international/complex signees mistagged at level 1) alongside the ~890
// real active-roster ones, which was dragging several roles' "MLB average"
// below their own AAA average.
export async function getRoleLevelBenchmarks(leagueId: number, metric: RoleLevelBenchmarkMetric = "overall"): Promise<RoleLevelBenchmarkRow[]> {
  const refreshRunId = await latestRefreshRunId(leagueId);

  const players = await fetchAll<{ id: number; level: number | null; is_active: boolean | null; league_id: number | null }>((from, to) =>
    supabase.from("players").select("id,level,is_active,league_id").eq("dsa_league_id", leagueId).not("level", "is", null).range(from, to) as never
  );
  const playerById = new Map(players.map((p) => [p.id, p]));

  // `value:${metric}` aliases whichever player_computed column we're
  // averaging (overall/batting/fielding) to a single consistent field name,
  // so the aggregation loop below doesn't need to know which metric it's
  // summing.
  const computed = await fetchAll<{ player_id: number; role: string | null; value: number }>((from, to) =>
    supabase.from("player_computed").select(`player_id,role,value:${metric}`).eq("refresh_run_id", refreshRunId).range(from, to) as never
  );

  const sums = new Map<string, Map<number, { sum: number; n: number }>>();
  for (const c of computed) {
    if (!c.role) continue;
    const p = playerById.get(c.player_id);
    const level = effectiveLevel(p?.level ?? null, p?.league_id ?? null, leagueId);
    if (level == null || level < 1 || level > 8) continue;
    if (level === 1 && p?.is_active !== true) continue; // real MLB row only -- international players already remapped to 7 above, so this can't accidentally exclude them
    if (!sums.has(c.role)) sums.set(c.role, new Map());
    const byLevel = sums.get(c.role)!;
    const cell = byLevel.get(level) ?? { sum: 0, n: 0 };
    cell.sum += c.value;
    cell.n += 1;
    byLevel.set(level, cell);
  }

  // ROLE_ORDER (module-level, below) matches ProspectTable.tsx's own order --
  // roughly pitchers first, then hitters by defensive spectrum.
  return ROLE_ORDER.filter((role) => sums.has(role)).map((role) => {
    const byLevel = sums.get(role)!;
    return {
      role,
      byLevel: CANONICAL_LEVELS.map((level) => {
        const cell = byLevel.get(level);
        return { level, avgValue: cell ? cell.sum / cell.n : null, n: cell?.n ?? 0 };
      }),
    };
  });
}

// "Level-age" benchmarks (2026-09-06, Rees's ask) -- the standard "age
// relative to level" scouting concept: how old is a TYPICAL player at each
// level, leaguewide, so any individual player's own age can be read in
// context (younger than typical = ahead of the normal development curve;
// older = behind it / organizational filler risk). Deliberately a plain
// average AGE per level, not a joint age+level Overall benchmark -- a
// different, simpler question than getRoleLevelBenchmarks answers. Same
// population rules as that function (leaguewide, effectiveLevel-normalized,
// MLB restricted to the real active roster) so the two stay directly
// comparable/consistent, and same "not persisted, read live" architecture --
// no schema change, no rating-engine involvement, just a query.
export interface LevelAgeBenchmarkCell {
  level: number;
  avgAge: number | null;
  avgAgeHitter: number | null;
  avgAgePitcher: number | null;
  n: number;
}
export async function getLevelAgeBenchmarks(leagueId: number): Promise<LevelAgeBenchmarkCell[]> {
  const refreshRunId = await latestRefreshRunId(leagueId);

  const players = await fetchAll<{ id: number; level: number | null; is_active: boolean | null; league_id: number | null; age: number | null }>((from, to) =>
    supabase.from("players").select("id,level,is_active,league_id,age").eq("dsa_league_id", leagueId).not("level", "is", null).range(from, to) as never
  );
  const playerById = new Map(players.map((p) => [p.id, p]));

  const computed = await fetchAll<{ player_id: number; ph: "H" | "P" | null }>((from, to) =>
    supabase.from("player_computed").select("player_id,ph").eq("refresh_run_id", refreshRunId).range(from, to) as never
  );

  const sums = new Map<number, { sum: number; n: number; sumH: number; nH: number; sumP: number; nP: number }>();
  for (const c of computed) {
    const p = playerById.get(c.player_id);
    const level = effectiveLevel(p?.level ?? null, p?.league_id ?? null, leagueId);
    if (level == null || level < 1 || level > 8) continue;
    if (level === 1 && p?.is_active !== true) continue; // real MLB roster only -- same rule as getRoleLevelBenchmarks
    const age = p?.age ?? null;
    if (age === null) continue;
    const cell = sums.get(level) ?? { sum: 0, n: 0, sumH: 0, nH: 0, sumP: 0, nP: 0 };
    cell.sum += age;
    cell.n += 1;
    if (c.ph === "H") { cell.sumH += age; cell.nH += 1; }
    else if (c.ph === "P") { cell.sumP += age; cell.nP += 1; }
    sums.set(level, cell);
  }

  return CANONICAL_LEVELS.map((level) => {
    const cell = sums.get(level);
    return {
      level,
      avgAge: cell && cell.n > 0 ? cell.sum / cell.n : null,
      avgAgeHitter: cell && cell.nH > 0 ? cell.sumH / cell.nH : null,
      avgAgePitcher: cell && cell.nP > 0 ? cell.sumP / cell.nP : null,
      n: cell?.n ?? 0,
    };
  });
}

// Per-player "age vs. level-age average" (2026-09-06) -- the actual metric
// this benchmark exists to produce. Negative = younger than typical for that
// level (ahead of the curve); positive = older (behind it). Type-specific
// uses the hitter/pitcher split; falls back to the combined average if the
// type-specific cell has no data yet (a thin population at an unusual
// level/type combo) rather than returning null over a solvable gap.
export function ageVsLevelAvg(age: number | null, level: number | null, ph: "H" | "P" | null, benchmarks: LevelAgeBenchmarkCell[]): number | null {
  if (age === null || level === null) return null;
  const cell = benchmarks.find((b) => b.level === level);
  if (!cell) return null;
  const typeAvg = ph === "P" ? cell.avgAgePitcher : ph === "H" ? cell.avgAgeHitter : null;
  const avg = typeAvg ?? cell.avgAge;
  return avg === null ? null : age - avg;
}

export interface ActiveWeightSet {
  id: number;
  label: string;
  contact: number; power: number; eye: number; gap: number; avoid_ks: number; speed: number;
  // Top-level Overall/Potential blend weights (2026-09-02) -- batting/
  // fielding/baserunning below are multiplied by these, not implicit 1s.
  batting: number; fielding: number; baserunning: number;
  // Retired flat pitching weights -- historical rows only, superseded by the
  // sp_/rp_ split below. Kept in the type for older weight-set rows.
  stuff: number; movement: number; control: number; stamina: number; pbabip: number;
  sp_stuff: number; sp_movement: number; sp_control: number; sp_stamina: number;
  rp_stuff: number; rp_movement: number; rp_control: number; rp_stamina: number;
  relief_value_multiplier: number;
  baserunning_speed_weight: number; baserunning_run_weight: number;
  baserunning_steal_weight: number; baserunning_stlrt_weight: number;
  qp_multiplier: number; qp_threshold: number; qpp_threshold: number;
  sp_rp_stamina_threshold: number; sp_rp_min_pitches: number;
  catcher_batting_multiplier: number; ss_batting_multiplier: number; cf_batting_multiplier: number;
  catcher_fielding_bonus: number; infield_fielding_bonus: number; outfield_fielding_bonus: number;
  contact_gate_mid_threshold: number; contact_gate_mid_multiplier: number;
  contact_gate_low_threshold: number; contact_gate_low_multiplier: number;
  control_gate_mid_threshold: number; control_gate_mid_multiplier: number;
  control_gate_low_threshold: number; control_gate_low_multiplier: number;
  // Low-Stuff floor gate (2026-09-15, Rees's ask) -- same shape as the
  // Control gate above. See lib/rating-engine.ts's WeightSet/gate() for the
  // full mechanism.
  stuff_gate_mid_threshold: number; stuff_gate_mid_multiplier: number;
  stuff_gate_low_threshold: number; stuff_gate_low_multiplier: number;
  developed_age_threshold: number;
  // Durability discount for Prospect Potential (2026-10-07, option B). Null on weight sets that predate it (= legacy flat 5).
  durability_fragile_loss_h: number | null; durability_fragile_loss_sp: number | null; durability_fragile_loss_rp: number | null;
  durability_wrecked_loss_h: number | null; durability_wrecked_loss_sp: number | null; durability_wrecked_loss_rp: number | null;
  durability_replacement_h: number | null; durability_replacement_sp: number | null; durability_replacement_rp: number | null;
  notes: string | null;
}

// Powers the Glossary page's Weights table -- always reads whatever weight
// set is currently active, so the page never drifts out of sync with what
// the rating engine is actually using.
export async function getActiveWeightSet(leagueId: number): Promise<ActiveWeightSet | null> {
  const { data, error } = await supabase.from("rating_weights").select("*").eq("dsa_league_id", leagueId).eq("is_active", true).maybeSingle();
  if (error) throw error;
  return data as ActiveWeightSet | null;
}

export interface CalibrationLevelAnchorRow {
  label: string; // AAA/AA/A+/A/A-/Rookie/International
  target: number; // 45/40/35/30/25/20/15
  hitterAvg: number | null;
  pitcherAvg: number | null;
}
export interface CalibrationAnchor {
  hitterMean: number | null; hitterSd: number | null;
  pitcherMean: number | null; pitcherSd: number | null;
  refreshRunId: number;
  levelAnchors: CalibrationLevelAnchorRow[];
}

// canonical level (2-8) -> [label, target] -- see display-helpers.ts's
// effectiveLevel/LEVEL_LABELS for the same canonical scale.
const LEVEL_ANCHOR_META: Record<number, { label: string; target: number }> = {
  2: { label: "AAA", target: 45 }, 3: { label: "AA", target: 40 }, 4: { label: "A+", target: 35 },
  5: { label: "A", target: 30 }, 6: { label: "A-", target: 25 }, 7: { label: "Rookie", target: 20 },
  8: { label: "International", target: 15 },
};

// Powers the Glossary page's calibration note (2026-09-03, reworked
// 2026-09-04 for the below-mean piecewise-linear level anchors) -- reads
// exactly what compute-ratings.ts wrote at compute time (refresh_runs'
// mean/SD, calibration_level_anchors' per-level averages). Recomputed fresh
// every refresh (never hand-tuned), so this always reflects what the live
// Overall/Potential/Prospect Potential numbers were actually calibrated
// against, not a stale snapshot.
export async function getCalibrationAnchor(leagueId: number): Promise<CalibrationAnchor> {
  const refreshRunId = await latestRefreshRunId(leagueId);
  const { data, error } = await supabase
    .from("refresh_runs")
    .select("hitter_overall_mean, hitter_overall_sd, pitcher_overall_mean, pitcher_overall_sd")
    .eq("id", refreshRunId).maybeSingle();
  if (error) throw error;
  const row = data as { hitter_overall_mean: number | null; hitter_overall_sd: number | null; pitcher_overall_mean: number | null; pitcher_overall_sd: number | null } | null;

  const { data: anchorRows, error: anchorErr } = await supabase
    .from("calibration_level_anchors")
    .select("player_type, level, avg_raw_overall")
    .eq("refresh_run_id", refreshRunId);
  if (anchorErr) throw anchorErr;
  const avgByTypeLevel = new Map<string, number>();
  (anchorRows as { player_type: string; level: number; avg_raw_overall: number }[] ?? []).forEach((r) => {
    avgByTypeLevel.set(`${r.player_type}|${r.level}`, r.avg_raw_overall);
  });
  const levelAnchors: CalibrationLevelAnchorRow[] = Object.entries(LEVEL_ANCHOR_META).map(([lvlStr, meta]) => ({
    label: meta.label, target: meta.target,
    hitterAvg: avgByTypeLevel.get(`H|${lvlStr}`) ?? null,
    pitcherAvg: avgByTypeLevel.get(`P|${lvlStr}`) ?? null,
  }));

  return {
    hitterMean: row?.hitter_overall_mean ?? null, hitterSd: row?.hitter_overall_sd ?? null,
    pitcherMean: row?.pitcher_overall_mean ?? null, pitcherSd: row?.pitcher_overall_sd ?? null,
    refreshRunId, levelAnchors,
  };
}

export interface HandednessSplitsDisplay {
  battingPctVsL: number;
  battingPctVsR: number;
  pitchingPctVsL: number;
  pitchingPctVsR: number;
  years: number[];
}

// Powers the Glossary page's handedness-split note (Rees 2026-08-24) -- a
// read-only re-run of the exact same aggregation compute-ratings.ts uses to
// weight Batting/Pitching by real MLB-only vs-L/vs-R AB and IP totals over
// the last 3 seasons, so the page shows the live percentages actually baked
// into the current player_computed rows rather than a hardcoded snapshot.
// split_id 2 = vs-LHP/vs-LHB, split_id 3 = vs-RHP/vs-RHB (reverse-engineered,
// not documented by StatsPlus -- see compute-ratings.ts for the same note).
export async function getHandednessSplits(leagueId: number): Promise<HandednessSplitsDisplay> {
  const refreshRunId = await latestRefreshRunId(leagueId);

  const { data: yearRow } = await supabase
    .from("player_batting_stats_snapshots").select("year")
    .eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).limit(1).maybeSingle();
  const currentYear = (yearRow as { year: number } | null)?.year ?? new Date().getFullYear();
  const last3Years = [currentYear - 2, currentYear - 1, currentYear];

  const mlbPlayers = await fetchAll<{ id: number }>((from, to) =>
    supabase.from("players").select("id").eq("dsa_league_id", leagueId).eq("level", 1).order("id").range(from, to) as never
  );
  const mlbPlayerIds = mlbPlayers.map((p) => p.id);

  // Paginates INSIDE each 500-player chunk too, not just across chunks --
  // a single unpaginated .select() silently caps at Supabase's default 1000
  // rows, and a 500-player chunk over 3 years x 2 splits can exceed that.
  // Confirmed 2026-08-24 (matches compute-ratings.ts's identical fix, see
  // HANDOFF.md gotcha 2/21): without this, two of five real chunks here
  // land on an exact, truncated 1000 rows, undercounting real playing time
  // and skewing the split shown on this page away from what
  // compute-ratings.ts actually used.
  async function sumBySplit(table: string, statCol: string): Promise<{ vsL: number; vsR: number }> {
    let vsL = 0, vsR = 0;
    for (let i = 0; i < mlbPlayerIds.length; i += 500) {
      const chunk = mlbPlayerIds.slice(i, i + 500);
      const rows = await fetchAll<{ split_id: number; [key: string]: number }>((from, to) =>
        supabase.from(table)
          .select(`${statCol},split_id`)
          .eq("refresh_run_id", refreshRunId).in("year", last3Years).in("split_id", [2, 3]).in("player_id", chunk)
          .range(from, to) as never
      );
      rows.forEach((row) => {
        const val = row[statCol] ?? 0;
        if (row.split_id === 2) vsL += val;
        else if (row.split_id === 3) vsR += val;
      });
    }
    return { vsL, vsR };
  }

  const battingTotals = await sumBySplit("player_batting_stats_snapshots", "ab");
  const pitchingTotals = await sumBySplit("player_pitching_stats_snapshots", "ip");
  const battingTotal = battingTotals.vsL + battingTotals.vsR;
  const pitchingTotal = pitchingTotals.vsL + pitchingTotals.vsR;

  return {
    battingPctVsL: battingTotal > 0 ? battingTotals.vsL / battingTotal : 0.5,
    battingPctVsR: battingTotal > 0 ? battingTotals.vsR / battingTotal : 0.5,
    pitchingPctVsL: pitchingTotal > 0 ? pitchingTotals.vsL / pitchingTotal : 0.5,
    pitchingPctVsR: pitchingTotal > 0 ? pitchingTotals.vsR / pitchingTotal : 0.5,
    years: last3Years,
  };
}

export interface RoleRepresentationRow {
  role: string;
  topCount: number;
  topPct: number; // this role's share of the top-N list
  baselineCount: number;
  baselinePct: number; // this role's share of the full reference population
  index: number; // topPct ÷ baselinePct × 100 -- 100 = proportional, >100 = overrepresented in the top N, <100 = underrepresented
}

const ROLE_ORDER = ["SP", "RP", "C", "1B", "INF", "SS", "COF", "CF", "DH"];

// Weight-testing diagnostic (Rees 2026-08-24): are any roles being over- or
// under-valued by the current Overall/Potential weights? Raw top-100 counts
// alone don't answer that -- a role that's just naturally common in the
// league would dominate a top-100 list even with perfectly fair weights.
// So each table compares a role's share of the top 100 against that SAME
// role's share of the full reference population it's drawn from (every
// ranked player for the Overall list; the prospect pool for the Prospect
// Potential list, since prospect_rank is only ever assigned within that
// pool) -- the index column is the real signal: 100 means proportional
// representation, meaningfully above/below 100 means the weights are
// pulling that role up or down relative to how common it actually is.
export async function getRoleRepresentation(leagueId: number, limit = 100): Promise<{
  byOverall: RoleRepresentationRow[];
  byProspectPotential: RoleRepresentationRow[];
}> {
  const refreshRunId = await latestRefreshRunId(leagueId);

  const rows = await fetchAll<{ role: string | null; rank: number | null; prospect_rank: number | null }>((from, to) =>
    supabase.from("player_computed").select("role,rank,prospect_rank").eq("refresh_run_id", refreshRunId).range(from, to) as never
  );

  function buildRepresentation(
    inTop: (r: { rank: number | null; prospect_rank: number | null }) => boolean,
    inBaseline: (r: { rank: number | null; prospect_rank: number | null }) => boolean
  ): RoleRepresentationRow[] {
    const topCounts = new Map<string, number>();
    const baselineCounts = new Map<string, number>();
    let topTotal = 0;
    let baselineTotal = 0;
    for (const r of rows) {
      if (!r.role) continue;
      if (inBaseline(r)) {
        baselineCounts.set(r.role, (baselineCounts.get(r.role) ?? 0) + 1);
        baselineTotal++;
      }
      if (inTop(r)) {
        topCounts.set(r.role, (topCounts.get(r.role) ?? 0) + 1);
        topTotal++;
      }
    }
    const roles = new Set([...topCounts.keys(), ...baselineCounts.keys()]);
    return ROLE_ORDER.filter((role) => roles.has(role)).map((role) => {
      const topCount = topCounts.get(role) ?? 0;
      const baselineCount = baselineCounts.get(role) ?? 0;
      const topPct = topTotal > 0 ? (topCount / topTotal) * 100 : 0;
      const baselinePct = baselineTotal > 0 ? (baselineCount / baselineTotal) * 100 : 0;
      return {
        role, topCount, topPct, baselineCount, baselinePct,
        index: baselinePct > 0 ? (topPct / baselinePct) * 100 : 0,
      };
    });
  }

  return {
    byOverall: buildRepresentation((r) => r.rank !== null && r.rank <= limit, (r) => r.rank !== null),
    byProspectPotential: buildRepresentation((r) => r.prospect_rank !== null && r.prospect_rank <= limit, (r) => r.prospect_rank !== null),
  };
}

// roundGrade/levelLabel/teamLogoUrl moved to lib/display-helpers.ts
// (2026-08-20) -- that module has no Supabase import, so a "use client"
// component can safely import them as values. Imported above for use within
// this file, and re-exported here so every existing server-side
// `from "./queries"` import keeps working unchanged. Don't move these back.
export { roundGrade, levelLabel, teamLogoUrl };

// Fixed approximation, not derived from this league's real run environment.
// A proper FIP constant needs league-average-by-level-and-year normalization
// -- the same not-yet-built work already blocking OPS+/FIP- elsewhere (see
// HANDOFF.md). 3.10 is a standard real-baseball-ish placeholder so FIP can
// display now; swap in the real per-year/level constant once that
// normalization work happens.
const FIP_CONSTANT = 3.10;

// Full-season totals, summed across EVERY level a player played at this
// season (reversed 2026-08-30 back from a 2026-08-19 "current level only"
// decision -- see the comment above where this is computed). If a player
// has no stat row anywhere this season yet (just signed, or a pitcher/DH
// with no fielding inning logged), the relevant fields are null.
export interface SeasonTotals {
  war: number | null;
  // batters
  ab: number | null;
  // Plate appearances (2026-09-18, Rees: show PA instead of AB on the stat line).
  pa: number | null;
  avg: number | null;
  obp: number | null;
  slg: number | null;
  hr: number | null;
  sb: number | null;
  zr: number | null; // Zone Rating, straight from player_fielding_stats_snapshots
  // pitchers
  // TRUE decimal innings (outs / 3); render with fmtInningsPitched() for 40.1 notation.
  ip: number | null;
  era: number | null;
  fip: number | null;
  k9: number | null;
  // Every level the player accrued these stats at this season, best level
  // first (e.g. ["AAA", "AA"]) -- empty if no stats at all. Length > 1 is
  // what triggers the "... across AA & AAA" suffix on the card's stat line.
  levels: string[];
}

// Change-since-a-baseline-snapshot support. Composite grades + ranks only
// (2026-08-19 decision) -- no raw tool-grade or stat deltas for now. Grade
// deltas are computed on ROUNDED values (round each side to nearest 5, then
// diff) so the delta a reader sees always matches what they could re-derive
// from the two rounded numbers on screen -- diffing full-precision values
// and rounding the diff separately can show a delta that doesn't match the
// visible before/after (e.g. a "+5" next to two numbers that look identical
// once rounded). Ranks are already integers, diffed as-is; lower is better,
// so sign convention is inverted from grades in the UI layer.
export interface ProspectDelta {
  overall: number | null;
  potential: number | null;
  prospectPotential: number | null;
  prospectRank: number | null;
  prospectOrgRank: number | null;
  prospectRoleRank: number | null; // 2026-08-27
  isNew: boolean; // true if the player has no row in the baseline snapshot
}

export interface ProspectSnapshotOption {
  refreshRunId: number;
  gameDate: string | null;
  startedAt: string;
}

// PERFORMANCE FIX (2026-08-25): used to fetch refresh_run_id from EVERY row
// of player_computed (one row per player PER historical refresh run --
// with ~45,757 players and a growing number of past refreshes, this could
// be hundreds of thousands of rows) just to dedupe down to a handful of
// distinct ids. Same shape of bug as getOrgTeams/fetchComputedPlayers
// above, and confirmed live 2026-08-25 to be the dominant remaining cost
// once those two were fixed (this function runs in parallel with
// getTopProspectsDetailed in FarmSystemReportBody's Promise.all, so it
// alone was setting the page's load time once the others got fast).
// Fixed by querying the small refresh_runs table FIRST (one row per
// actual refresh EVENT, not per player) with a reasonable recency cap,
// then confirming each candidate actually has a player_computed snapshot
// via small parallel existence checks -- same pattern as getOrgTeams.
export async function getProspectSnapshotOptions(leagueId: number): Promise<ProspectSnapshotOption[]> {
  // Runs from before game-date tracking existed (runs 4/8) have no in-game
  // date -- excluded from the picker entirely (2026-08-20 decision) rather
  // than shown with a "no game date recorded" fallback label, since a
  // "change from" comparison with no real date attached isn't meaningful
  // for this report. Capped at the 30 most recent -- nobody realistically
  // wants to compare against something from dozens of refreshes ago, and
  // this list is expected to keep growing indefinitely otherwise.
  //
  // status="succeeded" added 2026-08-29 -- belt-and-suspenders against a run
  // that failed outright showing up here (a failed run can still write some
  // player_computed rows before whatever step broke it, since refresh.ts
  // writes incrementally, not in one atomic transaction, so the hasSnapshot
  // check below alone can't be trusted to keep every failed run out).
  //
  // Investigated 2026-08-29 after Rees spotted two options for the same game
  // date (10/8/2031): NOT actually a failed run in this case -- both refresh_
  // runs 13 and 14 came back status="succeeded" with identical player_
  // computed counts (13870 each), started 9 minutes apart. That's the
  // automated pipeline firing twice for a game date that hadn't actually
  // advanced in-game -- a duplicate/redundant run, not a broken one. That
  // fix deduped on exact game_date; superseded 2026-08-30 by deduping on
  // calendar MONTH instead (see below) at Rees's request -- a season sims
  // through many distinct dates per month, and one-per-exact-date was still
  // showing a long list of options nobody needed to choose between.
  const { data: runsData, error: runsErr } = await supabase
    .from("refresh_runs")
    .select("id,game_date,started_at")
    .eq("dsa_league_id", leagueId)
    .eq("status", "succeeded")
    .not("game_date", "is", null)
    .order("id", { ascending: false })
    .limit(30);
  if (runsErr) throw runsErr;
  const candidates = runsData as { id: number; game_date: string; started_at: string }[];
  if (candidates.length === 0) return [];

  const hasSnapshot = await Promise.all(
    candidates.map(async (r) => {
      const { data, error } = await supabase.from("player_computed").select("player_id").eq("refresh_run_id", r.id).limit(1);
      if (error) throw error;
      return { id: r.id, has: (data?.length ?? 0) > 0 };
    })
  );
  const validIds = new Set(hasSnapshot.filter((r) => r.has).map((r) => r.id));

  // One option per CALENDAR MONTH now (2026-08-30, Rees's ask), not one per
  // exact game_date -- a season can sim through a dozen distinct game
  // dates in a single month, and nobody needs to pick between all of them
  // for a "change from" baseline. Sorted by game_date itself (not just by
  // id, which the exact-date version above relied on) so "the latest game
  // date in that month" is exactly what gets kept, independent of whether
  // id order and date order ever drift apart.
  const seenMonths = new Set<string>();
  return candidates
    .filter((r) => validIds.has(r.id))
    .sort((a, b) => (a.game_date < b.game_date ? 1 : a.game_date > b.game_date ? -1 : 0))
    .filter((r) => {
      const month = r.game_date.slice(0, 7); // "YYYY-MM"
      if (seenMonths.has(month)) return false;
      seenMonths.add(month);
      return true;
    })
    .map((r) => ({ refreshRunId: r.id, gameDate: r.game_date, startedAt: r.started_at }));
}

export interface ProspectRow extends PlayerRow {
  level: number | null;
  eta: number | null;
  seasonYear: number | null;
  // True when seasonYear/seasonTotals came from the fallback (most recently
  // COMPLETED season), not this player's own current-season data (2026-09-14
  // fix -- see getTopProspectsDetailed's own comment for the real bug this
  // closes: the fallback decision is now made PER PLAYER, not once for the
  // whole page). Drives ProspectTable.tsx's italics on a fallback stat line.
  statsIsFallback: boolean;
  seasonTotals: SeasonTotals;
  ph: "H" | "P" | null;
  orgName: string | null;
  orgNickname: string | null;
  orgAbbr: string | null; // the parent org's abbreviation, not the player's current affiliate's
  teamAbbr: string | null;
  delta?: ProspectDelta; // present only when a baselineRefreshRunId was requested
  bio: string | null; // hand/AI-written blurb from prospect_bios, per prospect-bio-style-guide.md -- null for anyone not yet covered
  bioStale: boolean; // true if the stored bio was generated against an older refresh_run_id than "current"
  bioDate: string | null; // the league's in-game date (refresh_runs.game_date) for the refresh run this bio's data came from, shown next to the stale flag ("stale since mm/dd/yy") -- NOT when the bio text was typed
  isRecentDraftPick: boolean; // true if draft_year matches the most recent draft year actually present in this prospect pool (fixed 2026-08-28 -- NOT the most recently imported draft-pool class, see getTopProspectsDetailed)
}

// Was 500 (expanded from 100 on 2026-08-20), shortened back down to 200
// on 2026-08-27 (Rees's call). Ranks beyond 200 are still real,
// already-computed data in the rating engine either way -- this only
// controls how many cards the page renders/fetches, not what's computed.
// Bio coverage (prospect_bios) is still just the original top-100 batch,
// see the note below -- unaffected by this number either way. Exported
// (not just a local const) so FarmSystemReportBody's page-header subtitle
// can read the real number instead of a hardcoded string that silently
// went stale the last time this changed (found showing "top 500" live in
// production after this had already been 200 for a while).
export const TOP_PROSPECTS_LIMIT = 200;

// Real bug found and fixed 2026-09-14 (Rees: "when you filter by team it
// shows all prospects for that team"). TOP_PROSPECTS_LIMIT (200) was always
// applied regardless of orgId -- fine for the LEAGUEWIDE view it was tuned
// for, but no single org's real prospect pool (players who actually clear
// the prospect_rank gate) realistically reaches anywhere near 200, so an
// org-filtered view was never actually being capped by it at all -- every
// real prospect an org has always passed straight through. A dedicated,
// genuinely-binding limit for the org-scoped view.
export const TOP_PROSPECTS_ORG_LIMIT = 50;

export async function getTopProspectsDetailed(leagueId: number, orgId?: number, baselineRefreshRunId?: number): Promise<ProspectRow[]> {
  const base = await fetchComputedPlayers({ leagueId, orgId, prospectsOnly: true, limit: orgId !== undefined ? TOP_PROSPECTS_ORG_LIMIT : TOP_PROSPECTS_LIMIT });
  if (base.length === 0) return [];
  const ids = base.map((r) => r.player_id);
  // "Most recent draft class" for the highlight, fixed 2026-08-28: this used
  // to be latestDraftClassImportId() -- the newest *imported draft pool*,
  // e.g. 2032 once that pool was loaded. That's right for getTopDraftees
  // (the /draft page genuinely wants "the newest pool we loaded," pre-draft
  // amateurs and all), but wrong here: importing a future draft pool doesn't
  // mean any real prospect has actually been drafted with that year yet, so
  // the highlight silently stopped matching anyone the moment 2032 was
  // imported (no real player has draft_year=2032 -- that only gets set once
  // StatsPlus reflects the real in-game draft). Now derived from the actual
  // prospect pool being shown instead of the draft-pool-import table.
  const latestDraftYear = base.reduce<number | null>((max, r) => (r.draft_year !== null && (max === null || r.draft_year > max) ? r.draft_year : max), null);
  const refreshRunId = await latestRefreshRunId(leagueId);

  // Hand/AI-written blurbs, per prospect-bio-style-guide.md -- occasional
  // batch writing pass, not recomputed live. Only covers the original top
  // 100 as of 2026-08-20 (the list itself now goes to 500) -- deliberately
  // NO fallback text for anyone without a row here (removed earlier this
  // session, reconfirmed when the list was expanded to 500): the detail row
  // just shows the stat line with no bio until that player's bio is
  // actually written.
  const bioById = new Map<number, { bio_text: string; refresh_run_id: number }>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { data, error } = await supabase.from("prospect_bios")
      .select("player_id,bio_text,refresh_run_id").eq("dsa_league_id", leagueId).in("player_id", chunk);
    if (error) throw error;
    (data as never as { player_id: number; bio_text: string; refresh_run_id: number }[])
      .forEach((b) => bioById.set(b.player_id, b));
  }

  // "Stale since" wants the league's IN-GAME date the bio's data came from,
  // not the real-world timestamp the bio text was typed (2026-08-24, Rees's
  // correction) -- so look up game_date on the specific refresh_run_id each
  // bio was written against, not "now."
  const bioRunIds = [...new Set([...bioById.values()].map((b) => b.refresh_run_id))];
  const bioRunGameDateById = new Map<number, string | null>();
  if (bioRunIds.length > 0) {
    const { data, error } = await supabase.from("refresh_runs").select("id,game_date").in("id", bioRunIds);
    if (error) throw error;
    (data as { id: number; game_date: string | null }[]).forEach((r) => bioRunGameDateById.set(r.id, r.game_date));
  }

  // Only for players currently on the list -- a player who fell off the top
  // 100 since the baseline doesn't need a delta, they're just not shown.
  const baselineById = new Map<number, { overall: number; potential: number; prospect_potential: number; prospect_rank: number | null; prospect_org_rank: number | null; prospect_role_rank: number | null }>();
  if (baselineRefreshRunId !== undefined) {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const { data, error } = await supabase.from("player_computed")
        .select("player_id,overall,potential,prospect_potential,prospect_rank,prospect_org_rank,prospect_role_rank")
        .eq("refresh_run_id", baselineRefreshRunId).in("player_id", chunk);
      if (error) throw error;
      (data as never as { player_id: number; overall: number; potential: number; prospect_potential: number; prospect_rank: number | null; prospect_org_rank: number | null; prospect_role_rank: number | null }[])
        .forEach((b) => baselineById.set(b.player_id, b));
    }
  }

  const playersExtra = await fetchAll<{ id: number; level: number | null; league_id: number | null; team_id: number | null; organization_id: number | null }>((from, to) =>
    supabase.from("players").select("id,level,league_id,team_id,organization_id").eq("dsa_league_id", leagueId).in("id", ids).range(from, to) as never
  );
  // effectiveLevel, not raw p.level -- players.level=4 alone can't tell a
  // real A+ affiliate from a real A affiliate (see display-helpers.ts's
  // effectiveLevel for the full finding); both would otherwise show "A+".
  const levelById = new Map(playersExtra.map((p) => [p.id, effectiveLevel(p.level, p.league_id, leagueId)]));
  const teamIdById = new Map(playersExtra.map((p) => [p.id, p.team_id]));
  const orgIdById = new Map(playersExtra.map((p) => [p.id, p.organization_id]));

  const orgTeamIds = [...new Set(playersExtra.map((p) => p.organization_id).filter((x): x is number => x !== null))];
  const orgTeams = orgTeamIds.length
    ? await fetchAll<{ id: number; name: string; nickname: string }>((from, to) =>
        supabase.from("teams").select("id,name,nickname").eq("dsa_league_id", leagueId).in("id", orgTeamIds).range(from, to) as never
      )
    : [];
  const orgTeamById = new Map(orgTeams.map((t) => [t.id, t]));

  // team_id -> abbreviation. teams itself has no abbr column; team_batting_stats_snapshots
  // does (StatsPlus's own "OKC"/"NY"-style codes), so borrow it from there.
  // A team's abbreviation can change over time (relocation/rebrand -- e.g.
  // team_id 15 was "KIN" (Kingston) through 2011, "OKC" (Oklahoma City) from
  // 2012 on, same team_id throughout), and since the 2001-2031 backfill this
  // table has one row per team per YEAR. Without an explicit order, "first
  // row seen per team_id wins" was picking an arbitrary year's abbreviation
  // -- confirmed 2026-08-20, this was surfacing Kingston's old "KIN" for
  // Oklahoma City. Same root-cause class as gotcha 13 (unordered pagination
  // has no stability guarantee) -- order by year descending so the most
  // recent (current) abbreviation is always the one that wins the dedup.
  const abbrRows = await fetchAll<{ team_id: number; abbr: string }>((from, to) =>
    supabase.from("team_batting_stats_snapshots").select("team_id,abbr").eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).range(from, to) as never
  );
  const abbrByTeamId = new Map<number, string>();
  abbrRows.forEach((r) => { if (!abbrByTeamId.has(r.team_id)) abbrByTeamId.set(r.team_id, r.abbr); });

  const computedExtra = await fetchAll<{ player_id: number; eta: number | null; ph: "H" | "P" }>((from, to) =>
    supabase.from("player_computed").select("player_id,eta,ph").eq("refresh_run_id", refreshRunId).in("player_id", ids).range(from, to) as never
  );
  const etaById = new Map(computedExtra.map((c) => [c.player_id, c.eta]));
  const phById = new Map(computedExtra.map((c) => [c.player_id, c.ph]));

  // Real bug found and fixed 2026-09-14 (Rees: "seeing a bunch of players
  // with no stats again, with stats only coming through for MLB players
  // that are still prospects since the MLB season starts before the
  // minors"). The 2026-09-13 fix above resolved ONE global seasonYear/
  // statsRefreshRunId for the WHOLE page, gated on whether the current
  // refresh_run_id has ANY current-year rows AT ALL. Now that the MLB
  // season has started, MLB players' rows make that check succeed --
  // seasonYear resolves to the current year and NO fallback triggers -- but
  // every MINOR-LEAGUE prospect's own season hasn't started yet, so THEY
  // have zero rows at that year/refresh_run_id and silently rendered blank.
  // The real fix has to be PER PLAYER, per Rees's own spec: "if there is
  // current season data, show that. If not, revert to the prior season's
  // data" -- for THIS player, not for the page as a whole.
  //
  // "This season" -- the year we'd show for a player who has real current
  // data, same discovery as before (refresh.ts only ever pulls the current
  // season's year each run).
  const { data: currentYearRow } = await supabase
    .from("player_batting_stats_snapshots").select("year").eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).limit(1).maybeSingle();
  const currentSeasonYear = (currentYearRow as { year: number } | null)?.year ?? null;

  // Most recently COMPLETED season with real data, leaguewide (not scoped to
  // one refresh_run_id, since that's an OLDER run than the current one) --
  // the fallback target for whichever INDIVIDUAL players don't have a
  // current-year row. Real bug found and fixed 2026-09-14, caught during
  // this very fix's own verification: without excluding currentSeasonYear,
  // this query just re-found the SAME (2032, current run) combo the MLB
  // level has already started writing -- identical to the "current" target,
  // so it could never actually reach back to a real prior season for the
  // minor-league players who needed it, leaving them blank exactly as
  // before. `.lt("year", currentSeasonYear)` forces this to genuinely be an
  // OLDER season (falls back to no upper bound at all if currentSeasonYear
  // itself is null -- the "current run has nothing whatsoever" case).
  //
  // Real perf fix (2026-09-14, Rees: "significant load time... filtering by
  // org or... selecting a change from date"). Profiled directly (console.time
  // around every step, run against real data for all 4 filter combinations)
  // rather than guessing -- org-filtering and baseline selection were NOT
  // actually the slow part on their own (each resolves in well under 200ms);
  // EVERY view was slow, because this lookup query -- "most recent completed
  // season, leaguewide" -- had no index covering its exact filter+sort shape
  // against the 1M+-row player_batting_stats_snapshots table, forcing a real
  // sort on every single page load (600ms-1s here alone, confirmed via
  // EXPLAIN ANALYZE). Fixed with a real covering index (see the
  // add_league_year_run_index_for_season_fallback_lookups migration) --
  // dropped this lookup to 50-150ms. Org-filtering and baseline-selection
  // just happened to be the interactions that forced a fresh page load,
  // which is why they looked like the culprit.
  let fallbackQuery = supabase
    .from("player_batting_stats_snapshots").select("year,refresh_run_id").eq("dsa_league_id", leagueId);
  if (currentSeasonYear !== null) fallbackQuery = fallbackQuery.lt("year", currentSeasonYear);
  const { data: fallbackRow } = await fallbackQuery
    .order("year", { ascending: false }).order("refresh_run_id", { ascending: false }).limit(1).maybeSingle();
  const fallback = fallbackRow as { year: number; refresh_run_id: number } | null;

  type BatRow = { player_id: number; level_id: number; pa: number; ab: number; h: number; d: number; t: number; hr: number; bb: number; hp: number; sf: number; sb: number; war: number | null };
  type PitRow = { player_id: number; level_id: number; outs: number; er: number; k: number; bb: number; hp: number; hra: number; war: number | null };
  type FieldRow = { player_id: number; level_id: number; zr: number | null };

  // A player can have one row PER LEVEL they played at this season
  // (promotions/demotions mid-year each get their own stint row) — collect
  // all of them per player_id (split_id=1, overall not vL/vR). Reversed
  // 2026-08-30 (Rees's call) back to summing across every level played this
  // season, not just the current one: a mid-season promotion was silently
  // truncating a real full-season workload down to whatever the new level
  // alone showed (caught while writing an expanded bio for a pitcher who
  // legitimately threw 150+ innings combined across AA and AAA this year,
  // but whose card read as a 43-inning season). The stat line now reads
  // "... across AA & AAA" when more than one level contributed -- see
  // seasonLevels below and ProspectTable.tsx's statLine().
  // Secondary perf improvement from the 2026-09-14 investigation above (real,
  // but not the dominant fix -- see the fallbackQuery comment for that): the
  // batting/pitching/fielding queries for one season were awaited one after
  // another instead of in parallel. Parallelized within one season
  // (Promise.all below) and across both seasons (see the
  // currentStats/fallbackStats call site) -- same queries, same data, just no
  // longer waiting on each other one at a time.
  async function fetchStatsFor(year: number, statsRefreshRunId: number, playerIds: number[]) {
    const battingByPlayer = new Map<number, BatRow[]>();
    const pitchingByPlayer = new Map<number, PitRow[]>();
    const fieldingByPlayer = new Map<number, FieldRow[]>();
    for (let i = 0; i < playerIds.length; i += 500) {
      const chunk = playerIds.slice(i, i + 500);
      const batP = supabase.from("player_batting_stats_snapshots")
        .select("player_id,level_id,pa,ab,h,d,t,hr,bb,hp,sf,sb,war")
        .eq("refresh_run_id", statsRefreshRunId).eq("year", year).eq("split_id", 1).in("player_id", chunk);
      const pitP = supabase.from("player_pitching_stats_snapshots")
        .select("player_id,level_id,outs,er,k,bb,hp,hra,war")
        .eq("refresh_run_id", statsRefreshRunId).eq("year", year).eq("split_id", 1).in("player_id", chunk);
      // split_id=0 -- fielding stats aren't handedness-split like batting/
      // pitching are, so there's no vL/vR row to avoid double-counting here.
      const fieldP = supabase.from("player_fielding_stats_snapshots")
        .select("player_id,level_id,zr")
        .eq("refresh_run_id", statsRefreshRunId).eq("year", year).eq("split_id", 0).in("player_id", chunk);
      const [{ data: bat }, { data: pit }, { data: field }] = await Promise.all([batP, pitP, fieldP]);
      (bat as never as BatRow[] | null)?.forEach((r) => { const arr = battingByPlayer.get(r.player_id) ?? []; arr.push(r); battingByPlayer.set(r.player_id, arr); });
      (pit as never as PitRow[] | null)?.forEach((r) => { const arr = pitchingByPlayer.get(r.player_id) ?? []; arr.push(r); pitchingByPlayer.set(r.player_id, arr); });
      (field as never as FieldRow[] | null)?.forEach((r) => { const arr = fieldingByPlayer.get(r.player_id) ?? []; arr.push(r); fieldingByPlayer.set(r.player_id, arr); });
    }
    return { battingByPlayer, pitchingByPlayer, fieldingByPlayer };
  }

  // Current-season and fallback-season fetches run in PARALLEL, both for
  // ALL `ids` (2026-09-14 perf fix) -- the previous version only fetched the
  // fallback for players confirmed missing from the current-season result,
  // which sounded like the cheaper approach but forced this to wait on the
  // current fetch FIRST before it could even start the fallback one. In
  // practice, on any offseason-transition day like this one, the vast
  // majority of players need the fallback anyway (172 of 200 real prospects,
  // confirmed) -- so that "savings" was skipping a handful of ids while
  // paying a full sequential round trip for it. Fetching both for everyone,
  // at once, is strictly faster here even though it's technically more data
  // requested; current-season data still always wins per player below.
  const emptyStats = { battingByPlayer: new Map<number, BatRow[]>(), pitchingByPlayer: new Map<number, PitRow[]>(), fieldingByPlayer: new Map<number, FieldRow[]>() };
  const [currentStats, fallbackStats] = await Promise.all([
    currentSeasonYear !== null ? fetchStatsFor(currentSeasonYear, refreshRunId, ids) : Promise.resolve(emptyStats),
    fallback ? fetchStatsFor(fallback.year, fallback.refresh_run_id, ids) : Promise.resolve(emptyStats),
  ]);

  // Per-player: which season actually supplied this player's stat line, and
  // whether that was the fallback -- drives both the "2032:"/"2031:" label
  // AND the italics flag ProspectTable.tsx renders it with. Current wins
  // whenever both exist for a player.
  const statsSourceByPlayer = new Map<number, { year: number; isFallback: boolean }>();
  for (const id of ids) {
    const ph = phById.get(id);
    const hasCurrent = currentSeasonYear !== null && (ph === "H" ? currentStats.battingByPlayer.has(id) : ph === "P" ? currentStats.pitchingByPlayer.has(id) : false);
    if (hasCurrent) { statsSourceByPlayer.set(id, { year: currentSeasonYear as number, isFallback: false }); continue; }
    const hasFallback = fallback && (ph === "H" ? fallbackStats.battingByPlayer.has(id) : ph === "P" ? fallbackStats.pitchingByPlayer.has(id) : false);
    if (hasFallback) statsSourceByPlayer.set(id, { year: fallback!.year, isFallback: true });
  }

  const battingByPlayer = new Map([...fallbackStats.battingByPlayer, ...currentStats.battingByPlayer]);
  const pitchingByPlayer = new Map([...fallbackStats.pitchingByPlayer, ...currentStats.pitchingByPlayer]);
  const fieldingByPlayer = new Map([...fallbackStats.fieldingByPlayer, ...currentStats.fieldingByPlayer]);

  const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0);

  return base.map((r) => {
    const ph = phById.get(r.player_id) ?? null;

    // A player can have more than one stint at the SAME level in a season
    // (optioned down and recalled, etc.) -- each stint is its own row, and
    // (as of 2026-08-30) a player can also have stints at MULTIPLE DIFFERENT
    // levels in one season (a mid-season promotion). Sum every stint the
    // player has this season, any level, rather than just the current one
    // -- see the field-declaration comment above for why. ZR is a rate
    // stat, not a counting stat, so it's averaged across stints, not summed.
    const batStints = battingByPlayer.get(r.player_id) ?? [];
    const pitStints = pitchingByPlayer.get(r.player_id) ?? [];
    const fieldStints = fieldingByPlayer.get(r.player_id) ?? [];
    // Distinct levels these stints span, best level first (ascending level
    // number -- 1=MLB is the best rung, matching every other level-sort in
    // this codebase). Whichever of bat/pit actually has rows is the
    // relevant one for a given player; a hitter's fieldStints don't get
    // their own separate level list, they're assumed to match batStints'.
    const relevantStints = phById.get(r.player_id) === "P" ? pitStints : batStints;
    const seasonLevels = [...new Set(relevantStints.map((x) => x.level_id))]
      .sort((a, b) => a - b)
      .map((lvl) => levelLabel(lvl));

    const bat = batStints.length > 0 ? {
      pa: sum(batStints.map((x) => x.pa)), ab: sum(batStints.map((x) => x.ab)), h: sum(batStints.map((x) => x.h)), d: sum(batStints.map((x) => x.d)),
      t: sum(batStints.map((x) => x.t)), hr: sum(batStints.map((x) => x.hr)), bb: sum(batStints.map((x) => x.bb)),
      hp: sum(batStints.map((x) => x.hp)), sf: sum(batStints.map((x) => x.sf)), sb: sum(batStints.map((x) => x.sb)),
      war: batStints.some((x) => x.war !== null) ? sum(batStints.map((x) => x.war ?? 0)) : null,
    } : undefined;
    const pit = pitStints.length > 0 ? {
      // True innings = total OUTS / 3 (2026-09-18). The stored `ip` column is
      // only the WHOLE-innings part (the leftover 1-2 outs live in `ipf`), so
      // summing it truncated every pitcher's innings and inflated ERA/K9/FIP.
      ip: sum(pitStints.map((x) => x.outs)) / 3, er: sum(pitStints.map((x) => x.er)), k: sum(pitStints.map((x) => x.k)),
      bb: sum(pitStints.map((x) => x.bb)), hp: sum(pitStints.map((x) => x.hp)), hra: sum(pitStints.map((x) => x.hra)),
      war: pitStints.some((x) => x.war !== null) ? sum(pitStints.map((x) => x.war ?? 0)) : null,
    } : undefined;
    const fieldZrs = fieldStints.map((x) => x.zr).filter((z): z is number => z !== null);
    const field = fieldZrs.length > 0 ? { zr: sum(fieldZrs) / fieldZrs.length } : undefined;

    let seasonTotals: SeasonTotals = {
      war: null, ab: null, pa: null, avg: null, obp: null, slg: null, hr: null, sb: null, zr: null,
      ip: null, era: null, fip: null, k9: null, levels: seasonLevels,
    };
    if (ph === "H" && bat) {
      const obpDenom = bat.ab + bat.bb + bat.hp + bat.sf;
      const totalBases = bat.h + bat.d + 2 * bat.t + 3 * bat.hr; // singles=h-d-t-hr, so TB = h+d+2t+3hr
      seasonTotals = {
        ...seasonTotals,
        war: bat.war,
        ab: bat.ab,
        pa: bat.pa,
        avg: bat.ab > 0 ? bat.h / bat.ab : null,
        obp: obpDenom > 0 ? (bat.h + bat.bb + bat.hp) / obpDenom : null,
        slg: bat.ab > 0 ? totalBases / bat.ab : null,
        hr: bat.hr,
        sb: bat.sb,
        zr: field?.zr ?? null,
      };
    } else if (ph === "P" && pit) {
      seasonTotals = {
        ...seasonTotals,
        war: pit.war,
        ip: pit.ip,
        era: pit.ip > 0 ? (pit.er * 9) / pit.ip : null,
        fip: pit.ip > 0 ? (13 * pit.hra + 3 * (pit.bb + pit.hp) - 2 * pit.k) / pit.ip + FIP_CONSTANT : null,
        k9: pit.ip > 0 ? (pit.k * 9) / pit.ip : null,
      };
    }

    const orgId2 = orgIdById.get(r.player_id) ?? null;
    const orgTeam = orgId2 !== null ? orgTeamById.get(orgId2) : undefined;
    const teamId = teamIdById.get(r.player_id) ?? null;

    let delta: ProspectDelta | undefined;
    if (baselineRefreshRunId !== undefined) {
      const b = baselineById.get(r.player_id);
      if (!b) {
        delta = { overall: null, potential: null, prospectPotential: null, prospectRank: null, prospectOrgRank: null, prospectRoleRank: null, isNew: true };
      } else {
        // Round each side to nearest 5 before diffing (see comment above
        // ProspectDelta) so the delta always matches the two visible numbers.
        delta = {
          overall: (roundGrade(r.overall) ?? 0) - (roundGrade(b.overall) ?? 0),
          potential: (roundGrade(r.potential) ?? 0) - (roundGrade(b.potential) ?? 0),
          prospectPotential: (roundGrade(r.prospect_potential) ?? 0) - (roundGrade(b.prospect_potential) ?? 0),
          prospectRank: r.prospect_rank !== null && b.prospect_rank !== null ? r.prospect_rank - b.prospect_rank : null,
          prospectOrgRank: r.prospect_org_rank !== null && b.prospect_org_rank !== null ? r.prospect_org_rank - b.prospect_org_rank : null,
          prospectRoleRank: r.prospect_role_rank !== null && b.prospect_role_rank !== null ? r.prospect_role_rank - b.prospect_role_rank : null,
          isNew: false,
        };
      }
    }

    const statsSource = statsSourceByPlayer.get(r.player_id);
    return {
      ...r,
      level: levelById.get(r.player_id) ?? null,
      eta: etaById.get(r.player_id) ?? null,
      seasonYear: statsSource?.year ?? null,
      statsIsFallback: statsSource?.isFallback ?? false,
      ph,
      seasonTotals,
      orgName: orgTeam?.name ?? null,
      orgNickname: orgTeam?.nickname ?? null,
      orgAbbr: orgId2 !== null ? (abbrByTeamId.get(orgId2) ?? null) : null,
      teamAbbr: teamId !== null ? (abbrByTeamId.get(teamId) ?? null) : null,
      delta,
      bio: bioById.get(r.player_id)?.bio_text ?? null,
      bioStale: (bioById.get(r.player_id)?.refresh_run_id ?? refreshRunId) < refreshRunId,
      bioDate: (() => {
        const runId = bioById.get(r.player_id)?.refresh_run_id;
        return runId !== undefined ? (bioRunGameDateById.get(runId) ?? null) : null;
      })(),
      isRecentDraftPick: r.draft_year !== null && latestDraftYear !== null && r.draft_year === latestDraftYear,
    };
  });
}

export async function getTopDraftees(leagueId: number): Promise<{ draftYear: number | null; rows: PlayerRow[] }> {
  const latest = await latestDraftClassImportId(leagueId);
  if (!latest) return { draftYear: null, rows: [] };

  const members = await fetchAll<{ player_id: number }>((from, to) =>
    supabase.from("draft_class_pool_members").select("player_id").eq("dsa_league_id", leagueId).eq("draft_class_import_id", latest.id).range(from, to) as never
  );
  const ids = members.map((m) => m.player_id);
  if (ids.length === 0) return { draftYear: latest.draft_year, rows: [] };

  // Real bug found 2026-09-13 (Rees, mid-first-round: "the pool is not
  // including a lot of players, mainly high school age ones"). Root cause
  // wasn't missing data -- every one of these ~1030 amateurs already has a
  // real player_computed row -- it was this call's own `limit: 100`.
  // fetchComputedPlayers sorts its ID-filtered candidates by current Overall
  // and hard-cuts to `limit` -- fine for "top prospects leaguewide," wrong
  // for a draft board, because an 18-year-old's CURRENT Overall is
  // structurally far below a 21-22-year-old college player's, ceiling
  // notwithstanding. Confirmed directly: of 573 real pool members aged 18 or
  // under, exactly 1 survived a top-150 cut by Overall. `limit` here is now
  // comfortably above any realistic pool size (~1030 today) so nothing gets
  // silently trimmed before it ever reaches the page's own sortable/
  // filterable table -- click "Potential" or set Age's max to 18 there to see
  // the high-school demographic the old cutoff was hiding.
  const rows = await fetchComputedPlayers({ leagueId, playerIds: ids, limit: 2000 });

  // Live "who's already off the board" status (2026-09-13, Rees's ask, same
  // day, mid-draft) -- sourced from draft_picks, kept current by `npm run
  // check-draft-picks -- --year=YYYY` (a cheap, standalone pull of the public
  // draftv2 feed -- see that script's header for why this can't just reuse
  // players.draft_year, which StatsPlus doesn't populate until the whole
  // draft is finalized). Not filtered by `.in("player_id", ids)` -- with
  // ~1000+ ids that would risk the same PostgREST URL-length ceiling
  // documented on fetchByIdsChunked elsewhere in this file, for no real
  // benefit: one draft class's total picks-so-far is small (dozens to a few
  // hundred, not thousands), so fetching all of them for this draft_year and
  // matching in JS is simpler and just as cheap.
  const { data: pickRows } = await supabase
    // draft_year 0 = the draft IN PROGRESS: StatsPlus leaves players.draft_year at 0 until the whole draft is finalized, and the sync stores picks
    // with the player's own value (lib/draft-picks-sync.ts). Matching only the class year found none of the live picks, so every player showed
    // "Available" and the Available-only toggle hid nothing (2026-10-20). Finished drafts carry their real year, so 0 is only ever the live class.
    .from("draft_picks").select("player_id,team_name,team_id,round,pick_in_round,overall_pick").eq("dsa_league_id", leagueId).in("draft_year", [latest.draft_year, 0]);
  type LivePick = { player_id: number; team_name: string; team_id: number | null; round: number | null; pick_in_round: number | null; overall_pick: number | null };
  const livePickByPlayerId = new Map<number, LivePick>((pickRows as LivePick[] | null ?? []).map((r) => [r.player_id, r]));
  const draftedByPlayerId = new Map<number, string>([...livePickByPlayerId.values()].map((r) => [r.player_id, r.team_name]));

  // Draft Value (2026-09-14, Rees's ask) -- a SEPARATE metric from
  // prospect_potential, built the same shape but tuned differently for
  // amateurs specifically. prospect_potential (rating-engine.ts) is:
  //   riskAdjusted + overall*0.25 - 12.5
  // where riskAdjusted is potential (minus 5 for a Fragile/Wrecked bust-risk
  // prone), and "-12.5" exists purely to net out overall*0.25's contribution
  // at a LEAGUE-AVERAGE overall of 50 (50*0.25=12.5) -- so a dead-average
  // player's prospectPotential reduces to just his risk-adjusted potential,
  // and only deviates based on whether his current overall sits above or
  // below that 50 baseline. Draft Value reuses that exact shape with:
  //   - A smaller overall-weight (0.15, not 0.25 -- Rees's "similar... boost
  //     for fully developed players... but to a slightly smaller degree"),
  //     re-deriving the offset the same way (50*0.15=7.5) so the same
  //     "nets to zero at a league-average overall" property holds.
  //   - Two makeup adjustments prospect_potential doesn't have at all: Work
  //     Ethic (+3 High / 0 Normal / -3 Low) and Intelligence at HALF that
  //     swing (+1.5/0/-1.5), per Rees's exact spec ("boost for high, penalty
  //     for low... Intelligence to 1/2 the degree of work ethic"). Both
  //     values are a reasoned first cut, easy to retune -- flagged plainly
  //     rather than treated as a fitted constant the way the rating engine's
  //     own weights are.
  //   - The catcher fielding bonus's contribution backed OUT entirely
  //     (2026-09-15, Rees's ask: "the defensive boost to catchers... limits
  //     the floor for their ratings" in a draft class deep at the position).
  //     `catcher_fielding_bonus` (rating_weights) is a flat, ungated add
  //     inside cRating -- see rating-engine.ts's computeRatings -- that
  //     reaches BOTH Overall and Potential identically via the Fielding
  //     composite (fielding * w.fielding), the same for every catcher
  //     regardless of how good their real framing/blocking/arm grades are.
  //     That's exactly right for evaluating real MLB catching depth
  //     (Top Prospects/My Roster/Trade Finder/Lineup all keep it, untouched)
  //     but compresses a deep amateur catching class here -- it raises every
  //     catcher's floor by the same flat amount, leaving less real
  //     separation between a strong and a mediocre defensive prospect than
  //     other positions get. Scoped to ONLY this formula, not the engine:
  //     subtracts the bonus's exact live contribution (bonus * w.fielding,
  //     read fresh from the active weight set, never a separately hardcoded
  //     number) from both the Potential and Overall terms for catchers
  //     before the rest of the formula runs -- so a catcher's Draft Value is
  //     driven by his real bat/defense grades, not an automatic floor, and
  //     this stays correct on its own if catcher_fielding_bonus or the
  //     Fielding weight are ever retuned later.
  const DRAFT_VALUE_OVERALL_WEIGHT = 0.15;
  const DRAFT_VALUE_OVERALL_BASELINE = 50;
  const WORK_ETHIC_ADJ: Record<string, number> = { H: 3, N: 0, L: -3 };
  const INTELLIGENCE_ADJ: Record<string, number> = { H: 1.5, N: 0, L: -1.5 };
  const activeWeights = await getActiveWeightSet(leagueId);
  const catcherFieldingBonusContribution = activeWeights ? activeWeights.catcher_fielding_bonus * activeWeights.fielding : 0;
  function computeDraftValue(r: PlayerRow): number | null {
    if (r.potential === null || r.overall === null) return null;
    const catcherAdj = r.role === "C" ? catcherFieldingBonusContribution : 0;
    const adjustedPotential = r.potential - catcherAdj;
    const adjustedOverall = r.overall - catcherAdj;
    const isBustRisk = r.prone === "Fragile" || r.prone === "Wrecked";
    const riskAdjusted = isBustRisk ? adjustedPotential - 5 : adjustedPotential;
    const workEthicAdj = WORK_ETHIC_ADJ[r.wrkethic ?? "N"] ?? 0;
    const intelligenceAdj = INTELLIGENCE_ADJ[r.int_ ?? "N"] ?? 0;
    return riskAdjusted + adjustedOverall * DRAFT_VALUE_OVERALL_WEIGHT - DRAFT_VALUE_OVERALL_BASELINE * DRAFT_VALUE_OVERALL_WEIGHT + workEthicAdj + intelligenceAdj;
  }

  // Hypothetical Prospect Rank (2026-09-14, Rees's ask) -- "based on the
  // same prospect potential that is used for prospect ranking, not the
  // draft value." Where would this player's REAL prospect_potential land if
  // dropped into the actual current prospect rankings? Confirmed directly
  // against real data that prospect_rank is exactly prospect_potential
  // sorted descending (rank 1 = highest) -- so this is just "how many real,
  // currently-ranked prospects have a strictly higher prospect_potential,
  // plus 1," not a re-derivation of the ranking rule itself. Draft-pool
  // amateurs are never part of the real prospect pool themselves (no team,
  // excluded by the prospect-pool gate elsewhere), so there's no double-
  // counting risk inserting them into this distribution.
  const refreshRunId = await latestRefreshRunId(leagueId);
  const realProspectPotentials = await fetchAll<{ prospect_potential: number }>((from, to) =>
    supabase.from("player_computed").select("prospect_potential").eq("dsa_league_id", leagueId).eq("refresh_run_id", refreshRunId)
      .not("prospect_rank", "is", null).range(from, to) as never
  );
  const sortedRealPotentials = realProspectPotentials.map((r) => r.prospect_potential).sort((a, b) => b - a);
  function hypotheticalProspectRank(prospectPotential: number | null): number | null {
    if (prospectPotential === null) return null;
    // First index where a real prospect's value is NOT strictly greater --
    // i.e. how many real prospects rank ahead, then +1 for this player's own slot.
    let count = 0;
    for (const v of sortedRealPotentials) {
      if (v > prospectPotential) count++;
      else break; // sorted descending -- safe to stop early
    }
    return count + 1;
  }

  // Team codes for the "Drafted By" column -- the established source (real codes live on team_batting_stats_snapshots.abbr; newest year first so a
  // relocated/rebranded team's CURRENT code wins, see fetchComputedPlayers).
  const pickAbbrRows = await fetchAll<{ team_id: number; abbr: string }>((from, to) =>
    supabase.from("team_batting_stats_snapshots").select("team_id,abbr").eq("refresh_run_id", refreshRunId).order("year", { ascending: false }).range(from, to) as never
  );
  const pickAbbrByTeamId = new Map<number, string>();
  pickAbbrRows.forEach((r) => { if (!pickAbbrByTeamId.has(r.team_id)) pickAbbrByTeamId.set(r.team_id, r.abbr); });

  return {
    draftYear: latest.draft_year,
    rows: rows.map((r) => ({
      ...r,
      draftedByTeam: draftedByPlayerId.get(r.player_id) ?? null,
      draftedByAbbr: (() => { const p = livePickByPlayerId.get(r.player_id); return p ? ((p.team_id != null ? pickAbbrByTeamId.get(p.team_id) : undefined) ?? p.team_name) : null; })(),
      livePickRound: livePickByPlayerId.get(r.player_id)?.round ?? null,
      livePickInRound: livePickByPlayerId.get(r.player_id)?.pick_in_round ?? null,
      livePickOverall: livePickByPlayerId.get(r.player_id)?.overall_pick ?? null,
      draftValue: computeDraftValue(r),
      hypotheticalProspectRank: hypotheticalProspectRank(r.prospect_potential),
    })),
  };
}

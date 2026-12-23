import type { SupabaseClient } from "@supabase/supabase-js";

// "Raw pitching" rating for the Free Agency page's "Raw Bat/Pitch" column (2026-12-23, Rees: "our model's pitching weighting but stripping
// the stamina and quality pitches inputs"). It is the engine's Pitching formula (lib/rating-engine.ts, pitchingRaw) reduced to its tool
// inputs: Stuff, Movement, PBABIP and Control, each blended by how often pitchers face left/right-handed batters, weighted with the ACTIVE
// weight set's starter or reliever weights, and divided by the sum of those weights so it stays on the same 20-80 grade scale as Batting.
// Left out on purpose (they are adjustments, not tool weights): Stamina, the quality-pitch count, the +5 Stuff bonus for listed starters,
// the low-Control / low-Stuff penalties and the reliever value discount. Not stored anywhere -- computed when the page loads.

export interface PitchingSplitGrades {
  stf_l: number | null; stf_r: number | null; mov_l: number | null; mov_r: number | null;
  pbabip_l: number | null; pbabip_r: number | null; ctrl_l: number | null; ctrl_r: number | null;
}
export interface PitchingToolWeights {
  sp_stuff: number; sp_movement: number; sp_control: number;
  rp_stuff: number; rp_movement: number; rp_control: number;
  pbabip: number;
}

export function rawPitchingRating(g: PitchingSplitGrades, role: string | null, w: PitchingToolWeights, shareVsLeft: number): number | null {
  if (g.stf_l === null && g.stf_r === null && g.mov_l === null && g.mov_r === null && g.ctrl_l === null && g.ctrl_r === null) return null;
  const blend = (l: number | null, r: number | null) => (l ?? 0) * shareVsLeft + (r ?? 0) * (1 - shareVsLeft);
  const relief = role === "RP";
  const stuff = Number(relief ? w.rp_stuff : w.sp_stuff);
  const movement = Number(relief ? w.rp_movement : w.sp_movement);
  const control = Number(relief ? w.rp_control : w.sp_control);
  const pbabip = Number(w.pbabip);
  const total = stuff + movement + control + pbabip;
  if (!(total > 0)) return null;
  return (blend(g.stf_l, g.stf_r) * stuff + blend(g.mov_l, g.mov_r) * movement + blend(g.ctrl_l, g.ctrl_r) * control + blend(g.pbabip_l, g.pbabip_r) * pbabip) / total;
}

// Share of MLB innings pitched against left-handed batters, taken the way compute-ratings.ts takes it: the newest refresh run carrying any of
// the last three seasons, MLB rows only, splits 2 (vs L) and 3 (vs R), measured in outs.
export async function pitchingShareVsLeft(supabase: SupabaseClient, leagueId: number, currentYear: number): Promise<number> {
  const years = [currentYear - 2, currentYear - 1, currentYear];
  let runId: number | null = null;
  for (const year of years) {
    const { data, error } = await supabase.from("player_pitching_stats_snapshots")
      .select("refresh_run_id").eq("dsa_league_id", leagueId).eq("year", year).order("refresh_run_id", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    const id = (data as { refresh_run_id: number } | null)?.refresh_run_id;
    if (id !== undefined && (runId === null || id > runId)) runId = id;
  }
  if (runId === null) return 0.5;
  let vsL = 0, vsR = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("player_pitching_stats_snapshots")
      .select("split_id,outs").eq("dsa_league_id", leagueId).eq("refresh_run_id", runId).eq("level_id", 1).in("year", years).in("split_id", [2, 3])
      .order("id").range(from, from + 999);
    if (error) throw error;
    const rows = (data ?? []) as { split_id: number; outs: number | null }[];
    for (const r of rows) { if (r.split_id === 2) vsL += r.outs ?? 0; else vsR += r.outs ?? 0; }
    if (rows.length < 1000) break;
  }
  return vsL + vsR > 0 ? vsL / (vsL + vsR) : 0.5;
}

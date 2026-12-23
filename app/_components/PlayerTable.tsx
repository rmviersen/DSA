"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import type { PlayerRow } from "../../lib/queries";
// Import from display-helpers directly, NOT queries.ts -- queries.ts also
// creates a Supabase client at module scope using server-only secrets, which
// would crash the browser bundle if a "use client" component pulled in even
// one unrelated value export from that file. See display-helpers.ts's top
// comment (and ProspectTable.tsx, which hit this for real first).
import { gradeStyle, percentileStyle, statsPlusPlayerUrl } from "../../lib/display-helpers";

// Raw/full precision throughout (2026-08-27, Rees's spec) -- both /players
// and /draft (the two pages sharing this component) are admin-only, not on
// the public site (see middleware.ts's GUEST_ALLOWED_PATHS), so the
// nearest-5 public rounding rule (roundGrade, see display-helpers.ts) does
// NOT apply here -- same reasoning /org-minors already uses for its own org.
const fmt1 = (n: number | null) => (n === null || n === undefined ? "—" : n.toFixed(1));
const fmtInt = (n: number | null) => (n === null || n === undefined ? "—" : Math.round(n));
const fmtMoney = (n: number | null) => {
  if (n === null || n === undefined) return "—";
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
};
// Value-gap color (2026-09-04, Rees's ask) reuses percentileStyle -- the
// same red/orange/yellow/green/blue "how good is this, relatively" scale
// already used for Role Health's RAG comparisons -- rather than inventing a
// new color language for this one column. valueGapPct (positive = asking
// for LESS than he's worth, a bargain; negative = asking for MORE, an
// overpay) isn't itself a 0-100 percentile, so it's re-anchored here: 0%
// gap (fair value) -> 50 (neutral yellow), +/-50% gap -> the scale's ends.
const valueGapStyle = (pct: number | null) => (pct === null ? undefined : percentileStyle(Math.max(0, Math.min(100, 50 + pct))));

// Same fixed display order as ProspectTable's Role filter (2026-08-20 spec) --
// roughly pitchers first, then hitter roles by defensive spectrum.
const ROLE_ORDER = ["SP", "RP", "C", "1B", "INF", "SS", "COF", "CF", "DH"];

// Injury proneness (2026-09-09, Rees's ask) -- best to worst, the real
// distinct values confirmed in player_ratings_snapshots.prone. Colors follow
// the sitewide gradient's own stops loosely (green=good, red=bad) rather
// than a numeric interpolation, since this is a 5-tier category, not a
// 20-80 grade.
const PRONE_ORDER = ["Iron Man", "Durable", "Normal", "Fragile", "Wrecked"];
const PRONE_COLORS: Record<string, string> = {
  "Iron Man": "rgb(56,189,248)", Durable: "rgb(34,197,94)", Normal: "var(--color-text-muted, #888)",
  Fragile: "rgb(249,115,22)", Wrecked: "rgb(220,38,38)",
};

type SortKey =
  | "name" | "pos" | "role" | "team" | "age"
  // Combined hitter/pitcher tool columns (2026-09-04, Rees's ask -- cuts 8
  // columns to 4 so everything fits on one screen without a scrollbar).
  // Each pairs the hitter grade with its closest pitcher analog; only one
  // side is ever meaningful for a given player (the other reads a flat 20,
  // the "not applicable" placeholder), so showing both in the same column
  // loses no information.
  | "contactStuff" | "powerMovement" | "eyeControl" | "speedStamina"
  | "overall" | "potential" | "ab" | "ip" | "war" | "prospect_potential" | "prospect_rank"
  | "demand" | "fairValue" | "valueGap" | "sign" | "prone" | "drafted"
  | "workEthic" | "draftValue" | "hypProspectRank" | "pickRound" | "pickOverall" | "rawBatPitch";

// r.ph is "H" for a hitter, "P" for a pitcher (null is not expected in
// practice but falls back to the hitter side, matching every other
// nullable-ph default in this component).
const combined = (r: PlayerRow, hitterVal: number | null, pitcherVal: number | null) => (r.ph === "P" ? pitcherVal : hitterVal);

// Draft-list export (2026-09-15, Rees's ask -- "export the table, sorted by
// draft rank, to a csv... to upload to statsplus and set our list").
// Confirmed with Rees exactly what StatsPlus's own Upload feature requires:
// a text/CSV file, one player per line, Player ID as the FIRST column (max
// 3000 rows, well above any real draft pool here) -- extra columns after
// that are tolerated, so this adds a few human-readable ones (rank, name,
// pos, Draft Value) purely so the file is also easy for Rees to eyeball
// before uploading, not because StatsPlus needs them.
function escapeCsvField(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function downloadDraftListCsv(rows: PlayerRow[], filename: string) {
  const header = ["Player ID", "Rank", "Name", "Pos", "Draft Value"];
  const lines = rows.map((r, i) => [
    r.player_id,
    i + 1,
    `${r.first_name} ${r.last_name}`,
    r.pos ?? "",
    r.draftValue === null || r.draftValue === undefined ? "" : r.draftValue.toFixed(1),
  ].map(escapeCsvField).join(","));
  const csv = [header.join(","), ...lines].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function PlayerTable({ rows, showTeam, showProspectCols, showStatLevel, showValueVsDemand, showSign, showDraftStatus, showPotentialTools, showEligiblePositions, showTradeBlockInfo, showDraftMetrics, hideStatColumns, renderLimit, showExport, exportFilename, showTeamFilter, showNameSearch = true, showRawBatPitch }: { rows: PlayerRow[]; showTeam: boolean; showProspectCols: boolean; showStatLevel?: boolean; showValueVsDemand?: boolean; showSign?: boolean; showDraftStatus?: boolean; showPotentialTools?: boolean; showEligiblePositions?: boolean; showTradeBlockInfo?: boolean; showDraftMetrics?: boolean; hideStatColumns?: boolean; renderLimit?: number; showExport?: boolean; exportFilename?: string; showTeamFilter?: boolean; showNameSearch?: boolean; showRawBatPitch?: boolean }) {
  // Multi-league routing (2026-09-10) -- this table is only ever rendered
  // under a page inside app/[league]/..., so the league slug is always in
  // the URL.
  const { league } = useParams<{ league: string }>();
  const [phFilter, setPhFilter] = useState<"all" | "H" | "P">("all");
  const [roleFilter, setRoleFilter] = useState<Set<string>>(new Set());
  // Age filter (2026-09-06, Rees's ask) -- plain text state (not number) so
  // an in-progress edit (e.g. a lone "-" or an empty field while retyping)
  // doesn't fight the input; parsed to a number only where actually used
  // below. Empty string = no bound on that side.
  const [ageMin, setAgeMin] = useState("");
  const [ageMax, setAgeMax] = useState("");
  // Min Overall filter (2026-09-07, Rees's ask -- for the Rule 5 Draft
  // Board, but generically useful anywhere, same reasoning as Age) -- min
  // only, per the actual ask, not a range like Age; easy to add a max later
  // if that's ever wanted too.
  const [overallMin, setOverallMin] = useState("");
  // Draft Value filter (2026-09-15, Rees's ask, for /draft) -- min only,
  // same reasoning/pattern as Min Overall above. Only meaningful where
  // Draft Value itself is shown (showDraftMetrics), same gating as that
  // column.
  const [draftValueMin, setDraftValueMin] = useState("");
  // Team filter (2026-09-18, Rees's ask, for /trade-finder's trade block
  // table: team abbreviation as a dropdown to minimize space). Single-select,
  // "" = all teams.
  const [teamFilter, setTeamFilter] = useState("");
  // Name search (2026-10-13, Rees's ask, for the Rule 5 board: a capped table hides low-Overall players, so there has to be a
  // way to look one up by name). ON by default for every table (Rees: fine on all tables; pass showNameSearch={false} to hide); case- and accent-insensitive substring match on "first last".
  const [nameSearch, setNameSearch] = useState("");
  // Sign-only filter (2026-09-06, Rees's ask) -- only meaningful where the
  // Sign column itself is shown (showSign), same gating as the column.
  const [signOnly, setSignOnly] = useState(false);
  // Injury Proneness filter (2026-09-09, Rees's ask) -- multi-select chips,
  // same pattern as Role. Generic (not gated behind a prop), same reasoning
  // as Age/Min Overall -- prone is now populated for every PlayerTable
  // consumer, not just /free-agency.
  const [proneFilter, setProneFilter] = useState<Set<string>>(new Set());
  // Demand filter (2026-09-09, Rees's ask) -- only meaningful where Demand
  // itself is shown (showValueVsDemand), same gating as those columns.
  // Entered in whole millions (matching fmtMoney's own display convention)
  // rather than raw dollars -- typing "5" for $5M beats typing "5000000".
  const [demandMinM, setDemandMinM] = useState("");
  const [demandMaxM, setDemandMaxM] = useState("");
  // Available-only filter (2026-09-13, Rees's ask, mid-first-round of a live
  // draft: "add a filter... for only available players"). Only meaningful
  // where showDraftStatus itself is shown, same gating as Sign/Demand above.
  // Defaults ON -- the whole point of checking this page mid-draft is "who's
  // left," not "who's gone."
  const [availableOnly, setAvailableOnly] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>("overall");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  // Potential-side tool grades (2026-09-13, Rees's ask, for /draft: "I want
  // the ratings (Con/STF, POW/MOV, EYE/CTRL) to show as their potential
  // values"). Only these three pairs -- Speed/Stamina has no pot_speed/
  // pot_stm field in this data at all (confirmed against the real schema),
  // so there's nothing to swap it to; it always shows current, on every
  // page, matching Rees's own request naming only three of the four pairs.
  // Swapping which value combined() reads, not adding a new column, so
  // every existing consumer (/players, /rule5-draft) is untouched unless it
  // explicitly opts in via showPotentialTools.
  const conStfVal = (r: PlayerRow) => (showPotentialTools ? combined(r, r.pot_cntct, r.pot_stf) : combined(r, r.cntct, r.stf));
  const powMovVal = (r: PlayerRow) => (showPotentialTools ? combined(r, r.pot_pow, r.pot_mov) : combined(r, r.pow, r.mov));
  const eyeCtrlVal = (r: PlayerRow) => (showPotentialTools ? combined(r, r.pot_eye, r.pot_ctrl) : combined(r, r.eye, r.ctrl));

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    else {
      setSortKey(key);
      setSortDir("desc");
    }
  }

  function handlePhFilter(f: "all" | "H" | "P") {
    setPhFilter(f);
    setRoleFilter(new Set()); // last role selection may not apply to the new H/P set
  }

  function toggleRole(role: string) {
    setRoleFilter((prev) => {
      const next = new Set(prev);
      if (next.has(role)) next.delete(role);
      else next.add(role);
      return next;
    });
  }

  function toggleProne(prone: string) {
    setProneFilter((prev) => {
      const next = new Set(prev);
      if (next.has(prone)) next.delete(prone);
      else next.add(prone);
      return next;
    });
  }

  const teamOptions = useMemo(
    () => [...new Set(rows.map((r) => r.team_abbr ?? r.team_nickname).filter((t): t is string => !!t))].sort(),
    [rows]
  );

  const phFiltered = useMemo(
    () => (phFilter === "all" ? rows : rows.filter((r) => r.ph === phFilter)),
    [rows, phFilter]
  );

  // Role options derived from the current H/P-filtered set, same pattern as
  // ProspectTable -- switching to Pitchers only ever offers SP/RP, etc.
  const roleOptions = useMemo(() => {
    const present = new Set(phFiltered.map((r) => r.role).filter((r): r is string => !!r));
    return ROLE_ORDER.filter((role) => present.has(role));
  }, [phFiltered]);

  // Prone options, same derivation pattern as Role -- only offer chips for
  // categories actually present in the current H/P-filtered set.
  const proneOptions = useMemo(() => {
    const present = new Set(phFiltered.map((r) => r.prone).filter((p): p is string => !!p));
    return PRONE_ORDER.filter((p) => present.has(p));
  }, [phFiltered]);

  // Multi-select: empty set = no role/prone filter applied. Age min/max,
  // Overall min, Demand min/max, and sign-only chain on top -- a player
  // missing age/overall or a null/false Sign never matches an active bound
  // rather than passing through by default. Demand is the one exception:
  // a null demandSalary passes a max filter (no ask on file reads as "no
  // demand," not "unknown/excluded") but still fails a min filter (see the
  // demandMax/demandMin lines below for why).
  const filteredRows = useMemo(() => {
    let out = roleFilter.size === 0 ? phFiltered : phFiltered.filter((r) => r.role !== null && roleFilter.has(r.role));
    if (proneFilter.size > 0) out = out.filter((r) => r.prone !== null && proneFilter.has(r.prone));
    const min = ageMin.trim() === "" ? null : Number(ageMin);
    const max = ageMax.trim() === "" ? null : Number(ageMax);
    if (min !== null && !Number.isNaN(min)) out = out.filter((r) => r.age !== null && r.age >= min);
    if (max !== null && !Number.isNaN(max)) out = out.filter((r) => r.age !== null && r.age <= max);
    const minOverall = overallMin.trim() === "" ? null : Number(overallMin);
    if (minOverall !== null && !Number.isNaN(minOverall)) out = out.filter((r) => r.overall >= minOverall);
    const minDraftValue = draftValueMin.trim() === "" ? null : Number(draftValueMin);
    if (minDraftValue !== null && !Number.isNaN(minDraftValue)) out = out.filter((r) => r.draftValue !== null && r.draftValue >= minDraftValue);
    const demandMin = demandMinM.trim() === "" ? null : Number(demandMinM) * 1_000_000;
    const demandMax = demandMaxM.trim() === "" ? null : Number(demandMaxM) * 1_000_000;
    if (demandMin !== null && !Number.isNaN(demandMin)) out = out.filter((r) => r.demandSalary !== null && r.demandSalary >= demandMin);
    // Max is a ceiling, not a range bound -- a null demand (no real ask on
    // file, e.g. a minor-league-contract guy) is effectively "no demand,"
    // which is always under any max, so it should pass a max filter rather
    // than get excluded the way a genuinely-too-expensive player would be
    // (2026-09-09 fix, Rees: "the max demand filter filters out players
    // with no demand... that is incorrect"). Min keeps excluding nulls --
    // "at least $X" is a real bar a no-demand player hasn't cleared.
    if (demandMax !== null && !Number.isNaN(demandMax)) out = out.filter((r) => r.demandSalary === null || r.demandSalary <= demandMax);
    if (showTeamFilter && teamFilter !== "") out = out.filter((r) => (r.team_abbr ?? r.team_nickname ?? "") === teamFilter);
    if (showNameSearch && nameSearch.trim() !== "") {
      const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const q = norm(nameSearch.trim()).replace(/\s+/g, " ");
      out = out.filter((r) => norm(`${r.first_name} ${r.last_name}`).includes(q));
    }
    if (signOnly) out = out.filter((r) => r.signFlag === true);
    if (showDraftStatus && availableOnly) out = out.filter((r) => r.draftedByTeam === null);
    return out;
  }, [phFiltered, roleFilter, proneFilter, ageMin, ageMax, overallMin, draftValueMin, teamFilter, showTeamFilter, nameSearch, showNameSearch, demandMinM, demandMaxM, signOnly, showDraftStatus, availableOnly]);

  const sortedRows = useMemo(() => {
    const dir = sortDir === "desc" ? -1 : 1;
    return [...filteredRows].sort((a, b) => {
      let av: string | number = 0;
      let bv: string | number = 0;
      switch (sortKey) {
        case "name": av = `${a.last_name}, ${a.first_name}`; bv = `${b.last_name}, ${b.first_name}`; break;
        case "pos": av = a.pos ?? ""; bv = b.pos ?? ""; break;
        case "role": av = a.role ?? ""; bv = b.role ?? ""; break;
        case "team": av = a.team_abbr ?? a.team_nickname ?? ""; bv = b.team_abbr ?? b.team_nickname ?? ""; break;
        case "age": av = a.age ?? -1; bv = b.age ?? -1; break;
        case "contactStuff": av = conStfVal(a) ?? -1; bv = conStfVal(b) ?? -1; break;
        case "powerMovement": av = powMovVal(a) ?? -1; bv = powMovVal(b) ?? -1; break;
        case "eyeControl": av = eyeCtrlVal(a) ?? -1; bv = eyeCtrlVal(b) ?? -1; break;
        case "speedStamina": av = combined(a, a.speed, a.stm) ?? -1; bv = combined(b, b.speed, b.stm) ?? -1; break;
        case "overall": av = a.overall ?? -1; bv = b.overall ?? -1; break;
        case "potential": av = a.potential ?? -1; bv = b.potential ?? -1; break;
        case "rawBatPitch": av = a.rawBatPitch ?? -1; bv = b.rawBatPitch ?? -1; break;
        case "ab": av = a.ab ?? -1; bv = b.ab ?? -1; break;
        case "ip": av = a.ip ?? -1; bv = b.ip ?? -1; break;
        case "war": av = a.war ?? -999; bv = b.war ?? -999; break; // WAR can be genuinely negative, unlike the other -1-sentinel columns above
        // Missing prospect_potential/prospect_rank sort to the bottom
        // regardless of direction intent for rank (999999, not -1 -- a
        // smaller rank is "better", so an absent one shouldn't sort first
        // on ascending).
        case "prospect_potential": av = a.prospect_potential ?? -1; bv = b.prospect_potential ?? -1; break;
        case "prospect_rank": av = a.prospect_rank ?? 999999; bv = b.prospect_rank ?? 999999; break;
        case "demand": av = a.demandSalary ?? -1; bv = b.demandSalary ?? -1; break;
        case "fairValue": av = a.fairValueAav ?? -1; bv = b.fairValueAav ?? -1; break;
        // Missing valueGapPct (no demand or no fair-value estimate) sorts to
        // the bottom regardless of direction -- there's no real "unknown is
        // better/worse" answer, so it shouldn't compete with real values.
        case "valueGap": av = a.valueGapPct ?? -999; bv = b.valueGapPct ?? -999; break;
        // Missing (null, unevaluable) sorts to the bottom regardless of
        // direction, same reasoning as valueGap above; true before false.
        case "sign": av = a.signFlag === true ? 1 : a.signFlag === false ? 0 : -1; bv = b.signFlag === true ? 1 : b.signFlag === false ? 0 : -1; break;
        // Ranked by real durability (Iron Man best, Wrecked worst), not
        // alphabetically -- higher score = more durable, so "desc" reads as
        // "most durable first," consistent with every other column here.
        case "prone": av = a.prone ? PRONE_ORDER.length - PRONE_ORDER.indexOf(a.prone) : -1; bv = b.prone ? PRONE_ORDER.length - PRONE_ORDER.indexOf(b.prone) : -1; break;
        // Available (no team) sorts first on "desc" -- reads as "best
        // available first," the natural way to scan a draft board.
        case "drafted": av = a.draftedByTeam === null ? 0 : 1; bv = b.draftedByTeam === null ? 0 : 1; break;
        // Round / overall pick: undrafted players have none and sort last on "asc" (earliest pick first).
        case "pickRound": av = a.livePickRound ?? 1e9; bv = b.livePickRound ?? 1e9; break;
        case "pickOverall": av = a.livePickOverall ?? 1e9; bv = b.livePickOverall ?? 1e9; break;
        // H > N > L, matching this table's existing "higher sorts first on
        // desc" convention (same idea as prone above).
        case "workEthic": av = a.wrkethic === "H" ? 2 : a.wrkethic === "N" ? 1 : a.wrkethic === "L" ? 0 : -1; bv = b.wrkethic === "H" ? 2 : b.wrkethic === "N" ? 1 : b.wrkethic === "L" ? 0 : -1; break;
        case "draftValue": av = a.draftValue ?? -999; bv = b.draftValue ?? -999; break;
        // Missing (no real prospect pool to compare against) sorts to the
        // bottom regardless of direction, same reasoning as prospect_rank's
        // own 999999 sentinel above -- a smaller rank is "better."
        case "hypProspectRank": av = a.hypotheticalProspectRank ?? 999999; bv = b.hypotheticalProspectRank ?? 999999; break;
      }
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
  }, [filteredRows, sortKey, sortDir]);

  // renderLimit (2026-09-07, Rees's ask -- "show up to 100 players with
  // filters, sorting and all interactions included"). Applied HERE, after
  // filtering/sorting, not to `rows` itself -- capping the input instead
  // would mean a filter (Sign-only, a young Age range) could only ever
  // search within whatever happened to already be in the first N by
  // Overall, which defeats filters that specifically surface players who
  // AREN'T at the top of that list. This way "up to 100" always means the
  // top 100 of your CURRENT view, recomputed live as filters/sort change.
  const visibleRows = renderLimit ? sortedRows.slice(0, renderLimit) : sortedRows;

  // Headers wrap, values don't (2026-09-04, Rees's ask) -- overrides
  // globals.css's sitewide `th { white-space: nowrap }` (shared by every
  // table on the site, so changed here inline rather than there, to avoid
  // touching Top Prospects/System Rankings/etc.). Allowing wrap alone isn't
  // enough on its own -- table-layout:auto sizes a column to fit its
  // widest UNWRAPPED content regardless of white-space, so nothing actually
  // wraps until something caps the header's own preferred width. maxWidth
  // does that: the header wraps within it, and the column then shrinks to
  // roughly that width, UNLESS a value cell (still nowrap) is genuinely
  // wider, in which case the value correctly wins and the header just
  // wraps further to match -- values are never the thing forced to shrink.
  const th = (label: string, key: SortKey) => (
    <th onClick={() => toggleSort(key)} style={{ cursor: "pointer", userSelect: "none", whiteSpace: "normal", lineHeight: 1.2, maxWidth: "4.5rem" }}>
      {label}{sortKey === key ? (sortDir === "desc" ? " ▼" : " ▲") : ""}
    </th>
  );

  // Base 14: Name/Pos/Role/Age/Durability/Overall/Potential/AB/IP/WAR + the 4
  // combined grade columns. Fixed 2026-09-04 to actually account for
  // showStatLevel/showValueVsDemand -- previously hardcoded at a stale 15
  // that predated both those props, so the empty-state row's colSpan
  // silently under- or over-counted (a cosmetic miss: the "No players
  // match" message just wouldn't span the real table width in those
  // cases). Bumped 13->14 on 2026-09-09 for the new always-shown
  // Durability column.
  const colCount = 14 + (showTeam ? 1 : 0) + (showStatLevel ? 1 : 0) + (showValueVsDemand ? 3 : 0) + (showProspectCols ? 2 : 0) + (showSign ? 1 : 0) + (showDraftStatus ? 3 : 0) + (showEligiblePositions ? 1 : 0) + (showTradeBlockInfo ? 3 : 0) + (showDraftMetrics ? 3 : 0) + (showRawBatPitch ? 1 : 0) - (hideStatColumns ? 3 : 0);

  return (
    // player-table-page marker (2026-09-04, Rees's ask) -- widens .site-main
    // for every page using this table (see globals.css's .site-main:has()
    // rule), same established mechanism as the org-minors/prospects-report
    // page-specific width overrides. Measured real: at the site's normal
    // 1200px, /free-agency's full column set (18 with Level + value-vs-
    // demand) already renders at ~1270px, already forcing .table-wrap's
    // horizontal-scroll fallback -- this removes that.
    <div className="player-table-page">
      <div className="filter-bar" style={{ flexWrap: "wrap" }}>
        {(["all", "H", "P"] as const).map((f) => (
          <button
            key={f}
            onClick={() => handlePhFilter(f)}
            style={{
              padding: "3px 10px",
              fontSize: 12,
              border: "1px solid var(--color-border-strong)",
              borderRadius: 4,
              background: phFilter === f ? "var(--color-navy)" : "transparent",
              color: phFilter === f ? "var(--color-text-on-navy)" : "inherit",
              cursor: "pointer",
            }}
          >
            {f === "all" ? "All" : f === "H" ? "Hitters" : "Pitchers"}
          </button>
        ))}
        {/* Available-only filter (2026-09-13, Rees's ask) -- only where
            showDraftStatus itself is shown; not a meaningful concept
            elsewhere. Same toggle-button pattern as Sign-only below. */}
        {showDraftStatus && (
          <button
            onClick={() => setAvailableOnly((v) => !v)}
            aria-pressed={availableOnly}
            style={{
              padding: "3px 10px",
              fontSize: 12,
              border: "1px solid var(--color-border-strong)",
              borderRadius: 4,
              background: availableOnly ? "var(--color-navy)" : "transparent",
              color: availableOnly ? "var(--color-text-on-navy)" : "inherit",
              cursor: "pointer",
            }}
          >
            ✓ Available only
          </button>
        )}
        <span style={{ fontSize: 12 }}>Role</span>
        {roleOptions.map((role) => (
          <button
            key={role}
            onClick={() => toggleRole(role)}
            aria-pressed={roleFilter.has(role)}
            style={{
              padding: "3px 10px",
              fontSize: 12,
              border: "1px solid var(--color-border-strong)",
              borderRadius: 4,
              background: roleFilter.has(role) ? "var(--color-navy)" : "transparent",
              color: roleFilter.has(role) ? "var(--color-text-on-navy)" : "inherit",
              cursor: "pointer",
            }}
          >
            {role}
          </button>
        ))}
        {roleFilter.size > 0 && (
          <button
            onClick={() => setRoleFilter(new Set())}
            style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
          >
            Clear roles
          </button>
        )}
        {/* Injury Proneness filter (2026-09-09, Rees's ask) -- same
            multi-select-chip pattern as Role, colored by durability
            (green=durable, red=injury-prone) rather than the neutral
            navy-highlight Role uses, so a glance at the active chips already
            reads as "which risk level am I including." */}
        {proneOptions.length > 0 && <span style={{ fontSize: 12 }}>Durability</span>}
        {proneOptions.map((prone) => {
          const active = proneFilter.has(prone);
          const color = PRONE_COLORS[prone] ?? "var(--color-border-strong)";
          return (
            <button
              key={prone}
              onClick={() => toggleProne(prone)}
              aria-pressed={active}
              style={{
                padding: "3px 10px",
                fontSize: 12,
                border: `1.5px solid ${color}`,
                borderRadius: 4,
                background: active ? color : "transparent",
                color: active ? "#fff" : "inherit",
                cursor: "pointer",
              }}
            >
              {prone}
            </button>
          );
        })}
        {proneFilter.size > 0 && (
          <button
            onClick={() => setProneFilter(new Set())}
            style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
          >
            Clear durability
          </button>
        )}
        {/* Age filter (2026-09-06, Rees's ask) -- plain min/max number
            inputs rather than chips, since age is a continuous range, not a
            small fixed set like H/P or Role. */}
        <span style={{ fontSize: 12 }}>Age</span>
        <input
          type="number"
          inputMode="numeric"
          placeholder="min"
          value={ageMin}
          onChange={(e) => setAgeMin(e.target.value)}
          style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
        />
        <span style={{ fontSize: 12, color: "var(--color-text-muted, #888)" }}>–</span>
        <input
          type="number"
          inputMode="numeric"
          placeholder="max"
          value={ageMax}
          onChange={(e) => setAgeMax(e.target.value)}
          style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
        />
        {(ageMin !== "" || ageMax !== "") && (
          <button
            onClick={() => { setAgeMin(""); setAgeMax(""); }}
            style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
          >
            Clear age
          </button>
        )}
        {/* Min Overall filter (2026-09-07, Rees's ask, for /rule5-draft's
            Draft Board -- generically available like Age, min-only per the
            actual ask). */}
        <span style={{ fontSize: 12 }}>Min Overall</span>
        <input
          type="number"
          inputMode="numeric"
          placeholder="min"
          value={overallMin}
          onChange={(e) => setOverallMin(e.target.value)}
          style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
        />
        {overallMin !== "" && (
          <button
            onClick={() => setOverallMin("")}
            style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
          >
            Clear min Overall
          </button>
        )}
        {/* Draft Value filter (2026-09-15, Rees's ask) -- only where Draft
            Value itself is shown (showDraftMetrics); same min-only pattern
            as Min Overall above. */}
        {showDraftMetrics && (
          <>
            <span style={{ fontSize: 12 }}>Min Draft Value</span>
            <input
              type="number"
              inputMode="numeric"
              placeholder="min"
              value={draftValueMin}
              onChange={(e) => setDraftValueMin(e.target.value)}
              style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
            />
            {draftValueMin !== "" && (
              <button
                onClick={() => setDraftValueMin("")}
                style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
              >
                Clear min Draft Value
              </button>
            )}
          </>
        )}
        {/* Demand filter (2026-09-09, Rees's ask) -- only where Demand
            itself is shown (showValueVsDemand); not a meaningful concept
            elsewhere. Entered in whole $M, matching fmtMoney's own display
            convention, converted to raw dollars at filter time. */}
        {showValueVsDemand && (
          <>
            <span style={{ fontSize: 12 }}>Demand ($M)</span>
            <input
              type="number"
              inputMode="numeric"
              placeholder="min"
              value={demandMinM}
              onChange={(e) => setDemandMinM(e.target.value)}
              style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
            />
            <span style={{ fontSize: 12, color: "var(--color-text-muted, #888)" }}>–</span>
            <input
              type="number"
              inputMode="numeric"
              placeholder="max"
              value={demandMaxM}
              onChange={(e) => setDemandMaxM(e.target.value)}
              style={{ width: 52, padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
            />
            {(demandMinM !== "" || demandMaxM !== "") && (
              <button
                onClick={() => { setDemandMinM(""); setDemandMaxM(""); }}
                style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
              >
                Clear demand
              </button>
            )}
          </>
        )}
        {/* Sign-only filter (2026-09-06, Rees's ask) -- only where the Sign
            column itself is shown; not a meaningful concept elsewhere. */}
        {showSign && (
          <button
            onClick={() => setSignOnly((v) => !v)}
            aria-pressed={signOnly}
            style={{
              padding: "3px 10px",
              fontSize: 12,
              border: "1px solid var(--color-border-strong)",
              borderRadius: 4,
              background: signOnly ? "var(--color-navy)" : "transparent",
              color: signOnly ? "var(--color-text-on-navy)" : "inherit",
              cursor: "pointer",
            }}
          >
            ✓ Sign only
          </button>
        )}
        {showNameSearch && (
          <>
            <span style={{ fontSize: 12 }}>Name</span>
            <input
              type="search"
              value={nameSearch}
              onChange={(e) => setNameSearch(e.target.value)}
              placeholder="Search by name"
              style={{ padding: "3px 6px", fontSize: 12, width: 150, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
            />
          </>
        )}
        {showTeamFilter && (
          <>
            <span style={{ fontSize: 12 }}>Team</span>
            <select
              value={teamFilter}
              onChange={(e) => setTeamFilter(e.target.value)}
              style={{ padding: "3px 6px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", color: "inherit" }}
            >
              <option value="">All</option>
              {teamOptions.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </>
        )}
        {/* Export (2026-09-15, Rees's ask) -- exports sortedRows, i.e. the
            CURRENT filtered/sort order (Rees's explicit call: "whatever's
            currently visible on screen"), not the full unfiltered pool and
            not capped by renderLimit (that cap is a display/perf
            convenience, not part of "what you're looking at" -- same
            reasoning renderLimit's own comment already gives for why
            filters apply before the cap, not after). */}
        {showExport && (
          <button
            onClick={() => downloadDraftListCsv(sortedRows, exportFilename ?? "player-export.csv")}
            style={{ padding: "3px 10px", fontSize: 12, border: "1px solid var(--color-border-strong)", borderRadius: 4, background: "transparent", cursor: "pointer" }}
            title="Downloads a CSV with Player ID as the first column, in the order shown below -- ready to upload to StatsPlus's draft list Upload feature."
          >
            ⬇ Export CSV
          </button>
        )}
        <span style={{ fontSize: 11, color: "var(--color-text-muted, #888)", marginLeft: "auto" }}>
          Grade color: <span style={{ color: "rgb(220,38,38)" }}>low</span> → <span style={{ color: "rgb(249,115,22)" }}>orange</span> → <span style={{ color: "rgb(180,150,10)" }}>yellow</span> → <span style={{ color: "rgb(34,197,94)" }}>green</span> → <span style={{ color: "rgb(56,189,248)" }}>elite</span>
        </span>
      </div>
      <p style={{ color: "var(--color-text-muted, #888)", fontSize: 12, marginTop: -6, marginBottom: 10 }}>
        {renderLimit && sortedRows.length > renderLimit
          ? `Top ${visibleRows.length} of ${sortedRows.length} matching your filters shown (${rows.length} total) — narrow the filters above to see fewer, more specific results.`
          : `${sortedRows.length} of ${rows.length} shown.`}{" "}
        Overall/Potential{showProspectCols ? "/Prospect Potential" : ""} at full precision — internal admin view, not public.
      </p>
      <div className="table-wrap">
        <table className="player-table">
          <thead>
            <tr>
              {th("Name", "name")}
              {showDraftStatus && th("Drafted By", "drafted")}
              {showDraftStatus && th("Rd", "pickRound")}
              {showDraftStatus && th("Pick", "pickOverall")}
              {th("Pos", "pos")}
              {th("Role", "role")}
              {showEligiblePositions && (
                <th style={{ whiteSpace: "normal", lineHeight: 1.2, maxWidth: "4.5rem" }} title="Every real field position this player's potential grade (and, for SS/3B, arm/range) clears -- the Lineup optimizer's own eligibility rule, not just his nominal Pos">
                  Potential Pos
                </th>
              )}
              {showTeam && th("Team", "team")}
              {th("Age", "age")}
              {/* Durability (2026-09-09, Rees's ask) -- bio info, so grouped
                  with Age rather than off in the ratings columns. Gives the
                  new Injury Proneness filter something visible to look at. */}
              {th("Durability", "prone")}
              {/* Work Ethic (2026-09-14, Rees's ask, for /draft) -- narrow
                  H/N/L column, kept next to Durability/Age as more bio-ish
                  makeup info than a performance rating. */}
              {showDraftMetrics && th("Work Ethic", "workEthic")}
              {/* Our analysis (computed output) first, then the underlying
                  raw ratings at the end (2026-09-04, Rees's ask) -- the
                  engine's own conclusions are what you scan first, the
                  ingredients are there to check if you want to dig in. */}
              {th("Overall", "overall")}
              {th("Potential", "potential")}
              {showRawBatPitch && th("Raw Bat/Pitch", "rawBatPitch")}
              {showStatLevel && <th style={{ whiteSpace: "normal", lineHeight: 1.2, maxWidth: "4.5rem" }} title="The level this AB/IP/WAR line was earned at -- two players can show the same WAR from very different levels">Level</th>}
              {showSign && th("Sign", "sign")}
              {!hideStatColumns && th("AB", "ab")}
              {!hideStatColumns && th("IP", "ip")}
              {!hideStatColumns && th("WAR", "war")}
              {showValueVsDemand && (
                <>
                  {th("Demand (AAV)", "demand")}
                  {th("Fair Value", "fairValue")}
                  {th("Value Gap", "valueGap")}
                </>
              )}
              {showProspectCols && (
                <>
                  {th("Prospect Pot.", "prospect_potential")}
                  {th("Prospect Rank", "prospect_rank")}
                </>
              )}
              {showDraftMetrics && (
                <>
                  {/* Draft Value (2026-09-14, Rees's ask) -- a separate
                      metric from Prospect Potential, tuned for amateurs:
                      same shape (risk-adjusted potential + a smaller boost
                      for a fully-developed current Overall), plus Work
                      Ethic/Intelligence makeup adjustments prospect
                      potential doesn't have. See getTopDraftees in
                      lib/queries.ts for the exact formula. */}
                  {th("Draft Value", "draftValue")}
                  {/* Hypothetical Prospect Rank (2026-09-14, Rees's ask) --
                      "based on the same prospect potential that is used for
                      prospect ranking, not the draft value": where this
                      player's REAL prospect_potential would land if dropped
                      into the actual current leaguewide prospect rankings. */}
                  {th("Hyp. Rank", "hypProspectRank")}
                </>
              )}
              {th(showPotentialTools ? "Pot. Con/Stf" : "Con/Stf", "contactStuff")}
              {th(showPotentialTools ? "Pot. Pow/Mov" : "Pow/Mov", "powerMovement")}
              {th(showPotentialTools ? "Pot. Eye/Ctrl" : "Eye/Ctrl", "eyeControl")}
              {th("Spd/Stm", "speedStamina")}
              {showTradeBlockInfo && (
                <>
                  <th style={{ whiteSpace: "normal", lineHeight: 1.2, maxWidth: "4.5rem" }}>Contract (AAV)</th>
                  <th style={{ whiteSpace: "normal", lineHeight: 1.2, maxWidth: "4.5rem" }}>Control</th>
                  <th style={{ whiteSpace: "normal", lineHeight: 1.2, maxWidth: "10rem" }}>Trade Block Note</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((r) => (
              <tr key={r.player_id}>
                {/* StatsPlus profile link (2026-08-28, Rees's ask -- same
                    change made on the Minor League System page). New tab so
                    the table's sort/filter state isn't lost. */}
                <td style={{ whiteSpace: "nowrap" }}>
                  {/* Name links to our own player detail page (2026-08-29);
                      StatsPlus is a small separate "↗" link right after. */}
                  <Link href={`/${league}/players/${r.player_id}`} style={{ color: r.isInjured ? "rgb(220,38,38)" : "inherit" }}>{r.first_name} {r.last_name}</Link>
                  {/* Injury badge (2026-09-10, Rees's ask -- red name plus
                      injury length, "in a small, discreet way so it doesn't
                      add another wide column"). Compact text right next to
                      the name rather than a real column; hover for the full
                      status ("DL-60, 12 days left") via title. Only rendered
                      when actually injured -- a healthy player's row looks
                      exactly like it did before this. */}
                  {r.isInjured && (
                    <span title={r.injuryLabel} style={{ marginLeft: 4, fontSize: 10, color: "rgb(220,38,38)", opacity: 0.85 }}>
                      ({r.injuryBadge})
                    </span>
                  )}
                  <a href={statsPlusPlayerUrl(r.player_id)} target="_blank" rel="noopener noreferrer" title="View on StatsPlus" style={{ marginLeft: 4, fontSize: 11, opacity: 0.7 }}>↗</a>
                </td>
                {showDraftStatus && (
                  <>
                    <td title={r.draftedByTeam ?? undefined} style={r.draftedByTeam ? { color: "var(--color-text-muted, #888)" } : { color: "rgb(34,197,94)", fontWeight: 700 }}>
                      {r.draftedByTeam ? (r.draftedByAbbr ?? r.draftedByTeam) : "Available"}
                    </td>
                    <td>{r.livePickRound ?? "—"}</td>
                    <td title={r.livePickOverall != null ? `Overall pick ${r.livePickOverall}; pick ${r.livePickInRound ?? "?"} of round ${r.livePickRound ?? "?"}` : undefined}>{r.livePickOverall ?? "—"}</td>
                  </>
                )}
                <td>{r.pos ?? "—"}</td>
                <td>{r.role ?? "—"}</td>
                {showEligiblePositions && <td style={{ whiteSpace: "normal" }}>{r.eligiblePositions.length > 0 ? r.eligiblePositions.join(", ") : "—"}</td>}
                {/* team_abbr comes from team_batting_stats_snapshots, which
                    only covers MLB-level teams (2026-09-07 finding, on the
                    Rule 5 page -- almost every row there is a minor-league
                    affiliate player, the first page to make this gap this
                    visible). team_nickname (from the `teams` table itself)
                    is always populated regardless of level, so it's a real
                    fallback, not a guess -- e.g. "Bulls" for an AAA
                    affiliate with no MLB-only abbreviation on file. */}
                {showTeam && <td>{r.team_abbr ?? r.team_nickname ?? "—"}</td>}
                <td>{r.age ?? "—"}</td>
                <td style={r.prone ? { color: PRONE_COLORS[r.prone] } : undefined}>{r.prone ?? "—"}</td>
                {showDraftMetrics && (
                  <td style={r.wrkethic === "H" ? { color: "rgb(34,197,94)", fontWeight: 700 } : r.wrkethic === "L" ? { color: "rgb(220,38,38)" } : undefined}>
                    {r.wrkethic ?? "—"}
                  </td>
                )}
                <td style={gradeStyle(r.overall)}>{fmt1(r.overall)}</td>
                <td style={gradeStyle(r.potential)}>{fmt1(r.potential)}</td>
                {showRawBatPitch && (
                  <td style={r.rawBatPitch == null ? undefined : gradeStyle(r.rawBatPitch)}>{r.rawBatPitch == null ? "—" : fmt1(r.rawBatPitch)}</td>
                )}
                {showStatLevel && <td>{r.statLevel ?? "—"}</td>}
                {showSign && (
                  <td style={r.signFlag ? { color: "rgb(34,197,94)", fontWeight: 700 } : undefined} title={r.signFlag === null ? "Not enough data to evaluate (no real stat-based level on file)" : r.signFlag ? "Would improve your organization's system at this role/level" : "Would not improve your organization's system at this role/level"}>
                    {r.signFlag === true ? "✓ " : ""}{r.suggestedSignLevel ?? "—"}
                  </td>
                )}
                {!hideStatColumns && <td>{fmtInt(r.ab)}</td>}
                {!hideStatColumns && <td>{fmt1(r.ip)}</td>}
                {!hideStatColumns && <td>{fmt1(r.war)}</td>}
                {showValueVsDemand && (
                  <>
                    <td>{fmtMoney(r.demandSalary)}</td>
                    <td>{fmtMoney(r.fairValueAav)}</td>
                    <td style={valueGapStyle(r.valueGapPct)}>{r.valueGapPct === null ? "—" : `${r.valueGapPct > 0 ? "+" : ""}${r.valueGapPct.toFixed(0)}%`}</td>
                  </>
                )}
                {showProspectCols && (
                  <>
                    <td style={gradeStyle(r.prospect_potential)}>{fmt1(r.prospect_potential)}</td>
                    <td>{r.prospect_rank ?? "—"}</td>
                  </>
                )}
                {showDraftMetrics && (
                  <>
                    <td style={gradeStyle(r.draftValue)}>{fmt1(r.draftValue)}</td>
                    <td>{r.hypotheticalProspectRank ?? "—"}</td>
                  </>
                )}
                <td style={gradeStyle(conStfVal(r))}>{fmtInt(conStfVal(r))}</td>
                <td style={gradeStyle(powMovVal(r))}>{fmtInt(powMovVal(r))}</td>
                <td style={gradeStyle(eyeCtrlVal(r))}>{fmtInt(eyeCtrlVal(r))}</td>
                <td style={gradeStyle(combined(r, r.speed, r.stm))}>{fmtInt(combined(r, r.speed, r.stm))}</td>
                {showTradeBlockInfo && (
                  <>
                    <td>{fmtMoney(r.contractAav)}</td>
                    <td>{r.controlYears ?? "—"}</td>
                    <td style={{ whiteSpace: "normal", color: "var(--color-text-muted, #888)" }}>{r.tradeBlockNote || "—"}</td>
                  </>
                )}
              </tr>
            ))}
            {sortedRows.length === 0 && (
              <tr>
                <td colSpan={colCount} className="empty-state">No players match this filter.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

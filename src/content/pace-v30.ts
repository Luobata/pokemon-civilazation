// Gameplay v30 tuning skeleton (swarm-r1/plan/module-plan.md §3.1, §3.5).
// Work orders only populate their own section without editing other sections:
// - faith: W2 (faith anti-rush rules)
// - league: W3 (championship NPC scaling & exhibition rules) / W4 (leagueRules score multiplier)
// - world: W3/W4 (combat, economy, world rules)
// - diplomacy: W6 (reparations peace & optional call-to-arms)
export { isV30 } from './eras.ts';
export type { GameplayVersionSource } from './eras.ts';

// ---------- Faith section (W2) ----------
export type FaithV30Tuning = Record<string, never>;
export const FAITH_V30_TUNING: FaithV30Tuning = {};

// ---------- League section (W3 / W4) ----------
export type LeagueV30Tuning = Record<string, never>;
export const LEAGUE_V30_TUNING: LeagueV30Tuning = {};

// ---------- World section (W3 / W4) ----------
export type WorldV30Tuning = {
  /** v30 §2.3: leagueRules score multiplier permille (1080 = ×1.08; v27–v29 stay 1200 in balance.ts). */
  leagueScoreMultiplier: number;
};
export const WORLD_V30_TUNING: WorldV30Tuning = {
  leagueScoreMultiplier: 1080,
};

// ---------- Diplomacy section (W6) ----------
export type DiplomacyV30Tuning = Record<string, never>;
export const DIPLOMACY_V30_TUNING: DiplomacyV30Tuning = {};

export type Pace30Tuning = {
  faith: FaithV30Tuning;
  league: LeagueV30Tuning;
  world: WorldV30Tuning;
  diplomacy: DiplomacyV30Tuning;
};

export const PACE30_TUNING: Pace30Tuning = {
  faith: FAITH_V30_TUNING,
  league: LEAGUE_V30_TUNING,
  world: WORLD_V30_TUNING,
  diplomacy: DIPLOMACY_V30_TUNING,
};

/** The v30 tuning carried by a content object (defaults to stock PACE30_TUNING). */
export const pace30Tuning = (content?: { pace30?: Pace30Tuning }): Pace30Tuning => content?.pace30 ?? PACE30_TUNING;

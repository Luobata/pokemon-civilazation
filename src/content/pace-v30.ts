// Gameplay v30 tuning skeleton (swarm-r1/plan/module-plan.md §3.1, §3.5).
// Work orders only populate their own section without editing other sections:
// - faith: W2 (faith anti-rush rules)
// - league: W3 (championship NPC scaling & exhibition rules) / W4 (leagueRules score multiplier)
// - world: W3/W4 (combat, economy, world rules)
// - diplomacy: W6 (reparations peace & optional call-to-arms)
export { isV30 } from './eras.ts';
export type { GameplayVersionSource } from './eras.ts';

// ---------- Faith section (W2) ----------
export type FaithV30Tuning = {
  /** F1: minimum rounds a city must have followed the actor's faith before acting as a spread source. */
  spreadSourceMinRounds: number;
  /** F2: maximum active SpreadFaith calls by one faith on the same target city per round. */
  spreadLimitPerTargetPerRound: number;
  /** F3: base offering points cap before sanctuaries. */
  offeringCapBase: number;
  /** F3: additional offering points cap per owned sanctuary. */
  offeringCapPerSanctuary: number;
  /** F4: gold cost for PurifyCity. */
  purifyGoldCost: number;
  /** F4: foreign faith pressure reduction per PurifyCity. */
  purifyPressureReduction: number;
  /** F4: if the city's current foreign faith drops strictly below this pressure, it detaches. */
  purifyDetachBelow: number;
  /** F4: cooldown rounds per city between PurifyCity uses. */
  purifyCooldownRounds: number;
  /** F5: SpreadFaith cost percent against an adverse/war target (150 = +50%, rounded up). */
  hostileSpreadCostPercent: number;
  /** F6: foreign faith pressure threshold on an own city that triggers a UI warning. */
  pressureWarnThreshold: number;
};
export const FAITH_V30_TUNING: FaithV30Tuning = {
  spreadSourceMinRounds: 1,
  spreadLimitPerTargetPerRound: 1,
  offeringCapBase: 60,
  offeringCapPerSanctuary: 20,
  purifyGoldCost: 40,
  purifyPressureReduction: 35,
  purifyDetachBelow: 50,
  purifyCooldownRounds: 3,
  hostileSpreadCostPercent: 150,
  pressureWarnThreshold: 50,
};

// ---------- League section (W3 / W4) ----------
export type LeagueV30Tuning = {
  /** W3 (§2.3): NPC total team power multiplier (permille) by team size (4 / 5 / 6 Pokémon in seasons 1–2 / 3–4 / 5+). */
  npcTeamSizePermille: { 4: number; 5: number; 6: number };
  /** W3 (§2.3): conference matches are exhibitions — map units keep their HP and actionLeft afterwards. */
  exhibition: boolean;
};
export const LEAGUE_V30_TUNING: LeagueV30Tuning = {
  npcTeamSizePermille: { 4: 850, 5: 920, 6: 1000 },
  exhibition: true,
};

// ---------- World section (W3 / W4) ----------
export type WorldV30Tuning = {
  /** W3 (§2.5 E1): overworld attack multiplier (permille) while a civilization is bankrupt (−15%). */
  bankruptAttackPermille: number;
  /** W3 (§2.5 E1): consecutive deficit rounds buffered before unit disbanding starts. */
  deficitGraceRounds: number;
  /** W3 (§2.5 E1): maximum units disbanded per round once past the grace buffer. */
  deficitMaxDisbandPerRound: number;
  /** W4 (§2.3): leagueRules score multiplier permille (1080 = ×1.08; v27–v29 stay 1200 in balance.ts). */
  leagueScoreMultiplier: number;
};
export const WORLD_V30_TUNING: WorldV30Tuning = {
  bankruptAttackPermille: 850,
  deficitGraceRounds: 1,
  deficitMaxDisbandPerRound: 1,
  leagueScoreMultiplier: 1080,
};

// ---------- Diplomacy section (W6) ----------
export type DiplomacyV30Tuning = {
  reparationsMinGold: number;
  reparationsMaxGold: number;
  reparationsCooldownRounds: number;
  callToArmsJoinTrust: number;
  callToArmsRefuseTrust: number;
  callToArmsRefuseCooldownRounds: number;
};
export const DIPLOMACY_V30_TUNING: DiplomacyV30Tuning = {
  reparationsMinGold: 10,
  reparationsMaxGold: 300,
  reparationsCooldownRounds: 10,
  callToArmsJoinTrust: 15,
  callToArmsRefuseTrust: -25,
  callToArmsRefuseCooldownRounds: 10,
};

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

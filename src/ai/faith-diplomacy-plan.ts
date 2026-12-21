// W5 second batch (v30+): A3 faith spread-cap / purification and A4 victory-watch diplomacy (Route B only).
// Strictly view-only, recomputed on every command, zero side effects, shared single-source logic for
// both `planNext` and the read-only diagnostic entry `planNextWithTrace`.
import { FAITH_RULES } from '../content/faith-legends.ts';
import { FAITH_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import type { CivilizationPlanningPolicy, CivilizationView } from '../core/civilization-model.ts';
import { relationFor } from '../core/diplomacy.ts';
import { viewOfferingCap, viewPurifyStatus, viewSpreadTargetStatus } from '../core/faith-legends.ts';
import type { ViewPurifyStatus, ViewSpreadTargetStatus } from '../core/faith-legends.ts';
import { hexDistance, hexToIndex } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { AiPersonality, Command, PlayerView } from '../core/model.ts';
import { VICTORY_ROUTES } from '../core/victory-watch.ts';
import type { VictoryRoute } from '../core/victory-watch.ts';
import { warStep } from './grievance-plan.ts';
import { knownCities } from './query.ts';
import { AI_STRATEGIES } from './strategies.ts';
import type { Goal } from './strategies.ts';
import type { AiThresholds } from './thresholds.ts';
import { hasEraProgression, visibleOrRememberedCombatCount } from './war-plan.ts';

/** Approved W5 A3/A4 constants (w5-strategy-supplement-r2.md §1, Route B only; no threshold-lowering knobs). */
export const W5_PURIFY_MIN_FOREIGN_PRESSURE = FAITH_V30_TUNING.pressureWarnThreshold; // 50
export const W5_PURIFY_GOLD_RESERVE = 30;
export const W5_THREAT_WATCH_PERCENT = 75;
export const W5_URGENT_WAR_PERCENT = 85;

export type StageStatus = 'not-evaluated' | 'checked-none' | 'selected';
export type PlanStageKey =
  | 'entryGuard'
  | 'dedication'
  | 'callToArms'
  | 'promotion'
  | 'v30Purify'
  | 'v30AllianceReject'
  | 'v30UrgentWar'
  | 'policy'
  | 'governor'
  | 'greatPeople'
  | 'essence'
  | 'eraAbility'
  | 'bond'
  | 'rareBerry'
  | 'contest'
  | 'contestSeason'
  | 'goldSink'
  | 'maxRaid'
  | 'legendRace'
  | 'faith'
  | 'leader'
  | 'world'
  | 'civilization'
  | 'rivalDuel'
  | 'gym'
  | 'legacyPool';

export type PlanTraceContext = {
  gameplayVersion: number;
  isV30: boolean;
  round: number;
  actorId: number;
  commandSeq: number;
  personality: AiPersonality;
  route: 'B';
};

export type ProgressSource = 'faithProgress' | 'victoryWatch' | 'missing';
export type RouteProgressTrace = {
  percent: number | null;
  source: ProgressSource;
  watchRound: number | null;
};

export type OpponentThreatTrace = {
  playerId: number;
  routes: Record<VictoryRoute, RouteProgressTrace>;
  rawFaithProgress: number | null;
  rawFaithWatchPercent: number | null;
  rawFaithWatchRound: number | null;
  faithConflict: boolean;
  maxPercent: number | null;
  faithPriority: boolean;
  allianceBlockedByThreat: boolean;
  atUrgent85: boolean;
};

export type Round1RestrictionTrace = {
  active: boolean;
  round: number;
  personality: AiPersonality;
  mode: 'by-handling-round';
};

export type CityPurifyReason =
  | 'foreign-pressure-row-missing'
  | 'no-foreign-pressure'
  | 'below-pressure-threshold'
  | 'view-status-not-ok'
  | 'below-gold-reserve'
  | 'eligible-faith-priority'
  | 'eligible-normal';

export type CityPurifyTrace = {
  stage: 'v30Purify';
  cityId: number;
  viewStatus: ViewPurifyStatus;
  hasForeignPressureRow: boolean;
  foreignEntries: readonly { founderId: number; pressure: number }[];
  maxForeignPressure: number;
  gold: number;
  goldCost: number;
  goldReserve: number;
  minRequiredGold: number;
  matchingFaithThreatFounders: readonly { founderId: number; faithPercent: number; cityPressure: number }[];
  isFaithThreatPriority: boolean;
  topThreatFaithPercent: number | null;
  topThreatCityPressure: number | null;
  eligible: boolean;
  selected: boolean;
  reason: CityPurifyReason;
};

export type CitySpreadReason =
  | 'view-status-not-ok'
  | 'not-capped'
  | 'foreign-city-capped-unknown'
  | 'insufficient-data'
  | 'current-faith-tied'
  | 'other-founder-wins-tie'
  | 'can-convert-now';

export type CitySpreadTrace = {
  stage: 'faith';
  cityId: number;
  isOwnCity: boolean;
  ownerId: number | null;
  currentFaithFounderId: number | null;
  viewStatus: ViewSpreadTargetStatus;
  ownPressure: number;
  pressureCap: number;
  hasForeignPressureRow: boolean | null;
  foreignEntries: readonly { founderId: number; pressure: number }[] | null;
  maxKnownPressure: number;
  offeringPoints: number;
  offeringCap: number | null;
  eligible: boolean;
  selected: boolean;
  reason: CitySpreadReason;
};

export type CityTraceEntry = {
  purify?: CityPurifyTrace;
  spread?: CitySpreadTrace;
};

export type AllianceRejectReason =
  | 'selected'
  | 'eligible-lower-priority'
  | 'not-blocked-by-new-rule'
  | 'civ-relation-missing'
  | 'target-eliminated'
  | 'peace-mismatch-or-war'
  | 'no-inbound-proposal';

export type AllianceRejectTrace = {
  targetPlayerId: number;
  blockedByThreat: boolean;
  blockedByAggressiveR1: boolean;
  blockedByNewRule: boolean;
  basePeace: boolean;
  civRelationPresent: boolean;
  civAtPeace: boolean | null;
  civTargetEliminated: boolean | null;
  hasInboundProposal: boolean;
  consistentPeace: boolean;
  eligible: boolean;
  selected: boolean;
  reason: AllianceRejectReason;
};

export type AlliancePolicyTrace = {
  hasEraProgression: boolean;
  hasGreatPeopleWrapper: boolean;
  livingOpponents: number;
  baseMaximumAllies: number | null;
  mergedMaximumAllies: number | null;
  baseBlockedTargetPlayerIds: readonly number[];
  newBlockedTargetPlayerIds: readonly number[];
  mergedBlockedTargetPlayerIds: readonly number[];
  aggressiveRound1Ban: boolean;
};

export type UrgentWarSkipReason =
  | 'eligible'
  | 'below-85-threshold'
  | 'missing-base-diplomacy'
  | 'peace-proposal-pending'
  | 'not-at-peace'
  | 'allied'
  | 'peace-cooldown'
  | 'incomplete-civ-relation'
  | 'personality-prereq-unmet'
  | 'insufficient-strength'
  | 'no-known-enemy-city-or-own-unit'
  | 'border-distance-exceeded'
  | 'war-step-not-declare';

export type UrgentWarTraceEntry = {
  targetPlayerId: number;
  baseStatus: 'peace' | 'war' | 'missing';
  civRelationPresent: boolean;
  civAtPeace: boolean | null;
  civTargetEliminated: boolean | null;
  allied: boolean;
  peaceCooldownUntilRound: number | null;
  peaceCooldownReady: boolean;
  peaceProposalPending: boolean;
  legalityOk: boolean;
  ownCombatCount: number;
  knownEnemyCombatCount: number;
  nearestKnownCityDistance: number | null;
  personalityPrereqOk: boolean;
  strengthMultiplier: number;
  strengthConfigKey: 'aggressiveWarStrength' | 'expansionSiegeStrength' | 'conservativeDeclareStrength';
  borderDistanceLimit: number;
  borderDistanceConfigKey: 'aggressiveBorderDistance' | 'expansionBorderDistance' | 'conservativeBorderDistance';
  strengthOk: boolean;
  distanceOk: boolean;
  legacyEligible: boolean;
  addedOnlyByRouteA: false;
  maxThreatPercent: number | null;
  atUrgent85: boolean;
  urgentEligible: boolean;
  selected: boolean;
  reason: UrgentWarSkipReason;
  rank: number | null;
};

export type PlanSelectedSource =
  | 'entry-guard'
  | 'dedication'
  | 'call-to-arms'
  | 'promotion'
  | 'v30-purify-faith-priority'
  | 'v30-purify-normal'
  | 'v30-alliance-reject-threat'
  | 'v30-alliance-reject-aggressive-r1'
  | 'v30-alliance-reject-threat-and-aggressive-r1'
  | 'v30-urgent-war-legacy-promoted'
  | 'policy'
  | 'governor'
  | 'great-people'
  | 'essence'
  | 'era-ability'
  | 'bond'
  | 'rare-berry'
  | 'contest'
  | 'contest-season'
  | 'gold-sink'
  | 'max-raid'
  | 'legend-race'
  | 'faith-found'
  | 'faith-spread'
  | 'faith-offering'
  | 'leader'
  | 'world'
  | 'civilization-sanctuary'
  | 'civilization-offering'
  | 'civilization-phantom'
  | 'civilization-relation-dissolve'
  | 'civilization-relation-respond-alliance'
  | 'civilization-relation-propose-alliance'
  | 'civilization-relation-respond-trade'
  | 'civilization-relation-propose-trade'
  | 'rival-duel'
  | 'gym'
  | 'legacy-respond-peace'
  | 'legacy-make-peace'
  | 'legacy-declare-war'
  | 'legacy-denounce'
  | 'legacy-pool-action'
  | 'legacy-end-turn';

export type PlanSelectedTrace = {
  stage: PlanStageKey;
  source: PlanSelectedSource;
  action: Command['action'];
  targetId: number | string | null;
  goal?: Goal;
};

export type PlanTrace = {
  context: PlanTraceContext;
  stages: Record<PlanStageKey, StageStatus>;
  round1Restriction: Round1RestrictionTrace;
  threats: Record<number, OpponentThreatTrace>;
  cities: Record<number, CityTraceEntry>;
  allianceRejects: Record<number, AllianceRejectTrace>;
  alliancePolicy: AlliancePolicyTrace | null;
  wars: Record<number, UrgentWarTraceEntry>;
  selected: PlanSelectedTrace | null;
};

const ALL_STAGE_KEYS: readonly PlanStageKey[] = [
  'entryGuard',
  'dedication',
  'callToArms',
  'promotion',
  'v30Purify',
  'v30AllianceReject',
  'v30UrgentWar',
  'policy',
  'governor',
  'greatPeople',
  'essence',
  'eraAbility',
  'bond',
  'rareBerry',
  'contest',
  'contestSeason',
  'goldSink',
  'maxRaid',
  'legendRace',
  'faith',
  'leader',
  'world',
  'civilization',
  'rivalDuel',
  'gym',
  'legacyPool',
];

export function evaluateRound1Restriction(view: PlayerView): Round1RestrictionTrace {
  const personality = view.economy.player.personality;
  return {
    active: isV30(view) && personality === 'aggressive' && view.round === 1,
    round: view.round,
    personality,
    mode: 'by-handling-round',
  };
}

export function createEmptyPlanTrace(view: PlayerView): PlanTrace {
  const stages = Object.fromEntries(ALL_STAGE_KEYS.map(key => [key, 'not-evaluated' as StageStatus])) as Record<PlanStageKey, StageStatus>;
  return {
    context: {
      gameplayVersion: view.gameplayVersion ?? 0,
      isV30: isV30(view),
      round: view.round,
      actorId: view.playerId,
      commandSeq: view.commandSeq,
      personality: view.economy.player.personality,
      route: 'B',
    },
    stages,
    round1Restriction: evaluateRound1Restriction(view),
    threats: {},
    cities: {},
    allianceRejects: {},
    alliancePolicy: null,
    wars: {},
    selected: null,
  };
}

/**
 * Recompute per-opponent public victory-line progress from the current PlayerView only.
 * Self and eliminated civilizations are excluded. Faith prefers realtime `faithProgress`
 * (including explicit 0) and falls back to `victoryWatch` only when missing; the other 5 routes
 * read `victoryWatch` only.
 */
export function evaluateVictoryThreats(view: PlayerView): Record<number, OpponentThreatTrace> {
  const threats: Record<number, OpponentThreatTrace> = {};
  const livingOpponents = view.civilizations
    .filter(civ => civ.id !== view.playerId && !civ.eliminated)
    .map(civ => civ.id)
    .sort((a, b) => a - b);

  const watchByPlayer = new Map<number, Partial<Record<VictoryRoute, { percent: number; round: number }>>>();
  for (const alarm of view.expansion?.victoryWatch ?? []) {
    let byRoute = watchByPlayer.get(alarm.playerId);
    if (!byRoute) {
      byRoute = {};
      watchByPlayer.set(alarm.playerId, byRoute);
    }
    const existing = byRoute[alarm.route];
    if (!existing || alarm.percent > existing.percent || (alarm.percent === existing.percent && alarm.round < existing.round)) {
      byRoute[alarm.route] = { percent: alarm.percent, round: alarm.round };
    }
  }

  const faithProgressMap = view.expansion?.faith?.faithProgress;

  for (const oppId of livingOpponents) {
    const watch = watchByPlayer.get(oppId);
    const hasRealtimeFaith = faithProgressMap !== undefined && Object.hasOwn(faithProgressMap, oppId)
      && typeof faithProgressMap[oppId] === 'number';
    const rawFaithProgress = hasRealtimeFaith ? faithProgressMap[oppId]! : null;
    const faithAlarm = watch?.faith;
    const rawFaithWatchPercent = faithAlarm !== undefined ? faithAlarm.percent : null;
    const rawFaithWatchRound = faithAlarm !== undefined ? faithAlarm.round : null;
    const faithConflict = rawFaithProgress !== null && rawFaithWatchPercent !== null && rawFaithProgress !== rawFaithWatchPercent;

    const routes = {} as Record<VictoryRoute, RouteProgressTrace>;
    let maxPercent: number | null = null;
    for (const route of VICTORY_ROUTES) {
      if (route === 'faith') {
        if (rawFaithProgress !== null) {
          routes.faith = { percent: rawFaithProgress, source: 'faithProgress', watchRound: rawFaithWatchRound };
        } else if (rawFaithWatchPercent !== null) {
          routes.faith = { percent: rawFaithWatchPercent, source: 'victoryWatch', watchRound: rawFaithWatchRound };
        } else {
          routes.faith = { percent: null, source: 'missing', watchRound: null };
        }
      } else {
        const entry = watch?.[route];
        routes[route] = entry !== undefined
          ? { percent: entry.percent, source: 'victoryWatch', watchRound: entry.round }
          : { percent: null, source: 'missing', watchRound: null };
      }
      const value = routes[route].percent;
      if (value !== null && (maxPercent === null || value > maxPercent)) maxPercent = value;
    }

    const faithValue = routes.faith.percent;
    threats[oppId] = {
      playerId: oppId,
      routes,
      rawFaithProgress,
      rawFaithWatchPercent,
      rawFaithWatchRound,
      faithConflict,
      maxPercent,
      faithPriority: faithValue !== null && faithValue >= W5_THREAT_WATCH_PERCENT,
      allianceBlockedByThreat: maxPercent !== null && maxPercent >= W5_THREAT_WATCH_PERCENT,
      atUrgent85: maxPercent !== null && maxPercent >= W5_URGENT_WAR_PERCENT,
    };
  }
  return threats;
}

/**
 * Step 3 (A3 + A4 C3-1 / C4-3): select an own city to purify under single-faith max >= 50 and gold >= cost + 30.
 * Cities with a single living opponent who both has faith >= 75% and pressure >= 50 in this city take priority.
 */
export function planPurifyAction(
  view: PlayerView,
  threats: Record<number, OpponentThreatTrace>,
): {
  action: Extract<Command['action'], { type: 'PurifyCity' }> | null;
  priorityKind: 'faith-priority' | 'normal' | null;
  cities: Record<number, CityPurifyTrace>;
} {
  const cities: Record<number, CityPurifyTrace> = {};
  const faith = view.expansion?.faith;
  if (!isV30(view) || !faith) return { action: null, priorityKind: null, cities };

  const gold = view.economy.player.gold;
  const ownCities = [...view.economy.cities].sort((a, b) => a.id - b.id);
  const eligible: CityPurifyTrace[] = [];

  for (const city of ownCities) {
    const hasForeignPressureRow = faith.ownCityForeignPressure !== undefined
      && Object.hasOwn(faith.ownCityForeignPressure, city.id);
    const rawEntries = hasForeignPressureRow ? (faith.ownCityForeignPressure![city.id] ?? []) : [];
    const foreignEntries = rawEntries
      .filter(entry => entry.founderId !== view.playerId && entry.pressure > 0)
      .map(entry => ({ founderId: entry.founderId, pressure: entry.pressure }))
      .sort((a, b) => b.pressure - a.pressure || a.founderId - b.founderId);
    const maxForeignPressure = foreignEntries.length ? foreignEntries[0]!.pressure : 0;
    const viewStatus = viewPurifyStatus(view, city.id);
    const goldCost = viewStatus.ok ? viewStatus.gold : FAITH_V30_TUNING.purifyGoldCost;
    const minRequiredGold = goldCost + W5_PURIFY_GOLD_RESERVE;

    // A4 C4-3: same living opponent must have faith >= 75% AND pressure >= 50 in this city.
    const matchingFaithThreatFounders = foreignEntries
      .filter(entry => {
        const threat = threats[entry.founderId];
        return threat !== undefined && threat.faithPriority && entry.pressure >= W5_PURIFY_MIN_FOREIGN_PRESSURE;
      })
      .map(entry => ({
        founderId: entry.founderId,
        faithPercent: threats[entry.founderId]!.routes.faith.percent!,
        cityPressure: entry.pressure,
      }))
      .sort((a, b) => b.faithPercent - a.faithPercent || b.cityPressure - a.cityPressure || a.founderId - b.founderId);

    const isFaithThreatPriority = matchingFaithThreatFounders.length > 0;
    const topThreatFaithPercent = isFaithThreatPriority ? matchingFaithThreatFounders[0]!.faithPercent : null;
    const topThreatCityPressure = isFaithThreatPriority
      ? Math.max(...matchingFaithThreatFounders
        .filter(item => item.faithPercent === topThreatFaithPercent)
        .map(item => item.cityPressure))
      : null;

    let reason: CityPurifyReason;
    let isEligible = false;
    if (!hasForeignPressureRow) {
      reason = 'foreign-pressure-row-missing';
    } else if (!foreignEntries.length) {
      reason = 'no-foreign-pressure';
    } else if (maxForeignPressure < W5_PURIFY_MIN_FOREIGN_PRESSURE) {
      reason = 'below-pressure-threshold';
    } else if (!viewStatus.ok) {
      reason = 'view-status-not-ok';
    } else if (gold < minRequiredGold) {
      reason = 'below-gold-reserve';
    } else {
      isEligible = true;
      reason = isFaithThreatPriority ? 'eligible-faith-priority' : 'eligible-normal';
    }

    const entry: CityPurifyTrace = {
      stage: 'v30Purify',
      cityId: city.id,
      viewStatus,
      hasForeignPressureRow,
      foreignEntries,
      maxForeignPressure,
      gold,
      goldCost,
      goldReserve: W5_PURIFY_GOLD_RESERVE,
      minRequiredGold,
      matchingFaithThreatFounders,
      isFaithThreatPriority,
      topThreatFaithPercent,
      topThreatCityPressure,
      eligible: isEligible,
      selected: false,
      reason,
    };
    cities[city.id] = entry;
    if (isEligible) eligible.push(entry);
  }

  if (!eligible.length) return { action: null, priorityKind: null, cities };

  eligible.sort((a, b) =>
    Number(b.isFaithThreatPriority) - Number(a.isFaithThreatPriority)
    || (b.topThreatFaithPercent ?? -1) - (a.topThreatFaithPercent ?? -1)
    || (b.topThreatCityPressure ?? -1) - (a.topThreatCityPressure ?? -1)
    || b.maxForeignPressure - a.maxForeignPressure
    || a.cityId - b.cityId,
  );

  const chosen = eligible[0]!;
  chosen.selected = true;
  return {
    action: { type: 'PurifyCity', cityId: chosen.cityId },
    priorityKind: chosen.isFaithThreatPriority ? 'faith-priority' : 'normal',
    cities,
  };
}

/**
 * Step 4 (A4 C4-1 / C4-4): reject valid inbound alliance proposals hit by the NEW v30 alliance bans
 * (opponent >= 75% threat OR aggressive R1 by handling round), ascending by targetPlayerId.
 * Requires consistent peace across both `view.diplomacy` and `view.expansion.civilization.relations`.
 */
export function planBlockedAllianceRejectAction(
  view: PlayerView,
  threats: Record<number, OpponentThreatTrace>,
  r1: Round1RestrictionTrace,
): {
  action: { type: 'RespondAlliance'; targetPlayerId: number; accept: false } | null;
  source: 'v30-alliance-reject-threat' | 'v30-alliance-reject-aggressive-r1' | 'v30-alliance-reject-threat-and-aggressive-r1' | null;
  rejects: Record<number, AllianceRejectTrace>;
} {
  const rejects: Record<number, AllianceRejectTrace> = {};
  const civ = view.expansion?.civilization;
  if (!isV30(view) || !civ) return { action: null, source: null, rejects };

  const livingOpponents = view.civilizations
    .filter(c => c.id !== view.playerId && !c.eliminated)
    .map(c => c.id)
    .sort((a, b) => a - b);

  const eligible: AllianceRejectTrace[] = [];

  for (const oppId of livingOpponents) {
    const blockedByThreat = Boolean(threats[oppId]?.allianceBlockedByThreat);
    const blockedByAggressiveR1 = r1.active;
    const blockedByNewRule = blockedByThreat || blockedByAggressiveR1;
    const basePeace = relationFor(view.diplomacy, view.playerId, oppId)?.status === 'peace';
    const rel = civ.relations.find(item => item.targetPlayerId === oppId);
    const civRelationPresent = rel !== undefined;
    const civAtPeace = rel !== undefined ? rel.atPeace : null;
    const civTargetEliminated = rel !== undefined ? rel.targetEliminated : null;
    const hasInboundProposal = rel?.allianceProposal?.proposerId === oppId;
    const consistentPeace = basePeace && civAtPeace === true && civTargetEliminated === false;
    const isEligible = blockedByNewRule && consistentPeace && hasInboundProposal;

    let reason: AllianceRejectReason;
    if (!blockedByNewRule) {
      reason = 'not-blocked-by-new-rule';
    } else if (!civRelationPresent) {
      reason = 'civ-relation-missing';
    } else if (civTargetEliminated !== false) {
      reason = 'target-eliminated';
    } else if (!consistentPeace) {
      reason = 'peace-mismatch-or-war';
    } else if (!hasInboundProposal) {
      reason = 'no-inbound-proposal';
    } else {
      reason = 'eligible-lower-priority';
    }

    const entry: AllianceRejectTrace = {
      targetPlayerId: oppId,
      blockedByThreat,
      blockedByAggressiveR1,
      blockedByNewRule,
      basePeace,
      civRelationPresent,
      civAtPeace,
      civTargetEliminated,
      hasInboundProposal,
      consistentPeace,
      eligible: isEligible,
      selected: false,
      reason,
    };
    rejects[oppId] = entry;
    if (isEligible) eligible.push(entry);
  }

  if (!eligible.length) return { action: null, source: null, rejects };

  const chosen = eligible[0]!; // livingOpponents is already ascending by oppId
  chosen.selected = true;
  chosen.reason = 'selected';
  const source = chosen.blockedByThreat && chosen.blockedByAggressiveR1
    ? 'v30-alliance-reject-threat-and-aggressive-r1'
    : chosen.blockedByThreat
      ? 'v30-alliance-reject-threat'
      : 'v30-alliance-reject-aggressive-r1';

  return {
    action: { type: 'RespondAlliance', targetPlayerId: chosen.targetPlayerId, accept: false },
    source,
    rejects,
  };
}

/**
 * Step 7 (N14): shallow-derived CivilizationView for v30 that preserves fog sanctuary filtering and
 * enforces bidirectional peace consistency (`rel.atPeace && basePair.status === 'peace'`) without mutating input.
 * Deliberately does NOT filter `callToArms` so N16 synthetic vs real observe distinction stays intact.
 */
export function deriveConsistentCivilizationView(view: PlayerView): CivilizationView | null {
  const civ = view.expansion?.civilization;
  if (!civ) return null;
  if (!isV30(view)) return civ;
  const visible = new Set(view.visibleTileIds);
  const sanctuaries = civ.sanctuaries.filter(site => {
    const idx = hexToIndex(site.position, view.map);
    return idx !== null && visible.has(idx);
  });
  const relations = civ.relations.map(rel => {
    const basePeace = relationFor(view.diplomacy, view.playerId, rel.targetPlayerId)?.status === 'peace';
    const nextAtPeace = rel.atPeace && basePeace;
    return nextAtPeace === rel.atPeace ? rel : { ...rel, atPeace: nextAtPeace };
  });
  return { ...civ, sanctuaries, relations };
}

/**
 * Step 7 (§4.1 / N12): merge new v30 alliance blocks with existing era/greatPeople policy.
 * - Preserves era 2-player maximumAllies === 0 (for legacy endgame dissolve).
 * - Preserves greatPeople wrapper fallback maximumAllies === 2 and disablePhantoms === true.
 * - When no base policy and no greatPeople wrapper exist, only wraps when newBlockedIds is non-empty,
 *   using `Math.max(1, livingOpponents)` (never 0) so existing alliances are never dissolved.
 */
export function mergeCivilizationAlliancePolicy(
  basePolicy: CivilizationPlanningPolicy | undefined,
  newBlockedIds: readonly number[],
  livingOpponents: number,
  hasGreatPeople: boolean,
  hasEra: boolean,
  aggressiveRound1Ban: boolean,
): { policy: CivilizationPlanningPolicy | undefined; trace: AlliancePolicyTrace } {
  const sortedNew = [...new Set(newBlockedIds)].sort((a, b) => a - b);
  const baseBlocked = [...new Set(basePolicy?.blockedAllianceTargetPlayerIds ?? [])].sort((a, b) => a - b);
  const unionBlocked = [...new Set([...baseBlocked, ...sortedNew])].sort((a, b) => a - b);

  let policy: CivilizationPlanningPolicy | undefined;
  if (hasGreatPeople) {
    policy = {
      maximumAllies: basePolicy?.maximumAllies ?? 2,
      blockedAllianceTargetPlayerIds: unionBlocked,
      ...(basePolicy?.preferredAllianceTargetPlayerIds
        ? { preferredAllianceTargetPlayerIds: basePolicy.preferredAllianceTargetPlayerIds }
        : {}),
      disablePhantoms: true,
    };
  } else if (!sortedNew.length) {
    policy = basePolicy;
  } else if (basePolicy !== undefined) {
    policy = {
      ...basePolicy,
      blockedAllianceTargetPlayerIds: unionBlocked,
    };
  } else {
    policy = {
      maximumAllies: Math.max(1, livingOpponents),
      blockedAllianceTargetPlayerIds: unionBlocked,
    };
  }

  return {
    policy,
    trace: {
      hasEraProgression: hasEra,
      hasGreatPeopleWrapper: hasGreatPeople,
      livingOpponents,
      baseMaximumAllies: basePolicy?.maximumAllies ?? null,
      mergedMaximumAllies: policy?.maximumAllies ?? null,
      baseBlockedTargetPlayerIds: baseBlocked,
      newBlockedTargetPlayerIds: sortedNew,
      mergedBlockedTargetPlayerIds: policy ? [...policy.blockedAllianceTargetPlayerIds] : [],
      aggressiveRound1Ban,
    },
  };
}

/**
 * Step 7 (A3 C3-2): evaluate whether a visible city should be spread to under v30 cap-stopping rules.
 * - First checks `viewSpreadTargetStatus(view, city)` legality.
 * - Below `FAITH_RULES.pressureCap` (150): always keep (`not-capped`).
 * - At/above cap on a foreign city: stop (`foreign-city-capped-unknown`), never reading hidden pressure.
 * - At/above cap on an own city: verify `ownCityForeignPressure` row completeness; if missing row or
 *   current foreign faith has no positive pressure entry, skip (`insufficient-data`). Otherwise mirror
 *   `settleCity` tie rules: keep only when current faith is not in the highest group, max >= convertAt,
 *   and viewer is the minimum founderId in the highest group (`can-convert-now`).
 */
export function evaluateSpreadTargetV30(
  view: PlayerView,
  city: { id: number; ownerId: number | null; position: Hex },
): CitySpreadTrace {
  const faith = view.expansion?.faith;
  const civ = view.expansion?.civilization;
  const viewStatus = viewSpreadTargetStatus(view, city);
  const ownPressure = faith?.ownPressure[city.id] ?? 0;
  const currentFaithFounderId = faith?.cityFaith[city.id] ?? null;
  const isOwnCity = city.ownerId === view.playerId;
  const offeringPoints = civ?.player.offeringPoints ?? 0;
  const offeringCap = viewOfferingCap(view);

  const hasForeignPressureRow = isOwnCity
    ? Boolean(faith?.ownCityForeignPressure !== undefined && Object.hasOwn(faith.ownCityForeignPressure, city.id))
    : null;
  const foreignEntries = isOwnCity && hasForeignPressureRow
    ? (faith!.ownCityForeignPressure![city.id] ?? [])
      .filter(entry => entry.founderId !== view.playerId && entry.pressure > 0)
      .map(entry => ({ founderId: entry.founderId, pressure: entry.pressure }))
      .sort((a, b) => b.pressure - a.pressure || a.founderId - b.founderId)
    : null;

  let maxKnownPressure = ownPressure;
  if (foreignEntries) {
    for (const entry of foreignEntries) if (entry.pressure > maxKnownPressure) maxKnownPressure = entry.pressure;
  }

  let eligible = false;
  let reason: CitySpreadReason;

  if (!viewStatus.ok) {
    reason = 'view-status-not-ok';
  } else if (ownPressure < FAITH_RULES.pressureCap) {
    eligible = true;
    reason = 'not-capped';
  } else if (!isOwnCity) {
    reason = 'foreign-city-capped-unknown';
  } else if (!hasForeignPressureRow || foreignEntries === null) {
    reason = 'insufficient-data';
  } else if (
    currentFaithFounderId !== null
    && currentFaithFounderId !== view.playerId
    && !foreignEntries.some(entry => entry.founderId === currentFaithFounderId)
  ) {
    reason = 'insufficient-data';
  } else {
    const contenders: { founderId: number; pressure: number }[] = [
      { founderId: view.playerId, pressure: ownPressure },
      ...foreignEntries,
    ];
    const highest = Math.max(...contenders.map(item => item.pressure));
    const topGroup = contenders.filter(item => item.pressure === highest);
    const currentInTop = currentFaithFounderId !== null && topGroup.some(item => item.founderId === currentFaithFounderId);
    if (currentInTop) {
      reason = 'current-faith-tied';
    } else if (
      highest >= FAITH_RULES.convertAt
      && ownPressure === highest
      && Math.min(...topGroup.map(item => item.founderId)) === view.playerId
    ) {
      eligible = true;
      reason = 'can-convert-now';
    } else {
      reason = 'other-founder-wins-tie';
    }
  }

  return {
    stage: 'faith',
    cityId: city.id,
    isOwnCity,
    ownerId: city.ownerId,
    currentFaithFounderId,
    viewStatus,
    ownPressure,
    pressureCap: FAITH_RULES.pressureCap,
    hasForeignPressureRow,
    foreignEntries,
    maxKnownPressure,
    offeringPoints,
    offeringCap,
    eligible,
    selected: false,
    reason,
  };
}

/**
 * Step 5 (A4 C4-2 Route B ONLY): evaluate legacy war eligibility `L` for every living opponent and
 * promote >= 85% legacy-eligible targets ahead of Step 6–8 without lowering any military strength
 * threshold or adding Route A candidates.
 */
export function evaluateUrgentWarRouteB(
  view: PlayerView,
  ai: AiThresholds,
  threats: Record<number, OpponentThreatTrace>,
): {
  action: Extract<Command['action'], { type: 'DeclareWar' }> | null;
  wars: Record<number, UrgentWarTraceEntry>;
} {
  const wars: Record<number, UrgentWarTraceEntry> = {};
  if (!isV30(view) || !view.expansion) return { action: null, wars };

  const actorId = view.playerId;
  const personality = view.economy.player.personality;
  const strategy = AI_STRATEGIES[personality];
  const declaration = strategy.declareWar;
  const ownUnits = view.units.filter(unit => unit.ownerId === actorId);
  const ownCombatCount = ownUnits.filter(unit => unit.kind === 'pokemon').length;
  const known = knownCities(view);
  const civRelations = view.expansion.civilization?.relations ?? [];

  let personalityPrereqOk: boolean;
  let strengthMultiplier: number;
  let strengthConfigKey: UrgentWarTraceEntry['strengthConfigKey'];
  let borderDistanceLimit: number;
  let borderDistanceConfigKey: UrgentWarTraceEntry['borderDistanceConfigKey'];

  if (declaration !== null) {
    personalityPrereqOk = declaration.enabled === null || Boolean(ai[declaration.enabled]);
    strengthConfigKey = declaration.strength;
    strengthMultiplier = ai[declaration.strength];
    borderDistanceConfigKey = declaration.borderDistance;
    borderDistanceLimit = ai[declaration.borderDistance];
  } else {
    // Expansion personality (`declaration === null`): requires era progression; `expansionMaySiege` does NOT gate DeclareWar.
    personalityPrereqOk = hasEraProgression(view) && personality === 'expansion';
    strengthConfigKey = 'expansionSiegeStrength';
    strengthMultiplier = ai.expansionSiegeStrength;
    borderDistanceConfigKey = 'expansionBorderDistance';
    borderDistanceLimit = ai.expansionBorderDistance;
  }

  const livingOpponents = view.civilizations
    .filter(civ => civ.id !== actorId && !civ.eliminated)
    .map(civ => civ.id)
    .sort((a, b) => a - b);

  const urgentCandidates: UrgentWarTraceEntry[] = [];

  for (const enemy of livingOpponents) {
    const pair = relationFor(view.diplomacy, actorId, enemy);
    const baseStatus: UrgentWarTraceEntry['baseStatus'] = pair ? pair.status : 'missing';
    const peaceProposalPending = pair?.proposal?.recipientId === actorId;
    const peaceCooldownUntilRound = pair ? pair.cooldownUntilRound : null;
    const peaceCooldownReady = pair !== undefined && view.round >= pair.cooldownUntilRound;

    const civRel = civRelations.find(rel => rel.targetPlayerId === enemy);
    const civRelationPresent = civRel !== undefined;
    const civAtPeace = civRel !== undefined ? civRel.atPeace : null;
    const civTargetEliminated = civRel !== undefined ? civRel.targetEliminated : null;
    const allied = civRelations.some(rel => rel.targetPlayerId === enemy && rel.allianceSinceRound !== null);
    const civRelationConsistent = civRelationPresent && civAtPeace === true && civTargetEliminated === false && !allied;

    const knownEnemyCombatCount = visibleOrRememberedCombatCount(view, enemy);
    const enemyCities = known.filter(city => city.ownerId === enemy);
    let nearestKnownCityDistance: number | null = null;
    if (ownUnits.length > 0 && enemyCities.length > 0) {
      for (const city of enemyCities) {
        for (const unit of ownUnits) {
          const d = hexDistance(unit.position, city.position, view.map);
          if (nearestKnownCityDistance === null || d < nearestKnownCityDistance) nearestKnownCityDistance = d;
        }
      }
    }

    const strengthOk = ownCombatCount * 1000 >= strengthMultiplier * knownEnemyCombatCount;
    const distanceOk = nearestKnownCityDistance !== null && nearestKnownCityDistance <= borderDistanceLimit;
    const baseLegalityOk = pair !== undefined
      && !peaceProposalPending
      && pair.status === 'peace'
      && !allied
      && peaceCooldownReady;
    const stepAction = baseLegalityOk ? warStep(view, enemy) : null;
    const stepIsDeclare = stepAction?.type === 'DeclareWar';

    // Exact match to legacy Step 8 `plan.ts:304-319` eligibility L:
    const legacyEligible = baseLegalityOk
      && personalityPrereqOk
      && strengthOk
      && distanceOk
      && stepAction !== null;

    const threat = threats[enemy];
    const maxThreatPercent = threat?.maxPercent ?? null;
    const atUrgent85 = Boolean(threat?.atUrgent85);
    const legalityOk = baseLegalityOk && civRelationConsistent && stepIsDeclare;

    // Route B ONLY: urgentEligible requires atUrgent85 AND legacyEligible AND consistent civ relation + DeclareWar.
    const urgentEligible = atUrgent85 && legacyEligible && civRelationConsistent && stepIsDeclare;

    let reason: UrgentWarSkipReason;
    if (!atUrgent85) {
      reason = 'below-85-threshold';
    } else if (!pair) {
      reason = 'missing-base-diplomacy';
    } else if (peaceProposalPending) {
      reason = 'peace-proposal-pending';
    } else if (pair.status !== 'peace') {
      reason = 'not-at-peace';
    } else if (allied) {
      reason = 'allied';
    } else if (!peaceCooldownReady) {
      reason = 'peace-cooldown';
    } else if (!civRelationConsistent) {
      reason = 'incomplete-civ-relation';
    } else if (!personalityPrereqOk) {
      reason = 'personality-prereq-unmet';
    } else if (!strengthOk) {
      reason = 'insufficient-strength';
    } else if (nearestKnownCityDistance === null) {
      reason = 'no-known-enemy-city-or-own-unit';
    } else if (!distanceOk) {
      reason = 'border-distance-exceeded';
    } else if (!stepIsDeclare) {
      reason = 'war-step-not-declare';
    } else {
      reason = 'eligible';
    }

    const entry: UrgentWarTraceEntry = {
      targetPlayerId: enemy,
      baseStatus,
      civRelationPresent,
      civAtPeace,
      civTargetEliminated,
      allied,
      peaceCooldownUntilRound,
      peaceCooldownReady,
      peaceProposalPending,
      legalityOk,
      ownCombatCount,
      knownEnemyCombatCount,
      nearestKnownCityDistance,
      personalityPrereqOk,
      strengthMultiplier,
      strengthConfigKey,
      borderDistanceLimit,
      borderDistanceConfigKey,
      strengthOk,
      distanceOk,
      legacyEligible,
      addedOnlyByRouteA: false,
      maxThreatPercent,
      atUrgent85,
      urgentEligible,
      selected: false,
      reason,
      rank: null,
    };
    wars[enemy] = entry;
    if (urgentEligible) urgentCandidates.push(entry);
  }

  if (!urgentCandidates.length) return { action: null, wars };

  urgentCandidates.sort((a, b) =>
    (b.maxThreatPercent ?? -1) - (a.maxThreatPercent ?? -1)
    || a.targetPlayerId - b.targetPlayerId,
  );
  urgentCandidates.forEach((candidate, index) => {
    candidate.rank = index + 1;
  });

  const chosen = urgentCandidates[0]!;
  chosen.selected = true;
  return {
    action: { type: 'DeclareWar', targetPlayerId: chosen.targetPlayerId },
    wars,
  };
}

export function extractActionTargetId(action: Command['action']): number | string | null {
  if ('cityId' in action && typeof action.cityId === 'number') return action.cityId;
  if ('targetPlayerId' in action && typeof action.targetPlayerId === 'number') return action.targetPlayerId;
  if ('defenderId' in action && typeof action.defenderId === 'number') return action.defenderId;
  if ('siteId' in action && typeof action.siteId === 'string') return action.siteId;
  if ('targetUnitId' in action && typeof action.targetUnitId === 'number') return action.targetUnitId;
  if ('unitId' in action && typeof action.unitId === 'number') return action.unitId;
  if ('target' in action && action.target && typeof action.target === 'object' && 'id' in action.target) return action.target.id;
  return null;
}

export function civilizationActionSource(action: Command['action']): PlanSelectedSource {
  switch (action.type) {
    case 'EstablishSanctuary':
    case 'ChallengeGuardian':
      return 'civilization-sanctuary';
    case 'MakeOffering':
      return 'civilization-offering';
    case 'SummonPhantom':
    case 'ActivatePhantom':
      return 'civilization-phantom';
    case 'DissolveAlliance':
    case 'BetrayAlliance':
      return 'civilization-relation-dissolve';
    case 'RespondAlliance':
      return 'civilization-relation-respond-alliance';
    case 'ProposeAlliance':
      return 'civilization-relation-propose-alliance';
    case 'RespondTrade':
      return 'civilization-relation-respond-trade';
    case 'ProposeTrade':
      return 'civilization-relation-propose-trade';
    default:
      return 'legacy-pool-action';
  }
}

export function legacyPoolActionSource(action: Command['action']): PlanSelectedSource {
  switch (action.type) {
    case 'RespondPeace':
      return 'legacy-respond-peace';
    case 'MakePeace':
      return 'legacy-make-peace';
    case 'DeclareWar':
      return 'legacy-declare-war';
    case 'Denounce':
      return 'legacy-denounce';
    case 'EndTurn':
      return 'legacy-end-turn';
    default:
      return 'legacy-pool-action';
  }
}

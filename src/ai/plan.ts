import { candyGold, classTrainingBlocker, viewBadges } from '../core/unit-classes.ts';
import { usesBuilders } from '../core/improvements.ts';
import { pickBuilderEscort, pickEscort, traderPlan, wantsTrader } from './network-plan.ts';
import { viewPillage } from '../core/pillage.ts';
import { ROAD_RULES } from '../core/roads.ts';
import { DISASTER_AI, dangerTiles, siteDisasterBonus } from './disaster-plan.ts';
import { itemBallTargets, legendTraceTargets, planLegendWonder } from './legend-plan.ts';
import { LEGEND_WONDERS } from '../content/legend-wonders.ts';
import { classTrainingBonus, nemesisTrainingBonus, rosterEvolution, typeCounterBonus } from './roster-plan.ts';
import { districtCandidates } from './district-plan.ts';
import { planCivilizationAction } from '../core/civilization-systems.ts';
import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { planWorldAction } from '../core/world-systems.ts';
import { WORLD_DEFINITIONS } from '../content/world-systems.ts';
import { planLeaderAction } from '../core/leader-systems.ts';
import type { Command, MapUnit, PlayerView, ProductionItem } from '../core/model.ts';
import { hexDistance, hexToIndex, indexToHex } from '../core/hex.ts';
import { workRadius } from '../core/city.ts';
import { sightFrom } from '../core/vision-query.ts';
import { usesV28 } from '../core/v28.ts';
import { shouldFortify } from './stance-plan.ts';
import { GAME_CONTENT, unitDefinition, contentForView } from '../content/units.ts';
import type { BallId, BuildingId, TechId } from '../content/economy.ts';
import { knownCities, RULE_QUERIES } from './query.ts';
import type { RuleQueries } from './query.ts';

import { rejectedCitySite } from './memory.ts';
import type { RejectedCitySite } from './memory.ts';
import { AI_THRESHOLDS } from './thresholds.ts';
import type { AiThresholds } from './thresholds.ts';

import { seekUnknownHeadquarters } from './targets.ts';
import { AI_STRATEGIES } from './strategies.ts';
import { activeViewCallToArms } from '../core/alliances.ts';
import { DIPLOMACY_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { campaignPlan, eraCivilizationPolicy, hasEraProgression, visibleOrRememberedCombatCount } from './war-plan.ts';
import { captureRoleBonus, recruitResearchBonus, roleTrainingBonus, treeResearchBenefit } from './role-plan.ts';
import { trainableSpeciesIds } from '../core/role-tactics.ts';
import { designatedWorkers, improvementSuggestions, wantsBuilder } from './improvement-plan.ts';
import { usesTactics } from '../core/tactics.ts';
import { planPolicyAction } from './policy-plan.ts';
import { planGovernorAction } from './governor-plan.ts';
import { planGreatPeopleAction } from './great-people-plan.ts';
import { planNestApproach } from './nest-plan.ts';
import { preferredAllies, warStep, wearyOfWar } from './grievance-plan.ts';
import { planEssenceAction, siteEssenceBonus } from './essence-plan.ts';
import { planEraAbilityAction } from './era-ability-plan.ts';
import { planPromotionAction } from './promotion-plan.ts';
import { planBondAction, threatenedCityIds } from './bond-plan.ts';
import { planRareBerryAction, siteRareBerryBonus } from './rare-berry-plan.ts';
import { planContestAction } from './contest-plan.ts';
import { planFaithAction, planFaithActionWithTrace } from './faith-plan.ts';
import {
  civilizationActionSource,
  createEmptyPlanTrace,
  deriveConsistentCivilizationView,
  evaluateRound1Restriction,
  evaluateUrgentWarRouteB,
  evaluateVictoryThreats,
  extractActionTargetId,
  legacyPoolActionSource,
  mergeCivilizationAlliancePolicy,
  planBlockedAllianceRejectAction,
  planPurifyAction,
} from './faith-diplomacy-plan.ts';
import type { OpponentThreatTrace, PlanSelectedSource, PlanStageKey, PlanTrace, Round1RestrictionTrace } from './faith-diplomacy-plan.ts';
import { planDedicationAction } from './dedication-plan.ts';
import { gymMoveTargets, planGymAction } from './gym-plan.ts';
import { ownRivalHunters, rivalAttackBonus, rivalResponseTeam, rivalThreatenedCityIds, rivalTrainingBonus } from './rival-plan.ts';
import { viewIsRivalUnit } from '../core/rivals.ts';
import { planGoldSinkAction } from './gold-sink-plan.ts';
import { contestMoveTargets, planContestSeasonAction } from './contest-season-plan.ts';
import { legendRaceSwitch } from './legend-race-plan.ts';
import { escortedSettler, stackEscorts } from './escort-plan.ts';
import type { StackEscort } from './escort-plan.ts';
import { planRivalDuel } from './rival-duel-plan.ts';
import { raidAttackBonus, raidMoveTargets } from './raid-plan.ts';
import { maxRaidAttackScore, planMaxRaidAction } from './max-raid-plan.ts';
import { cityProjectCandidates } from './project-plan.ts';
import { exhaustAttackBonus } from './encounter-plan.ts';
import { isExhausted, viewFirstBallUsed } from '../core/wild-encounters.ts';
import { researchCaptureScore } from './research-plan.ts';
import { avoidingTravelField, embarkResearchBonus, isBoarding, moverOf, nearestTravel, safeToBoard, travelCloser, travelCostAt, travelDistance, walkerTravel } from './travel.ts';
import {
  activeNestHazardTiles,
  allowsCaptureThrow,
  capitalWildClearTeam,
  capitalWildTargets,
  nearestNestDistance,
  pathMinNestDistance,
  pendingBlocksProduction,
  qualifiesForCaptureBallV30,
  settlerNestEvacuationTier,
  visibleActiveNests,
  W5_AI_V30,
} from './w5-batch1.ts';
import { deploymentTileExists, waterAccess } from '../core/movement.ts';
import { wanderersFor } from '../content/roster.ts';
import { featureVision, isEmbarked } from '../core/terrain.ts';
import type { Goal } from './strategies.ts';
type Candidate = { action: Command['action']; goal: Goal; benefit: number; ownId: number; targetId: number };
export const CANDIDATE_BUDGET = 256; // 32 representatives for each of eight goals, never a time budget.
export function knownCombatCount(view: PlayerView, ownerId: number): number {
  const known = new Map(Object.entries(view.knowledge.lastKnownUnits).map(([id, unit]) => [Number(id), unit]));
  for (const unit of view.units) known.set(unit.id, { ...unit, lastSeenRound: view.round });
  return [...known.values()].filter(unit => unit.ownerId === ownerId && unit.kind === 'pokemon').length;
}
export function canCaptureByPersonality(view: PlayerView, target: MapUnit, query: RuleQueries = RULE_QUERIES): boolean {
  if (target.kind !== 'pokemon' || target.ownerId !== null || viewIsRivalUnit(view, target.id)) return false;
  const strategy = AI_STRATEGIES[view.economy.player.personality], ai = query.ai ?? AI_THRESHOLDS;
  const content = query.content === GAME_CONTENT ? contentForView(view) : query.content;
  // v27 ② (pace-v27 §3.3, §13.4): an exhausted target is low enough for every personality; the certain first ball takes any wild Pokémon anywhere.
  const firstBall = !viewFirstBallUsed(view);
  if (firstBall) return true;
  if (strategy.captureHpPercent !== null && !isExhausted(target, view.round) && target.hp * 100 >= content.species[target.speciesId].maxHp * ai[strategy.captureHpPercent]) return false;
  if (strategy.captureTerritoryOnly !== null && ai[strategy.captureTerritoryOnly]) {
    const tile = hexToIndex(target.position, view.map);
    return tile !== null && (view.territoryOwnerIds[tile]?.includes(view.playerId) ?? false);
  }
  return true;
}
/**
 * Whether a city may queue a settler now. Normally one settler at a time (queued, pending or on the map). `openingSites` (v24 AI only):
 * the number of known city sites; during the opening (fewer than 3 cities) settlers overlap — cities + settlers stay under 3 and every
 * settler has a known site of its own — so the third city's settler is built while the second one is still walking.
 */
export function canProduceSettler(view: PlayerView, ai: AiThresholds = AI_THRESHOLDS, opening = false, openingSites: number | null = null): boolean {
  const player = view.economy.player, cities = view.economy.cities;
  const queuedCount = cities.reduce((sum, city) => sum + [...city.queue, ...city.pendingDeployments].filter(order => order.item.kind === 'logistics' && order.item.defId === 'settler').length, 0);
  const fieldCount = view.units.filter(unit => unit.ownerId === view.playerId && unit.kind === 'logistics' && unit.role === 'settler').length;
  if (openingSites !== null && opening && cities.length < 3 && queuedCount + fieldCount > 0) return cities.length + queuedCount + fieldCount < 3 && openingSites > queuedCount + fieldCount;
  if (queuedCount || fieldCount) return false;
  const strategy = AI_STRATEGIES[player.personality];
  // v21 opening: every personality expands to 3 cities first.
  if (opening && cities.length < 3) return true;
  if (strategy.settlerMinCities !== null && cities.length < ai[strategy.settlerMinCities]) return false;
  if (strategy.settlerPeaceOnly && view.diplomacy.some(pair => (pair.a === view.playerId || pair.b === view.playerId) && pair.status === 'war')) return false;
  return strategy.settlerInterval === null || view.round - player.lastSettlerProducedRound >= ai[strategy.settlerInterval];
}
export function canSiege(view: PlayerView, ownerId: number | null, ai: AiThresholds = AI_THRESHOLDS): boolean {
  const own = view.units.filter(unit => unit.ownerId === view.playerId && unit.kind === 'pokemon').length;
  const siege = AI_STRATEGIES[view.economy.player.personality].siege;
  if (siege.kind === 'minimum') return own >= ai[siege.units];
  if (ownerId === null) return false;
  if (siege.kind === 'border') return ai[siege.enabled]
    && view.diplomacy.some(pair => pair.status === 'war' && ((pair.a === view.playerId && pair.b === ownerId) || (pair.b === view.playerId && pair.a === ownerId)))
    && own * 1000 >= ai[siege.strength] * knownCombatCount(view, ownerId)
    && knownCities(view).some(city => city.ownerId === ownerId && view.units.some(unit => unit.ownerId === view.playerId
      && hexDistance(unit.position, city.position, view.map) <= ai[siege.distance]));
  const pair = view.diplomacy.find(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId)
    && (pair.declaredBy === ownerId || (ai[siege.allowOffensiveWar] && (pair.a === ownerId || pair.b === ownerId))));
  return !!pair && own * 1000 >= ai[siege.strength] * knownCombatCount(view, ownerId);
}
// Shared observation-only eligibility for known HQ pursuit and the optional search fallback.
export function siegeObjectives(view: PlayerView, ai: AiThresholds = AI_THRESHOLDS) {
  const strategy = AI_STRATEGIES[view.economy.player.personality];
  const enemies = view.diplomacy.filter(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId))
    .map(pair => pair.a === view.playerId ? pair.b : pair.a);
  const hqs = knownCities(view).filter(city => city.ownerId !== null && enemies.includes(city.ownerId)
    && city.headquartersOf === city.ownerId && canSiege(view, city.ownerId, ai));
  const searching = !hqs.length && strategy.seekUnknownHq !== null && ai[strategy.seekUnknownHq]
    && (strategy.siege.kind === 'minimum' ? canSiege(view, null, ai) : enemies.some(enemy => canSiege(view, enemy, ai)));
  return { hqs, searching };
}
/** v28 §1-E: alliance targets at war with a civilization we hold a strong grievance against come first (no change without any). */
function withPreferredAllies<P extends { maximumAllies: number; blockedAllianceTargetPlayerIds: readonly number[] }>(policy: P | undefined, preferred: readonly number[]): P | undefined {
  return policy && preferred.length ? { ...policy, preferredAllianceTargetPlayerIds: preferred } : policy;
}
/** W6 (v30+): view-only decision for any active pending defensive call-to-arms addressed to `view.playerId`. */
function planCallToArmsAction(view: PlayerView, ai: AiThresholds): Command['action'] | null {
  if (!isV30(view)) return null;
  const req = activeViewCallToArms(view)[0];
  if (!req) return null;

  const ownCombat = visibleOrRememberedCombatCount(view, view.playerId);
  const aggressorCombat = visibleOrRememberedCombatCount(view, req.aggressorId);
  const personality = view.economy.player.personality;
  const minRatio = personality === 'aggressive' ? ai.callToArmsAggressiveJoinRatio : ai.callToArmsJoinRatio;
  const strongEnough = ownCombat * 1000 >= aggressorCombat * minRatio;
  const defenderRel = view.expansion?.civilization.relations.find(rel => rel.targetPlayerId === req.defenderId);
  const trustOk = (defenderRel?.trust ?? 0) >= ai.callToArmsMinTrust;
  const champ = view.expansion?.civilization.championship;
  const leagueSoon = champ !== undefined && !champ.victory && champ.nextRound >= view.round
    && champ.nextRound - view.round <= ai.callToArmsConservativeLeagueWindow;
  const blockedByLeague = personality === 'conservative' && leagueSoon;
  return { type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: strongEnough && trustOk && !blockedByLeague };
}
export type { PlanTrace } from './faith-diplomacy-plan.ts';

function runPlan(view: PlayerView, query: RuleQueries, memory: readonly RejectedCitySite[], trace: PlanTrace | null): Command {
  const actorId = view.playerId, player = view.economy.player, content = query.content === GAME_CONTENT ? contentForView(view) : query.content, ai = query.ai ?? AI_THRESHOLDS;
  const strategy = AI_STRATEGIES[player.personality], declaration = strategy.declareWar;
  const v30 = isV30(view);
  const citySite = (position: MapUnit['position']) => !rejectedCitySite(memory, view, position) && query.citySite(view, position, content);
  const result = (action: Command['action']): Command => ({ actorId, expectedSeq: view.commandSeq, action });
  const pick = (stage: PlanStageKey, source: PlanSelectedSource, action: Command['action'], goal?: Goal): Command => {
    if (trace) {
      trace.stages[stage] = 'selected';
      trace.selected = { stage, source, action, targetId: extractActionTargetId(action), ...(goal !== undefined ? { goal } : {}) };
    }
    return result(action);
  };
  const checkedNone = (stage: PlanStageKey) => {
    if (trace) trace.stages[stage] = 'checked-none';
  };

  if (view.outcome || view.activePlayerId !== actorId || player.eliminated) return pick('entryGuard', 'entry-guard', { type: 'EndTurn' });
  checkedNone('entryGuard');

  // v22: a pending era dedication is chosen before anything else (never left open at the end of the turn).
  const dedicationAction = planDedicationAction(view);
  if (dedicationAction) return pick('dedication', 'dedication', dedicationAction);
  checkedNone('dedication');

  // W6 (v30+): answer any pending defensive call-to-arms first so all later decisions see the updated war/alliance state.
  const callToArmsAction = planCallToArmsAction(view, ai);
  if (callToArmsAction) return pick('callToArms', 'call-to-arms', callToArmsAction);
  checkedNone('callToArms');

  const promotionAction = planPromotionAction(view, content);
  if (promotionAction) return pick('promotion', 'promotion', promotionAction);
  checkedNone('promotion');

  // W5 second batch (v30+): Steps 3–5 (A3 purify, A4 blocked alliance reject, A4 Route B urgent war).
  // Recomputed from PlayerView on every command; skipped cleanly before v30 or when expansion is absent.
  let v30Threats: Record<number, OpponentThreatTrace> | null = null;
  let v30Round1: Round1RestrictionTrace | null = null;
  if (v30 && view.expansion) {
    v30Threats = evaluateVictoryThreats(view);
    v30Round1 = evaluateRound1Restriction(view);
    if (trace) {
      trace.threats = v30Threats;
      trace.round1Restriction = v30Round1;
    }

    if (view.expansion.faith) {
      const purify = planPurifyAction(view, v30Threats);
      if (trace) {
        for (const [cityIdText, purifyTrace] of Object.entries(purify.cities)) {
          const cid = Number(cityIdText);
          trace.cities[cid] = { ...trace.cities[cid], purify: purifyTrace };
        }
      }
      if (purify.action) {
        return pick('v30Purify', purify.priorityKind === 'faith-priority' ? 'v30-purify-faith-priority' : 'v30-purify-normal', purify.action);
      }
      checkedNone('v30Purify');
    }

    if (view.expansion.civilization) {
      const reject = planBlockedAllianceRejectAction(view, v30Threats, v30Round1);
      if (trace) trace.allianceRejects = reject.rejects;
      if (reject.action && reject.source) {
        return pick('v30AllianceReject', reject.source, reject.action);
      }
      checkedNone('v30AllianceReject');
    }

    const urgentWar = evaluateUrgentWarRouteB(view, ai, v30Threats);
    if (trace) trace.wars = urgentWar.wars;
    if (urgentWar.action) {
      return pick('v30UrgentWar', 'v30-urgent-war-legacy-promoted', urgentWar.action);
    }
    checkedNone('v30UrgentWar');
  }

  const policyAction = planPolicyAction(view);
  if (policyAction) return pick('policy', 'policy', policyAction);
  checkedNone('policy');

  const governorAction = planGovernorAction(view); // v28 §1-D (null otherwise)
  if (governorAction) return pick('governor', 'governor', governorAction);
  checkedNone('governor');

  const greatPersonAction = planGreatPeopleAction(view); // v28 phase 4 (null otherwise)
  if (greatPersonAction) return pick('greatPeople', 'great-people', greatPersonAction);
  checkedNone('greatPeople');

  const essenceAction = planEssenceAction(view, content);
  if (essenceAction) return pick('essence', 'essence', essenceAction);
  checkedNone('essence');

  const eraAction = planEraAbilityAction(view, content);
  if (eraAction) return pick('eraAbility', 'era-ability', eraAction);
  checkedNone('eraAbility');

  const bondAction = planBondAction(view);
  if (bondAction) return pick('bond', 'bond', bondAction);
  checkedNone('bond');

  const berryAction = planRareBerryAction(view);
  if (berryAction) return pick('rareBerry', 'rare-berry', berryAction);
  checkedNone('rareBerry');

  const contestAction = planContestAction(view);
  if (contestAction) return pick('contest', 'contest', contestAction);
  checkedNone('contest');

  // v26 D: contest seasons and gold sinks (null before v26).
  const seasonAction = planContestSeasonAction(view, content);
  if (seasonAction) return pick('contestSeason', 'contest-season', seasonAction);
  checkedNone('contestSeason');

  const goldSinkAction = planGoldSinkAction(view, content);
  if (goldSinkAction) return pick('goldSink', 'gold-sink', goldSinkAction);
  checkedNone('goldSink');

  // v27 ⑤: the den Dynamax (null before v27).
  const maxRaidAction = planMaxRaidAction(view, content);
  if (maxRaidAction) return pick('maxRaid', 'max-raid', maxRaidAction);
  checkedNone('maxRaid');

  const raceAction = legendRaceSwitch(view);
  if (raceAction) return pick('legendRace', 'legend-race', raceAction);
  checkedNone('legendRace');

  if (trace) {
    const faithOutcome = planFaithActionWithTrace(view);
    for (const [cityIdText, spreadTrace] of Object.entries(faithOutcome.spreads)) {
      const cid = Number(cityIdText);
      trace.cities[cid] = { ...trace.cities[cid], spread: spreadTrace };
    }
    if (faithOutcome.action && faithOutcome.source) return pick('faith', faithOutcome.source, faithOutcome.action);
  } else {
    const faithAction = planFaithAction(view);
    if (faithAction) return result(faithAction);
  }
  checkedNone('faith');

  // v24 C: a rival's warned / attacked cities count as threatened too.
  // Rivals never strike logistics units or take a city, so their threat only moves garrisons and pauses wonders;
  // the training-ground rush and the builder pause stay for bond threats (else the opening settler waits).
  const bondThreatened = new Set(threatenedCityIds(view));
  const threatened = new Set([...bondThreatened, ...rivalThreatenedCityIds(view)]);
  const leaderAction = planLeaderAction(view, content);
  if (leaderAction) return pick('leader', 'leader', leaderAction);
  checkedNone('leader');

  const worldAction = planWorldAction(view, { base: content, world: WORLD_DEFINITIONS });
  if (worldAction) return pick('world', 'world', worldAction);
  checkedNone('world');

  const visible = new Set(view.visibleTileIds);
  const civView = deriveConsistentCivilizationView(view);
  const baseCivPolicy = withPreferredAllies(eraCivilizationPolicy(view), preferredAllies(view));
  const newBlockedAllianceIds = v30Threats !== null && v30Round1 !== null
    ? Object.values(v30Threats)
      .filter(entry => entry.allianceBlockedByThreat || v30Round1!.active)
      .map(entry => entry.playerId)
    : [];
  const livingOpponents = view.civilizations.filter(civ => civ.id !== actorId && !civ.eliminated).length;
  const mergedPolicy = mergeCivilizationAlliancePolicy(
    baseCivPolicy,
    newBlockedAllianceIds,
    livingOpponents,
    Boolean(view.expansion?.greatPeople),
    hasEraProgression(view),
    Boolean(v30Round1?.active),
  );
  if (trace && civView) trace.alliancePolicy = mergedPolicy.trace;
  const civilizationAction = civView
    ? planCivilizationAction(civView, { ...CIVILIZATION_CONTENT, world: content }, mergedPolicy.policy, view.map)
    : null;
  if (civilizationAction) return pick('civilization', civilizationActionSource(civilizationAction), civilizationAction);
  checkedNone('civilization');

  // v26 P3: a rival duel (null before v26).
  const duelAction = planRivalDuel(view, content);
  if (duelAction) return pick('rivalDuel', 'rival-duel', duelAction);
  checkedNone('rivalDuel');

  // v24 B: gym circuit and Elite Four challenges (null before v24).
  const gymAction = planGymAction(view, content);
  if (gymAction) return pick('gym', 'gym', gymAction);
  checkedNone('gym');
  const units = view.units.filter(unit => unit.ownerId === actorId).sort((a, b) => a.id - b.id);
  const combat = units.filter(unit => unit.kind === 'pokemon');
  const cities = [...view.economy.cities].sort((a, b) => a.id - b.id), known = knownCities(view);
  // Send a small team using only currently visible sanctuary information.
  const sanctuary = civView?.sanctuaries
    .filter(site => site.ownerId === null || (site.ownerId === actorId && !site.guardianDefeated))
    .sort((a, b) => Number(a.ownerId !== null) - Number(b.ownerId !== null)
      || Math.min(...combat.map(unit => hexDistance(unit.position, a.position, view.map)))
        - Math.min(...combat.map(unit => hexDistance(unit.position, b.position, view.map))) || a.id.localeCompare(b.id))[0];
  const sanctuaryTeam = sanctuary ? [...combat].sort((a, b) => hexDistance(a.position, sanctuary.position, view.map)
    - hexDistance(b.position, sanctuary.position, view.map) || a.id - b.id).slice(0, 3).map(unit => unit.id) : [];
  const eraCampaign = campaignPlan(view), campaignActive = eraCampaign !== null;
  const objectives = siegeObjectives(view, ai), preparingSiege = objectives.hqs.length > 0 || objectives.searching || campaignActive;
  const captureRadius = strategy.capturePriorityRadius === null ? null : ai[strategy.capturePriorityRadius];
  const captureBonus = (target: MapUnit) => captureRadius !== null
    && cities.some(city => hexDistance(city.position, target.position, view.map) <= captureRadius) ? strategy.capturePriorityBonus : 0;
  const siegeCaptureBonus = (target: MapUnit) => preparingSiege && strategy.siegeCaptureBonus !== null
    && target.kind === 'pokemon' && content.species[target.speciesId].role === 'siege' && captureRadius !== null
    && cities.some(city => hexDistance(city.position, target.position, view.map) <= captureRadius) ? ai[strategy.siegeCaptureBonus] : 0;
  const candidates = new Map<Goal, Candidate[]>();
  const unitsWithOffers = new Set<number>();
  let currentPlanningUnitId = 0;
  const stable = (a: Candidate, b: Candidate) => (a.action.type < b.action.type ? -1 : a.action.type > b.action.type ? 1 : 0)
    || a.ownId - b.ownId || a.targetId - b.targetId;
  function add(action: Command['action'], goal: Goal, benefit = 0, ownId = 0, targetId = 0) {
    if (currentPlanningUnitId !== 0 && ownId === currentPlanningUnitId) unitsWithOffers.add(ownId);
    const group = candidates.get(goal) ?? [];
    if (group.length >= CANDIDATE_BUDGET / 8) return;
    group.push({ action, goal, benefit, ownId, targetId });
    group.sort((a, b) => b.benefit - a.benefit || stable(a, b));
    candidates.set(goal, group);
  }
  // v30 W5 A1 only: priority insertion that cannot be silently dropped when a goal bucket already hit its 32-entry cap.
  function addPriority(action: Command['action'], goal: Goal, benefit = 0, ownId = 0, targetId = 0) {
    if (currentPlanningUnitId !== 0 && ownId === currentPlanningUnitId) unitsWithOffers.add(ownId);
    const group = candidates.get(goal) ?? [];
    group.push({ action, goal, benefit, ownId, targetId });
    group.sort((a, b) => b.benefit - a.benefit || stable(a, b));
    if (group.length > CANDIDATE_BUDGET / 8) group.length = CANDIDATE_BUDGET / 8;
    candidates.set(goal, group);
  }
  const capital = cities.find(city => city.id === player.headquartersCityId);
  const capitalWilds = capitalWildTargets(view);
  const capitalWildIds = new Set(capitalWilds.map(target => target.id));
  const capitalClearTeam = capitalWildClearTeam(view, capitalWilds, combat, content);
  const activeNests = visibleActiveNests(view);
  const nestHazards = activeNestHazardTiles(view, activeNests);
  for (const pair of view.diplomacy) {
    if (pair.a !== actorId && pair.b !== actorId) continue;
    const enemy = pair.a === actorId ? pair.b : pair.a;
    if (view.civilizations.find(civ => civ.id === enemy)?.eliminated) continue;
    const lost = pair.citiesLostSinceWar[actorId] ?? 0;
    const relationCampaign = eraCampaign?.target.ownerId === enemy ? eraCampaign : null;
    // v28 §1-E: a weary AI makes peace without having lost a city (wearyOfWar is false otherwise).
    const weary = wearyOfWar(view);
    const enemyCombat = v30 ? visibleOrRememberedCombatCount(view, enemy) : 0;
    const disadvantaged = v30 && enemyCombat > 0
      && combat.length * 1000 < enemyCombat * ai.peaceReparationsOfferRatio
      && lost >= ai.peaceReparationsOfferLostCities;
    if (pair.proposal?.recipientId === actorId) {
      let accept: boolean;
      if (v30 && pair.proposal.reparations) {
        const rep = pair.proposal.reparations;
        if (rep.payerId === actorId) {
          const maxPay = Math.floor(player.gold * ai.peaceReparationsAcceptPayGoldPercent / 100);
          accept = player.gold >= rep.gold && rep.gold <= maxPay && disadvantaged;
        } else {
          const enemyLost = pair.citiesLostSinceWar[enemy] ?? 0;
          const minGold = ai.peaceReparationsAcceptReceiveBase + ai.peaceReparationsAcceptReceivePerCity * enemyLost;
          const thirdPartyAlarm = (view.expansion?.victoryWatch ?? []).some(
            alarm => alarm.playerId !== actorId && alarm.playerId !== enemy && alarm.percent >= ai.peaceReparationsThirdPartyWatchPercent,
          );
          accept = rep.gold >= minGold || thirdPartyAlarm;
        }
      } else {
        accept = relationCampaign === null && (strategy.peaceCitiesLost === null || lost >= ai[strategy.peaceCitiesLost] || weary);
      }
      add({ type: 'RespondPeace', targetPlayerId: enemy, accept }, 'diplomacy', 1000, actorId, enemy);
    } else if (pair.status === 'war' && !pair.proposal && view.round - pair.changedAtRound >= 5
      && (pair.rejectedAtRound[actorId] === undefined || view.round - pair.rejectedAtRound[actorId] >= 5)) {
      const offerGold = v30 && disadvantaged && player.personality !== 'aggressive'
        ? Math.min(ai.peaceReparationsOfferMaxGold, Math.floor(player.gold * ai.peaceReparationsOfferGoldPercent / 100))
        : 0;
      if (v30 && offerGold >= DIPLOMACY_V30_TUNING.reparationsMinGold
        && offerGold <= DIPLOMACY_V30_TUNING.reparationsMaxGold && player.gold >= offerGold) {
        add({ type: 'MakePeace', targetPlayerId: enemy, reparations: { payerId: actorId, gold: offerGold } }, 'diplomacy', 100, actorId, enemy);
      } else if (relationCampaign === null && (strategy.peaceCitiesLost === null || lost >= ai[strategy.peaceCitiesLost] || weary)) {
        add({ type: 'MakePeace', targetPlayerId: enemy }, 'diplomacy', 100, actorId, enemy);
      }
    } else if (pair.status === 'peace' && !view.expansion?.civilization?.relations.some(relation => relation.targetPlayerId === enemy && relation.allianceSinceRound !== null) && view.round >= pair.cooldownUntilRound && declaration !== null && (declaration.enabled === null || ai[declaration.enabled])
      && combat.length * 1000 >= knownCombatCount(view, enemy) * ai[declaration.strength]
      && known.some(city => city.ownerId === enemy && units.some(unit => hexDistance(unit.position, city.position, view.map) <= ai[declaration.borderDistance]))) {
      // v28 §1-E: denounce first when the war would have no cause (always a plain declaration in v27).
      const step = warStep(view, enemy);
      if (step) add(step, 'diplomacy', 10, actorId, enemy);
    } else if (pair.status === 'peace' && !view.expansion?.civilization?.relations.some(relation => relation.targetPlayerId === enemy && relation.allianceSinceRound !== null)
      && hasEraProgression(view) && declaration === null && player.personality === 'expansion'
      && view.round >= pair.cooldownUntilRound
      && combat.length * 1000 >= ai.expansionSiegeStrength * knownCombatCount(view, enemy)
      && known.some(city => city.ownerId === enemy && units.some(unit => hexDistance(unit.position, city.position, view.map) <= ai.expansionBorderDistance))) {
      // v28 §1-E: denounce first when the war would have no cause (always a plain declaration in v27).
      const step = warStep(view, enemy);
      if (step) add(step, 'diplomacy', 10, actorId, enemy);
    }
  }
  if (player.research.techId === null) for (const [i, techId] of (Object.keys(content.techs) as TechId[]).entries()) {
    const unlocksLeaderUnit = view.expansion && player.leaderId && techId === 'training' && view.expansion.leaders.recruited === 0;
    if (query.research(player, techId, content)) add({ type: 'SetResearch', techId }, 'research', unlocksLeaderUnit ? 1000
      : treeResearchBenefit(view, techId, content) + embarkResearchBonus(view, techId, content, citySite) + recruitResearchBonus(view, techId, content), 0, i);
  }
  // Known city sites (computed once per plan; settlers and the v24 overseas checks share the list).
  let siteCache: MapUnit['position'][] | null = null;
  const allSites = () => siteCache ??= view.map.tiles.flatMap((_, index) => citySite(indexToHex(index, view.map)) ? [indexToHex(index, view.map)] : []);
  // v24 AI (expansion): during the opening the settler is the city's first choice, whatever the personality's goal order — it is queued
  // under the personality's first goal after diplomacy, in the most productive idle city, while a known site waits for it (not in a city
  // under a bond threat). Before v24 the settler keeps the 'found' goal everywhere.
  const v24Ai = Boolean(view.map.features);
  const openingRush = v24Ai && cities.length < 3;
  const openingSites = openingRush ? allSites().length : null;
  const settlerCity = openingRush && openingSites ? cities.filter(city => !city.queue.length && !pendingBlocksProduction(view, city) && !bondThreatened.has(city.id))
    .sort((a, b) => b.yields.production - a.yields.production || a.id - b.id)[0]?.id ?? null : null;
  // v15: one legendary wonder at a time, in the most productive eligible city that is not threatened.
  const { cityId: wonderCity, legendId: wonder } = planLegendWonder(view, threatened);
  const income = cities.reduce((sum, city) => sum + city.yields.gold, 0);
  const upkeep = [...units, ...view.recoveringUnits].reduce((sum, unit) => sum + unitDefinition(unit, content).upkeep, 0);
  for (const city of cities) {
    const work = [...new Set([...city.lockedTileIds, ...city.availableTileIds])].slice(0, city.population).sort((a, b) => a - b);
    if (work.length > city.workedTileIds.length) add({ type: 'AssignWork', cityId: city.id, workedTileIds: work, lockedTileIds: [...city.lockedTileIds] }, 'economy', 500, city.id);
    if (city.queue.length || pendingBlocksProduction(view, city)) continue;
    let offered = 0;
    const queue = (item: ProductionItem, goal: Goal, benefit: number, targetId = 0) => { offered++; add({ type: 'SetProductionQueue', cityId: city.id, orders: [{ item }] }, goal, benefit, city.id, targetId); };
    // v24 AI: no legendary wonder or district (long builds) before the third city, so a settler never waits behind one.
    if (wonderCity === city.id && wonder && !openingRush) queue({ kind: 'legend', defId: wonder }, 'economy', 260, LEGEND_WONDERS[wonder].dex);
    const district = openingRush ? undefined : districtCandidates(view, city.id, content)[0];
    if (district) queue({ kind: 'district', defId: district.kind, tileIndex: district.tileIndex }, 'economy', district.score, district.tileIndex);
    if (canProduceSettler(view, ai, true, openingSites)) { const escortId = pickEscort(view, content); queue({ kind: 'logistics', defId: 'settler', ...(escortId ? { escortId } : {}) }, settlerCity === city.id ? strategy.priorities.find(goal => goal !== 'diplomacy')! : 'found', cities.length < 3 ? 900 : 50); }
    // The first 工匠 early (improvements compound); later ones only after the army is fed.
    if (wantsBuilder(view) && !bondThreatened.has(city.id)) { const escortId = pickBuilderEscort(view, city.id, content); queue({ kind: 'logistics', defId: 'builder', ...(escortId ? { escortId } : {}) }, 'economy', units.some(unit => unit.kind === 'logistics' && unit.role === 'builder') ? 70 : 400); }
    if (wantsTrader(view, city.id)) { const escortId = pickEscort(view, content); queue({ kind: 'logistics', defId: 'trader', ...(escortId ? { escortId } : {}) }, 'economy', 140); }
    for (const [i, id] of (Object.keys(content.buildings) as BuildingId[]).entries()) {
      const building = content.buildings[id];
      if (building.cost === null || city.buildingIds.includes(id) || (building.requiredTech && !player.research.unlockedIds.includes(building.requiredTech))) continue;
      const y = building.yields;
      queue({ kind: 'building', defId: id }, 'economy', (y.food + y.production * 2 + y.gold * 2 + y.research * 2) * 100 - building.cost
        + (id === 'trainingGround' && bondThreatened.has(city.id) ? 1000 : 0), i);
    }
    if (!(isV30(view) && player.bankrupt) && combat.length < Math.max(4, cities.length * 2) && (income > upkeep || player.gold >= 80)) {
      const badges = viewBadges(view);
      for (const [i, id] of trainableSpeciesIds(player, view.gameplayVersion, content, view.eraProgression).entries()) {
        const species = content.species[id];
        if (species.role === 'fast' && !player.research.unlockedIds.includes('riding')) continue;
        if (classTrainingBlocker(view, player, view.eraProgression, badges, id, content)) continue;
        // v24 AI / v30 naval: never a species with no legal deployment tile next to the city (inland or lake-only for naval).
        if (v24Ai && !deploymentTileExists(view.map, city.position, { kind: 'pokemon', speciesId: id }, content, view)) continue;
        queue({ kind: 'pokemon', defId: id }, 'military', species.attack + species.defense - species.trainCost
          + (preparingSiege && species.role === 'siege' && strategy.siegeTrainingBonus !== null ? ai[strategy.siegeTrainingBonus] : 0)
          + roleTrainingBonus(view, id, content, preparingSiege) + typeCounterBonus(view, id, content) + classTrainingBonus(view, id, content) + rivalTrainingBonus(view, id, content) + nemesisTrainingBonus(view, id, content), i);
      }
    }
    // v27 ③: a city project for a city that would otherwise idle ([] before v27).
    if (!offered) for (const [i, candidate] of cityProjectCandidates(view, city.id, content).entries()) queue(candidate.item, 'economy', candidate.benefit, i);
  }
  const wild = view.units.filter(unit => unit.ownerId === null && unit.kind === 'pokemon');
  if (cities.length && wild.some(target => canCaptureByPersonality(view, target, query)
    && (!v30 || qualifiesForCaptureBallV30(view, target, 'pokeBall', query, content, combat))
    && combat.some(unit => hexDistance(unit.position, target.position, view.map) <= 2))
    && player.ballInventory.pokeBall + player.ballInventory.greatBall === 0 && player.research.unlockedIds.includes('domestication') && player.gold >= content.balls.pokeBall.goldCost) {
    add({ type: 'BuyBall', cityId: cities[0].id, ballId: 'pokeBall', quantity: 1 }, 'capture', 20, cities[0].id);
  }
  const explored = new Set(view.knowledge.exploredTileIds);
  // v24: the polar sea rows hold nothing to find; exploring them only strands units on the ice.
  const polarRow = (tile: number) => view.map.features !== undefined && (Math.floor(tile / view.map.width) < 2 || Math.floor(tile / view.map.width) >= view.map.height - 2);
  const atWar = view.diplomacy.some(pair => pair.status === 'war' && (pair.a === actorId || pair.b === actorId));
  const workers = designatedWorkers(view, content, atWar || campaignActive || preparingSiege);
  const traceTargets = legendTraceTargets(view, content), ballTargets = itemBallTargets(view), gymTargets = gymMoveTargets(view, content), rivalHunters = ownRivalHunters(view);
  // v26 D: raid dens (empty before v26).
  const raidTargets = raidMoveTargets(view), contestTargets = contestMoveTargets(view, content);
  // v24 integration fix (crowded continent): with no known site reachable over land from the capital and water access, Pokémon may board
  // to explore and stay out instead of heading home; a settler whose sites all lie across water gets the nearest Pokémon as its escort.
  const seaPlans = Boolean(view.map.features) && waterAccess(player, content) >= 1 && cities.length > 0;
  const landSettler = { kind: 'logistics', role: 'settler' } as const;
  const crowded = seaPlans && walkerTravel(view, landSettler, cities[0].position, allSites(), content) === Infinity;
  const escortTargets = new Map<number, MapUnit['position']>();
  if (seaPlans) for (const settler of units.filter(unit => unit.kind === 'logistics' && unit.role === 'settler')) {
    const overseas = isEmbarked(settler, view.map, content)
      || (allSites().length > 0 && walkerTravel(view, settler, settler.position, allSites(), content) === Infinity && nearestTravel(view, settler, settler.position, allSites()) < Infinity);
    if (!overseas) continue;
    const escort = units.filter(unit => unit.kind === 'pokemon' && !escortTargets.has(unit.id))
      .sort((a, b) => hexDistance(a.position, settler.position, view.map) - hexDistance(b.position, settler.position, view.map) || a.id - b.id)[0];
    if (escort) escortTargets.set(escort.id, settler.position);
  }
  // v24 AI: a wild Pokémon that does not wander strikes any unit next to it at the end of the round (settlers and builders are knocked out
  // at once), and enemies at war move first (within 3); logistics units never step into that reach unless they found a city there, and step out.
  const warEnemies = new Set(view.diplomacy.filter(pair => pair.status === 'war' && (pair.a === actorId || pair.b === actorId)).map(pair => pair.a === actorId ? pair.b : pair.a));
  const wanderers = wanderersFor(content);
  // v27 ②: an exhausted wild Pokémon does not strike, so civilians may pass it.
  const strikers = v24Ai ? view.units.filter(other => other.kind === 'pokemon' && (other.ownerId === null ? !wanderers.includes(other.speciesId) && !viewIsRivalUnit(view, other.id)
    && !isExhausted(other, view.round) : warEnemies.has(other.ownerId))) : [];
  const exposed = (position: MapUnit['position']) => strikers.some(other => hexDistance(other.position, position, view.map) <= (other.ownerId === null ? 1 : 3));
  const danger = dangerTiles(view); // v28 §1-C (empty otherwise)
  // v24 AI (rival chasing): a response team — favourable matchups only, at most half of the Pokémon, none from another front (an enemy
  // at war within 3), escorts and the sanctuary team stay — goes after the own rival's Pokémon, under the personality's first of
  // economy / military so capture, garrison and gym moves do not pull it away. Empty before v24.
  const rivalGoal = strategy.priorities.find(goal => goal === 'economy' || goal === 'military')!;
  const firstGoal = strategy.priorities.find(goal => goal !== 'diplomacy')!;
  const rivalTeam = rivalResponseTeam(view, content, unit => escortTargets.has(unit.id) || sanctuaryTeam.includes(unit.id)
    || view.units.some(other => other.ownerId !== null && warEnemies.has(other.ownerId) && hexDistance(other.position, unit.position, view.map) <= 3)
    || known.some(city => city.ownerId !== null && warEnemies.has(city.ownerId) && hexDistance(city.position, unit.position, view.map) <= 3));
  // v24 AI (sea safety): a land unit on the water cannot strike back, so it never steps onto a water tile next to a striking wild Pokémon,
  // within 2 of its own rival's Pokémon or within 3 of an enemy at war (landing is always allowed), and leaves such a tile when on one.
  // v26 C2 / v30 A5: settler escorts sharing the settler's tile (empty before v26).
  // v30 A1xA5: any combat unit able to legally clear a visible capital wild from its current tile is also busy for escorting,
  // even when capitalClearTeam already hit its rally responder cap.
  const canClearCapitalWildHere = (unit: MapUnit): boolean => {
    if (!v30 || capital === undefined || !capitalWilds.length || unit.kind !== 'pokemon' || unit.actionLeft !== 1) return false;
    return capitalWilds.some(target => {
      const exhaustedTarget = isExhausted(target, view.round) || !viewFirstBallUsed(view);
      let catchable = false;
      if (canCaptureByPersonality(view, target, query)) {
        for (const ballId of ['pokeBall', 'greatBall'] as BallId[]) {
          const preview = query.capture(view, unit.id, target.id, ballId, content);
          if (!preview.ok || !allowsCaptureThrow(view, target, preview.probability)) continue;
          catchable = true;
          if (exhaustedTarget) return true;
        }
      }
      if (exhaustedTarget && catchable) return false;
      const rival = rivalAttackBonus(view, target);
      if (rival === null) return false;
      const preview = query.attack(view, unit.id, { kind: 'unit', id: target.id }, content);
      return preview.ok && preview.damage.min > 0;
    });
  };
  const escortBusy = (unit: MapUnit) => escortTargets.has(unit.id) || sanctuaryTeam.includes(unit.id) || rivalTeam.has(unit.id) || capitalClearTeam.has(unit.id) || canClearCapitalWildHere(unit);
  const escortFallbackBusy = (unit: MapUnit) => escortTargets.has(unit.id) || rivalTeam.has(unit.id) || capitalClearTeam.has(unit.id) || canClearCapitalWildHere(unit);
  const stackEscort = stackEscorts(
    view,
    content,
    escortBusy,
    v30 ? escortFallbackBusy : undefined,
  );
  const foundGoalRank = strategy.priorities.indexOf('found');
  const militaryBeatsFound = strategy.priorities.indexOf('military') < foundGoalRank;
  const captureBeatsFound = strategy.priorities.indexOf('capture') < foundGoalRank;
  // v30 A5: whether a same-tile combat unit has a legal higher-priority non-move action at its current tile
  // that would consume its action instead of following the departing settler onto the destination tile.
  const escortHasCompetingAction = (escortUnit: Extract<MapUnit, { kind: 'pokemon' }>): boolean => {
    if (militaryBeatsFound) {
      const evolution = content.roster ? rosterEvolution(view, escortUnit, content) : content.species[escortUnit.speciesId].evolution;
      const needsStone = view.expansion && !content.roster && WORLD_DEFINITIONS.stoneEvolutions.some(p => p.fromSpeciesId === escortUnit.speciesId);
      const candy = evolution && escortUnit.xp < evolution.xp
        ? candyGold(view, player, view.eraProgression, content.species[escortUnit.speciesId].stage, evolution.gold)
        : null;
      if (evolution && !needsStone
        && (escortUnit.xp >= evolution.xp ? player.gold >= evolution.gold : candy !== null && player.gold >= candy + 60)
        && (!evolution.requiresTraining || player.research.unlockedIds.includes('training'))) return true;
      if (viewPillage(view, escortUnit.id)) return true;
      for (const city of view.cities) {
        if (city.ownerId !== actorId && canSiege(view, city.ownerId, ai)
          && query.attack(view, escortUnit.id, { kind: 'city', id: city.id }, content).ok) return true;
      }
    }
    for (const target of view.units) {
      if (target.ownerId === actorId) continue;
      const exhaustedTarget = target.ownerId === null && (isExhausted(target, view.round) || !viewFirstBallUsed(view));
      let catchable = false;
      if (canCaptureByPersonality(view, target, query)) {
        for (const ballId of ['pokeBall', 'greatBall'] as BallId[]) {
          const preview = query.capture(view, escortUnit.id, target.id, ballId, content);
          if (!preview.ok || !allowsCaptureThrow(view, target, preview.probability)) continue;
          catchable = true;
          if (exhaustedTarget || captureBeatsFound) return true;
        }
      }
      if (exhaustedTarget && catchable) continue;
      const preview = query.attack(view, escortUnit.id, { kind: 'unit', id: target.id }, content);
      if (!preview.ok) continue;
      // Align with actual attack generation below: 0-damage shield-breaking Max Raid attacks are still legal 'military' actions.
      if (maxRaidAttackScore(view, escortUnit, target, preview, content) !== null && militaryBeatsFound) return true;
      const rival = rivalAttackBonus(view, target);
      if (rival === null || preview.damage.min <= 0) continue;
      if (capital !== undefined && capitalWildIds.has(target.id)) return true;
      const attackGoal = target.ownerId === null && !rival ? strategy.wildAttackGoal : 'military';
      const canAttackTarget = target.ownerId === null || !strategy.defendTerritoryOnly || canSiege(view, target.ownerId, ai)
        || cities.some(city => hexDistance(city.position, target.position, view.map) <= workRadius(city));
      if (canAttackTarget && strategy.priorities.indexOf(attackGoal) < foundGoalRank) return true;
    }
    return false;
  };
  const wildBeside = (position: MapUnit['position']) => strikers.filter(other => other.ownerId === null && hexDistance(other.position, position, view.map) <= 1).length;
  const escortedStep = (settlerId: number, position: MapUnit['position']) => escortedSettler(stackEscort, view, settlerId) && wildBeside(position) <= 1
    && !strikers.some(other => other.ownerId !== null && hexDistance(other.position, position, view.map) <= 3);
  const ownRivals = v24Ai ? view.units.filter(other => view.expansion?.rivals?.sightings.some(sighting => sighting.unitId === other.id && sighting.targetPlayerId === actorId)) : [];
  const seaThreat = (position: MapUnit['position']) => exposed(position) || ownRivals.some(other => hexDistance(other.position, position, view.map) <= 2);
  // Precompute war-eligible enemy units and capturable wild units once per planNext() call.
  const warTargets = view.units.filter(target => target.ownerId !== null && target.ownerId !== actorId && warEnemies.has(target.ownerId)
    && (!strategy.defendTerritoryOnly || cities.some(city => hexDistance(city.position, target.position, view.map) <= workRadius(city)) || canSiege(view, target.ownerId, ai)));
  const canTryCapture = player.research.unlockedIds.includes('domestication') && player.ballInventory.pokeBall + player.ballInventory.greatBall > 0;
  const catchableWild = canTryCapture
    ? wild.filter(target => canCaptureByPersonality(view, target, query)
      && (!v30 || (['pokeBall', 'greatBall'] as BallId[]).some(ballId => player.ballInventory[ballId] > 0 && qualifiesForCaptureBallV30(view, target, ballId, query, content, combat))))
    : [];
  const mapWidth = view.map.width, mapHeight = view.map.height, mapWrap = Boolean(view.map.wrap);
  const occlusion = view.visionOcclusion;
  const countExploreGain = (center: MapUnit['position'], radius: number): number => {
    let gain = 0;
    // fullscreen-map.md phase 5: with a sight-blocking rule, count only the unexplored tiles the unit would actually see from there
    // (blockers read from the view's own map: unexplored tiles never block, so nothing hidden is used).
    if (occlusion) {
      for (const tile of sightFrom(view.map, center, radius, occlusion)) if (!explored.has(tile) && !polarRow(tile)) gain++;
      return gain;
    }
    if (mapWidth > radius * 2) {
      const rMin = Math.max(0, center.r - radius), rMax = Math.min(mapHeight - 1, center.r + radius);
      for (let r = rMin; r <= rMax; r++) {
        if (view.map.features !== undefined && (r < 2 || r >= mapHeight - 2)) continue;
        const dr = r - center.r;
        const dqMin = Math.max(-radius, -dr - radius), dqMax = Math.min(radius, -dr + radius);
        const halfRow = Math.floor(r / 2), rowBase = r * mapWidth;
        for (let dq = dqMin; dq <= dqMax; dq++) {
          let col = center.q + dq + halfRow;
          if (mapWrap) col = ((col % mapWidth) + mapWidth) % mapWidth;
          else if (col < 0 || col >= mapWidth) continue;
          if (!explored.has(rowBase + col)) gain++;
        }
      }
      return gain;
    }
    for (let tile = 0; tile < view.map.tiles.length; tile++) {
      if (!explored.has(tile) && !polarRow(tile) && hexDistance(center, indexToHex(tile, view.map), view.map) <= radius) gain++;
    }
    return gain;
  };
  const ringTilesNear = (center: MapUnit['position']): number[] => {
    if (mapWidth > 4) {
      const indices: number[] = [];
      const rMin = Math.max(0, center.r - 2), rMax = Math.min(mapHeight - 1, center.r + 2);
      for (let r = rMin; r <= rMax; r++) {
        const dr = r - center.r;
        const dqMin = Math.max(-2, -dr - 2), dqMax = Math.min(2, -dr + 2);
        const halfRow = Math.floor(r / 2), rowBase = r * mapWidth;
        for (let dq = dqMin; dq <= dqMax; dq++) {
          let col = center.q + dq + halfRow;
          if (mapWrap) col = ((col % mapWidth) + mapWidth) % mapWidth;
          else if (col < 0 || col >= mapWidth) continue;
          indices.push(rowBase + col);
        }
      }
      return indices;
    }
    const indices: number[] = [];
    for (let tile = 0; tile < view.map.tiles.length; tile++) {
      if (hexDistance(indexToHex(tile, view.map), center, view.map) <= 2) indices.push(tile);
    }
    return indices;
  };
  const tacticActive = usesTactics(view);
  const planUnitCandidates = (unit: MapUnit, escort: StackEscort | undefined) => {
    currentPlanningUnitId = unit.id;
    try {
    const trader = traderPlan(view, unit);
    if (trader.action) add(trader.action, 'economy', 900, unit.id);
    if (unit.kind === 'logistics' && unit.role !== 'settler') { /* traders and builders: handled by their own plans */ } else if (unit.kind === 'logistics') {
      if (citySite(unit.position)) add({ type: 'FoundCity', unitId: unit.id }, 'found', 1000, unit.id);
    } else {
      const evolution = content.roster ? rosterEvolution(view, unit, content) : content.species[unit.speciesId].evolution;
      const needsStone = view.expansion && !content.roster && WORLD_DEFINITIONS.stoneEvolutions.some(path => path.fromSpeciesId === unit.speciesId);
      // v19 Rare Candy when rich: the candy price (computed before leader discounts) is an upper bound of the real cost.
      const candy = evolution && unit.xp < evolution.xp ? candyGold(view, player, view.eraProgression, content.species[unit.speciesId].stage, evolution.gold) : null;
      if (evolution && !needsStone && (unit.xp >= evolution.xp ? player.gold >= evolution.gold : candy !== null && player.gold >= candy + 60) && (!evolution.requiresTraining || player.research.unlockedIds.includes('training'))) add({ type: 'Evolve', unitId: unit.id, intoSpeciesId: evolution.speciesId }, 'military', 200, unit.id);
      for (const target of view.units.filter(target => target.ownerId !== actorId).sort((a, b) => a.id - b.id)) {
        // v27 ② (pace-v27 §3.3, §13.4): an exhausted target (it lasts 2 rounds) or the certain first ball is caught now, under the personality's first goal.
        const exhaustedTarget = target.ownerId === null && (isExhausted(target, view.round) || !viewFirstBallUsed(view));
        const isCapitalWild = v30 && capital !== undefined && capitalWildIds.has(target.id);
        let catchable = false;
        if (canCaptureByPersonality(view, target, query)) for (const ballId of ['pokeBall', 'greatBall'] as BallId[]) {
          const preview = query.capture(view, unit.id, target.id, ballId, content);
          if (!preview.ok || !allowsCaptureThrow(view, target, preview.probability)) continue;
          catchable = true;
          if (isCapitalWild && exhaustedTarget) {
            addPriority({ type: 'Capture', unitId: unit.id, targetUnitId: target.id, ballId }, firstGoal,
              2100 + preview.probability - hexDistance(target.position, capital.position, view.map) * 20, unit.id, target.id);
          } else {
            add({ type: 'Capture', unitId: unit.id, targetUnitId: target.id, ballId }, exhaustedTarget ? firstGoal : 'capture', preview.probability
              + captureBonus(target) + siegeCaptureBonus(target) + (target.kind === 'pokemon' ? captureRoleBonus(view, target.speciesId, content) : 0) + researchCaptureScore(view, target), unit.id, target.id);
          }
        }
        // v24 C: the own rival's Pokémon are worth +50 (a reward); another civilization's rival is left alone.
        const rival = rivalAttackBonus(view, target);
        // v27 ②: never knock out an exhausted wild Pokémon this unit can catch instead.
        if (exhaustedTarget && catchable) continue;
        const preview = query.attack(view, unit.id, { kind: 'unit', id: target.id }, content);
        if (isCapitalWild && rival !== null && preview.ok && preview.damage.min > 0) {
          addPriority({ type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: target.id } }, firstGoal,
            2000 + (preview.damage.min >= target.hp ? 200 : 0) + preview.damage.min - preview.counter.damage
              - hexDistance(target.position, capital.position, view.map) * 20, unit.id, target.id);
        }
        if (rival !== null && preview.ok && preview.damage.min > 0 && (target.ownerId === null || !strategy.defendTerritoryOnly || canSiege(view, target.ownerId, ai)
          || cities.some(city => hexDistance(city.position, target.position, view.map) <= workRadius(city)))) add({ type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: target.id } },
          // Wild-target weakening competes with capture; it is neither military training nor civilization defense.
          target.ownerId === null && !rival ? strategy.wildAttackGoal : 'military',
          preview.damage.min - preview.counter.damage + (target.ownerId !== null ? 200 : 0) + (rival ?? 0) + raidAttackBonus(view, target)
            + exhaustAttackBonus(view, target, preview.damage.min, content), unit.id, target.id);
        if (rival && rivalTeam.has(unit.id) && preview.ok && preview.damage.min > 0) add({ type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: target.id } }, rivalGoal,
          400 + preview.damage.min - preview.counter.damage, unit.id, target.id);
        // v27 ⑤: a Max raid boss is military work for every personality (null before v27).
        const maxRaid = maxRaidAttackScore(view, unit, target, preview, content);
        if (maxRaid !== null) add({ type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: target.id } }, 'military', maxRaid, unit.id, target.id);
      }
      // v23: pillage an enemy improvement the unit already stands on (attacks score higher and win).
      const pillage = viewPillage(view, unit.id);
      // v28 §1-B: tearing up an enemy road scores below pillaging an improvement.
      if (pillage) add({ type: 'PillageImprovement', unitId: unit.id }, 'military', pillage.kind === 'road' ? ROAD_RULES.pillageScore : 180 + Math.floor(pillage.reward.amount / 5), unit.id, pillage.tileIndex);
      for (const city of view.cities) if (city.ownerId !== actorId && canSiege(view, city.ownerId, ai)) {
        const preview = query.attack(view, unit.id, { kind: 'city', id: city.id }, content);
        if (preview.ok) add({ type: 'Attack', unitId: unit.id, target: { kind: 'city', id: city.id } }, 'military', 300 + preview.damage.min - preview.counter.damage + (eraCampaign?.target.id === city.id ? 200 : 0), unit.id, city.id);
      }
    }
    const paths = query.paths(view, unit.id, content);
    const lands = v24Ai && moverOf(view, unit, content).kind === 'land', atSeaThreat = lands && isEmbarked(unit, view.map, content) && seaThreat(unit.position);
    if (workers.has(unit.id)) for (const suggestion of improvementSuggestions(view, unit, content, paths)) add(suggestion.action, 'economy', suggestion.benefit, unit.id);
    const isSettler = unit.kind === 'logistics' && unit.role === 'settler';
    const sites = isSettler ? allSites() : [];
    // v24: a settler with a site reachable over land walks there (it never waits at the shore for a sea route it may not take).
    const settlerLand = seaPlans && sites.length > 0 && walkerTravel(view, unit, unit.position, sites, content) < Infinity;
    // v30 A5: same-tile combat departure coordination & full-route visible active nest radius-2 avoidance.
    const sameTileCombat = v30 && isSettler
      ? combat.find(other => hexDistance(other.position, unit.position, view.map) === 0
        && !isEmbarked(other, view.map, content) && content.species[other.speciesId].role !== 'naval')
      : undefined;
    const inDanger = danger.size > 0 && danger.has(hexToIndex(unit.position, view.map)!);
    const warExposedHere = v30 && isSettler && strikers.some(other => other.ownerId !== null && hexDistance(other.position, unit.position, view.map) <= 3);
    // When a non-busy land combat escort is already on the settler's tile with 0 actions left (e.g. just stepped onto the tile to meet up),
    // hold position this turn (unless facing a disaster or war enemy) so both depart together on the same tile next turn.
    if (v30 && isSettler && sameTileCombat && sameTileCombat.actionLeft === 0 && !escortFallbackBusy(sameTileCombat) && !inDanger && !warExposedHere) return;
    // A same-tile combat unit only counts as a followable escort if it has actionLeft === 1, is not busy elsewhere,
    // is not evacuating a disaster tile (which can preempt following), and has no higher-priority in-place action.
    const settlerFollowableEscort = v30 && isSettler && sameTileCombat
      && sameTileCombat.actionLeft === 1 && !inDanger && !escortBusy(sameTileCombat) && !escortHasCompetingAction(sameTileCombat)
      ? sameTileCombat
      : undefined;
    const escortReachable = new Set<number>();
    if (settlerFollowableEscort) {
      const escortLands = v24Ai && moverOf(view, settlerFollowableEscort, content).kind === 'land';
      for (const [eIdxText, ePath] of Object.entries(query.paths(view, settlerFollowableEscort.id, content))) {
        if (!ePath.every(pos => visible.has(hexToIndex(pos, view.map)!))) continue;
        const eIdx = Number(eIdxText), eTo = indexToHex(eIdx, view.map);
        if (danger.has(eIdx)) continue;
        if (isBoarding(view, settlerFollowableEscort, eTo, content) && !safeToBoard(view, settlerFollowableEscort, eTo, content)) continue;
        if (escortLands && view.map.tiles[eIdx] === 'ocean' && seaThreat(eTo)) continue;
        escortReachable.add(eIdx);
      }
    }
    const escortFollowCache = new Map<number, boolean>();
    const escortCanFollowTo = (destIdx: number, dest: MapUnit['position']): boolean => {
      if (!settlerFollowableEscort || !escortReachable.has(destIdx)) return false;
      const cached = escortFollowCache.get(destIdx);
      if (cached !== undefined) return cached;
      // Confirm stackEscorts will actually assign this same-tile escort to follow `unit` after `unit` steps to `dest`.
      const postMoveEscorts = stackEscorts(
        { ...view, units: view.units.map(u => u.id === unit.id ? { ...u, position: dest } : u) },
        content,
        escortBusy,
        escortFallbackBusy,
      );
      const assigned = postMoveEscorts.get(settlerFollowableEscort.id)?.settlerId === unit.id;
      escortFollowCache.set(destIdx, assigned);
      return assigned;
    };
    const settlerHasReadyEscort = Boolean(settlerFollowableEscort && escortReachable.size > 0);
    const settlerStartsInNestZone = Boolean(v30 && isSettler && activeNests.length > 0 && nestHazards.has(hexToIndex(unit.position, view.map)!));
    const settlerStartMinNestDist = settlerStartsInNestZone ? nearestNestDistance(view, unit.position, activeNests) : Infinity;
    const safeSiteField = v30 && isSettler && activeNests.length > 0 && !settlerHasReadyEscort && sites.length > 0
      ? avoidingTravelField(view, unit, sites, nestHazards, settlerLand, content)
      : null;
    const siteTravel = (from: MapUnit['position']) => safeSiteField
      ? travelCostAt(safeSiteField, view, from)
      : settlerLand ? walkerTravel(view, unit, from, sites, content) : nearestTravel(view, unit, from, sites);
    const settlerNeedsNestEvacuation = settlerStartsInNestZone && !settlerHasReadyEscort;
    let settlerBestEvacTier: 1 | 2 | 3 | 4 | 5 | 6 = 6;
    if (settlerStartsInNestZone) {
      for (const [idxText, p] of Object.entries(paths)) {
        if (!p.every(pos => visible.has(hexToIndex(pos, view.map)!))) continue;
        const idx = Number(idxText), dest = indexToHex(idx, view.map);
        if (danger.has(idx)) continue;
        if (isBoarding(view, unit, dest, content) && !safeToBoard(view, unit, dest, content)) continue;
        if (lands && view.map.tiles[idx] === 'ocean' && seaThreat(dest)) continue;
        if (strikers.length && exposed(dest) && !(citySite(dest) || escortedStep(unit.id, dest))) continue;
        const tier = settlerNestEvacuationTier(
          settlerStartMinNestDist,
          pathMinNestDistance(view, p, activeNests),
          nearestNestDistance(view, dest, activeNests),
        );
        if (tier < settlerBestEvacTier) settlerBestEvacTier = tier;
      }
    }
    // v24 A2: progress is measured on the unit's travel field (water, peaks, hills); before v24 it is the straight hex distance.
    const far = (from: MapUnit['position'], target: MapUnit['position']) => travelDistance(view, unit, from, target);
    const capitalClearTarget = v30 && capitalClearTeam.has(unit.id) && capitalWilds.length > 0
      ? [...capitalWilds].sort((a, b) => far(unit.position, a.position) - far(unit.position, b.position) || a.id - b.id)[0]
      : undefined;
    const capitalClearBefore = capitalClearTarget ? far(unit.position, capitalClearTarget.position) : Infinity;
    const targetHq = eraCampaign?.target ?? [...objectives.hqs].sort((a, b) => far(unit.position, a.position) - far(unit.position, b.position) || a.id - b.id)[0];
    const seek = unit.kind === 'pokemon' && objectives.searching ? seekUnknownHeadquarters(view, unit, paths) : null;
    // v24 A2: a unit left on the water with nothing better to do heads back to the nearest own city (lowest goal, so any real target wins).
    const homes = isEmbarked(unit, view.map, content) && !crowded && !escortTargets.has(unit.id) ? cities.map(city => city.position) : [], homeBefore = homes.length ? nearestTravel(view, unit, unit.position, homes) : Infinity;
    const siteBefore = unit.kind === 'logistics' && sites.length ? siteTravel(unit.position) : Infinity;
    const traderBefore = trader.destination ? far(unit.position, trader.destination) : Infinity;
    const targetHqBefore = (unit.kind === 'pokemon' || !usesBuilders(view)) && targetHq ? far(unit.position, targetHq.position) : Infinity;
    const trace = traceTargets.get(unit.id), traceBefore = trace ? far(unit.position, trace) : Infinity;
    const ball = ballTargets.get(unit.id), ballBefore = ball ? far(unit.position, ball) : Infinity;
    const gym = gymTargets.get(unit.id);
    const hall = contestTargets.get(unit.id);
    const raid = raidTargets.get(unit.id);
    const seekBefore = seek ? far(unit.position, seek) : Infinity;
    const threatenedCity = unit.kind === 'pokemon' && threatened.size && !atWar
      ? view.economy.cities.filter(item => threatened.has(item.id)).sort((a, b) => far(unit.position, a.position) - far(unit.position, b.position) || a.id - b.id)[0]
      : undefined;
    const threatenedCityGarrisoned = threatenedCity !== undefined && view.units.some(other => other.ownerId === actorId && other.id !== unit.id && hexDistance(other.position, threatenedCity.position, view.map) <= 1);
    const threatenedBefore = threatenedCity && !threatenedCityGarrisoned ? far(unit.position, threatenedCity.position) : Infinity;
    const inSanctuaryTeam = Boolean(sanctuary && sanctuaryTeam.includes(unit.id));
    const sanctuaryBefore = inSanctuaryTeam && sanctuary ? far(unit.position, sanctuary.position) : Infinity;
    const sanctuaryHeld = inSanctuaryTeam && sanctuary ? combat.some(other => other.id !== unit.id && hexDistance(other.position, sanctuary.position, view.map) === 0) : false;
    const escorted = escortTargets.get(unit.id);
    const escortedBefore = escorted ? hexDistance(unit.position, escorted, view.map) : 0;
    const chase = rivalTeam.get(unit.id);
    const warTargetBefore = unit.kind === 'pokemon' ? warTargets.map(target => far(unit.position, target.position)) : [];
    const wildBefore = unit.kind === 'pokemon' ? catchableWild.map(target => far(unit.position, target.position)) : [];
    const unitExposed = unit.kind === 'logistics' && strikers.length > 0 && exposed(unit.position);
    // v28 §1-C: leave an announced disaster area or a storm; never step into one (inDanger computed above for v30 settler hold check).
    const baseVision = unitDefinition(unit, content).vision;
    // v28 phase 4: march nearby combat Pokémon toward growing nests near own cities.
    if (unit.kind === 'pokemon') {
      const nestStep = planNestApproach(view, unit, paths, visible, danger, content);
      if (nestStep) add({ type: 'Move', unitId: unit.id, to: nestStep.to }, 'military', nestStep.benefit, unit.id, nestStep.nestId);
    }
    for (const [indexText, path] of Object.entries(paths)) {
      // A visible route cannot hit a hidden first-step blocker and be rejected.
      if (!path.every(position => visible.has(hexToIndex(position, view.map)!))) continue;
      const index = Number(indexText), to = indexToHex(index, view.map), action = { type: 'Move' as const, unitId: unit.id, to };
      // v24 A2: board only when it is safe (no sea threat nearby, escorted), and never just to look around.
      const boarding = isBoarding(view, unit, to, content);
      if (boarding && !safeToBoard(view, unit, to, content)) continue;
      if (unit.kind === 'logistics' && strikers.length && exposed(to) && !(unit.role === 'settler' && (citySite(to) || escortedStep(unit.id, to)))) continue;
      if (danger.has(index)) continue;
      if (inDanger) add(action, unit.kind === 'pokemon' ? 'military' : unit.role === 'settler' ? 'found' : 'economy', DISASTER_AI.evacuate, unit.id, index);
      if (escort) {
        const before = hexDistance(unit.position, escort.position, view.map), after = hexDistance(to, escort.position, view.map);
        if (after === 0) add(action, 'found', v30 ? 215 : 95, unit.id, index);
        else if (after < before) add(action, 'found', 50 - after, unit.id, index);
        continue;
      }
      if (lands && view.map.tiles[index] === 'ocean' && seaThreat(to)) continue;
      // v30 A5: every settler move where a followable same-tile escort cannot actually follow onto `to` MUST obey full-route
      // (path.slice(1)) avoidance of visible active nests (dist <= 2), including when sameTileCombat has actionLeft === 0 under
      // war/danger threat or actionLeft === 1 but cannot reach/follow onto `to`.
      let accompaniedHere = false;
      if (v30 && isSettler) {
        if (settlerFollowableEscort && (settlerFollowableEscort.movesSpent ?? 0) > 0 && !escortCanFollowTo(index, to) && !inDanger && !warExposedHere) continue;
        if (activeNests.length > 0) {
          const stepMinDist = pathMinNestDistance(view, path, activeNests);
          const destDist = nearestNestDistance(view, to, activeNests);
          const touchesNestZone = stepMinDist <= W5_AI_V30.settlerNestAvoidRadius;
          accompaniedHere = touchesNestZone ? escortCanFollowTo(index, to) : Boolean(settlerFollowableEscort && escortReachable.has(index));
          if (!accompaniedHere) {
            if (!settlerStartsInNestZone) {
              if (touchesNestZone) continue;
            } else {
              const tier = settlerNestEvacuationTier(settlerStartMinNestDist, stepMinDist, destDist);
              if (tier > Math.min(settlerBestEvacTier, 5)) continue;
            }
          }
        } else {
          accompaniedHere = Boolean(settlerFollowableEscort && escortReachable.has(index));
        }
      }
      if (atSeaThreat) add(action, rivalGoal, 200, unit.id, index);
      if (unitExposed) add(action, unit.role === 'settler' ? 'found' : 'economy', 200, unit.id, index);
      if (settlerNeedsNestEvacuation) add(action, 'found', 195 + Math.min(10, nearestNestDistance(view, to, activeNests)), unit.id, index);
      if (capitalClearTarget) {
        const d = far(to, capitalClearTarget.position);
        if (d < capitalClearBefore) addPriority(action, firstGoal, 1500 - d, unit.id, index);
      }
      if (trader.destination) {
        const d = far(to, trader.destination);
        if (d < traderBefore) add(action, 'economy', 110 - d, unit.id, index);
      }
      if (unit.kind === 'logistics' && sites.length) {
        const after = siteTravel(to);
        if (after < siteBefore) {
          let bonus = 0;
          if (citySite(to)) {
            const nearIndices = ringTilesNear(to);
            bonus = siteEssenceBonus(view, content, nearIndices.map(tile => view.map.tiles[tile])) + siteRareBerryBonus(view, new Set(nearIndices)) + siteDisasterBonus(view, nearIndices);
          }
          if (accompaniedHere) bonus += 20;
          add(action, 'found', 100 - after + bonus, unit.id, index);
        }
      } else if ((unit.kind === 'pokemon' || !usesBuilders(view)) && targetHq) {
        const d = far(to, targetHq.position);
        if (d < targetHqBefore) add(action, 'military', 100 - d, unit.id, index);
      }
      if (trace) {
        const d = far(to, trace);
        if (d < traceBefore) add(action, 'explore', 120 - d, unit.id, index);
      }
      if (ball) {
        const d = far(to, ball);
        if (d < ballBefore) add(action, 'explore', 125 - d, unit.id, index);
      }
      if (gym && travelCloser(view, unit, to, gym)) add(action, 'military', 90 - travelDistance(view, unit, to, gym), unit.id, index);
      if (hall && travelCloser(view, unit, to, hall)) add(action, 'economy', 95 - travelDistance(view, unit, to, hall), unit.id, index);
      if (raid && travelCloser(view, unit, to, raid)) add(action, 'military', 160 - travelDistance(view, unit, to, raid), unit.id, index);
      if (seek) {
        const d = far(to, seek);
        if (d < seekBefore) add(action, 'military', 100 - d, unit.id, index);
      }
      if (threatenedCity && !threatenedCityGarrisoned) {
        const d = far(to, threatenedCity.position);
        if (d < threatenedBefore) add(action, 'economy', 90 - d, unit.id, index);
      }
      if (inSanctuaryTeam && sanctuary) {
        const after = far(to, sanctuary.position);
        if (after < sanctuaryBefore && (!sanctuaryHeld || sanctuaryBefore > 2)) add(action, 'military', 90 - after, unit.id, index);
      }
      if (unit.kind === 'pokemon') for (let t = 0; t < warTargets.length; t++) {
        const target = warTargets[t];
        const d = far(to, target.position);
        if (d < warTargetBefore[t]) add(action, 'military', 150 - d
          + (tacticActive && hexDistance(to, target.position, view.map) === 1 ? 5 * units.filter(own => own.id !== unit.id && hexDistance(own.position, target.position, view.map) === 1).length : 0), unit.id, index);
      }
      // v24: escort a settler bound across water (stay next to it; it boards once an escort is within 2).
      if (escorted && escortedBefore > 1) {
        const d = hexDistance(to, escorted, view.map);
        if (d < escortedBefore) add(action, 'found', 60 - d, unit.id, index);
      }
      if (chase && travelCloser(view, unit, to, chase.position)) add(action, rivalGoal, 150 - travelDistance(view, unit, to, chase.position), unit.id, index);
      // v24 C: close in on the own rival's Pokémon near own cities (they only hunt this civilization).
      if (unit.kind === 'pokemon') for (const hunter of rivalHunters) {
        if (travelCloser(view, unit, to, hunter.position)) add(action, 'military', 140 - travelDistance(view, unit, to, hunter.position), unit.id, index);
      }
      if (unit.kind === 'pokemon') for (let w = 0; w < catchableWild.length; w++) {
        const target = catchableWild[w];
        const distance = far(to, target.position);
        if (distance < wildBefore[w]) add(action, 'capture', 10 - distance
          + captureBonus(target) + siegeCaptureBonus(target) + (target.kind === 'pokemon' ? captureRoleBonus(view, target.speciesId, content) : 0), unit.id, index);
      }
      const radius = baseVision + (view.map.tiles[index] === 'mountain' ? 1 : 0) + featureVision(view.map, index);
      const gain = countExploreGain(to, radius);
      if (gain > 0 && (!boarding || crowded)) add(action, 'explore', gain, unit.id, index);
      if (homes.length) { const home = nearestTravel(view, unit, to, homes); if (home < homeBefore) add(action, 'explore', 60 - home, unit.id, index); }
    }
    } finally {
      currentPlanningUnitId = 0;
    }
  };
  const deferredJoinedEscorts: Array<{ unit: MapUnit; settlerId: number }> = [];
  for (const unit of units.filter(unit => unit.actionLeft)) {
    // v26 C2: an escort on its settler's tile waits until the settler has moved, then follows it.
    const escort = stackEscort.get(unit.id);
    if (escort?.joined && escort.settlerReady) {
      if (v30) deferredJoinedEscorts.push({ unit, settlerId: escort.settlerId });
      continue;
    }
    planUnitCandidates(unit, escort);
  }
  // v30 A1xA5: if a ready settler sharing the tile offered no legal candidate action (e.g. 0 reachable moves
  // or all routes filtered), release the stacked combat unit so it is not frozen into EndTurn.
  if (v30 && deferredJoinedEscorts.length) {
    for (const { unit, settlerId } of deferredJoinedEscorts) {
      if (!unitsWithOffers.has(settlerId)) planUnitCandidates(unit, undefined);
    }
  }
  // v28 §1-A: units left without any candidate dig in where that pays (same priority as ending the turn, just ahead of it).
  if (usesV28(view)) for (const unit of view.units) {
    if (unit.ownerId !== actorId || !shouldFortify(view, unit, warEnemies)) continue;
    if ([...candidates.values()].some(group => group.some(candidate => candidate.ownId === unit.id))) continue;
    add({ type: 'SetStance', unitId: unit.id, stance: 'fortify' }, 'end', 1, unit.id);
  }
  add({ type: 'EndTurn' }, 'end');
  const priority = strategy.priorities;
  const selected = [...candidates.values()].flat().sort((a, b) => priority.indexOf(a.goal) - priority.indexOf(b.goal)
    // Buying the missing ball is preparation and costs no unit action; do it before weakening the target.
    || (a.goal === 'capture' && b.goal === 'capture' ? Number(b.action.type === 'BuyBall') - Number(a.action.type === 'BuyBall') : 0)
    || b.benefit - a.benefit || stable(a, b))[0];
  return pick('legacyPool', legacyPoolActionSource(selected.action), selected.action, selected.goal);
}

export function planNext(view: PlayerView, query: RuleQueries = RULE_QUERIES, memory: readonly RejectedCitySite[] = []): Command {
  return runPlan(view, query, memory, null);
}

export function planNextWithTrace(
  view: PlayerView,
  query: RuleQueries = RULE_QUERIES,
  memory: readonly RejectedCitySite[] = [],
): { command: Command; trace: PlanTrace } {
  const trace = createEmptyPlanTrace(view);
  const command = runPlan(view, query, memory, trace);
  return { command, trace };
}

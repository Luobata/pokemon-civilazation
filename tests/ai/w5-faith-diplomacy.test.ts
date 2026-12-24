import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import {
  W5_PURIFY_GOLD_RESERVE,
  W5_PURIFY_MIN_FOREIGN_PRESSURE,
  mergeCivilizationAlliancePolicy,
} from '../../src/ai/faith-diplomacy-plan.ts';
import type { PlanTrace } from '../../src/ai/faith-diplomacy-plan.ts';
import { planFaithAction, planFaithActionWithTrace } from '../../src/ai/faith-plan.ts';
import { bestPolicies } from '../../src/ai/policy-plan.ts';
import { planNext, planNextWithTrace } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import type { RuleQueries } from '../../src/ai/query.ts';
import type { RejectedCitySite } from '../../src/ai/memory.ts';
import { AI_THRESHOLDS } from '../../src/ai/thresholds.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import type { TenetId } from '../../src/content/faith-legends.ts';
import { OBJECTIVE_IDS } from '../../src/content/opening.ts';
import { FAITH_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import type { SpeciesId } from '../../src/content/units.ts';
import { activeViewCallToArms, isViewCallToArmsActive } from '../../src/core/alliances.ts';
import { createCity } from '../../src/core/city.ts';
import { relationKey } from '../../src/core/civilization-model.ts';
import { viewContestEntryBlocker } from '../../src/core/contest-seasons.ts';
import { relationFor } from '../../src/core/diplomacy.ts';
import {
  cityFaith,
  faithVictory,
  viewPurifyStatus,
  viewSpreadTargetStatus,
} from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import type { AiPersonality, Command, GameEvent, GameSetup, GameState, PlayerView } from '../../src/core/model.ts';
import { resolveEconomy } from '../../src/core/economy.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { resolveVictoryWatchRound } from '../../src/core/victory-watch.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe, refreshKnowledge, visibleTiles } from '../../src/core/vision.ts';

const ALL_32_CASE_IDS = [
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7',
  'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7',
  'X1',
  'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'N9', 'N10', 'N11', 'N12', 'N13', 'N14', 'N15', 'N16', 'N17',
] as const;

type AuditMode = 'plan-only' | 'executed' | 'referee-negative' | 'not-triggered';
type FixtureKind = 'synthetic-state-setup' | 'synthetic-view-patch' | 'real-step-chain';
type WarCategory =
  | 'none'
  | 'legacy-declare-war'
  | 'v30-urgent-war-legacy-promoted'
  | 'route-a-only-added'
  | 'call-to-arms-join'
  | 'call-to-arms-refuse';

type IndependentWarCheck = {
  opponentId: number;
  ownCombat: number;
  enemyCombat: number;
  nearestDistance: number | null;
  multiplier: number;
  borderDistance: number;
  independentLegacyEligible: boolean;
  independentAtUrgent85: boolean;
  independentExpectedUrgentEligible: boolean;
  traceLegacyEligible: boolean;
  traceUrgentEligible: boolean;
  traceAddedOnlyByRouteA: boolean;
  traceReason: string;
  matchesTraceLegacy: boolean;
  matchesTraceUrgent: boolean;
  independentLostLegacyAt85: boolean;
  independentRouteAAdded: boolean;
};

type AuditRow = {
  rowIndex: number;
  caseId: string;
  subcase: string;
  entryPoint:
    | 'planNext+planNextWithTrace'
    | 'planFaithAction+planFaithActionWithTrace'
    | 'referee-step'
    | 'core-resolveEconomy'
    | 'helper-mergeCivilizationAlliancePolicy';
  mode: AuditMode;
  synthetic: boolean;
  fixtureKind: FixtureKind;
  gameplayVersion: number | null;
  seed: number | null;
  round: number | null;
  actorId: number | null;
  commandSeq: number | null;
  personality: AiPersonality | null;
  route: string | null;
  mainEqualsTrace: boolean | null;
  progressSources: Record<string, unknown> | null;
  round1Restriction: Record<string, unknown> | null;
  stages: Record<string, string> | null;
  legality: Record<string, unknown>;
  candidatesAndSkips: Record<string, unknown> | null;
  warCategory: WarCategory;
  independentWarChecks: IndependentWarCheck[];
  finalCommand: Command | Command['action'] | null;
  finalStage: string | null;
  finalSource: string | null;
  beforeAfterDiff: Record<string, unknown> | null;
};

const auditEnabled = Boolean(process.env.W5_AUDIT_OUT);
const auditRows: AuditRow[] = [];
const subcaseCounterByCase: Record<string, number> = {};

function currentCaseId(): string {
  const name = expect.getState().currentTestName ?? '';
  const match = name.match(/\b([FDXN]\d+):/);
  return match ? match[1] : 'UNKNOWN';
}

function nextSubcaseLabel(caseId: string, label?: string): string {
  const n = (subcaseCounterByCase[caseId] ?? 0) + 1;
  subcaseCounterByCase[caseId] = n;
  return label ? `${caseId}#${n}:${label}` : `${caseId}#${n}`;
}

/**
 * Independent Route B war-qualification oracle computed directly from PlayerView and fixed Route B constants
 * (never trusting `trace.wars[id].legacyEligible` or `addedOnlyByRouteA` self-reports).
 */
function evaluateIndependentRouteBWarChecks(
  view: PlayerView,
  query: RuleQueries,
  trace: PlanTrace,
  selectedCommand: Command,
): IndependentWarCheck[] {
  const warEntries = Object.values(trace.wars);
  if (!warEntries.length) return [];

  const actorId = view.playerId;
  const personality = view.economy.player.personality;
  const ai = query.ai ?? AI_THRESHOLDS;
  const multiplier = personality === 'aggressive'
    ? ai.aggressiveWarStrength
    : personality === 'expansion'
      ? ai.expansionSiegeStrength
      : ai.conservativeDeclareStrength;
  const borderDistance = personality === 'aggressive'
    ? ai.aggressiveBorderDistance
    : personality === 'expansion'
      ? ai.expansionBorderDistance
      : ai.conservativeBorderDistance;

  const ownCombat = view.units.filter(u => u.ownerId === actorId && u.kind === 'pokemon').length;
  const ownDeployed = view.units.filter(u => u.ownerId === actorId);

  // Deduplicated visible + remembered units (visible overrides remembered)
  const knownUnits = new Map<number, { ownerId: number | null; kind: string }>();
  for (const [idText, u] of Object.entries(view.knowledge.lastKnownUnits)) {
    knownUnits.set(Number(idText), { ownerId: u.ownerId, kind: u.kind });
  }
  for (const u of view.units) {
    knownUnits.set(u.id, { ownerId: u.ownerId, kind: u.kind });
  }

  // Deduplicated visible + remembered cities (visible overrides remembered)
  const knownCityMap = new Map<number, { ownerId: number | null; position: Hex }>();
  for (const [idText, c] of Object.entries(view.knowledge.lastKnownCities)) {
    knownCityMap.set(Number(idText), { ownerId: c.ownerId, position: c.position });
  }
  for (const c of view.cities) {
    knownCityMap.set(c.id, { ownerId: c.ownerId, position: c.position });
  }

  const checks: IndependentWarCheck[] = [];
  for (const w of warEntries) {
    const oppId = w.targetPlayerId;
    const civInfo = view.civilizations.find(c => c.id === oppId);
    const pair = view.diplomacy.find(p => p.a === Math.min(actorId, oppId) && p.b === Math.max(actorId, oppId));
    const civRel = view.expansion?.civilization.relations.find(r => r.targetPlayerId === oppId);
    const enemyCombat = [...knownUnits.values()].filter(u => u.ownerId === oppId && u.kind === 'pokemon').length;
    const enemyCities = [...knownCityMap.values()].filter(c => c.ownerId === oppId);

    let nearestDistance: number | null = null;
    for (const unit of ownDeployed) {
      for (const city of enemyCities) {
        const d = hexDistance(unit.position, city.position, view.map);
        if (nearestDistance === null || d < nearestDistance) nearestDistance = d;
      }
    }

    const personalityGateOk = personality === 'aggressive'
      ? true
      : personality === 'expansion'
        ? view.eraProgression !== undefined
        : ai.conservativeMayDeclareWar;
    const pendingPeaceResponse = pair?.status === 'war' && pair.proposal !== null && pair.proposal.proposerId !== actorId;
    const civConsistentPeace = civRel !== undefined && civRel.atPeace && !civRel.targetEliminated && civRel.allianceSinceRound === null;

    const independentLegacyEligible = Boolean(
      civInfo && !civInfo.eliminated
      && pair && pair.status === 'peace' && view.round >= pair.cooldownUntilRound
      && !pendingPeaceResponse
      && civConsistentPeace
      && personalityGateOk
      && nearestDistance !== null && nearestDistance <= borderDistance
      && ownCombat * 1000 >= multiplier * enemyCombat,
    );
    const independentAtUrgent85 = (trace.threats[oppId]?.maxPercent ?? 0) >= 85;
    const independentExpectedUrgentEligible = independentLegacyEligible && independentAtUrgent85;
    const declaredUrgentOnOpp = selectedCommand.action.type === 'DeclareWar'
      && selectedCommand.action.targetPlayerId === oppId
      && trace.selected?.stage === 'v30UrgentWar';

    const check: IndependentWarCheck = {
      opponentId: oppId,
      ownCombat,
      enemyCombat,
      nearestDistance,
      multiplier,
      borderDistance,
      independentLegacyEligible,
      independentAtUrgent85,
      independentExpectedUrgentEligible,
      traceLegacyEligible: w.legacyEligible,
      traceUrgentEligible: w.urgentEligible,
      traceAddedOnlyByRouteA: w.addedOnlyByRouteA,
      traceReason: w.reason,
      matchesTraceLegacy: w.legacyEligible === independentLegacyEligible,
      matchesTraceUrgent: w.urgentEligible === independentExpectedUrgentEligible,
      independentLostLegacyAt85: independentLegacyEligible && independentAtUrgent85 && !w.urgentEligible,
      independentRouteAAdded: !independentLegacyEligible && (w.urgentEligible || declaredUrgentOnOpp),
    };

    // Enforce independent oracle invariants directly inside the test suite!
    expect(check.matchesTraceLegacy).toBe(true);
    expect(check.matchesTraceUrgent).toBe(true);
    expect(check.independentLostLegacyAt85).toBe(false);
    expect(check.independentRouteAAdded).toBe(false);
    checks.push(check);
  }
  return checks;
}

function classifyWarCategory(command: Command, trace: PlanTrace, checks: readonly IndependentWarCheck[]): WarCategory {
  if (command.action.type === 'RespondCallToArms') {
    return command.action.join ? 'call-to-arms-join' : 'call-to-arms-refuse';
  }
  if (command.action.type === 'DeclareWar') {
    const oppId = command.action.targetPlayerId;
    const check = checks.find(c => c.opponentId === oppId);
    if (check?.independentRouteAAdded || trace.wars[oppId]?.addedOnlyByRouteA) return 'route-a-only-added';
    if (trace.selected?.source === 'v30-urgent-war-legacy-promoted') return 'v30-urgent-war-legacy-promoted';
    return 'legacy-declare-war';
  }
  return 'none';
}

function summarizeProgressSources(trace: PlanTrace): Record<string, unknown> | null {
  const entries = Object.entries(trace.threats);
  if (!entries.length) return null;
  const out: Record<string, unknown> = {};
  for (const [id, t] of entries) {
    out[id] = {
      maxPercent: t.maxPercent,
      rawFaithProgress: t.rawFaithProgress,
      rawFaithWatchPercent: t.rawFaithWatchPercent,
      rawFaithWatchRound: t.rawFaithWatchRound,
      faithConflict: t.faithConflict,
      faithPriority: t.faithPriority,
      allianceBlockedByThreat: t.allianceBlockedByThreat,
      atUrgent85: t.atUrgent85,
      routes: Object.fromEntries(
        Object.entries(t.routes)
          .filter(([, r]) => r.percent !== null || r.source !== 'missing')
          .map(([k, r]) => [k, { percent: r.percent, source: r.source, watchRound: r.watchRound }]),
      ),
    };
  }
  return out;
}

function summarizeCandidatesAndSkips(trace: PlanTrace): Record<string, unknown> {
  return {
    cities: trace.cities,
    allianceRejects: trace.allianceRejects,
    wars: Object.fromEntries(
      Object.entries(trace.wars).map(([id, w]) => [id, {
        reason: w.reason,
        legacyEligible: w.legacyEligible,
        urgentEligible: w.urgentEligible,
        addedOnlyByRouteA: w.addedOnlyByRouteA,
        ownCombatCount: w.ownCombatCount,
        knownEnemyCombatCount: w.knownEnemyCombatCount,
        nearestKnownCityDistance: w.nearestKnownCityDistance,
        strengthMultiplier: w.strengthMultiplier,
        strengthConfigKey: w.strengthConfigKey,
        borderDistanceLimit: w.borderDistanceLimit,
        borderDistanceConfigKey: w.borderDistanceConfigKey,
      }]),
    ),
    alliancePolicy: trace.alliancePolicy,
  };
}

function pushAuditRow(row: Omit<AuditRow, 'rowIndex'>): AuditRow {
  const full: AuditRow = { rowIndex: auditRows.length + 1, ...row };
  if (auditEnabled) auditRows.push(full);
  return full;
}

function snapshotStateForDiff(state: GameState, actorId: number) {
  return {
    round: state.round,
    commandSeq: state.commandSeq,
    nextEntityId: state.nextEntityId,
    gold: state.players[actorId]?.gold ?? null,
    offeringPoints: state.expansion?.civilization.players[actorId]?.offeringPoints ?? null,
    slottedPolicies: state.expansion?.policies?.[actorId]?.slotted ? [...state.expansion.policies[actorId].slotted] : null,
    contestEntry: state.expansion?.contestSeasons?.entries[actorId] ?? null,
    diplomacy: state.diplomacy.map(d => ({ a: d.a, b: d.b, status: d.status, declaredBy: d.declaredBy })),
    cityFaith: state.expansion?.faith ? { ...state.expansion.faith.cityFaith } : null,
    pressure: state.expansion?.faith ? structuredClone(state.expansion.faith.pressure) : null,
    alliances: state.expansion?.civilization
      ? Object.fromEntries(
        Object.entries(state.expansion.civilization.relations).map(([k, r]) => [k, {
          allianceSinceRound: r.allianceSinceRound,
          trust: r.trust,
          hasProposal: r.allianceProposal !== null,
        }]),
      )
      : null,
  };
}

function computeStepDiff(
  before: ReturnType<typeof snapshotStateForDiff>,
  after: ReturnType<typeof snapshotStateForDiff>,
  events: readonly GameEvent[],
) {
  const cityFaithChanges: Record<string, { before: number | undefined; after: number | undefined }> = {};
  if (before.cityFaith && after.cityFaith) {
    const keys = new Set([...Object.keys(before.cityFaith), ...Object.keys(after.cityFaith)]);
    for (const k of keys) {
      if (before.cityFaith[Number(k)] !== after.cityFaith[Number(k)]) {
        cityFaithChanges[k] = { before: before.cityFaith[Number(k)], after: after.cityFaith[Number(k)] };
      }
    }
  }
  const pressureChanges: Record<string, { before: unknown; after: unknown }> = {};
  if (before.pressure && after.pressure) {
    const keys = new Set([...Object.keys(before.pressure), ...Object.keys(after.pressure)]);
    for (const k of keys) {
      const b = before.pressure[Number(k)] ?? null;
      const a = after.pressure[Number(k)] ?? null;
      if (JSON.stringify(b) !== JSON.stringify(a)) {
        pressureChanges[k] = { before: b, after: a };
      }
    }
  }
  return {
    seqBefore: before.commandSeq,
    seqAfter: after.commandSeq,
    roundBefore: before.round,
    roundAfter: after.round,
    goldBefore: before.gold,
    goldAfter: after.gold,
    goldDelta: before.gold !== null && after.gold !== null ? after.gold - before.gold : null,
    offeringBefore: before.offeringPoints,
    offeringAfter: after.offeringPoints,
    offeringDelta: before.offeringPoints !== null && after.offeringPoints !== null ? after.offeringPoints - before.offeringPoints : null,
    slottedBefore: before.slottedPolicies,
    slottedAfter: after.slottedPolicies,
    contestEntryBefore: before.contestEntry,
    contestEntryAfter: after.contestEntry,
    diplomacyChanged: JSON.stringify(before.diplomacy) !== JSON.stringify(after.diplomacy)
      ? { before: before.diplomacy, after: after.diplomacy }
      : null,
    cityFaithChanges: Object.keys(cityFaithChanges).length ? cityFaithChanges : null,
    pressureChanges: Object.keys(pressureChanges).length ? pressureChanges : null,
    events: events.map(e => e.payload),
  };
}

function makeSetup(
  gameplayVersion: GameplayVersion = 30,
  personalities: AiPersonality[] = ['aggressive', 'expansion', 'conservative'],
  eraProgression: EraProgression = 'simple-v1',
  seed = 2027,
): GameSetup {
  const leaders = ['oak', 'lance', 'brock', 'misty', 'steven', 'jasmine', 'jenny', 'joy', 'giovanni'] as const;
  return {
    seed,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression,
    gameplayVersion,
    players: personalities.map((personality, id) => ({
      id,
      controller: 'ai' as const,
      personality,
      leaderId: leaders[id % leaders.length],
    })),
  };
}

function queryFor(state: GameState, aiOverrides?: Partial<typeof AI_THRESHOLDS>): RuleQueries {
  const content = contentFor(state.setup);
  return {
    ...RULE_QUERIES,
    content,
    ai: aiOverrides ? { ...AI_THRESHOLDS, ...aiOverrides } : AI_THRESHOLDS,
  };
}

function exec(state: GameState, actorId: number, action: Command['action']) {
  return step(state, { actorId, expectedSeq: state.commandSeq, action }, contentFor(state.setup));
}

function ok(state: GameState, actorId: number, action: Command['action']) {
  const res = exec(state, actorId, action);
  if (!res.ok) throw new Error(`Expected ok for ${action.type}, got ${res.reason}`);
  return res;
}

type PlanAuditOptions = {
  subcase?: string;
  fixtureKind?: FixtureKind;
  seed?: number;
  mode?: AuditMode;
  memory?: readonly RejectedCitySite[];
  extraLegality?: Record<string, unknown>;
  beforeAfterDiff?: Record<string, unknown> | null;
};

/** Assert main entry `planNext` and read-only `planNextWithTrace` always return identical commands, and record §6.2(4) audit row. */
function planVerified(view: PlayerView, query: RuleQueries, opts: PlanAuditOptions = {}) {
  const memory = opts.memory ?? [];
  const main = planNext(view, query, memory);
  const { command, trace } = planNextWithTrace(view, query, memory);
  const mainEqualsTrace = JSON.stringify(command) === JSON.stringify(main);
  expect(command).toEqual(main);
  const independentWarChecks = evaluateIndependentRouteBWarChecks(view, query, trace, command);

  if (auditEnabled) {
    const caseId = currentCaseId();
    pushAuditRow({
      caseId,
      subcase: nextSubcaseLabel(caseId, opts.subcase),
      entryPoint: 'planNext+planNextWithTrace',
      mode: opts.mode ?? 'plan-only',
      synthetic: true,
      fixtureKind: opts.fixtureKind ?? 'synthetic-view-patch',
      gameplayVersion: view.gameplayVersion ?? null,
      seed: opts.seed ?? 2027,
      round: view.round,
      actorId: view.playerId,
      commandSeq: view.commandSeq,
      personality: view.economy.player.personality,
      route: trace.context.route,
      mainEqualsTrace,
      progressSources: summarizeProgressSources(trace),
      round1Restriction: trace.round1Restriction as unknown as Record<string, unknown> | null,
      stages: { ...trace.stages },
      legality: {
        activeCallToArmsCount: activeViewCallToArms(view).length,
        ...(opts.extraLegality ?? {}),
      },
      candidatesAndSkips: summarizeCandidatesAndSkips(trace),
      warCategory: classifyWarCategory(command, trace, independentWarChecks),
      independentWarChecks,
      finalCommand: command,
      finalStage: trace.selected?.stage ?? null,
      finalSource: trace.selected?.source ?? null,
      beforeAfterDiff: opts.beforeAfterDiff ?? null,
    });
  }
  return { command, trace };
}

/** Plan with `planNext`+`planNextWithTrace`, execute on authoritative state via `step()`, and record full before/after diff row. */
function execPlanned(
  state: GameState,
  view: PlayerView,
  query: RuleQueries,
  opts: Omit<PlanAuditOptions, 'mode' | 'beforeAfterDiff'> = {},
) {
  const memory = opts.memory ?? [];
  const main = planNext(view, query, memory);
  const { command, trace } = planNextWithTrace(view, query, memory);
  const mainEqualsTrace = JSON.stringify(command) === JSON.stringify(main);
  expect(command).toEqual(main);
  const independentWarChecks = evaluateIndependentRouteBWarChecks(view, query, trace, command);

  const before = snapshotStateForDiff(state, command.actorId);
  const res = step(state, command, contentFor(state.setup));
  if (!res.ok) throw new Error(`Expected planned ${command.action.type} to succeed, got ${res.reason}`);
  const after = snapshotStateForDiff(res.state, command.actorId);
  const diff = computeStepDiff(before, after, res.events);

  if (auditEnabled) {
    const caseId = currentCaseId();
    pushAuditRow({
      caseId,
      subcase: nextSubcaseLabel(caseId, opts.subcase),
      entryPoint: 'planNext+planNextWithTrace',
      mode: 'executed',
      synthetic: true,
      fixtureKind: opts.fixtureKind ?? 'real-step-chain',
      gameplayVersion: view.gameplayVersion ?? null,
      seed: opts.seed ?? state.setup.seed,
      round: view.round,
      actorId: view.playerId,
      commandSeq: view.commandSeq,
      personality: view.economy.player.personality,
      route: trace.context.route,
      mainEqualsTrace,
      progressSources: summarizeProgressSources(trace),
      round1Restriction: trace.round1Restriction as unknown as Record<string, unknown> | null,
      stages: { ...trace.stages },
      legality: {
        activeCallToArmsCount: activeViewCallToArms(view).length,
        stepOk: true,
        stepReason: null,
        ...(opts.extraLegality ?? {}),
      },
      candidatesAndSkips: summarizeCandidatesAndSkips(trace),
      warCategory: classifyWarCategory(command, trace, independentWarChecks),
      independentWarChecks,
      finalCommand: command,
      finalStage: trace.selected?.stage ?? null,
      finalSource: trace.selected?.source ?? null,
      beforeAfterDiff: diff,
    });
  }
  return { command, trace, state: res.state, events: res.events, diff };
}

/** Verify `planFaithAction` equals `planFaithActionWithTrace().action` and record §6.2(4) audit row. */
function planFaithVerified(
  view: PlayerView,
  opts: { subcase?: string; fixtureKind?: FixtureKind; seed?: number; extraLegality?: Record<string, unknown> } = {},
) {
  const main = planFaithAction(view);
  const traced = planFaithActionWithTrace(view);
  const mainEqualsTrace = JSON.stringify(main) === JSON.stringify(traced.action);
  expect(traced.action).toEqual(main);

  if (auditEnabled) {
    const caseId = currentCaseId();
    pushAuditRow({
      caseId,
      subcase: nextSubcaseLabel(caseId, opts.subcase),
      entryPoint: 'planFaithAction+planFaithActionWithTrace',
      mode: main ? 'plan-only' : 'not-triggered',
      synthetic: true,
      fixtureKind: opts.fixtureKind ?? 'synthetic-state-setup',
      gameplayVersion: view.gameplayVersion ?? null,
      seed: opts.seed ?? 2027,
      round: view.round,
      actorId: view.playerId,
      commandSeq: view.commandSeq,
      personality: view.economy.player.personality,
      route: (view.gameplayVersion ?? 0) >= 30 ? 'B' : 'legacy-lt-v30',
      mainEqualsTrace,
      progressSources: null,
      round1Restriction: null,
      stages: { faith: main ? 'selected' : 'checked-none' },
      legality: { ...(opts.extraLegality ?? {}) },
      candidatesAndSkips: { spreads: traced.spreads },
      warCategory: 'none',
      independentWarChecks: [],
      finalCommand: main,
      finalStage: main ? 'faith' : null,
      finalSource: main ? (main.type === 'SpreadFaith' ? 'faith-spread' : main.type) : null,
      beforeAfterDiff: null,
    });
  }
  return main;
}

/** Plan with `planFaithAction`+`planFaithActionWithTrace`, execute via `step()`, and record exact before/after diff. */
function execFaithPlanned(
  state: GameState,
  view: PlayerView,
  opts: { subcase?: string; fixtureKind?: FixtureKind; extraLegality?: Record<string, unknown> } = {},
) {
  const main = planFaithAction(view);
  const traced = planFaithActionWithTrace(view);
  const mainEqualsTrace = JSON.stringify(main) === JSON.stringify(traced.action);
  expect(traced.action).toEqual(main);
  if (!main) throw new Error('Expected planFaithAction to return an action');

  const command: Command = { actorId: view.playerId, expectedSeq: view.commandSeq, action: main };
  const before = snapshotStateForDiff(state, command.actorId);
  const res = step(state, command, contentFor(state.setup));
  if (!res.ok) throw new Error(`Expected planned faith ${main.type} to succeed, got ${res.reason}`);
  const after = snapshotStateForDiff(res.state, command.actorId);
  const diff = computeStepDiff(before, after, res.events);

  if (auditEnabled) {
    const caseId = currentCaseId();
    pushAuditRow({
      caseId,
      subcase: nextSubcaseLabel(caseId, opts.subcase),
      entryPoint: 'planFaithAction+planFaithActionWithTrace',
      mode: 'executed',
      synthetic: true,
      fixtureKind: opts.fixtureKind ?? 'real-step-chain',
      gameplayVersion: view.gameplayVersion ?? null,
      seed: state.setup.seed,
      round: view.round,
      actorId: view.playerId,
      commandSeq: view.commandSeq,
      personality: view.economy.player.personality,
      route: (view.gameplayVersion ?? 0) >= 30 ? 'B' : 'legacy-lt-v30',
      mainEqualsTrace,
      progressSources: null,
      round1Restriction: null,
      stages: { faith: 'selected' },
      legality: { stepOk: true, stepReason: null, ...(opts.extraLegality ?? {}) },
      candidatesAndSkips: { spreads: traced.spreads },
      warCategory: 'none',
      independentWarChecks: [],
      finalCommand: command,
      finalStage: 'faith',
      finalSource: main.type === 'SpreadFaith' ? 'faith-spread' : main.type,
      beforeAfterDiff: diff,
    });
  }
  return { action: main, state: res.state, events: res.events, diff };
}

function recordRefereeNegative(
  state: GameState,
  actorId: number,
  action: Command['action'],
  subcase: string,
  extraLegality: Record<string, unknown> = {},
) {
  const res = exec(state, actorId, action);
  expect(res.ok).toBe(false);
  if (auditEnabled) {
    const caseId = currentCaseId();
    pushAuditRow({
      caseId,
      subcase: nextSubcaseLabel(caseId, subcase),
      entryPoint: 'referee-step',
      mode: 'referee-negative',
      synthetic: true,
      fixtureKind: 'synthetic-state-setup',
      gameplayVersion: state.setup.gameplayVersion ?? null,
      seed: state.setup.seed,
      round: state.round,
      actorId,
      commandSeq: state.commandSeq,
      personality: state.players[actorId]?.personality ?? null,
      route: 'B',
      mainEqualsTrace: null,
      progressSources: null,
      round1Restriction: null,
      stages: null,
      legality: { stepOk: false, stepReason: res.ok ? null : res.reason, ...extraLegality },
      candidatesAndSkips: null,
      warCategory: 'none',
      independentWarChecks: [],
      finalCommand: { actorId, expectedSeq: state.commandSeq, action },
      finalStage: 'referee-negative',
      finalSource: 'referee-rejected-as-expected',
      beforeAfterDiff: null,
    });
  }
  return res;
}

afterAll(() => {
  const outPath = process.env.W5_AUDIT_OUT;
  if (!outPath) return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${auditRows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const indexPath = process.env.W5_AUDIT_INDEX_OUT ?? outPath.replace(/\.jsonl$/i, '-index.json');
  const byCase: Record<string, {
    rowCount: number;
    rowNumbers: number[];
    modes: Record<AuditMode, number>;
    entryPoints: Record<string, number>;
    warCategories: Record<WarCategory, number>;
    sources: Record<string, number>;
    mainTraceMismatches: number;
    independentQualificationMismatches: number;
    independentLostLegacyAt85: number;
    independentRouteAAdded: number;
  }> = {};

  for (const id of ALL_32_CASE_IDS) {
    byCase[id] = {
      rowCount: 0,
      rowNumbers: [],
      modes: { 'plan-only': 0, executed: 0, 'referee-negative': 0, 'not-triggered': 0 },
      entryPoints: {},
      warCategories: {
        none: 0,
        'legacy-declare-war': 0,
        'v30-urgent-war-legacy-promoted': 0,
        'route-a-only-added': 0,
        'call-to-arms-join': 0,
        'call-to-arms-refuse': 0,
      },
      sources: {},
      mainTraceMismatches: 0,
      independentQualificationMismatches: 0,
      independentLostLegacyAt85: 0,
      independentRouteAAdded: 0,
    };
  }

  for (const row of auditRows) {
    const bucket = byCase[row.caseId] ?? (byCase[row.caseId] = {
      rowCount: 0,
      rowNumbers: [],
      modes: { 'plan-only': 0, executed: 0, 'referee-negative': 0, 'not-triggered': 0 },
      entryPoints: {},
      warCategories: {
        none: 0,
        'legacy-declare-war': 0,
        'v30-urgent-war-legacy-promoted': 0,
        'route-a-only-added': 0,
        'call-to-arms-join': 0,
        'call-to-arms-refuse': 0,
      },
      sources: {},
      mainTraceMismatches: 0,
      independentQualificationMismatches: 0,
      independentLostLegacyAt85: 0,
      independentRouteAAdded: 0,
    });
    bucket.rowCount++;
    bucket.rowNumbers.push(row.rowIndex);
    bucket.modes[row.mode]++;
    bucket.entryPoints[row.entryPoint] = (bucket.entryPoints[row.entryPoint] ?? 0) + 1;
    bucket.warCategories[row.warCategory]++;
    if (row.finalSource) bucket.sources[row.finalSource] = (bucket.sources[row.finalSource] ?? 0) + 1;
    if (row.mainEqualsTrace === false) bucket.mainTraceMismatches++;
    for (const c of row.independentWarChecks) {
      if (!c.matchesTraceLegacy || !c.matchesTraceUrgent) bucket.independentQualificationMismatches++;
      if (c.independentLostLegacyAt85) bucket.independentLostLegacyAt85++;
      if (c.independentRouteAAdded) bucket.independentRouteAAdded++;
    }
  }

  const missingCases = ALL_32_CASE_IDS.filter(id => byCase[id].rowCount === 0);
  const summary = {
    schema: 'w5-batch2-sec6.2.4-audit-index.v1',
    route: 'B',
    totalRows: auditRows.length,
    casesExpected: ALL_32_CASE_IDS.length,
    casesCovered: ALL_32_CASE_IDS.length - missingCases.length,
    missingCases,
    totals: {
      modes: {
        executed: auditRows.filter(r => r.mode === 'executed').length,
        'plan-only': auditRows.filter(r => r.mode === 'plan-only').length,
        'referee-negative': auditRows.filter(r => r.mode === 'referee-negative').length,
        'not-triggered': auditRows.filter(r => r.mode === 'not-triggered').length,
      },
      warCategories: {
        'legacy-declare-war': auditRows.filter(r => r.warCategory === 'legacy-declare-war').length,
        'v30-urgent-war-legacy-promoted': auditRows.filter(r => r.warCategory === 'v30-urgent-war-legacy-promoted').length,
        'route-a-only-added': auditRows.filter(r => r.warCategory === 'route-a-only-added').length,
        'call-to-arms-join': auditRows.filter(r => r.warCategory === 'call-to-arms-join').length,
        'call-to-arms-refuse': auditRows.filter(r => r.warCategory === 'call-to-arms-refuse').length,
      },
      mainTraceMismatches: Object.values(byCase).reduce((s, b) => s + b.mainTraceMismatches, 0),
      independentQualificationMismatches: Object.values(byCase).reduce((s, b) => s + b.independentQualificationMismatches, 0),
      independentLostLegacyAt85: Object.values(byCase).reduce((s, b) => s + b.independentLostLegacyAt85, 0),
      independentRouteAAdded: Object.values(byCase).reduce((s, b) => s + b.independentRouteAAdded, 0),
    },
    byCase,
  };
  writeFileSync(indexPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
});

function findLandTile(
  state: GameState,
  predicate: (pos: Hex, index: number) => boolean,
): Hex {
  const occupiedCities = new Set(Object.values(state.cities).map(c => hexToIndex(c.position, state.map)));
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || occupiedCities.has(i)) continue;
    const pos = indexToHex(i, state.map);
    if (predicate(pos, i)) return pos;
  }
  throw new Error('No matching land tile found');
}

function findTileAtExactDistance(state: GameState, origin: Hex, dist: number, exclude: Hex[] = []): Hex {
  const occupiedCities = new Set(Object.values(state.cities).map(c => hexToIndex(c.position, state.map)));
  const excluded = new Set(exclude.map(pos => hexToIndex(pos, state.map)));
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || occupiedCities.has(i) || excluded.has(i)) continue;
    const pos = indexToHex(i, state.map);
    if (hexDistance(origin, pos, state.map) === dist) return pos;
  }
  // Fallback allowing non-ocean even if city-free check tightened
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean') continue;
    const pos = indexToHex(i, state.map);
    if (hexDistance(origin, pos, state.map) === dist) return pos;
  }
  throw new Error(`No tile at exact distance ${dist}`);
}

/** Silence unrelated early-return systems (policies, leaders, world, relations, seasons, gyms, etc.) so Steps 3–8 are cleanly isolated. */
function quietExpansionForActor(state: GameState, actorId: number, options: { allowRelations?: boolean } = {}) {
  const player = state.players[actorId];
  player.research.techId = 'domestication';
  const exp = state.expansion!;
  if (exp.policies?.[actorId]) {
    exp.policies[actorId].charterId = 'gymCode';
    exp.policies[actorId].adopted = [];
    exp.policies[actorId].slotted = [];
    exp.policies[actorId].freeSwap = false;
    exp.policies[actorId].government = 'gymLeague';
    exp.policies[actorId].governmentFreeSwap = false;
  }
  if (exp.leaders?.players[actorId]) {
    exp.leaders.players[actorId].recruited = 3;
    exp.leaders.players[actorId].readyAtRound = 999;
    exp.leaders.players[actorId].uniqueCityIds = Object.keys(state.cities).map(Number);
  }
  if (exp.opening?.objectives[actorId]) {
    exp.opening.objectives[actorId] = [...OBJECTIVE_IDS];
  }
  // Prevent MakeOffering / SummonPhantom from firing unless specifically enabled by a test.
  const civPlayer = exp.civilization.players[actorId];
  civPlayer.hallOfFame = CIVILIZATION_CONTENT.phantoms.definitions.map(d => d.id);
  civPlayer.summonedPhantomIds = CIVILIZATION_CONTENT.phantoms.definitions.map(d => d.id);
  civPlayer.activePhantoms = [];
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === actorId) {
      civPlayer.offeredThisRoundByCity[city.id] = 'food';
    }
  }
  // Move sanctuaries far or owned by another player so EstablishSanctuary doesn't fire.
  for (const site of exp.civilization.sanctuaries) {
    if (site.ownerId === null) site.ownerId = actorId === 0 ? 1 : 0;
  }
  if (!options.allowRelations) {
    for (const rel of Object.values(exp.civilization.relations)) {
      rel.allianceLastProposalRound = state.round;
      rel.tradeSinceRound = 1;
    }
  }
  // Keep units idle unless the test specifically needs unit actions, and give cities non-empty queues.
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId === actorId) unit.actionLeft = 0;
  }
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === actorId && !city.queue.length) {
      city.queue.push({ id: 9000 + city.id, progress: 0, item: { kind: 'building', defId: 'pasture' } });
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Build the §5.1 competition fixture:
 * - v30, simple-v1, round 2, actor 0 (`personality`), opponent 1 (乙), opponent 2 (丙).
 * - Own mature source HQ `S` (faith 0 converted R1) and independent visible own city `T` within 8 of `S`.
 * - Actor 0 founded faith 0 with non-missionaries tenets (`['shrineGold', 'harmony']`) so SpreadFaith(T) costs 20.
 * - Opponent 1 has a known city at distance 5 from actor 0's combat units; N=4 remembered pokemon for opponent 1.
 * - Actor 0 has `ownCombat` pokemon (default 5 for aggressive, 8 for expansion/conservative).
 * - `withT = true` sets offeringPoints = 20 (T legal competition); `withT = false` sets 19 (no competition).
 */
function makeCompetitionFixture(options: {
  personality: AiPersonality;
  withT: boolean;
  ownCombat?: number;
  enemyCombat?: number;
  enemyCityDistance?: number;
  eraProgression?: EraProgression;
  watchPercent?: number;
  watchRoute?: 'pokedex' | 'conquest' | 'origin' | 'championship' | 'contest' | 'faith';
}) {
  const {
    personality,
    withT,
    ownCombat = personality === 'aggressive' ? 5 : 8,
    enemyCombat = 4,
    enemyCityDistance = 5,
    eraProgression = 'simple-v1',
    watchPercent,
    watchRoute = 'pokedex',
  } = options;

  const state = createGame(makeSetup(30, [personality, 'expansion', 'conservative'], eraProgression, 2027));
  const content = contentFor(state.setup);
  state.round = 2;
  state.activePlayerId = 0;

  const hq0Id = state.players[0].headquartersCityId;
  const hq0 = state.cities[hq0Id];
  const hq1Id = state.players[1].headquartersCityId;

  // Move opponent 1's HQ to exact distance `enemyCityDistance` from actor 0's HQ (and register in lastKnownCities).
  const enemyPos = findTileAtExactDistance(state, hq0.position, enemyCityDistance);
  state.cities[hq1Id].position = { ...enemyPos };

  // Add independent own city T at distance 2 from S (within 8, unconverted).
  const posT = findTileAtExactDistance(state, hq0.position, 2, [enemyPos]);
  const cityTId = 500;
  state.cities[cityTId] = createCity(cityTId, 0, posT, false);

  // Set up faith 0 (non-missionaries -> spread cost 20 on own city T) with mature source HQ0.
  const faith = state.expansion!.faith!;
  faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
  faith.cityFaith[hq0Id] = 0;
  faith.pressure[hq0Id] = { 0: 100 };
  faith.convertedAtRound![hq0Id] = 1;
  faith.spreadsThisRound = {};

  // Clear existing units and place exact M own pokemon at hq0 (distance `enemyCityDistance` from enemy HQ)
  // and exact N enemy pokemon for opponent 1 (remembered).
  state.units = {};
  for (let i = 0; i < ownCombat; i++) {
    state.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...hq0.position }, content);
  }
  for (let i = 0; i < enemyCombat; i++) {
    state.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...enemyPos }, content);
  }
  // Give opponent 2 a unit far away so it stays alive cleanly.
  const hq2 = state.cities[state.players[2].headquartersCityId];
  state.units[300] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 300, 2, { ...hq2.position }, content);

  state.players[0].gold = 60; // below purify reserve unless test raises it
  state.expansion!.civilization.players[0].offeringPoints = withT ? 20 : 19;

  quietExpansionForActor(state, 0);
  refreshKnowledge(state, content);

  // Ensure opponent 1's HQ and N enemy pokemon are in actor 0's knowledge (no hidden cheat).
  state.knowledge[0].lastKnownCities[hq1Id] = {
    ownerId: 1,
    position: { ...enemyPos },
    lastSeenRound: state.round,
    headquartersOf: 1,
  };
  for (let i = 0; i < enemyCombat; i++) {
    state.knowledge[0].lastKnownUnits[200 + i] = {
      kind: 'pokemon',
      speciesId: 'pikachu',
      ownerId: 1,
      position: { ...enemyPos },
      lastSeenRound: state.round,
    };
  }

  const view = observe(state, 0, content);
  if (watchPercent !== undefined) {
    view.expansion!.victoryWatch = [{ playerId: 1, route: watchRoute, percent: watchPercent, round: 1 }];
  } else {
    view.expansion!.victoryWatch = [];
  }

  return { state, view, content, query: queryFor(state), hq0Id, hq1Id, cityTId, enemyPos };
}

describe('W5 second batch (v30 A3/A4 Route B): all 32 scenarios (F1–F7, D1–D7, X1, N1–N17)', () => {
  // =========================================================================
  // Part 1: Preserved 15 scenarios (F1–F7, D1–D7, X1)
  // =========================================================================

  test('F1: multi-faith purify aggregation uses single-faith max >= 50 (C3-1); 30+20 and 49+49 skip, 50+1 purifies even when unfounded', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 2;
    const hq0 = state.players[0].headquartersCityId;
    const faith = state.expansion!.faith!;
    // Actor 0 has NOT founded a faith; founders 1 and 2 exist.
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    state.players[0].gold = 70;
    quietExpansionForActor(state, 0);

    // Case 1: 30 + 20 (sum 50, max 30) -> does NOT purify.
    faith.pressure[hq0] = { 1: 30, 2: 20 };
    refreshKnowledge(state, content);
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-pressure-threshold');

    // Case 2: 49 + 49 (sum 98, max 49) -> does NOT purify.
    faith.pressure[hq0] = { 1: 49, 2: 49 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.maxForeignPressure).toBe(49);
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-pressure-threshold');

    // Case 3: 50 + 1 (max 50) -> purifies once; after step gold=30, pressures become 15 and deleted (0).
    faith.pressure[hq0] = { 1: 50, 2: 1 };
    const execF1 = execPlanned(state, observe(state, 0, content), queryFor(state), { subcase: 'purify-50plus1-unfounded' });
    expect(execF1.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
    expect(execF1.trace.selected?.source).toBe('v30-purify-normal');
    const after = execF1.state;
    expect(after.players[0].gold).toBe(30);
    expect(after.expansion!.faith!.pressure[hq0][1]).toBe(15);
    expect(after.expansion!.faith!.pressure[hq0][2]).toBeUndefined();

    // Case 4: no foreign pressure on own city, high foreign pressure on enemy city -> never purifies enemy city.
    const hq1 = state.players[1].headquartersCityId;
    faith.pressure[hq0] = {};
    faith.pressure[hq1] = { 2: 120 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq1]?.purify).toBeUndefined();
  });

  test('F2: purify gold reserve (39/40/69/70), 3-round cooldown (R+2 vs R+3), and detach boundary (84->49 vs 85->50)', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 5;
    const hq0 = state.players[0].headquartersCityId;
    const faith = state.expansion!.faith!;
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.pressure[hq0] = { 1: 50 };
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 39 gold: viewStatus not ok (purify-gold)
    state.players[0].gold = 39;
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('view-status-not-ok');
    expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-gold' });

    // 40 and 69 gold: viewStatus ok, skipped due to 30g reserve
    for (const gold of [40, 69]) {
      state.players[0].gold = gold;
      r = planVerified(observe(state, 0, content), queryFor(state));
      expect(r.command.action.type).not.toBe('PurifyCity');
      expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: true, gold: 40 });
      expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-gold-reserve');
    }

    // 70 gold with cooldown active at R+2 vs ready at R+3
    state.players[0].gold = 70;
    faith.purifiedAtRound![hq0] = 3; // ready at round 6
    state.round = 5; // R+2
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-cooldown' });

    state.round = 6; // R+3
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });

    // Detach boundary: 84 -> 49 detaches; 85 -> 50 does NOT detach.
    for (const [beforePressure, expectedDetached] of [[84, true], [85, false]] as const) {
      const s = structuredClone(state);
      s.expansion!.faith!.pressure[hq0] = { 1: beforePressure };
      s.expansion!.faith!.cityFaith[hq0] = 1;
      s.expansion!.faith!.convertedAtRound![hq0] = 2;
      const res = execPlanned(s, observe(s, 0, content), queryFor(s), { subcase: `detach-pressure-${beforePressure}` });
      expect(res.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
      expect(res.state.expansion!.faith!.pressure[hq0][1]).toBe(beforePressure - FAITH_V30_TUNING.purifyPressureReduction);
      expect(res.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
        type: 'CityPurified', cityId: hq0, detached: expectedDetached,
      }));
      expect(cityFaith(res.state, hq0)).toBe(expectedDetached ? null : 1);
    }
  });

  test('F3: faith >=75% city priority, multi-city gold 70/109/110, mixed-founder non-stitching, pokedex-only control, permutation stability', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const posCity2 = findTileAtExactDistance(state, state.cities[hq0].position, 2);
    const posCity9 = findTileAtExactDistance(state, state.cities[hq0].position, 4, [posCity2]);
    // Replace own cities with explicit IDs 2 and 9 for exact spec clarity.
    delete state.cities[hq0];
    state.cities[2] = createCity(2, 0, posCity2, true);
    state.cities[9] = createCity(9, 0, posCity9, false);
    state.players[0].headquartersCityId = 2;

    const faith = state.expansion!.faith!;
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    // City 9 has founder 1 pressure 50; city 2 has unwarned founder 2 pressure 90.
    faith.pressure[9] = { 1: 50 };
    faith.pressure[2] = { 2: 90 };
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // Helper view with explicit faithProgress
    const viewWith = (gold: number, faithProg: Record<number, number>, watch: PlayerView['expansion'] extends infer E ? E extends { victoryWatch?: infer W } ? W : never : never = []) => {
      state.players[0].gold = gold;
      const v = observe(state, 0, content);
      v.expansion!.faith!.faithProgress = faithProg;
      v.expansion!.victoryWatch = watch;
      return v;
    };

    // 1. Founder 1 faith 75% -> city 9 beats city 2 despite 50 < 90.
    let r = planVerified(viewWith(70, { 1: 75, 2: 20 }), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 9 });
    expect(r.trace.selected?.source).toBe('v30-purify-faith-priority');

    // 2. Multi-city recompute: 109 gold purifies city 9 -> leaves 69 -> cannot purify city 2.
    state.players[0].gold = 109;
    const after109 = ok(state, 0, { type: 'PurifyCity', cityId: 9 }).state;
    expect(after109.players[0].gold).toBe(69);
    const vAfter109 = observe(after109, 0, content);
    vAfter109.expansion!.faith!.faithProgress = { 1: 75, 2: 20 };
    expect(planVerified(vAfter109, queryFor(after109)).command.action.type).not.toBe('PurifyCity');

    // 3. 110 gold purifies city 9 -> leaves 70 -> next command purifies city 2 -> leaves 30!
    state.players[0].gold = 110;
    const after110 = ok(state, 0, { type: 'PurifyCity', cityId: 9 }).state;
    expect(after110.players[0].gold).toBe(70);
    const vAfter110 = observe(after110, 0, content);
    vAfter110.expansion!.faith!.faithProgress = { 1: 75, 2: 20 };
    const second = execPlanned(after110, vAfter110, queryFor(after110), { subcase: 'gold-110-second-purify-city2', fixtureKind: 'synthetic-view-patch' });
    expect(second.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    expect(second.trace.selected?.source).toBe('v30-purify-normal');
    expect(second.state.players[0].gold).toBe(30);

    // 4. Founder 1 faith drops to 74%, or only pokedex 90% -> city 2 (pressure 90) wins!
    r = planVerified(viewWith(70, { 1: 74, 2: 20 }), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    r = planVerified(viewWith(70, { 1: 40, 2: 20 }, [{ playerId: 1, route: 'pokedex', percent: 90, round: 2 }]), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });

    // 5. Mixed city: founder 1 faith 80% with pressure 10 + founder 2 faith 20% with pressure 60 -> NOT faith priority!
    faith.pressure[9] = { 1: 10, 2: 60 };
    faith.pressure[2] = { 2: 70 };
    r = planVerified(viewWith(70, { 1: 80, 2: 20 }), queryFor(state));
    expect(r.trace.cities[9]?.purify?.isFaithThreatPriority).toBe(false);
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });

    // 6. Exact tie breaks by lowest cityId and is permutation-invariant.
    faith.pressure[9] = { 2: 65 };
    faith.pressure[2] = { 2: 65 };
    const vOrig = viewWith(70, { 1: 20, 2: 20 });
    const vShuffled = structuredClone(vOrig);
    vShuffled.economy.cities.reverse();
    expect(planVerified(vOrig, queryFor(state)).command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    expect(planVerified(vShuffled, queryFor(state)).command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
  });

  test('F4: foreign city spread stops at pressureCap 150 (149 kept), skips to secondary city, and never leaks hidden foreign pressure', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const hq0Pos = state.cities[hq0].position;
    const posA = findTileAtExactDistance(state, hq0Pos, 2);
    const posB = findTileAtExactDistance(state, hq0Pos, 2, [posA]);
    state.cities[601] = createCity(601, 1, posA, false);
    state.cities[602] = createCity(602, 1, posB, false);
    // Keep both visible via nearby own unit
    state.units[801] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 801, 0, { ...posA }, content);
    state.units[802] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 802, 0, { ...posB }, content);

    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 1;
    faith.cityFaith[601] = 1;
    faith.cityFaith[602] = 1;
    state.expansion!.civilization.players[0].offeringPoints = 40;
    quietExpansionForActor(state, 0);

    // 149 -> kept and selected (higher ownPressure than 602's 20).
    faith.pressure[601] = { 0: 149, 1: 150 };
    faith.pressure[602] = { 0: 20, 1: 100 };
    refreshKnowledge(state, content);
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 601 });
    expect(r.trace.cities[601]?.spread?.reason).toBe('not-capped');

    // 150 on 601 -> skips 601 (`foreign-city-capped-unknown`) and selects secondary city 602!
    faith.pressure[601] = { 0: 150, 1: 150 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 602 });
    expect(r.trace.cities[601]?.spread?.reason).toBe('foreign-city-capped-unknown');

    // Paired authoritative states: hidden foreign pressure 150 vs 115 on city 601 (remove 602) -> identical view & identical command (no SpreadFaith)!
    delete state.cities[602];
    const sHidden150 = structuredClone(state);
    const sHidden115 = structuredClone(state);
    sHidden150.expansion!.faith!.pressure[601] = { 0: 150, 1: 150 };
    sHidden115.expansion!.faith!.pressure[601] = { 0: 150, 1: 115 };
    const v150 = observe(sHidden150, 0, content);
    const v115 = observe(sHidden115, 0, content);
    expect(v150).toEqual(v115);
    const res150 = planVerified(v150, queryFor(sHidden150));
    const res115 = planVerified(v115, queryFor(sHidden115));
    expect(res150.command).toEqual(res115.command);
    expect(res150.command.action.type).not.toBe('SpreadFaith');
    expect(res150.trace.cities[601]?.spread?.reason).toBe('foreign-city-capped-unknown');
  });

  test('F5: own city at cap 150 — tie stops, purify->115 enables convert-now, smaller non-current founder blocks, empty row converts, missing key reports insufficient-data', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const posOwn = findTileAtExactDistance(state, state.cities[hq0].position, 2);
    const ownC = 610;
    state.cities[ownC] = createCity(ownC, 0, posOwn, false);

    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'pilgrims'], foundedRound: 1 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 1;
    faith.cityFaith[ownC] = 1;
    faith.pressure[ownC] = { 0: 150, 1: 150 };
    state.expansion!.civilization.players[0].offeringPoints = 40;
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. Tied at 150 with current foreign faith 1, purify unavailable (gold 69) -> stops (`current-faith-tied`), even though 0 < 1!
    state.players[0].gold = 69;
    const r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('SpreadFaith');
    expect(r.trace.cities[ownC]?.spread?.reason).toBe('current-faith-tied');

    // 2. Purify available (gold 70) -> Step 3 purifies -> foreign drops 150->115 (stays faith 1, NOT detached) -> next command spreads and converts immediately!
    state.players[0].gold = 70;
    const purExecF5 = execPlanned(state, observe(state, 0, content), queryFor(state), { subcase: 'purify-150-to-115' });
    expect(purExecF5.command.action).toEqual({ type: 'PurifyCity', cityId: ownC });
    const afterPurify = purExecF5.state;
    expect(afterPurify.expansion!.faith!.pressure[ownC][1]).toBe(115);
    expect(cityFaith(afterPurify, ownC)).toBe(1);
    const nextCmd = execPlanned(afterPurify, observe(afterPurify, 0, content), queryFor(afterPurify), { subcase: 'spread-converts-after-purify' });
    expect(nextCmd.command.action).toEqual({ type: 'SpreadFaith', cityId: ownC });
    expect(nextCmd.trace.cities[ownC]?.spread?.reason).toBe('can-convert-now');
    expect(cityFaith(nextCmd.state, ownC)).toBe(0);

    // 3. Another non-current founder with smaller founderId also at 150 (test as actor 2 with founder 0 at 150, current 1 at 115) -> does NOT spread (`other-founder-wins-tie`)!
    const sTie = structuredClone(state);
    sTie.activePlayerId = 2;
    const hq2 = sTie.players[2].headquartersCityId;
    const pos2 = findTileAtExactDistance(sTie, sTie.cities[hq2].position, 2);
    sTie.cities[611] = createCity(611, 2, pos2, false);
    sTie.expansion!.faith!.cityFaith[hq2] = 2;
    sTie.expansion!.faith!.pressure[hq2] = { 2: 100 };
    sTie.expansion!.faith!.convertedAtRound![hq2] = 1;
    sTie.expansion!.faith!.cityFaith[611] = 1;
    sTie.expansion!.faith!.pressure[611] = { 2: 150, 0: 150, 1: 115 };
    sTie.players[2].gold = 50; // no purify
    sTie.expansion!.civilization.players[2].offeringPoints = 40;
    quietExpansionForActor(sTie, 2);
    refreshKnowledge(sTie, content);
    const rTie = planVerified(observe(sTie, 2, content), queryFor(sTie));
    expect(rTie.command.action.type).not.toBe('SpreadFaith');
    expect(rTie.trace.cities[611]?.spread?.reason).toBe('other-founder-wins-tie');

    // 4. Synthetic views on ownC: no current faith + empty array `[]` -> `can-convert-now` & spreads;
    //    missing city key -> `insufficient-data` & skips;
    //    foreign current faith without positive entry -> `insufficient-data` & skips.
    const baseView = observe(state, 0, content);
    baseView.economy.player.gold = 50; // disable purify
    delete baseView.expansion!.faith!.cityFaith[ownC];
    baseView.expansion!.faith!.ownPressure[ownC] = 150;
    baseView.expansion!.faith!.ownCityForeignPressure![ownC] = [];
    const rEmpty = planVerified(baseView, queryFor(state));
    expect(rEmpty.command.action).toEqual({ type: 'SpreadFaith', cityId: ownC });
    expect(rEmpty.trace.cities[ownC]?.spread?.reason).toBe('can-convert-now');

    const vMissingKey = structuredClone(baseView);
    delete vMissingKey.expansion!.faith!.ownCityForeignPressure![ownC];
    const rMissing = planVerified(vMissingKey, queryFor(state));
    expect(rMissing.command.action.type).not.toBe('SpreadFaith');
    expect(rMissing.trace.cities[ownC]?.spread?.reason).toBe('insufficient-data');

    const vMissingCurrentEntry = structuredClone(baseView);
    vMissingCurrentEntry.expansion!.faith!.cityFaith[ownC] = 1;
    vMissingCurrentEntry.expansion!.faith!.ownCityForeignPressure![ownC] = [];
    const rMissingCurrent = planVerified(vMissingCurrentEntry, queryFor(state));
    expect(rMissingCurrent.command.action.type).not.toBe('SpreadFaith');
    expect(rMissingCurrent.trace.cities[ownC]?.spread?.reason).toBe('insufficient-data');
  });

  test('F6: spread legality negatives (unfounded, neutral, own faith, remembered-only, explored-only, dist 8/9, age 0/1, repeat, other target, purify cooldown isolation)', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 4;
    const hq0 = state.players[0].headquartersCityId;
    const hq0Pos = state.cities[hq0].position;
    state.expansion!.civilization.players[0].offeringPoints = 60;
    quietExpansionForActor(state, 0);

    // Unfounded -> cannot spread
    const pos2 = findTileAtExactDistance(state, hq0Pos, 2);
    state.cities[620] = createCity(620, 1, pos2, false);
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos2 }, content);
    refreshKnowledge(state, content);
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'unfounded' })).toBeNull();

    // Found faith 0 with HQ converted on round 4 (age 0 -> blocked)
    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 4 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 4;
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'source-age-0' })).toBeNull();

    // Make HQ mature (age 1)
    faith.convertedAtRound![hq0] = 3;

    // Neutral city -> blocked
    state.cities[620].ownerId = null;
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'neutral-city' })).toBeNull();

    // Already own faith -> blocked
    state.cities[620].ownerId = 1;
    faith.cityFaith[620] = 0;
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'already-own-faith' })).toBeNull();
    delete faith.cityFaith[620];

    // Distance 9 -> blocked; distance 8 -> allowed!
    const pos9 = findTileAtExactDistance(state, hq0Pos, 9);
    const pos8 = findTileAtExactDistance(state, hq0Pos, 8);
    state.cities[620].position = { ...pos9 };
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos9 }, content);
    refreshKnowledge(state, content);
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'dist-9-blocked' })).toBeNull();

    state.cities[620].position = { ...pos8 };
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos8 }, content);
    refreshKnowledge(state, content);
    const vDist8 = observe(state, 0, content);
    expect(vDist8.cities.some(c => c.id === 620)).toBe(true);
    expect(viewSpreadTargetStatus(vDist8, { id: 620, ownerId: 1, position: pos8 }).ok).toBe(true);
    expect(planFaithVerified(vDist8, { subcase: 'dist-8-allowed' })).toEqual({ type: 'SpreadFaith', cityId: 620 });
    expect(planFaithActionWithTrace(vDist8).spreads[620]).toMatchObject({ eligible: true, selected: true });
    expect(planNext(vDist8, queryFor(state)).action).toEqual({ type: 'SpreadFaith', cityId: 620 });

    // Remembered-only city (in lastKnownCities, NOT currently visible): v30 AI must scout/see before spreading,
    // so both faith and top-level AI entry points + traces emit no spread action and city 620 never enters spread trace.
    // Core's `viewSpreadTargetStatus` visibility rule is verified by core tests; keep `rememberedStatus` in audit legality.
    delete state.units[820];
    refreshKnowledge(state, content);
    const vis = visibleTiles(state, 0, content);
    expect(vis.has(hexToIndex(pos8, state.map)!)).toBe(false);
    const vFog = observe(state, 0, content);
    expect(vFog.cities.some(c => c.id === 620)).toBe(false);
    expect(vFog.knowledge.lastKnownCities[620]).toMatchObject({ ownerId: 1, position: pos8, lastSeenRound: state.round });
    const rememberedStatus = viewSpreadTargetStatus(vFog, { id: 620, ownerId: 1, position: pos8 });
    expect(planFaithVerified(vFog, { subcase: 'remembered-only-skipped', extraLegality: { rememberedStatus } })).toBeNull();
    const rememberedFaithTrace = planFaithActionWithTrace(vFog);
    expect(rememberedFaithTrace.action).toBeNull();
    expect(rememberedFaithTrace.source).toBeNull();
    expect(Object.hasOwn(rememberedFaithTrace.spreads, 620)).toBe(false);
    const fogQuery = queryFor(state);
    const rememberedPlan = planNext(vFog, fogQuery);
    const rememberedPlanTraced = planNextWithTrace(vFog, fogQuery);
    expect(rememberedPlanTraced.command).toEqual(rememberedPlan);
    expect(rememberedPlan.action).toEqual({ type: 'EndTurn' });
    expect(rememberedPlanTraced.trace.stages.faith).toBe('checked-none');
    expect(rememberedPlanTraced.trace.cities[620]?.spread).toBeUndefined();

    // Explored-only city (not in lastKnownCities, not visible) -> also null
    delete state.knowledge[0].lastKnownCities[620];
    expect(planFaithVerified(observe(state, 0, content), { subcase: 'explored-only-skipped' })).toBeNull();

    // Repeat on same city blocked, another target city allowed
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos8 }, content);
    const posAlt = findTileAtExactDistance(state, hq0Pos, 3, [pos8]);
    state.cities[621] = createCity(621, 1, posAlt, false);
    state.units[821] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 821, 0, { ...posAlt }, content);
    refreshKnowledge(state, content);
    const spreadFirst = execFaithPlanned(state, observe(state, 0, content), { subcase: 'first-spread-620' });
    expect(spreadFirst.action).toEqual({ type: 'SpreadFaith', cityId: 620 });
    expect(planFaithVerified(observe(spreadFirst.state, 0, content), { subcase: 'second-spread-621-no-repeat' })).toEqual({ type: 'SpreadFaith', cityId: 621 });

    // Purify cooldown on city A does not block purifying city B
    const sPur = createGame(makeSetup(30));
    sPur.round = 4;
    const cA = sPur.players[0].headquartersCityId;
    const cB = 625;
    sPur.cities[cB] = createCity(cB, 0, findTileAtExactDistance(sPur, sPur.cities[cA].position, 2), false);
    sPur.expansion!.faith!.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    sPur.expansion!.faith!.pressure[cA] = { 1: 80 };
    sPur.expansion!.faith!.pressure[cB] = { 1: 60 };
    sPur.expansion!.faith!.purifiedAtRound![cA] = 3; // on cooldown until R6
    sPur.players[0].gold = 70;
    quietExpansionForActor(sPur, 0);
    refreshKnowledge(sPur, contentFor(sPur.setup));
    const purExec = execPlanned(sPur, observe(sPur, 0, contentFor(sPur.setup)), queryFor(sPur), { subcase: 'purify-cooldown-isolation-cB' });
    expect(purExec.command.action).toEqual({ type: 'PurifyCity', cityId: cB });
    expect(purExec.state.players[0].gold).toBe(30);
  });

  test('F7: spread cost across peace (20/15), war via DeclareWar and CallToArms (29/30 & 22/23) with actual execution/events/deduction, legal peace recalculation, purify constant 40g', () => {
    for (const [tierLabel, tenets, peaceCost, warCost, pressureGain] of [
      ['normal', ['shrineGold', 'harmony'] as [TenetId, TenetId], 20, 30, 40],
      ['missionaries', ['missionaries', 'shrineGold'] as [TenetId, TenetId], 15, 23, 50],
    ] as const) {
      const state = createGame(makeSetup(30));
      const content = contentFor(state.setup);
      state.round = 3;
      const hq0 = state.players[0].headquartersCityId;
      const pos1 = findTileAtExactDistance(state, state.cities[hq0].position, 2);
      const pos2 = findTileAtExactDistance(state, state.cities[hq0].position, 2, [pos1]);
      const pos3 = findTileAtExactDistance(state, state.cities[hq0].position, 3, [pos1, pos2]);
      state.cities[630] = createCity(630, 1, pos1, false);
      state.cities[631] = createCity(631, 1, pos2, false);
      state.cities[632] = createCity(632, 1, pos3, false);
      state.units[830] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 830, 0, { ...pos1 }, content);
      state.units[831] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 831, 0, { ...pos2 }, content);
      state.units[832] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 832, 0, { ...pos3 }, content);

      const faith = state.expansion!.faith!;
      faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets, foundedRound: 1 };
      faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
      faith.cityFaith[hq0] = 0;
      faith.pressure[hq0] = { 0: 100 };
      faith.convertedAtRound![hq0] = 1;
      // Pre-seed unconverted targets with 60 own pressure so a single SpreadFaith (+40 -> 100 or +50 -> 110) emits CityConverted!
      faith.pressure[630] = { 0: 60 };
      faith.pressure[631] = { 0: 60 };
      faith.pressure[632] = { 0: 60 };
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);

      // 1. Peace: peaceCost - 1 blocked, peaceCost executes, deducts exact peaceCost, emits CityConverted
      const sPeaceShort = structuredClone(state);
      sPeaceShort.expansion!.civilization.players[0].offeringPoints = peaceCost - 1;
      const vPeaceShort = observe(sPeaceShort, 0, content);
      const stPeaceShort = viewSpreadTargetStatus(vPeaceShort, vPeaceShort.cities.find(c => c.id === 630)!);
      expect(stPeaceShort).toMatchObject({ ok: false, reason: 'faith-offering', cost: peaceCost });
      expect(planFaithVerified(vPeaceShort, { subcase: `${tierLabel}-peace-short-${peaceCost - 1}`, extraLegality: { status: stPeaceShort } })).toBeNull();
      recordRefereeNegative(sPeaceShort, 0, { type: 'SpreadFaith', cityId: 630 }, `${tierLabel}-peace-short-referee`, { expectedCost: peaceCost });

      const sPeace = structuredClone(state);
      sPeace.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const pExec = execFaithPlanned(sPeace, observe(sPeace, 0, content), { subcase: `${tierLabel}-peace-exact-${peaceCost}` });
      expect(pExec.action).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(pExec.state.expansion!.civilization.players[0].offeringPoints).toBe(0);
      expect(pExec.state.expansion!.faith!.pressure[630][0]).toBe(60 + pressureGain);
      expect(pExec.state.expansion!.faith!.cityFaith[630]).toBe(0);
      expect(pExec.state.expansion!.faith!.spreadsThisRound![0][630]).toBe(1);
      expect(pExec.events.some(e => e.payload.type === 'CityConverted' && e.payload.playerId === 0 && e.payload.cityId === 630)).toBe(true);

      // 2. Direct war via DeclareWar: warCost - 1 blocked; warCost executes via main entry & deducts warCost + emits CityConverted
      const sWar = ok(structuredClone(state), 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      sWar.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      const vWarShort = observe(sWar, 0, content);
      const stWarShort = viewSpreadTargetStatus(vWarShort, vWarShort.cities.find(c => c.id === 630)!);
      expect(stWarShort).toMatchObject({ ok: false, reason: 'faith-offering', cost: warCost });
      expect(planFaithVerified(vWarShort, { subcase: `${tierLabel}-directWar-short-${warCost - 1}`, extraLegality: { status: stWarShort } })).toBeNull();
      expect(planVerified(vWarShort, queryFor(sWar), { subcase: `${tierLabel}-directWar-short-main` }).command.action.type).not.toBe('SpreadFaith');
      recordRefereeNegative(sWar, 0, { type: 'SpreadFaith', cityId: 630 }, `${tierLabel}-directWar-short-referee`, { expectedCost: warCost });

      sWar.expansion!.civilization.players[0].offeringPoints = warCost;
      const wExec = execPlanned(sWar, observe(sWar, 0, content), queryFor(sWar), { subcase: `${tierLabel}-directWar-exact-${warCost}` });
      expect(wExec.command.action).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(wExec.state.expansion!.civilization.players[0].offeringPoints).toBe(0);
      expect(wExec.diff.offeringDelta).toBe(-warCost);
      expect(wExec.state.expansion!.faith!.pressure[630][0]).toBe(60 + pressureGain);
      expect(wExec.state.expansion!.faith!.cityFaith[630]).toBe(0);
      expect(wExec.state.expansion!.faith!.spreadsThisRound![0][630]).toBe(1);
      expect(wExec.events.some(e => e.payload.type === 'CityConverted' && e.payload.playerId === 0 && e.payload.cityId === 630)).toBe(true);

      // 3. War via CallToArms join: verify actual CTA join, insufficient boundary (29/22), AND actual SpreadFaith execution, events & exact deduction (30/23)!
      let sCta = structuredClone(state);
      sCta.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
      sCta.activePlayerId = 1;
      sCta = ok(sCta, 1, { type: 'DeclareWar', targetPlayerId: 2 }).state;
      sCta.activePlayerId = 0;
      const ctaJoinRes = ok(sCta, 0, { type: 'RespondCallToArms', defenderId: 2, aggressorId: 1, join: true });
      expect(ctaJoinRes.events.some(e => e.payload.type === 'CallToArmsResponded' && e.payload.playerId === 0 && e.payload.join === true)).toBe(true);
      expect(ctaJoinRes.events.some(e => e.payload.type === 'DiplomacyChanged' && e.payload.relation.status === 'war')).toBe(true);
      sCta = ctaJoinRes.state;
      expect(relationFor(sCta.diplomacy, 0, 1)?.status).toBe('war');

      // Insufficient offering after CTA war: warCost - 1 (29 / 22) -> view status faith-offering, both planners skip, authoritative step rejects!
      sCta.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      const vCtaShort = observe(sCta, 0, content);
      const stCtaShort = viewSpreadTargetStatus(vCtaShort, vCtaShort.cities.find(c => c.id === 630)!);
      expect(stCtaShort).toMatchObject({ ok: false, reason: 'faith-offering', cost: warCost });
      expect(planFaithVerified(vCtaShort, { subcase: `${tierLabel}-ctaWar-short-${warCost - 1}`, extraLegality: { status: stCtaShort } })).toBeNull();
      expect(planVerified(vCtaShort, queryFor(sCta), { subcase: `${tierLabel}-ctaWar-short-main` }).command.action.type).not.toBe('SpreadFaith');
      recordRefereeNegative(sCta, 0, { type: 'SpreadFaith', cityId: 630 }, `${tierLabel}-ctaWar-short-referee`, { expectedCost: warCost });

      // Exact warCost (30 / 23) after CTA war: both planFaithAction & planNext select SpreadFaith(630), real step deducts exact warCost, raises pressure, converts & emits CityConverted!
      sCta.expansion!.civilization.players[0].offeringPoints = warCost;
      const vCtaExact = observe(sCta, 0, content);
      const stCtaExact = viewSpreadTargetStatus(vCtaExact, vCtaExact.cities.find(c => c.id === 630)!);
      expect(stCtaExact).toMatchObject({ ok: true, cost: warCost });
      expect(planFaithVerified(vCtaExact, { subcase: `${tierLabel}-ctaWar-exact-faithPlan-${warCost}`, extraLegality: { status: stCtaExact } }))
        .toEqual({ type: 'SpreadFaith', cityId: 630 });
      const ctaSpreadExec = execPlanned(sCta, vCtaExact, queryFor(sCta), {
        subcase: `${tierLabel}-ctaWar-exact-exec-${warCost}`,
        extraLegality: { status: stCtaExact, expectedCost: warCost },
      });
      expect(ctaSpreadExec.command.action).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(ctaSpreadExec.state.expansion!.civilization.players[0].offeringPoints).toBe(0);
      expect(ctaSpreadExec.diff.offeringDelta).toBe(-warCost);
      expect(ctaSpreadExec.state.expansion!.faith!.pressure[630][0]).toBe(60 + pressureGain);
      expect(ctaSpreadExec.state.expansion!.faith!.cityFaith[630]).toBe(0);
      expect(ctaSpreadExec.state.expansion!.faith!.spreadsThisRound![0][630]).toBe(1);
      expect(ctaSpreadExec.events.some(e => e.payload.type === 'CityConverted' && e.payload.playerId === 0 && e.payload.cityId === 630 && e.payload.legend === 'lugia')).toBe(true);

      // 4. Legal peace restores base cost (tested on fresh unspread city 631 after war spread already hit 630)
      let sAfterPeace = structuredClone(wExec.state);
      sAfterPeace.round = wExec.state.round + 5;
      sAfterPeace.expansion!.faith!.spreadsThisRound = {};
      sAfterPeace = ok(sAfterPeace, 0, { type: 'MakePeace', targetPlayerId: 1 }).state;
      sAfterPeace.activePlayerId = 1;
      sAfterPeace = ok(sAfterPeace, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true }).state;
      sAfterPeace.activePlayerId = 0;
      sAfterPeace.expansion!.civilization.players[0].offeringPoints = peaceCost - 1;
      expect(planFaithVerified(observe(sAfterPeace, 0, content), { subcase: `${tierLabel}-postPeace-short-${peaceCost - 1}` })).toBeNull();
      sAfterPeace.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const afterPeaceExec = execFaithPlanned(sAfterPeace, observe(sAfterPeace, 0, content), { subcase: `${tierLabel}-postPeace-exact-${peaceCost}` });
      expect(afterPeaceExec.action).toEqual({ type: 'SpreadFaith', cityId: 631 });
      expect(afterPeaceExec.state.expansion!.civilization.players[0].offeringPoints).toBe(0);
      expect(afterPeaceExec.diff.offeringDelta).toBe(-peaceCost);
      expect(afterPeaceExec.events.some(e => e.payload.type === 'CityConverted' && e.payload.playerId === 0 && e.payload.cityId === 631)).toBe(true);

      // 5. Purify always stays 40g (70g threshold) under both DeclareWar and CallToArms war
      for (const [warTag, baseWarState] of [['directWar', sWar], ['ctaWar', sCta]] as const) {
        const sPurWar = structuredClone(baseWarState);
        sPurWar.expansion!.faith!.pressure[hq0] = { 0: 100, 1: 60 };
        sPurWar.players[0].gold = 70;
        const purExec = execPlanned(sPurWar, observe(sPurWar, 0, content), queryFor(sPurWar), {
          subcase: `${tierLabel}-${warTag}-purify-40g`,
        });
        expect(purExec.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
        expect(purExec.state.players[0].gold).toBe(30);
        expect(purExec.diff.goldDelta).toBe(-40);
        expect(purExec.events.some(e => e.payload.type === 'CityPurified' && e.payload.cityId === hq0)).toBe(true);
      }
    }
  });

  test('D1: threat table excludes self/eliminated, tracks 74->75->84->85->74, never sums 40+40, prefers realtime faithProgress (incl. 0 conflict vs watch 85)', () => {
    const state = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 5;
    quietExpansionForActor(state, 0);
    // Eliminate seat 2
    eliminateCivilization(state, 2, content);
    refreshKnowledge(state, content);

    const makeView = (watch: NonNullable<PlayerView['expansion']>['victoryWatch'], faithProgress: Record<number, number>) => {
      const v = observe(state, 0, content);
      v.expansion!.victoryWatch = watch;
      v.expansion!.faith!.faithProgress = faithProgress;
      return v;
    };

    // Self (0) and eliminated (2) at 99% are excluded from trace.threats
    let r = planVerified(makeView([
      { playerId: 0, route: 'pokedex', percent: 99, round: 3 },
      { playerId: 2, route: 'pokedex', percent: 99, round: 3 },
    ], { 0: 99, 2: 99 }), queryFor(state));
    expect(r.trace.threats[0]).toBeUndefined();
    expect(r.trace.threats[2]).toBeUndefined();
    expect(r.trace.threats[1]).toMatchObject({ maxPercent: null, allianceBlockedByThreat: false, atUrgent85: false });

    // Transitions: 74 -> 75 -> 84 -> 85 -> 74
    for (const [pct, blocked, urgent] of [[74, false, false], [75, true, false], [84, true, false], [85, true, true], [74, false, false]] as const) {
      r = planVerified(makeView([{ playerId: 1, route: 'pokedex', percent: pct, round: 3 }], {}), queryFor(state));
      expect(r.trace.threats[1]).toMatchObject({ maxPercent: pct, allianceBlockedByThreat: blocked, atUrgent85: urgent, faithPriority: false });
    }

    // 40 + 40 across routes does NOT sum to 80
    r = planVerified(makeView([
      { playerId: 1, route: 'conquest', percent: 40, round: 3 },
      { playerId: 1, route: 'pokedex', percent: 40, round: 3 },
    ], {}), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({ maxPercent: 40, allianceBlockedByThreat: false, atUrgent85: false });

    // Realtime faithProgress 75 without watch alarm activates immediately
    r = planVerified(makeView([], { 1: 75 }), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 75,
      faithPriority: true,
      allianceBlockedByThreat: true,
      atUrgent85: false,
      faithConflict: false,
      rawFaithProgress: 75,
      rawFaithWatchPercent: null,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 75, source: 'faithProgress', watchRound: null });

    // Missing realtime faithProgress falls back to victoryWatch
    r = planVerified(makeView([{ playerId: 1, route: 'faith', percent: 78, round: 4 }], {}), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 78,
      faithPriority: true,
      allianceBlockedByThreat: true,
      faithConflict: false,
      rawFaithProgress: null,
      rawFaithWatchPercent: 78,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 78, source: 'victoryWatch', watchRound: 4 });

    // Realtime 0 vs watch 85 conflict: uses faithProgress 0, sets faithConflict=true, NO threat ban, NO urgent85!
    r = planVerified(makeView([{ playerId: 1, route: 'faith', percent: 85, round: 4 }], { 1: 0 }), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 0,
      faithPriority: false,
      allianceBlockedByThreat: false,
      atUrgent85: false,
      faithConflict: true,
      rawFaithProgress: 0,
      rawFaithWatchPercent: 85,
      rawFaithWatchRound: 4,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 0, source: 'faithProgress', watchRound: 4 });
  });

  test('D2: three-player threat alliance block (A=75%, B=74%) rejects A, allows B, leaves outbound/existing alliance and trade intact', () => {
    const state = createGame(makeSetup(30, ['expansion', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 3;
    // Keep only 1 own combat unit so era strategicAllianceBlock (< 2 combat) does not fire.
    state.units = {
      100: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100, 0, { ...state.cities[state.players[0].headquartersCityId].position }, content),
    };
    quietExpansionForActor(state, 0, { allowRelations: true });
    // Clear trade cooldowns / already trading so we can control proposals cleanly
    for (const rel of Object.values(state.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = null;
      rel.tradeSinceRound = 1;
    }
    refreshKnowledge(state, content);

    const alarms = [
      { playerId: 1, route: 'pokedex' as const, percent: 75, round: 2 },
      { playerId: 2, route: 'pokedex' as const, percent: 74, round: 2 },
    ];

    // 1. Inbound from A (1, 75%) -> Step 4 rejects A!
    const vInA = observe(state, 0, content);
    vInA.expansion!.victoryWatch = alarms;
    vInA.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceProposal = { proposerId: 1, proposedRound: 3 };
    let r = planVerified(vInA, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(r.trace.selected?.source).toBe('v30-alliance-reject-threat');

    // Compare without alarms -> accepts A!
    const vInANoAlarm = structuredClone(vInA);
    vInANoAlarm.expansion!.victoryWatch = [];
    expect(planVerified(vInANoAlarm, queryFor(state)).command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: true });

    // 2. Inbound from B (2, 74%) -> Step 7 accepts B!
    const vInB = observe(state, 0, content);
    vInB.expansion!.victoryWatch = alarms;
    vInB.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceProposal = { proposerId: 2, proposedRound: 3 };
    r = planVerified(vInB, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 2, accept: true });
    expect(r.trace.stages.v30AllianceReject).toBe('checked-none');

    // 3. No inbound proposals -> skips A (blocked) and proposes alliance to B (74%)!
    const vProp = observe(state, 0, content);
    vProp.expansion!.victoryWatch = alarms;
    r = planVerified(vProp, queryFor(state));
    expect(r.command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 2 });

    // 4. Outbound proposal to A stays untouched (not cancelled/rejected); existing alliance with A is NOT dissolved; trade with A continues.
    const vExisting = observe(state, 0, content);
    vExisting.expansion!.victoryWatch = alarms;
    const relA = vExisting.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!;
    relA.allianceSinceRound = 1;
    relA.tradeSinceRound = null;
    relA.tradeProposal = { proposerId: 1, proposedRound: 3 };
    r = planVerified(vExisting, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondTrade', targetPlayerId: 1, accept: true });

    const vOutbound = observe(state, 0, content);
    vOutbound.expansion!.victoryWatch = alarms;
    vOutbound.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!.allianceProposal = { proposerId: 0, proposedRound: 2 };
    vOutbound.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 2)!.allianceLastProposalRound = 3;
    r = planVerified(vOutbound, queryFor(state));
    expect(r.command.action.type).not.toBe('RespondAlliance');
    expect(r.command.action.type).not.toBe('DissolveAlliance');
  });

  test('D3: aggressive R1 by-handling-round (C4-4) blocks ProposeAlliance & rejects inbound, leaves trade untouched, unlocks R2 (or R12 after R1 reject), spares other personalities', () => {
    const baseState = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(baseState.setup);
    baseState.round = 1;
    // 1 combat unit each to avoid era strategicAllianceBlock.
    baseState.units = {
      100: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100, 0, { ...baseState.cities[baseState.players[0].headquartersCityId].position }, content),
      101: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 101, 1, { ...baseState.cities[baseState.players[1].headquartersCityId].position }, content),
      102: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 102, 2, { ...baseState.cities[baseState.players[2].headquartersCityId].position }, content),
    };
    quietExpansionForActor(baseState, 0, { allowRelations: true });
    for (const rel of Object.values(baseState.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = null;
      rel.tradeSinceRound = 1;
    }
    refreshKnowledge(baseState, content);

    // Aggressive R1 with no inbound -> does NOT ProposeAlliance
    let r = planVerified(observe(baseState, 0, content), queryFor(baseState));
    expect(r.command.action.type).not.toBe('ProposeAlliance');
    expect(r.trace.round1Restriction.active).toBe(true);

    // Aggressive R1 with trade proposal only -> accepts trade!
    const sTrade = structuredClone(baseState);
    sTrade.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound = null;
    sTrade.expansion!.civilization.relations[relationKey(0, 1)].tradeProposal = { proposerId: 1, proposedRound: 1 };
    r = planVerified(observe(sTrade, 0, content), queryFor(sTrade));
    expect(r.command.action).toEqual({ type: 'RespondTrade', targetPlayerId: 1, accept: true });

    // Aggressive R1 receives alliance proposal -> rejects in Step 4, locks through R11, opens at R12
    const sRej = structuredClone(baseState);
    sRej.expansion!.civilization.relations[relationKey(0, 1)].allianceProposal = { proposerId: 1, proposedRound: 1 };
    const rejExec = execPlanned(sRej, observe(sRej, 0, content), queryFor(sRej), { subcase: 'aggressive-R1-reject-inbound' });
    expect(rejExec.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rejExec.trace.selected?.source).toBe('v30-alliance-reject-aggressive-r1');
    const afterRej = rejExec.state;
    afterRej.expansion!.civilization.relations[relationKey(0, 2)].allianceLastProposalRound = 100; // isolate pair (0,1)
    afterRej.round = 11;
    expect(planVerified(observe(afterRej, 0, content), queryFor(afterRej)).command.action.type).not.toBe('ProposeAlliance');
    afterRej.round = 12;
    expect(planVerified(observe(afterRej, 0, content), queryFor(afterRej)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });

    // Aggressive R2 without prior rejection -> proposes alliance normally
    const sR2 = structuredClone(baseState);
    sR2.round = 2;
    expect(planVerified(observe(sR2, 0, content), queryFor(sR2)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });

    // Expansion & conservative in R1 have NO R1 ban -> propose alliance in R1
    for (const p of ['expansion', 'conservative'] as const) {
      const sOther = structuredClone(baseState);
      sOther.players[0].personality = p;
      r = planVerified(observe(sOther, 0, content), queryFor(sOther));
      expect(r.trace.round1Restriction.active).toBe(false);
      expect(r.command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });
    }
  });

  test('D4: all three personalities §5.1 competition (84% vs 85%, with/without T) plus boundary checks (distance 5/6, dedup, no city, cooldown, allied, switch, no-era)', () => {
    for (const personality of ['aggressive', 'expansion', 'conservative'] as const) {
      // 84% with T -> SpreadFaith(T)
      const f84T = makeCompetitionFixture({ personality, withT: true, watchPercent: 84 });
      expect(viewSpreadTargetStatus(f84T.view, f84T.state.cities[f84T.cityTId]).ok).toBe(true);
      const r84T = planVerified(f84T.view, f84T.query);
      expect(r84T.command.action).toEqual({ type: 'SpreadFaith', cityId: f84T.cityTId });
      expect(r84T.trace.wars[1]).toMatchObject({ legacyEligible: true, urgentEligible: false, atUrgent85: false, addedOnlyByRouteA: false });
      expect(r84T.trace.selected?.source).toBe('faith-spread');
      expect(r84T.trace.stages.legacyPool).toBe('not-evaluated');

      // 84% without T -> legacy DeclareWar(1)
      const f84NoT = makeCompetitionFixture({ personality, withT: false, watchPercent: 84 });
      const r84NoT = planVerified(f84NoT.view, f84NoT.query);
      expect(r84NoT.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r84NoT.trace.selected?.source).toBe('legacy-declare-war');
      expect(r84NoT.trace.stages.v30UrgentWar).toBe('checked-none');
      expect(r84NoT.trace.stages.legacyPool).toBe('selected');

      // 85% with T AND without T -> urgent DeclareWar(1) before Step 7 faith and Step 8 legacyPool
      for (const withT of [true, false]) {
        const f85 = makeCompetitionFixture({ personality, withT, watchPercent: 85 });
        if (withT) expect(viewSpreadTargetStatus(f85.view, f85.state.cities[f85.cityTId]).ok).toBe(true);
        const r85 = planVerified(f85.view, f85.query);
        expect(r85.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
        expect(r85.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
        expect(r85.trace.wars[1]).toMatchObject({ legacyEligible: true, urgentEligible: true, atUrgent85: true, addedOnlyByRouteA: false });
        expect(r85.trace.stages.v30UrgentWar).toBe('selected');
        expect(r85.trace.stages.faith).toBe('not-evaluated');
        expect(r85.trace.stages.legacyPool).toBe('not-evaluated');
      }

      // Distance 6 -> blocked at 85%
      const fDist6 = makeCompetitionFixture({ personality, withT: false, enemyCityDistance: 6, watchPercent: 85 });
      const rDist6 = planVerified(fDist6.view, fDist6.query);
      expect(rDist6.command.action.type).not.toBe('DeclareWar');
      expect(rDist6.trace.wars[1]?.reason).toBe('border-distance-exceeded');
    }

    // Dedup visible + remembered unit ID (counted once, not twice!)
    const fDedup = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, watchPercent: 85 });
    // Put the same 4 unit IDs (200..203) in view.units as well -> still N=4, M=5 passes 5000 >= 5000!
    for (let i = 0; i < 4; i++) {
      fDedup.view.units.push(createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...fDedup.enemyPos }, fDedup.content));
    }
    const rDedup = planVerified(fDedup.view, fDedup.query);
    expect(rDedup.trace.wars[1]?.knownEnemyCombatCount).toBe(4);
    expect(rDedup.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    // No known enemy city -> blocked
    const fNoCity = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    fNoCity.view.cities = fNoCity.view.cities.filter(c => c.ownerId !== 1);
    delete fNoCity.view.knowledge.lastKnownCities[fNoCity.hq1Id];
    const rNoCity = planVerified(fNoCity.view, fNoCity.query);
    expect(rNoCity.command.action.type).not.toBe('DeclareWar');
    expect(rNoCity.trace.wars[1]?.reason).toBe('no-known-enemy-city-or-own-unit');

    // Peace cooldown 1 round short vs ready
    const fCool = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    relationFor(fCool.view.diplomacy, 0, 1)!.cooldownUntilRound = fCool.view.round + 1;
    expect(planVerified(fCool.view, fCool.query).trace.wars[1]?.reason).toBe('peace-cooldown');
    relationFor(fCool.view.diplomacy, 0, 1)!.cooldownUntilRound = fCool.view.round;
    expect(planVerified(fCool.view, fCool.query).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    // Allied -> never directly declares war
    const fAlly = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    fAlly.view.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceSinceRound = 1;
    const rAlly = planVerified(fAlly.view, fAlly.query);
    expect(rAlly.command.action.type).not.toBe('DeclareWar');
    expect(rAlly.trace.wars[1]?.reason).toBe('allied');

    // Conservative switch off -> never declares
    const fConsOff = makeCompetitionFixture({ personality: 'conservative', withT: false, watchPercent: 85 });
    const rConsOff = planVerified(fConsOff.view, queryFor(fConsOff.state, { conservativeMayDeclareWar: false }));
    expect(rConsOff.command.action.type).not.toBe('DeclareWar');
    expect(rConsOff.trace.wars[1]?.reason).toBe('personality-prereq-unmet');

    // Expansion without era progression (synthetic no-era view) -> never declares
    const fExpNoEra = makeCompetitionFixture({ personality: 'expansion', withT: false, watchPercent: 85 });
    delete (fExpNoEra.view as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    const rExpNoEra = planVerified(fExpNoEra.view, fExpNoEra.query);
    expect(rExpNoEra.command.action.type).not.toBe('DeclareWar');
    expect(rExpNoEra.trace.wars[1]?.reason).toBe('personality-prereq-unmet');
  });

  test('D5: skips illegal 90% (allied/cooldown) to select 85%, sorts by percent desc then id asc, deduplicates multi-route, permutation-invariant, beats T at 85%', () => {
    const f = makeCompetitionFixture({ personality: 'aggressive', withT: true, ownCombat: 5, enemyCombat: 4, watchPercent: 85 });
    const hq0 = f.state.cities[f.hq0Id];
    const hq2Id = f.state.players[2].headquartersCityId;
    const pos2 = findTileAtExactDistance(f.state, hq0.position, 5, [f.enemyPos]);
    f.state.cities[hq2Id].position = { ...pos2 };
    f.view.knowledge.lastKnownCities[hq2Id] = { ownerId: 2, position: { ...pos2 }, lastSeenRound: f.view.round, headquartersOf: 2 };
    // Make player 2 also have N=4
    for (let i = 0; i < 4; i++) {
      f.view.knowledge.lastKnownUnits[400 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 2, position: { ...pos2 }, lastSeenRound: f.view.round };
    }

    // 1. Player 1 at 90% allied, Player 2 at 85% eligible -> skips 1, declares on 2 (and beats T!).
    const vSkipAllied = structuredClone(f.view);
    vSkipAllied.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceSinceRound = 1;
    vSkipAllied.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 2, route: 'origin', percent: 85, round: 1 },
    ];
    let r = planVerified(vSkipAllied, f.query);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.reason).toBe('allied');
    expect(r.trace.wars[2]?.rank).toBe(1);

    // 2. Player 1 at 90% on cooldown, Player 2 at 85% eligible -> skips 1, declares on 2.
    const vSkipCool = structuredClone(f.view);
    relationFor(vSkipCool.diplomacy, 0, 1)!.cooldownUntilRound = vSkipCool.round + 3;
    vSkipCool.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 2, route: 'origin', percent: 85, round: 1 },
    ];
    r = planVerified(vSkipCool, f.query);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.reason).toBe('peace-cooldown');

    // 3. Both eligible: higher % wins (2 at 92% > 1 at 88% with two routes); tie breaks by lower playerId; shuffled input identical!
    const vBoth = structuredClone(f.view);
    vBoth.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 88, round: 1 },
      { playerId: 1, route: 'conquest', percent: 85, round: 1 },
      { playerId: 2, route: 'origin', percent: 92, round: 1 },
    ];
    const vBothShuffled = structuredClone(vBoth);
    vBothShuffled.expansion!.victoryWatch!.reverse();
    vBothShuffled.diplomacy.reverse();
    r = planVerified(vBoth, f.query);
    const rShuf = planVerified(vBothShuffled, f.query);
    expect(r.command).toEqual(rShuf.command);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.maxThreatPercent).toBe(88);
    expect(r.trace.wars[1]?.rank).toBe(2);
    expect(r.trace.wars[2]?.rank).toBe(1);

    // Equal 88% -> lower playerId (1) wins
    const vTie = structuredClone(vBoth);
    vTie.expansion!.victoryWatch![2]!.percent = 88;
    expect(planVerified(vTie, f.query).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
  });

  test('D6: W6 CallToArms takes precedence over Steps 3–8 (incl. 70g purify), triangular alliance join without betrayal gold, all 3 personalities ratio/trust/league boundaries, 2 simultaneous valid CTAs in array order & next-command after invalidation', () => {
    let state = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 2;
    // Triangular alliance: actor 2 allied with both 0 (aggressor) and 1 (defender).
    state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    state.expansion!.civilization.relations[relationKey(1, 2)].trust = 20;
    state.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
    state.players[2].gold = 10; // < 20 betrayal cost, yet CTA join must succeed with 0 gold penalty!
    state.activePlayerId = 0;
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    state.activePlayerId = 2;
    state.units = {};
    // Aggressor 0 has 5 known combat units
    const hq0Pos = state.cities[state.players[0].headquartersCityId].position;
    for (let i = 0; i < 5; i++) {
      state.units[700 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 700 + i, 0, { ...hq0Pos }, content);
    }
    const hq2Pos = state.cities[state.players[2].headquartersCityId].position;
    // Give actor 2 3 combat units
    for (let i = 0; i < 3; i++) {
      state.units[710 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 710 + i, 2, { ...hq2Pos }, content);
    }
    refreshKnowledge(state, content);
    for (let i = 0; i < 5; i++) {
      state.knowledge[2].lastKnownUnits[700 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 0, position: { ...hq0Pos }, lastSeenRound: state.round };
    }

    const baseView = observe(state, 2, content);
    baseView.expansion!.victoryWatch = [
      { playerId: 0, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
    ];
    baseView.expansion!.civilization.championship.nextRound = baseView.round + 11;

    // 1. Conservative 3/5 (0.6 exact), trust 20, league +11 -> joins with 10g (0 betrayal gold penalty)!
    const joinedExec = execPlanned(state, baseView, queryFor(state), { subcase: 'triangular-10g-conservative-3of5-join', fixtureKind: 'synthetic-view-patch' });
    expect(joinedExec.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    expect(joinedExec.trace.stages.callToArms).toBe('selected');
    expect(joinedExec.trace.stages.v30Purify).toBe('not-evaluated');
    expect(joinedExec.trace.stages.v30UrgentWar).toBe('not-evaluated');
    expect(joinedExec.state.players[2].gold).toBe(10);
    expect(joinedExec.diff.goldDelta).toBe(0);
    expect(joinedExec.state.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound).toBeNull();
    expect(joinedExec.state.expansion!.civilization.relations[relationKey(1, 2)].trust).toBe(35);
    expect(relationFor(joinedExec.state.diplomacy, 0, 2)?.status).toBe('war');
    expect(joinedExec.events.some(e => e.payload.type === 'CallToArmsResponded' && e.payload.playerId === 2 && e.payload.join === true)).toBe(true);

    // 2. Genuine 70g purify competition: Step 2 CTA still beats legally eligible Step 3 Purify!
    const sPurComp = structuredClone(state);
    const hq2Id = sPurComp.players[2].headquartersCityId;
    sPurComp.players[2].gold = 70;
    sPurComp.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    sPurComp.expansion!.faith!.pressure[hq2Id] = { 0: 60 };
    sPurComp.expansion!.civilization.championship.nextRound = sPurComp.round + 11;
    const vPurComp = observe(sPurComp, 2, content);
    expect(viewPurifyStatus(vPurComp, hq2Id)).toMatchObject({ ok: true, gold: 40 });
    const rPurComp = planVerified(vPurComp, queryFor(sPurComp), {
      subcase: 'cta-beats-70g-purify',
      fixtureKind: 'synthetic-state-setup',
      extraLegality: { purifyStatus: viewPurifyStatus(vPurComp, hq2Id) },
    });
    expect(rPurComp.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    expect(rPurComp.trace.stages.callToArms).toBe('selected');
    expect(rPurComp.trace.stages.v30Purify).toBe('not-evaluated');

    // 3. Conservative league window 0 and 10 -> refuses; 11 -> joins (tested above)
    for (const delta of [0, 10]) {
      const vLeague = structuredClone(baseView);
      vLeague.expansion!.civilization.championship.nextRound = vLeague.round + delta;
      expect(planVerified(vLeague, queryFor(state), { subcase: `conservative-league-delta-${delta}` }).command.action)
        .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    }

    // 4. Trust 19 -> refuses
    const vTrust19 = structuredClone(baseView);
    vTrust19.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!.trust = 19;
    expect(planVerified(vTrust19, queryFor(state), { subcase: 'trust-19-refuse' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    // 5. All 3 personalities ratio boundaries against aggressor N=5:
    //    - conservative: 2/5 refuses, 3/5 joins
    //    - expansion: 2/5 refuses, 3/5 joins (AND unaffected by conservative league window 0/10!)
    //    - aggressive: 1/5 refuses, 2/5 joins
    const v3of5Exp = structuredClone(baseView);
    v3of5Exp.economy.player.personality = 'expansion';
    expect(planVerified(v3of5Exp, queryFor(state), { subcase: 'expansion-3of5-join' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    for (const delta of [0, 10]) {
      const vExpLeague = structuredClone(v3of5Exp);
      vExpLeague.expansion!.civilization.championship.nextRound = vExpLeague.round + delta;
      expect(planVerified(vExpLeague, queryFor(state), { subcase: `expansion-league-delta-${delta}-still-joins` }).command.action)
        .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    }

    const v2of5 = structuredClone(baseView);
    v2of5.units = v2of5.units.filter(u => u.id !== 712);
    delete v2of5.knowledge.lastKnownUnits[712];
    expect(planVerified(v2of5, queryFor(state), { subcase: 'conservative-2of5-refuse' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    const v2of5Exp = structuredClone(v2of5);
    v2of5Exp.economy.player.personality = 'expansion';
    expect(planVerified(v2of5Exp, queryFor(state), { subcase: 'expansion-2of5-refuse' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    const v2of5Agg = structuredClone(v2of5);
    v2of5Agg.economy.player.personality = 'aggressive';
    expect(planVerified(v2of5Agg, queryFor(state), { subcase: 'aggressive-2of5-join' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    const v1of5Agg = structuredClone(v2of5Agg);
    v1of5Agg.units = v1of5Agg.units.filter(u => u.id !== 711); // 1/5
    delete v1of5Agg.knowledge.lastKnownUnits[711];
    expect(planVerified(v1of5Agg, queryFor(state), { subcase: 'aggressive-1of5-refuse' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    // 6. Stale/wrong-ally requests skipped before first valid request
    const vStaleSkip = structuredClone(baseView);
    vStaleSkip.expansion!.civilization.callToArms = [
      { allyId: 1, aggressorId: 0, defenderId: 2, round: 1 }, // wrong ally
      { allyId: 2, aggressorId: 2, defenderId: 1, round: 1 }, // invalid self aggressor
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 2 }, // valid
    ];
    expect(planVerified(vStaleSkip, queryFor(state), { subcase: 'skip-wrong-ally-and-self-aggressor' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });

    // 7. TWO SIMULTANEOUSLY VALID CallToArms requests (4-player real DeclareWar chain):
    //    Actor 3 allied with both defenders 1 and 2; aggressor 0 declares war on 1 (reqA) and on 2 (reqB).
    let sTwo = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative', 'expansion']));
    const cTwo = contentFor(sTwo.setup);
    sTwo.round = 2;
    sTwo.expansion!.civilization.relations[relationKey(1, 3)].allianceSinceRound = 1;
    sTwo.expansion!.civilization.relations[relationKey(1, 3)].trust = 19; // refuses reqA -> stays at peace with 0!
    sTwo.expansion!.civilization.relations[relationKey(2, 3)].allianceSinceRound = 1;
    sTwo.expansion!.civilization.relations[relationKey(2, 3)].trust = 25; // joins reqB!
    sTwo.activePlayerId = 0;
    sTwo = ok(sTwo, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    sTwo = ok(sTwo, 0, { type: 'DeclareWar', targetPlayerId: 2 }).state;
    sTwo.activePlayerId = 3;
    sTwo.units = {};
    const p0Pos = sTwo.cities[sTwo.players[0].headquartersCityId].position;
    const p3Pos = sTwo.cities[sTwo.players[3].headquartersCityId].position;
    for (let i = 0; i < 5; i++) sTwo.units[740 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 740 + i, 0, { ...p0Pos }, cTwo);
    for (let i = 0; i < 3; i++) sTwo.units[750 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 750 + i, 3, { ...p3Pos }, cTwo);
    quietExpansionForActor(sTwo, 3);
    refreshKnowledge(sTwo, cTwo);
    for (let i = 0; i < 5; i++) {
      sTwo.knowledge[3].lastKnownUnits[740 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 0, position: { ...p0Pos }, lastSeenRound: sTwo.round };
    }

    const vOrderAB = observe(sTwo, 3, cTwo);
    const activeAB = activeViewCallToArms(vOrderAB);
    expect(activeAB.map(r => [r.defenderId, r.aggressorId])).toEqual([[1, 0], [2, 0]]);
    // Both [reqA, reqB] and reversed [reqB, reqA] MUST follow original array order (ruling out reverse-order or ID-sort bugs)!
    const rAB = planVerified(vOrderAB, queryFor(sTwo), {
      subcase: 'two-valid-ctas-order-AB',
      fixtureKind: 'synthetic-state-setup',
      extraLegality: { activeCount: activeAB.length, order: activeAB.map(r => r.defenderId) },
    });
    expect(rAB.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    const vOrderBA = structuredClone(vOrderAB);
    vOrderBA.expansion!.civilization.callToArms = [activeAB[1], activeAB[0]];
    expect(activeViewCallToArms(vOrderBA).map(r => [r.defenderId, r.aggressorId])).toEqual([[2, 0], [1, 0]]);
    const rBA = planVerified(vOrderBA, queryFor(sTwo), {
      subcase: 'two-valid-ctas-order-BA-reversed',
      extraLegality: { activeCount: 2, order: [2, 1] },
    });
    expect(rBA.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 2, aggressorId: 0, join: true });

    // 7a. Real step chain: executing reqA (refuse, seq q) -> next command (seq q+1) handles reqB (join)!
    const stepReqA = execPlanned(sTwo, vOrderAB, queryFor(sTwo), { subcase: 'two-valid-ctas-exec-reqA-refuse' });
    expect(stepReqA.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    const vAfterReqA = observe(stepReqA.state, 3, cTwo);
    expect(vAfterReqA.commandSeq).toBe(vOrderAB.commandSeq + 1);
    expect(activeViewCallToArms(vAfterReqA).map(r => r.defenderId)).toEqual([2]);
    const stepReqB = execPlanned(stepReqA.state, vAfterReqA, queryFor(stepReqA.state), { subcase: 'two-valid-ctas-exec-reqB-join' });
    expect(stepReqB.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 2, aggressorId: 0, join: true });
    expect(relationFor(stepReqB.state.diplomacy, 0, 3)?.status).toBe('war');

    // 7b. First request invalidated (0 and 1 make legal peace) -> next command skips invalidated reqA and executes reqB!
    let sInval = structuredClone(sTwo);
    sInval.round = sTwo.round + 5;
    sInval.activePlayerId = 0;
    sInval = ok(sInval, 0, { type: 'MakePeace', targetPlayerId: 1 }).state;
    sInval.activePlayerId = 1;
    sInval = ok(sInval, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true }).state;
    sInval.activePlayerId = 3;
    const vAfterInval = observe(sInval, 3, cTwo);
    expect(isViewCallToArmsActive(vAfterInval, activeAB[0])).toBe(false);
    expect(isViewCallToArmsActive(vAfterInval, activeAB[1])).toBe(true);
    // Also check synthetic view where invalidated reqA still sits at index 0 ahead of valid reqB
    const vStaleHead = structuredClone(vAfterInval);
    vStaleHead.expansion!.civilization.callToArms = [activeAB[0], activeAB[1]];
    expect(isViewCallToArmsActive(vStaleHead, activeAB[0])).toBe(false);
    expect(planVerified(vStaleHead, queryFor(sInval), { subcase: 'first-cta-invalidated-at-index0-picks-reqB' }).command.action)
      .toEqual({ type: 'RespondCallToArms', defenderId: 2, aggressorId: 0, join: true });
    const stepAfterInval = execPlanned(sInval, vAfterInval, queryFor(sInval), { subcase: 'first-cta-invalidated-real-exec-reqB' });
    expect(stepAfterInval.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 2, aggressorId: 0, join: true });
    expect(relationFor(stepAfterInval.state.diplomacy, 0, 3)?.status).toBe('war');
  });

  test('D7: §5.1 exact 10-city proof — Purify(C) first, then 84->49 (85%->71%) vs 85->50 (stays 85%) with/without T, plus 49/50, 69/70, cooldown controls', () => {
    const buildD7 = (withT: boolean, cPressure: number, cFollowsB = true) => {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id, hq1Id, cityTId, enemyPos } = f;
      const hq0 = state.cities[hq0Id];
      const hq2Id = state.players[2].headquartersCityId;

      // Place own city C at distance >= 9 from BOTH S (hq0) and T so C cannot steal SpreadFaith from T!
      const posC = findLandTile(
        state,
        pos => hexDistance(pos, hq0.position, state.map) >= 9 && hexDistance(pos, state.cities[cityTId].position, state.map) >= 9,
      );
      const cityCId = 550;
      state.cities[cityCId] = createCity(cityCId, 0, posC, false);

      // Add 4 more cities for P1 (total P1 cities = hq1 + 4 = 5) and 1 more city for P2 (total P2 cities = 2).
      // Total counting cities = P0(S, T, C = 3) + P1(5) + P2(2) = 10 -> faithWinCount(10) = ceil(6.5) = 7!
      const extraP1Ids = [560, 561, 562, 563];
      for (const cid of extraP1Ids) {
        const pos = findLandTile(state, p => hexDistance(p, hq0.position, state.map) >= 9 && hexDistance(p, enemyPos, state.map) >= 2);
        state.cities[cid] = createCity(cid, 1, pos, false);
      }
      const extraP2Id = 570;
      const posP2 = findLandTile(state, p => hexDistance(p, hq0.position, state.map) >= 9);
      state.cities[extraP2Id] = createCity(extraP2Id, 2, posP2, false);
      expect(Object.keys(state.cities)).toHaveLength(10);

      // Opponent 1 (乙) founds faith 1 and has 6 cities following faith 1:
      // If cFollowsB=true: hq1 + 4 extra P1 + C = 6 -> floor(600/7) = 85%.
      // If cFollowsB=false (pressure 49 control): hq1 + 4 extra P1 + extraP2 = 6 -> still 85%!
      const faith = state.expansion!.faith!;
      faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
      for (const cid of [hq1Id, ...extraP1Ids]) {
        faith.cityFaith[cid] = 1;
        faith.pressure[cid] = { 1: 100 };
      }
      if (cFollowsB) {
        faith.cityFaith[cityCId] = 1;
      } else {
        faith.cityFaith[extraP2Id] = 1;
        faith.pressure[extraP2Id] = { 1: 100 };
      }
      faith.pressure[cityCId] = { 1: cPressure };
      state.players[0].gold = 70;

      // Ensure 71% drop won't trigger ProposeAlliance(1) or MakeOffering(C).
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);
      // Keep enemy HQ + 4 enemy combat units known to actor 0
      state.knowledge[0].lastKnownCities[hq1Id] = { ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round };
      }
      expect(faithVictory(state, 1, content).target).toBe(7);
      expect(faithVictory(state, 1, content).followers).toBe(6);
      expect(faithVictory(state, 1, content).percent).toBe(85);
      // Verify C is unreachable as a spread target
      const v0 = observe(state, 0, content);
      expect(viewSpreadTargetStatus(v0, state.cities[cityCId]).ok).toBe(false);
      if (withT) expect(viewSpreadTargetStatus(v0, state.cities[cityTId]).ok).toBe(true);

      return { state, content, query: queryFor(state), cityTId, cityCId, hq2Id };
    };

    // §5.1 four-row matrix (84->49 detach to 71% vs 85->50 stay at 85%, each with/without T)
    for (const [cPressure, expectedDetached, expectedPctAfter] of [[84, true, 71], [85, false, 85]] as const) {
      for (const withT of [true, false]) {
        const d7 = buildD7(withT, cPressure);
        const v1 = observe(d7.state, 0, d7.content);
        expect(v1.expansion!.faith!.faithProgress![1]).toBe(85);

        // Command 1: PurifyCity(C)
        const res1 = execPlanned(d7.state, v1, d7.query, { subcase: `cPressure-${cPressure}-withT-${withT}-step1-purify` });
        expect(res1.command.action).toEqual({ type: 'PurifyCity', cityId: d7.cityCId });
        expect(res1.trace.selected?.source).toBe('v30-purify-faith-priority');
        expect(res1.state.players[0].gold).toBe(30);
        expect(res1.state.expansion!.civilization.players[0].offeringPoints).toBe(withT ? 20 : 19);
        expect(res1.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
          type: 'CityPurified', cityId: d7.cityCId, detached: expectedDetached,
        }));

        // Command 2 on fresh view (same round, next commandSeq!)
        const v2 = observe(res1.state, 0, d7.content);
        expect(v2.round).toBe(v1.round);
        expect(v2.commandSeq).toBe(v1.commandSeq + 1);
        expect(v2.expansion!.faith!.faithProgress![1]).toBe(expectedPctAfter);
        expect(v2.expansion!.faith!.purifyReadyAtRound![d7.cityCId]).toBe(v1.round + 3);
        const step2Plan = planVerified(v2, d7.query);

        if (expectedDetached) {
          expect(step2Plan.trace.threats[1]).toMatchObject({ maxPercent: 71, allianceBlockedByThreat: false, atUrgent85: false });
          if (withT) {
            expect(step2Plan.command.action).toEqual({ type: 'SpreadFaith', cityId: d7.cityTId });
            expect(step2Plan.trace.selected?.source).toBe('faith-spread');
            expect(step2Plan.trace.stages.v30UrgentWar).toBe('checked-none');
            expect(step2Plan.trace.stages.legacyPool).toBe('not-evaluated');
          } else {
            expect(step2Plan.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
            expect(step2Plan.trace.selected?.source).toBe('legacy-declare-war');
            expect(step2Plan.trace.stages.v30UrgentWar).toBe('checked-none');
            expect(step2Plan.trace.stages.legacyPool).toBe('selected');
          }
        } else {
          expect(step2Plan.trace.threats[1]).toMatchObject({ maxPercent: 85, allianceBlockedByThreat: true, atUrgent85: true });
          expect(step2Plan.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(step2Plan.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
          expect(step2Plan.trace.stages.v30UrgentWar).toBe('selected');
          expect(step2Plan.trace.stages.faith).toBe('not-evaluated');
          expect(step2Plan.trace.stages.legacyPool).toBe('not-evaluated');
        }
      }
    }

    // Controls: pressure 49 (with 6 other cities keeping 85%), gold 69, or purify on cooldown -> skips Step 3 and immediately runs Step 5 urgent war!
    const d49 = buildD7(true, 49, false);
    const r49 = planVerified(observe(d49.state, 0, d49.content), d49.query);
    expect(r49.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r49.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

    const d69 = buildD7(true, 84, true);
    d69.state.players[0].gold = 69;
    const r69 = planVerified(observe(d69.state, 0, d69.content), d69.query);
    expect(r69.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r69.trace.cities[d69.cityCId]?.purify?.reason).toBe('below-gold-reserve');

    const dCool = buildD7(true, 84, true);
    dCool.state.expansion!.faith!.purifiedAtRound![dCool.cityCId] = dCool.state.round - 1;
    const rCool = planVerified(observe(dCool.state, 0, dCool.content), dCool.query);
    expect(rCool.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(rCool.trace.cities[dCool.cityCId]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-cooldown' });
  });

  test('X1: missing expansion, v27/v28/v29 legacy chain, entry guards (outcome/inactive/eliminated), hidden-state invariance', () => {
    // 1. v27, v28, v29 never evaluate v30 Steps 3–5
    for (const version of [27, 28, 29] as const) {
      const s = createGame(makeSetup(version));
      const v = observe(s, 0, contentFor(s.setup));
      const { trace } = planVerified(v, queryFor(s));
      expect(trace.context.isV30).toBe(false);
      expect(trace.stages.v30Purify).toBe('not-evaluated');
      expect(trace.stages.v30AllianceReject).toBe('not-evaluated');
      expect(trace.stages.v30UrgentWar).toBe('not-evaluated');
    }

    // 2. v30 without expansion skips Steps 3–5 cleanly
    const sNoExp = createGame({
      seed: 2027, width: 24, height: 16, roundLimit: 100, gameplayVersion: 30,
      players: [
        { id: 0, controller: 'ai', personality: 'aggressive' },
        { id: 1, controller: 'ai', personality: 'expansion' },
      ],
    });
    const vNoExp = observe(sNoExp, 0, contentFor(sNoExp.setup));
    vNoExp.expansion = undefined;
    const rNoExp = planVerified(vNoExp, queryFor(sNoExp));
    expect(rNoExp.trace.stages.v30Purify).toBe('not-evaluated');
    expect(rNoExp.trace.stages.v30AllianceReject).toBe('not-evaluated');
    expect(rNoExp.trace.stages.v30UrgentWar).toBe('not-evaluated');

    // 3. Entry guards: outcome, non-active player, eliminated player -> EndTurn at entryGuard, everything after not-evaluated
    const f = makeCompetitionFixture({ personality: 'aggressive', withT: true, watchPercent: 90 });
    for (const mutate of [
      (v: PlayerView) => { v.outcome = { kind: 'score', winners: [0], round: 2, ranking: [] }; },
      (v: PlayerView) => { v.activePlayerId = 1; },
      (v: PlayerView) => { v.economy.player.eliminated = true; },
    ]) {
      const v = structuredClone(f.view);
      mutate(v);
      const r = planVerified(v, f.query);
      expect(r.command.action).toEqual({ type: 'EndTurn' });
      expect(r.trace.stages.entryGuard).toBe('selected');
      expect(r.trace.stages.dedication).toBe('not-evaluated');
      expect(r.trace.stages.v30Purify).toBe('not-evaluated');
      expect(r.trace.stages.v30UrgentWar).toBe('not-evaluated');
    }

    // 4. Hidden state changes (enemy gold, unseen enemy units) produce identical view & identical command
    const sA = structuredClone(f.state);
    const sB = structuredClone(f.state);
    sB.players[1].gold = 9999;
    const farHidden = findLandTile(sB, pos => hexDistance(pos, sB.cities[f.hq0Id].position, sB.map) >= 10);
    sB.units[999] = createMapUnit({ kind: 'pokemon', speciesId: 'dragonite' }, 999, 1, farHidden, f.content);
    const vA = observe(sA, 0, f.content);
    const vB = observe(sB, 0, f.content);
    expect(vA).toEqual(vB);
    expect(planVerified(vA, f.query).command).toEqual(planVerified(vB, f.query).command);
  });

  // =========================================================================
  // Part 2: New 17 scenarios (N1–N17)
  // =========================================================================

  test('N1: existing war with C (<5 rounds, no peace proposal) does not block 84% legacy or 85% urgent war on B', () => {
    for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, watchPercent: pct });
      const pair02 = relationFor(f.view.diplomacy, 0, 2)!;
      pair02.status = 'war';
      pair02.changedAtRound = f.view.round; // < 5 rounds -> no MakePeace(2)
      pair02.proposal = null;
      f.view.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.atPeace = false;
      const r = planVerified(f.view, f.query);
      expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r.trace.selected?.source).toBe(expectedSource);
    }
  });

  test('N2: N=0 (zero scouted enemy combat) preserves eligibility at both 84% and 85% for M=1, M=0 with near logistics, M=2; no near unit blocks both', () => {
    for (const mode of ['m1', 'm0-logistics', 'm2', 'no-near-unit'] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const ownCombat = mode === 'm1' ? 1 : mode === 'm2' ? 2 : 0;
        const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat, enemyCombat: 0, enemyCityDistance: 5, watchPercent: pct });
        if (mode === 'm0-logistics') {
          const hq0Pos = f.state.cities[f.hq0Id].position;
          const settler = createMapUnit({ kind: 'logistics', role: 'settler' }, 950, 0, { ...hq0Pos }, f.content);
          settler.actionLeft = 0;
          f.view.units.push(settler);
        }
        const r = planVerified(f.view, f.query);
        if (mode === 'no-near-unit') {
          expect(r.command.action.type).not.toBe('DeclareWar');
          expect(r.trace.wars[1]?.legacyEligible).toBe(false);
          expect(r.trace.wars[1]?.urgentEligible).toBe(false);
        } else {
          expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(r.trace.selected?.source).toBe(expectedSource);
          expect(r.trace.wars[1]?.knownEnemyCombatCount).toBe(0);
          expect(r.trace.wars[1]?.legacyEligible).toBe(true);
        }
      }
    }
  });

  test('N3: logistics unit within border distance 4 (while 5 pokemon are at distance 6) preserves eligibility at 84% and 85%; moving settler to 6 blocks both', () => {
    for (const settlerDist of [4, 6] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 6, watchPercent: pct });
        const settlerPos = findTileAtExactDistance(f.state, f.enemyPos, settlerDist);
        const settler = createMapUnit({ kind: 'logistics', role: 'settler' }, 955, 0, { ...settlerPos }, f.content);
        settler.actionLeft = 0;
        f.view.units.push(settler);
        const r = planVerified(f.view, f.query);
        if (settlerDist === 4) {
          expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(r.trace.selected?.source).toBe(expectedSource);
          expect(r.trace.wars[1]?.nearestKnownCityDistance).toBe(4);
        } else {
          expect(r.command.action.type).not.toBe('DeclareWar');
          expect(r.trace.wars[1]?.nearestKnownCityDistance).toBe(6);
        }
      }
    }
  });

  test('N4: conservative championship window (10 vs 11 rounds) does NOT block direct war at 84% or 85% (window stays CTA-only in D6)', () => {
    for (const leagueDelta of [10, 11] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const f = makeCompetitionFixture({ personality: 'conservative', withT: false, ownCombat: 8, enemyCombat: 4, enemyCityDistance: 5, watchPercent: pct });
        f.view.expansion!.civilization.championship.victory = null;
        f.view.expansion!.civilization.championship.nextRound = f.view.round + leagueDelta;
        const r = planVerified(f.view, f.query);
        expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
        expect(r.trace.selected?.source).toBe(expectedSource);
      }
    }
  });

  test('N5: multi-front same-round — A=85% (id 1) + B=84% vs B=85% (id 2): both fronts declared in same round without losing B or re-declaring A', () => {
    for (const [bPct, expectedBSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id, hq1Id, enemyPos } = f;
      const hq0 = state.cities[hq0Id];
      const hq2Id = state.players[2].headquartersCityId;
      const pos2 = findTileAtExactDistance(state, hq0.position, 5, [enemyPos]);
      state.cities[hq2Id].position = { ...pos2 };
      // Give P2 4 pokemon too, ensure P1 and P2 are not allied
      for (let i = 0; i < 4; i++) {
        state.units[320 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 320 + i, 2, { ...pos2 }, content);
      }
      state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = null;
      // Set victoryWatch alarms directly on state via pokedex progress isn't needed for seq q+1 if we use faithProgress or watch;
      // Use real state victoryWatch + faithProgress cleanly by setting real faithProgress on B? Easier: set victoryWatch on observed views
      // across real step() so seq q -> seq q+1 is authentic!
      refreshKnowledge(state, content);
      state.knowledge[0].lastKnownCities[hq1Id] = { ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      state.knowledge[0].lastKnownCities[hq2Id] = { ownerId: 2, position: { ...pos2 }, lastSeenRound: state.round, headquartersOf: 2 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round };
        state.knowledge[0].lastKnownUnits[320 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 2, position: { ...pos2 }, lastSeenRound: state.round };
      }

      const alarms = [
        { playerId: 1, route: 'pokedex' as const, percent: 85, round: 1 },
        { playerId: 2, route: 'pokedex' as const, percent: bPct, round: 1 },
      ];

      // Seq q: urgent declares A (1)
      const v1 = observe(state, 0, content);
      v1.expansion!.victoryWatch = alarms;
      const r1 = execPlanned(state, v1, queryFor(state), { subcase: `bPct-${bPct}-seq-q-declare-A`, fixtureKind: 'synthetic-view-patch' });
      expect(r1.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r1.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

      // Apply real step and re-observe at seq q+1 (same round!)
      const s2 = r1.state;
      expect(s2.round).toBe(state.round);
      expect(s2.commandSeq).toBe(state.commandSeq + 1);
      const v2 = observe(s2, 0, content);
      v2.expansion!.victoryWatch = alarms;
      const r2 = planVerified(v2, queryFor(s2));
      expect(r2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
      expect(r2.trace.selected?.source).toBe(expectedBSource);
      // Confirm A (1) is now at war and never re-declared
      expect(r2.trace.wars[1]?.baseStatus).toBe('war');
      expect(r2.trace.wars[1]?.urgentEligible).toBe(false);
    }
  });

  test('N6: Route B strictly keeps original strength thresholds — ZERO new wars from lowered multiplier (agg 3/4/5, exp 5/6/7/8, cons 6/7/8 at 84% vs 85%)', () => {
    const cases: Array<{ personality: AiPersonality; counts: number[]; legacyMin: number }> = [
      { personality: 'aggressive', counts: [3, 4, 5], legacyMin: 5 },
      { personality: 'expansion', counts: [5, 6, 7, 8], legacyMin: 8 },
      { personality: 'conservative', counts: [6, 7, 8], legacyMin: 8 },
    ];
    let lostLegacyOn85 = 0;
    let addedByLoweredMultiplier = 0;

    for (const { personality, counts, legacyMin } of cases) {
      for (const ownCombat of counts) {
        const f84 = makeCompetitionFixture({ personality, withT: false, ownCombat, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 84 });
        const f85 = makeCompetitionFixture({ personality, withT: false, ownCombat, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 85 });
        const r84 = planVerified(f84.view, f84.query);
        const r85 = planVerified(f85.view, f85.query);

        const declared84 = r84.command.action.type === 'DeclareWar';
        const declared85 = r85.command.action.type === 'DeclareWar';
        expect(declared84).toBe(ownCombat >= legacyMin);
        expect(declared85).toBe(ownCombat >= legacyMin);
        expect(r85.trace.wars[1]?.addedOnlyByRouteA).toBe(false);

        if (declared84 && !declared85) lostLegacyOn85++;
        if (!declared84 && declared85) addedByLoweredMultiplier++;
        if (declared85) {
          expect(r85.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
        } else {
          expect(r85.trace.wars[1]?.reason).toBe('insufficient-strength');
        }
      }
    }
    expect(lostLegacyOn85).toBe(0);
    expect(addedByLoweredMultiplier).toBe(0);
  });

  test('N7: W6 reparations demand recomputes after Step 3 Purify (70->30g -> maxPay 18: accepts 18, rejects 19 & 31; control without purify accepts all three)', () => {
    const buildReparationState = (withPurify: boolean, demandGold: number) => {
      const state = createGame(makeSetup(30, ['expansion', 'aggressive', 'conservative']));
      const content = contentFor(state.setup);
      state.round = 6;
      const hq0 = state.players[0].headquartersCityId;
      const hq0Pos = state.cities[hq0].position;
      const pair01 = relationFor(state.diplomacy, 0, 1)!;
      pair01.status = 'war';
      pair01.changedAtRound = 1;
      pair01.citiesLostSinceWar[0] = 1;
      pair01.proposal = { proposerId: 1, recipientId: 0, reparations: { payerId: 0, gold: demandGold, escrowed: false } };

      // Disadvantaged: M=2 vs N=4 (2/4 < 0.7), lost 1 city
      state.units = {};
      for (let i = 0; i < 2; i++) {
        state.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...hq0Pos }, content);
      }
      const enemyPos = findTileAtExactDistance(state, hq0Pos, 2);
      for (let i = 0; i < 4; i++) {
        state.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...enemyPos }, content);
      }
      state.players[0].gold = 70;
      if (withPurify) {
        state.expansion!.faith!.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
        state.expansion!.faith!.pressure[hq0] = { 2: 60 };
      }
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);
      return { state, content, query: queryFor(state), hq0 };
    };

    for (const [demand, expectedWithPurify] of [[18, true], [19, false], [31, false]] as const) {
      // With purify: Step 3 purifies (70->30), next command RespondPeace accepts 18, rejects 19 & 31
      const sPur = buildReparationState(true, demand);
      const r1 = execPlanned(sPur.state, observe(sPur.state, 0, sPur.content), sPur.query, { subcase: `demand-${demand}-purify-70to30` });
      expect(r1.command.action).toEqual({ type: 'PurifyCity', cityId: sPur.hq0 });
      const afterPur = r1.state;
      expect(afterPur.players[0].gold).toBe(30);
      const r2 = planVerified(observe(afterPur, 0, sPur.content), queryFor(afterPur));
      expect(r2.command.action).toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: expectedWithPurify });
      expect(r2.trace.selected?.source).toBe('legacy-respond-peace');

      // Control without purify: 70g -> maxPay = floor(70*60/100) = 42 -> accepts 18, 19, and 31!
      const sNoPur = buildReparationState(false, demand);
      const rNoPur = planVerified(observe(sNoPur.state, 0, sNoPur.content), sNoPur.query);
      expect(rNoPur.command.action).toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });
    }
  });

  test('N8: §3.0 simultaneous legal 7-stage step-by-step chain (Dedication+CTA+Promotion+Purify+BlockedReject+UrgentWar+Policy on distinct targets via real observe), 90g paid-swap positive control vs purify->50g, and concrete free-policy deck shift after war', () => {
    // -----------------------------------------------------------------------
    // Part 1: ALL 7 competing actions legally co-exist on ONE real 4-player GameState,
    //         with distinct targets (CTA defender=3/aggressor=1 vs blocked alliance proposer=2 vs urgent war=1),
    //         stepped sequentially via real `step()` + `observe()` (strictly incrementing commandSeq, ZERO view patching!).
    // -----------------------------------------------------------------------
    let sChain = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative', 'expansion']));
    const cChain = contentFor(sChain.setup);
    sChain.round = 2;
    const hq0 = sChain.players[0].headquartersCityId;
    const hq1 = sChain.players[1].headquartersCityId;
    const hq0Pos = sChain.cities[hq0].position;
    const enemy1Pos = findTileAtExactDistance(sChain, hq0Pos, 5);
    sChain.cities[hq1].position = { ...enemy1Pos };

    // Units: actor 0 has M=5 at hq0 (distance 5 from seat 1's HQ); seat 1 has N=4; seats 2 & 3 stay alive.
    sChain.units = {};
    for (let i = 0; i < 5; i++) {
      sChain.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...hq0Pos }, cChain);
    }
    for (let i = 0; i < 4; i++) {
      sChain.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...enemy1Pos }, cChain);
    }
    sChain.units[300] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 300, 2, { ...sChain.cities[sChain.players[2].headquartersCityId].position }, cChain);
    sChain.units[400] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 400, 3, { ...sChain.cities[sChain.players[3].headquartersCityId].position }, cChain);

    // Real victory watch alarms registered directly on GameState (NO view patching!):
    // - Seat 1: pokedex 85% (target species ceil(0.85 * target))
    // - Seat 2: origin 75% (3 of 4 sanctuary tablets -> floor(300/4) = 75%)
    const targetDocs = sChain.expansion!.world.victory!.targetDocumentedSpecies;
    const docsFor85 = Math.ceil(targetDocs * 0.85);
    const allSpecies = Object.keys(cChain.species) as SpeciesId[];
    for (let i = 0; i < docsFor85; i++) {
      const sp = allSpecies[i];
      sChain.expansion!.world.players[1].pokedex[sp] = {
        speciesId: sp,
        observed: true,
        battled: true,
        captured: true,
        firstObservedRound: 1,
        firstBattleRound: 1,
        firstCaptureRound: 1,
      };
    }
    for (const def of CIVILIZATION_CONTENT.sanctuaries.definitions.slice(0, 3)) {
      sChain.expansion!.civilization.tabletOwners[def.tabletId] = 2;
    }
    resolveVictoryWatchRound(sChain, cChain);

    // Real CallToArms: seat 0 allied with seat 3 (trust 19 -> refuses cleanly keeping 0-1 at peace!), seat 1 declares war on seat 3!
    sChain.expansion!.civilization.relations[relationKey(0, 3)].allianceSinceRound = 1;
    sChain.expansion!.civilization.relations[relationKey(0, 3)].trust = 19;
    sChain.activePlayerId = 1;
    sChain = ok(sChain, 1, { type: 'DeclareWar', targetPlayerId: 3 }).state;

    // Real blocked inbound alliance proposal from seat 2 (completely separate from CTA defender=3 and aggressor=1!):
    sChain.activePlayerId = 2;
    sChain = ok(sChain, 2, { type: 'ProposeAlliance', targetPlayerId: 0 }).state;
    sChain.activePlayerId = 0;

    // Silence unrelated systems, then enable ALL 7 competing stages simultaneously on GameState:
    quietExpansionForActor(sChain, 0);
    // 1) Dedication pending
    sChain.expansion!.eraHonors!.players[0].dedication = { pending: 1, heroic: false, chosen: [], progress: {} };
    // 2) CallToArms (def=3, agg=1) already live in state.expansion.civilization.callToArms
    // 3) Promotion pending on unit 100 (merit: 6 -> exactly 1 earned promotion per PROMOTION_RULES.thresholds[0])
    sChain.expansion!.promotions!.units[100] = { merit: 6, traits: [] };
    // 4) Purify eligible on hq0 with 90g (foreign faith from seat 3, pressure 60)
    sChain.players[0].gold = 90;
    sChain.expansion!.faith!.faiths[3] = { founderId: 3, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    sChain.expansion!.faith!.pressure[hq0] = { 3: 60 };
    // 5) Blocked inbound alliance proposal from seat 2 (75% origin) already live
    // 6) Urgent war target seat 1 (85% pokedex, M=5 >= 1.25*4, dist 5) already live
    // 7) Free policy swap available (stays legal even after Purify spends 90->50g)
    sChain.expansion!.policies![0].adopted = ['gymCode'];
    sChain.expansion!.policies![0].slotted = [];
    sChain.expansion!.policies![0].freeSwap = true;
    sChain.expansion!.policies![0].government = 'gymLeague';
    sChain.expansion!.policies![0].governmentFreeSwap = false;

    refreshKnowledge(sChain, cChain);
    sChain.knowledge[0].lastKnownCities[hq1] = { ownerId: 1, position: { ...enemy1Pos }, lastSeenRound: sChain.round, headquartersOf: 1 };
    for (let i = 0; i < 4; i++) {
      sChain.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...enemy1Pos }, lastSeenRound: sChain.round };
    }

    // Verify ALL 7 competitors are simultaneously legally present on the VERY FIRST observed view (no view edits)!
    const v0 = observe(sChain, 0, cChain);
    const seq0 = v0.commandSeq;
    expect(v0.expansion!.eraHonors!.dedication!.pending).toBe(1);
    expect(activeViewCallToArms(v0)).toEqual([{ allyId: 0, defenderId: 3, aggressorId: 1, round: 2 }]);
    expect(v0.expansion!.promotions!.units[100].merit).toBe(6);
    expect(viewPurifyStatus(v0, hq0)).toMatchObject({ ok: true, gold: 40 });
    expect(v0.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceProposal?.proposerId).toBe(2);
    expect(v0.expansion!.victoryWatch).toEqual(expect.arrayContaining([
      expect.objectContaining({ playerId: 1, route: 'pokedex', percent: 85 }),
      expect.objectContaining({ playerId: 2, route: 'origin', percent: 75 }),
    ]));
    expect(v0.expansion!.policies!.swapCost).toBe(0);

    // Step 1 (seq q+0): Dedication beats CallToArms (both legally active simultaneously!)
    const st1 = execPlanned(sChain, v0, queryFor(sChain), { subcase: 'chain-1-dedication' });
    expect(st1.command.action.type).toBe('ChooseDedication');
    expect(st1.trace.stages.dedication).toBe('selected');
    expect(st1.trace.stages.callToArms).toBe('not-evaluated');

    // Step 2 (seq q+1): CallToArms(def=3, agg=1) beats Promotion
    const v1 = observe(st1.state, 0, cChain);
    expect(v1.commandSeq).toBe(seq0 + 1);
    const st2 = execPlanned(st1.state, v1, queryFor(st1.state), { subcase: 'chain-2-callToArms' });
    expect(st2.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 3, aggressorId: 1, join: false });
    expect(st2.trace.stages.callToArms).toBe('selected');
    expect(st2.trace.stages.promotion).toBe('not-evaluated');

    // Step 3 (seq q+2): Promotion beats Purify
    const v2 = observe(st2.state, 0, cChain);
    expect(v2.commandSeq).toBe(seq0 + 2);
    const st3 = execPlanned(st2.state, v2, queryFor(st2.state), { subcase: 'chain-3-promotion' });
    expect(st3.command.action.type).toBe('PromoteUnit');
    expect(st3.trace.stages.promotion).toBe('selected');
    expect(st3.trace.stages.v30Purify).toBe('not-evaluated');

    // Step 4 (seq q+3): Purify(hq0) beats BlockedReject(2) & UrgentWar(1), deducts 90->50g
    const v3 = observe(st3.state, 0, cChain);
    expect(v3.commandSeq).toBe(seq0 + 3);
    expect(v3.economy.player.gold).toBe(90);
    const st4 = execPlanned(st3.state, v3, queryFor(st3.state), { subcase: 'chain-4-purify-90to50' });
    expect(st4.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
    expect(st4.trace.stages.v30Purify).toBe('selected');
    expect(st4.trace.stages.v30AllianceReject).toBe('not-evaluated');
    expect(st4.state.players[0].gold).toBe(50);

    // Step 5 (seq q+4): BlockedReject(target=2, distinct from CTA 3/1) beats UrgentWar(1)
    const v4 = observe(st4.state, 0, cChain);
    expect(v4.commandSeq).toBe(seq0 + 4);
    const st5 = execPlanned(st4.state, v4, queryFor(st4.state), { subcase: 'chain-5-blockedReject-seat2' });
    expect(st5.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 2, accept: false });
    expect(st5.trace.stages.v30AllianceReject).toBe('selected');
    expect(st5.trace.stages.v30UrgentWar).toBe('not-evaluated');

    // Step 6 (seq q+5): UrgentWar(1) beats Policy!
    const v5 = observe(st5.state, 0, cChain);
    expect(v5.commandSeq).toBe(seq0 + 5);
    const st6 = execPlanned(st5.state, v5, queryFor(st5.state), { subcase: 'chain-6-urgentWar-seat1' });
    expect(st6.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(st6.trace.stages.v30UrgentWar).toBe('selected');
    expect(st6.trace.stages.policy).toBe('not-evaluated');

    // Step 7 (seq q+6): Policy recomputes after war and executes exact bestPolicies(v6)!
    const v6 = observe(st6.state, 0, cChain);
    expect(v6.commandSeq).toBe(seq0 + 6);
    const expectedChainPolicies = bestPolicies(v6);
    expect(expectedChainPolicies.length).toBeGreaterThan(0);
    const st7 = execPlanned(st6.state, v6, queryFor(st6.state), { subcase: 'chain-7-policy-after-war' });
    expect(st7.command.action).toEqual({ type: 'SetPolicies', policyIds: expectedChainPolicies });
    expect(st7.trace.stages.policy).toBe('selected');
    expect(st7.state.expansion!.policies![0].slotted).toEqual(expectedChainPolicies);

    // -----------------------------------------------------------------------
    // Part 2: Paid Policy 90g POSITIVE CONTROL (without purify -> CAN pay 30g swap!)
    //         vs WITH Purify (90->50g -> CANNOT pay 30g swap, threshold 30+60=90)!
    // -----------------------------------------------------------------------
    const f90 = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4 });
    const s90Base = structuredClone(f90.state);
    s90Base.players[0].gold = 90;
    s90Base.expansion!.policies![0].adopted = ['gymCode'];
    s90Base.expansion!.policies![0].slotted = [];
    s90Base.expansion!.policies![0].freeSwap = false; // swapCost = 30 -> requires gold >= 90

    // Positive control: NO foreign pressure (no purify) -> 90g pays 30g for SetPolicies (90->60g)!
    const s90NoPur = structuredClone(s90Base);
    const v90NoPur = observe(s90NoPur, 0, f90.content);
    const expectedPaidDeck = bestPolicies(v90NoPur);
    expect(expectedPaidDeck.length).toBeGreaterThan(0);
    const paidPos = execPlanned(s90NoPur, v90NoPur, queryFor(s90NoPur), { subcase: 'paid-90g-without-purify-positive-control' });
    expect(paidPos.command.action).toEqual({ type: 'SetPolicies', policyIds: expectedPaidDeck });
    expect(paidPos.trace.stages.policy).toBe('selected');
    expect(paidPos.state.players[0].gold).toBe(60);
    expect(paidPos.diff.goldDelta).toBe(-30);
    expect(paidPos.state.expansion!.policies![0].slotted).toEqual(expectedPaidDeck);

    // With eligible purify: Step 3 purifies first (90->50g), next command (seq+1) CANNOT pay 30g!
    const s90WithPur = structuredClone(s90Base);
    s90WithPur.expansion!.faith!.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    s90WithPur.expansion!.faith!.pressure[f90.hq0Id] = { 0: 100, 2: 60 };
    const purFirst = execPlanned(s90WithPur, observe(s90WithPur, 0, f90.content), queryFor(s90WithPur), { subcase: 'paid-90g-with-purify-step1' });
    expect(purFirst.command.action).toEqual({ type: 'PurifyCity', cityId: f90.hq0Id });
    expect(purFirst.state.players[0].gold).toBe(50);
    const afterPur = planVerified(observe(purFirst.state, 0, f90.content), queryFor(purFirst.state), {
      subcase: 'paid-50g-after-purify-cannot-swap',
      fixtureKind: 'real-step-chain',
    });
    expect(afterPur.command.action.type).not.toBe('SetPolicies');
    expect(afterPur.trace.stages.policy).toBe('checked-none');
    expect(purFirst.state.expansion!.policies![0].slotted).toEqual([]);

    // -----------------------------------------------------------------------
    // Part 3: Free Policy + Urgent War -> concrete policy DECK CHANGES from peace deck to war deck!
    //   conservative + lance + ['gymCode', 'rangerCharter', 'breederAssociation'] + gymLeague (3M, 1E, 1W):
    //   - Peace deck (wild slot -> economic 'professorNetwork'):
    //       ['fieldDrill', 'gymChallenge', 'harvestFestival', 'nurseCorps', 'professorNetwork']
    //   - War deck (atWar +15 military flips wild slot -> military 'rangerPatrol'):
    //       ['fieldDrill', 'gymChallenge', 'harvestFestival', 'nurseCorps', 'rangerPatrol']
    // -----------------------------------------------------------------------
    const fDeck = makeCompetitionFixture({ personality: 'conservative', withT: false, ownCombat: 8, enemyCombat: 4 });
    const sDeckBase = structuredClone(fDeck.state);
    sDeckBase.players[0].leaderId = 'lance';
    sDeckBase.expansion!.policies![0].adopted = ['gymCode', 'rangerCharter', 'breederAssociation'];
    sDeckBase.expansion!.policies![0].slotted = [];
    sDeckBase.expansion!.policies![0].freeSwap = true;
    sDeckBase.expansion!.policies![0].government = 'gymLeague';
    sDeckBase.expansion!.policies![0].governmentFreeSwap = false;

    const expectedPeaceDeck = ['fieldDrill', 'gymChallenge', 'harvestFestival', 'nurseCorps', 'professorNetwork'];
    const expectedWarDeck = ['fieldDrill', 'gymChallenge', 'harvestFestival', 'nurseCorps', 'rangerPatrol'];

    // Peace control (no 85% alarm): selects concrete peace deck (with professorNetwork, without rangerPatrol)
    const sPeaceDeck = structuredClone(sDeckBase);
    const peaceDeckExec = execPlanned(sPeaceDeck, observe(sPeaceDeck, 0, fDeck.content), queryFor(sPeaceDeck), {
      subcase: 'free-policy-peace-control-concrete-deck',
    });
    expect(peaceDeckExec.command.action).toEqual({ type: 'SetPolicies', policyIds: expectedPeaceDeck });
    expect(peaceDeckExec.state.expansion!.policies![0].slotted).toEqual(expectedPeaceDeck);

    // With real 85% alarm on GameState (no view patching!): urgent war FIRST, then concrete WAR deck (rangerPatrol replaces professorNetwork)!
    const sWarDeck = structuredClone(sDeckBase);
    const deckTargetDocs = sWarDeck.expansion!.world.victory!.targetDocumentedSpecies;
    const deckDocs85 = Math.ceil(deckTargetDocs * 0.85);
    const deckSpecies = Object.keys(fDeck.content.species) as SpeciesId[];
    for (let i = 0; i < deckDocs85; i++) {
      const sp = deckSpecies[i];
      sWarDeck.expansion!.world.players[1].pokedex[sp] = {
        speciesId: sp,
        observed: true,
        battled: true,
        captured: true,
        firstObservedRound: 1,
        firstBattleRound: 1,
        firstCaptureRound: 1,
      };
    }
    resolveVictoryWatchRound(sWarDeck, fDeck.content);

    const warFirst = execPlanned(sWarDeck, observe(sWarDeck, 0, fDeck.content), queryFor(sWarDeck), {
      subcase: 'free-policy-urgentWar-step1',
    });
    expect(warFirst.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(warFirst.trace.stages.v30UrgentWar).toBe('selected');
    expect(warFirst.trace.stages.policy).toBe('not-evaluated');

    const warDeckExec = execPlanned(warFirst.state, observe(warFirst.state, 0, fDeck.content), queryFor(warFirst.state), {
      subcase: 'free-policy-after-war-concrete-war-deck',
    });
    expect(warDeckExec.command.action).toEqual({ type: 'SetPolicies', policyIds: expectedWarDeck });
    expect(warDeckExec.trace.stages.policy).toBe('selected');
    expect(warDeckExec.state.expansion!.policies![0].slotted).toEqual(expectedWarDeck);
    expect(warDeckExec.state.expansion!.policies![0].slotted).toContain('rangerPatrol');
    expect(warDeckExec.state.expansion!.policies![0].slotted).not.toContain('professorNetwork');
  });

  test('N9: urgent war precedes contest season with UNIQUE eligible entrant (pre-war enters; post-war dist 3 excluded vs dist 4 enters + event), plus independent confluence 70->69g & dist 5->6', () => {
    for (const enemyUnitDist of [3, 4] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id } = f;
      const hq0Pos = state.cities[hq0Id].position;

      // Place ALL 4 visible enemy pokemon at exact distance `enemyUnitDist` from hq0Pos (and reveal via logistics scout).
      const ePos = findTileAtExactDistance(state, hq0Pos, enemyUnitDist);
      for (let i = 0; i < 4; i++) {
        state.units[200 + i].position = { ...ePos };
      }
      const scoutPos = findTileAtExactDistance(state, ePos, 1, [hq0Pos]);
      state.units[190] = createMapUnit({ kind: 'logistics', role: 'settler' }, 190, 0, scoutPos, content);
      state.units[190].actionLeft = 0;

      // Make unit 100 at hq0 the UNIQUE eligible contest entrant:
      // place the other 4 own pokemon (101..104) at distance 9 (> 8) from hq0 with actionLeft = 0!
      // They still count toward M=5 for DeclareWar, while ONLY unit 100 passes contest distance & actionLeft eligibility!
      const farOwnPos = findTileAtExactDistance(state, hq0Pos, 9, [ePos, scoutPos, f.enemyPos]);
      state.units[100].actionLeft = 1;
      for (let i = 1; i < 5; i++) {
        state.units[100 + i].position = { ...farOwnPos };
        state.units[100 + i].actionLeft = 0;
      }

      // Open contest season (round 45), isolate from HoldContest.
      state.round = 45;
      state.expansion!.contests![0].halls = [hq0Id];
      state.expansion!.contests![0].showReadyAtRound = 999;
      state.expansion!.contestSeasons!.entries = {};
      for (const rel of Object.values(state.expansion!.civilization.relations)) {
        rel.allianceLastProposalRound = state.round;
      }
      refreshKnowledge(state, content);
      state.knowledge[0].lastKnownCities[f.hq1Id] = { ownerId: 1, position: { ...f.enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...ePos }, lastSeenRound: state.round };
      }

      // Verify unit 100 is the UNIQUE eligible entrant on the pre-war view!
      const sPreWar = structuredClone(state);
      const vPreWar = observe(sPreWar, 0, content);
      const eligiblePreWar = vPreWar.units
        .filter(u => u.ownerId === 0 && u.kind === 'pokemon' && viewContestEntryBlocker(vPreWar, u.id, content) === null)
        .map(u => u.id);
      expect(eligiblePreWar).toEqual([100]);
      expect(vPreWar.units.some(u => u.ownerId === 1 && hexDistance(u.position, hq0Pos, vPreWar.map) === enemyUnitDist)).toBe(true);

      // Pre-war positive control (SAME unit placement, NO 85% alarm): unique entrant 100 CAN enter contest before war!
      const preWarExec = execPlanned(sPreWar, vPreWar, queryFor(sPreWar), {
        subcase: `dist-${enemyUnitDist}-prewar-unique-entrant-enters`,
        extraLegality: { eligibleEntrants: eligiblePreWar },
      });
      expect(preWarExec.command.action).toEqual({ type: 'EnterContest', unitId: 100 });
      expect(preWarExec.trace.stages.contestSeason).toBe('selected');
      expect(preWarExec.state.expansion!.contestSeasons!.entries[0]?.unitId).toBe(100);
      expect(preWarExec.events.some(e => e.payload.type === 'ContestSeasonEntered' && e.payload.playerId === 0 && e.payload.unitId === 100)).toBe(true);

      // Register real 85% pokedex watch directly on GameState (NO view patching!)
      const sWarSeason = structuredClone(state);
      const targetDocs = sWarSeason.expansion!.world.victory!.targetDocumentedSpecies;
      const docs85 = Math.ceil(targetDocs * 0.85);
      const allSpecies = Object.keys(content.species) as SpeciesId[];
      for (let i = 0; i < docs85; i++) {
        const sp = allSpecies[i];
        sWarSeason.expansion!.world.players[1].pokedex[sp] = {
          speciesId: sp,
          observed: true,
          battled: true,
          captured: true,
          firstObservedRound: 1,
          firstBattleRound: 1,
          firstCaptureRound: 1,
        };
      }
      resolveVictoryWatchRound(sWarSeason, content);

      // Command 1 (seq q): urgent war FIRST (before contest season!)
      const v1 = observe(sWarSeason, 0, content);
      const warStep = execPlanned(sWarSeason, v1, queryFor(sWarSeason), {
        subcase: `dist-${enemyUnitDist}-urgentWar-precedes-season`,
        extraLegality: { eligibleEntrants: eligiblePreWar },
      });
      expect(warStep.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(warStep.trace.stages.v30UrgentWar).toBe('selected');
      expect(warStep.trace.stages.contestSeason).toBe('not-evaluated');

      // Command 2 (seq q+1, re-observed after war): dist 3 excluded from EnterContest; dist 4 enters & emits ContestSeasonEntered!
      const v2 = observe(warStep.state, 0, content);
      expect(v2.commandSeq).toBe(v1.commandSeq + 1);
      if (enemyUnitDist === 3) {
        const r2 = planVerified(v2, queryFor(warStep.state), {
          subcase: 'dist-3-postwar-excluded',
          fixtureKind: 'real-step-chain',
        });
        expect(r2.command.action.type).not.toBe('EnterContest');
        expect(r2.trace.stages.contestSeason).toBe('checked-none');
        expect(warStep.state.expansion!.contestSeasons!.entries[0]).toBeUndefined();
      } else {
        const enterStep = execPlanned(warStep.state, v2, queryFor(warStep.state), {
          subcase: 'dist-4-postwar-unique-entrant-enters',
        });
        expect(enterStep.command.action).toEqual({ type: 'EnterContest', unitId: 100 });
        expect(enterStep.trace.stages.contestSeason).toBe('selected');
        expect(enterStep.state.expansion!.contestSeasons!.entries[0]?.unitId).toBe(100);
        expect(enterStep.events.some(e => e.payload.type === 'ContestSeasonEntered' && e.payload.playerId === 0 && e.payload.unitId === 100)).toBe(true);
      }
    }

    // Independent confluence inputs: gold 70->69 drops purify; nearest unit dist 5->6 drops urgent war!
    const fConf = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 85 });
    fConf.view.expansion!.faith!.ownCityForeignPressure![fConf.hq0Id] = [{ founderId: 2, legend: 'kyogre', pressure: 60 }];
    fConf.view.economy.player.gold = 70;
    expect(planVerified(fConf.view, fConf.query, { subcase: 'confluence-gold-70-purifies' }).command.action).toEqual({ type: 'PurifyCity', cityId: fConf.hq0Id });
    fConf.view.economy.player.gold = 69;
    expect(planVerified(fConf.view, fConf.query, { subcase: 'confluence-gold-69-skips-purify' }).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    const fDist = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 6, watchPercent: 85 });
    expect(planVerified(fDist.view, fDist.query, { subcase: 'confluence-dist-6-no-war' }).command.action.type).not.toBe('DeclareWar');
  });

  test('N10: planNextWithTrace purity, deep equality with planNext, repeatability, frozen view/query/non-empty memory immutability, zero RNG/Math.random/state/console/stdout/stderr side effects', () => {
    const scenarios: Array<{
      name: string;
      state: GameState;
      view: PlayerView;
      query: RuleQueries;
      verify: (r: ReturnType<typeof planNextWithTrace>) => void;
    }> = [];

    // 1. D1 conflict (0 vs 85)
    const sD1 = createGame(makeSetup(30));
    sD1.round = 3;
    quietExpansionForActor(sD1, 0);
    const vD1 = observe(sD1, 0, contentFor(sD1.setup));
    vD1.expansion!.faith!.faithProgress = { 1: 0 };
    vD1.expansion!.victoryWatch = [{ playerId: 1, route: 'faith', percent: 85, round: 2 }];
    scenarios.push({
      name: 'D1-conflict',
      state: sD1,
      view: vD1,
      query: queryFor(sD1),
      verify: r => {
        expect(r.trace.threats[1]).toMatchObject({ faithConflict: true, maxPercent: 0, allianceBlockedByThreat: false, atUrgent85: false });
      },
    });

    // 2. F5 missing key & empty row
    const sF5 = createGame(makeSetup(30));
    sF5.round = 3;
    const hq0 = sF5.players[0].headquartersCityId;
    const posA = findTileAtExactDistance(sF5, sF5.cities[hq0].position, 2);
    const posB = findTileAtExactDistance(sF5, sF5.cities[hq0].position, 2, [posA]);
    sF5.cities[701] = createCity(701, 0, posA, false);
    sF5.cities[702] = createCity(702, 0, posB, false);
    sF5.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    sF5.expansion!.faith!.cityFaith[hq0] = 0;
    sF5.expansion!.faith!.convertedAtRound![hq0] = 1;
    sF5.expansion!.civilization.players[0].offeringPoints = 40;
    sF5.players[0].gold = 50;
    quietExpansionForActor(sF5, 0);
    refreshKnowledge(sF5, contentFor(sF5.setup));
    const vF5 = observe(sF5, 0, contentFor(sF5.setup));
    vF5.expansion!.faith!.ownPressure[701] = 150;
    vF5.expansion!.faith!.ownPressure[702] = 150;
    delete vF5.expansion!.faith!.ownCityForeignPressure![701];
    vF5.expansion!.faith!.ownCityForeignPressure![702] = [];
    scenarios.push({
      name: 'F5-missing-vs-empty',
      state: sF5,
      view: vF5,
      query: queryFor(sF5),
      verify: r => {
        expect(r.trace.cities[701]?.spread?.reason).toBe('insufficient-data');
        expect(r.trace.cities[702]?.spread?.reason).toBe('can-convert-now');
        expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 702 });
      },
    });

    // 3. Active CallToArms early exit
    let sCta = createGame(makeSetup(30));
    sCta.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    sCta = ok(sCta, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    sCta.activePlayerId = 2;
    const vCta = observe(sCta, 2, contentFor(sCta.setup));
    scenarios.push({
      name: 'CTA-early-exit',
      state: sCta,
      view: vCta,
      query: queryFor(sCta),
      verify: r => {
        expect(r.trace.stages.callToArms).toBe('selected');
        expect(r.trace.stages.promotion).toBe('not-evaluated');
        expect(r.trace.stages.v30Purify).toBe('not-evaluated');
        expect(r.trace.stages.v30AllianceReject).toBe('not-evaluated');
        expect(r.trace.stages.v30UrgentWar).toBe('not-evaluated');
        expect(r.trace.stages.faith).toBe('not-evaluated');
        expect(r.trace.stages.legacyPool).toBe('not-evaluated');
        expect(r.trace.threats).toEqual({});
        expect(r.trace.wars).toEqual({});
      },
    });

    for (const sc of scenarios) {
      const frozenView = deepFreeze(structuredClone(sc.view));
      const frozenQuery = deepFreeze({
        ...sc.query,
        ai: structuredClone(sc.query.ai ?? AI_THRESHOLDS),
        content: structuredClone(sc.query.content),
      });
      const initialMemory: RejectedCitySite[] = [
        { playerId: sc.view.playerId, position: { q: 1, r: 1 }, seq: 0 },
        { playerId: (sc.view.playerId + 1) % 3, position: { q: 3, r: 4 }, seq: 0 },
      ];
      const frozenMemory = deepFreeze(structuredClone(initialMemory));
      const mutableMemory = structuredClone(initialMemory);

      const beforeViewJson = JSON.stringify(sc.view);
      const beforeQueryAiJson = JSON.stringify(frozenQuery.ai);
      const beforeQueryContentJson = JSON.stringify(frozenQuery.content);
      const beforeQueryFns = Object.entries(frozenQuery).filter(([, v]) => typeof v === 'function');
      const beforeMemoryJson = JSON.stringify(initialMemory);
      const beforeStateRng = structuredClone(sc.state.rng);
      const beforeStateCommandSeq = sc.state.commandSeq;
      const beforeStateNextEntityId = sc.state.nextEntityId;
      const beforeStateJson = JSON.stringify(sc.state);

      let stdoutBytes = 0;
      let stderrBytes = 0;
      let consoleCalls = 0;
      let mathRandomCalls = 0;
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      const origLog = console.log;
      const origWarn = console.warn;
      const origError = console.error;
      const origInfo = console.info;
      const origRandom = Math.random;

      process.stdout.write = ((chunk: string | Uint8Array) => { stdoutBytes += Buffer.byteLength(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { stderrBytes += Buffer.byteLength(chunk); return true; }) as typeof process.stderr.write;
      console.log = () => { consoleCalls++; };
      console.warn = () => { consoleCalls++; };
      console.error = () => { consoleCalls++; };
      console.info = () => { consoleCalls++; };
      Math.random = () => { mathRandomCalls++; return origRandom(); };

      let main1!: Command;
      let trace1!: ReturnType<typeof planNextWithTrace>;
      let main2!: Command;
      let trace2!: ReturnType<typeof planNextWithTrace>;
      let mainMutMem!: Command;
      let traceMutMem!: ReturnType<typeof planNextWithTrace>;
      try {
        main1 = planNext(frozenView, frozenQuery, frozenMemory);
        trace1 = planNextWithTrace(frozenView, frozenQuery, frozenMemory);
        main2 = planNext(frozenView, frozenQuery, frozenMemory);
        trace2 = planNextWithTrace(frozenView, frozenQuery, frozenMemory);
        // Also verify with UNFROZEN non-empty rejected-city memory so silent `.push()` would be caught!
        mainMutMem = planNext(frozenView, frozenQuery, mutableMemory);
        traceMutMem = planNextWithTrace(frozenView, frozenQuery, mutableMemory);
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        console.log = origLog;
        console.warn = origWarn;
        console.error = origError;
        console.info = origInfo;
        Math.random = origRandom;
      }

      const viewEqual = JSON.stringify(frozenView) === beforeViewJson;
      const queryAiEqual = JSON.stringify(frozenQuery.ai) === beforeQueryAiJson;
      const queryContentEqual = JSON.stringify(frozenQuery.content) === beforeQueryContentJson;
      const queryFnsUnchanged = beforeQueryFns.every(([k, fn]) => (frozenQuery as Record<string, unknown>)[k] === fn);
      const frozenMemoryEqual = JSON.stringify(frozenMemory) === beforeMemoryJson;
      const mutableMemoryEqual = JSON.stringify(mutableMemory) === beforeMemoryJson;
      const stateRngEqual = JSON.stringify(sc.state.rng) === JSON.stringify(beforeStateRng);
      const stateUnchanged = JSON.stringify(sc.state) === beforeStateJson
        && sc.state.commandSeq === beforeStateCommandSeq
        && sc.state.nextEntityId === beforeStateNextEntityId;
      const repeatEqual = JSON.stringify(main1) === JSON.stringify(trace1.command)
        && JSON.stringify(main2) === JSON.stringify(main1)
        && JSON.stringify(trace2) === JSON.stringify(trace1)
        && JSON.stringify(mainMutMem) === JSON.stringify(main1)
        && JSON.stringify(traceMutMem) === JSON.stringify(trace1);

      expect(main1).toEqual(trace1.command);
      expect(main2).toEqual(main1);
      expect(trace2).toEqual(trace1);
      expect(mainMutMem).toEqual(main1);
      expect(traceMutMem).toEqual(trace1);
      expect(viewEqual).toBe(true);
      expect(queryAiEqual).toBe(true);
      expect(queryContentEqual).toBe(true);
      expect(queryFnsUnchanged).toBe(true);
      expect(frozenMemoryEqual).toBe(true);
      expect(mutableMemoryEqual).toBe(true);
      expect(stateRngEqual).toBe(true);
      expect(stateUnchanged).toBe(true);
      expect(mathRandomCalls).toBe(0);
      expect(stdoutBytes).toBe(0);
      expect(stderrBytes).toBe(0);
      expect(consoleCalls).toBe(0);
      sc.verify(trace1);

      if (auditEnabled) {
        const independentWarChecks = evaluateIndependentRouteBWarChecks(frozenView, frozenQuery, trace1.trace, trace1.command);
        pushAuditRow({
          caseId: 'N10',
          subcase: nextSubcaseLabel('N10', `purity-${sc.name}`),
          entryPoint: 'planNext+planNextWithTrace',
          mode: 'plan-only',
          synthetic: true,
          fixtureKind: 'synthetic-view-patch',
          gameplayVersion: frozenView.gameplayVersion ?? null,
          seed: sc.state.setup.seed,
          round: frozenView.round,
          actorId: frozenView.playerId,
          commandSeq: frozenView.commandSeq,
          personality: frozenView.economy.player.personality,
          route: trace1.trace.context.route,
          mainEqualsTrace: JSON.stringify(main1) === JSON.stringify(trace1.command),
          progressSources: summarizeProgressSources(trace1.trace),
          round1Restriction: trace1.trace.round1Restriction as unknown as Record<string, unknown> | null,
          stages: { ...trace1.trace.stages },
          legality: { activeCallToArmsCount: activeViewCallToArms(frozenView).length },
          candidatesAndSkips: summarizeCandidatesAndSkips(trace1.trace),
          warCategory: classifyWarCategory(trace1.command, trace1.trace, independentWarChecks),
          independentWarChecks,
          finalCommand: trace1.command,
          finalStage: trace1.trace.selected?.stage ?? null,
          finalSource: trace1.trace.selected?.source ?? null,
          beforeAfterDiff: {
            viewEqual,
            queryAiEqual,
            queryContentEqual,
            queryFnsUnchanged,
            memoryBeforeLength: initialMemory.length,
            frozenMemoryAfterLength: frozenMemory.length,
            mutableMemoryAfterLength: mutableMemory.length,
            frozenMemoryEqual,
            mutableMemoryEqual,
            stateRngBefore: beforeStateRng,
            stateRngAfter: sc.state.rng,
            stateRngEqual,
            mathRandomCalls,
            stateCommandSeqBefore: beforeStateCommandSeq,
            stateCommandSeqAfter: sc.state.commandSeq,
            stateNextEntityIdBefore: beforeStateNextEntityId,
            stateNextEntityIdAfter: sc.state.nextEntityId,
            stateUnchanged,
            stdoutBytes,
            stderrBytes,
            consoleCalls,
            repeatEqual,
          },
        });
      }
    }
  });

  test('N11: same-round next-seq urgent war after legacy 2-player dissolve or CTA refusal (with cooldown & still-allied controls)', () => {
    // Part A: 2-player era endgame legacy dissolve -> same-round next commandSeq urgent declares war!
    const s2p = createGame(makeSetup(30, ['aggressive', 'expansion']));
    const content2 = contentFor(s2p.setup);
    s2p.round = 3;
    const hq0 = s2p.players[0].headquartersCityId;
    const hq1 = s2p.players[1].headquartersCityId;
    const pos1 = findTileAtExactDistance(s2p, s2p.cities[hq0].position, 5);
    s2p.cities[hq1].position = { ...pos1 };
    s2p.units = {};
    for (let i = 0; i < 5; i++) s2p.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...s2p.cities[hq0].position }, content2);
    for (let i = 0; i < 4; i++) s2p.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...pos1 }, content2);
    s2p.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    quietExpansionForActor(s2p, 0);
    refreshKnowledge(s2p, content2);
    s2p.knowledge[0].lastKnownCities[hq1] = { ownerId: 1, position: { ...pos1 }, lastSeenRound: s2p.round, headquartersOf: 1 };
    for (let i = 0; i < 4; i++) s2p.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...pos1 }, lastSeenRound: s2p.round };

    const alarms2 = [{ playerId: 1, route: 'pokedex' as const, percent: 85, round: 1 }];
    const v2p1 = observe(s2p, 0, content2);
    v2p1.expansion!.victoryWatch = alarms2;
    const r2p1 = execPlanned(s2p, v2p1, queryFor(s2p), { subcase: '2p-dissolve-alliance', fixtureKind: 'synthetic-view-patch' });
    expect(r2p1.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });
    expect(r2p1.trace.selected?.source).toBe('civilization-relation-dissolve');

    const s2pAfter = r2p1.state;
    expect(s2pAfter.round).toBe(s2p.round);
    const v2p2 = observe(s2pAfter, 0, content2);
    v2p2.expansion!.victoryWatch = alarms2;
    const r2p2 = planVerified(v2p2, queryFor(s2pAfter));
    expect(r2p2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r2p2.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

    // Control: peace cooldown not expired -> does NOT declare
    const v2pCool = structuredClone(v2p2);
    relationFor(v2pCool.diplomacy, 0, 1)!.cooldownUntilRound = v2pCool.round + 2;
    expect(planVerified(v2pCool, queryFor(s2pAfter)).command.action.type).not.toBe('DeclareWar');

    // Part B: 3-player CTA refusal (trust 19) dissolves alliance -> same-round next commandSeq urgent declares war on former ally!
    let s3p = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content3 = contentFor(s3p.setup);
    s3p.round = 3;
    const p0Hq = s3p.players[0].headquartersCityId;
    const p1Hq = s3p.players[1].headquartersCityId;
    const p1Pos = findTileAtExactDistance(s3p, s3p.cities[p0Hq].position, 5);
    s3p.cities[p1Hq].position = { ...p1Pos };
    s3p.units = {};
    for (let i = 0; i < 5; i++) s3p.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...s3p.cities[p0Hq].position }, content3);
    for (let i = 0; i < 4; i++) s3p.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...p1Pos }, content3);
    s3p.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    s3p.expansion!.civilization.relations[relationKey(0, 1)].trust = 19; // forces CTA refusal
    s3p.activePlayerId = 2;
    s3p = ok(s3p, 2, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    s3p.activePlayerId = 0;
    quietExpansionForActor(s3p, 0);
    refreshKnowledge(s3p, content3);
    s3p.knowledge[0].lastKnownCities[p1Hq] = { ownerId: 1, position: { ...p1Pos }, lastSeenRound: s3p.round, headquartersOf: 1 };
    for (let i = 0; i < 4; i++) s3p.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...p1Pos }, lastSeenRound: s3p.round };

    const v3p1 = observe(s3p, 0, content3);
    v3p1.expansion!.victoryWatch = alarms2;
    const r3p1 = execPlanned(s3p, v3p1, queryFor(s3p), { subcase: '3p-cta-refuse-dissolves', fixtureKind: 'synthetic-view-patch' });
    expect(r3p1.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 2, join: false });
    const s3pAfter = r3p1.state;
    expect(s3pAfter.round).toBe(s3p.round);
    const v3p2 = observe(s3pAfter, 0, content3);
    v3p2.expansion!.victoryWatch = alarms2;
    const r3p2 = planVerified(v3p2, queryFor(s3pAfter));
    expect(r3p2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r3p2.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
  });

  test('N12: 2-player alliance policy merge — simple-v1 cap 0 allows legacy dissolve; synthetic no-era keeps greatPeople cap 2 or fallback max(1, livingOpponents) >= 1 (incl. 0 opponents)', () => {
    const state = createGame(makeSetup(30, ['expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 3;
    state.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. simple-v1 (era mode): cap 0 allows legacy DissolveAlliance
    const vEra = observe(state, 0, content);
    vEra.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 75, round: 2 }];
    const rEra = planVerified(vEra, queryFor(state));
    expect(rEra.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });
    expect(rEra.trace.alliancePolicy?.mergedMaximumAllies).toBe(0);

    // 2. Synthetic no-era WITH greatPeople wrapper -> cap 2, does NOT dissolve existing alliance!
    const vNoEraGp = structuredClone(vEra);
    delete (vNoEraGp as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    vNoEraGp.expansion!.greatPeople = {
      owned: [],
      current: { scientist: null, engineer: null, merchant: null, general: null, artist: null },
      points: { scientist: 0, engineer: 0, merchant: 0, general: 0, artist: 0 },
      passed: {},
      claimed: [],
    } as unknown as NonNullable<PlayerView['expansion']>['greatPeople'];
    const rGp = planVerified(vNoEraGp, queryFor(state));
    expect(rGp.command.action.type).not.toBe('DissolveAlliance');
    expect(rGp.trace.alliancePolicy?.mergedMaximumAllies).toBe(2);
    expect(rGp.trace.alliancePolicy?.mergedBlockedTargetPlayerIds).toEqual([1]);

    // 3. Synthetic no-era WITHOUT greatPeople wrapper -> fallback max(1, 1) = 1, does NOT dissolve existing alliance!
    const vNoEraPlain = structuredClone(vEra);
    delete (vNoEraPlain as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    delete vNoEraPlain.expansion!.greatPeople;
    const rPlain = planVerified(vNoEraPlain, queryFor(state));
    expect(rPlain.command.action.type).not.toBe('DissolveAlliance');
    expect(rPlain.trace.alliancePolicy?.mergedMaximumAllies).toBe(1);
    expect(rPlain.trace.alliancePolicy?.mergedBlockedTargetPlayerIds).toEqual([1]);

    // 4. 0 living opponents: merge helper never yields 0 when constructing fallback, and with no new blocks passes undefined without fabricating actions.
    const mergeEmpty = mergeCivilizationAlliancePolicy(undefined, [], 0, false, false, false);
    const mergeOneBlock = mergeCivilizationAlliancePolicy(undefined, [1], 0, false, false, false);
    expect(mergeEmpty.policy).toBeUndefined();
    expect(mergeOneBlock.policy?.maximumAllies).toBe(1);
    if (auditEnabled) {
      pushAuditRow({
        caseId: 'N12',
        subcase: nextSubcaseLabel('N12', 'zero-living-opponents-fallback-helper'),
        entryPoint: 'helper-mergeCivilizationAlliancePolicy',
        mode: 'plan-only',
        synthetic: true,
        fixtureKind: 'synthetic-view-patch',
        gameplayVersion: 30,
        seed: 2027,
        round: 3,
        actorId: 0,
        commandSeq: 0,
        personality: 'expansion',
        route: 'B',
        mainEqualsTrace: null,
        progressSources: null,
        round1Restriction: null,
        stages: null,
        legality: { livingOpponents: 0 },
        candidatesAndSkips: { mergeEmpty: mergeEmpty.trace, mergeOneBlock: mergeOneBlock.trace },
        warCategory: 'none',
        independentWarChecks: [],
        finalCommand: null,
        finalStage: null,
        finalSource: 'helper-policy-merge',
        beforeAfterDiff: null,
      });
    }
  });

  test('N13: R1 seat-order asymmetry under C4-4 recommended (first-mover aggressive accepts in R2 vs second-mover rejects in R1 locking until R12) + cap-full & strategic-block controls', () => {
    const buildR1 = (personalities: AiPersonality[]) => {
      const s = createGame(makeSetup(30, personalities));
      const content = contentFor(s.setup);
      s.round = 1;
      s.units = {};
      for (let i = 0; i < 3; i++) {
        const pos = s.cities[s.players[i].headquartersCityId].position;
        s.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, i, { ...pos }, content);
        quietExpansionForActor(s, i, { allowRelations: true });
      }
      for (const rel of Object.values(s.expansion!.civilization.relations)) {
        rel.allianceLastProposalRound = null;
        rel.tradeSinceRound = 1;
      }
      refreshKnowledge(s, content);
      return { state: s, content };
    };

    // Case 1: First-mover aggressive (seat 0) ends R1 -> seat 1 proposes in R1 -> R2 seat 0 accepts!
    const g1 = buildR1(['aggressive', 'expansion', 'conservative']);
    expect(planVerified(observe(g1.state, 0, g1.content), queryFor(g1.state)).command.action.type).not.toBe('ProposeAlliance');
    let s1 = ok(g1.state, 0, { type: 'EndTurn' }).state;
    // Seat 1 (expansion) proposes to seat 0 in R1
    s1 = ok(s1, 1, { type: 'ProposeAlliance', targetPlayerId: 0 }).state;
    s1 = ok(s1, 1, { type: 'EndTurn' }).state;
    s1 = ok(s1, 2, { type: 'EndTurn' }).state;
    expect(s1.round).toBe(2);
    expect(s1.activePlayerId).toBe(0);
    const rFirstMoverR2 = planVerified(observe(s1, 0, g1.content), queryFor(s1));
    expect(rFirstMoverR2.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: true });

    // Case 2: First-mover expansion (seat 0) proposes in R1 -> second-mover aggressive (seat 1) rejects in R1 -> R11 blocked, R12 allowed!
    const g2 = buildR1(['expansion', 'aggressive', 'conservative']);
    let s2 = ok(g2.state, 0, { type: 'ProposeAlliance', targetPlayerId: 1 }).state;
    s2 = ok(s2, 0, { type: 'EndTurn' }).state;
    expect(s2.round).toBe(1);
    expect(s2.activePlayerId).toBe(1);
    const rSecondMoverR1 = execPlanned(s2, observe(s2, 1, g2.content), queryFor(s2), { subcase: 'second-mover-R1-rejects' });
    expect(rSecondMoverR1.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 0, accept: false });
    expect(rSecondMoverR1.trace.selected?.source).toBe('v30-alliance-reject-aggressive-r1');
    s2 = rSecondMoverR1.state;
    s2.expansion!.civilization.relations[relationKey(1, 2)].allianceLastProposalRound = 100;
    s2.round = 11;
    expect(planVerified(observe(s2, 1, g2.content), queryFor(s2)).command.action.type).not.toBe('ProposeAlliance');
    s2.round = 12;
    expect(planVerified(observe(s2, 1, g2.content), queryFor(s2)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 0 });

    // Controls: alliance cap full OR strategicAllianceBlock active -> even first-mover R2 rejects via Step 7 (NOT attributed to R1/seat order)!
    const s1CapFull = structuredClone(s1);
    s1CapFull.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
    const rCapFull = planVerified(observe(s1CapFull, 0, g1.content), queryFor(s1CapFull));
    expect(rCapFull.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rCapFull.trace.stages.v30AllianceReject).toBe('checked-none');
    expect(rCapFull.trace.selected?.source).toBe('civilization-relation-respond-alliance');

    const s1Strat = structuredClone(s1);
    const hq0Pos = s1Strat.cities[s1Strat.players[0].headquartersCityId].position;
    s1Strat.units[150] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 150, 0, { ...hq0Pos }, g1.content);
    s1Strat.units[151] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 151, 0, { ...hq0Pos }, g1.content);
    s1Strat.knowledge[0].lastKnownCities[s1Strat.players[1].headquartersCityId] = {
      ownerId: 1, position: { ...s1Strat.cities[s1Strat.players[1].headquartersCityId].position }, lastSeenRound: 2, headquartersOf: 1,
    };
    const rStrat = planVerified(observe(s1Strat, 0, g1.content), queryFor(s1Strat));
    expect(rStrat.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rStrat.trace.stages.v30AllianceReject).toBe('checked-none');
    expect(rStrat.trace.selected?.source).toBe('civilization-relation-respond-alliance');
  });

  test('N14: pokedex jump <75%->100% unregistered skips new alarm (registered refreshes to 100 keeping round) + bidirectional diplomacy/civ peace mismatch blocks RespondAlliance in Step 4 and Step 7 without mutating view', () => {
    // Part A: Pokedex jump from <75% straight to 100% (visitor species, regional dex not won)
    const sDex = createGame(makeSetup(30));
    const content = contentFor(sDex.setup);
    sDex.round = 4;
    const target = sDex.expansion!.world.victory!.targetDocumentedSpecies;
    const dex = sDex.expansion!.world.players[1].pokedex;
    const allSpecies = Object.keys(dex) as SpeciesId[];
    // Mark `target` species as observed+captured directly (100% without ever being warned at 75–99%)
    for (const sp of allSpecies.slice(0, target)) {
      dex[sp].observed = true;
      dex[sp].captured = true;
    }
    const eventsUnreg = resolveVictoryWatchRound(sDex, content);
    expect(eventsUnreg.some(e => e.type === 'VictoryWatchAlarm' && e.playerId === 1 && e.route === 'pokedex')).toBe(false);
    const vUnreg = observe(sDex, 0, content);
    expect(vUnreg.expansion!.victoryWatch!.some(a => a.playerId === 1 && a.route === 'pokedex')).toBe(false);
    expect(planVerified(vUnreg, queryFor(sDex)).trace.threats[1]?.allianceBlockedByThreat).toBe(false);

    // Already registered alarm at round 2 -> refreshes percent to 100 while preserving original round 2!
    sDex.expansion!.victoryWatch![1] = { pokedex: 2 };
    const vReg = observe(sDex, 0, content);
    const alarm = vReg.expansion!.victoryWatch!.find(a => a.playerId === 1 && a.route === 'pokedex');
    expect(alarm).toEqual({ playerId: 1, route: 'pokedex', percent: 100, round: 2 });
    expect(planVerified(vReg, queryFor(sDex)).trace.threats[1]).toMatchObject({ maxPercent: 100, allianceBlockedByThreat: true, atUrgent85: true });

    // Part B: Bidirectional peace mismatch blocks RespondAlliance in BOTH Step 4 and Step 7 without mutating input view!
    const sMis = createGame(makeSetup(30, ['expansion', 'expansion', 'conservative']));
    const cMis = contentFor(sMis.setup);
    sMis.round = 3;
    quietExpansionForActor(sMis, 0, { allowRelations: true });
    for (const rel of Object.values(sMis.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = 3;
      rel.tradeSinceRound = 1;
    }
    const baseMisView = observe(sMis, 0, cMis);
    baseMisView.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 75, round: 2 }];
    baseMisView.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceProposal = { proposerId: 1, proposedRound: 3 };

    // Mismatch 1: rel.atPeace = true, diplomacy.status = 'war'
    const vMis1 = structuredClone(baseMisView);
    relationFor(vMis1.diplomacy, 0, 1)!.status = 'war';
    vMis1.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.atPeace = true;
    const snap1 = structuredClone(vMis1);
    const rMis1 = planVerified(vMis1, queryFor(sMis));
    expect(rMis1.command.action.type).not.toBe('RespondAlliance');
    expect(rMis1.trace.allianceRejects[1]?.reason).toBe('peace-mismatch-or-war');
    expect(vMis1).toEqual(snap1);

    // Mismatch 2: rel.atPeace = false, diplomacy.status = 'peace'
    const vMis2 = structuredClone(baseMisView);
    relationFor(vMis2.diplomacy, 0, 1)!.status = 'peace';
    vMis2.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.atPeace = false;
    const snap2 = structuredClone(vMis2);
    const rMis2 = planVerified(vMis2, queryFor(sMis));
    expect(rMis2.command.action.type).not.toBe('RespondAlliance');
    expect(rMis2.trace.allianceRejects[1]?.reason).toBe('peace-mismatch-or-war');
    expect(vMis2).toEqual(snap2);

    // Normal consistent peace + threat ban -> Step 4 explicitly rejects!
    const rOk = planVerified(baseMisView, queryFor(sMis));
    expect(rOk.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rOk.trace.selected?.source).toBe('v30-alliance-reject-threat');
  });

  test('N15: both offering entry points & caps — shrine city (0 sanctuaries, cap 60, food>=20/gold>=80) vs sanctuary path (1 sanctuary, cap 80, food>=10/gold>=120, 4 phantoms summoned per §5.2)', () => {
    // Group 1: planFaithAction shrine path (0 sanctuaries -> cap 60)
    const s1 = createGame(makeSetup(30));
    const c1 = contentFor(s1.setup);
    s1.round = 3;
    const hq0 = s1.players[0].headquartersCityId;
    quietExpansionForActor(s1, 0);
    delete s1.expansion!.civilization.players[0].offeredThisRoundByCity[hq0];
    s1.expansion!.essences!.gyms[hq0] = 'blaze'; // shrine city
    // Ensure 0 owned sanctuaries -> cap = 60
    for (const site of s1.expansion!.civilization.sanctuaries) site.ownerId = 1;
    // Prevent FoundFaith from firing
    s1.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    s1.expansion!.faith!.cityFaith[hq0] = 0;

    // 57 -> clamps to 60 via food>=20
    s1.cities[hq0].food = 20;
    s1.players[0].gold = 0;
    s1.expansion!.civilization.players[0].offeringPoints = 57;
    const rOffer1 = execPlanned(s1, observe(s1, 0, c1), queryFor(s1), { subcase: 'shrine-57-clamps-to-60' });
    expect(rOffer1.command.action).toEqual({ type: 'MakeOffering', cityId: hq0, resource: 'food' });
    expect(rOffer1.trace.selected?.source).toBe('faith-offering');
    expect(rOffer1.state.expansion!.civilization.players[0].offeringPoints).toBe(60);

    // 60 -> cap reached, does NOT offer
    s1.expansion!.civilization.players[0].offeringPoints = 60;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action.type).not.toBe('MakeOffering');

    // Threshold - 1 (food 19, gold 79) at 57 -> does NOT offer; gold 80 -> offers gold
    s1.expansion!.civilization.players[0].offeringPoints = 57;
    s1.cities[hq0].food = 19;
    s1.players[0].gold = 79;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action.type).not.toBe('MakeOffering');
    s1.players[0].gold = 80;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action).toEqual({ type: 'MakeOffering', cityId: hq0, resource: 'gold' });

    // Group 2: planOfferingOrPhantom sanctuary path (1 sanctuary -> cap 80; 4 of 5 phantoms summoned so next summon costs 90 > 80 and allPhantomsSummoned is false!)
    const s2 = createGame(makeSetup(30));
    const c2 = contentFor(s2.setup);
    s2.round = 3;
    const hq2 = s2.players[0].headquartersCityId;
    quietExpansionForActor(s2, 0);
    delete s2.expansion!.civilization.players[0].offeredThisRoundByCity[hq2];
    for (const site of s2.expansion!.civilization.sanctuaries) site.ownerId = 1;
    s2.expansion!.civilization.sanctuaries[0].ownerId = 0; // 1 sanctuary -> cap = 80!
    // No gym/hall on hq2 so planFaithAction skips; 4 of 5 phantoms summoned per §5.2 item 1
    const firstFour = CIVILIZATION_CONTENT.phantoms.definitions.slice(0, 4).map(d => d.id);
    s2.expansion!.civilization.players[0].summonedPhantomIds = [...firstFour];
    s2.expansion!.civilization.players[0].hallOfFame = [...firstFour];
    s2.expansion!.civilization.players[0].activePhantoms = [];
    s2.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    s2.expansion!.faith!.cityFaith[hq2] = 0;

    // 77 -> clamps to 80 via food>=10
    s2.cities[hq2].food = 10;
    s2.players[0].gold = 0;
    s2.expansion!.civilization.players[0].offeringPoints = 77;
    const rOffer2 = execPlanned(s2, observe(s2, 0, c2), queryFor(s2), { subcase: 'sanctuary-77-clamps-to-80' });
    expect(rOffer2.command.action).toEqual({ type: 'MakeOffering', cityId: hq2, resource: 'food' });
    expect(rOffer2.trace.selected?.source).toBe('civilization-offering');
    expect(rOffer2.state.expansion!.civilization.players[0].offeringPoints).toBe(80);

    // 80 -> cap reached, does NOT offer
    s2.expansion!.civilization.players[0].offeringPoints = 80;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action.type).not.toBe('MakeOffering');

    // Threshold - 1 (food 9, gold 119) at 77 -> does NOT offer; gold 120 -> offers gold
    s2.expansion!.civilization.players[0].offeringPoints = 77;
    s2.cities[hq2].food = 9;
    s2.players[0].gold = 119;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action.type).not.toBe('MakeOffering');
    s2.players[0].gold = 120;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action).toEqual({ type: 'MakeOffering', cityId: hq2, resource: 'gold' });
  });

  test('N16: 2-player endgame stale callToArms — synthetic view retains stale entry blocking legacy DissolveAlliance, while real observe() filters it and dissolves', () => {
    const state = createGame(makeSetup(30, ['expansion', 'conservative', 'aggressive']));
    const content = contentFor(state.setup);
    state.round = 3;
    state.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    // Seat 2 attacked seat 1 then was eliminated -> stale CTA remains if pushed manually
    eliminateCivilization(state, 2, content);
    state.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 2, defenderId: 1, round: 2 }];
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. Real observeCivilization filters out the stale CTA -> Step 2 skips, Step 7 dissolves!
    const vReal = observe(state, 0, content);
    expect(vReal.expansion!.civilization.callToArms).toEqual([]);
    const rReal = planVerified(vReal, queryFor(state));
    expect(rReal.trace.stages.callToArms).toBe('checked-none');
    expect(rReal.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });

    // 2. Synthetic view keeping the stale CTA -> activeViewCallToArms still ignores it in Step 2,
    //    yet alliances.ts:193 raw array `.some(...)` blocks legacy DissolveAlliance!
    const vStale = structuredClone(vReal);
    vStale.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 2, defenderId: 1, round: 2 }];
    const rStale = planVerified(vStale, queryFor(state));
    expect(rStale.trace.stages.callToArms).toBe('checked-none');
    expect(rStale.command.action.type).not.toBe('DissolveAlliance');
  });

  test('N17: step() wraps UnitRemoved(deficitDisbanded) inside event.payload (explaining why baseline-run.mts disband=0 cannot prove zero disbands)', () => {
    const state = createGame(makeSetup(30, ['expansion', 'aggressive']));
    const content = contentFor(state.setup);
    // Put seat 0 on its 2nd consecutive deficit round with negative gold and 2 pokemon -> resolveEconomy disbands 1 unit!
    const hq0Pos = state.cities[state.players[0].headquartersCityId].position;
    state.units[901] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 901, 0, { ...hq0Pos }, content);
    state.units[902] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 902, 0, { ...hq0Pos }, content);
    state.players[0].gold = -50;
    state.players[0].deficitRounds = 1;
    state.players[0].bankrupt = true;

    // Raw payload from resolveEconomy
    const rawPayloads = resolveEconomy(structuredClone(state), content);
    expect(rawPayloads.some(p => p.type === 'UnitRemoved' && p.reason === 'deficitDisbanded')).toBe(true);

    // Wrapped events from step() EndTurn at end-of-round (seat 1 ends turn)
    state.activePlayerId = 1;
    const beforeN17 = snapshotStateForDiff(state, 0);
    const beforeUnitsCount = Object.keys(state.units).length;
    const ended = ok(state, 1, { type: 'EndTurn' });
    const afterN17 = snapshotStateForDiff(ended.state, 0);
    // Legacy bug in baseline-run.mts: checking outer `e.type` finds 0!
    const outerBugCount = ended.events.filter(e => (e as unknown as { type?: string }).type === 'UnitRemoved').length;
    // Unified runner: unwrapping `e.payload` finds >= 1 (and <= 1 per civ per round)!
    const payloadCount = ended.events.filter(e => e.payload.type === 'UnitRemoved' && e.payload.reason === 'deficitDisbanded').length;
    expect(outerBugCount).toBe(0);
    expect(payloadCount).toBe(1);
    expect(W5_PURIFY_MIN_FOREIGN_PRESSURE).toBe(50);
    expect(W5_PURIFY_GOLD_RESERVE).toBe(30);

    if (auditEnabled) {
      pushAuditRow({
        caseId: 'N17',
        subcase: nextSubcaseLabel('N17', 'step-wraps-deficitDisbanded-in-payload'),
        entryPoint: 'core-resolveEconomy',
        mode: 'executed',
        synthetic: true,
        fixtureKind: 'synthetic-state-setup',
        gameplayVersion: 30,
        seed: state.setup.seed,
        round: state.round,
        actorId: 1,
        commandSeq: state.commandSeq,
        personality: state.players[1].personality,
        route: 'B',
        mainEqualsTrace: null,
        progressSources: null,
        round1Restriction: null,
        stages: null,
        legality: { stepOk: true, rawPayloadsHasDisband: true, outerBugCount, payloadCount },
        candidatesAndSkips: null,
        warCategory: 'none',
        independentWarChecks: [],
        finalCommand: { actorId: 1, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } },
        finalStage: 'core-resolveEconomy',
        finalSource: 'deficit-disband-payload-wrapper',
        beforeAfterDiff: {
          ...computeStepDiff(beforeN17, afterN17, ended.events),
          unitsBefore: beforeUnitsCount,
          unitsAfter: Object.keys(ended.state.units).length,
          outerBugCount,
          payloadCount,
        },
      });
    }
  });
});

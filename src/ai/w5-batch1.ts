// Gameplay v30 W5 AI Batch 1 (swarm-r1/plan/module-plan.md §2.9): A1, A2, A5 — strictly isV30(view) gated, pure PlayerView only.
// - A1: resume city production once pending deployment has waited ≥ 2 rounds; prioritize legal clearing of visible wild Pokémon within 2 hexes of own capital.
// - A2: skip non-exception Capture throws with preview probability < 35% (exhausted targets and the certain first ball remain exempt).
// - A5: coordinate same-tile settler + combat-unit departure, or route unescorted settlers around tiles within 2 hexes of visible active nests.
// Never reads hidden authoritative state, never modifies rules/thresholds, never touches A3/A4 or sanctuary mechanics.
import { isV30 } from '../content/pace-v30.ts';
import type { BallId } from '../content/economy.ts';
import type { Content } from '../content/units.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { viewIsRaidUnit } from '../core/raids.ts';
import { viewIsRivalUnit } from '../core/rivals.ts';
import { isEmbarked } from '../core/terrain.ts';
import { isExhausted, viewFirstBallUsed } from '../core/wild-encounters.ts';
import type { RuleQueries } from './query.ts';

export const W5_AI_V30 = {
  /** A1: minimum rounds a pending deployment waits before normal city production resumes. */
  pendingDeploymentResumeRounds: 2,
  /** A1: hex distance from own capital within which visible wild Pokémon trigger high-priority clearing. */
  capitalWildClearRadius: 2,
  /** A1: maximum hex distance from a capital wild for nearby combat Pokémon to rally for clearing. */
  capitalWildRallyReach: 6,
  /** A2: minimum capture probability (%) for non-exception throws. */
  captureMinProbability: 35,
  /** A5: hex distance around visible active nests that unescorted settlers route around. */
  settlerNestAvoidRadius: 2,
} as const;

export type ActiveNestSite = { id: number; position: Hex };

/**
 * A1 (v30): whether a city's pending deployments still block queueing new production.
 * Before v30, any pending deployment blocks queueing; in v30, once at least one pending deployment
 * has waited >= 2 rounds (`view.round - enteredAtRound >= 2`), production resumes normally.
 */
export function pendingBlocksProduction(
  view: Pick<PlayerView, 'gameplayVersion' | 'round'>,
  city: Pick<PlayerView['economy']['cities'][number], 'pendingDeployments'>,
): boolean {
  if (!city.pendingDeployments.length) return false;
  if (!isV30(view)) return true;
  return city.pendingDeployments.every(
    pending => view.round - pending.enteredAtRound < W5_AI_V30.pendingDeploymentResumeRounds,
  );
}

/**
 * A1 (v30): visible wild Pokémon within 2 hexes of the actor's own capital (PlayerView only).
 * Excludes rival trainer Pokémon (handled by rival response / ignored for other civs) and Max Raid bosses.
 */
export function capitalWildTargets(view: PlayerView): MapUnit[] {
  if (!isV30(view)) return [];
  const capital = view.economy.cities.find(city => city.id === view.economy.player.headquartersCityId);
  if (!capital) return [];
  return view.units
    .filter(unit =>
      unit.ownerId === null
      && unit.kind === 'pokemon'
      && !viewIsRivalUnit(view, unit.id)
      && !viewIsRaidUnit(view, unit.id)
      && hexDistance(unit.position, capital.position, view.map) <= W5_AI_V30.capitalWildClearRadius)
    .sort((a, b) =>
      hexDistance(a.position, capital.position, view.map) - hexDistance(b.position, capital.position, view.map)
      || a.hp - b.hp
      || a.id - b.id);
}

/**
 * A1 (v30): nearby own combat Pokémon assigned to approach visible wild Pokémon within 2 hexes of own capital
 * when not already in attack range. Caps team size to avoid pulling distant war fronts across the map.
 */
export function capitalWildClearTeam(
  view: PlayerView,
  wilds: readonly MapUnit[],
  combat: readonly MapUnit[],
  content: Content,
): Set<number> {
  if (!isV30(view) || !wilds.length) return new Set();
  const maxResponders = Math.max(2, wilds.length * 2);
  const nearestWildDist = (unit: MapUnit) =>
    Math.min(...wilds.map(target => hexDistance(unit.position, target.position, view.map)));
  return new Set(
    combat
      .filter(unit => unit.actionLeft === 1 && !isEmbarked(unit, view.map, content) && nearestWildDist(unit) <= W5_AI_V30.capitalWildRallyReach)
      .sort((a, b) => nearestWildDist(a) - nearestWildDist(b) || a.id - b.id)
      .slice(0, maxResponders)
      .map(unit => unit.id),
  );
}

/** A2 (v30): whether a wild target is exempt from the 35% capture floor (exhausted or certain first ball). */
export function isCaptureFloorException(view: PlayerView, target: MapUnit): boolean {
  return target.ownerId === null && (isExhausted(target, view.round) || !viewFirstBallUsed(view));
}

/** A2 (v30): whether a Capture throw with preview `probability` at `target` meets the v30 floor or exception rules. */
export function allowsCaptureThrow(view: PlayerView, target: MapUnit, probability: number): boolean {
  if (!isV30(view)) return true;
  return isCaptureFloorException(view, target) || probability >= W5_AI_V30.captureMinProbability;
}

/**
 * A2 (v30): evaluates capture probability for a visible wild target with `ballId` by delegating to `query.capture`
 * (single source of truth with `previewCapture` & `combat.ts`, zero duplicated capture formulas, zero hidden info).
 * Used for pre-adjacency checks (`BuyBall` and `catchableWild` pursuit) in v30.
 */
export function projectedCaptureProbability(
  view: PlayerView,
  target: MapUnit,
  ballId: BallId,
  query: RuleQueries,
  content: Content,
  combat: readonly MapUnit[],
): number | null {
  const player = view.economy.player;
  if (!combat.length || !player.research.unlockedIds.includes('domestication')
    || !player.research.unlockedIds.includes(content.balls[ballId].requiredTech)) return null;
  const ring = neighbors(target.position, view.map);
  const landAdj = ring.find(hex => {
    const idx = hexToIndex(hex, view.map);
    return idx !== null && view.map.tiles[idx] !== 'ocean';
  });
  const adj = landAdj ?? ring[0];
  if (!adj) return null;
  const probeUnit = combat.find(unit => !isEmbarked({ ...unit, position: adj }, view.map, content)) ?? combat[0];
  const probe: MapUnit = { ...probeUnit, position: adj, actionLeft: 1 };
  const probeView: PlayerView = {
    ...view,
    units: [probe, target],
    economy: {
      ...view.economy,
      player: {
        ...player,
        ballInventory: { ...player.ballInventory, [ballId]: Math.max(1, player.ballInventory[ballId]) },
      },
    },
  };
  const preview = query.capture(probeView, probe.id, target.id, ballId, content);
  return preview.ok ? preview.probability : null;
}

/** A2 (v30): whether `target` qualifies for a throw with `ballId` under v30 rules (used for BuyBall / chase filtering). */
export function qualifiesForCaptureBallV30(
  view: PlayerView,
  target: MapUnit,
  ballId: BallId,
  query: RuleQueries,
  content: Content,
  combat: readonly MapUnit[],
): boolean {
  if (!isV30(view)) return true;
  if (isCaptureFloorException(view, target)) return true;
  const probability = projectedCaptureProbability(view, target, ballId, query, content, combat);
  return probability !== null && probability >= W5_AI_V30.captureMinProbability;
}

/** A5 (v30): currently visible active nests from PlayerView (never reads hidden fogged nests). */
export function visibleActiveNests(view: PlayerView): ActiveNestSite[] {
  if (!isV30(view)) return [];
  return (view.expansion?.world.nests ?? [])
    .filter(nest => nest.hp > 0)
    .map(nest => ({ id: nest.id, position: nest.position }));
}

/** A5 (v30): tile indices within 2 hexes of any visible active nest. */
export function activeNestHazardTiles(view: PlayerView, nests: readonly ActiveNestSite[]): Set<number> {
  const hazards = new Set<number>();
  if (!nests.length) return hazards;
  for (let idx = 0; idx < view.map.tiles.length; idx++) {
    const pos = indexToHex(idx, view.map);
    if (nests.some(nest => hexDistance(nest.position, pos, view.map) <= W5_AI_V30.settlerNestAvoidRadius)) {
      hazards.add(idx);
    }
  }
  return hazards;
}

/** A5 (v30): minimum hex distance from `position` to any visible active nest (Infinity if none). */
export function nearestNestDistance(view: PlayerView, position: Hex, nests: readonly ActiveNestSite[]): number {
  if (!nests.length) return Infinity;
  return Math.min(...nests.map(nest => hexDistance(nest.position, position, view.map)));
}

/** A5 (v30): minimum hex distance to any visible active nest over all entered tiles (`path.slice(1)`). */
export function pathMinNestDistance(view: PlayerView, path: readonly Hex[], nests: readonly ActiveNestSite[]): number {
  if (!nests.length || path.length <= 1) return Infinity;
  let min = Infinity;
  for (let i = 1; i < path.length; i++) {
    const d = nearestNestDistance(view, path[i], nests);
    if (d < min) min = d;
  }
  return min;
}

/**
 * A5 (v30): evacuation tier for an unaccompanied settler that starts INSIDE radius 2 of one or more visible active nests.
 * Lower tier is strictly safer (handles single nests, rough terrain, and overlapping visible active nests uniformly):
 *   1 = clean exit: every entered tile in `path.slice(1)` is strictly outside radius 2 of all visible active nests
 *   2 = monotone non-deepening exit: ends outside radius 2 and never dips closer than `startDist`
 *   3 = monotone outward retreat: still inside radius 2, strictly increases distance without dipping closer than `startDist`
 *   4 = corridor exit: ends outside radius 2 when no non-deepening exit/retreat exists
 *   5 = lateral non-deepening: neither exits nor retreats outward, but never dips closer than `startDist`
 *   6 = deepening: steps closer than `startDist` without exiting (always rejected)
 */
export function settlerNestEvacuationTier(startDist: number, stepMinDist: number, destDist: number): 1 | 2 | 3 | 4 | 5 | 6 {
  const r = W5_AI_V30.settlerNestAvoidRadius;
  if (stepMinDist > r) return 1;
  if (destDist > r && stepMinDist >= startDist) return 2;
  if (destDist > startDist && stepMinDist >= startDist) return 3;
  if (destDist > r) return 4;
  if (stepMinDist >= startDist && destDist >= startDist) return 5;
  return 6;
}

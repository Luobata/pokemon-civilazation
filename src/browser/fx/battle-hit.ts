// Battle-hit adapter bridging pokemon-civilazation's battle impact events to game-kit's
// unmodified PokeTactics core.json VFX recipes and pure deterministic frame evaluator.
import type { TypeId } from '../../content/species.ts';
import { TYPE_COLORS } from '../../content/type-colors.ts';
import { renderFxDrawList } from './canvas2d-backend.ts';
import type { Canvas2dFxOptions, FxCanvas2DContext, FxViewport } from './canvas2d-backend.ts';
import corePackRaw from './vendor/core.json?raw';
import { clamp01 } from './vendor/easing.ts';
import { evaluateFxFrame } from './vendor/evaluate.ts';
import { mergeVfxPacks } from './vendor/resolve.ts';
import { FX_SCHEMA_VERSION } from './vendor/types.ts';
import type { AnchorPoint, ElementType, FxDrawList, FxEvalContext, MergedVfxBundle, VfxPack } from './vendor/types.ts';

/** Vendored game-kit/modules/fx version recorded in vendor/VERSION and vendor/MANIFEST.json. */
export const GAME_KIT_FX_VERSION = '0.1.0';
/** Playback window (ms) for battle-hit impact FX after the strike connects. */
export const BATTLE_HIT_FX_DURATION_MS = 520;
/** Core recipes from unmodified game-kit/data/poketactics-fx/core.json used for battle hits. */
export const BATTLE_HIT_RECIPES = {
  melee: 'melee_slash',
  ranged: 'ranged_shot',
  burst: 'cast_burst',
} as const;
export type BattleHitRecipeId = (typeof BATTLE_HIT_RECIPES)[keyof typeof BATTLE_HIT_RECIPES];

const TYPE_TO_ELEMENT: Record<TypeId, ElementType> = {
  normal: 'NORMAL',
  fire: 'FIRE',
  water: 'WATER',
  electric: 'ELECTRIC',
  grass: 'GRASS',
  ice: 'ICE',
  fighting: 'FIGHTING',
  poison: 'POISON',
  ground: 'GROUND',
  flying: 'FLYING',
  psychic: 'PSYCHIC',
  bug: 'BUG',
  rock: 'ROCK',
  ghost: 'GHOST',
  dragon: 'DRAGON',
  dark: 'DARK',
  steel: 'STEEL',
  fairy: 'FAIRY',
};

const COLOR_TO_ELEMENT = new Map<string, ElementType>(
  (Object.entries(TYPE_COLORS) as [TypeId, string][]).map(([typeId, hex]) => [hex.toUpperCase(), TYPE_TO_ELEMENT[typeId]]),
);

let cachedPack: VfxPack | null = null;
let cachedBundle: MergedVfxBundle | null = null;

/** Parsed unmodified game-kit/data/poketactics-fx/core.json pack (cached). */
export function getCoreVfxPack(): VfxPack {
  if (!cachedPack) cachedPack = JSON.parse(corePackRaw) as VfxPack;
  return cachedPack;
}

/** Merged VFX bundle built from the unmodified core.json pack (cached). */
export function getCoreVfxBundle(): MergedVfxBundle {
  if (!cachedBundle) cachedBundle = mergeVfxPacks([getCoreVfxPack()]);
  return cachedBundle;
}

/** Maps a pokemon-civilazation TypeId (or TYPE_COLORS hex fallback) to a game-kit ElementType. */
export function toElementType(typeId?: TypeId | null, fallbackColor?: string): ElementType {
  if (typeId && Object.prototype.hasOwnProperty.call(TYPE_TO_ELEMENT, typeId)) {
    return TYPE_TO_ELEMENT[typeId];
  }
  if (fallbackColor) {
    const matched = COLOR_TO_ELEMENT.get(fallbackColor.toUpperCase());
    if (matched) return matched;
  }
  return 'NORMAL';
}

export interface BattleHitFxInput {
  /** Attacker anchor in target canvas coordinates. */
  actor: AnchorPoint;
  /** Target (hit) anchor in target canvas coordinates. */
  target: AnchorPoint;
  /** Milliseconds elapsed since hit impact (>= 0). */
  elapsedMs: number;
  /** Attacking Pokémon's element type (maps 1:1 to game-kit ELEMENT_TYPES). */
  typeId?: TypeId | null;
  /** Optional TYPE_COLORS hex fallback when only colour is known. */
  fallbackColor?: string;
  /** True for ranged / siege attacks (selects ranged_shot for normal hits). */
  ranged?: boolean;
  /** Effectiveness percent (100 neutral, >100 super effective). */
  effectiveness?: number | null;
  /** True if the strike knocked down / fainted the defender. */
  ko?: boolean;
  /** Deterministic seed salt for closed-form particle trajectories. */
  seed?: number | string;
  /** Optional explicit recipe id from core.json (defaults to pickBattleHitRecipe). */
  recipeId?: string;
  /** Fallback facing team when actor and target coincide (0 = ally, 1 = enemy). */
  team?: 0 | 1;
}

/** Selects the core.json recipe for a battle hit: cast_burst on super-effective/KO, else ranged_shot or melee_slash. */
export function pickBattleHitRecipe(
  input: Pick<BattleHitFxInput, 'ranged' | 'effectiveness' | 'ko' | 'recipeId'>,
): string {
  const bundle = getCoreVfxBundle();
  if (input.recipeId && bundle.recipes[input.recipeId]) return input.recipeId;
  const superEffective = input.effectiveness !== null && input.effectiveness !== undefined && input.effectiveness > 100;
  if (superEffective || input.ko) return BATTLE_HIT_RECIPES.burst;
  return input.ranged ? BATTLE_HIT_RECIPES.ranged : BATTLE_HIT_RECIPES.melee;
}

/** Pure deterministic evaluation of a battle-hit moment against game-kit's unmodified core.json recipes. */
export function evaluateBattleHitFx(input: BattleHitFxInput): FxDrawList {
  const bundle = getCoreVfxBundle();
  const recipeId = pickBattleHitRecipe(input);
  if (input.elapsedMs < 0 || input.elapsedMs > BATTLE_HIT_FX_DURATION_MS) {
    return {
      schema_version: FX_SCHEMA_VERSION,
      recipe: recipeId,
      time: input.elapsedMs / 1000,
      cameraShake: { x: 0, y: 0, amplitude: 0 },
      items: [],
    };
  }

  const superEffective = input.effectiveness !== null && input.effectiveness !== undefined && input.effectiveness > 100;
  // Offset slightly past anchors.impact (0) so anticipation/release projectiles are excluded while impact layers start on frame 0.
  const timeSec = Math.max(0.004, input.elapsedMs / 1000);
  const ctx: FxEvalContext = {
    actor: input.actor,
    target: input.target,
    anchors: {
      start: -0.35,
      release: -0.15,
      impact: 0,
      end: BATTLE_HIT_FX_DURATION_MS / 1000,
    },
    type: toElementType(input.typeId, input.fallbackColor),
    actionSeed: input.seed ?? 0,
    isCast: recipeId === BATTLE_HIT_RECIPES.burst,
    crit: superEffective,
    ko: Boolean(input.ko),
    ...(input.team !== undefined ? { team: input.team } : {}),
    ...(!input.ranged ? { family: 'melee' as const } : {}),
  };

  return evaluateFxFrame(bundle, recipeId, ctx, timeSec);
}

/** Evaluates and renders a battle-hit FX frame onto a Canvas 2D context, with a smooth tail fade on lingering decals. */
export function drawBattleHitFx(
  ctx: FxCanvas2DContext,
  input: BattleHitFxInput,
  viewport: FxViewport,
  options: Canvas2dFxOptions = {},
): FxDrawList {
  const drawList = evaluateBattleHitFx(input);
  if (drawList.items.length === 0) return drawList;
  const tailFade = input.elapsedMs > BATTLE_HIT_FX_DURATION_MS - 80
    ? clamp01((BATTLE_HIT_FX_DURATION_MS - input.elapsedMs) / 80)
    : 1;
  renderFxDrawList(ctx, drawList, viewport, {
    ...options,
    alpha: (options.alpha ?? 1) * tailFade,
  });
  return drawList;
}

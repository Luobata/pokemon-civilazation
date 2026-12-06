export const FX_SCHEMA_VERSION = 1 as const;

export const EASES = [
  "linear",
  "step",
  "easeInQuad",
  "easeOutQuad",
  "easeInOutQuad",
  "easeInCubic",
  "easeOutCubic",
  "easeInOutCubic",
  "easeOutBack",
  "easeInBack",
  "easeOutElastic",
  "easeOutBounce",
  "easeOutExpo",
  "easeInExpo",
] as const;
export type EaseName = (typeof EASES)[number];

export const ELEMENT_TYPES = [
  "NORMAL",
  "FIRE",
  "WATER",
  "ELECTRIC",
  "GRASS",
  "ICE",
  "FIGHTING",
  "POISON",
  "GROUND",
  "FLYING",
  "PSYCHIC",
  "BUG",
  "ROCK",
  "GHOST",
  "DRAGON",
  "DARK",
  "STEEL",
  "FAIRY",
] as const;
export type ElementType = (typeof ELEMENT_TYPES)[number];

export const SPECIAL_PALETTES = ["HEAL", "SHIELD", "KO"] as const;

export const LAYERS = [
  "charge",
  "projectile",
  "trail",
  "impact",
  "ground",
  "aura",
  "link",
  "screen",
] as const;
export type FxLayerKind = (typeof LAYERS)[number];

export const ANCHORS = [
  "start",
  "anticipation",
  "release",
  "impact",
  "recover",
  "end",
] as const;
export type AnchorName = (typeof ANCHORS)[number];

export const SHAPES = {
  charge: ["converge", "glow", "ring", "spiral", "sparks", "rune_circle"],
  projectile: ["family"],
  trail: ["streak", "afterimage", "dust", "ribbon"],
  impact: [
    "burst",
    "slash_arc",
    "ring",
    "shards",
    "splash",
    "sparks",
    "flash",
    "cross",
    "petals",
    "shove",
    "pierce_line",
    "execute_slash",
    "multi_hit",
    "bite",
    "claw",
    "mark",
    "stun_stars",
  ],
  ground: [
    "crack",
    "ring_decal",
    "spikes",
    "puddle",
    "shockwave",
    "scorch",
    "vines",
    "vines_grow",
    "ring_expand",
    "debris",
    "rune_circle",
  ],
  aura: [
    "glow",
    "sparkle_up",
    "ring_rise",
    "shield_dome",
    "heal_plus",
    "hex_dome",
    "thorn_shell",
    "cross_glyph",
    "motes_rise",
    "cleanse_spiral",
    "energy_orbs",
    "shout_rings",
    "mark",
    "buff_arrows",
    "stun_stars",
  ],
  link: ["fork", "stream", "tether", "hop_arc"],
  screen: ["flash", "shake", "tint"],
} as const;

export type FxShapeByLayer = {
  [K in FxLayerKind]: (typeof SHAPES)[K][number];
};
export type FxShape = FxShapeByLayer[FxLayerKind];

export const PROJECTILE_FAMILIES = [
  "straight",
  "arc",
  "homing",
  "beam",
  "ground",
  "volley",
] as const;
export type ProjectileFamily = (typeof PROJECTILE_FAMILIES)[number];

export const PARTICLES = [
  "ember",
  "droplet",
  "arc",
  "leaf",
  "shard",
  "debris",
  "wisp",
  "ring",
  "bubble",
  "flame",
  "spark",
  "sparkle",
  "impact_ring",
  "gust",
  "mote",
  "dust",
  "slash",
] as const;
export type ParticleKind = (typeof PARTICLES)[number];

export const SCREEN_KEYS = ["ult", "ko", "crit", "shake", "combo"] as const;
export type ScreenRuleKey = (typeof SCREEN_KEYS)[number];

/** 4-stop palette: [core, light, main, dark] in #rrggbb hex format. */
export type PaletteTuple = [string, string, string, string];

export interface MaterialSpec {
  particle: ParticleKind;
  gravity?: number;
  drag?: number;
  count?: number;
  spin?: number;
  size?: [number, number];
  life?: [number, number];
  speed?: [number, number];
}

export interface ProjectileSpec {
  size?: number;
  arc?: number;
  count?: number;
  stagger?: number;
  wobble?: number;
  width?: number;
  trail?: number;
}

export interface FxLayerSpec {
  layer: FxLayerKind;
  shape: string;
  at?: AnchorName;
  palette?: string;
  curve?: EaseName;
  family?: ProjectileFamily | "@type";
  duration?: number;
  offset?: number;
  size?: number;
  count?: number;
  alpha?: number;
  intensity?: number;
  particle?: ParticleKind | "@type";
  target?: "actor" | "target" | "between" | "targets";
  on?: string | string[];
  from?: "actor" | "target" | "origin";
  to?: "actor" | "target";
}

export interface FxRecipeSpec {
  layers?: FxLayerSpec[];
  extends?: string;
  add?: FxLayerSpec[];
  drop?: string[];
  palette?: string;
  family?: ProjectileFamily;
  scale?: number;
  particle?: ParticleKind;
  note?: string;
}

export interface FxBindings {
  archetype?: Record<string, string>;
  type_projectile?: Partial<Record<ElementType, ProjectileFamily>>;
  category?: Record<string, string>;
  skill?: Record<string, string>;
  type_recipe?: Record<string, string>;
}

export type ScreenRuleMap = Partial<Record<ScreenRuleKey, Record<string, number>>>;

export interface VfxPack {
  schema_version: 1;
  kind: "vfx_pack";
  name: string;
  description?: string;
  notes?: string | string[];
  palettes?: Record<string, PaletteTuple>;
  materials?: Record<string, MaterialSpec>;
  projectiles?: Partial<Record<ProjectileFamily, ProjectileSpec>>;
  recipes?: Record<string, FxRecipeSpec>;
  bindings?: FxBindings;
  screen?: ScreenRuleMap;
}

export interface MergedVfxBundle {
  palettes: Record<string, PaletteTuple>;
  materials: Record<string, MaterialSpec>;
  projectiles: Record<ProjectileFamily, ProjectileSpec>;
  recipes: Record<string, FxRecipeSpec>;
  bindings: Required<FxBindings>;
  screen: Record<ScreenRuleKey, Record<string, number>>;
}

export interface ResolvedRecipe {
  id: string;
  layers: FxLayerSpec[];
  family: ProjectileFamily | null;
}

export interface AnchorPoint {
  x: number;
  y: number;
  footY?: number;
  scale?: number;
}

export interface FxOutcomeEvent {
  /** Outcome sub-kind matched against layer.on (e.g. "heal", "side_hit", "knockback"). */
  sub: string;
  /** Simulation timestamp of the outcome. */
  t: number;
  /** Optional stagger delay in seconds (defaults to 0). */
  delay?: number;
  /** Sequence number for deterministic seed derivation. */
  seq?: number;
  /** Optional target anchor override (defaults to context.target). */
  target?: AnchorPoint;
  /** Optional origin anchor override for `from: "origin"` (defaults to context.actor). */
  origin?: AnchorPoint;
  /** Optional displacement direction vectors (used by shove / knockback). */
  displacementFrom?: { x: number; y: number };
  displacementTo?: { x: number; y: number };
}

export interface FxActionAnchors {
  start: number;
  release: number;
  impact: number;
  end: number;
}

export interface FxEvalContext {
  /** Actor center & foot point. */
  actor: AnchorPoint;
  /** Target center & foot point. */
  target: AnchorPoint;
  /** Action timing anchors in simulation seconds. */
  anchors: FxActionAnchors;
  /** Element type driving @type palette / material / projectile family. */
  type?: string;
  /** Action index or seed salt (matches PokeTactics `action.i`). */
  actionSeed?: number | string;
  /** Whether the action is a cast (scales projectiles/beams like PokeTactics). */
  isCast?: boolean;
  /** Whether this is an ultimate cast (enables starFx scaling). */
  ult?: boolean;
  /** Caster star level (1, 2, 3). */
  star?: number;
  /** Secondary or terrain hit (scales size/count and restricts layers to impact). */
  secondary?: boolean;
  /** Critical hit flag (boosts impact particle count by 1.4x). */
  crit?: boolean;
  /** KO hit flag (boosts impact size by 1.15x and particle count by 1.4x). */
  ko?: boolean;
  /** Fallback facing team (0 = ally facing up, 1 = enemy facing down) when actor === target. */
  team?: 0 | 1;
  /** Explicit projectile family override (otherwise picked via pickFamily). */
  family?: ProjectileFamily | "melee";
  /** Cause-linked outcome events for conditional `on` layers. */
  outcomes?: FxOutcomeEvent[];
}

// ---------------------------------------------------------------------------
// Finite, fixed set of 8 backend-agnostic draw primitives
// ---------------------------------------------------------------------------

export type FxBlendMode = "normal" | "add";

export type Point2D = [number, number];

export interface FxFillStyle {
  color: string;
  alpha: number;
}

export interface FxStrokeStyle {
  color: string;
  alpha: number;
  width: number;
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
}

export interface FxGlowItem {
  kind: "glow";
  x: number;
  y: number;
  radius: number;
  radiusY?: number;
  color: string;
  alpha: number;
  falloff: "soft" | "linear";
  blend: FxBlendMode;
  layer: number;
}

export interface FxEllipseItem {
  kind: "ellipse";
  x: number;
  y: number;
  rx: number;
  ry: number;
  rotation?: number;
  fill?: FxFillStyle;
  stroke?: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxArcItem {
  kind: "arc";
  x: number;
  y: number;
  rx: number;
  ry: number;
  rotation?: number;
  startAngle: number;
  endAngle: number;
  stroke: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxPolygonItem {
  kind: "polygon";
  points: Point2D[];
  fill?: FxFillStyle;
  stroke?: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxPolylineItem {
  kind: "polyline";
  points: Point2D[];
  stroke: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxQuadCurveItem {
  kind: "quadCurve";
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  stroke: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxRectItem {
  kind: "rect";
  x: number;
  y: number;
  width: number;
  height: number;
  fill?: FxFillStyle;
  stroke?: FxStrokeStyle;
  blend: FxBlendMode;
  layer: number;
}

export interface FxFlashItem {
  kind: "flash";
  color: string;
  alpha: number;
  blend: FxBlendMode;
  layer: number;
}

export type FxDrawItem =
  | FxGlowItem
  | FxEllipseItem
  | FxArcItem
  | FxPolygonItem
  | FxPolylineItem
  | FxQuadCurveItem
  | FxRectItem
  | FxFlashItem;

export interface FxCameraShake {
  x: number;
  y: number;
  amplitude: number;
}

export interface FxDrawList {
  schema_version: 1;
  recipe: string;
  time: number;
  cameraShake: FxCameraShake;
  items: FxDrawItem[];
}

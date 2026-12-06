import {
  ANCHORS,
  EASES,
  ELEMENT_TYPES,
  FX_SCHEMA_VERSION,
  LAYERS,
  PARTICLES,
  PROJECTILE_FAMILIES,
  SCREEN_KEYS,
  SHAPES,
  SPECIAL_PALETTES,
  type FxLayerKind,
  type VfxPack,
} from "./types.ts";

const NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
const OUTCOME_PATTERN = /^(\*|[a-z][a-z0-9_]{0,31})$/;

const PACK_FIELDS = new Set([
  "schema_version",
  "kind",
  "name",
  "description",
  "palettes",
  "materials",
  "projectiles",
  "recipes",
  "bindings",
  "screen",
  "notes",
]);

const RECIPE_FIELDS = new Set([
  "layers",
  "extends",
  "add",
  "drop",
  "palette",
  "family",
  "scale",
  "particle",
  "note",
]);

const LAYER_FIELDS = new Set([
  "layer",
  "shape",
  "at",
  "palette",
  "curve",
  "family",
  "duration",
  "offset",
  "size",
  "count",
  "alpha",
  "intensity",
  "particle",
  "target",
  "on",
  "from",
  "to",
]);

const BINDING_GROUPS = new Set([
  "archetype",
  "type_projectile",
  "category",
  "skill",
  "type_recipe",
]);

const EASE_SET = new Set<string>(EASES);
const TYPE_SET = new Set<string>(ELEMENT_TYPES);
const SPECIAL_PALETTE_SET = new Set<string>(SPECIAL_PALETTES);
const LAYER_SET = new Set<string>(LAYERS);
const ANCHOR_SET = new Set<string>(ANCHORS);
const FAMILY_SET = new Set<string>(PROJECTILE_FAMILIES);
const PARTICLE_SET = new Set<string>(PARTICLES);
const SCREEN_KEY_SET = new Set<string>(SCREEN_KEYS);

const SHAPE_SETS: Record<FxLayerKind, Set<string>> = {
  charge: new Set<string>(SHAPES.charge),
  projectile: new Set<string>(SHAPES.projectile),
  trail: new Set<string>(SHAPES.trail),
  impact: new Set<string>(SHAPES.impact),
  ground: new Set<string>(SHAPES.ground),
  aura: new Set<string>(SHAPES.aura),
  link: new Set<string>(SHAPES.link),
  screen: new Set<string>(SHAPES.screen),
};

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkNumber(
  value: unknown,
  lo: number,
  hi: number,
  path: string,
  errors: string[],
): void {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < lo ||
    value > hi
  ) {
    errors.push(`${path}: expected finite number in [${lo}, ${hi}]`);
  }
}

function checkPaletteRef(
  value: unknown,
  palettes: Set<string>,
  path: string,
  errors: string[],
): void {
  if (
    typeof value === "string" &&
    (value === "@type" ||
      palettes.has(value) ||
      TYPE_SET.has(value) ||
      SPECIAL_PALETTE_SET.has(value) ||
      HEX_PATTERN.test(value))
  ) {
    return;
  }
  errors.push(`${path}: palette must be @type, a known palette name, or #rrggbb`);
}

function validateLayer(
  layer: unknown,
  where: string,
  palettes: Set<string>,
  errors: string[],
): void {
  if (!isRecord(layer)) {
    errors.push(`${where}: expected layer object`);
    return;
  }
  const layerKind = layer.layer;
  if (typeof layerKind !== "string" || !LAYER_SET.has(layerKind)) {
    errors.push(`${where}.layer: expected one of ${LAYERS.join(", ")}`);
    return;
  }
  const shape = layer.shape;
  const allowedShapes = SHAPE_SETS[layerKind as FxLayerKind];
  if (typeof shape !== "string" || !allowedShapes.has(shape)) {
    errors.push(
      `${where}.shape: layer "${layerKind}" allows ${[...allowedShapes].join(", ")}`,
    );
  }
  if (layer.at !== undefined) {
    if (typeof layer.at !== "string" || !ANCHOR_SET.has(layer.at)) {
      errors.push(`${where}.at: expected one of ${ANCHORS.join(", ")}`);
    }
  }
  for (const key of Object.keys(layer)) {
    if (!LAYER_FIELDS.has(key)) {
      errors.push(`${where}: unknown layer field "${key}"`);
    }
  }
  if (layer.palette !== undefined) {
    checkPaletteRef(layer.palette, palettes, `${where}.palette`, errors);
  }
  if (
    layer.curve !== undefined &&
    (typeof layer.curve !== "string" || !EASE_SET.has(layer.curve))
  ) {
    errors.push(`${where}.curve: unknown ease "${String(layer.curve)}"`);
  }
  if (
    layer.family !== undefined &&
    (typeof layer.family !== "string" ||
      (layer.family !== "@type" && !FAMILY_SET.has(layer.family)))
  ) {
    errors.push(`${where}.family: unknown projectile family "${String(layer.family)}"`);
  }
  const bounds: Record<string, [number, number]> = {
    duration: [0.02, 3],
    offset: [-1, 1],
    size: [1, 240],
    count: [0, 48],
    alpha: [0, 1],
    intensity: [0, 3],
  };
  for (const [k, [lo, hi]] of Object.entries(bounds)) {
    if (layer[k] !== undefined) {
      checkNumber(layer[k], lo, hi, `${where}.${k}`, errors);
    }
  }
  if (
    layer.particle !== undefined &&
    (typeof layer.particle !== "string" ||
      (layer.particle !== "@type" && !PARTICLE_SET.has(layer.particle)))
  ) {
    errors.push(`${where}.particle: unknown particle "${String(layer.particle)}"`);
  }
  if (
    layer.target !== undefined &&
    (typeof layer.target !== "string" ||
      !["actor", "target", "between", "targets"].includes(layer.target))
  ) {
    errors.push(`${where}.target: expected actor/target/between/targets`);
  }
  if (layer.on !== undefined) {
    const subs = Array.isArray(layer.on) ? layer.on : [layer.on];
    if (
      subs.length === 0 ||
      !subs.every((v) => typeof v === "string" && OUTCOME_PATTERN.test(v))
    ) {
      errors.push(`${where}.on: expected valid outcome name(s)`);
    }
  }
  if (
    layer.from !== undefined &&
    (typeof layer.from !== "string" ||
      !["actor", "target", "origin"].includes(layer.from))
  ) {
    errors.push(`${where}.from: expected actor/target/origin`);
  }
  if (
    layer.to !== undefined &&
    (typeof layer.to !== "string" || !["actor", "target"].includes(layer.to))
  ) {
    errors.push(`${where}.to: expected actor/target`);
  }
}

/** Validate a single VFX pack structurally (zero external dependencies). */
export function validateVfxPack(
  pack: unknown,
  path = "vfx",
  knownPalettes: ReadonlySet<string> = new Set(),
): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(pack)) {
    return { valid: false, errors: [`${path}: pack must be an object`] };
  }
  if (pack.schema_version !== FX_SCHEMA_VERSION || pack.kind !== "vfx_pack") {
    errors.push(
      `${path}: expected schema_version ${FX_SCHEMA_VERSION} and kind "vfx_pack"`,
    );
  }
  for (const key of Object.keys(pack)) {
    if (!PACK_FIELDS.has(key)) {
      errors.push(`${path}: unknown top-level field "${key}"`);
    }
  }
  if (typeof pack.name !== "string" || !NAME_PATTERN.test(pack.name)) {
    errors.push(`${path}.name: must match ${NAME_PATTERN.source}`);
  }

  const palettes = new Set<string>(knownPalettes);
  if (pack.palettes !== undefined) {
    if (!isRecord(pack.palettes)) {
      errors.push(`${path}.palettes: expected object`);
    } else {
      for (const [name, colors] of Object.entries(pack.palettes)) {
        palettes.add(name);
        if (
          !ID_PATTERN.test(name) ||
          !Array.isArray(colors) ||
          colors.length !== 4 ||
          !colors.every((c) => typeof c === "string" && HEX_PATTERN.test(c))
        ) {
          errors.push(
            `${path}.palettes.${name}: expected [core, light, main, dark] #rrggbb colors`,
          );
        }
      }
    }
  }

  if (pack.materials !== undefined) {
    if (!isRecord(pack.materials)) {
      errors.push(`${path}.materials: expected object`);
    } else {
      for (const [name, row] of Object.entries(pack.materials)) {
        const here = `${path}.materials.${name}`;
        if (
          !isRecord(row) ||
          typeof row.particle !== "string" ||
          !PARTICLE_SET.has(row.particle)
        ) {
          errors.push(`${here}.particle: expected valid particle kind`);
          continue;
        }
        const scalarBounds: Record<string, [number, number]> = {
          gravity: [-600, 600],
          drag: [0, 1],
          count: [0, 48],
          spin: [-20, 20],
        };
        for (const [k, [lo, hi]] of Object.entries(scalarBounds)) {
          if (row[k] !== undefined) checkNumber(row[k], lo, hi, `${here}.${k}`, errors);
        }
        const pairBounds: Record<string, [number, number]> = {
          size: [0.5, 40],
          life: [0.05, 3],
          speed: [0, 900],
        };
        for (const [k, [lo, hi]] of Object.entries(pairBounds)) {
          if (row[k] !== undefined) {
            const val = row[k];
            if (!Array.isArray(val) || val.length !== 2) {
              errors.push(`${here}.${k}: expected [min, max]`);
            } else {
              checkNumber(val[0], lo, hi, `${here}.${k}[0]`, errors);
              checkNumber(val[1], lo, hi, `${here}.${k}[1]`, errors);
            }
          }
        }
      }
    }
  }

  if (pack.projectiles !== undefined) {
    if (!isRecord(pack.projectiles)) {
      errors.push(`${path}.projectiles: expected object`);
    } else {
      for (const [name, row] of Object.entries(pack.projectiles)) {
        const here = `${path}.projectiles.${name}`;
        if (!FAMILY_SET.has(name) || !isRecord(row)) {
          errors.push(`${here}: invalid projectile family`);
          continue;
        }
        const pBounds: Record<string, [number, number]> = {
          size: [1, 60],
          arc: [0, 2],
          count: [1, 8],
          stagger: [0, 0.3],
          wobble: [0, 60],
          width: [1, 60],
          trail: [0, 1],
        };
        for (const [k, [lo, hi]] of Object.entries(pBounds)) {
          if (row[k] !== undefined) checkNumber(row[k], lo, hi, `${here}.${k}`, errors);
        }
      }
    }
  }

  if (pack.recipes !== undefined) {
    if (!isRecord(pack.recipes)) {
      errors.push(`${path}.recipes: expected object`);
    } else {
      for (const [name, recipe] of Object.entries(pack.recipes)) {
        const here = `${path}.recipes.${name}`;
        if (!ID_PATTERN.test(name) || !isRecord(recipe)) {
          errors.push(`${here}: expected recipe object`);
          continue;
        }
        for (const key of Object.keys(recipe)) {
          if (!RECIPE_FIELDS.has(key)) {
            errors.push(`${here}: unknown field "${key}"`);
          }
        }
        if (recipe.extends !== undefined) {
          if (typeof recipe.extends !== "string" || !ID_PATTERN.test(recipe.extends)) {
            errors.push(`${here}.extends: expected recipe id`);
          }
        } else if (!Array.isArray(recipe.layers) || recipe.layers.length === 0) {
          errors.push(`${here}: expected non-empty layers[] or extends`);
        }
        for (const group of ["layers", "add"] as const) {
          if (recipe[group] !== undefined) {
            if (!Array.isArray(recipe[group])) {
              errors.push(`${here}.${group}: expected array`);
            } else {
              (recipe[group] as unknown[]).forEach((layer, idx) => {
                validateLayer(layer, `${here}.${group}[${idx}]`, palettes, errors);
              });
            }
          }
        }
        if (
          recipe.drop !== undefined &&
          (!Array.isArray(recipe.drop) ||
            !recipe.drop.every((v) => typeof v === "string"))
        ) {
          errors.push(`${here}.drop: expected string[]`);
        }
        if (recipe.palette !== undefined) {
          checkPaletteRef(recipe.palette, palettes, `${here}.palette`, errors);
        }
        if (
          recipe.family !== undefined &&
          (typeof recipe.family !== "string" || !FAMILY_SET.has(recipe.family))
        ) {
          errors.push(`${here}.family: unknown projectile family`);
        }
        if (recipe.scale !== undefined) {
          checkNumber(recipe.scale, 0.3, 3, `${here}.scale`, errors);
        }
        if (
          recipe.particle !== undefined &&
          (typeof recipe.particle !== "string" || !PARTICLE_SET.has(recipe.particle))
        ) {
          errors.push(`${here}.particle: unknown particle`);
        }
      }
    }
  }

  if (pack.bindings !== undefined) {
    if (!isRecord(pack.bindings)) {
      errors.push(`${path}.bindings: expected object`);
    } else {
      for (const [group, rows] of Object.entries(pack.bindings)) {
        if (!BINDING_GROUPS.has(group) || !isRecord(rows)) {
          errors.push(`${path}.bindings.${group}: unknown or invalid binding group`);
          continue;
        }
        for (const [k, v] of Object.entries(rows)) {
          if (group === "type_projectile") {
            if (!TYPE_SET.has(k) || typeof v !== "string" || !FAMILY_SET.has(v)) {
              errors.push(`${path}.bindings.type_projectile.${k}: invalid entry`);
            }
          } else if (typeof v !== "string" || !ID_PATTERN.test(v)) {
            errors.push(`${path}.bindings.${group}.${k}: expected recipe id`);
          }
        }
      }
    }
  }

  if (pack.screen !== undefined) {
    if (!isRecord(pack.screen)) {
      errors.push(`${path}.screen: expected object`);
    } else {
      for (const [k, row] of Object.entries(pack.screen)) {
        if (!SCREEN_KEY_SET.has(k) || !isRecord(row)) {
          errors.push(`${path}.screen.${k}: invalid screen rule key`);
          continue;
        }
        for (const [field, val] of Object.entries(row)) {
          checkNumber(val, 0, 40, `${path}.screen.${k}.${field}`, errors);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Cross-pack reference check: `extends` parents, cycles, and binding targets. */
export function checkVfxReferences(packs: readonly VfxPack[]): string[] {
  const recipes: Record<string, NonNullable<VfxPack["recipes"]>[string]> = {};
  for (const pack of packs) {
    if (pack.recipes) Object.assign(recipes, pack.recipes);
  }
  const problems: string[] = [];
  for (const pack of packs) {
    for (const [name, recipe] of Object.entries(pack.recipes || {})) {
      const seen = new Set<string>([name]);
      let cur: NonNullable<VfxPack["recipes"]>[string] | undefined = recipe;
      while (cur && cur.extends) {
        const parent: string = cur.extends;
        if (!recipes[parent]) {
          problems.push(`${pack.name}.recipes.${name}: extends missing recipe "${parent}"`);
          break;
        }
        if (seen.has(parent)) {
          problems.push(`${pack.name}.recipes.${name}: extends cycle at "${parent}"`);
          break;
        }
        seen.add(parent);
        cur = recipes[parent];
      }
    }
    for (const [group, rows] of Object.entries(pack.bindings || {})) {
      if (group === "type_projectile" || !rows) continue;
      for (const [key, value] of Object.entries(rows)) {
        if (typeof value === "string" && !recipes[value]) {
          problems.push(
            `${pack.name}.bindings.${group}.${key}: missing recipe "${value}"`,
          );
        }
      }
    }
  }
  return problems;
}

/** Validate a full set of VFX packs (structural + cross-pack references). */
export function validateVfxPacks(packs: readonly VfxPack[]): ValidationResult {
  const knownPalettes = new Set<string>();
  for (const p of packs) {
    if (p.palettes) {
      for (const name of Object.keys(p.palettes)) knownPalettes.add(name);
    }
  }
  const errors: string[] = [];
  for (const pack of packs) {
    const res = validateVfxPack(pack, `vfx/${pack.name}.json`, knownPalettes);
    errors.push(...res.errors);
  }
  if (errors.length === 0) {
    errors.push(...checkVfxReferences(packs));
  }
  return { valid: errors.length === 0, errors };
}

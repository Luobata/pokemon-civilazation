import type {
  ElementType,
  FxLayerSpec,
  MaterialSpec,
  MergedVfxBundle,
  PaletteTuple,
  ParticleKind,
  ProjectileFamily,
  ProjectileSpec,
  ResolvedRecipe,
  VfxPack,
} from "./types.ts";

export const DEFAULT_PALETTES: Record<string, PaletteTuple> = {
  NORMAL: ["#fffbe8", "#f4ecd0", "#d8cfae", "#8c8468"],
  FIRE: ["#fff6c4", "#ffc35a", "#ff7a2e", "#b8321a"],
  WATER: ["#effcff", "#9fe3ff", "#3fa7f0", "#1d5fa8"],
  ELECTRIC: ["#ffffff", "#fff27a", "#ffd21f", "#c08a00"],
  GRASS: ["#f4ffd8", "#b6f07a", "#58c24a", "#2c7a32"],
  ICE: ["#ffffff", "#d8f8ff", "#8fe0f5", "#4a9ec4"],
  FIGHTING: ["#fff0e0", "#ffb08a", "#e0623e", "#8c2c1e"],
  POISON: ["#f8e8ff", "#dba6ff", "#a85ae0", "#5e2a8c"],
  GROUND: ["#fff4dc", "#e8c98a", "#bf9550", "#6e5028"],
  FLYING: ["#ffffff", "#e2ecff", "#a8c2f5", "#5c78b8"],
  PSYCHIC: ["#fff0fa", "#ffaee0", "#f05aa8", "#9a2a6a"],
  BUG: ["#f8ffd8", "#d6ec7a", "#9ac23a", "#5a7a1c"],
  ROCK: ["#f6f0e0", "#d8c8a0", "#a8906a", "#5e4e36"],
  GHOST: ["#f4ecff", "#c4aef5", "#7e62c8", "#3e2c78"],
  DRAGON: ["#f0ecff", "#b8a8ff", "#6e58f0", "#38259c"],
  DARK: ["#f0e8e0", "#b0a090", "#6a5a50", "#2a2220"],
  STEEL: ["#ffffff", "#e0e6ee", "#a8b4c4", "#5c6878"],
  FAIRY: ["#fff4fc", "#ffd0f0", "#f59ad8", "#b0508e"],
  HEAL: ["#f4fff0", "#c4ffb8", "#6ee07a", "#2c9a48"],
  SHIELD: ["#ffffff", "#d8f6ff", "#8fd8f5", "#3c8cb8"],
  KO: ["#ffffff", "#fff2d0", "#ffcf6a", "#a8601e"],
};

export const DEFAULT_PROJECTILES: Record<ProjectileFamily, ProjectileSpec> = {
  straight: { size: 9, trail: 0.8 },
  arc: { size: 10, arc: 0.45, trail: 0.5 },
  homing: { size: 8, wobble: 26, trail: 0.9 },
  beam: { width: 9, trail: 0 },
  ground: { size: 12, trail: 0.6 },
  volley: { size: 7, count: 3, stagger: 0.06, trail: 0.6 },
};

export const DEFAULT_MATERIAL: MaterialSpec = {
  particle: "sparkle",
  gravity: 0,
  drag: 0.9,
  count: 8,
  size: [2, 4],
  life: [0.25, 0.5],
  speed: [60, 160],
};

export const DEFAULT_SCREEN: MergedVfxBundle["screen"] = {
  ult: { zoom: 1.08, dim: 0.42, slowmo: 0.45, slowmo_s: 0.3, banner_s: 0.9, hitstop: 0.1 },
  ko: { zoom: 1.05, dim: 0.25, hitstop: 0.1, zoom_s: 0.55 },
  crit: { hitstop: 0.066, threshold: 0.22 },
  shake: { base: 1.5, per_weight: 9, decay: 0.3, max: 12 },
  combo: { window: 0.9, follow: 0.35 },
};

export function createEmptyBundle(): MergedVfxBundle {
  return {
    palettes: structuredClone(DEFAULT_PALETTES),
    materials: {},
    projectiles: structuredClone(DEFAULT_PROJECTILES),
    recipes: {
      generic_pop: {
        layers: [
          {
            layer: "impact",
            shape: "ring",
            at: "impact",
            palette: "@type",
            size: 30,
            duration: 0.3,
          },
        ],
      },
    },
    bindings: {
      archetype: {},
      type_projectile: {},
      category: {},
      skill: {},
      type_recipe: {},
    },
    screen: structuredClone(DEFAULT_SCREEN),
  };
}

/** Merge multiple VFX packs in alphabetical name order (or array order). Later wins. */
export function mergeVfxPacks(
  packs: readonly VfxPack[] | Record<string, VfxPack> | null | undefined,
): MergedVfxBundle {
  const out = createEmptyBundle();
  if (!packs) return out;

  const list: VfxPack[] = Array.isArray(packs)
    ? [...packs].sort((a, b) => a.name.localeCompare(b.name))
    : Object.keys(packs)
        .sort()
        .map((k) => (packs as Record<string, VfxPack>)[k]!)
        .filter(Boolean);

  for (const pack of list) {
    if (pack.palettes) Object.assign(out.palettes, pack.palettes);
    if (pack.materials) Object.assign(out.materials, pack.materials);
    if (pack.projectiles) Object.assign(out.projectiles, pack.projectiles);
    if (pack.recipes) Object.assign(out.recipes, pack.recipes);
    if (pack.screen) {
      for (const [k, v] of Object.entries(pack.screen)) {
        if (v) {
          out.screen[k as keyof MergedVfxBundle["screen"]] = {
            ...(out.screen[k as keyof MergedVfxBundle["screen"]] || {}),
            ...v,
          };
        }
      }
    }
    if (pack.bindings) {
      for (const [group, rows] of Object.entries(pack.bindings)) {
        if (!rows) continue;
        const key = group as keyof MergedVfxBundle["bindings"];
        out.bindings[key] = { ...(out.bindings[key] || {}), ...rows } as never;
      }
    }
  }
  return out;
}

/**
 * Pure recipe inheritance resolver (`extends` / `drop` / `add` / overrides).
 * Matches PokeTactics `resolveRecipe` semantics with cycle/depth protection.
 */
export function resolveRecipe(
  bundle: MergedVfxBundle,
  id: string,
  depth = 0,
  seen: ReadonlySet<string> = new Set(),
): ResolvedRecipe {
  const raw = bundle.recipes[id];
  if (!raw || depth > 6 || seen.has(id)) {
    return { id, layers: [], family: null };
  }

  let layers: FxLayerSpec[] = raw.layers ? raw.layers.map((l) => ({ ...l })) : [];
  if (raw.extends) {
    const nextSeen = new Set(seen);
    nextSeen.add(id);
    const parent = resolveRecipe(bundle, raw.extends, depth + 1, nextSeen);
    layers = parent.layers.map((l) => ({ ...l })).concat(layers);
  }
  if (Array.isArray(raw.drop) && raw.drop.length > 0) {
    layers = layers.filter(
      (l) => !raw.drop!.includes(l.shape) && !raw.drop!.includes(l.layer),
    );
  }
  if (Array.isArray(raw.add) && raw.add.length > 0) {
    layers = layers.concat(raw.add.map((l) => ({ ...l })));
  }

  layers = layers.map((l) => {
    const out: FxLayerSpec = { ...l };
    if (raw.palette && (!l.palette || l.palette === "@type")) {
      out.palette = raw.palette;
    }
    if (raw.family && l.layer === "projectile") {
      out.family = raw.family;
    }
    if (raw.scale && l.size) {
      out.size = l.size * raw.scale;
    }
    if (
      raw.particle &&
      (!l.particle || l.particle === "@type") &&
      (l.layer === "charge" || l.layer === "impact")
    ) {
      out.particle = raw.particle;
    }
    return out;
  });

  return { id, layers, family: raw.family ?? null };
}

export interface PickRecipeInput {
  skill?: { id?: string; arch?: string; category?: string } | null;
  archetype?: string;
  supportive?: boolean;
  melee?: boolean;
  isCast?: boolean;
}

export function pickRecipe(
  bundle: MergedVfxBundle,
  input: PickRecipeInput,
): string {
  const b = bundle.bindings;
  const recipes = bundle.recipes;
  const ok = (id: string | undefined): string | null =>
    id && recipes[id] ? id : null;

  if (input.skill) {
    const byId =
      ok(input.skill.id ? b.skill[input.skill.id] : undefined) ||
      ok(input.skill.arch ? b.skill[input.skill.arch] : undefined);
    if (byId) return byId;
    const byCat = ok(
      input.skill.category ? b.category[input.skill.category] : undefined,
    );
    if (byCat && (input.isCast || !input.melee)) return byCat;
  }
  if (input.supportive) {
    return (
      ok(b.archetype.support_cast) || ok("support_channel") || "generic_pop"
    );
  }
  if (input.isCast) {
    return input.melee
      ? ok("combo_flurry") || ok(b.archetype.cast) || "generic_pop"
      : ok(b.archetype.cast) || "generic_pop";
  }
  if (input.melee) {
    return (
      ok(b.archetype[input.archetype === "tank" ? "tank" : "melee"]) ||
      "generic_pop"
    );
  }
  const key = input.archetype === "tank" ? "ranged" : input.archetype || "ranged";
  return ok(b.archetype[key]) || ok(b.archetype.ranged) || "generic_pop";
}

export function pickFamily(
  bundle: MergedVfxBundle,
  recipeId: string,
  type: string,
  melee = false,
): ProjectileFamily | "melee" {
  if (melee) return "melee";
  const resolved = resolveRecipe(bundle, recipeId);
  const projLayer = resolved.layers.find((l) => l.layer === "projectile");
  if (projLayer && projLayer.family && projLayer.family !== "@type") {
    return projLayer.family;
  }
  return (
    bundle.bindings.type_projectile[type as ElementType] || "straight"
  );
}

export function paletteOf(
  bundle: MergedVfxBundle,
  ref: string | undefined,
  type: string,
): PaletteTuple {
  if (ref && ref.startsWith("#")) return [ref, ref, ref, ref];
  if (ref && ref !== "@type" && bundle.palettes[ref]) {
    return bundle.palettes[ref]!;
  }
  return (
    bundle.palettes[type] ||
    DEFAULT_PALETTES[type] ||
    DEFAULT_PALETTES.NORMAL!
  );
}

export function materialOf(
  bundle: MergedVfxBundle,
  type: string,
): MaterialSpec {
  return bundle.materials[type] || DEFAULT_MATERIAL;
}

export function particleOf(
  bundle: MergedVfxBundle,
  layerParticle: ParticleKind | "@type" | undefined,
  type: string,
): ParticleKind {
  if (layerParticle && layerParticle !== "@type") return layerParticle;
  return materialOf(bundle, type).particle || "sparkle";
}

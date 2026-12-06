/**
 * Read-only Civ Build Pool exporter (`build-pack.v1` compliant).
 *
 * Derives `provides` / `needs` tags directly from live `src/content/` tables for:
 * - Every species in the latest gameplay content (物种)
 * - Every training policy card in `POLICIES` (政策)
 * - Every battle merit promotion trait in `PROMOTION_TRAITS` (晋升)
 *
 * Strictly read-only: never mutates content or touches `src/core/` rules.
 */

import { LATEST_GAMEPLAY_VERSION } from '../../content/eras.ts';
import { POLICIES, POLICY_IDS } from '../../content/policies.ts';
import { PROMOTION_TRAITS, PROMOTION_TRAIT_IDS } from '../../content/promotions.ts';
import type { SpeciesDefinition, SpeciesId } from '../../content/species.ts';
import { SPECIES_TAGS } from '../../content/species-tags.ts';
import { TYPE_COLORS } from '../../content/type-colors.ts';
import { TYPE_NAMES } from '../../content/type-names.ts';
import { contentFor } from '../../content/units.ts';
import type { BuildPack, BuildPool, BuildPoolPiece } from './vendor/types.ts';

const ROLE_LABELS: Record<SpeciesDefinition['role'], string> = {
  ranged: '远程型',
  melee: '近战型',
  scout: '侦察型',
  fast: '快速型',
  siege: '攻城型',
  naval: '水面型',
  air: '飞行型',
};

function uniq(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

function speciesToPiece(id: SpeciesId, def: SpeciesDefinition): BuildPoolPiece {
  const provides: string[] = [];
  const needs: string[] = [];

  // Role-driven tactical capabilities
  switch (def.role) {
    case 'siege':
      provides.push('攻城阵型');
      needs.push('前排承伤', '续航回复');
      break;
    case 'melee':
      provides.push('前排承伤');
      needs.push('续航回复');
      break;
    case 'ranged':
      provides.push('远程火力');
      needs.push('前排承伤');
      break;
    case 'fast':
      provides.push('先手突击');
      needs.push('视野压制');
      break;
    case 'scout':
      provides.push('侦察开图');
      break;
    case 'naval':
      provides.push('海域控制');
      needs.push('续航回复');
      break;
    case 'air':
      provides.push('空中机动', '先手突击');
      needs.push('维护减免');
      break;
  }

  // Evolution & economy demands derived from live stats
  const hasEvo = def.evolution !== null || (def.branches !== undefined && def.branches.length > 0);
  if (hasEvo) {
    needs.push('经验加速');
    if ((def.evolution?.gold ?? 0) > 0 || (def.branches?.some(b => b.gold > 0) ?? false)) {
      needs.push('金币产出');
    }
  } else if (def.stage === 3) {
    provides.push('终局战力');
  }

  if (def.trainCost >= 28) needs.push('训练减费');
  if (def.upkeep >= 2) needs.push('维护减免');

  // Habitat / capture tag metadata
  const tagInfo = SPECIES_TAGS[id];
  if (tagInfo?.habitat && Object.keys(tagInfo.habitat).length > 0) {
    needs.push('捕捉扩编');
  }

  const typeLabel = def.secondaryTypeId
    ? `${TYPE_NAMES[def.typeId]}/${TYPE_NAMES[def.secondaryTypeId]}`
    : TYPE_NAMES[def.typeId];

  return {
    ref: `species:${id}`,
    kind: 'species',
    name: def.name,
    subtitle: `${ROLE_LABELS[def.role]} · ${typeLabel} · ${def.stage}阶`,
    color: TYPE_COLORS[def.typeId] ?? '#4FB998',
    provides: uniq(provides),
    needs: uniq(needs),
  };
}

function buildPolicyPieces(): BuildPoolPiece[] {
  return POLICY_IDS.map(id => {
    const def = POLICIES[id];
    const e = def.effects;
    const provides: string[] = [];
    const needs: string[] = [];

    if (e.trainedXp) provides.push('经验加速');
    if (e.trainingDiscountPercent) provides.push('训练减费');
    if (e.upkeepReduction) provides.push('维护减免');
    if (e.visionBonus) {
      provides.push('视野压制');
      needs.push('侦察开图');
    }
    if (e.healing) provides.push('续航回复');
    if (e.captureBonus) {
      provides.push('捕捉扩编');
      needs.push('侦察开图');
    }
    if (e.cityFood) provides.push('人口成长');
    if (e.workPointBonus) {
      provides.push('地块改良');
      needs.push('产能加速');
    }
    if (e.cityGold) provides.push('金币产出');
    if (e.ballDiscount) {
      provides.push('捕球经济');
      needs.push('金币产出');
    }
    if (e.cityResearch) provides.push('科技加速');
    if (e.cityProduction) provides.push('产能加速');

    return {
      ref: `policy:${id}`,
      kind: 'policy',
      name: def.name,
      subtitle: def.slot === 'military' ? '军事政策' : '经济政策',
      color: def.slot === 'military' ? '#D2614E' : '#E6B85C',
      provides: uniq(provides),
      needs: uniq(needs),
    };
  });
}

function buildPromotionPieces(): BuildPoolPiece[] {
  const mapping: Record<
    (typeof PROMOTION_TRAIT_IDS)[number],
    { provides: string[]; needs: string[]; color: string }
  > = {
    breacher: { provides: ['破城爆发'], needs: ['攻城阵型', '经验加速'], color: '#C3AE5C' },
    assault: { provides: ['正面压制'], needs: ['先手突击', '经验加速'], color: '#F08A4B' },
    bulwark: { provides: ['铁壁减伤'], needs: ['前排承伤', '经验加速'], color: '#6FA5EE' },
    swift: { provides: ['高机动'], needs: ['侦察开图', '经验加速'], color: '#A99AF0' },
    regenerate: { provides: ['续航回复'], needs: ['前排承伤', '经验加速'], color: '#7FCB5C' },
  };

  return PROMOTION_TRAIT_IDS.map(id => {
    const def = PROMOTION_TRAITS[id];
    const tags = mapping[id];
    return {
      ref: `promotion:${id}`,
      kind: 'promotion',
      name: `晋升·${def.name}`,
      subtitle: def.summary,
      color: tags.color,
      provides: tags.provides,
      needs: tags.needs,
    };
  });
}

/** Builds the complete read-only `build-pack.v1` pool from live Civ content tables. */
export function buildCivPool(): BuildPool {
  const liveContent = contentFor({ expansionVersion: 1, gameplayVersion: LATEST_GAMEPLAY_VERSION });
  const speciesEntries = (Object.entries(liveContent.species) as Array<[SpeciesId, SpeciesDefinition | undefined]>)
    .filter((entry): entry is [SpeciesId, SpeciesDefinition] => Boolean(entry[1]))
    .sort(([a], [b]) => a.localeCompare(b));

  const speciesPieces = speciesEntries.map(([id, def]) => speciesToPiece(id, def));
  const policyPieces = buildPolicyPieces();
  const promotionPieces = buildPromotionPieces();

  return {
    schema_version: 1,
    kind: 'build_pool',
    game: 'pokemon_civilization',
    version: `v${LATEST_GAMEPLAY_VERSION}`,
    pieces: [...speciesPieces, ...policyPieces, ...promotionPieces],
    tokens: {
      攻城阵型: { label: '攻城阵型', rare: true, engine: 'siege_push' },
      破城爆发: { label: '破城爆发', rare: true, engine: 'siege_push' },
      经验加速: { label: '经验加速', rare: true, engine: 'evo_snowball' },
      金币产出: { label: '金币产出', rare: false, engine: 'evo_snowball' },
      训练减费: { label: '训练减费', rare: false, engine: 'evo_snowball' },
      维护减免: { label: '维护减免', rare: false },
      前排承伤: { label: '前排承伤', rare: false, engine: 'sustain_frontline' },
      续航回复: { label: '续航回复', rare: false, engine: 'sustain_frontline' },
      铁壁减伤: { label: '铁壁减伤', rare: true, engine: 'sustain_frontline' },
      先手突击: { label: '先手突击', rare: false },
      正面压制: { label: '正面压制', rare: false },
      高机动: { label: '高机动', rare: false, implies: ['先手突击'] },
      侦察开图: { label: '侦察开图', rare: false },
      视野压制: { label: '视野压制', rare: false },
      捕捉扩编: { label: '捕捉扩编', rare: false },
      远程火力: { label: '远程火力', rare: false },
      终局战力: { label: '终局战力', rare: false },
      海域控制: { label: '海域控制', rare: true },
      空中机动: { label: '空中机动', rare: true, implies: ['先手突击'] },
      人口成长: { label: '人口成长', rare: false },
      地块改良: { label: '地块改良', rare: false },
      产能加速: { label: '产能加速', rare: false },
      捕球经济: { label: '捕球经济', rare: false },
      科技加速: { label: '科技加速', rare: false },
    },
    engines: {
      siege_push: {
        name: '攻城推进引擎',
        provides: ['攻城阵型', '破城爆发'],
        needs: ['前排承伤', '续航回复'],
      },
      evo_snowball: {
        name: '进化滚雪球引擎',
        provides: ['经验加速', '金币产出', '训练减费'],
        needs: ['经验加速'],
      },
      sustain_frontline: {
        name: '铁壁续航引擎',
        provides: ['前排承伤', '续航回复', '铁壁减伤'],
        needs: ['续航回复'],
      },
    },
    reactions: [
      {
        id: 'siege_breach',
        name: '攻城破壁',
        requires: ['攻城阵型', '破城爆发'],
        description: '攻城型物种叠破城晋升，对城防打出高额攻坚压制。',
      },
      {
        id: 'fortress_sustain',
        name: '铁壁永动',
        requires: ['铁壁减伤', '续航回复'],
        description: '坚守减伤叠加护理队或再生每轮回血，形成持久前排防线。',
      },
    ],
    existing_cores: [
      {
        id: 'core_siege_golem',
        owner: '隆隆岩',
        name: '攻城破壁核',
        core: ['攻城阵型', '破城爆发'],
        trigger: 'siege',
      },
      {
        id: 'core_evo_dragon',
        owner: '迷你龙',
        name: '进化发育核',
        core: ['经验加速', '终局战力'],
        trigger: 'growth',
      },
      {
        id: 'core_sustain_snorlax',
        owner: '卡比兽',
        name: '铁壁续航核',
        core: ['前排承伤', '铁壁减伤'],
        trigger: 'frontline',
      },
    ],
  };
}

export interface CivBuildPreset {
  id: string;
  label: string;
  summary: string;
  pack: BuildPack;
}

export const CIV_BUILD_PRESETS: readonly CivBuildPreset[] = [
  {
    id: 'siege_breach',
    label: '攻城破壁流',
    summary: '隆隆岩 + 怪力前排，配合道馆挑战制、野外演习、护理队随行与破城晋升形成完整攻城链路。',
    pack: {
      schema_version: 1,
      kind: 'build_pack',
      id: 'civ_siege_breach',
      name: '攻城破壁流',
      game: 'pokemon_civilization',
      pieces: [
        { kind: 'species', ref: 'species:golem' },
        { kind: 'species', ref: 'species:machamp' },
        { kind: 'policy', ref: 'policy:fieldDrill' },
        { kind: 'policy', ref: 'policy:gymChallenge' },
        { kind: 'policy', ref: 'policy:nurseCorps' },
        { kind: 'policy', ref: 'policy:conscription' },
        { kind: 'promotion', ref: 'promotion:breacher' },
      ],
    },
  },
  {
    id: 'evo_snowball',
    label: '进化滚雪球',
    summary: '小火龙 + 迷你龙搭配道馆挑战制、野外演习、集市日与猛攻晋升，加速跨越进化门槛。',
    pack: {
      schema_version: 1,
      kind: 'build_pack',
      id: 'civ_evo_snowball',
      name: '进化滚雪球',
      game: 'pokemon_civilization',
      pieces: [
        { kind: 'species', ref: 'species:charmander' },
        { kind: 'species', ref: 'species:dratini' },
        { kind: 'species', ref: 'species:pidgey' },
        { kind: 'policy', ref: 'policy:fieldDrill' },
        { kind: 'policy', ref: 'policy:gymChallenge' },
        { kind: 'policy', ref: 'policy:marketDay' },
        { kind: 'policy', ref: 'policy:safariZone' },
        { kind: 'promotion', ref: 'promotion:assault' },
      ],
    },
  },
  {
    id: 'sustain_fortress',
    label: '铁壁续航阵',
    summary: '卡比兽 + 胡地前后排，坚守 + 再生晋升叠加护理队随行与联盟征召触发「铁壁永动」反应。',
    pack: {
      schema_version: 1,
      kind: 'build_pack',
      id: 'civ_sustain_fortress',
      name: '铁壁续航阵',
      game: 'pokemon_civilization',
      pieces: [
        { kind: 'species', ref: 'species:snorlax' },
        { kind: 'species', ref: 'species:alakazam' },
        { kind: 'policy', ref: 'policy:fieldDrill' },
        { kind: 'policy', ref: 'policy:gymChallenge' },
        { kind: 'policy', ref: 'policy:nurseCorps' },
        { kind: 'policy', ref: 'policy:conscription' },
        { kind: 'promotion', ref: 'promotion:bulwark' },
        { kind: 'promotion', ref: 'promotion:regenerate' },
      ],
    },
  },
  {
    id: 'missing_link_demo',
    label: '缺环演练 · 待补齐',
    summary: '只放隆隆岩与破城晋升，刻意缺少「经验加速」「续航回复」与「前排承伤」，可点缺环候选一键补齐预览。',
    pack: {
      schema_version: 1,
      kind: 'build_pack',
      id: 'civ_missing_link_demo',
      name: '缺环演练 · 待补齐',
      game: 'pokemon_civilization',
      pieces: [
        { kind: 'species', ref: 'species:golem' },
        { kind: 'promotion', ref: 'promotion:breacher' },
      ],
    },
  },
];

export function civPoolCounts(pool: BuildPool): {
  total: number;
  species: number;
  policies: number;
  promotions: number;
} {
  let species = 0;
  let policies = 0;
  let promotions = 0;
  for (const p of pool.pieces) {
    if (p.kind === 'species') species++;
    else if (p.kind === 'policy') policies++;
    else if (p.kind === 'promotion') promotions++;
  }
  return { total: pool.pieces.length, species, policies, promotions };
}

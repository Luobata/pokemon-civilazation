// Pure view-model helpers for the structured content editor (C4):
// category/entry listing, species<->unit mirroring, baseline diffing, Chinese field-level error mapping,
// and localStorage draft persistence. Never mutates validation rules or the underlying Content schema.
import type { BiomeId } from '../content/rules.ts';
import type { SpeciesDefinition, TypeId } from '../content/species.ts';
import { TECH_LINES } from '../content/tech-tree.ts';
import type { TechLine } from '../content/tech-tree.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import type { Content } from '../content/units.ts';

export type EditorCategory = 'species' | 'units' | 'buildings' | 'techs' | 'balls' | 'balance' | 'terrain';
export type EditorMode = 'form' | 'diff' | 'json';

export const EDITOR_CATEGORIES: readonly EditorCategory[] = [
  'species', 'units', 'buildings', 'techs', 'balls', 'balance', 'terrain',
];

export const CATEGORY_LABELS: Record<EditorCategory, string> = {
  species: '物种',
  units: '单位',
  buildings: '建筑',
  techs: '科技',
  balls: '精灵球',
  balance: '平衡',
  terrain: '地形',
};

export const BIOME_LABELS: Record<BiomeId, string> = {
  grassland: '草原',
  forest: '森林',
  mountain: '山地',
  ocean: '海洋',
  desert: '沙漠',
  snow: '雪原',
  volcano: '火山',
};

export const BIOME_IDS: readonly BiomeId[] = ['grassland', 'forest', 'mountain', 'ocean', 'desert', 'snow', 'volcano'];

export const ROLE_LABELS: Record<SpeciesDefinition['role'], string> = {
  ranged: '远程',
  melee: '近战',
  scout: '侦察',
  fast: '高速',
  siege: '攻城',
  naval: '海战',
  air: '飞行',
};

export const ROLE_IDS: readonly SpeciesDefinition['role'][] = ['ranged', 'melee', 'scout', 'fast', 'siege', 'naval', 'air'];

export const BALANCE_GROUP_LABELS: Record<keyof Content['balance'], string> = {
  city: '城市数值',
  effects: '效果系数',
  score: '评分权重',
};

export const BALANCE_GROUP_IDS: readonly (keyof Content['balance'])[] = ['city', 'effects', 'score'];

export const LOGISTICS_UNIT_IDS = ['settler', 'trader', 'builder'] as const;
export const LOGISTICS_UNIT_SET = new Set<string>(LOGISTICS_UNIT_IDS);

export const STAGE_BUDGETS: readonly (readonly [number, number])[] = [
  [160, 180],
  [180, 205],
  [195, 225],
];

export const FIELD_LABELS: Record<string, string> = {
  name: '名称',
  typeId: '主属性',
  secondaryTypeId: '副属性',
  stage: '阶段',
  role: '定位',
  maxHp: '生命',
  attack: '攻击',
  defense: '防御',
  move: '移动力',
  range: '射程',
  power: '威力',
  vision: '视野',
  rare: '稀有物种',
  immunities: '免疫属性',
  trainCost: '训练造价',
  upkeep: '维护费',
  terrain: '可通行地形',
  spawnBiomes: '野生生成地形',
  evolution: '进化配置',
  'evolution.speciesId': '进化目标物种',
  'evolution.xp': '进化所需经验',
  'evolution.gold': '进化所需金币',
  'evolution.requiresTraining': '需要训练场',
  statBudget: '三围预算（生命 + 攻击 + 防御）',
  cost: '造价',
  trainedXp: '训练初始经验',
  requiredTech: '前置科技',
  yields: '地块产出',
  'yields.food': '食物产出',
  'yields.production': '生产产出',
  'yields.gold': '金币产出',
  'yields.research': '科研产出',
  food: '食物产出',
  production: '生产产出',
  gold: '金币产出',
  research: '科研产出',
  tier: '科技层级',
  requires: '前置科技',
  line: '研究分支',
  goldCost: '金币价格',
  moveCost: '移动消耗',
  baseHp: '城市基础生命',
  capturedHp: '占领后初始生命',
  buildingHp: '单座建筑附加生命',
  counterAttack: '城市反击力',
  squirtleCounterAttack: '杰尼龟御三家城市反击力',
  siegeMultiplier: '攻城倍率（千分比）',
  leagueScoreMultiplier: '联盟得分倍率（千分比）',
  meteorologyResearch: '气象研究加成',
  cities: '城市计分',
  population: '人口计分',
  species: '图鉴物种计分',
  techs: '科技计分',
  knockdowns: '击倒计分',
};

export function fieldLabelOf(fieldKey: string): string {
  return FIELD_LABELS[fieldKey] ?? fieldKey;
}

export function speciesStatBudget(species: Pick<SpeciesDefinition, 'stage' | 'maxHp' | 'attack' | 'defense'>): {
  sum: number; min: number; max: number; ok: boolean;
} {
  const sum = Number(species.maxHp) + Number(species.attack) + Number(species.defense);
  const bounds = STAGE_BUDGETS[species.stage - 1] ?? STAGE_BUDGETS[0];
  return { sum, min: bounds[0], max: bounds[1], ok: Number.isFinite(sum) && sum >= bounds[0] && sum <= bounds[1] };
}

/** Keeps content.units[id] identical to content.species[id] as required by validateEditorContent. */
export function syncSpeciesToUnit(draft: Record<string, unknown>, speciesId: string): void {
  const speciesMap = draft.species as Record<string, unknown> | undefined;
  const unitsMap = draft.units as Record<string, unknown> | undefined;
  if (!speciesMap || !unitsMap || LOGISTICS_UNIT_SET.has(speciesId)) return;
  if (Object.hasOwn(speciesMap, speciesId) && Object.hasOwn(unitsMap, speciesId)) {
    unitsMap[speciesId] = structuredClone(speciesMap[speciesId]);
  }
}

/** Mirrors a shared unit edit back onto content.species[id] for non-logistics units. */
export function syncUnitToSpecies(draft: Record<string, unknown>, unitId: string): void {
  const speciesMap = draft.species as Record<string, unknown> | undefined;
  const unitsMap = draft.units as Record<string, unknown> | undefined;
  if (!speciesMap || !unitsMap || LOGISTICS_UNIT_SET.has(unitId)) return;
  if (Object.hasOwn(speciesMap, unitId) && Object.hasOwn(unitsMap, unitId)) {
    const species = speciesMap[unitId] as Record<string, unknown>;
    const unit = unitsMap[unitId] as Record<string, unknown>;
    for (const key of ['name', 'move', 'vision', 'terrain', 'trainCost', 'upkeep'] as const) {
      if (key in unit) species[key] = structuredClone(unit[key]);
    }
    unitsMap[unitId] = structuredClone(species);
  }
}

export function resetEntryToBaseline(
  draft: Record<string, unknown>,
  baseline: Content,
  category: EditorCategory,
  entryId: string,
): void {
  if (category === 'species') {
    const baseSpecies = (baseline.species as Record<string, unknown>)[entryId];
    if (baseSpecies !== undefined) {
      (draft.species as Record<string, unknown>)[entryId] = structuredClone(baseSpecies);
      syncSpeciesToUnit(draft, entryId);
    }
  } else if (category === 'units') {
    const baseUnit = (baseline.units as Record<string, unknown>)[entryId];
    if (baseUnit !== undefined) {
      (draft.units as Record<string, unknown>)[entryId] = structuredClone(baseUnit);
      if (!LOGISTICS_UNIT_SET.has(entryId)) {
        const baseSpecies = (baseline.species as Record<string, unknown>)[entryId];
        if (baseSpecies !== undefined) (draft.species as Record<string, unknown>)[entryId] = structuredClone(baseSpecies);
      }
    }
  } else if (category === 'buildings') {
    const base = (baseline.buildings as Record<string, unknown>)[entryId];
    if (base !== undefined) (draft.buildings as Record<string, unknown>)[entryId] = structuredClone(base);
  } else if (category === 'techs') {
    const base = (baseline.techs as Record<string, unknown>)[entryId];
    if (base !== undefined) (draft.techs as Record<string, unknown>)[entryId] = structuredClone(base);
  } else if (category === 'balls') {
    const base = (baseline.balls as Record<string, unknown>)[entryId];
    if (base !== undefined) (draft.balls as Record<string, unknown>)[entryId] = structuredClone(base);
  } else if (category === 'balance') {
    const base = (baseline.balance as Record<string, unknown>)[entryId];
    if (base !== undefined) (draft.balance as Record<string, unknown>)[entryId] = structuredClone(base);
  } else if (category === 'terrain') {
    const baseBiome = (baseline.biomes as Record<string, unknown>)[entryId];
    const baseCost = (baseline.moveCosts as Record<string, unknown>)[entryId];
    if (baseBiome !== undefined) (draft.biomes as Record<string, unknown>)[entryId] = structuredClone(baseBiome);
    if (baseCost !== undefined) (draft.moveCosts as Record<string, unknown>)[entryId] = structuredClone(baseCost);
  }
}

export type EditorEntrySummary = {
  id: string;
  label: string;
  meta: string;
  modified: boolean;
  extra?: boolean;
};

export type ContentDiffEntry = {
  category: EditorCategory;
  categoryLabel: string;
  entryId: string;
  entryLabel: string;
  fieldKey: string;
  fieldLabel: string;
  before: string;
  after: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatDiffValue(value: unknown, fieldKey: string, baseline: Content): string {
  if (value === undefined) return '无';
  if (value === null) return '无';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (fieldKey === 'typeId' || fieldKey === 'secondaryTypeId') return TYPE_NAMES[value as TypeId] ?? value;
    if (fieldKey === 'role') return ROLE_LABELS[value as SpeciesDefinition['role']] ?? value;
    if (fieldKey === 'line') return TECH_LINES[value as TechLine]?.name ?? value;
    if (fieldKey === 'requiredTech') return (baseline.techs as Record<string, { name: string }>)[value]?.name ?? value;
    if (fieldKey === 'evolution.speciesId') return (baseline.species as Record<string, { name: string }>)[value]?.name ?? value;
    return value;
  }
  if (Array.isArray(value)) {
    if (!value.length) return '无';
    return value.map(item => {
      const key = String(item);
      if (fieldKey === 'immunities') return TYPE_NAMES[key as TypeId] ?? key;
      if (fieldKey === 'terrain' || fieldKey === 'spawnBiomes') return BIOME_LABELS[key as BiomeId] ?? key;
      if (fieldKey === 'requires') return (baseline.techs as Record<string, { name: string }>)[key]?.name ?? key;
      return key;
    }).join('、');
  }
  return JSON.stringify(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function pushRecordDiffs(
  diffs: ContentDiffEntry[],
  category: EditorCategory,
  entryId: string,
  entryLabel: string,
  baseObj: Record<string, unknown>,
  draftObj: Record<string, unknown>,
  baseline: Content,
  prefix = '',
): void {
  const keys = [...new Set([...Object.keys(baseObj), ...Object.keys(draftObj)])];
  for (const key of keys) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const before = baseObj[key];
    const after = draftObj[key];
    if (sameValue(before, after)) continue;
    if (isRecord(before) && isRecord(after)) {
      pushRecordDiffs(diffs, category, entryId, entryLabel, before, after, baseline, fullKey);
    } else {
      diffs.push({
        category,
        categoryLabel: CATEGORY_LABELS[category],
        entryId,
        entryLabel,
        fieldKey: fullKey,
        fieldLabel: fieldLabelOf(fullKey),
        before: formatDiffValue(before, fullKey, baseline),
        after: formatDiffValue(after, fullKey, baseline),
      });
    }
  }
}

function entryDisplayName(category: EditorCategory, id: string, baseline: Content, draft?: Record<string, unknown>): string {
  if (category === 'terrain') return BIOME_LABELS[id as BiomeId] ?? id;
  if (category === 'balance') return BALANCE_GROUP_LABELS[id as keyof Content['balance']] ?? id;
  const baseSection = (baseline as Record<string, unknown>)[category];
  if (isRecord(baseSection) && isRecord(baseSection[id]) && typeof baseSection[id].name === 'string') {
    return baseSection[id].name;
  }
  const draftSection = draft?.[category];
  if (isRecord(draftSection) && isRecord(draftSection[id]) && typeof draftSection[id].name === 'string') {
    return draftSection[id].name;
  }
  return id;
}

/** Computes a human-readable list of every field difference between `baseline` and `draft`. */
export function computeContentDiff(baseline: Content, draft: unknown): ContentDiffEntry[] {
  if (!isRecord(draft)) return [];
  const diffs: ContentDiffEntry[] = [];

  const compareMap = (category: Exclude<EditorCategory, 'terrain'>, sectionKey: keyof Content, skipIfMirrored = false) => {
    const baseMap = baseline[sectionKey] as Record<string, unknown>;
    const draftMap = isRecord(draft[sectionKey]) ? (draft[sectionKey] as Record<string, unknown>) : {};
    const ids = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])];
    for (const id of ids) {
      if (skipIfMirrored && !LOGISTICS_UNIT_SET.has(id)) {
        const draftSpecies = isRecord(draft.species) ? draft.species[id] : undefined;
        if (draftSpecies !== undefined && sameValue(draftMap[id], draftSpecies)) continue;
      }
      const label = entryDisplayName(category, id, baseline, draft);
      const before = baseMap[id];
      const after = draftMap[id];
      if (sameValue(before, after)) continue;
      if (isRecord(before) && isRecord(after)) {
        pushRecordDiffs(diffs, category, id, label, before, after, baseline);
      } else {
        diffs.push({
          category,
          categoryLabel: CATEGORY_LABELS[category],
          entryId: id,
          entryLabel: label,
          fieldKey: before === undefined ? 'fixedIds' : id,
          fieldLabel: before === undefined ? '新增条目（超出固定 ID）' : after === undefined ? '已删除条目' : '整体结构',
          before: before === undefined ? '不存在' : '基线定义',
          after: after === undefined ? '已删除' : '已修改',
        });
      }
    }
  };

  compareMap('species', 'species');
  compareMap('units', 'units', true);
  compareMap('buildings', 'buildings');
  compareMap('techs', 'techs');
  compareMap('balls', 'balls');
  compareMap('balance', 'balance');

  // Terrain merges biomes (yields) + moveCosts
  const baseBiomes = baseline.biomes as Record<string, unknown>;
  const draftBiomes = isRecord(draft.biomes) ? (draft.biomes as Record<string, unknown>) : {};
  const baseMove = baseline.moveCosts as Record<string, unknown>;
  const draftMove = isRecord(draft.moveCosts) ? (draft.moveCosts as Record<string, unknown>) : {};
  const terrainIds = [...new Set([...Object.keys(baseBiomes), ...Object.keys(draftBiomes), ...Object.keys(baseMove), ...Object.keys(draftMove)])];
  for (const id of terrainIds) {
    const label = entryDisplayName('terrain', id, baseline, draft);
    if (!sameValue(baseBiomes[id], draftBiomes[id])) {
      if (isRecord(baseBiomes[id]) && isRecord(draftBiomes[id])) {
        pushRecordDiffs(diffs, 'terrain', id, label, baseBiomes[id] as Record<string, unknown>, draftBiomes[id] as Record<string, unknown>, baseline);
      } else {
        diffs.push({
          category: 'terrain',
          categoryLabel: CATEGORY_LABELS.terrain,
          entryId: id,
          entryLabel: label,
          fieldKey: 'fixedIds',
          fieldLabel: baseBiomes[id] === undefined ? '新增地形条目' : '地形产出结构',
          before: baseBiomes[id] === undefined ? '不存在' : JSON.stringify(baseBiomes[id]),
          after: draftBiomes[id] === undefined ? '已删除' : JSON.stringify(draftBiomes[id]),
        });
      }
    }
    if (!sameValue(baseMove[id], draftMove[id])) {
      diffs.push({
        category: 'terrain',
        categoryLabel: CATEGORY_LABELS.terrain,
        entryId: id,
        entryLabel: label,
        fieldKey: 'moveCost',
        fieldLabel: fieldLabelOf('moveCost'),
        before: formatDiffValue(baseMove[id], 'moveCost', baseline),
        after: formatDiffValue(draftMove[id], 'moveCost', baseline),
      });
    }
  }

  return diffs;
}

export function categoryEntryCount(draft: unknown, baseline: Content, category: EditorCategory): number {
  if (category === 'balance') return BALANCE_GROUP_IDS.length;
  if (category === 'terrain') return BIOME_IDS.length;
  const draftRecord = isRecord(draft) ? draft : {};
  const baseMap = baseline[category] as Record<string, unknown>;
  const draftMap = isRecord(draftRecord[category]) ? (draftRecord[category] as Record<string, unknown>) : {};
  const keys = new Set(Object.keys(baseMap));
  for (const k of Object.keys(draftMap)) keys.add(k);
  return keys.size;
}

export function listCategoryEntries(
  draft: unknown,
  baseline: Content,
  category: EditorCategory,
  precomputedDiffs?: readonly ContentDiffEntry[],
): EditorEntrySummary[] {
  const diffs = precomputedDiffs ?? computeContentDiff(baseline, draft);
  const modifiedIds = new Set(diffs.filter(item => item.category === category).map(item => item.entryId));
  const draftRecord = isRecord(draft) ? draft : {};

  if (category === 'species') {
    const baseMap = baseline.species as Record<string, SpeciesDefinition>;
    const draftMap = isRecord(draftRecord.species) ? (draftRecord.species as Record<string, Partial<SpeciesDefinition>>) : {};
    const ids = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])];
    return ids.map(id => {
      const def = (isRecord(draftMap[id]) ? draftMap[id] : baseMap[id]) as Partial<SpeciesDefinition> | undefined;
      const typeLabel = def?.typeId ? (TYPE_NAMES[def.typeId] ?? def.typeId) : '—';
      const stageLabel = def?.stage ? `${def.stage} 阶` : '';
      const sum = def ? Number(def.maxHp ?? 0) + Number(def.attack ?? 0) + Number(def.defense ?? 0) : 0;
      return {
        id,
        label: def?.name ?? id,
        meta: `${stageLabel} · ${typeLabel} · 三围 ${sum}`,
        modified: modifiedIds.has(id),
        extra: !Object.hasOwn(baseMap, id),
      };
    });
  }

  if (category === 'units') {
    const baseMap = baseline.units as Record<string, { name: string; move: number; trainCost: number }>;
    const draftMap = isRecord(draftRecord.units) ? (draftRecord.units as Record<string, { name?: string; move?: number; trainCost?: number }>) : {};
    const logistics = LOGISTICS_UNIT_IDS.filter(id => Object.hasOwn(baseMap, id) || Object.hasOwn(draftMap, id));
    const others = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])].filter(id => !LOGISTICS_UNIT_SET.has(id));
    return [...logistics, ...others].map(id => {
      const def = (isRecord(draftMap[id]) ? draftMap[id] : baseMap[id]) as { name?: string; move?: number; trainCost?: number } | undefined;
      const tag = LOGISTICS_UNIT_SET.has(id) ? '后勤单位' : '战斗单位（同步物种）';
      return {
        id,
        label: def?.name ?? id,
        meta: `${tag} · 移 ${def?.move ?? '—'} · 造价 ${def?.trainCost ?? '—'}`,
        modified: modifiedIds.has(id),
        extra: !Object.hasOwn(baseMap, id),
      };
    });
  }

  if (category === 'buildings') {
    const baseMap = baseline.buildings as Record<string, { name: string; cost: number | null }>;
    const draftMap = isRecord(draftRecord.buildings) ? (draftRecord.buildings as Record<string, { name?: string; cost?: number | null }>) : {};
    const ids = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])];
    return ids.map(id => {
      const def = (isRecord(draftMap[id]) ? draftMap[id] : baseMap[id]) as { name?: string; cost?: number | null } | undefined;
      return {
        id,
        label: def?.name ?? id,
        meta: def?.cost === null ? '首都自带' : `造价 ${def?.cost ?? '—'}`,
        modified: modifiedIds.has(id),
        extra: !Object.hasOwn(baseMap, id),
      };
    });
  }

  if (category === 'techs') {
    const baseMap = baseline.techs as Record<string, { name: string; tier: number; cost: number }>;
    const draftMap = isRecord(draftRecord.techs) ? (draftRecord.techs as Record<string, { name?: string; tier?: number; cost?: number }>) : {};
    const ids = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])];
    return ids.map(id => {
      const def = (isRecord(draftMap[id]) ? draftMap[id] : baseMap[id]) as { name?: string; tier?: number; cost?: number } | undefined;
      return {
        id,
        label: def?.name ?? id,
        meta: `第 ${def?.tier ?? '—'} 层 · 科研 ${def?.cost ?? '—'}`,
        modified: modifiedIds.has(id),
        extra: !Object.hasOwn(baseMap, id),
      };
    });
  }

  if (category === 'balls') {
    const baseMap = baseline.balls as Record<string, { name: string; goldCost: number }>;
    const draftMap = isRecord(draftRecord.balls) ? (draftRecord.balls as Record<string, { name?: string; goldCost?: number }>) : {};
    const ids = [...new Set([...Object.keys(baseMap), ...Object.keys(draftMap)])];
    return ids.map(id => {
      const def = (isRecord(draftMap[id]) ? draftMap[id] : baseMap[id]) as { name?: string; goldCost?: number } | undefined;
      return {
        id,
        label: def?.name ?? id,
        meta: `售价 ${def?.goldCost ?? '—'} 金`,
        modified: modifiedIds.has(id),
        extra: !Object.hasOwn(baseMap, id),
      };
    });
  }

  if (category === 'balance') {
    return BALANCE_GROUP_IDS.map(id => ({
      id,
      label: BALANCE_GROUP_LABELS[id],
      meta: `${Object.keys(baseline.balance[id]).length} 项平衡参数`,
      modified: modifiedIds.has(id),
    }));
  }

  // terrain
  const draftBiomes = isRecord(draftRecord.biomes) ? (draftRecord.biomes as Record<string, { food?: number; production?: number; gold?: number; research?: number }>) : {};
  const draftMove = isRecord(draftRecord.moveCosts) ? (draftRecord.moveCosts as Record<string, number>) : {};
  return BIOME_IDS.map(id => {
    const y = draftBiomes[id] ?? baseline.biomes[id];
    const moveCost = draftMove[id] ?? baseline.moveCosts[id];
    return {
      id,
      label: BIOME_LABELS[id],
      meta: `食${y?.food ?? 0} 产${y?.production ?? 0} 金${y?.gold ?? 0} 研${y?.research ?? 0} · 移耗 ${moveCost}`,
      modified: modifiedIds.has(id),
    };
  });
}

// ---------- Chinese field-level error formatter ----------

export type FormattedEditorError = {
  message: string;
  rawMessage: string;
  category: EditorCategory | 'json';
  entryId?: string;
  fieldKey?: string;
  fieldLabel: string;
  location?: string;
};

function translateJsonReason(reason: string): string {
  if (/Unexpected end of JSON input/i.test(reason)) return 'JSON 内容提前结束（可能被截断或缺少闭合括号）';
  if (/Expected ',' or '}'/i.test(reason)) return '对象属性后缺少逗号或闭合花括号「}」';
  if (/Expected ',' or ']'/i.test(reason)) return '数组元素后缺少逗号或闭合方括号「]」';
  if (/Expected property name|double-quoted property name/i.test(reason)) return '缺少合法的属性名（可能存在多余逗号或未加双引号）';
  if (/Expected ':'/i.test(reason)) return '属性名后缺少冒号「:」';
  if (/Unterminated string/i.test(reason)) return '字符串缺少闭合双引号';
  if (/Unexpected token/i.test(reason)) return '出现意外字符，请检查引号、逗号与括号配对';
  return '格式不符合 JSON 语法规范，请检查引号、逗号与括号';
}

function describeKeyMismatch(rawDraft: unknown, sectionPath: string, baseline: Content): string {
  if (!isRecord(rawDraft)) return '';
  const parts = sectionPath.replace(/^content\./, '').split('.');
  let baseNode: unknown = baseline;
  let draftNode: unknown = rawDraft;
  for (const part of parts) {
    if (!isRecord(baseNode) || !isRecord(draftNode)) return '';
    baseNode = baseNode[part];
    draftNode = draftNode[part];
  }
  if (!isRecord(baseNode) || !isRecord(draftNode)) return '';
  const baseKeys = new Set(Object.keys(baseNode));
  const draftKeys = new Set(Object.keys(draftNode));
  const extra = [...draftKeys].filter(k => !baseKeys.has(k));
  const missing = [...baseKeys].filter(k => !draftKeys.has(k));
  const hints: string[] = [];
  if (extra.length) hints.push(`检测到未注册的新增 ID：${extra.slice(0, 5).join('、')}${extra.length > 5 ? ' 等' : ''}`);
  if (missing.length) hints.push(`缺少原有 ID：${missing.slice(0, 5).join('、')}${missing.length > 5 ? ' 等' : ''}`);
  return hints.length ? `（${hints.join('；')}）` : '';
}

function parseContentPath(path: string, baseline: Content): {
  category: EditorCategory | 'json';
  entryId?: string;
  entryName?: string;
  fieldKey?: string;
  targetLabel: string;
} {
  const parts = path.split('.');
  // species.<id>[.<field...>]
  if (parts[0] === 'species') {
    const id = parts[1];
    const sub = parts.slice(2).join('.');
    if (!id) return { category: 'species', targetLabel: '物种集合' };
    const name = (baseline.species as Record<string, SpeciesDefinition>)[id]?.name ?? id;
    const entryText = `物种「${name}（${id}）」`;
    return {
      category: 'species',
      entryId: id,
      entryName: name,
      fieldKey: sub || undefined,
      targetLabel: sub ? `${entryText}的「${fieldLabelOf(sub)}」` : entryText,
    };
  }
  if (parts[0] !== 'content') {
    return { category: 'json', fieldKey: path, targetLabel: path };
  }
  const section = parts[1];
  if (!section || section === 'version') {
    return { category: 'json', fieldKey: section ?? 'content', targetLabel: section === 'version' ? '内容版本号（version）' : '内容根节点' };
  }
  if (section === 'biomes' || section === 'moveCosts') {
    const biomeId = parts[2];
    const sub = section === 'moveCosts' ? 'moveCost' : parts.slice(3).join('.');
    if (!biomeId) return { category: 'terrain', fieldKey: 'fixedIds', targetLabel: section === 'moveCosts' ? '地形移动消耗集合' : '地形产出集合' };
    const name = BIOME_LABELS[biomeId as BiomeId] ?? biomeId;
    const entryText = `地形「${name}（${biomeId}）」`;
    return {
      category: 'terrain',
      entryId: biomeId,
      entryName: name,
      fieldKey: sub || undefined,
      targetLabel: sub ? `${entryText}的「${fieldLabelOf(sub)}」` : entryText,
    };
  }
  if (section === 'balance') {
    const groupId = parts[2] as keyof Content['balance'] | undefined;
    const sub = parts.slice(3).join('.');
    if (!groupId) return { category: 'balance', targetLabel: '平衡参数集合' };
    const name = BALANCE_GROUP_LABELS[groupId] ?? groupId;
    const entryText = `平衡「${name}」`;
    return {
      category: 'balance',
      entryId: groupId,
      entryName: name,
      fieldKey: sub || undefined,
      targetLabel: sub ? `${entryText}的「${fieldLabelOf(sub)}」` : entryText,
    };
  }
  const mappedCategory: EditorCategory | 'json' =
    section === 'species' || section === 'units' || section === 'buildings' || section === 'techs' || section === 'balls'
      ? section
      : 'json';
  const entryId = parts[2];
  const sub = parts.slice(3).join('.');
  const catLabel = mappedCategory === 'json' ? section : CATEGORY_LABELS[mappedCategory];
  if (!entryId) return { category: mappedCategory, fieldKey: 'fixedIds', targetLabel: `「${catLabel}」条目集合` };
  const name = mappedCategory === 'json' ? entryId : entryDisplayName(mappedCategory, entryId, baseline);
  const entryText = `${catLabel}「${name}（${entryId}）」`;
  return {
    category: mappedCategory,
    entryId,
    entryName: name,
    fieldKey: sub || undefined,
    targetLabel: sub ? `${entryText}的「${fieldLabelOf(sub)}」` : entryText,
  };
}

/** Translates raw validation/parse errors from src/editor/content.ts into clear Chinese errors pointing to the exact field. */
export function formatEditorError(error: unknown, baseline: Content, rawDraft?: unknown): FormattedEditorError {
  const rawMessage = error instanceof Error ? error.message : String(error);

  // 1. JSON syntax error
  const jsonMatch = rawMessage.match(/^Invalid JSON:\s*(.+)$/s);
  if (jsonMatch) {
    const detail = jsonMatch[1]!.trim();
    const lcMatch = detail.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    const posMatch = detail.match(/position\s+(\d+)/i);
    const location = lcMatch
      ? `第 ${lcMatch[1]} 行第 ${lcMatch[2]} 列`
      : posMatch
        ? `第 ${posMatch[1]} 字符处`
        : undefined;
    const reason = translateJsonReason(detail);
    return {
      message: `JSON 语法错误${location ? `（${location}）` : ''}：${reason}。`,
      rawMessage,
      category: 'json',
      fieldKey: 'json',
      fieldLabel: location ? `高级 JSON 文本（${location}）` : '高级 JSON 文本',
      location,
    };
  }

  // 2. D15 combat balance violation
  const d15Match = rawMessage.match(/^D15 violation:\s*(.+?)\s+can deal\s+(\d+)\s+to\s+(.+?)\s+\((\d+)\s+HP\)$/);
  if (d15Match) {
    const [, attackerName, hit, defenderName, hp] = d15Match;
    const attackerEntry = Object.entries(baseline.species).find(([, def]) => def.name === attackerName);
    const entryId = attackerEntry?.[0];
    return {
      message: `伤害上限校验（D15）未通过：物种「${attackerName}」对「${defenderName}」（生命 ${hp}）单次最高伤害达 ${hit}（超过生命 75% 上限），请下调「攻击」或检查对应防御配比。`,
      rawMessage,
      category: 'species',
      entryId,
      fieldKey: 'attack',
      fieldLabel: `物种「${attackerName}」· 攻击`,
    };
  }

  // 3. Path-based content validation errors
  const pathMatch = rawMessage.match(/^Invalid content at ([^:]+):\s*(.+)$/);
  if (pathMatch) {
    const [, path, req] = pathMatch;
    const parsed = parseContentPath(path!, baseline);

    // 3a. Species stat budget (covers both attack overflow & HP overflow cases)
    const budgetMatch = req!.match(/^(\S+)\s+stage\s+(\d+)\s+stat budget\s+(\d+)\s+is outside\s+(\d+)[–-](\d+)$/);
    if (budgetMatch) {
      const [, id, stage, sum, min, max] = budgetMatch;
      const name = (baseline.species as Record<string, SpeciesDefinition>)[id!]?.name ?? id!;
      // Identify which stat(s) diverged from baseline so the error points directly to the edited field too
      let changedStatHint = '';
      let primaryField = 'statBudget';
      if (isRecord(rawDraft) && isRecord(rawDraft.species) && isRecord(rawDraft.species[id!])) {
        const draftSp = rawDraft.species[id!] as Record<string, unknown>;
        const baseSp = (baseline.species as Record<string, SpeciesDefinition>)[id!];
        if (baseSp) {
          const changed: { key: 'maxHp' | 'attack' | 'defense'; label: string; delta: number; val: unknown }[] = [];
          for (const key of ['maxHp', 'attack', 'defense'] as const) {
            if (draftSp[key] !== baseSp[key]) {
              changed.push({ key, label: fieldLabelOf(key), delta: Math.abs(Number(draftSp[key]) - baseSp[key]), val: draftSp[key] });
            }
          }
          if (changed.length === 1) {
            primaryField = changed[0]!.key;
            changedStatHint = `（当前「${changed[0]!.label}」为 ${changed[0]!.val}，请回调或同步调整另外两项）`;
          } else if (changed.length > 1) {
            changed.sort((a, b) => b.delta - a.delta);
            primaryField = changed[0]!.key;
            changedStatHint = `（已改动 ${changed.map(item => `「${item.label}」=${item.val}`).join('、')}，请调整至预算内）`;
          }
        }
      }
      const direction = Number(sum) > Number(max) ? '超出上限' : '低于下限';
      return {
        message: `物种「${name}（${id}）」的三围预算（生命 + 攻击 + 防御）${direction}：当前合计 ${sum}，第 ${stage} 阶段要求在 ${min}–${max} 之间${changedStatHint || '（请调整「生命」「攻击」或「防御」）'}。`,
        rawMessage,
        category: 'species',
        entryId: id,
        fieldKey: primaryField,
        fieldLabel: `物种「${name}」· ${primaryField === 'statBudget' ? '三围预算（生命 + 攻击 + 防御）' : `${fieldLabelOf(primaryField)} / 三围预算`}`,
      };
    }

    // 3b. Fixed definition IDs (adding/removing IDs outside fixed set)
    if (req === 'expected the fixed definition IDs') {
      const mismatch = describeKeyMismatch(rawDraft, path!, baseline);
      return {
        message: `${parsed.targetLabel}校验失败：仅允许修改既有固定 ID 的条目，不能新增或删除条目${mismatch}。`,
        rawMessage,
        category: parsed.category,
        entryId: parsed.entryId,
        fieldKey: 'fixedIds',
        fieldLabel: `${parsed.targetLabel}（固定 ID 限制）`,
      };
    }

    // 3c. Integer range bounds (e.g. power 10..10, maxHp 1..500, etc.)
    const intMatch = req!.match(/^expected an integer from (-?\d+) to (-?\d+)$/);
    if (intMatch) {
      const [, min, max] = intMatch;
      const rangeText = min === max ? `固定为整数 ${min}（规则不允许改为其他值）` : `在 ${min} 到 ${max} 之间的整数`;
      return {
        message: `${parsed.targetLabel}数值越界：必须${rangeText}。`,
        rawMessage,
        category: parsed.category,
        entryId: parsed.entryId,
        fieldKey: parsed.fieldKey,
        fieldLabel: parsed.targetLabel,
      };
    }

    // 3d. Enumerated values
    const enumMatch = req!.match(/^expected one of (.+)$/);
    if (enumMatch) {
      return {
        message: `${parsed.targetLabel}取值无效：仅允许选用 ${enumMatch[1]}。`,
        rawMessage,
        category: parsed.category,
        entryId: parsed.entryId,
        fieldKey: parsed.fieldKey,
        fieldLabel: parsed.targetLabel,
      };
    }

    // 3e. Keys shape
    const keysMatch = req!.match(/^expected keys (.+?)( with no unknown fields)?$/);
    if (keysMatch) {
      return {
        message: `${parsed.targetLabel}字段结构不合法：缺少必填字段或包含未定义字段（要求包含：${keysMatch[1]}）。`,
        rawMessage,
        category: parsed.category,
        entryId: parsed.entryId,
        fieldKey: parsed.fieldKey,
        fieldLabel: parsed.targetLabel,
      };
    }

    // 3f. Known fixed messages from src/editor/content.ts
    const knownMessages: Record<string, string> = {
      'expected a nonempty string': `${parsed.targetLabel}不能为空文本。`,
      'expected a boolean': `${parsed.targetLabel}必须是开关值（是 / 否）。`,
      'expected an object': `${parsed.targetLabel}必须是对象结构。`,
      'expected unique known string values': `${parsed.targetLabel}包含无效或重复的选项值。`,
      'a species must enter at least one biome': `${parsed.targetLabel}至少需要勾选 1 种可通行地形。`,
      'expected null or an evolution object': `${parsed.targetLabel}必须为空（无进化）或完整的进化配置对象。`,
      'must reference a later development stage': `${parsed.targetLabel}必须指向更高阶段的物种。`,
      'the unit definition must exactly match its species definition': `${parsed.targetLabel}必须与其对应物种定义完全一致（在表单中修改物种会自动同步）。`,
      'expected food, production, gold, and research': `${parsed.targetLabel}必须完整包含食物、生产、金币、科研四项产出。`,
      'expected the balance shape': `${parsed.targetLabel}平衡参数结构与基线不匹配。`,
    };
    const translated = knownMessages[req!];
    return {
      message: translated ?? `${parsed.targetLabel}校验未通过：${req}`,
      rawMessage,
      category: parsed.category,
      entryId: parsed.entryId,
      fieldKey: parsed.fieldKey,
      fieldLabel: parsed.targetLabel,
    };
  }

  return {
    message: `校验未通过：${rawMessage}`,
    rawMessage,
    category: 'json',
    fieldKey: 'json',
    fieldLabel: '内容配置',
  };
}

// ---------- Draft persistence (localStorage) ----------

export const EDITOR_DRAFT_KEY = 'pokeciv.editor.draft.v1';

export type EditorDraftRecord = {
  version: 1;
  contentVersion: string;
  savedAt: number;
  rawJson: string;
  mode?: EditorMode;
  category?: EditorCategory;
  selectedId?: string;
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadEditorDraft(storage?: StorageLike): EditorDraftRecord | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(EDITOR_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EditorDraftRecord>;
    if (parsed.version !== 1 || typeof parsed.rawJson !== 'string' || typeof parsed.savedAt !== 'number') return null;
    return {
      version: 1,
      contentVersion: typeof parsed.contentVersion === 'string' ? parsed.contentVersion : '',
      savedAt: parsed.savedAt,
      rawJson: parsed.rawJson,
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      ...(parsed.category ? { category: parsed.category } : {}),
      ...(parsed.selectedId ? { selectedId: parsed.selectedId } : {}),
    };
  } catch {
    return null;
  }
}

export function saveEditorDraft(record: EditorDraftRecord, storage?: StorageLike): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    store.setItem(EDITOR_DRAFT_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function clearEditorDraft(storage?: StorageLike): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(EDITOR_DRAFT_KEY);
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

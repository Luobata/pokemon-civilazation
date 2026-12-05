// docs/design/art-gameplay-next.md phase 3 (G1): original city-name tables for all 9 leaders (20+ each) plus neutral/legacy towns.
// All names are original creations tailored to each leader's theme and specialty — no town names from existing games or anime.
// Pure deterministic lookup by (leader, ordinal) so v27 state and smoke remain completely untouched.
import type { LeaderId } from './leaders.ts';

export const CITY_NAME_MAX_LENGTH = 16;

const PREFIXES = ['新', '东', '西', '南', '北', '上', '下'] as const;

export const LEADER_CITY_NAMES: Record<LeaderId, readonly string[]> = {
  oak: [
    '初叶镇', '青禾里', '白桦驿', '晨露坡', '野望台', '风信原', '采风村', '绿荫坞', '书声坪', '星草湾',
    '松涛丘', '鸣蝉林', '溪涧渡', '晴岚居', '知秋镇', '云杉园', '芳草渡', '竹韵村', '望远岭', '桑榆镇',
  ],
  lance: [
    '龙脊城', '御风关', '云崖堡', '苍鳞谷', '啸天岭', '飞瀑阁', '赤霄城', '星陨峰', '腾云渡', '凌霄隘',
    '岚影壁', '破雾关', '磐龙台', '天梯镇', '雷鸣峡', '绝壁堡', '鹤鸣崖', '长风垒', '炽翼峰', '苍穹城',
  ],
  jenny: [
    '巡安城', '明哨关', '青徽镇', '守望堡', '平康驿', '安澜城', '静夜哨', '铁盾关', '星火屯', '长明站',
    '正风镇', '护林堡', '通衢驿', '清晏城', '定远关', '和光镇', '巡边垒', '明镜台', '安宁渡', '镇原城',
  ],
  joy: [
    '暖泉镇', '樱语里', '安康坊', '晴花坪', '白露湾', '慈心渡', '柔风居', '甘霖镇', '杏林坡', '初霁村',
    '温玉泉', '晨曦坞', '芳馨里', '沐春坪', '静澜居', '惠风镇', '玉露台', '和煦湾', '清泉驿', '安乐村',
  ],
  brock: [
    '磐石城', '青岩镇', '厚土堡', '铁砧谷', '赤壁坡', '叠翠岭', '灰岗驿', '砺石屯', '千仞坞', '矿火镇',
    '坚壁关', '玄岩台', '苍山渡', '峻岭居', '方石城', '熔炉村', '古砾坡', '峻石堡', '重山驿', '刚毅镇',
  ],
  misty: [
    '碧波港', '潮汐湾', '白帆镇', '珊瑚屿', '星海渡', '澄澜城', '浪花岬', '听涛居', '浅滩村', '珍珠岬',
    '青潮港', '镜湖镇', '流泉湾', '海燕岛', '月潮浦', '明珠湾', '清波驿', '银沙港', '蔚蓝岬', '渔火村',
  ],
  steven: [
    '晶脉城', '星砾镇', '秘石谷', '银辉堡', '古矿坪', '苍玉岭', '琥珀湾', '玄铁镇', '曜石台', '琉璃坞',
    '灵晶坡', '深矿驿', '碎星谷', '翠玉城', '青铜岭', '矿辉居', '云母坡', '赤晶堡', '霜铁镇', '秘藏城',
  ],
  jasmine: [
    '明灯港', '金帆镇', '海风市', '银锚湾', '远航渡', '商羽港', '碧屿城', '星灯岬', '百货埠', '暖潮港',
    '铁桥镇', '铜铃湾', '澄帆浦', '汇海市', '晴港驿', '云帆岬', '丰贸城', '海韵镇', '归航港', '辉灯岛',
  ],
  giovanni: [
    '黑曜城', '铁幕堡', '暗潮港', '赤影镇', '财阀湾', '冷钢城', '夜枭哨', '金库堡', '深巷市', '暮雾港',
    '玄锋关', '利爪屯', '暗星城', '灰塔镇', '影廊堡', '重工市', '黑金渡', '秘网镇', '霸权垒', '寒铁城',
  ],
};

export const FALLBACK_CITY_NAMES: readonly string[] = [
  '青原镇', '风铃谷', '白石渡', '林间驿', '星野里', '云溪镇', '苍坪村', '晴沙湾', '晨钟城', '远帆港',
  '翠微坡', '赤枫里', '澄水渡', '松风驿', '听雨村', '暮云镇', '长河湾', '青岚城', '明月坡', '归林里',
];

export const NEUTRAL_CITY_NAMES: readonly string[] = [
  '荒原营', '风沙寨', '野溪营', '林缘屯', '古道营', '碎石寨', '晴川营', '白草屯', '孤松营', '渡口寨',
  '幽谷营', '灰岩屯', '荒坡寨', '星夜营', '远野屯', '残垣营',
];

/** Pure deterministic city name from (leader, 0-based city ordinal of that civilization). Never touches game state. */
export function defaultCityName(leaderId: LeaderId | undefined, ordinal: number): string {
  const list = leaderId ? LEADER_CITY_NAMES[leaderId] : FALLBACK_CITY_NAMES;
  const safe = Math.max(0, Math.floor(ordinal));
  if (safe < list.length) return list[safe]!;
  const cycle = Math.floor(safe / list.length) - 1;
  const prefix = PREFIXES[cycle % PREFIXES.length]!;
  const base = list[safe % list.length]!;
  return cycle >= PREFIXES.length ? `${prefix}${base}${cycle - PREFIXES.length + 2}` : `${prefix}${base}`;
}

/** Deterministic original name for a neutral camp/city (by its stable entity id). */
export function neutralCityName(cityId: number): string {
  const idx = Math.abs(Math.floor(cityId)) % NEUTRAL_CITY_NAMES.length;
  return NEUTRAL_CITY_NAMES[idx]!;
}

/** Cleans a player-supplied custom city name (v28 RenameCity); returns null when empty. */
export function normalizeCityName(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  return [...trimmed].slice(0, CITY_NAME_MAX_LENGTH).join('');
}

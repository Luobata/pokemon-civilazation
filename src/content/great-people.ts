// docs/design/art-gameplay-next.md phase 4 (G5, v28): original named Great People pool (5 categories × 4 characters = 20).
// Every name, title, bio, effect and procedural card motif is 100% original.

export const GREAT_PERSON_CATEGORIES = ['scientist', 'engineer', 'merchant', 'general', 'artist'] as const;
export type GreatPersonCategory = (typeof GREAT_PERSON_CATEGORIES)[number];

export type GreatPersonMotif =
  | 'scroll' | 'astrolabe' | 'helix' | 'observatory'
  | 'masonry' | 'waterwheel' | 'dome' | 'monument'
  | 'ship' | 'scales' | 'compass' | 'vault'
  | 'halberd' | 'banner' | 'fortress' | 'crown'
  | 'brush' | 'flute' | 'loom' | 'poem';

export type GreatPersonEffect = {
  research?: number;
  reserveResearch?: number;
  production?: number;
  gold?: number;
  food?: number;
  population?: number;
  satisfaction?: number;
  unitXp?: number;
  unitHeal?: number;
  unitFullHeal?: true;
  allUnitsXp?: number;
  cityHeal?: number;
  allCitiesHeal?: number;
  pokeBalls?: number;
  greatBalls?: number;
  allCitiesBond?: number;
  contestAppeal?: number;
};

export type GreatPersonDefinition = {
  id: string;
  category: GreatPersonCategory;
  order: 0 | 1 | 2 | 3;
  name: string;
  title: string;
  bio: string;
  cost: number;
  motif: GreatPersonMotif;
  accent: string;
  needsCity?: true;
  effectText: string;
  effect: GreatPersonEffect;
};

export const GREAT_PERSON_CATEGORY_INFO: Record<GreatPersonCategory, { name: string; color: string; seal: string; sourceHint: string }> = {
  scientist: { name: '学者', color: '#4E94B8', seal: '学', sourceHint: '基础 +1 · 观测台 +1 · 研究所区 +2' },
  engineer: { name: '工程师', color: '#C88442', seal: '工', sourceHint: '基础 +1 · 工坊 +1 · 发电厂 +2' },
  merchant: { name: '商人', color: '#D4A843', seal: '商', sourceHint: '基础 +1 · 友好商店 +1 · 港口 +2 · 每条商路 +1' },
  general: { name: '将军', color: '#C04F45', seal: '将', sourceHint: '基础 +1 · 训练场 +1 · 道馆区 +2' },
  artist: { name: '艺术家', color: '#9D6BB5', seal: '艺', sourceHint: '基础 +1 · 牧场 +1 · 花园 +2 · 大赛馆 +1' },
};

export const GREAT_PEOPLE_RULES = {
  basePerRound: 1,
  buildingPerRound: 1,
  districtPerRound: 2,
  tradeRouteMerchantPerRound: 1,
  contestHallArtistPerRound: 1,
  offeringBonusPoints: 3,
  maxGeneralUnits: 6,
} as const;

export const GREAT_PEOPLE: readonly GreatPersonDefinition[] = [
  // ---------- Scientist (学者) ----------
  {
    id: 'gp-sci-1', category: 'scientist', order: 0,
    name: '墨竹先生', title: '原野博物学者',
    bio: '踏遍丘陵与密林，用竹简与炭笔为百种荒野生灵写下第一部生态志。',
    cost: 40, motif: 'scroll', accent: '#4A8FA8',
    effectText: '当前研究 +55，储备科研 +15。',
    effect: { research: 55, reserveResearch: 15 },
  },
  {
    id: 'gp-sci-2', category: 'scientist', order: 1,
    name: '青岚', title: '星图观测师',
    bio: '在海崖高塔上校准风向与潮汐星表，并改良了远野采集球具。',
    cost: 70, motif: 'astrolabe', accent: '#3F7FA6',
    effectText: '当前研究 +80，获得精灵球 +2、超级球 +2。',
    effect: { research: 80, pokeBalls: 2, greatBalls: 2 },
  },
  {
    id: 'gp-sci-3', category: 'scientist', order: 2,
    name: '白衡', title: '谱系典藏家',
    bio: '发现属性精华与成长蜕变之间的隐秘规律，令麾下伙伴受益匪浅。',
    cost: 105, motif: 'helix', accent: '#3B6F9C',
    effectText: '当前研究 +110，全部己方宝可梦经验 +25。',
    effect: { research: 110, allUnitsXp: 25 },
  },
  {
    id: 'gp-sci-4', category: 'scientist', order: 3,
    name: '林澈', title: '苍穹院首座',
    bio: '统合天地气象、地貌与生灵之学，留下世代传诵的万象总录。',
    cost: 145, motif: 'observatory', accent: '#2E5F8F',
    effectText: '当前研究 +180，储备科研 +30。',
    effect: { research: 180, reserveResearch: 30 },
  },

  // ---------- Engineer (工程师) ----------
  {
    id: 'gp-eng-1', category: 'engineer', order: 0,
    name: '鲁石', title: '夯土巧匠',
    bio: '以交错石榫筑起坚固城垣与工坊，使边陲小邑亦能抵御风沙与兽潮。',
    cost: 40, motif: 'masonry', accent: '#C67E3F', needsCity: true,
    effectText: '指定城市当前生产 +55，城防回复 +25 HP。',
    effect: { production: 55, cityHeal: 25 },
  },
  {
    id: 'gp-eng-2', category: 'engineer', order: 1,
    name: '墨鸢', title: '水车督造',
    bio: '引溪流驱动水碓与灌溉渠，让工坊轰鸣的同时也让粮仓盈满。',
    cost: 70, motif: 'waterwheel', accent: '#B97135', needsCity: true,
    effectText: '指定城市当前生产 +85，食物库存 +18。',
    effect: { production: 85, food: 18 },
  },
  {
    id: 'gp-eng-3', category: 'engineer', order: 2,
    name: '沈衡', title: '穹顶匠师',
    bio: '首创大跨度石拱与铜瓦殿堂，省工节料且声名远播四方。',
    cost: 105, motif: 'dome', accent: '#A8622E', needsCity: true,
    effectText: '指定城市当前生产 +120，国库 +45 金币。',
    effect: { production: 120, gold: 45 },
  },
  {
    id: 'gp-eng-4', category: 'engineer', order: 3,
    name: '陶钧', title: '万象大匠',
    bio: '执掌奇观与大城营造总图，凡其落笔之处必成一代地标。',
    cost: 145, motif: 'monument', accent: '#945326', needsCity: true,
    effectText: '指定城市当前生产 +180，人口 +1。',
    effect: { production: 180, population: 1 },
  },

  // ---------- Merchant (商人) ----------
  {
    id: 'gp-mer-1', category: 'merchant', order: 0,
    name: '沈澄', title: '远航货主',
    bio: '开辟河谷与近岸货栈，将树果、矿石与手艺源源不断送入市集。',
    cost: 40, motif: 'ship', accent: '#CFA13B',
    effectText: '获得 90 金币，全国满意度 +8。',
    effect: { gold: 90, satisfaction: 8 },
  },
  {
    id: 'gp-mer-2', category: 'merchant', order: 1,
    name: '顾铃', title: '商栈东家',
    bio: '立下童叟无欺的度量衡与信票制度，并大量收购精制超级球。',
    cost: 70, motif: 'scales', accent: '#C2922F',
    effectText: '获得 130 金币，超级球 +3。',
    effect: { gold: 130, greatBalls: 3 },
  },
  {
    id: 'gp-mer-3', category: 'merchant', order: 2,
    name: '陆帆', title: '海贸行首',
    bio: '令各城商队互通有无，富足的市井让边远城邦也心向总部。',
    cost: 105, motif: 'compass', accent: '#B48224',
    effectText: '获得 175 金币，全部己方城市羁绊 +8。',
    effect: { gold: 175, allCitiesBond: 8 },
  },
  {
    id: 'gp-mer-4', category: 'merchant', order: 3,
    name: '周璇', title: '万宝大掌柜',
    bio: '汇通海陆商脉，一纸商约便能令百业兴旺、万民欢欣。',
    cost: 145, motif: 'vault', accent: '#9E6E19',
    effectText: '获得 240 金币，全国满意度 +15。',
    effect: { gold: 240, satisfaction: 15 },
  },

  // ---------- General (将军) ----------
  {
    id: 'gp-gen-1', category: 'general', order: 0,
    name: '霍苍', title: '边防校尉',
    bio: '常年巡行荒野清剿暴走巢穴，练就一套以寡敌众的阵法口诀。',
    cost: 40, motif: 'halberd', accent: '#BE4A40',
    effectText: '至多 6 只宝可梦各 +35 经验并回复 20 HP。',
    effect: { unitXp: 35, unitHeal: 20 },
  },
  {
    id: 'gp-gen-2', category: 'general', order: 1,
    name: '凌霜', title: '铁骑先锋',
    bio: '善用地形与昼夜行军，令前线将士士气大振、城防固若金汤。',
    cost: 70, motif: 'banner', accent: '#AF3D36',
    effectText: '至多 6 只宝可梦各 +55 经验，全部己方城市回复 25 HP。',
    effect: { unitXp: 55, allCitiesHeal: 25 },
  },
  {
    id: 'gp-gen-3', category: 'general', order: 2,
    name: '岳明', title: '镇岳统帅',
    bio: '治军严明而爱护伙伴，经其整训的队伍能以全盛姿态再赴沙场。',
    cost: 105, motif: 'fortress', accent: '#9B332E',
    effectText: '至多 6 只宝可梦各 +80 经验并恢复至满 HP。',
    effect: { unitXp: 80, unitFullHeal: true },
  },
  {
    id: 'gp-gen-4', category: 'general', order: 3,
    name: '祁烈', title: '破阵军神',
    bio: '百战不殆的传奇统帅，所到之处群雄屏息、战利丰盈。',
    cost: 145, motif: 'crown', accent: '#862724',
    effectText: '至多 6 只宝可梦各 +115 经验、恢复满 HP，且国库 +80 金币。',
    effect: { unitXp: 115, unitFullHeal: true, gold: 80 },
  },

  // ---------- Artist (艺术家) ----------
  {
    id: 'gp-art-1', category: 'artist', order: 0,
    name: '苏砚', title: '青绿绘师',
    bio: '以矿物颜料勾勒山川百态，让城邦长卷成为人人传赏的瑰宝。',
    cost: 40, motif: 'brush', accent: '#9A67B0', needsCity: true,
    effectText: '指定城市食物 +55，全国满意度 +10。',
    effect: { food: 55, satisfaction: 10 },
  },
  {
    id: 'gp-art-2', category: 'artist', order: 1,
    name: '柳笛', title: '巡演乐师',
    bio: '携宝可梦巡演诸城，悠扬竹笛声令华丽大赛座无虚席。',
    cost: 70, motif: 'flute', accent: '#8B59A3', needsCity: true,
    effectText: '指定城市食物 +75，华丽大赛人气 +18。',
    effect: { food: 75, contestAppeal: 18 },
  },
  {
    id: 'gp-art-3', category: 'artist', order: 2,
    name: '秦绣', title: '织锦名家',
    bio: '将四季花叶与宝可梦纹样织入锦缎，吸引四方游人定居乐业。',
    cost: 105, motif: 'loom', accent: '#7B4A94', needsCity: true,
    effectText: '指定城市人口 +1、食物 +40，全国满意度 +12。',
    effect: { population: 1, food: 40, satisfaction: 12 },
  },
  {
    id: 'gp-art-4', category: 'artist', order: 3,
    name: '温舒', title: '沧溟词宗',
    bio: '一篇长歌传诵山海，令城邦人口云集、万众归心。',
    cost: 145, motif: 'poem', accent: '#693B82', needsCity: true,
    effectText: '指定城市人口 +2，华丽大赛人气 +35，全部己方城市羁绊 +10。',
    effect: { population: 2, contestAppeal: 35, allCitiesBond: 10 },
  },
] as const;

export type GreatPersonId = (typeof GREAT_PEOPLE)[number]['id'];

export const GREAT_PEOPLE_BY_ID: Readonly<Record<string, GreatPersonDefinition>> = Object.fromEntries(
  GREAT_PEOPLE.map(person => [person.id, person]),
);

export const GREAT_PEOPLE_BY_CATEGORY: Record<GreatPersonCategory, readonly GreatPersonDefinition[]> = {
  scientist: GREAT_PEOPLE.filter(p => p.category === 'scientist').sort((a, b) => a.order - b.order),
  engineer: GREAT_PEOPLE.filter(p => p.category === 'engineer').sort((a, b) => a.order - b.order),
  merchant: GREAT_PEOPLE.filter(p => p.category === 'merchant').sort((a, b) => a.order - b.order),
  general: GREAT_PEOPLE.filter(p => p.category === 'general').sort((a, b) => a.order - b.order),
  artist: GREAT_PEOPLE.filter(p => p.category === 'artist').sort((a, b) => a.order - b.order),
};

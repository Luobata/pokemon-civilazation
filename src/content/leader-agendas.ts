// docs/design/art-gameplay-next.md phase 3: public leader agendas (v28 only).
// Each of the 9 leaders holds a clear, thematic public agenda; satisfying or violating it nudges their grievance toward you.
import type { LeaderId } from './leaders.ts';

export type AgendaStanding = 'satisfied' | 'neutral' | 'violated';

export type LeaderAgenda = {
  id: LeaderId;
  name: string;
  summary: string;
  likes: string;
  dislikes: string;
};

export const AGENDA_RULES = {
  /** Agendas start affecting grievances from this round, every `intervalRounds` rounds. */
  startRound: 10,
  intervalRounds: 5,
  /** Small grievance delta: +3 when violated, -3 when satisfied (no balance churn). */
  violatedGrievance: 3,
  satisfiedRelief: 3,
} as const;

export const LEADER_AGENDAS: Record<LeaderId, LeaderAgenda> = {
  oak: {
    id: 'oak', name: '原野博物',
    summary: '看重图鉴记录与野外探索的广度。',
    likes: '图鉴记录较多（达到 5 种或以上）。',
    dislikes: '第 15 轮以后图鉴仍不足 3 种。',
  },
  lance: {
    id: 'lance', name: '龙翼精锐',
    summary: '敬重拥有强大战斗阵容或龙／飞行系主力的对手。',
    likes: '拥有龙／飞行系宝可梦，或战备宝可梦达到 4 只。',
    dislikes: '第 15 轮以后战备宝可梦不足 2 只。',
  },
  jenny: {
    id: 'jenny', name: '和平守序',
    summary: '维护各文明间的和平秩序，反感无端挑起战端。',
    likes: '处于和平状态且各文明对你的总不满很低。',
    dislikes: '正在进行战争，或对他人累积了较高不满值。',
  },
  joy: {
    id: 'joy', name: '仁心兴邦',
    summary: '欣赏民众安乐、城市兴旺的仁政文明。',
    likes: '文明满意度达到 60 以上，或拥有繁荣大城。',
    dislikes: '文明满意度跌破 40，民心不稳。',
  },
  brock: {
    id: 'brock', name: '筑城拓土',
    summary: '赞赏脚踏实地兴建改良与设施区的实干者。',
    likes: '领土内建成的改良与设施区合计达到 4 处。',
    dislikes: '第 15 轮以后改良与设施区合计仍不足 2 处。',
  },
  misty: {
    id: 'misty', name: '碧海扬帆',
    summary: '偏爱开拓海湾、善用水系宝可梦与渔港设施的文明。',
    likes: '拥有渔场／珍珠贝场／港口，或水系宝可梦达到 2 只。',
    dislikes: '第 20 轮以后既无水域设施也无水系宝可梦。',
  },
  steven: {
    id: 'steven', name: '奇石珍藏',
    summary: '钟情矿藏开发与宝可梦的进化蜕变。',
    likes: '拥有已进化的宝可梦，或建成矿坑／进化石矿场达到 2 处。',
    dislikes: '第 20 轮以后既未培养进化体也无矿业设施。',
  },
  jasmine: {
    id: 'jasmine', name: '海贸通途',
    summary: '推崇通商互利与充裕稳健的国库。',
    likes: '已开通商路或贸易协定，或国库金币达到 150。',
    dislikes: '第 20 轮以后没有商路且国库低于 40 金币。',
  },
  giovanni: {
    id: 'giovanni', name: '弱肉强食',
    summary: '只尊重不断扩张版图、扩充捕捉收藏的强者。',
    likes: '掌控至少 3 座城市，或成功捕捉过 4 种以上宝可梦。',
    dislikes: '第 20 轮以后仍只有 1 座孤城。',
  },
};

export const STANDING_LABELS: Record<AgendaStanding, string> = {
  satisfied: '欣赏',
  neutral: '中立',
  violated: '不满',
};

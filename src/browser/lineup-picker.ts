// Gameplay v26 P1 UI (docs/design/depth-v26.md §2.3, §2.5): the lineup picker for relay battles — gym, guardian, Elite Four and conference.
// Pick who goes and in which order (click a Pokémon to add or remove it, ↑ ↓ or [ ] to move it, or drag the rows), read the matchup grid
// (each pair: your best multiplier on them, theirs on you, who strikes first) and the estimated win percent (16 fixed estimate seeds), or
// ask for the suggested lineup (the AI's own chooseLineup on the same view). PlayerView only; the command goes through the normal path.
// The grid is the shared matchup-grid.ts in its relay rule; the result's replay opens from its notification (battle-replay.ts).
import { GYM_LEADERS, STAGE_NAMES } from '../content/gym-circuit.ts';
import { CLASS_NAMES } from '../content/unit-classes.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { contentForView } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import { chooseLineup } from '../ai/battle-plan.ts';
import { rivalDuelSpec } from '../ai/rival-duel-plan.ts';
import { viewRivalDuelBlocker } from '../core/rival-duels.ts';
import type { RivalDuelStake } from '../core/rival-duels.ts';
import { RIVAL_RULES_V24 } from '../content/rivals.ts';
import { depth26Tuning } from '../content/depth-v26.ts';
import { viewEliteFourBlocker, viewGymBlocker } from '../core/gym-circuit.ts';
import { viewAtPeaceWithAll } from '../core/civilization-model.ts';
import { hexDistance } from '../core/hex.ts';
import type { Command, PlayerView } from '../core/model.ts';
import { bestAttack } from '../core/team-battle.ts';
import type { RelayFighter } from '../core/team-battle.ts';
import { estimateLineup, lineupFighters, viewChampionshipSpec, viewEliteFourSpec, viewGuardianSpec, viewGymSpec } from '../core/team-battle-views.ts';
import type { LineupSpec } from '../core/team-battle-views.ts';
import { pokemonPortrait } from './sprites.ts';
import { statChip, typeBadge, uiIcon } from './ui-icons.ts';
import { gymBlockerText, gymTitle } from './gym-panel.ts';
import { matchupGridMarkup } from './matchup-grid.ts';
import { trainerChip, trainerDisplayName, trainerPortrait, viewLeagueTrainer, viewNemesis } from './trainer-card.ts';
import type { LeagueTrainer } from '../core/league-roster.ts';

export type PickerKind = 'gym' | 'guardian' | 'elite' | 'championship' | 'rival';
/** `key`: the gym id or the sanctuary id (unused for the Elite Four and the conference). */
export type PickerTarget = { kind: PickerKind; key: string };
export type WinRateTier = { label: '占优' | '均势' | '劣势'; tone: 'favored' | 'even' | 'unfavored'; percent: number };
const esc = (value: unknown) => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** W5 (U3): maps estimated win percent into three readable tiers (≥65% 占优, 35–65% 均势, <35% 劣势). */
export function winRateTier(percent: number): WinRateTier {
  if (percent >= 65) return { label: '占优', tone: 'favored', percent };
  if (percent >= 35) return { label: '均势', tone: 'even', percent };
  return { label: '劣势', tone: 'unfavored', percent };
}

const previewTierCache = new WeakMap<PlayerView, Map<string, WinRateTier | null>>();

/**
 * W5 (U3): same-source win-rate tier for pre-picker summary cards.
 * Uses the exact `pickerSpec` + `initialOrder` + `lineupFighters` + `estimateLineup` pipeline; returns null when
 * no public opponent lineup or minimum valid team is available (never infers hidden opponents).
 */
export function previewWinRateTier(
  view: PlayerView,
  target: PickerTarget,
  content: Content = contentForView(view),
  explicitOrder?: readonly number[],
): WinRateTier | null {
  const cacheKey = `${target.kind}:${target.key}:${explicitOrder ? explicitOrder.join(',') : ''}`;
  let byView = previewTierCache.get(view);
  if (!byView) { byView = new Map(); previewTierCache.set(view, byView); }
  if (byView.has(cacheKey)) return byView.get(cacheKey)!;
  const spec = pickerSpec(view, target, content);
  if (!spec || !spec.opponents.length) { byView.set(cacheKey, null); return null; }
  const ids = explicitOrder ? [...explicitOrder] : initialOrder(view, target, spec);
  if (ids.length < spec.size.min) { byView.set(cacheKey, null); return null; }
  const lineup = lineupFighters(view, ids, content);
  if (lineup.length < spec.size.min) { byView.set(cacheKey, null); return null; }
  const tier = winRateTier(estimateLineup(spec, lineup));
  byView.set(cacheKey, tier);
  return tier;
}

export function pickerSpec(view: PlayerView, target: PickerTarget, content: Content = contentForView(view)): LineupSpec | null {
  return target.kind === 'gym' ? viewGymSpec(view, Number(target.key), content) : target.kind === 'guardian' ? viewGuardianSpec(view, target.key, content)
    : target.kind === 'elite' ? viewEliteFourSpec(view, content) : target.kind === 'rival' ? rivalDuelSpec(view, content) : viewChampionshipSpec(view, content);
}
/** v27 ⑥: the roster trainer behind each conference opponent tab (null for rivals and before v27). */
function opponentTrainers(view: PlayerView, target: PickerTarget): (LeagueTrainer | null)[] {
  if (target.kind !== 'championship') return [];
  return (view.expansion?.civilization?.championship.lineup ?? []).map(npc => viewLeagueTrainer(view, npc.entrantId));
}
/** v27 ⑥: the conference tab that opens first — the viewer's nemesis when it comes to this season (§7.1 “listed first”). */
function firstOpponent(view: PlayerView, target: PickerTarget): number {
  const nemesis = viewNemesis(view);
  return Math.max(0, nemesis ? opponentTrainers(view, target).findIndex(trainer => trainer?.id === nemesis.id) : 0);
}
export function pickerAction(target: PickerTarget, unitIds: number[], stake: RivalDuelStake = 'serious'): Command['action'] {
  if (target.kind === 'rival') return { type: 'ChallengeRival', unitIds, stake };
  return target.kind === 'gym' ? { type: 'ChallengeGym', gymId: Number(target.key), unitIds } : target.kind === 'guardian' ? { type: 'ChallengeGuardian', siteId: target.key, unitIds }
    : target.kind === 'elite' ? { type: 'ChallengeEliteFour', unitIds } : { type: 'RegisterChampionshipTeam', unitIds };
}
/** Why this lineup cannot be sent now (null = the authority accepts it), from the view only. */
export function pickerBlocker(view: PlayerView, target: PickerTarget, unitIds: readonly number[], spec: LineupSpec): string | null {
  if (view.outcome || view.activePlayerId !== view.playerId) return '现在不是你的回合。';
  if (unitIds.length < spec.size.min || unitIds.length > spec.size.max) return spec.size.min === spec.size.max ? `要正好带 ${spec.size.min} 只宝可梦。` : `要带 ${spec.size.min}–${spec.size.max} 只宝可梦。`;
  if (target.kind === 'gym') { const reason = viewGymBlocker(view, Number(target.key), unitIds); return reason ? gymBlockerText(reason, view) : null; }
  if (target.kind === 'elite') { const reason = viewEliteFourBlocker(view, unitIds); return reason ? gymBlockerText(reason) : null; }
  if (target.kind === 'rival') { const reason = viewRivalDuelBlocker(view, unitIds); return reason ? DUEL_BLOCKERS[reason] ?? '现在不能对决。' : null; }
  if (target.kind === 'guardian') {
    const site = view.expansion?.civilization.sanctuaries.find(item => item.id === target.key);
    if (!site || site.ownerId !== view.playerId || site.guardianDefeated) return '先建立这座圣所。';
    if (!unitIds.every(id => spec.candidates.includes(id))) return '队伍里的宝可梦都要有行动，并在圣所 2 格内。';
    return unitIds.some(id => spec.onSite.includes(id)) ? null : '至少一只宝可梦要站在圣所上。';
  }
  return viewAtPeaceWithAll(view) ? null : '交战中不能报名联盟大会。';
}
const title = (view: PlayerView, target: PickerTarget) => {
  if (target.kind === 'gym') { const gym = view.expansion?.gymCircuit?.gyms.find(item => item.id === Number(target.key)); return gym ? `道馆挑战 · ${gymTitle(gym)}` : '道馆挑战'; }
  if (target.kind === 'guardian') return `圣所守卫 · ${view.expansion?.civilization.sanctuaries.find(item => item.id === target.key)?.name ?? ''}`;
  if (target.kind === 'rival') return `劲敌对决 · ${view.expansion?.rivals?.name ?? ''}（第 ${view.expansion?.rivals?.encounter ?? 1} 次登场）`;
  return target.kind === 'elite' ? '四天王与冠军（连战 5 场，场间恢复一半损失的 HP）' : '联盟大会报名（6 只，按顺序出场）';
};
const DUEL_BLOCKERS: Record<string, string> = {
  'rival-unavailable': '劲敌这次登场的宝可梦要全部在视野里。', 'duel-cooldown': '每轮只能对决一次。', 'invalid-team': '要带与在场劲敌同样多的宝可梦。',
  'unit-unavailable': '队伍里的宝可梦都要有行动。', 'unit-not-local': '都要在劲敌宝可梦 2 格内、至少一只与它相邻；或者劲敌到了你的城旁，全队在这座城 2 格内（在城门口应战）。',
  'not-your-turn': '现在不是你的回合。', 'rival-duels-unavailable': '本局没有劲敌对决。',
};
/** The stake row and what each outcome pays (§3.1), from the viewer's own ledger. */
export function stakeMarkup(view: PlayerView, stake: RivalDuelStake, estimate: number | null): string {
  const rivals = view.expansion?.rivals, visit = Math.max(0, (rivals?.encounter ?? 1) - 1), reward = RIVAL_RULES_V24.rewards[visit] as { gold: number; pokeBalls?: number; research?: number; xp?: number };
  const tuning = depth26Tuning(contentForView(view)), half = (value = 0) => Math.round(value * tuning.sparRewardPercent / 100);
  const prize = Math.max(0, Math.min(Math.floor(view.economy.player.gold * tuning.prizePercent / 100), tuning.prizePerVisit * (visit + 1)));
  const full = `金币 ${reward.gold}${reward.pokeBalls ? `、精灵球 ${reward.pokeBalls}` : ''}${reward.research ? `、科研 ${reward.research}` : ''}${reward.xp ? `、参战经验 ${reward.xp}` : ''}`;
  const spar = rivals?.sparRewarded ? '这次登场的切磋奖励已领过' : `金币 ${half(reward.gold)}${reward.pokeBalls ? `、精灵球 ${half(reward.pokeBalls)}` : ''}${reward.research ? `、科研 ${half(reward.research)}` : ''}`;
  return `<p class="lp-stakes" role="radiogroup" aria-label="赌注">`
    + `<button type="button" role="radio" data-stake="spar" aria-checked="${stake === 'spar'}">${uiIcon('handshake', { size: 14 })}切磋</button>`
    + `<button type="button" role="radio" data-stake="serious" aria-checked="${stake === 'serious'}">${uiIcon('swords', { size: 14 })}真剑</button></p>`
    + `<p class="lp-stake-note" id="lineup-stake-note">${stake === 'spar' ? `切磋：赢了得一半奖励（${spar}），劲敌不走；输了只写回 HP。`
      : `真剑：赢了得全额奖励（${full}；劲敌满 HP 时金币 ×1.5${rivals?.streak ? '，连胜 ×1.25' : ''}）和「劲敌之证」时代分 +1，劲敌离场；输了劲敌拿走奖金 ${prize} 金，本次剩余轮里气势 +3。`}</p>`
    // Playtest 2026-11b BA5 / U-d: a serious duel at a low estimate is warned about (the default stake is the friendly one).
    + (stake === 'serious' && estimate !== null && estimate < LOW_ESTIMATE ? `<p class="cp-reason lp-stake-warning" id="lineup-stake-warning" role="alert">${uiIcon('alarm', { size: 14, label: '警告' })}估计胜率只有 ${estimate}%：真剑输了劲敌拿走 ${prize} 金、气势 +3。先切磋试试，或换人再来。</p>` : '');
}
/** Below this estimate a serious duel shows a warning. */
const LOW_ESTIMATE = 20;
const SPEED_NAMES: Record<number, string> = { 4: '快速', 3: '侦察 / 飞行', 2: '远程', 1: '近战 / 水面', 0: '攻城' };
const attackOf = (fighter: RelayFighter) => fighter.attack + fighter.veteran, defenseOf = (fighter: RelayFighter) => fighter.defense + fighter.veteran;
const average = (values: number[]) => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
const multiplier = (value: number) => `×${(value / 100).toFixed(2).replace(/\.?0+$/, '')}`;
/**
 * Playtest 2026-11b U-b: one line on why the estimate is what it is — the strongest attack against the other side's average defence,
 * the type matchups over every pair, the HP totals when far apart, and who strikes first in the opening pair.
 */
export function estimateReason(lineup: readonly RelayFighter[], foes: readonly RelayFighter[]): string {
  if (!lineup.length || !foes.length) return '';
  const theirAttack = Math.max(...foes.map(attackOf)), myDefense = average(lineup.map(defenseOf)), myAttack = Math.max(...lineup.map(attackOf)), theirDefense = average(foes.map(defenseOf));
  const pairs = lineup.flatMap(me => foes.map(foe => [me, foe] as const));
  const mine = average(pairs.map(([me, foe]) => bestAttack(me, foe).effectiveness)), theirs = average(pairs.map(([me, foe]) => bestAttack(foe, me).effectiveness));
  const hp = lineup.reduce((sum, fighter) => sum + fighter.hp, 0), foeHp = foes.reduce((sum, fighter) => sum + fighter.hp, 0);
  return [
    theirAttack > myDefense ? `对手攻 ${theirAttack} > 你防 ${myDefense}` : `你防 ${myDefense} ≥ 对手攻 ${theirAttack}`,
    myAttack > theirDefense ? `你攻 ${myAttack} > 对手防 ${theirDefense}` : `你攻 ${myAttack} ≤ 对手防 ${theirDefense}`,
    mine * 100 > theirs * 115 ? `属性有利（平均 ${multiplier(mine)} 对 ${multiplier(theirs)}）` : theirs * 100 > mine * 115 ? `属性不利（平均 ${multiplier(mine)} 对 ${multiplier(theirs)}）` : '属性持平',
    ...(hp * 4 < foeHp * 3 || foeHp * 4 < hp * 3 ? [`HP ${hp} 对 ${foeHp}`] : []),
    lineup[0].speed > foes[0].speed ? '你的首发先手' : lineup[0].speed < foes[0].speed ? '对手首发先手' : '首发同速',
  ].join('，');
}
/** Why the suggested order (U-b): it won the most of the fixed estimate trials; what its lead does against the first opponent. */
export function suggestReason(lineup: readonly RelayFighter[], foes: readonly RelayFighter[], content: Content, estimate: number | null, before: number | null): string {
  const lead = lineup[0], foe = foes[0];
  if (!lead) return '';
  const name = (fighter: RelayFighter) => content.species[fighter.speciesId]?.name ?? fighter.speciesId;
  const opening = foe ? `首发${name(lead)}对对手首发${name(foe)}：打 ${multiplier(bestAttack(lead, foe).effectiveness)}、挨 ${multiplier(bestAttack(foe, lead).effectiveness)}${lead.speed > foe.speed ? '、先手' : lead.speed < foe.speed ? '、后手' : ''}` : '';
  return `建议理由：在所有可行的人选和顺序里，这一种在固定估算里赢得最多、损失 HP 最少${estimate === null ? '' : `（${before !== null && before !== estimate ? `${before}% → ` : ''}${estimate}%）`}。${opening}${opening ? '。' : ''}`;
}
const stars = (count: number) => count ? `<span class="lp-stars" title="历练 +${count}（攻防）" aria-label="历练 ${count}">${'★'.repeat(count)}</span>` : '';
function fighterChip(fighter: RelayFighter, content: Content, extra = ''): string {
  const species = content.species[fighter.speciesId];
  return `${pokemonPortrait(fighter.speciesId, 32, { className: 'lp-portrait', paintedBox: 40 })}<span class="lp-name"><b>${esc(species?.name ?? fighter.speciesId)}</b>`
    + `<small>${fighter.typeIds.map(type => typeBadge(type, 14)).join('')}${uiIcon(`class:${species?.role ?? 'melee'}`, { size: 14, label: `${CLASS_NAMES[species?.role ?? 'melee']}（先手 ${fighter.speed}）` })}`
    + ` HP ${fighter.hp}/${fighter.maxHp}${stars(fighter.veteran)}</small>`
    // U-b: attack, defence (历练 included) and the speed class, as icon chips (the numbers are their accessible names).
    + `<small class="lp-stats">${statChip('attack', attackOf(fighter), '攻击', 'lp-stat')}${statChip('defense', defenseOf(fighter), '防御', 'lp-stat')}${statChip('move', fighter.speed, `先手（${SPEED_NAMES[fighter.speed] ?? ''}）`, 'lp-stat')}</small></span>${extra}`;
}
const bar = (percent: number) => `<span class="lp-bar" aria-hidden="true">${Array.from({ length: 16 }, (_, index) => `<i class="${index < Math.round(percent * 16 / 100) ? 'on' : ''}"></i>`).join('')}</span>`;

type PickerState = { target: PickerTarget; order: number[]; opponent: number; stake: RivalDuelStake; confirm: (action: Command['action']) => void;
  /** U-b: the reason line of the last suggested order (cleared once the order changes). */ suggested?: { order: string; note: string } };
let state: PickerState | null = null, host: HTMLElement | null = null, lastView: PlayerView | null = null, dragged: number | null = null;

export function lineupPickerMarkup(view: PlayerView, target: PickerTarget, order: readonly number[], opponent = 0, stake: RivalDuelStake = 'spar', suggestion = ''): string | null {
  const content = contentForView(view), spec = pickerSpec(view, target, content);
  if (!spec) return null;
  const all = lineupFighters(view, spec.candidates, content), lineup = lineupFighters(view, order, content);
  const foes = spec.opponents[Math.min(opponent, spec.opponents.length - 1)] ?? [];
  const blocker = pickerBlocker(view, target, order, spec), estimate = lineup.length && spec.opponents.length ? estimateLineup(spec, lineup) : null;
  // Playtest 2026-11b U-e: a 1-Pokémon gym takes only a Pokémon standing on the gym (the one entrant must be on site).
  const siteOnly = target.kind === 'gym' && spec.size.max === 1, offSite = siteOnly ? all.filter(fighter => !spec.onSite.includes(fighter.unitId!)).length : 0;
  const pool = all.filter(fighter => !order.includes(fighter.unitId!) && (!siteOnly || spec.onSite.includes(fighter.unitId!))).map(fighter => `<li><button type="button" class="lp-candidate" data-add="${fighter.unitId}" aria-label="加入队伍：${esc(content.species[fighter.speciesId]?.name)}">${fighterChip(fighter, content, spec.onSite.includes(fighter.unitId!) ? '<small class="lp-site">在场地上</small>' : '')}</button></li>`).join('');
  const rows = lineup.map((fighter, index) => `<li class="lp-row" draggable="true" tabindex="0" data-index="${index}" data-unit="${fighter.unitId}" aria-label="第 ${index + 1} 位：${esc(content.species[fighter.speciesId]?.name)}（[ ] 调整顺序）">`
    + `<span class="lp-slot">${index + 1}</span>${fighterChip(fighter, content)}<span class="lp-moves"><button type="button" data-up="${index}" aria-label="上移" ${index === 0 ? 'disabled' : ''}>↑</button><button type="button" data-down="${index}" aria-label="下移" ${index === lineup.length - 1 ? 'disabled' : ''}>↓</button><button type="button" data-remove="${fighter.unitId}" aria-label="移出队伍">×</button></span></li>`).join('');
  const trainers = opponentTrainers(view, target), nemesis = viewNemesis(view), shown = trainers[Math.min(opponent, spec.opponents.length - 1)] ?? null;
  const tabs = spec.opponents.length > 1 ? `<p class="lp-tabs" role="tablist">${spec.opponents.map((_, index) => {
    const trainer = trainers[index], rival = trainer && trainer.id === nemesis?.id;
    return `<button type="button" role="tab" data-opponent="${index}" aria-selected="${index === opponent}"${rival ? ' class="nemesis" title="你的宿敌"' : ''}>${trainer ? trainerPortrait(trainer, 16) : ''}${esc(spec.names[index] ?? `第 ${index + 1} 队`)}${rival ? uiIcon('rival', { size: 12, label: '宿敌' }) : ''}</button>`;
  }).join('')}</p>` : '';
  // v27 ⑥: the trainer behind the shown team — portrait (hover: profile card), title, theme types, the signature marked with a star.
  const trainerHead = shown ? `<div class="lp-trainer" id="lineup-trainer">${trainerChip(view, shown, 40)}<div><b>${esc(trainerDisplayName(shown))}${shown.id === nemesis?.id ? ' · 宿敌' : ''}</b><small>${typeBadge(shown.primaryType, 14, `主属性：${TYPE_NAMES[shown.primaryType]}`)}${typeBadge(shown.secondaryType, 14, `副属性：${TYPE_NAMES[shown.secondaryType]}`)} ${foes.length} 只 · 招牌最后出场</small></div></div>` : '';
  const ace = shown ? foes.length - 1 : -1;
  const leader = target.kind === 'gym' ? (() => { const gym = view.expansion?.gymCircuit?.gyms.find(item => item.id === Number(target.key)); return gym ? `${GYM_LEADERS[gym.leader].name} · ${TYPE_NAMES[gym.typeId]}属性 · ${foes.length} 只${STAGE_NAMES[content.species[foes[0]?.speciesId]?.stage ?? 1] ?? ''}` : ''; })() : shown ? '' : spec.names[opponent] ?? '';
  const size = spec.size.min === spec.size.max ? `正好 ${spec.size.min} 只` : `${spec.size.min}–${spec.size.max} 只`;
  return `<header><p class="eyebrow">${esc(title(view, target))}</p><button type="button" class="cp-close" id="lineup-close" aria-label="取消（Esc）">×</button></header>
    <p class="lp-rules">单打接力：按顺序一只对一只，倒下由下一只补上；先手看兵种（快速 4 · 侦察 / 飞行 3 · 远程 2 · 近战 / 水面 1 · 攻城 0）；每次出手自动用对当前对手最有效的属性；被对手 ×2 克制而自己打不动时，每方每场自动换一次人。带 ${size}。</p>
    <div class="lp-columns"><section class="lp-pool"><h3>可出战</h3>${siteOnly ? `<p class="lp-site-note" id="lineup-site-note">${uiIcon('badge', { size: 14, label: '道馆' })}馆主只派 1 只：只有<b>站在道馆格上</b>的宝可梦能出战${offSite ? `（2 格内另有 ${offSite} 只，要先走上道馆）` : ''}。</p>` : ''}<ul>${pool || '<li class="lp-empty">没有其他可出战的宝可梦</li>'}</ul></section>
    <section class="lp-lineup"><h3>出场顺序</h3><ol id="lineup-order">${rows || '<li class="lp-empty">点左边的宝可梦加入队伍</li>'}</ol></section>
    <section class="lp-foes"><h3>对手${leader ? ` · ${esc(leader)}` : ''}</h3>${tabs}${trainerHead}<ul>${foes.map((foe, index) => index === ace ? `<li class="ace" data-ace="1">${fighterChip(foe, content, uiIcon('star', { size: 14, label: '招牌宝可梦' }))}</li>` : `<li>${fighterChip(foe, content)}</li>`).join('') || '<li class="lp-empty">对手名单赛前 5 轮公布</li>'}</ul></section></div>
    ${matchupGridMarkup(lineup, foes, '属性克制：你的出场顺序对这支对手', 'lineup-grid', true)}
    <div class="lp-estimate"><b id="lineup-estimate">${estimate === null ? '—' : `${estimate}%`}</b>${estimate === null ? '' : `<span class="lp-tier tier-${winRateTier(estimate).tone}" id="lineup-tier">${winRateTier(estimate).label}</span>${bar(estimate)}`}<small>估计胜率（16 次固定估算，取整到 5%；真实对战的随机在结算时才抽）</small></div>
    ${estimate === null ? '' : `<p class="lp-why" id="lineup-why">${uiIcon('clipboard', { size: 14, label: '胜率原因' })}${esc(estimateReason(lineup, foes))}${spec.opponents.length > 1 ? `<small>（对 ${esc(spec.names[Math.min(opponent, spec.opponents.length - 1)] ?? '这一队')}）</small>` : ''}</p>`}
    ${suggestion ? `<p class="lp-why" id="lineup-suggest-why">${uiIcon('check', { size: 14, label: '建议顺序' })}${esc(suggestion)}</p>` : ''}
    ${target.kind === 'rival' ? stakeMarkup(view, stake, estimate) : ''}
    ${blocker ? `<p class="cp-reason" id="lineup-blocker">${esc(blocker)}</p>` : ''}
    <footer><button type="button" id="lineup-suggest">建议顺序</button><button type="button" class="primary" id="lineup-confirm" ${blocker ? 'disabled' : ''}>${target.kind === 'championship' ? '报名' : target.kind === 'rival' ? '对决' : '挑战'}</button></footer>`;
}
function ensureHost(): HTMLElement {
  if (host?.isConnected) return host;
  host = document.createElement('section');
  host.id = 'lineup-picker'; host.className = 'combat-card lineup-picker'; host.hidden = true;
  host.setAttribute('role', 'dialog'); host.setAttribute('aria-label', '选择出场阵容');
  window.addEventListener('keydown', event => {
    if (!state || host?.hidden !== false) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); closeLineupPicker(); return; }
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('.lp-row');
    if (row && (event.key === '[' || event.key === ']')) { event.preventDefault(); move(Number(row.dataset.index), event.key === '[' ? -1 : 1, true); }
  }, { capture: true });
  document.body.append(host);
  return host;
}
function move(index: number, delta: number, focus = false): void {
  if (!state) return;
  const to = index + delta;
  if (to < 0 || to >= state.order.length) return;
  const order = [...state.order];
  [order[index], order[to]] = [order[to], order[index]];
  state.order = order;
  render();
  if (focus) host?.querySelector<HTMLElement>(`.lp-row[data-index="${to}"]`)?.focus();
}
function render(): void {
  if (!state || !lastView) return;
  const suggestion = state.suggested?.order === state.order.join(',') ? state.suggested.note : '';
  const body = lineupPickerMarkup(lastView, state.target, state.order, state.opponent, state.stake, suggestion), element = ensureHost();
  if (!body) { closeLineupPicker(); return; }
  element.innerHTML = body; element.hidden = false;
  const spec = pickerSpec(lastView, state.target)!;
  element.querySelector('#lineup-close')?.addEventListener('click', closeLineupPicker);
  element.querySelectorAll<HTMLButtonElement>('[data-add]').forEach(button => button.addEventListener('click', () => {
    if (!state || state.order.length >= spec.size.max) return;
    state.order = [...state.order, Number(button.dataset.add)]; render();
  }));
  element.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(button => button.addEventListener('click', () => {
    if (!state) return;
    state.order = state.order.filter(id => id !== Number(button.dataset.remove)); render();
  }));
  element.querySelectorAll<HTMLButtonElement>('[data-up]').forEach(button => button.addEventListener('click', () => move(Number(button.dataset.up), -1)));
  element.querySelectorAll<HTMLButtonElement>('[data-down]').forEach(button => button.addEventListener('click', () => move(Number(button.dataset.down), 1)));
  element.querySelectorAll<HTMLButtonElement>('[data-stake]').forEach(button => button.addEventListener('click', () => { if (state) { state.stake = button.dataset.stake as RivalDuelStake; render(); } }));
  element.querySelectorAll<HTMLButtonElement>('[data-opponent]').forEach(button => button.addEventListener('click', () => { if (state) { state.opponent = Number(button.dataset.opponent); render(); } }));
  element.querySelectorAll<HTMLElement>('.lp-row').forEach(row => {
    row.addEventListener('dragstart', () => { dragged = Number(row.dataset.index); });
    row.addEventListener('dragover', event => event.preventDefault());
    row.addEventListener('drop', event => {
      event.preventDefault();
      if (!state || dragged === null) return;
      const order = [...state.order], [item] = order.splice(dragged, 1);
      order.splice(Number(row.dataset.index), 0, item);
      state.order = order; dragged = null; render();
    });
  });
  element.querySelector('#lineup-suggest')?.addEventListener('click', () => {
    if (!state || !lastView) return;
    const content = contentForView(lastView), choice = chooseLineup(lastView, spec, content, { fullHp: state.target.kind === 'championship' });
    if (!choice) return;
    const estimateOf = (ids: readonly number[]) => { const fighters = lineupFighters(lastView!, ids, content); return fighters.length && spec.opponents.length ? estimateLineup(spec, fighters) : null; };
    const before = state.order.length >= spec.size.min ? estimateOf(state.order) : null;
    const lineup = lineupFighters(lastView, choice.unitIds, content), foes = spec.opponents[Math.min(state.opponent, spec.opponents.length - 1)] ?? [];
    state.order = choice.unitIds;
    state.suggested = { order: choice.unitIds.join(','), note: suggestReason(lineup, foes, content, estimateOf(choice.unitIds), before) };
    render();
  });
  element.querySelector('#lineup-confirm')?.addEventListener('click', () => {
    if (!state) return;
    const action = pickerAction(state.target, state.order, state.stake), confirm = state.confirm;
    closeLineupPicker();
    confirm(action);
  });
}
/** The default lineup: the current registration (conference), else on-site Pokémon first, then the others in id order, up to the size. */
function initialOrder(view: PlayerView, target: PickerTarget, spec: LineupSpec): number[] {
  const registered = target.kind === 'championship' ? view.expansion?.civilization.championship.registration?.unitIds.filter(id => spec.candidates.includes(id)) : undefined;
  if (registered?.length) return registered;
  return [...spec.onSite, ...spec.candidates.filter(id => !spec.onSite.includes(id))].slice(0, spec.size.min);
}
export function openLineupPicker(view: PlayerView, target: PickerTarget, confirm: (action: Command['action']) => void): void {
  const spec = pickerSpec(view, target);
  if (!spec) return;
  lastView = view;
  // U-d / BA5: a duel starts on the friendly stake (切磋); 真剑 is the player's explicit choice.
  state = { target, order: initialOrder(view, target, spec), opponent: firstOpponent(view, target), stake: 'spar', confirm };
  render();
  host?.querySelector<HTMLElement>('#lineup-confirm:not([disabled]), #lineup-suggest')?.focus();
}
/** Re-renders an open picker for a new view (the turn moved on, a unit moved); keeps the chosen order where it still applies. */
export function refreshLineupPicker(view: PlayerView): void {
  if (!state) return;
  lastView = view;
  const spec = pickerSpec(view, state.target);
  if (!spec) { closeLineupPicker(); return; }
  state.order = state.order.filter(id => spec.candidates.includes(id));
  render();
}
export function closeLineupPicker(): void {
  state = null;
  if (host) { host.hidden = true; host.innerHTML = ''; }
}
export const lineupPickerOpen = () => state !== null;
/** Distance helper for callers deciding whether to offer the picker (an own Pokémon within 2 tiles of a site). */
export const nearSite = (view: PlayerView, position: { q: number; r: number }) => view.units.some(unit => unit.ownerId === view.playerId && unit.kind === 'pokemon' && hexDistance(unit.position, position, view.map) <= 2);
/** Conference team size (for labels). */
export const CONFERENCE_SIZE = CIVILIZATION_CONTENT.championship.teamSize;

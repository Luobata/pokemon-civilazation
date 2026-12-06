import { CASUS_BELLI_NAMES, GRIEVANCE_RULES, WEARINESS_RULES, viewCasusBelli } from '../core/grievances.ts';
import type { Command, PlayerView } from '../core/model.ts';
import { LEADER_AGENDAS, STANDING_LABELS } from '../content/leader-agendas.ts';
import { LEADERS } from '../content/leaders.ts';
import { leaderArtPath } from './leader-panel.ts';
import { civFlag, civName } from './civ-names.ts';

type DiplomacyCommand = Extract<Command['action'], { type: 'DeclareWar' | 'MakePeace' | 'RespondPeace' | 'Denounce' }>;
let confirmWar: number | null = null;
let responseOpen = false;
export function hasPendingPeace(view: PlayerView) {
  return view.activePlayerId === view.playerId && view.diplomacy.some(pair => pair.proposal?.recipientId === view.playerId);
}

export function renderDiplomacyPanel(view: PlayerView, busy: boolean,
  issue: (action: DiplomacyCommand) => void): void {
  const root = document.querySelector<HTMLElement>('#diplomacy')!;
  const others = view.civilizations.filter(civilization => civilization.id !== view.playerId && !civilization.eliminated);
  const relation = (id: number) => view.diplomacy.find(pair => (pair.a === view.playerId && pair.b === id) || (pair.b === view.playerId && pair.a === id));
  // v28 §1-E: grievances both ways, denouncements, the cause a declaration would have and war weariness.
  const grievances = view.expansion?.grievances;
  const grievanceRow = (id: number) => {
    if (!grievances) return '';
    const theirs = grievances.againstYou[id], mine = grievances.yours[id];
    const sources = (entry: typeof theirs) => entry ? entry.sources.map(source => `第 ${source.round} 轮 ${source.label} +${source.amount}`).join('；') : '没有';
    const denounced = grievances.denounced.filter(item => (item.actorId === view.playerId && item.targetId === id) || (item.actorId === id && item.targetId === view.playerId))
      .map(item => item.actorId === view.playerId ? `你在第 ${item.round} 轮谴责了对方` : `对方在第 ${item.round} 轮谴责了你`);
    return `<small class="diplomacy-grievance" data-grievance="${id}" title="对你的不满来源：${sources(theirs)}。你的不满来源：${sources(mine)}。">对你的不满 ${theirs?.value ?? 0} · 你的不满 ${mine?.value ?? 0}${denounced.length ? ` · ${denounced.join('；')}` : ''}</small>`;
  };
  const agendaRow = (id: number) => {
    const entry = grievances?.agendas?.[id];
    if (!entry) return '';
    const agenda = LEADER_AGENDAS[entry.agendaId];
    const tip = `${agenda.summary} 偏好：${agenda.likes}；反感：${agenda.dislikes}。当前评估：${entry.reason}。`;
    return `<small class="diplomacy-agenda standing-${entry.standing}" data-agenda="${id}" title="${tip}">议程 · ${agenda.name}（${STANDING_LABELS[entry.standing]}：${entry.reason}）</small>`;
  };
  const warLabel = (id: number) => {
    const cause = viewCasusBelli(view, id);
    return cause === null ? '宣战' : `${CASUS_BELLI_NAMES[cause]}宣战（不满 +${GRIEVANCE_RULES.declare[cause]}）`;
  };
  const denounceButton = (id: number, pair: ReturnType<typeof relation>) => {
    if (!grievances) return '';
    const last = grievances.denounced.find(item => item.actorId === view.playerId && item.targetId === id);
    const ready = pair?.status === 'peace' && (!last || view.round - last.round >= GRIEVANCE_RULES.denounceCooldown);
    return `<button data-denounce="${id}" title="谴责是公开的；满 ${GRIEVANCE_RULES.denounceWait} 轮后对它宣战算正式宣战（不满更少）。对方对你的不满 +${GRIEVANCE_RULES.denounce}。" ${busy || !ready ? 'disabled' : ''}>谴责</button>`;
  };
  const weariness = grievances ? `<p class="diplomacy-weariness" id="war-weariness">厌战 ${grievances.weariness}${grievances.wearinessPenalty ? ` · 满意度每轮 −${grievances.wearinessPenalty}` : ''}（每场战争每轮 +${WEARINESS_RULES.perWar}，单位被击倒 +${WEARINESS_RULES.knockdown}，丢城 +${WEARINESS_RULES.cityLost}，和平时每轮 −${WEARINESS_RULES.peaceRecovery}）</p>` : '';
  root.innerHTML = `<div class="subpanel-head"><strong>外交关系</strong><span>全部公开</span></div>${weariness}<ul class="diplomacy-list">${others.map(civilization => {
    const pair = relation(civilization.id), status = pair?.status === 'war' ? '战争' : '和平';
    const cooldown = pair ? Math.max(0, pair.cooldownUntilRound - view.round) : 0;
    const proposal = pair?.proposal ? pair.proposal.proposerId === view.playerId ? '等待对方回应' : '待你回应' : '';
    const leader = civilization.leaderId === undefined ? null : LEADERS[civilization.leaderId];
    return `<li><div class="diplomacy-civilization">${leader ? `<img class="diplomacy-leader-art" src="${leaderArtPath(leader.id)}" width="44" height="44" alt="${leader.name}像素头像">` : ''}<div class="diplomacy-identity"><strong class="diplomacy-name">${civFlag(view, civilization.id)}${civName(view, civilization.id)}</strong><small class="diplomacy-seat">文明 ${civilization.id + 1}</small><span class="diplomacy-status">${status}</span>${leader ? `<span class="diplomacy-leader-ability">技能 · ${leader.ability}</span><small class="diplomacy-leader-description">${leader.description}</small>` : ''}${agendaRow(civilization.id)}<small>${cooldown ? `冷却剩余 ${cooldown} 轮` : '无冷却'}${proposal ? ` · ${proposal}` : ''}</small>${grievanceRow(civilization.id)}</div></div><span class="diplomacy-actions">${denounceButton(civilization.id, pair)}<button data-war="${civilization.id}" ${busy || pair?.status !== 'peace' ? 'disabled' : ''}>${warLabel(civilization.id)}</button><button data-peace="${civilization.id}" ${busy || pair?.status !== 'war' || pair.proposal ? 'disabled' : ''}>停战</button></span></li>`;
  }).join('')}</ul>`;
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-war]')) button.addEventListener('click', () => {
    confirmWar = Number(button.dataset.war);
    const dialog = document.querySelector<HTMLDialogElement>('#war-confirm')!;
    dialog.querySelector('#war-target')!.textContent = civName(view, confirmWar);
    dialog.showModal();
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-denounce]')) button.addEventListener('click', () => issue({ type: 'Denounce', targetPlayerId: Number(button.dataset.denounce) }));
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-peace]')) button.addEventListener('click', () => issue({ type: 'MakePeace', targetPlayerId: Number(button.dataset.peace) }));
  const warDialog = document.querySelector<HTMLDialogElement>('#war-confirm')!;
  warDialog.querySelector<HTMLButtonElement>('#confirm-war')!.onclick = () => { if (confirmWar !== null) issue({ type: 'DeclareWar', targetPlayerId: confirmWar }); confirmWar = null; warDialog.close(); };
  warDialog.querySelector<HTMLButtonElement>('#cancel-war')!.onclick = () => { confirmWar = null; warDialog.close(); };

  const pending = view.diplomacy.find(pair => pair.proposal?.recipientId === view.playerId);
  const response = document.querySelector<HTMLDialogElement>('#peace-response')!;
  response.oncancel = event => event.preventDefault();
  if (pending && view.activePlayerId === view.playerId) {
    const proposer = pending.proposal!.proposerId;
    response.querySelector('#peace-proposer')!.textContent = civName(view, proposer);
    response.querySelector<HTMLButtonElement>('#accept-peace')!.onclick = () => { response.close(); responseOpen = false; issue({ type: 'RespondPeace', targetPlayerId: proposer, accept: true }); };
    response.querySelector<HTMLButtonElement>('#reject-peace')!.onclick = () => { response.close(); responseOpen = false; issue({ type: 'RespondPeace', targetPlayerId: proposer, accept: false }); };
    if (!responseOpen && !response.open) { response.showModal(); responseOpen = true; }
  } else {
    if (response.open) response.close();
    responseOpen = false;
  }
}

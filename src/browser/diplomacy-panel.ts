import { CASUS_BELLI_NAMES, GRIEVANCE_RULES, WEARINESS_RULES, viewCasusBelli } from '../core/grievances.ts';
import type { CallToArmsRequest } from '../core/civilization-model.ts';
import type { Command, PlayerView } from '../core/model.ts';
import { LEADER_AGENDAS, STANDING_LABELS } from '../content/leader-agendas.ts';
import { LEADERS } from '../content/leaders.ts';
import { DIPLOMACY_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { policyEffects } from '../core/policies.ts';
import { contentForView, unitDefinition } from '../content/units.ts';
import { leaderArtPath } from './leader-panel.ts';
import { civFlag, civName } from './civ-names.ts';
import { escapeHtml } from './city-names.ts';

type DiplomacyCommand = Extract<Command['action'], { type: 'DeclareWar' | 'MakePeace' | 'RespondPeace' | 'Denounce' | 'RespondCallToArms' }>;
let confirmWar: number | null = null;
let responseOpen = false;
let lastSessionKey = '';
const deferredCallKeys = new Set<string>();

export function hasPendingPeace(view: PlayerView) {
  return view.activePlayerId === view.playerId && view.diplomacy.some(pair => pair.proposal?.recipientId === view.playerId);
}

export function pendingCallToArms(view: PlayerView): CallToArmsRequest[] {
  if (!isV30(view) || view.activePlayerId !== view.playerId) return [];
  return (view.expansion?.civilization.callToArms ?? []).filter(req => req.allyId === view.playerId);
}

export function reopenCallToArmsDialog(): void {
  deferredCallKeys.clear();
}

/** Projects next-round treasury after an optional immediate gold delta (matching core `resolveEconomy`). */
export function projectedNextRoundGold(view: PlayerView, goldDeltaNow = 0): number {
  const content = contentForView(view);
  const activeCities = view.economy.cities.filter(city => city.capturedAtRound !== view.round);
  const income = activeCities.reduce((sum, city) => sum + city.yields.gold, 0);
  const rawUpkeep = [...view.units, ...view.recoveringUnits]
    .filter(unit => unit.ownerId === view.playerId)
    .reduce((sum, unit) => sum + unitDefinition(unit, content).upkeep, 0);
  const policyReduction = policyEffects(view.economy.player, view.expansion?.policies?.slotted, view.expansion?.policies?.government ?? null).upkeepReduction * activeCities.length;
  const upkeep = Math.max(0, rawUpkeep - policyReduction);
  return view.economy.player.gold + goldDeltaNow + income - upkeep;
}

function ensureDialog(id: string, markup: string): HTMLDialogElement {
  let dialog = document.querySelector<HTMLDialogElement>(`#${id}`);
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = id;
    dialog.innerHTML = markup;
    document.body.append(dialog);
  }
  return dialog;
}

function callKey(round: number, req: CallToArmsRequest): string {
  return `${round}:${req.defenderId}:${req.aggressorId}`;
}

function openReparationsDialog(view: PlayerView, targetId: number, issue: (action: DiplomacyCommand) => void): void {
  const min = DIPLOMACY_V30_TUNING.reparationsMinGold;
  const max = DIPLOMACY_V30_TUNING.reparationsMaxGold;
  const dialog = ensureDialog('peace-reparations-dialog', `
    <h2 id="reparations-title">提议赔款停战</h2>
    <p id="reparations-sub" class="reparations-sub"></p>
    <div class="reparations-form">
      <fieldset class="reparations-dir">
        <legend>赔款方向</legend>
        <label><input type="radio" name="reparations-dir" value="pay" checked>我方付款求和（立即托管）</label>
        <label><input type="radio" name="reparations-dir" value="demand">要求对方赔款（对方接受时支付）</label>
      </fieldset>
      <label class="reparations-amount">赔款金额（${min}–${max} 金）
        <input id="reparations-gold" type="number" min="${min}" max="${max}" step="1" value="50">
      </label>
      <div class="reparations-presets" aria-label="快捷金额">
        ${[10, 50, 100, 150, 300].map(amount => `<button type="button" data-reparations-preset="${amount}">${amount} 金</button>`).join('')}
      </div>
      <p id="reparations-preview" class="reparations-preview" aria-live="polite"></p>
      <p id="reparations-error" class="reparations-error" role="alert" hidden></p>
      <p class="reparations-note">附带赔款的停战固定冷却 ${DIPLOMACY_V30_TUNING.reparationsCooldownRounds} 轮，不受联盟规章减半影响。</p>
    </div>
    <div class="dialog-actions">
      <button type="button" id="cancel-peace-reparations">取消</button>
      <button type="button" id="confirm-peace-reparations" class="primary">发送停战提议</button>
    </div>
  `);
  const title = dialog.querySelector<HTMLElement>('#reparations-title')!;
  const sub = dialog.querySelector<HTMLElement>('#reparations-sub')!;
  const goldInput = dialog.querySelector<HTMLInputElement>('#reparations-gold')!;
  const preview = dialog.querySelector<HTMLElement>('#reparations-preview')!;
  const errorEl = dialog.querySelector<HTMLElement>('#reparations-error')!;
  const confirmBtn = dialog.querySelector<HTMLButtonElement>('#confirm-peace-reparations')!;
  const cancelBtn = dialog.querySelector<HTMLButtonElement>('#cancel-peace-reparations')!;
  const radios = [...dialog.querySelectorAll<HTMLInputElement>('input[name="reparations-dir"]')];

  title.textContent = `提议赔款停战 · ${civName(view, targetId)}`;
  sub.textContent = `当前国库 ${view.economy.player.gold} 金。若我方付款，发送时立即扣款托管，被拒/过期/对方出局时全额退还。`;
  radios.forEach(radio => { radio.checked = radio.value === 'pay'; });
  goldInput.value = String(Math.min(max, Math.max(min, view.economy.player.gold >= 50 ? 50 : min)));

  const currentDir = () => radios.find(radio => radio.checked)?.value === 'demand' ? 'demand' : 'pay';
  const sync = () => {
    const dir = currentDir();
    const raw = goldInput.value.trim();
    const gold = Number(raw);
    const validAmount = raw !== '' && Number.isSafeInteger(gold) && gold >= min && gold <= max;
    if (!validAmount) {
      preview.textContent = '';
      errorEl.textContent = `赔款金额须为 ${min}–${max} 之间的整数。`;
      errorEl.hidden = false;
      confirmBtn.disabled = true;
      return;
    }
    if (dir === 'pay') {
      const afterEscrow = view.economy.player.gold - gold;
      const nextRound = projectedNextRoundGold(view, -gold);
      preview.textContent = `托管后国库剩 ${afterEscrow} 金，预计下轮金币 ${nextRound}。`;
      if (gold > view.economy.player.gold) {
        errorEl.textContent = `国库金币不足（当前 ${view.economy.player.gold} 金，需要 ${gold} 金）。`;
        errorEl.hidden = false;
        confirmBtn.disabled = true;
      } else {
        errorEl.hidden = true;
        confirmBtn.disabled = false;
      }
    } else {
      preview.textContent = `要求 ${civName(view, targetId)} 接受停战时支付 ${gold} 金（当前国库 ${view.economy.player.gold} 金）。`;
      errorEl.hidden = true;
      confirmBtn.disabled = false;
    }
  };
  for (const radio of radios) radio.onchange = sync;
  goldInput.oninput = sync;
  for (const preset of dialog.querySelectorAll<HTMLButtonElement>('[data-reparations-preset]')) {
    preset.onclick = () => { goldInput.value = preset.dataset.reparationsPreset!; sync(); };
  }
  cancelBtn.onclick = () => dialog.close();
  confirmBtn.onclick = () => {
    sync();
    if (confirmBtn.disabled) return;
    const gold = Number(goldInput.value.trim());
    const payerId = currentDir() === 'pay' ? view.playerId : targetId;
    dialog.close();
    issue({ type: 'MakePeace', targetPlayerId: targetId, reparations: { payerId, gold } });
  };
  sync();
  if (!dialog.open) dialog.showModal();
}

function renderCallToArmsDialog(view: PlayerView, req: CallToArmsRequest, issue: (action: DiplomacyCommand) => void): void {
  const dialog = ensureDialog('call-to-arms-dialog', `
    <h2>同盟协防请求</h2>
    <p id="cta-summary"></p>
    <p id="cta-triangle" class="cta-triangle" hidden></p>
    <ul class="cta-consequences">
      <li id="cta-join-note"></li>
      <li id="cta-refuse-note"></li>
    </ul>
    <div class="dialog-actions cta-actions">
      <button type="button" id="cta-defer">稍后查看地图</button>
      <button type="button" id="cta-refuse">拒绝协防</button>
      <button type="button" id="cta-join" class="danger">参战协防</button>
    </div>
  `);
  const defenderName = civName(view, req.defenderId);
  const aggressorName = civName(view, req.aggressorId);
  const alliedToAggressor = (view.expansion?.civilization.relations ?? []).some(
    rel => rel.targetPlayerId === req.aggressorId && rel.allianceSinceRound !== null,
  );
  dialog.querySelector<HTMLElement>('#cta-summary')!.textContent = `盟友 ${defenderName} 遭到 ${aggressorName} 宣战，向你发出协防请求。`;
  const triangle = dialog.querySelector<HTMLElement>('#cta-triangle')!;
  triangle.hidden = !alliedToAggressor;
  if (alliedToAggressor) {
    triangle.textContent = `三角同盟提示：你同时与 ${aggressorName} 结盟；选择参战将先无罚金解除与对方的同盟（不扣金币、无背盟冷却），再进入战争。`;
  }
  dialog.querySelector<HTMLElement>('#cta-join-note')!.innerHTML =
    `<strong>参战协防</strong>：立即对 ${escapeHtml(aggressorName)} 宣战；与 ${escapeHtml(defenderName)} 信任 <b>+${DIPLOMACY_V30_TUNING.callToArmsJoinTrust}</b>；<strong>参战后本届大会不能报名</strong>。`;
  dialog.querySelector<HTMLElement>('#cta-refuse-note')!.innerHTML =
    `<strong>拒绝协防</strong>：解除与 ${escapeHtml(defenderName)} 的同盟，信任 <b>−${Math.abs(DIPLOMACY_V30_TUNING.callToArmsRefuseTrust)}</b>，<b>${DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds} 轮内不能重新结盟</b>（不扣金币）。本回合结束前未回应将自动视为拒绝。`;

  const key = callKey(view.round, req);
  dialog.oncancel = () => { deferredCallKeys.add(key); };
  dialog.querySelector<HTMLButtonElement>('#cta-defer')!.onclick = () => {
    deferredCallKeys.add(key);
    dialog.close();
  };
  dialog.querySelector<HTMLButtonElement>('#cta-refuse')!.onclick = () => {
    deferredCallKeys.delete(key);
    dialog.close();
    issue({ type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: false });
  };
  dialog.querySelector<HTMLButtonElement>('#cta-join')!.onclick = () => {
    deferredCallKeys.delete(key);
    dialog.close();
    issue({ type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: true });
  };
  if (!dialog.open) dialog.showModal();
}

export function renderDiplomacyPanel(view: PlayerView, busy: boolean,
  issue: (action: DiplomacyCommand) => void): void {
  const sessionKey = `${view.seed}:${view.playerId}:${view.round}`;
  if (sessionKey !== lastSessionKey) {
    lastSessionKey = sessionKey;
    deferredCallKeys.clear();
  }
  const v30 = isV30(view);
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
  const pendingCalls = pendingCallToArms(view);
  const callToArmsBanner = pendingCalls.length ? `<div class="call-to-arms-banner" id="call-to-arms-list">${pendingCalls.map((req, index) => `
    <div class="call-to-arms-card" data-cta-index="${index}">
      <div class="call-to-arms-copy">
        <strong>同盟协防请求：${escapeHtml(civName(view, req.defenderId))} 遭 ${escapeHtml(civName(view, req.aggressorId))} 宣战</strong>
        <small>参战：宣战并信任 +${DIPLOMACY_V30_TUNING.callToArmsJoinTrust}，但本届大会不能报名；拒绝：解除同盟、信任 −${Math.abs(DIPLOMACY_V30_TUNING.callToArmsRefuseTrust)}、${DIPLOMACY_V30_TUNING.callToArmsRefuseCooldownRounds} 轮冷却（不扣金币）。</small>
      </div>
      <div class="call-to-arms-actions">
        <button type="button" data-cta-open="${index}" ${busy ? 'disabled' : ''}>详情弹窗</button>
        <button type="button" data-cta-refuse="${index}" ${busy ? 'disabled' : ''}>拒绝协防</button>
        <button type="button" data-cta-join="${index}" class="danger" ${busy ? 'disabled' : ''}>参战协防</button>
      </div>
    </div>`).join('')}</div>` : '';
  const weariness = grievances ? `<p class="diplomacy-weariness" id="war-weariness">厌战 ${grievances.weariness}${grievances.wearinessPenalty ? ` · 满意度每轮 −${grievances.wearinessPenalty}` : ''}（每场战争每轮 +${WEARINESS_RULES.perWar}，单位被击倒 +${WEARINESS_RULES.knockdown}，丢城 +${WEARINESS_RULES.cityLost}，和平时每轮 −${WEARINESS_RULES.peaceRecovery}）</p>` : '';
  root.innerHTML = `<div class="subpanel-head"><strong>外交关系</strong><span>全部公开</span></div>${callToArmsBanner}${weariness}<ul class="diplomacy-list">${others.map(civilization => {
    const pair = relation(civilization.id), status = pair?.status === 'war' ? '战争' : '和平';
    const cooldown = pair ? Math.max(0, pair.cooldownUntilRound - view.round) : 0;
    const rep = pair?.proposal?.reparations;
    const proposal = pair?.proposal
      ? pair.proposal.proposerId === view.playerId
        ? (rep ? (rep.payerId === view.playerId ? `等待对方回应（我方托管 ${rep.gold} 金）` : `等待对方回应（索赔 ${rep.gold} 金）`) : '等待对方回应')
        : (rep ? (rep.payerId === view.playerId ? `待你回应（需支付 ${rep.gold} 金）` : `待你回应（对方支付 ${rep.gold} 金）`) : '待你回应')
      : '';
    const leader = civilization.leaderId === undefined ? null : LEADERS[civilization.leaderId];
    const peaceDisabled = busy || pair?.status !== 'war' || Boolean(pair.proposal);
    const reparationsBtn = v30 ? `<button type="button" data-peace-reparations="${civilization.id}" ${peaceDisabled ? 'disabled' : ''}>赔款停战</button>` : '';
    return `<li><div class="diplomacy-civilization">${leader ? `<img class="diplomacy-leader-art" src="${leaderArtPath(leader.id)}" width="44" height="44" alt="${leader.name}像素头像">` : ''}<div class="diplomacy-identity"><strong class="diplomacy-name">${civFlag(view, civilization.id)}${civName(view, civilization.id)}</strong><small class="diplomacy-seat">文明 ${civilization.id + 1}</small><span class="diplomacy-status">${status}</span>${leader ? `<span class="diplomacy-leader-ability">技能 · ${leader.ability}</span><small class="diplomacy-leader-description">${leader.description}</small>` : ''}${agendaRow(civilization.id)}<small>${cooldown ? `冷却剩余 ${cooldown} 轮` : '无冷却'}${proposal ? ` · ${proposal}` : ''}</small>${grievanceRow(civilization.id)}</div></div><span class="diplomacy-actions">${denounceButton(civilization.id, pair)}<button data-war="${civilization.id}" ${busy || pair?.status !== 'peace' ? 'disabled' : ''}>${warLabel(civilization.id)}</button><button data-peace="${civilization.id}" ${peaceDisabled ? 'disabled' : ''}>停战</button>${reparationsBtn}</span></li>`;
  }).join('')}</ul>`;
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-war]')) button.addEventListener('click', () => {
    confirmWar = Number(button.dataset.war);
    const dialog = document.querySelector<HTMLDialogElement>('#war-confirm')!;
    dialog.querySelector('#war-target')!.textContent = civName(view, confirmWar);
    dialog.showModal();
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-denounce]')) button.addEventListener('click', () => issue({ type: 'Denounce', targetPlayerId: Number(button.dataset.denounce) }));
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-peace]')) button.addEventListener('click', () => issue({ type: 'MakePeace', targetPlayerId: Number(button.dataset.peace) }));
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-peace-reparations]')) button.addEventListener('click', () => {
    openReparationsDialog(view, Number(button.dataset.peaceReparations), issue);
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-cta-open]')) button.addEventListener('click', () => {
    const req = pendingCalls[Number(button.dataset.ctaOpen)];
    if (req) { deferredCallKeys.delete(callKey(view.round, req)); renderCallToArmsDialog(view, req, issue); }
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-cta-join]')) button.addEventListener('click', () => {
    const req = pendingCalls[Number(button.dataset.ctaJoin)];
    if (req) issue({ type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: true });
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-cta-refuse]')) button.addEventListener('click', () => {
    const req = pendingCalls[Number(button.dataset.ctaRefuse)];
    if (req) issue({ type: 'RespondCallToArms', defenderId: req.defenderId, aggressorId: req.aggressorId, join: false });
  });
  const warDialog = document.querySelector<HTMLDialogElement>('#war-confirm')!;
  warDialog.querySelector<HTMLButtonElement>('#confirm-war')!.onclick = () => { if (confirmWar !== null) issue({ type: 'DeclareWar', targetPlayerId: confirmWar }); confirmWar = null; warDialog.close(); };
  warDialog.querySelector<HTMLButtonElement>('#cancel-war')!.onclick = () => { confirmWar = null; warDialog.close(); };

  const pending = view.diplomacy.find(pair => pair.proposal?.recipientId === view.playerId);
  const response = document.querySelector<HTMLDialogElement>('#peace-response')!;
  response.oncancel = event => event.preventDefault();
  let repDetail = response.querySelector<HTMLElement>('#peace-reparations-detail');
  let repReason = response.querySelector<HTMLElement>('#peace-reparations-reason');
  if (!repDetail) {
    repDetail = document.createElement('p');
    repDetail.id = 'peace-reparations-detail';
    repDetail.className = 'peace-reparations-detail';
    repReason = document.createElement('p');
    repReason.id = 'peace-reparations-reason';
    repReason.className = 'reparations-error';
    repReason.setAttribute('role', 'alert');
    const actionsRow = response.querySelector('.dialog-actions')!;
    actionsRow.before(repDetail, repReason);
  }
  const acceptBtn = response.querySelector<HTMLButtonElement>('#accept-peace')!;
  const rejectBtn = response.querySelector<HTMLButtonElement>('#reject-peace')!;
  if (pending && view.activePlayerId === view.playerId) {
    const proposer = pending.proposal!.proposerId;
    const rep = pending.proposal!.reparations;
    response.querySelector('#peace-proposer')!.textContent = civName(view, proposer);
    if (rep) {
      repDetail.hidden = false;
      if (rep.payerId === view.playerId) {
        repDetail.textContent = `附带赔款：需你向 ${civName(view, proposer)} 支付 ${rep.gold} 金（当前国库 ${view.economy.player.gold} 金；停战固定冷却 ${DIPLOMACY_V30_TUNING.reparationsCooldownRounds} 轮）。`;
        const unaffordable = view.economy.player.gold < rep.gold;
        acceptBtn.disabled = unaffordable;
        acceptBtn.title = unaffordable ? `金币不足：需要 ${rep.gold} 金，当前仅有 ${view.economy.player.gold} 金` : '';
        repReason!.hidden = !unaffordable;
        repReason!.textContent = unaffordable ? `无法接受：金币不足（需要 ${rep.gold} 金，当前国库仅 ${view.economy.player.gold} 金）。` : '';
      } else {
        repDetail.textContent = `附带赔款：${civName(view, proposer)} 将向你支付 ${rep.gold} 金（已托管，接受即到账；停战固定冷却 ${DIPLOMACY_V30_TUNING.reparationsCooldownRounds} 轮）。`;
        acceptBtn.disabled = false;
        acceptBtn.title = '';
        repReason!.hidden = true;
        repReason!.textContent = '';
      }
    } else {
      repDetail.hidden = true;
      repDetail.textContent = '';
      repReason!.hidden = true;
      repReason!.textContent = '';
      acceptBtn.disabled = false;
      acceptBtn.title = '';
    }
    acceptBtn.onclick = () => { if (acceptBtn.disabled) return; response.close(); responseOpen = false; issue({ type: 'RespondPeace', targetPlayerId: proposer, accept: true }); };
    rejectBtn.onclick = () => { response.close(); responseOpen = false; issue({ type: 'RespondPeace', targetPlayerId: proposer, accept: false }); };
    if (!responseOpen && !response.open) { response.showModal(); responseOpen = true; }
  } else {
    if (response.open) response.close();
    responseOpen = false;
  }

  const ctaDialog = document.querySelector<HTMLDialogElement>('#call-to-arms-dialog');
  const nextCall = !pending && !busy && view.activePlayerId === view.playerId
    ? pendingCalls.find(req => !deferredCallKeys.has(callKey(view.round, req)))
    : undefined;
  if (nextCall) {
    renderCallToArmsDialog(view, nextCall, issue);
  } else if (ctaDialog?.open) {
    ctaDialog.close();
  }
}

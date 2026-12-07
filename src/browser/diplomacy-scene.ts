// docs/design/art-gameplay-next.md phase 3 (G3): v28 diplomacy meeting scene overlay.
// Shows leader portrait with 3 mood treatments (friendly / cold / angry), original dialogue,
// agenda standing and grievance ledger on first contact, war, denouncement, peace and alliance.
import { DIPLOMACY_DIALOGUE, MOOD_INFO, OCCASION_LABELS, diplomacyMood, pickDiplomacyLine } from '../content/diplomacy-dialogue.ts';
import type { DiplomacyMood, DiplomacyOccasion } from '../content/diplomacy-dialogue.ts';
import { LEADER_AGENDAS, STANDING_LABELS } from '../content/leader-agendas.ts';
import { LEADERS } from '../content/leaders.ts';
import type { LeaderId } from '../content/leaders.ts';
import type { PlayerView, VisibleEvent } from '../core/model.ts';
import { civFlag, civName } from './civ-names.ts';
import { escapeHtml } from './city-names.ts';
import { leaderArtPath } from './leader-panel.ts';

export const DIPLOMACY_SCENE_KEY = 'pokeciv.diplomacyScenes';

export type DiplomacyMeeting = {
  otherId: number;
  leaderId?: LeaderId;
  occasion: DiplomacyOccasion;
  mood: DiplomacyMood;
  initiator: 'you' | 'them' | 'mutual';
  line: string;
  round: number;
  grievanceAgainstYou: number;
  grievanceYours: number;
  agenda?: { name: string; standing: 'satisfied' | 'neutral' | 'violated'; reason: string };
};

export function diplomacyScenesEnabled(): boolean {
  try {
    const raw = localStorage.getItem(DIPLOMACY_SCENE_KEY);
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

export function setDiplomacyScenesEnabled(enabled: boolean): void {
  try { localStorage.setItem(DIPLOMACY_SCENE_KEY, enabled ? 'true' : 'false'); } catch { /* private mode */ }
}

/** Foreign living civilizations currently visible (any visible city or unit) in `view`. */
export function visibleForeignCivIds(view: PlayerView): number[] {
  const seen = new Set<number>();
  for (const unit of view.units) if (unit.ownerId !== null && unit.ownerId !== view.playerId) seen.add(unit.ownerId);
  for (const city of view.cities) if (city.ownerId !== null && city.ownerId !== view.playerId) seen.add(city.ownerId);
  for (const city of Object.values(view.knowledge.lastKnownCities)) if (city.ownerId !== null && city.ownerId !== view.playerId) seen.add(city.ownerId);
  return [...seen].filter(id => {
    const civ = view.civilizations.find(item => item.id === id);
    return civ !== undefined && !civ.eliminated;
  }).sort((a, b) => a - b);
}

/** Foreign living civilizations with prior diplomatic history or explored territory in `view`. */
export function interactedForeignCivIds(view: PlayerView): number[] {
  const me = view.playerId;
  const seen = new Set<number>(visibleForeignCivIds(view));
  for (const pair of view.diplomacy) {
    if (pair.a !== me && pair.b !== me) continue;
    const other = pair.a === me ? pair.b : pair.a;
    if (pair.status === 'war' || pair.changedAtRound > 1 || pair.declaredBy !== null || pair.proposal !== null) {
      seen.add(other);
    }
  }
  const grievances = view.expansion?.grievances;
  if (grievances) {
    for (const [id, entry] of Object.entries(grievances.againstYou)) if (entry.value > 0 || entry.sources.length > 0) seen.add(Number(id));
    for (const [id, entry] of Object.entries(grievances.yours)) if (entry.value > 0 || entry.sources.length > 0) seen.add(Number(id));
    for (const item of grievances.denounced) {
      if (item.actorId === me) seen.add(item.targetId);
      else if (item.targetId === me) seen.add(item.actorId);
    }
  }
  for (const rel of view.expansion?.civilization?.relations ?? []) {
    if (rel.allianceSinceRound !== null || rel.allianceProposal !== null || rel.tradeSinceRound !== null
      || rel.tradeProposal !== null || rel.trust > 0 || rel.betrayedBy.length > 0) {
      seen.add(rel.targetPlayerId);
    }
  }
  for (const tileIndex of view.knowledge.exploredTileIds) {
    const owners = view.territoryOwnerIds[tileIndex];
    if (owners) for (const owner of owners) if (owner !== me) seen.add(owner);
  }
  return [...seen].filter(id => {
    const civ = view.civilizations.find(item => item.id === id);
    return civ !== undefined && !civ.eliminated;
  }).sort((a, b) => a - b);
}

/** All living foreign civilizations already listed in the diplomacy screen (plus visible ones). */
export function knownDiplomacyCivIds(view: PlayerView): number[] {
  const me = view.playerId;
  const seen = new Set<number>(interactedForeignCivIds(view));
  for (const civ of view.civilizations) if (civ.id !== me && !civ.eliminated) seen.add(civ.id);
  for (const pair of view.diplomacy) {
    if (pair.a === me && pair.b !== me) seen.add(pair.b);
    if (pair.b === me && pair.a !== me) seen.add(pair.a);
  }
  return [...seen].filter(id => {
    const civ = view.civilizations.find(item => item.id === id);
    return civ !== undefined && !civ.eliminated;
  }).sort((a, b) => a - b);
}

/** Builds one meeting payload from the viewer's current v28 view. */
export function buildDiplomacyMeeting(view: PlayerView, otherId: number, occasion: DiplomacyOccasion, initiator: DiplomacyMeeting['initiator']): DiplomacyMeeting | null {
  const civ = view.civilizations.find(item => item.id === otherId);
  if (!civ) return null;
  const grievances = view.expansion?.grievances;
  const againstYou = grievances?.againstYou[otherId]?.value ?? 0;
  const yours = grievances?.yours[otherId]?.value ?? 0;
  const agendaEntry = grievances?.agendas?.[otherId];
  const agenda = agendaEntry ? { name: LEADER_AGENDAS[agendaEntry.agendaId].name, standing: agendaEntry.standing, reason: agendaEntry.reason } : undefined;
  const mood = diplomacyMood({ occasion, grievanceAgainstYou: againstYou, agendaStanding: agenda?.standing });
  const seed = view.seed * 31 + view.round * 13 + otherId * 7 + Object.keys(OCCASION_LABELS).indexOf(occasion);
  const line = pickDiplomacyLine(civ.leaderId, occasion, seed);
  return { otherId, leaderId: civ.leaderId, occasion, mood, initiator, line, round: view.round, grievanceAgainstYou: againstYou, grievanceYours: yours, agenda };
}

/** Pure detection of diplomacy meetings triggered by one transition (`before` -> `after` + `events`) in v28. */
export function detectDiplomacyMeetings(
  before: PlayerView,
  after: PlayerView,
  events: readonly VisibleEvent[],
  alreadyMet: ReadonlySet<number>,
): { meetings: DiplomacyMeeting[]; newlyMet: number[] } {
  if (!after.expansion?.grievances) return { meetings: [], newlyMet: [] };
  const me = after.playerId;
  const meetings: DiplomacyMeeting[] = [];
  const emittedPairs = new Set<string>();
  const push = (otherId: number, occasion: DiplomacyOccasion, initiator: DiplomacyMeeting['initiator']) => {
    const key = `${otherId}:${occasion}`;
    if (emittedPairs.has(key)) return;
    emittedPairs.add(key);
    const meeting = buildDiplomacyMeeting(after, otherId, occasion, initiator);
    if (meeting) meetings.push(meeting);
  };

  const newlyMet = visibleForeignCivIds(after).filter(id => !alreadyMet.has(id));
  for (const id of newlyMet) push(id, 'firstMeet', 'them');

  const prevPair = (a: number, b: number) => before.diplomacy.find(item => (item.a === a && item.b === b) || (item.a === b && item.b === a));
  for (const event of events) {
    const p = event.payload;
    if (p.type === 'WarDeclaredWithCause' && (p.playerId === me || p.targetPlayerId === me)) {
      const other = p.playerId === me ? p.targetPlayerId : p.playerId;
      push(other, 'declareWar', p.playerId === me ? 'you' : 'them');
    } else if (p.type === 'DiplomacyChanged') {
      const rel = p.relation;
      if (rel.a !== me && rel.b !== me) continue;
      const other = rel.a === me ? rel.b : rel.a;
      const prev = prevPair(rel.a, rel.b);
      if (rel.status === 'war' && prev?.status === 'peace') {
        push(other, 'declareWar', rel.declaredBy === me ? 'you' : 'them');
      } else if (rel.status === 'peace' && prev?.status === 'war' && !rel.proposal) {
        push(other, 'peace', 'mutual');
      }
    } else if (p.type === 'Denounced' && (p.playerId === me || p.targetPlayerId === me)) {
      const other = p.playerId === me ? p.targetPlayerId : p.playerId;
      push(other, 'denounce', p.playerId === me ? 'you' : 'them');
    } else if (p.type === 'AllianceChanged' && p.status === 'active' && p.playerIds.includes(me)) {
      const other = p.playerIds[0] === me ? p.playerIds[1] : p.playerIds[0];
      push(other, 'alliance', 'mutual');
    }
  }
  return { meetings, newlyMet };
}

export class DiplomacySceneController {
  private readonly met = new Set<number>();
  private queue: DiplomacyMeeting[] = [];
  private active: DiplomacyMeeting | null = null;
  private lastView: PlayerView | null = null;
  private readonly onChange?: () => void;

  constructor(onChange?: () => void) {
    this.onChange = onChange;
  }

  /**
   * Resets met tracking on new game / load / replay so existing visibility or known diplomacy neighbours never spam popups.
   * For loaded/in-progress games (`includeDiplomacyKnown` or `round > 1 || commandSeq > 0`), all civilizations already
   * listed in the diplomacy screen are treated as known so old neighbours never re-trigger "初次会面".
   */
  reset(view: PlayerView, options?: { metCivs?: Iterable<number>; includeDiplomacyKnown?: boolean } | Iterable<number>): void {
    this.met.clear();
    const opts = options && Symbol.iterator in options ? { metCivs: options } : (options ?? {});
    const includeDiplomacyKnown = opts.includeDiplomacyKnown ?? (view.round > 1 || view.commandSeq > 0);
    for (const id of interactedForeignCivIds(view)) this.met.add(id);
    if (includeDiplomacyKnown) {
      for (const id of knownDiplomacyCivIds(view)) this.met.add(id);
    }
    if (opts.metCivs) {
      for (const id of opts.metCivs) if (id !== view.playerId) this.met.add(id);
    }
    this.queue = [];
    this.active = null;
    this.lastView = view;
    this.render();
  }

  /** Read-only snapshot of civilization IDs already considered met. */
  metCivIds(): ReadonlySet<number> {
    return this.met;
  }

  /** Evaluates one live turn/action transition and enqueues meetings when enabled in v28. */
  observe(before: PlayerView, after: PlayerView, events: readonly VisibleEvent[]): void {
    this.lastView = after;
    const { meetings, newlyMet } = detectDiplomacyMeetings(before, after, events, this.met);
    for (const id of newlyMet) this.met.add(id);
    for (const meeting of meetings) this.met.add(meeting.otherId);
    if (!meetings.length || !diplomacyScenesEnabled()) return;
    this.queue.push(...meetings);
    if (!this.active) this.advance();
    else this.render();
  }

  /** Directly presents a specific meeting (e.g. preview or test hook). */
  show(view: PlayerView, meeting: DiplomacyMeeting): void {
    this.lastView = view;
    this.active = meeting;
    this.render();
  }

  isOpen(): boolean {
    return this.active !== null;
  }

  dismiss(): void {
    if (!this.active) return;
    this.advance();
  }

  dismissAll(): void {
    this.queue = [];
    this.active = null;
    this.render();
  }

  private advance(): void {
    this.active = this.queue.shift() ?? null;
    this.render();
  }

  private render(): void {
    if (typeof document === 'undefined') return;
    const root = document.querySelector<HTMLElement>('#diplomacy-meeting-root');
    if (!root) return;
    const item = this.active, view = this.lastView;
    if (!item || !view) {
      root.innerHTML = '';
      this.onChange?.();
      return;
    }
    const leader = item.leaderId ? LEADERS[item.leaderId] : null;
    const mood = MOOD_INFO[item.mood];
    const remaining = this.queue.length;
    const actorTag = item.initiator === 'you' ? '由你发起' : item.initiator === 'them' ? '对方来使' : '双方议定';
    const portrait = leader
      ? `<img class="dm-portrait-img" src="${leaderArtPath(leader.id)}" width="160" height="160" alt="${escapeHtml(leader.name)}立绘">`
      : `<div class="dm-portrait-fallback">${civFlag(view, item.otherId, 72)}</div>`;
    const agendaHtml = item.agenda
      ? `<span class="dm-chip dm-agenda standing-${item.agenda.standing}">议程 · ${escapeHtml(item.agenda.name)}（${STANDING_LABELS[item.agenda.standing]}：${escapeHtml(item.agenda.reason)}）</span>`
      : '';
    root.innerHTML = `<div class="dm-overlay mood-${item.mood}" id="diplomacy-meeting" role="dialog" aria-modal="true" aria-labelledby="dm-title" data-occasion="${item.occasion}" data-mood="${item.mood}">
      <div class="dm-backdrop" data-dm-close></div>
      <article class="dm-card">
        <div class="dm-stage">
          <div class="dm-aura" aria-hidden="true"></div>
          <div class="dm-portrait-frame">${portrait}</div>
          <span class="dm-seal" aria-label="神态：${mood.label}" title="${mood.tone}">${mood.seal}</span>
          <span class="dm-mood-pill">${mood.label} · ${mood.tone}</span>
        </div>
        <div class="dm-content">
          <header class="dm-head">
            <p class="dm-eyebrow">${OCCASION_LABELS[item.occasion]} · 第 ${item.round} 轮 · ${actorTag}</p>
            <h2 id="dm-title">${civFlag(view, item.otherId, 20)}<span>${escapeHtml(leader ? leader.name : civName(view, item.otherId))}</span>${leader ? `<small>${escapeHtml(leader.title)} · 文明 ${item.otherId + 1}</small>` : ''}</h2>
          </header>
          <blockquote class="dm-quote">“${escapeHtml(item.line)}”</blockquote>
          <div class="dm-meta">
            ${agendaHtml}
            <span class="dm-chip">对你的不满 <b>${item.grievanceAgainstYou}</b> · 你的不满 <b>${item.grievanceYours}</b></span>
          </div>
          <footer class="dm-actions">
            <small class="dm-hint">可在「菜单」里关闭外交会面场景</small>
            <div class="dm-buttons">
              ${remaining > 0 ? `<button type="button" id="dm-skip-all" class="quiet-button">全部关闭</button>` : ''}
              <button type="button" id="dm-close" class="primary">${remaining > 0 ? `下一位会面（还有 ${remaining}）` : '知晓并退席'}</button>
            </div>
          </footer>
        </div>
      </article>
    </div>`;
    root.querySelector('#dm-close')?.addEventListener('click', () => this.dismiss());
    root.querySelector('#dm-skip-all')?.addEventListener('click', () => this.dismissAll());
    root.querySelector('[data-dm-close]')?.addEventListener('click', () => this.dismiss());
    this.onChange?.();
  }
}

// Sanity export check for tests
export { DIPLOMACY_DIALOGUE };

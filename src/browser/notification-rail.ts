// Civilization-style notification rail (P0-6): a column of round icons at the left edge of the right drawer.
// Hover or focus opens an item's card; clicking the icon or its button does the action; × or right-click dismisses.
// Persistent notifications stay until handled (clicked, their target visited, or resolved elsewhere) or dismissed;
// informational ones fade INFO_MS after the player has control again, so nothing vanishes during AI turns.
import { deficitWarningToast, faithWarningToasts, toastResolved } from './notifications.ts';
import type { Toast, ToastTarget } from './notifications.ts';
import type { PlayerView } from '../core/model.ts';
import { uiIcon } from './ui-icons.ts';
import type { UiIconName } from './ui-icons.ts';

/** Pixel icon for each notification glyph (docs/design/ui-icons/README.md); unknown glyphs stay as text. */
const GLYPH_ICONS: Record<string, UiIconName> = {
  '⚗': 'research', '✦': 'pokedex', '◎': 'clipboard', '🏛': 'building', '▣': 'district', '★': 'star', '⏸': 'turns', '⇄': 'handshake',
  '⚑': 'building', '↑': 'citizen', '↓': 'damaged', '✚': 'medicine', '✔': 'check', '◓': 'pokeBall', '◆': 'badge', '◇': 'gym', '♚': 'trophy',
  '⚔': 'swords', '✕': 'damaged', '✖': 'heart', '☠': 'damaged', '!': 'swords', '…': 'move', '⌃': 'eraScore', '✉': 'handshake', '◷': 'eraScore',
  '✧': 'wonder', '♛': 'wonder', '☀': 'faith', '⚠': 'alarm',
  // v27 ① ②: a startled civilian, an exhausted wild Pokémon.
  '‼': 'startled', '≋': 'exhausted',
};
const railIcon = (glyph: string, size = 24) => GLYPH_ICONS[glyph] ? uiIcon(GLYPH_ICONS[glyph]!, { size, className: 'toast-pixel' }) : glyph;

const MAX_ITEMS = 12;
export const INFO_MS = 10_000;
const PEEK_MS = 5_000;

type Entry = { toast: Toast; round: number; expiresAt: number | null; fresh: boolean };
export type RailFocus = { unitId: number | null; cityId: number | null };
export type NotificationRail = {
  push(item: Toast | null): void;
  dismiss(id: number): void;
  /** Call after every UI refresh: resolves handled items, starts fade timers once the player has control. */
  sync(view: PlayerView, busy: boolean, focus: RailFocus): void;
  /** A launcher screen was opened: notifications that only point there are handled. */
  screenOpened(screen: string | null): void;
  clear(): void;
};

const escape = (text: string) => text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

/** U8: strategic events sit above routine pings (newest first within each tier). */
export const railOrder = (entries: readonly Toast[]): Toast[] => [...entries.filter(item => item.strategic), ...entries.filter(item => !item.strategic)];
export function railMarkup(entries: readonly Toast[], peekId: number | null): string {
  return railOrder(entries).map(item => {
    const label = `${item.title}${item.detail ? `：${item.detail}` : ''}`;
    const actionable = Boolean(item.target);
    return `<div class="toast toast-${item.tone}${item.persistent ? ' is-persistent' : ''}${item.strategic ? ' is-strategic' : ''}${item.id === peekId ? ' is-peek' : ''}" data-toast="${item.id}" role="${item.strategic ? 'alert' : 'status'}">
    <button type="button" class="toast-icon" data-toast-open="${item.id}" title="${item.strategic ? '大事：' : ''}${escape(label)}${actionable ? '（点击前往，右键忽略）' : '（右键忽略）'}" aria-label="${item.strategic ? '大事：' : ''}${escape(label)}">${railIcon(item.icon, item.strategic ? 30 : 24)}</button>
    <div class="toast-card"><div class="toast-body">${item.strategic ? '<em class="toast-kicker">大事</em>' : ''}<strong>${item.title}</strong>${item.detail ? `<small>${item.detail}</small>` : ''}</div>
    ${item.target && item.action ? `<button type="button" class="toast-action" data-toast-action="${item.id}">${item.action}</button>` : ''}
    <button type="button" class="toast-close" data-toast-close="${item.id}" aria-label="忽略：${escape(item.title)}" title="忽略">×</button></div></div>`;
  }).join('');
}

export function createNotificationRail(host: HTMLElement, activate: (target: NonNullable<ToastTarget>) => void, now: () => number = () => Date.now()): NotificationRail {
  const entries: Entry[] = [];
  const faithWarned = new Set<string>();
  let deficitWarnedKey: string | null = null;
  let peekId: number | null = null, peekTimer = 0, fadeTimer = 0, markup = '', lastFocus: RailFocus = { unitId: null, cityId: null }, lastView: PlayerView | null = null;

  function render() {
    const ordered = railOrder(entries.map(entry => entry.toast));
    const compact = document.documentElement.classList.contains('theme-painted');
    const limit = compact ? 4 : MAX_ITEMS;
    const overflow = ordered.slice(limit);
    const next = railMarkup(ordered.slice(0, limit), peekId) + (overflow.length ?
      `<button type="button" class="rail-more" popovertarget="rail-log" aria-label="另有 ${overflow.length} 条通知">+${overflow.length}</button>
       <section popover id="rail-log" aria-label="更多通知"><button type="button" data-ignore-routine>忽略普通消息</button>
       <button class="panel-dismiss" type="button" popovertarget="rail-log" popovertargetaction="hide" aria-label="关闭更多通知">×</button>${railMarkup(overflow, null)}</section>` : '');
    if (next === markup) return;
    markup = next; host.innerHTML = next;
    host.hidden = entries.length === 0;
  }
  function remove(predicate: (entry: Entry) => boolean) {
    let changed = false;
    for (let index = entries.length - 1; index >= 0; index--) if (predicate(entries[index]!)) { entries.splice(index, 1); changed = true; }
    if (changed) render();
    return changed;
  }
  function dismiss(id: number) { if (peekId === id) peekId = null; remove(entry => entry.toast.id === id); }
  function open(id: number) {
    const entry = entries.find(candidate => candidate.toast.id === id);
    if (!entry) return;
    // Clicking is handling it, unless the choice still has to be made (e.g. research not chosen yet).
    if (!entry.toast.resolve || (lastView && toastResolved(entry.toast, lastView))) dismiss(id);
    if (entry.toast.target) activate(entry.toast.target);
  }
  function scheduleFade() {
    window.clearTimeout(fadeTimer);
    const next = Math.min(...entries.map(entry => entry.expiresAt ?? Infinity));
    if (next === Infinity) return;
    fadeTimer = window.setTimeout(() => {
      const time = now();
      for (const entry of entries) {
        if (entry.expiresAt === null || entry.expiresAt > time) continue;
        // Never fade the card the player is reading.
        if (host.querySelector(`[data-toast="${entry.toast.id}"]`)?.matches(':hover, :focus-within')) entry.expiresAt = time + 3000;
      }
      remove(entry => entry.expiresAt !== null && entry.expiresAt <= time);
      scheduleFade();
    }, Math.max(0, next - now()));
  }
  function peek(id: number | null) {
    window.clearTimeout(peekTimer);
    peekId = id; render();
    if (id !== null) peekTimer = window.setTimeout(() => { peekId = null; render(); }, PEEK_MS);
  }

  host.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button) return;
    if (button.hasAttribute('data-ignore-routine')) {
      remove(entry => !entry.toast.strategic && !entry.toast.persistent);
    } else if (button.dataset.toastClose) dismiss(Number(button.dataset.toastClose));
    else if (button.dataset.toastAction) open(Number(button.dataset.toastAction));
    else if (button.dataset.toastOpen) open(Number(button.dataset.toastOpen));
  });
  host.addEventListener('contextmenu', event => {
    const item = (event.target as HTMLElement).closest<HTMLElement>('[data-toast]');
    if (!item) return;
    event.preventDefault(); dismiss(Number(item.dataset.toast));
  });
  host.addEventListener('keydown', event => {
    const item = (event.target as HTMLElement).closest<HTMLElement>('[data-toast]');
    if (item && (event.key === 'Delete' || event.key === 'Backspace')) { event.preventDefault(); dismiss(Number(item.dataset.toast)); }
  });

  function push(item: Toast | null) {
    if (!item) return;
    if (item.key) remove(entry => entry.toast.key === item.key);
    entries.unshift({ toast: item, round: lastView?.round ?? 0, expiresAt: null, fresh: true });
    // Overflow: drop the oldest informational item first, then the oldest routine one, then the oldest of any kind.
    while (entries.length > MAX_ITEMS) {
      const informational = entries.map(entry => !entry.toast.persistent && !entry.toast.strategic).lastIndexOf(true);
      const routine = entries.map(entry => !entry.toast.strategic).lastIndexOf(true);
      entries.splice(informational >= 0 ? informational : routine >= 0 ? routine : entries.length - 1, 1);
    }
    render();
  }

  return {
    push,
    dismiss,
    sync(view, busy, focus) {
      lastView = view;
      // Milestones remain in the chronicle. Never expire an unresolved decision.
      remove(entry => (entry.toast.persistent && toastResolved(entry.toast, view))
        || (!entry.toast.resolve && view.round - entry.round >= 4));
      // Visiting a notification's unit or city handles it (when nothing else has to be done there).
      const visitedUnit = focus.unitId !== null && focus.unitId !== lastFocus.unitId ? focus.unitId : null;
      const visitedCity = focus.cityId !== null && focus.cityId !== lastFocus.cityId ? focus.cityId : null;
      lastFocus = { ...focus };
      remove(entry => !entry.fresh && !entry.toast.resolve && entry.toast.target !== null
        && ((entry.toast.target.kind === 'unit' && entry.toast.target.unitId === visitedUnit) || (entry.toast.target.kind === 'city' && entry.toast.target.cityId === visitedCity)));
      if (!busy && !view.outcome) {
        const warnings = faithWarningToasts(view);
        const activeKeys = new Set(warnings.map(item => item.key).filter((key): key is string => key !== undefined));
        for (const key of [...faithWarned]) if (!activeKeys.has(key)) faithWarned.delete(key);
        for (const warning of warnings) {
          if (!warning.key || faithWarned.has(warning.key)) continue;
          faithWarned.add(warning.key);
          if (!entries.some(entry => entry.toast.key === warning.key)) push(warning);
        }
        const deficit = deficitWarningToast(view);
        if (!deficit) {
          deficitWarnedKey = null;
        } else {
          const stateKey = `${view.round}:${view.economy.player.bankrupt ? 'bankrupt' : 'projected'}`;
          if (deficitWarnedKey !== stateKey) {
            deficitWarnedKey = stateKey;
            if (!entries.some(entry => entry.toast.key === deficit.key)) push(deficit);
          }
        }
      }
      if (busy) return;
      // The player has control again: informational items start to fade, the newest arrival opens briefly.
      const fresh = entries.filter(entry => entry.fresh);
      for (const entry of fresh) { entry.fresh = false; if (!entry.toast.persistent) entry.expiresAt = now() + INFO_MS; }
      // U8: a strategic arrival opens its card first, even when routine pings came after it.
      if (fresh.length) { peek((fresh.find(entry => entry.toast.strategic) ?? fresh[0]!).toast.id); scheduleFade(); }
    },
    screenOpened(screen) {
      if (screen === null) return;
      remove(entry => !entry.fresh && !entry.toast.resolve && entry.toast.target?.kind === 'screen' && entry.toast.target.screen === screen);
    },
    clear() { entries.length = 0; lastView = null; faithWarned.clear(); deficitWarnedKey = null; peekId = null; window.clearTimeout(peekTimer); window.clearTimeout(fadeTimer); render(); },
  };
}

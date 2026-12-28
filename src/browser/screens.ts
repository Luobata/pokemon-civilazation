// Full-screen system pages opened from the top-bar launcher (Civilization-style), plus the
// right-hand context drawer for the current selection. Only one screen is open at a time.

export type ScreenId = 'victory' | 'research' | 'policy' | 'era' | 'legends' | 'leader' | 'diplomacy' | 'world' | 'log' | 'menu'
  // In-game pages added by the phone client layer (shell/client.ts); they only exist in phone mode.
  | 'guide' | 'multiplayer' | 'settings' | 'legend';

// Pages without a launcher (multiplayer.html) render panels inline; screen calls fall back to focusing them.
const host = () => document.querySelector<HTMLElement>('#screen-host');
let opener: HTMLElement | null = null;
const listeners = new Set<(screen: ScreenId | null) => void>();

export function currentScreen(): ScreenId | null {
  const open = host()?.querySelector<HTMLElement>('.screen:not([hidden])');
  return (open?.dataset.screen as ScreenId | undefined) ?? null;
}

export function openScreen(id: ScreenId, focus?: string): void {
  const root = host();
  if (!root) {
    const target = focus ? document.querySelector<HTMLElement>(focus) : null;
    target?.scrollIntoView({ block: 'center' }); target?.focus();
    return;
  }
  if (currentScreen() === null) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const launcher = document.querySelector<HTMLElement>('#launcher:popover-open');
  if (launcher) {
    launcher.hidePopover();
    opener = document.querySelector('#field-book');
  }
  root.hidden = false;
  for (const screen of root.querySelectorAll<HTMLElement>('.screen')) screen.hidden = screen.dataset.screen !== id;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-open-screen]')) {
    button.setAttribute('aria-expanded', String(button.dataset.openScreen === id));
  }
  const screen = root.querySelector<HTMLElement>(`.screen[data-screen="${id}"]`)!;
  screen.querySelector<HTMLElement>('.screen-body')!.scrollTop = 0;
  const target = (focus ? screen.querySelector<HTMLElement>(focus) : null) ?? screen.querySelector<HTMLElement>('.screen-close')!;
  target.focus();
  for (const listener of listeners) listener(id);
}

export function closeScreen(): void {
  const root = host();
  if (!root || root.hidden) return;
  root.hidden = true;
  for (const screen of root.querySelectorAll<HTMLElement>('.screen')) screen.hidden = true;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-open-screen]')) button.setAttribute('aria-expanded', 'false');
  if (opener?.isConnected) opener.focus();
  opener = null;
  for (const listener of listeners) listener(null);
}

/** The map and drawer sit behind the backdrop: Tab and Shift+Tab wrap inside the open screen instead of leaving it. */
function trapFocus(event: KeyboardEvent): void {
  const screen = host()?.querySelector<HTMLElement>('.screen:not([hidden])');
  if (!screen) return;
  const items = [...screen.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
    .filter(item => !(item as HTMLButtonElement).disabled && item.checkVisibility() && !item.closest('details:not([open]) > :not(summary)'));
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1], active = document.activeElement as HTMLElement | null;
  const outside = !active || !screen.contains(active);
  if (event.shiftKey && (outside || active === first)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (outside || active === last)) { event.preventDefault(); first.focus(); }
}

export function onScreenChange(listener: (screen: ScreenId | null) => void): void { listeners.add(listener); }

/** Brings any panel into view: opens the screen that hosts it, or scrolls it inside the drawer. */
export function revealPanel(target: HTMLElement): void {
  if (target instanceof HTMLDetailsElement) target.open = true;
  const screen = target.closest<HTMLElement>('.screen');
  if (screen) { openScreen(screen.dataset.screen as ScreenId); target.scrollIntoView({ block: 'nearest' }); }
  else { closeScreen(); target.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  target.classList.remove('panel-flash'); void target.offsetWidth; target.classList.add('panel-flash');
}

export function installDialogDismissals(): void {
  // Use each dialog's existing cancel/defer action. The required peace response has a dedicated minimise button.
  const cancels: Record<string, string> = {
    'war-confirm': 'cancel-war', 'gameover-dialog': 'gameover-close', 'peace-reparations-dialog': 'cancel-peace-reparations',
    'call-to-arms-dialog': 'cta-defer', 'tm-replace-confirm': 'tm-replace-cancel',
  };
  document.addEventListener('beforetoggle', event => {
    const dialog = event.target;
    if (!(dialog instanceof HTMLDialogElement) || !cancels[dialog.id] || dialog.querySelector('.panel-dismiss')) return;
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'panel-dismiss'; close.textContent = '×';
    close.setAttribute('aria-label', '关闭' + (dialog.querySelector('h2')?.textContent ?? '对话框'));
    close.onclick = () => dialog.querySelector<HTMLButtonElement>('#' + cancels[dialog.id])!.click();
    dialog.prepend(close);
  }, true);
}

export function installScreens(): void {
  installDialogDismissals();
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-open-screen]')) button.addEventListener('click', () => {
    const id = button.dataset.openScreen as ScreenId;
    if (currentScreen() === id) closeScreen(); else openScreen(id);
  });
  for (const element of document.querySelectorAll<HTMLElement>('[data-close-screen]')) element.addEventListener('click', closeScreen);
  document.addEventListener('keydown', event => {
    const popover = document.querySelector<HTMLElement>(':popover-open');
    if (event.key === 'Escape' && popover) { event.preventDefault(); event.stopImmediatePropagation(); popover.hidePopover(); return; }
    if (event.key === 'Escape' && currentScreen() !== null && !document.querySelector('dialog[open]')) { event.preventDefault(); closeScreen(); }
    if (event.key === 'Tab' && currentScreen() !== null && !document.querySelector('dialog[open]')) trapFocus(event);
  });
}

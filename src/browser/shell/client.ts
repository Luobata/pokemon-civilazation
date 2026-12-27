// Phone / Android-client layer for the game page (docs/tech/android-client.md).
//
// Desktop is untouched: nothing here runs its layout code unless the page is a phone (coarse pointer and a short
// landscape or narrow viewport), the Android shell App (user agent `PokemonCivShell/…` or `?client=android`), or it is
// forced with `?layout=phone`. In that mode `<html>` gets `layout-phone` and src/mobile.css takes over:
//  - the right-hand context drawer becomes a collapsible slide-over drawer with a tab handle;
//  - pages that used to live outside the game (训练家手册 guide.html, 联机大厅 multiplayer.html, the map legend and the
//    map toolbar toggles, settings) open as in-game screens from a hub at the top of 菜单;
//  - floating map buttons (centre, zoom) replace the desktop map toolbar; the map also takes two-finger pinch (input.ts);
//  - `window.PokemonCivShell.onBack()` lets the shell App's back key / edge swipe close the topmost layer instead of
//    leaving the game; it returns false when nothing is left to close and the shell then asks 「退出游戏？」;
//  - the running game is autosaved when the App goes to the background and after every turn, and offered back on start.
import { deserializeSave } from '../../app/save.ts';
import { closeScreen, currentScreen, openScreen } from '../screens.ts';

export type ClientMode = { phone: boolean; shell: boolean; forced: boolean };

const SHELL_UA = /PokemonCivShell\/([\w.-]+)/;
export const AUTOSAVE_KEY = 'pokemon-civilization-autosave-v30';
const AUTOSAVE_SLOT = AUTOSAVE_KEY + '-slot';
let activeAutosave = AUTOSAVE_KEY;
let expectedAutosave: string | null = null;
let expectedSlot: string | null = null;
let ownsAutosave = false;
let storageConflict = false;
let preserveAutosave = false;
let resumeRejected = false;
const DEV_UNLOCK_KEY = 'pokemon-civ-client-dev';
const DRAWER_KEY = 'pokemon-civ-client-drawer';

/** Pure mode decision (unit-tested): the shell or `?layout=phone` force it; otherwise a coarse pointer on a small viewport. */
export function decideClientMode(input: { search: string; userAgent: string; coarse: boolean; width: number; height: number }): ClientMode {
  const params = new URLSearchParams(input.search);
  const shell = SHELL_UA.test(input.userAgent) || params.get('client') === 'android';
  const layout = params.get('layout');
  if (layout === 'desktop') return { phone: false, shell, forced: true };
  if (shell || layout === 'phone') return { phone: true, shell, forced: true };
  const short = Math.min(input.width, input.height);
  return { phone: (input.width <= 860 && input.height >= input.width) || (input.coarse && short <= 600), shell, forced: false };
}

export function detectClientMode(): ClientMode {
  return decideClientMode({
    search: location.search,
    userAgent: navigator.userAgent,
    coarse: matchMedia('(pointer: coarse)').matches,
    width: innerWidth,
    height: innerHeight,
  });
}

/** Mode at page load; main.ts reads it for phone defaults (e.g. the opening goals start collapsed). */
export const initialClientMode: ClientMode = typeof window === 'undefined'
  ? { phone: false, shell: false, forced: false }
  : detectClientMode();

export type ClientHooks = {
  /** Changes whenever the selected object changes; '' when nothing is selected. */
  selectionKey: () => string;
  /** Non-empty while a targeting / placement / go-to mode is active (the map must stay visible). */
  actionKey: () => string;
  /** The game's own Esc action: cancel target / action mode, then clear the selection. */
  escape: () => void;
  zoomBy: (factor: number) => void;
  /** Pans the map so the selected object is not hidden under a right-hand panel `rightInset` px wide. */
  revealSelection: (rightInset: number) => void;
  fit: () => void;
  save: () => string | null;
  load: (text: string) => void;
  newGame: () => void;
  round: () => number;
  camera: () => { x: number; y: number; zoom: number };
  /** Read-only facts for the device E2E (tools/android/shell_e2e.py) to aim real taps; never changes the game. */
  probe: ClientProbe;
};

export type ClientProbe = {
  units: () => Array<{ id: number; kind: string; defId: string; index: number; actionLeft: number }>;
  cities: () => Array<{ id: number; index: number }>;
  reachable: (unitId: number) => number[];
  cityDistance: (index: number) => number;
  /** Viewport (CSS px) centre of a tile. */
  tilePoint: (index: number) => { x: number; y: number };
};

type NativeInfo = { version?: string; versionCode?: number };
type ShellApi = {
  onBack: () => boolean;
  probe?: ClientProbe;
  setNative: (info: NativeInfo) => void;
  state: () => Record<string, unknown>;
};
type NativeBridge = { postMessage: (message: string) => void };

declare global {
  interface Window { PokemonCivShell?: ShellApi; PokemonCivNative?: NativeBridge }
}

/** Sends a message to the shell App (no-op in a browser). */
export function postNative(message: Record<string, unknown>): void {
  try { window.PokemonCivNative?.postMessage(JSON.stringify(message)); } catch { /* not in the shell */ }
}

/** Inside the shell App a blob download cannot save a file: hand the text to the App's system save dialog instead. */
export function saveFileViaShell(name: string, text: string): boolean {
  if (!window.PokemonCivNative) return false;
  postNative({ type: 'saveFile', name, text });
  return true;
}

// Layers a back press may close, besides <dialog> and screens. They all close on the game's Esc handlers.
const OVERLAY_SELECTORS = ['#battle-viewer', '#lineup-picker', '#trainer-card', '#gym-card', '#challenge-card', '#combat-card',
  '#civ-hint-card', '#ui-tip-card', '#unit-action-bar .unit-action-menu', '.legend-arrival[role="dialog"]'];

function visible(element: Element): boolean {
  const html = element as HTMLElement;
  if (html.hidden) return false;
  return typeof html.checkVisibility === 'function' ? html.checkVisibility() : html.getClientRects().length > 0;
}

function openOverlays(): string[] {
  return OVERLAY_SELECTORS.filter(selector => [...document.querySelectorAll(selector)].some(visible));
}

/**
 * Closes the topmost layer for a back press. Order: modal <dialog> → game overlays (battle viewer, previews, cards, menus)
 * → open screen → selection / action mode → phone drawer. Returns false when nothing was open (the shell then asks to quit).
 * A dialog that refuses `cancel` (an answer is required, e.g. a peace offer) also returns false: back cannot dismiss it.
 */
export function handleBack(hooks: Pick<ClientHooks, 'selectionKey' | 'actionKey' | 'escape'> | null, drawer?: { isOpen: () => boolean; close: () => void }): boolean {
  const dialogs = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')];
  const dialog = dialogs.at(-1);
  if (dialog) {
    const cancel = new Event('cancel', { cancelable: true });
    if (!dialog.dispatchEvent(cancel)) return false;
    dialog.close();
    return true;
  }
  const book = document.querySelector<HTMLElement>(':popover-open');
  if (book) { book.hidePopover(); return true; }
  const overlays = openOverlays();
  if (overlays.length) {
    const before = overlays.join(',');
    dispatchEscape();
    if (openOverlays().join(',') !== before) return true;
  }
  if (currentScreen() !== null) { closeScreen(); return true; }
  if (document.documentElement.classList.contains('phone-lens-open')) {
    document.documentElement.classList.remove('phone-lens-open');
    document.querySelector('#phone-lens-toggle')?.setAttribute('aria-expanded', 'false');
    return true;
  }
  if (hooks && (hooks.actionKey() !== '' || hooks.selectionKey() !== '')) {
    const before = `${hooks.actionKey()}#${hooks.selectionKey()}`;
    hooks.escape();
    if (`${hooks.actionKey()}#${hooks.selectionKey()}` !== before) return true;
  }
  if (drawer?.isOpen()) { drawer.close(); return true; }
  return false;
}

function dispatchEscape(): void {
  const target = (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) ? document.activeElement : document;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
}

const ICON = {
  guide: '<path fill="currentColor" d="M4 3h7a3 3 0 0 1 1 .2A3 3 0 0 1 13 3h7v16h-7a2 2 0 0 0-1 .3 2 2 0 0 0-1-.3H4Zm2 2v12h5l.2.02V5.6A1 1 0 0 0 11 5Zm7 .6V17l.2-.02H18V5h-4a1 1 0 0 0-1 .6Z"/>',
  multiplayer: '<path fill="currentColor" d="M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm9 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM1 20a7 7 0 0 1 14 0Zm15 0a8.9 8.9 0 0 0-2.4-5.6A6 6 0 0 1 23 20Z"/>',
  settings: '<path fill="currentColor" d="m10 2h4l.6 2.6 2 .9 2.3-1.4 2.8 2.8-1.4 2.3.9 2 2.6.6v4l-2.6.6-.9 2 1.4 2.3-2.8 2.8-2.3-1.4-2 .9L14 22h-4l-.6-2.6-2-.9-2.3 1.4-2.8-2.8 1.4-2.3-.9-2L0 14v-4l2.6-.6.9-2-1.4-2.3 2.8-2.8 2.3 1.4 2-.9Zm2 6a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"/>',
  legend: '<path fill="currentColor" d="M3 4h18v16H3Zm2 2v12h14V6Zm2 2h3v3H7Zm5 .5h5v2h-5ZM7 13h3v3H7Zm5 .5h5v2h-5Z"/>',
  save: '<path fill="currentColor" d="M4 3h13l3 3v15H4Zm3 2v5h9V5Zm1 9v5h8v-5Z"/>',
  centre: '<path fill="currentColor" d="M11 2h2v3.1A7 7 0 0 1 18.9 11H22v2h-3.1A7 7 0 0 1 13 18.9V22h-2v-3.1A7 7 0 0 1 5.1 13H2v-2h3.1A7 7 0 0 1 11 5.1Zm1 5a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm0 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z"/>',
  lens: '<path fill="currentColor" d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5Zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10Zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/>',
};
const svg = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;

type ExtraScreen = 'guide' | 'multiplayer' | 'settings' | 'legend';
const EXTRA_SCREENS: Record<ExtraScreen, string> = {
  guide: '训练家手册',
  multiplayer: '联机对战',
  settings: '设置',
  legend: '地图图例',
};

function screenMarkup(id: ExtraScreen, body: string): string {
  return `<section class="screen screen-${id} client-screen" id="screen-${id}" data-screen="${id}" role="dialog" aria-modal="true" aria-labelledby="screen-title-${id}" hidden>
    <header class="screen-head"><h2 id="screen-title-${id}">${EXTRA_SCREENS[id]}</h2><button type="button" class="screen-close" data-close-screen aria-label="关闭${EXTRA_SCREENS[id]}">×</button></header>
    <div class="screen-body">${body}</div></section>`;
}

let installed = false;

/** Installs the phone client layer. Call once after the game page finished its own setup (end of main.ts). */
export function installClient(hooks: ClientHooks): void {
  if (installed) return;
  installed = true;
  const root = document.documentElement;
  let mode = initialClientMode;
  let native: NativeInfo = {};
  let built = false;
  let lastSelection = hooks.selectionKey();
  let lastAction = hooks.actionKey();

  const drawerEl = document.querySelector<HTMLElement>('#context-drawer');
  const compactPortrait = () => mode.phone && root.classList.contains('theme-painted') && matchMedia('(orientation: portrait)').matches;
  let gesture = 0;
  document.querySelector('#map')?.addEventListener('pointerdown', () => { gesture++; });
  const drawer = {
    isOpen: () => root.classList.contains('drawer-open'),
    open: () => { if (!mode.phone || !drawerEl) return; root.classList.add('drawer-open'); syncDrawerTab(); },
    close: () => { root.classList.remove('drawer-open'); syncDrawerTab(); },
  };
  const tab = document.createElement('button');
  function syncDrawerTab(): void {
    const open = drawer.isOpen();
    tab.setAttribute('aria-expanded', String(open));
    tab.setAttribute('aria-label', open ? '收起详情面板' : '展开详情面板');
    tab.innerHTML = `<span aria-hidden="true">${open ? '›' : '‹'}</span><b>${open ? '收起' : '详情'}</b>`;
    try { sessionStorage.setItem(DRAWER_KEY, open ? '1' : '0'); } catch { /* private mode */ }
  }

  // Return the existing controls (including their listeners) on a tablet/desktop resize.
  const slots = new Map<HTMLElement, Comment>();
  const move = (item: HTMLElement, parent: HTMLElement) => {
    const anchor = document.createComment('desktop slot');
    item.before(anchor); slots.set(item, anchor); parent.append(item);
  };
  const applyMode = (next: ClientMode) => {
    mode = next;
    root.classList.toggle('layout-phone', mode.phone);
    root.classList.toggle('client-shell', mode.shell);
    root.classList.toggle('orient-portrait', mode.phone && innerHeight > innerWidth);
    if (mode.phone && !built) build();
    if (built) {
      for (const [item, anchor] of slots) {
        if (mode.phone) {
          if (item.id === 'map-legend') (item as HTMLDetailsElement).open = true;
          const target = item.id === 'map-legend' ? '#client-legend-slot' : item.tagName === 'LABEL' ? '#client-map-toggles' : '#client-settings-moved';
          document.querySelector(target)!.append(item);
        } else {
          anchor.after(item);
          if (item.id === 'map-legend') (item as HTMLDetailsElement).open = false;
        }
      }
    }
    if (!mode.phone) {
      root.classList.remove('drawer-open', 'phone-lens-open');
      document.querySelector('#phone-lens-toggle')?.setAttribute('aria-expanded', 'false');
    }
  };

  function build(): void {
    built = true;
    // ---- Drawer tab: the context drawer slides over the map instead of taking a third of the screen.
    if (drawerEl) {
      tab.type = 'button';
      tab.id = 'drawer-tab';
      tab.className = 'drawer-tab';
      tab.addEventListener('click', () => {
        if (drawer.isOpen()) { drawer.close(); return; }
        drawer.open();
        if (compactPortrait()) {
          const before = gesture;
          // The sheet's final height is already known. Wait for styles, cancel on a new map gesture.
          requestAnimationFrame(() => {
            if (before === gesture && drawer.isOpen() && compactPortrait()) hooks.revealSelection(0);
          });
        }
      });
      drawerEl.before(tab);
      let restored = false;
      try { restored = sessionStorage.getItem(DRAWER_KEY) === '1'; } catch { /* private mode */ }
      if (restored && !compactPortrait()) root.classList.add('drawer-open');
      syncDrawerTab();
    }

    // ---- Floating map buttons (the desktop map toolbar is hidden on phones).
    const mapFrame = document.querySelector<HTMLElement>('.map-frame');
    if (mapFrame) {
      mapFrame.insertAdjacentHTML('beforeend', `<div class="phone-map-tools" role="toolbar" aria-label="地图操作">
        <button type="button" data-phone-map="lens" id="phone-lens-toggle" aria-label="信息透镜" aria-expanded="false" title="信息透镜">${svg(ICON.lens)}</button>
        <button type="button" data-phone-map="fit" aria-label="地图居中">${svg(ICON.centre)}</button>
        <button type="button" data-phone-map="in" aria-label="放大">＋</button>
        <button type="button" data-phone-map="out" aria-label="缩小">－</button></div>`);
      mapFrame.querySelector('.phone-map-tools')!.addEventListener('click', event => {
        const button = (event.target as HTMLElement).closest<HTMLElement>('[data-phone-map]');
        const action = button?.dataset.phoneMap;
        if (action === 'lens') {
          const open = root.classList.toggle('phone-lens-open');
          button?.setAttribute('aria-expanded', String(open));
        } else if (action === 'fit') hooks.fit();
        else if (action === 'in') hooks.zoomBy(1.25);
        else if (action === 'out') hooks.zoomBy(0.8);
      });
    }

    // ---- In-game screens for what used to be separate pages or desktop-only chrome.
    const host = document.querySelector<HTMLElement>('#screen-host');
    if (host) {
      host.insertAdjacentHTML('beforeend', [
        screenMarkup('guide', `<div class="client-frame-wrap"><iframe id="client-guide-frame" class="client-frame" title="训练家手册" loading="lazy"></iframe></div>`),
        screenMarkup('multiplayer', multiplayerMarkup()),
        screenMarkup('settings', `<section class="subpanel client-settings" id="client-settings-map" aria-label="地图显示"><div class="subpanel-head"><strong>地图显示</strong></div><div class="client-toggle-row" id="client-map-toggles"></div></section>
          <div id="client-settings-moved"></div>
          <section class="subpanel client-settings" id="client-settings-about" aria-label="客户端"><div class="subpanel-head"><strong>客户端</strong></div>
            <p class="client-about"><span id="client-version" role="button" tabindex="0">网页版</span><span id="client-origin"></span></p>
            <div class="client-actions"><button type="button" id="client-shell-settings" hidden>服务器地址与壳设置</button><button type="button" id="client-reload">重新加载游戏</button></div>
            <p class="neutral-note" id="client-dev-hint" hidden>开发者选项已开启：菜单底部可打开调试抽屉、审计台与内容编辑器。</p>
          </section>`),
        screenMarkup('legend', '<div id="client-legend-slot"></div>'),
      ].join(''));
      for (const element of host.querySelectorAll<HTMLElement>('.client-screen [data-close-screen]')) element.addEventListener('click', closeScreen);
    }

    // ---- Menu hub: big touch tiles at the top of 菜单 for the in-game screens and save / load.
    const menuBody = document.querySelector<HTMLElement>('#screen-menu .screen-body');
    if (menuBody) {
      menuBody.insertAdjacentHTML('afterbegin', `<nav class="client-hub" aria-label="游戏内页面">
        <button type="button" data-client-open="guide">${svg(ICON.guide)}<span>训练家手册</span></button>
        <button type="button" data-client-open="multiplayer">${svg(ICON.multiplayer)}<span>联机对战</span></button>
        <button type="button" data-client-open="settings">${svg(ICON.settings)}<span>设置</span></button>
        <button type="button" data-client-open="legend">${svg(ICON.legend)}<span>地图图例</span></button>
        <button type="button" data-client-action="save">${svg(ICON.save)}<span>快速保存</span></button>
      </nav>`);
      menuBody.querySelector('.client-hub')!.addEventListener('click', event => {
        const button = (event.target as HTMLElement).closest<HTMLElement>('button');
        if (!button) return;
        if (button.dataset.clientOpen) openClientScreen(button.dataset.clientOpen as ExtraScreen);
        else if (button.dataset.clientAction === 'save') document.querySelector<HTMLButtonElement>('#save-game')?.click();
      });
    }

    // Move (not copy) the desktop controls so their existing listeners keep working.
    const toggles = document.querySelector<HTMLElement>('#client-map-toggles');
    for (const id of ['show-yields', 'animate']) {
      const label = document.querySelector<HTMLInputElement>(`#${id}`)?.closest('label');
      if (label && toggles) move(label, toggles);
    }
    const moved = document.querySelector<HTMLElement>('#client-settings-moved');
    for (const id of ['audio-settings-root', 'theme-settings', 'render-settings', 'scene-settings']) {
      const element = document.querySelector<HTMLElement>(`#${id}`);
      if (element && moved) move(element, moved);
    }
    const legend = document.querySelector<HTMLDetailsElement>('#map-legend');
    if (legend) { legend.open = true; move(legend, document.querySelector('#client-legend-slot')!); }

    // Links that opened other pages / new tabs now stay in the game.
    document.addEventListener('click', event => {
      if (!mode.phone) return;
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
      if (!link || link.closest('#dev-drawer')) return;
      const url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return;
      if (url.pathname === '/guide.html') { event.preventDefault(); openGuide(url.hash); }
      else if (url.pathname === '/multiplayer.html' && !link.closest('#screen-multiplayer')) { event.preventDefault(); openClientScreen('multiplayer'); }
    }, true);

    // Settings: shell / version / hidden developer options (tap the version 7 times).
    const versionEl = document.querySelector<HTMLElement>('#client-version');
    let taps = 0, tapTimer = 0;
    versionEl?.addEventListener('click', () => {
      taps += 1; clearTimeout(tapTimer); tapTimer = window.setTimeout(() => { taps = 0; }, 1500);
      if (taps >= 7) { taps = 0; setDevUnlocked(!devUnlocked()); }
    });
    document.querySelector('#client-shell-settings')?.addEventListener('click', () => postNative({ type: 'openSettings' }));
    document.querySelector('#client-reload')?.addEventListener('click', () => location.reload());
    document.querySelector('#client-origin')!.textContent = ` · 服务器 ${location.host}`;
    syncAbout();
    applyDevUnlock();

    // Multiplayer screen actions.
    document.querySelector('#client-mp-open')?.addEventListener('click', () => { location.href = multiplayerUrl(''); });
    document.querySelector('#client-mp-join')?.addEventListener('click', () => {
      const input = document.querySelector<HTMLInputElement>('#client-mp-link')!;
      const status = document.querySelector<HTMLElement>('#client-mp-status')!;
      const link = parseInviteLink(input.value, location.origin);
      if (!link) { status.textContent = '请粘贴「创建房间」后生成的座位邀请链接。'; return; }
      location.href = link;
    });

    // Touch has no Shift+click: a long press (0.6 s) on 下一回合 ends the turn directly, skipping the to-do guide.
    const endTurn = document.querySelector<HTMLButtonElement>('#end-turn');
    const turnHint = document.querySelector<HTMLElement>('#turn-hint');
    if (turnHint) turnHint.dataset.phoneText = '长按：跳过待办，直接结束回合';
    if (endTurn) {
      let timer = 0, fired = false;
      const cancel = () => { clearTimeout(timer); timer = 0; };
      endTurn.addEventListener('pointerdown', event => {
        if (!mode.phone || event.pointerType === 'mouse') return;
        fired = false; cancel();
        timer = window.setTimeout(() => {
          timer = 0; fired = true;
          if (!endTurn.disabled) endTurn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
          postNative({ type: 'vibrate', pattern: [30] });
        }, 600);
      });
      for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) endTurn.addEventListener(type, cancel);
      endTurn.addEventListener('contextmenu', event => { if (mode.phone) event.preventDefault(); });
      // The click that follows the long press must not run the to-do guide on top of the forced end turn.
      endTurn.addEventListener('click', event => {
        if (fired && !event.shiftKey) { fired = false; event.preventDefault(); event.stopImmediatePropagation(); }
      }, true);
    }

  }

  function openClientScreen(id: ExtraScreen): void {
    if (id === 'guide') { openGuide(''); return; }
    openScreen(id);
  }
  function openGuide(hash: string): void {
    const frame = document.querySelector<HTMLIFrameElement>('#client-guide-frame');
    if (frame) {
      const src = `/guide.html?embed=1${hash}`;
      if (!frame.getAttribute('src')) frame.setAttribute('src', src);
      else if (hash) frame.contentWindow?.location.replace(src);
    }
    openScreen('guide');
  }

  function devUnlocked(): boolean { try { return localStorage.getItem(DEV_UNLOCK_KEY) === '1'; } catch { return false; } }
  function setDevUnlocked(on: boolean): void {
    try { if (on) localStorage.setItem(DEV_UNLOCK_KEY, '1'); else localStorage.removeItem(DEV_UNLOCK_KEY); } catch { /* private mode */ }
    applyDevUnlock();
  }
  function applyDevUnlock(): void {
    const on = devUnlocked() || new URLSearchParams(location.search).get('dev') === '1';
    root.classList.toggle('client-dev', on);
    const dev = document.querySelector<HTMLElement>('#dev-drawer');
    if (dev && on) dev.hidden = false;
    else if (dev && new URLSearchParams(location.search).get('dev') !== '1') dev.hidden = true;
    const hint = document.querySelector<HTMLElement>('#client-dev-hint');
    if (hint) hint.hidden = !on;
  }
  function syncAbout(): void {
    const versionEl = document.querySelector<HTMLElement>('#client-version');
    const shellVersion = native.version ?? navigator.userAgent.match(SHELL_UA)?.[1];
    if (versionEl) versionEl.textContent = mode.shell ? `安卓客户端 ${shellVersion ?? ''}`.trim() : '网页版（手机布局）';
    const shellButton = document.querySelector<HTMLElement>('#client-shell-settings');
    if (shellButton) shellButton.hidden = !mode.shell;
  }

  // ---- Shell bridge.
  window.PokemonCivShell = {
    onBack: () => {
      const handled = handleBack(hooks, drawer);
      return handled;
    },
    setNative: info => { native = { ...native, ...info }; syncAbout(); },
    probe: hooks.probe,
    state: () => ({ phone: mode.phone, shell: mode.shell, screen: currentScreen(), drawer: drawer.isOpen(), selection: hooks.selectionKey(), action: hooks.actionKey(), round: hooks.round(), camera: hooks.camera() }),
  };

  // ---- Selection → drawer: a new selection slides the drawer in; clearing the selection slides it away.
  // Entering a targeting / placement mode slides the drawer away so the map can be tapped.
  const selectionNotice = document.querySelector<HTMLElement>('#selection');
  syncSelection = () => {
    // Touch copy: the map's right click (multi-turn go-to) is a long press on a phone.
    if (mode.phone && selectionNotice?.textContent?.includes('右键')) selectionNotice.textContent = selectionNotice.textContent.replace(/右键/g, '长按');
    const key = hooks.selectionKey(), action = hooks.actionKey();
    const selectionChanged = key !== lastSelection, actionStarted = action !== '' && action !== lastAction;
    lastSelection = key; lastAction = action;
    if (!mode.phone) return;
    if (actionStarted) drawer.close();
    else if (action && document.querySelector('#district-preview') && !drawer.isOpen()) drawer.open();
    else if (selectionChanged) {
      if (!key) { drawer.close(); return; }
      if (compactPortrait()) {
        if (!drawer.isOpen()) return;
        drawer.close();
        return;
      }
      drawer.open();
      requestAnimationFrame(() => hooks.revealSelection(drawerEl?.getBoundingClientRect().width ?? 0));
    }
  };

  // ---- Autosave (phone / shell): the App can be killed in the background at any time.
  if (mode.phone || mode.shell) {
    // Only other documents receive storage events. A foreign deletion (including
    // clear()) must not be mistaken for this page losing its own saved bytes.
    window.addEventListener('storage', event => {
      if (event.storageArea === localStorage && (event.key === null || event.key === AUTOSAVE_SLOT || event.key === activeAutosave)) {
        storageConflict = true;
      }
    });
    const checkSlot = () => {
      const pointer = localStorage.getItem(AUTOSAVE_SLOT);
      const actual = localStorage.getItem(activeAutosave);
      const recoverEmpty = ownsAutosave && !preserveAutosave && actual === null;
      if (storageConflict || pointer !== expectedSlot || (pointer ?? AUTOSAVE_KEY) !== activeAutosave
        || (actual !== expectedAutosave && !recoverEmpty)) throw new Error('Autosave changed in another tab');
    };
    const autosave = () => {
      // A background event must not replace a pending or rejected resume with the startup game.
      if (document.querySelector('.resume-bar')) return;
      try {
        const text = hooks.save();
        if (!text) return;
        checkSlot();
        if (preserveAutosave) {
          // Publish only after writing the data. On quota failure remove only our unpublished slot.
          const next = AUTOSAVE_KEY + '-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
          if (localStorage.getItem(next) !== null) throw new Error('Autosave slot already in use');
          localStorage.setItem(next, text);
          try {
            checkSlot();
            if (localStorage.getItem(next) !== text) throw new Error('New slot changed');
            localStorage.setItem(AUTOSAVE_SLOT, next);
            if (localStorage.getItem(AUTOSAVE_SLOT) !== next) throw new Error('Slot not published');
          } catch (error) {
            if (localStorage.getItem(AUTOSAVE_SLOT) !== next && localStorage.getItem(next) === text) localStorage.removeItem(next);
            throw error;
          }
          activeAutosave = next;
          expectedSlot = next;
          preserveAutosave = false;
        } else localStorage.setItem(activeAutosave, text);
        if (localStorage.getItem(AUTOSAVE_SLOT) !== expectedSlot || localStorage.getItem(activeAutosave) !== text) {
          throw new Error('Autosave not confirmed');
        }
        expectedAutosave = text;
        ownsAutosave = true;
        document.querySelector('#autosave-error')?.remove();
      } catch {
        if (document.querySelector('#autosave-error')) return;
        const warning = document.createElement('aside');
        warning.id = 'autosave-error';
        warning.className = 'autosave-error';
        warning.setAttribute('role', 'alert');
        warning.textContent = '自动保存失败，原档已保留。请导出本局，检查存储空间或其他标签页。';
        document.body.append(warning);
      }
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') autosave(); });
    window.addEventListener('pagehide', autosave);
    autosaveNow = autosave;
    offerResume(hooks);
  }

  applyMode(mode);
  const refresh = () => {
    const next = detectClientMode();
    if (next.phone !== mode.phone || next.shell !== mode.shell) applyMode(next);
    else root.classList.toggle('orient-portrait', mode.phone && innerHeight > innerWidth);
  };
  const sizeViewport = () => {
    const viewport = window.visualViewport;
    if (viewport && viewport.scale === 1) {
      root.style.setProperty('--field-height', viewport.height + 'px');
      root.style.setProperty('--field-width', viewport.width + 'px');
    }
    refresh();
  };
  sizeViewport();
  window.visualViewport?.addEventListener('resize', sizeViewport);
  addEventListener('resize', sizeViewport);
  addEventListener('orientationchange', refresh);
  postNative({ type: 'ready' });
}

let syncSelection: () => void = () => {};
let autosaveNow: () => void = () => {};

/** main.ts calls this at the end of every controls() pass. Cheap when nothing changed. */
export function syncClient(): void { syncSelection(); }
/** main.ts calls this after every accepted EndTurn. */
export function clientTurnEnded(): void { autosaveNow(); }

// Called only after a game transition succeeds. The startup game must never consume the prompt.
export function clientGameStarted(loaded?: string): void {
  const bar = document.querySelector('.resume-bar');
  if (!bar) return;
  // Only an explicit, successful switch can release a compatible current slot.
  // A matching load was already verified by GameSession.load. A different game
  // must never authorize overwriting an unrelated, unverified save.
  if (expectedAutosave !== null) {
    try {
      if (loaded !== expectedAutosave) deserializeSave(expectedAutosave);
      preserveAutosave = resumeRejected;
      ownsAutosave = !preserveAutosave && loaded === expectedAutosave;
    } catch { preserveAutosave = true; }
  }
  bar.remove();
  if (loaded === undefined) autosaveNow();
}

function offerResume(hooks: ClientHooks): void {
  let text: string | null = null;
  try {
    const slot = localStorage.getItem(AUTOSAVE_SLOT);
    expectedSlot = slot;
    if (slot?.startsWith(AUTOSAVE_KEY + '-') && slot !== AUTOSAVE_SLOT && localStorage.getItem(slot) !== null) activeAutosave = slot;
    expectedAutosave = localStorage.getItem(activeAutosave);
    text = expectedAutosave;
  } catch { storageConflict = true; return; }
  if (text === null) return;
  let round = 0;
  try { round = Number((JSON.parse(text) as { round?: number; state?: { round?: number } }).state?.round ?? 0); } catch { /* shown without round */ }
  const bar = document.createElement('aside');
  bar.className = 'resume-bar';
  bar.setAttribute('role', 'status');
  bar.innerHTML = `<span>发现上次未完成的对局${round > 0 ? `（第 ${round} 轮）` : ''}</span><button type="button" class="primary" data-resume="yes">继续上局</button><button type="button" data-resume="no">开始新局</button>`;
  bar.addEventListener('click', event => {
    const choice = (event.target as HTMLElement).closest<HTMLElement>('[data-resume]')?.dataset.resume;
    if (!choice) return;
    if (choice === 'yes') {
      hooks.load(text); // A successful load removes the bar in main.ts.
      if (bar.isConnected) {
        resumeRejected = true;
        bar.querySelector('span')!.textContent = '未能继续，原档已保留。请用原版本打开。';
      }
    } else {
      hooks.newGame();
    }
  });
  document.body.append(bar);
}

function multiplayerUrl(hash: string, search = typeof location === 'undefined' ? '' : location.search): string {
  const client = new URLSearchParams(search).get('client');
  return `/multiplayer.html${client ? `?client=${encodeURIComponent(client)}` : ''}${hash}`;
}

/** Accepts a full invite / seat link of this server (or just its `#…` part) and returns a same-origin multiplayer URL. */
export function parseInviteLink(raw: string, origin: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  let hash: string;
  if (text.startsWith('#')) hash = text;
  else {
    try {
      const url = new URL(text, origin);
      if (url.origin !== origin || url.pathname !== '/multiplayer.html') return null;
      hash = url.hash;
    } catch { return null; }
  }
  const params = new URLSearchParams(hash.slice(1));
  if (!params.get('room') || !params.get('seat') || !params.get('token')) return null;
  return multiplayerUrl(hash);
}

function multiplayerMarkup(): string {
  return `<section class="subpanel client-mp" aria-label="联机对战">
    <div class="subpanel-head"><strong>本地联机</strong></div>
    <p>联机由这台预览服务器托管（同一地址的 <code>/api</code>），手机和电脑连同一局域网即可加入。每位玩家只看到自己的视野。</p>
    <ol class="client-steps"><li>点「进入联机大厅」，在大厅里设置人数与各座位领袖后创建房间；</li><li>把生成的座位邀请链接发给其他玩家；</li><li>其他玩家在这里粘贴邀请链接，点「加入」。</li></ol>
    <div class="client-actions"><button type="button" class="primary" id="client-mp-open">进入联机大厅</button></div>
    <label class="client-mp-join">座位邀请链接<input id="client-mp-link" type="url" inputmode="url" placeholder="粘贴邀请链接（…/multiplayer.html#kind=invite…）"></label>
    <div class="client-actions"><button type="button" id="client-mp-join">加入</button></div>
    <p id="client-mp-status" class="neutral-note" role="status">联机期间单机对局会自动保存，回来时可继续。</p>
  </section>`;
}

/**
 * Phone / shell support for secondary pages that the client navigates to (multiplayer.html): the phone layout class,
 * a 「← 返回单机游戏」 bar, a same-origin API default, and a back handler that only closes dialogs / Esc layers —
 * it returns false otherwise, so the shell offers 「回到游戏」 / 「退出」.
 */
export function installPageClient(options: { apiInput?: HTMLInputElement | null }): ClientMode {
  const mode = detectClientMode();
  const root = document.documentElement;
  root.classList.toggle('layout-phone', mode.phone);
  root.classList.toggle('client-shell', mode.shell);
  // The preview server hosts /api on the page's own origin. Loopback dev servers keep the separate 8787 API default.
  if (options.apiInput && !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) options.apiInput.value = location.origin;
  if (mode.phone) {
    const client = new URLSearchParams(location.search).get('client');
    const bar = document.createElement('nav');
    bar.className = 'client-page-bar';
    bar.setAttribute('aria-label', '客户端导航');
    bar.innerHTML = `<a href="/${client ? `?client=${encodeURIComponent(client)}` : ''}" class="client-page-back">← 返回单机游戏</a><span>联机大厅 · 服务器 ${location.host}</span>`;
    document.body.prepend(bar);
  }
  window.PokemonCivShell = {
    onBack: () => handleBack(null),
    setNative: () => {},
    state: () => ({ phone: mode.phone, shell: mode.shell, page: location.pathname }),
  };
  postNative({ type: 'ready' });
  return mode;
}

import { describe, expect, it } from 'vitest';
import { decideClientMode, parseInviteLink } from '../../src/browser/shell/client.ts';

const desktop = { search: '', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140', coarse: false, width: 1280, height: 800 };

describe('phone / Android client mode', () => {
  it('leaves desktop browsers on the desktop layout, even small windows with a mouse', () => {
    expect(decideClientMode(desktop)).toEqual({ phone: false, shell: false, forced: false });
    expect(decideClientMode({ ...desktop, width: 700, height: 400 }).phone).toBe(false);
  });

  it('switches touch phones to the phone layout in either orientation, but not tablets', () => {
    expect(decideClientMode({ ...desktop, coarse: true, width: 915, height: 412 }).phone).toBe(true);
    expect(decideClientMode({ ...desktop, coarse: true, width: 412, height: 915 }).phone).toBe(true);
    expect(decideClientMode({ ...desktop, coarse: true, width: 1180, height: 820 }).phone).toBe(false);
  });

  it('is forced on by the Android shell (user agent or ?client=android) and by ?layout=phone', () => {
    expect(decideClientMode({ ...desktop, userAgent: `${desktop.userAgent} PokemonCivShell/1.0.12` })).toEqual({ phone: true, shell: true, forced: true });
    expect(decideClientMode({ ...desktop, search: '?client=android' })).toEqual({ phone: true, shell: true, forced: true });
    expect(decideClientMode({ ...desktop, search: '?layout=phone' })).toEqual({ phone: true, shell: false, forced: true });
    expect(decideClientMode({ ...desktop, coarse: true, width: 915, height: 412, search: '?layout=desktop' }).phone).toBe(false);
  });
});

describe('invite links pasted into the in-game 联机对战 screen', () => {
  const origin = 'https://10.0.0.5:8861';
  it('accepts full links and bare hashes of this server', () => {
    expect(parseInviteLink(`${origin}/multiplayer.html#kind=invite&room=r1&seat=1&token=t`, origin)).toBe('/multiplayer.html#kind=invite&room=r1&seat=1&token=t');
    expect(parseInviteLink('  #room=r1&seat=0&token=t ', origin)).toBe('/multiplayer.html#room=r1&seat=0&token=t');
  });
  it('rejects other origins, other pages and incomplete links', () => {
    expect(parseInviteLink('https://evil.example/multiplayer.html#room=r1&seat=1&token=t', origin)).toBeNull();
    expect(parseInviteLink(`${origin}/guide.html#room=r1&seat=1&token=t`, origin)).toBeNull();
    expect(parseInviteLink(`${origin}/multiplayer.html#room=r1&seat=1`, origin)).toBeNull();
    expect(parseInviteLink('', origin)).toBeNull();
  });
});

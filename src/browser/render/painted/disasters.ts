// docs/design/art-gameplay-next.md phase 2 (A3): disasters painted into the landscape instead of red hatched debug hexes.
// - Fertile soil (沃土): deep rich ash-black or river-silt dark earth feathered into the ground, speckled with lush sprouts.
// - Warnings (预警期): subtle atmospheric omens (thick volcano smoke + glowing crater, swollen muddy riverbanks + rain veil,
//   darkening blizzard / sandstorm sky) plus a soft painterly outer perimeter so affected tiles still read clearly.
// - Active strikes (发生时): floodwater sheet washing over tiles with ripples & foam, volcanic lava streams & ash clouds,
//   directional wind-driven blizzard streaks and sandstorm waves (gently drifting when ambient animation is on).
import type { DisasterKind } from '../../../core/disasters.ts';
import type { Point } from '../../camera.ts';
import { neighbourIndexOf } from '../projection.ts';
import type { MapScene } from '../scene.ts';
import { DIRECTION_ANGLES, EDGE_CORNERS, alpha, bucket, corner, dab, hexPath, makeCanvas, noise, spriteCache, stream } from './kit.ts';
import { flagsFor } from './terrain.ts';

export type DisasterDrawArgs = {
  context: CanvasRenderingContext2D; centers: readonly Point[]; onscreen(p: Point): boolean;
  scene: MapScene; radius: number; squash: number; dpr: number;
  /** Optional ambient clock (ms) for gentle storm wind / lava / ripple motion. */
  ambient?: number;
};

type TileSprite = { canvas: HTMLCanvasElement; ox: number; oy: number };
const soilCache = spriteCache<TileSprite>(96);

/** Baked fertile soil patch (feathered dark ash or rich river-silt earth + lush green clover sprouts & wildflowers). */
function soilSprite(source: 'ash' | 'silt', food: number, variant: number, R: number, sq: number): TileSprite {
  const rich = food >= 2 ? 2 : 1, v = variant % 3;
  return soilCache.get(`soil|${source}|${rich}|${v}|${R}|${sq}`, () => {
    const w = R * 2.1, h = R * 2.1 * sq + R * .2, ox = w / 2, oy = h / 2;
    const { canvas, context: g } = makeCanvas(w, h);
    const rnd = stream((source === 'ash' ? 9103 : 9209) + rich * 73 + v * 199);
    g.save();
    hexPath(g, ox, oy, R * .94, sq); g.clip();
    // 1. Feathered rich dark earth wash (deeper and wider when food >= 2).
    const baseColor = source === 'ash' ? '#2F2824' : '#573B1C';
    const midColor = source === 'ash' ? '#463C34' : '#6E4C28';
    const boost = rich >= 2 ? .52 : .38;
    dab(g, ox, oy, R * .96, R * .9 * sq, baseColor, boost);
    for (let k = 0; k < 5; k++) {
      const dx = (rnd() - .5) * R * .7, dy = (rnd() - .5) * R * .65 * sq;
      dab(g, ox + dx, oy + dy, R * (.38 + rnd() * .26), R * (.34 + rnd() * .22) * sq, k % 2 ? baseColor : midColor, boost * .72);
    }
    // 2. Fine dark loam furrows / organic silt grain.
    g.lineCap = 'round';
    for (let k = 0; k < (rich >= 2 ? 10 : 7); k++) {
      const x = ox + (rnd() - .5) * R * 1.1, y = oy + (rnd() - .5) * R * .95 * sq, len = R * (.12 + rnd() * .16);
      g.beginPath(); g.moveTo(x - len / 2, y); g.quadraticCurveTo(x, y - R * .025, x + len / 2, y + R * .015);
      g.strokeStyle = alpha(source === 'ash' ? '#1E1815' : '#3C2710', .42); g.lineWidth = Math.max(1, R * .026); g.stroke();
    }
    // 3. Lush vivid green sprouts & tiny blossoms showing the soil's fertility.
    const tufts = rich >= 2 ? 12 : 7;
    for (let k = 0; k < tufts; k++) {
      const x = ox + (rnd() - .5) * R * 1.12, y = oy + (rnd() - .5) * R * .98 * sq, s = R * (.06 + rnd() * .045);
      const green = k % 3 === 0 ? '#96D85C' : k % 3 === 1 ? '#64B242' : '#4A9434';
      g.strokeStyle = green; g.lineWidth = Math.max(1, R * .022);
      g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x - s * .3, y - s * .6, x - s * .55, y - s * .82);
      g.moveTo(x, y); g.quadraticCurveTo(x + s * .25, y - s * .65, x + s * .5, y - s * .92); g.stroke();
      if (rich >= 2 && k % 3 === 0) {
        g.beginPath(); g.arc(x + s * .1, y - s * .85, Math.max(1, R * .024), 0, Math.PI * 2);
        g.fillStyle = k % 2 ? '#F6E27C' : '#FFF7E0'; g.fill();
      }
    }
    g.restore();
    return { canvas, ox, oy };
  });
}

/** v28 §1-C: fertile soil painted as deep rich dark earth with lush green sprouts (under roads and improvements). */
export function drawSoilPainted(d: DisasterDrawArgs): void {
  const { context: g, centers, radius, scene, squash, dpr } = d;
  const list = scene.disasters?.soil;
  if (!list?.length) return;
  const R = bucket(radius * dpr), k = radius / R;
  for (const item of list) {
    const p = centers[item.index];
    if (!d.onscreen(p)) continue;
    const sprite = soilSprite(item.source, item.food, item.index, R, squash);
    g.drawImage(sprite.canvas, p.x - sprite.ox * k, p.y - sprite.oy * k, sprite.canvas.width * k, sprite.canvas.height * k);
  }
}

/** Draws a soft painterly perimeter ONLY along the outer boundary of a set of disaster hexes (never a grid of hatched cells). */
function outerRim(g: CanvasRenderingContext2D, d: DisasterDrawArgs, tileSet: ReadonlySet<number>, outerColor: string, innerColor: string, dash: number[] = []) {
  const { centers, radius, squash, scene } = d;
  const path = new Path2D(), inset = radius * .06;
  for (const index of tileSet) {
    const p = centers[index];
    if (!d.onscreen(p)) continue;
    for (let dir = 0; dir < 6; dir++) {
      const other = neighbourIndexOf(scene, index, dir);
      if (other >= 0 && tileSet.has(other)) continue;
      const [a, b] = EDGE_CORNERS[dir], angle = DIRECTION_ANGLES[dir];
      const nx = -Math.cos(angle) * inset, ny = -Math.sin(angle) * squash * inset;
      const pa = corner(p, radius, squash, a), pb = corner(p, radius, squash, b);
      path.moveTo(pa.x + nx, pa.y + ny); path.lineTo(pb.x + nx, pb.y + ny);
    }
  }
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.strokeStyle = outerColor; g.lineWidth = Math.max(3, radius * .17); g.stroke(path);
  g.setLineDash(dash);
  g.strokeStyle = innerColor; g.lineWidth = Math.max(1.3, radius * .055); g.stroke(path);
  g.setLineDash([]);
  g.restore();
}

/** Warning omen: thickening dark smoke & crater glow (volcano), muddy swollen rivers & rain (flood), or darkening storm front. */
function drawWarningTile(g: CanvasRenderingContext2D, d: DisasterDrawArgs, index: number, kind: DisasterKind, center: boolean, t: number) {
  const p = d.centers[index], R = d.radius, sq = d.squash;
  const flags = flagsFor(d.scene);
  g.save();
  if (kind === 'eruption') {
    // Ashy sky haze and drifting embers over threatened tiles.
    hexPath(g, p.x, p.y, R * .98, sq); g.clip();
    dab(g, p.x, p.y, R * 1.15, R * 1.05 * sq, '#38251C', center ? .34 : .2);
    for (let k = 0; k < (center ? 7 : 4); k++) {
      const a = noise(index * 41 + k, 1) * Math.PI * 2;
      const dist = R * (.15 + noise(index * 41 + k, 2) * .62);
      const drift = (t * .008 + k * 5) % (R * .22);
      g.beginPath(); g.arc(p.x + Math.cos(a) * dist + drift * .35, p.y + Math.sin(a) * dist * sq - drift, Math.max(1.1, R * .028), 0, Math.PI * 2);
      g.fillStyle = k % 2 ? 'rgba(255,152,66,.78)' : 'rgba(66,48,40,.52)'; g.fill();
    }
    g.restore();
    // On the volcano itself, paint a glowing crimson caldera fissure + thickening smoke plume above the hex clip.
    if (center) {
      g.save();
      dab(g, p.x, p.y - R * .34 * sq, R * .48, R * .3 * sq, '#FF6828', .48);
      dab(g, p.x, p.y - R * .36 * sq, R * .22, R * .14 * sq, '#FFD46A', .65);
      for (let k = 0; k < 4; k++) {
        const lift = (k / 4 + (t * .00022)) % 1;
        const sx = p.x + lift * R * .38 + Math.sin(lift * 5 + k) * R * .06;
        const sy = p.y - R * (.42 + lift * .95) * sq;
        dab(g, sx, sy, R * (.16 + lift * .24), R * (.12 + lift * .16), '#322925', (1 - lift) * .56);
      }
      g.restore();
    }
    return;
  }
  if (kind === 'flood') {
    // Turbid swollen muddy riverbanks + overcast raincloud shadow + fine slanting rain streaks.
    hexPath(g, p.x, p.y, R * .98, sq); g.clip();
    dab(g, p.x, p.y, R * 1.15, R * 1.05 * sq, '#2A3F4A', .2);
    const links = flags.rivers.get(index) ?? [0, 3];
    g.lineCap = 'round';
    for (const dir of links) {
      const angle = DIRECTION_ANGLES[dir], ex = p.x + Math.cos(angle) * R * .88, ey = p.y + Math.sin(angle) * R * .88 * sq;
      g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(ex, ey);
      g.strokeStyle = 'rgba(136,104,64,.58)'; g.lineWidth = Math.max(4, R * .38); g.stroke();
      g.strokeStyle = 'rgba(164,132,84,.48)'; g.lineWidth = Math.max(2, R * .2); g.stroke();
    }
    // Slanting dark rain threads.
    g.strokeStyle = 'rgba(208,228,242,.42)'; g.lineWidth = Math.max(.8, R * .02);
    for (let k = 0; k < 6; k++) {
      const rx = p.x + (noise(index * 19 + k, 3) - .5) * R * 1.5;
      const ry = p.y + ((noise(index * 19 + k, 4) + t * .0006) % 1 - .5) * R * 1.3 * sq;
      g.beginPath(); g.moveTo(rx, ry); g.lineTo(rx - R * .08, ry + R * .16); g.stroke();
    }
    g.restore();
    return;
  }
  // Gathering blizzard or sandstorm sky omen.
  hexPath(g, p.x, p.y, R * .98, sq); g.clip();
  const snow = kind === 'blizzard';
  dab(g, p.x, p.y, R * 1.18, R * 1.1 * sq, snow ? '#3A5372' : '#7E4E20', .24);
  g.lineCap = 'round';
  for (let k = 0; k < 5; k++) {
    const shift = ((noise(index * 23 + k, 5) + t * .0003) % 1 - .5) * R * 1.4;
    const y = p.y + (noise(index * 23 + k, 6) - .5) * R * 1.15 * sq;
    g.beginPath();
    g.moveTo(p.x + shift - R * .18, y + R * .06);
    g.quadraticCurveTo(p.x + shift, y - R * .03, p.x + shift + R * .18, y - R * .05);
    g.strokeStyle = snow ? 'rgba(236,246,255,.55)' : 'rgba(228,176,108,.55)';
    g.lineWidth = Math.max(1, R * .03); g.stroke();
  }
  g.restore();
}

/** Active storm: directional wind-driven snow bands (blizzard) or blowing ochre sand waves & dust ribbons (sandstorm). */
function drawStormTile(g: CanvasRenderingContext2D, d: DisasterDrawArgs, index: number, kind: 'blizzard' | 'sandstorm', t: number) {
  const p = d.centers[index], R = d.radius, sq = d.squash, snow = kind === 'blizzard';
  g.save();
  hexPath(g, p.x, p.y, R * .99, sq); g.clip();
  // Soft directional gradient veil (not a flat uniform grey sheet).
  const veil = g.createLinearGradient(p.x - R, p.y - R * sq, p.x + R, p.y + R * sq);
  if (snow) { veil.addColorStop(0, 'rgba(232,244,255,.68)'); veil.addColorStop(.55, 'rgba(194,218,242,.52)'); veil.addColorStop(1, 'rgba(138,168,202,.46)'); }
  else { veil.addColorStop(0, 'rgba(226,166,88,.62)'); veil.addColorStop(.55, 'rgba(182,110,44,.52)'); veil.addColorStop(1, 'rgba(128,72,26,.48)'); }
  g.fillStyle = veil; g.fillRect(p.x - R, p.y - R, R * 2, R * 2);
  // Directional wind-swept bands sloping from upper-right to lower-left (blizzard) or west-to-east swirling dunes (sandstorm).
  const phase = (t * .00065) % 1;
  g.lineCap = 'round';
  for (let k = 0; k < 8; k++) {
    const u = (noise(index * 31 + k, 1) + phase) % 1;
    const v = noise(index * 31 + k, 2);
    if (snow) {
      const x = p.x + (.65 - u * 1.4) * R, y = p.y + (v - .5) * R * 1.45 * sq + (u - .5) * R * .42;
      const len = R * (.28 + (k % 3) * .12);
      g.beginPath(); g.moveTo(x + len * .6, y - len * .34); g.quadraticCurveTo(x, y, x - len * .6, y + len * .34);
      g.strokeStyle = k % 2 ? 'rgba(255,255,255,.88)' : 'rgba(202,226,250,.72)';
      g.lineWidth = Math.max(1.2, R * (k % 3 === 0 ? .055 : .032)); g.stroke();
      // Wind-blown snow crystal fleck.
      g.beginPath(); g.arc(x - len * .2, y + len * .1, Math.max(1, R * .026), 0, Math.PI * 2);
      g.fillStyle = 'rgba(255,255,255,.92)'; g.fill();
    } else {
      const x = p.x + (u * 1.5 - .75) * R, y = p.y + (v - .5) * R * 1.45 * sq;
      const len = R * (.34 + (k % 3) * .14);
      g.beginPath();
      g.moveTo(x - len * .6, y + R * .06);
      g.bezierCurveTo(x - len * .15, y - R * .1, x + len * .2, y + R * .08, x + len * .6, y - R * .05);
      g.strokeStyle = k % 3 === 0 ? 'rgba(250,220,164,.82)' : k % 3 === 1 ? 'rgba(136,78,28,.64)' : 'rgba(218,148,74,.74)';
      g.lineWidth = Math.max(1.4, R * (k % 2 ? .06 : .036)); g.stroke();
    }
  }
  g.restore();
}

/** Active floodwater sheet or volcanic lava & ash fallout (drawn on the round the disaster struck). */
function drawActiveStrikeTile(g: CanvasRenderingContext2D, d: DisasterDrawArgs, index: number, kind: 'eruption' | 'flood', center: boolean, t: number) {
  const p = d.centers[index], R = d.radius, sq = d.squash;
  g.save();
  hexPath(g, p.x, p.y, R * .99, sq); g.clip();
  if (kind === 'flood') {
    // Translucent muddy-teal floodwater sheet washing across the ground.
    const sheet = g.createRadialGradient(p.x - R * .2, p.y - R * .15 * sq, R * .08, p.x, p.y, R * 1.05);
    sheet.addColorStop(0, 'rgba(92,152,164,.72)');
    sheet.addColorStop(.62, 'rgba(66,118,128,.64)');
    sheet.addColorStop(1, 'rgba(92,78,52,.66)');
    g.fillStyle = sheet; g.fillRect(p.x - R, p.y - R, R * 2, R * 2);
    // Concentric swirling ripples & pale foam crests.
    const drift = Math.sin(t * .002 + index) * R * .04;
    g.lineCap = 'round';
    for (let k = 0; k < 5; k++) {
      const rx = p.x + (noise(index * 47 + k, 1) - .5) * R * 1.1 + drift;
      const ry = p.y + (noise(index * 47 + k, 2) - .5) * R * .95 * sq;
      const len = R * (.16 + (k % 3) * .08);
      g.beginPath(); g.moveTo(rx - len, ry); g.quadraticCurveTo(rx, ry - R * .06, rx + len, ry + R * .02);
      g.strokeStyle = k % 2 ? 'rgba(232,248,252,.78)' : 'rgba(182,216,218,.52)';
      g.lineWidth = Math.max(1.1, R * .034); g.stroke();
    }
    g.restore();
    return;
  }
  // Volcanic eruption: dark basaltic ash blanket + incandescent lava streams on the volcano crater + glowing ash & embers on the ring.
  dab(g, p.x, p.y, R * 1.15, R * 1.05 * sq, '#261B18', center ? .62 : .44);
  const pulse = .86 + .14 * Math.sin(t * .004 + index);
  g.lineCap = 'round'; g.lineJoin = 'round';
  if (center) {
    // Dramatic molten lava channels streaming down the volcano slopes from the caldera.
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * Math.PI * 2 + .25;
      const x0 = p.x + Math.cos(a) * R * .08, y0 = p.y - R * .26 * sq;
      const x1 = p.x + Math.cos(a) * R * .84, y1 = p.y + Math.sin(a) * R * .74 * sq;
      const mx = (x0 + x1) / 2 - Math.sin(a) * R * .16, my = (y0 + y1) / 2 + Math.cos(a) * R * .12 * sq;
      g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo(mx, my, x1, y1);
      g.strokeStyle = 'rgba(30,16,12,.8)'; g.lineWidth = Math.max(3, R * .16); g.stroke();
      g.strokeStyle = `rgba(232,74,36,${(.9 * pulse).toFixed(2)})`; g.lineWidth = Math.max(2, R * .1); g.stroke();
      g.strokeStyle = `rgba(255,216,96,${(.94 * pulse).toFixed(2)})`; g.lineWidth = Math.max(1, R * .042); g.stroke();
    }
  } else {
    // Surrounding ash-fall ring: smoky ash drifts, scorched lava-rock splatter patches and falling glowing embers.
    for (let k = 0; k < 3; k++) {
      const dx = (noise(index * 61 + k, 1) - .5) * R * .85, dy = (noise(index * 61 + k, 2) - .5) * R * .75 * sq;
      dab(g, p.x + dx, p.y + dy, R * .34, R * .26 * sq, '#1E1614', .45);
      dab(g, p.x + dx, p.y + dy, R * .14, R * .1 * sq, '#D84A24', .42 * pulse);
    }
  }
  for (let k = 0; k < (center ? 10 : 7); k++) {
    const ex = p.x + (noise(index * 53 + k, 3) - .5) * R * 1.45;
    const ey = p.y + (noise(index * 53 + k, 4) - .5) * R * 1.25 * sq;
    g.beginPath(); g.arc(ex, ey, Math.max(1.2, R * (k % 3 === 0 ? .038 : .026)), 0, Math.PI * 2);
    g.fillStyle = k % 3 === 0 ? '#FFE282' : k % 3 === 1 ? '#FF6E32' : 'rgba(56,44,38,.78)'; g.fill();
  }
  g.restore();
  if (center) {
    // Billowing ash-and-fire column over the erupting caldera.
    g.save();
    dab(g, p.x, p.y - R * .35 * sq, R * .6, R * .38 * sq, '#FF5C24', .62);
    for (let k = 0; k < 5; k++) {
      const lift = (k / 5 + t * .00028) % 1;
      dab(g, p.x + lift * R * .45, p.y - R * (.4 + lift * 1.1) * sq, R * (.22 + lift * .3), R * (.16 + lift * .2), '#2A201D', (1 - lift) * .68);
    }
    g.restore();
  }
}

/** v28 §1-C painted disasters: active storms, active flood/eruption strikes, and atmospheric warning omens (no red hatching). */
export function drawDisastersPainted(d: DisasterDrawArgs): void {
  const ledger = d.scene.disasters;
  if (!ledger) return;
  const storms = ledger.storms, warnings = ledger.warnings, strikes = ledger.strikes ?? [];
  if (!storms.length && !warnings.length && !strikes.length) return;
  const g = d.context, t = d.ambient ?? 0;
  g.save();
  // 1. Active floodwaters & volcanic lava/ash (from strikes this round).
  if (strikes.length) {
    const byKind = new Map<'eruption' | 'flood', Set<number>>();
    for (const item of strikes) {
      if (!d.onscreen(d.centers[item.index])) continue;
      drawActiveStrikeTile(g, d, item.index, item.kind, item.center, t);
      let set = byKind.get(item.kind);
      if (!set) { set = new Set(); byKind.set(item.kind, set); }
      set.add(item.index);
    }
    for (const [kind, set] of byKind) {
      outerRim(g, d, set, kind === 'flood' ? 'rgba(42,96,112,.38)' : 'rgba(180,52,24,.45)', kind === 'flood' ? 'rgba(206,242,248,.72)' : 'rgba(255,156,74,.82)');
    }
  }
  // 2. Active blizzards & sandstorms.
  if (storms.length) {
    const byKind = new Map<'blizzard' | 'sandstorm', Set<number>>();
    for (const item of storms) {
      if (!d.onscreen(d.centers[item.index])) continue;
      drawStormTile(g, d, item.index, item.kind, t);
      let set = byKind.get(item.kind);
      if (!set) { set = new Set(); byKind.set(item.kind, set); }
      set.add(item.index);
    }
    for (const [kind, set] of byKind) {
      outerRim(g, d, set, kind === 'blizzard' ? 'rgba(116,154,198,.42)' : 'rgba(142,80,28,.45)', kind === 'blizzard' ? 'rgba(240,248,255,.82)' : 'rgba(244,202,138,.78)');
    }
  }
  // 3. Announced disaster warnings: subtle atmospheric omens + soft outer contour (never red hatched hexes).
  if (warnings.length) {
    const byKind = new Map<DisasterKind, Set<number>>();
    for (const item of warnings) {
      if (!d.onscreen(d.centers[item.index])) continue;
      drawWarningTile(g, d, item.index, item.kind, item.center, t);
      let set = byKind.get(item.kind);
      if (!set) { set = new Set(); byKind.set(item.kind, set); }
      set.add(item.index);
    }
    const rimColors: Record<DisasterKind, readonly [string, string]> = {
      eruption: ['rgba(168,54,28,.35)', 'rgba(244,140,72,.82)'],
      flood: ['rgba(52,96,114,.35)', 'rgba(154,206,222,.82)'],
      blizzard: ['rgba(94,132,178,.35)', 'rgba(220,238,255,.82)'],
      sandstorm: ['rgba(146,88,34,.35)', 'rgba(238,186,116,.82)'],
    };
    for (const [kind, set] of byKind) {
      const [outer, inner] = rimColors[kind];
      outerRim(g, d, set, outer, inner, [d.radius * .22, d.radius * .14]);
    }
  }
  g.restore();
}

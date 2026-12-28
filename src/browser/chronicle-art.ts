// docs/design/art-gameplay-next.md phase 3 (G4): procedural 绘卷 mini-illustrations for chronicle entries.
// Drawn offscreen with watercolor/ink washes matching painted/kit.ts, cached as data URLs for instant timeline rendering.
export type ChronicleKind =
  | 'cityFounded'
  | 'firstContact'
  | 'firstBattle'
  | 'wonder'
  | 'eraAdvance'
  | 'cityLost'
  | 'cityRecaptured'
  | 'deficit';

const cache = new Map<string, string>();
const W = 288, H = 180;

function fallbackSvg(kind: ChronicleKind, accent: string): string {
  const symbol: Record<ChronicleKind, string> = {
    cityFounded: '⚑', firstContact: '◈', firstBattle: '⚔', wonder: '♛',
    eraAdvance: '☀', cityLost: '✕', cityRecaptured: '★', deficit: '⚠',
  };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 144 90"><rect width="144" height="90" rx="6" fill="#efe3c6" stroke="#b99e70" stroke-width="2"/><circle cx="72" cy="45" r="26" fill="${accent}" fill-opacity="0.22"/><text x="72" y="53" text-anchor="middle" font-size="24" fill="#3d2f22">${symbol[kind]}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function drawParchmentBase(ctx: CanvasRenderingContext2D, skyTop: string, skyBottom: string, ground: string): void {
  const sky = ctx.createLinearGradient(0, 0, 0, H * 0.68);
  sky.addColorStop(0, skyTop);
  sky.addColorStop(1, skyBottom);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);
  // Subtle parchment paper wash
  ctx.fillStyle = 'rgba(239, 227, 198, 0.24)';
  ctx.fillRect(0, 0, W, H);
  // Distant rolling hills
  ctx.fillStyle = ground;
  ctx.beginPath();
  ctx.moveTo(0, H * 0.66);
  ctx.quadraticCurveTo(W * 0.28, H * 0.52, W * 0.56, H * 0.64);
  ctx.quadraticCurveTo(W * 0.82, H * 0.72, W, H * 0.58);
  ctx.lineTo(W, H);
  ctx.lineTo(0, H);
  ctx.closePath();
  ctx.fill();
  // Foreground earth band
  ctx.fillStyle = 'rgba(72, 56, 36, 0.14)';
  ctx.beginPath();
  ctx.moveTo(0, H * 0.78);
  ctx.quadraticCurveTo(W * 0.45, H * 0.72, W, H * 0.8);
  ctx.lineTo(W, H);
  ctx.lineTo(0, H);
  ctx.closePath();
  ctx.fill();
}

function drawScrollFrame(ctx: CanvasRenderingContext2D, sealChar: string, sealColor: string): void {
  ctx.strokeStyle = 'rgba(122, 92, 54, 0.45)';
  ctx.lineWidth = 3;
  ctx.strokeRect(5, 5, W - 10, H - 10);
  ctx.strokeStyle = 'rgba(182, 145, 86, 0.32)';
  ctx.lineWidth = 1;
  ctx.strokeRect(10, 10, W - 20, H - 20);
  // Corner ink seal
  ctx.fillStyle = sealColor;
  ctx.fillRect(W - 36, 14, 22, 22);
  ctx.strokeStyle = 'rgba(248, 238, 212, 0.75)';
  ctx.lineWidth = 1;
  ctx.strokeRect(W - 34, 16, 18, 18);
  ctx.fillStyle = '#fbf2db';
  ctx.font = 'bold 13px serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(sealChar, W - 25, 25.5);
}

function drawHouse(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, roof: string, wall = '#e9dcc0'): void {
  ctx.fillStyle = wall;
  ctx.strokeStyle = '#3d2f22';
  ctx.lineWidth = 1.6;
  ctx.fillRect(x, y - h, w, h);
  ctx.strokeRect(x, y - h, w, h);
  ctx.fillStyle = roof;
  ctx.beginPath();
  ctx.moveTo(x - 4, y - h);
  ctx.lineTo(x + w * 0.5, y - h - h * 0.62);
  ctx.lineTo(x + w + 4, y - h);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawBanner(ctx: CanvasRenderingContext2D, x: number, y: number, poleH: number, color: string, flip = false): void {
  ctx.strokeStyle = '#3d2f22';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x, y - poleH);
  ctx.stroke();
  const dir = flip ? -1 : 1;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - poleH + 2);
  ctx.lineTo(x + dir * 24, y - poleH + 8);
  ctx.lineTo(x + dir * 18, y - poleH + 13);
  ctx.lineTo(x + dir * 24, y - poleH + 18);
  ctx.lineTo(x, y - poleH + 20);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#3d2f22';
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

function drawSmokePlume(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, scale = 1): void {
  ctx.fillStyle = color;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.arc(x + i * 7 * scale, y - i * 11 * scale, (7 + i * 4.5) * scale, 0, Math.PI * 2);
    ctx.fill();
  }
}

function paintVignette(ctx: CanvasRenderingContext2D, kind: ChronicleKind, accent: string, variant: string): void {
  switch (kind) {
    case 'cityFounded': {
      const tiles = variant.split(',');
      const coast = tiles.includes('ocean'), snow = tiles.includes('snow'), desert = tiles.includes('desert');
      drawParchmentBase(ctx, coast || snow ? '#9ecdd4' : '#f6e4b8', '#f3ead0', snow ? '#dae2de' : desert ? '#d9ae71' : '#8fa870');
      // Six skyline positions correspond to the six visible neighbours.
      tiles.forEach((biome, i) => {
        const x = [144, 35, 71, 107, 181, 217, 253][i], y = 109 + (i % 3) * 5;
        const peak = (w: number, h: number, color: string) => {
          ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(x - w, y); ctx.lineTo(x, y - h); ctx.lineTo(x + w, y); ctx.fill();
        };
        if (biome === 'mountain' || biome === 'volcano' || biome === 'snow') {
          peak(44, 65 + i * 3, biome === 'volcano' ? '#99543e' : '#768583');
          ctx.fillStyle = biome === 'volcano' ? '#f69952' : '#fcf3df';
          ctx.beginPath(); ctx.moveTo(x - 10, y - 48 - i * 3); ctx.lineTo(x, y - 65 - i * 3); ctx.lineTo(x + 10, y - 48 - i * 3); ctx.fill();
        } else if (biome === 'forest') {
          for (let j = -1; j <= 1; j++) {
            ctx.save(); ctx.translate(j * 13, j * j * 8); peak(17, 56 - j * j * 12, j ? '#527f62' : '#305d4d'); ctx.restore();
          }
        } else if (biome === 'grassland' || biome === 'desert') {
          ctx.fillStyle = biome === 'desert' ? '#c18c49' : '#77975c';
          ctx.beginPath(); ctx.ellipse(x, y, 33, 9 + i * 2, 0, Math.PI, 2 * Math.PI); ctx.fill();
        }
      });
      if (coast) {
        ctx.fillStyle = '#589caa'; ctx.beginPath(); ctx.moveTo(0, 150); ctx.quadraticCurveTo(180, 165, W, 96);
        ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.fill();
        ctx.fillStyle = '#e0f3e5'; for (let j = 0; j < 5; j++) ctx.fillRect(55 + j * 40, 161 - j * j, 23, 2);
      }
      // Warm morning sun
      const sun = ctx.createRadialGradient(84, 52, 4, 84, 52, 54);
      sun.addColorStop(0, 'rgba(248, 200, 96, 0.85)');
      sun.addColorStop(1, 'rgba(248, 200, 96, 0)');
      ctx.fillStyle = sun;
      ctx.beginPath(); ctx.arc(84, 52, 54, 0, Math.PI * 2); ctx.fill();
      // Cluster of cottages & banner
      drawSmokePlume(ctx, 134, 96, 'rgba(246, 240, 224, 0.58)', 0.8);
      drawHouse(ctx, 94, 132, 26, 22, '#c86e4b');
      drawHouse(ctx, 124, 134, 34, 28, '#b85c3a');
      drawHouse(ctx, 164, 133, 24, 20, '#c87e4b');
      drawBanner(ctx, 141, 108, 40, accent);
      drawScrollFrame(ctx, '建', '#3b7355');
      break;
    }
    case 'firstContact': {
      drawParchmentBase(ctx, '#d9e7eb', '#f1e7cf', '#98ac7c');
      // Winding scroll road
      ctx.strokeStyle = '#c4a472';
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(40, H);
      ctx.bezierCurveTo(100, 146, 180, 140, 244, H);
      ctx.stroke();
      // Two facing banners
      drawBanner(ctx, 96, 138, 56, accent, false);
      drawBanner(ctx, 192, 138, 56, '#c25444', true);
      // Soft clouds
      ctx.fillStyle = 'rgba(255, 250, 238, 0.72)';
      ctx.beginPath(); ctx.ellipse(144, 46, 44, 12, 0, 0, Math.PI * 2); ctx.fill();
      drawScrollFrame(ctx, '逢', '#3f6e8a');
      break;
    }
    case 'firstBattle': {
      drawParchmentBase(ctx, '#e6b898', '#f0dec2', '#8f7d60');
      // Crimson tension flash
      const glow = ctx.createRadialGradient(144, 96, 8, 144, 96, 72);
      glow.addColorStop(0, 'rgba(218, 86, 52, 0.55)');
      glow.addColorStop(1, 'rgba(218, 86, 52, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);
      // Crossed lances/blades
      ctx.strokeStyle = '#3d2f22';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(96, 136); ctx.lineTo(192, 54); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(192, 136); ctx.lineTo(96, 54); ctx.stroke();
      // Impact starburst
      ctx.fillStyle = '#f8d26a';
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        const r = i % 2 === 0 ? 22 : 9;
        const px = 144 + Math.cos(a) * r, py = 95 + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath(); ctx.fill();
      drawScrollFrame(ctx, '战', '#a83c32');
      break;
    }
    case 'wonder': {
      drawParchmentBase(ctx, '#e8d7a4', '#f6edd4', '#869a74');
      // Radiant sanctuary halo
      const halo = ctx.createRadialGradient(144, 72, 10, 144, 72, 86);
      halo.addColorStop(0, 'rgba(255, 226, 128, 0.9)');
      halo.addColorStop(0.55, 'rgba(224, 174, 72, 0.35)');
      halo.addColorStop(1, 'rgba(224, 174, 72, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath(); ctx.arc(144, 72, 86, 0, Math.PI * 2); ctx.fill();
      // Terraced monumental spire
      ctx.fillStyle = '#efe2c4';
      ctx.strokeStyle = '#4a3824';
      ctx.lineWidth = 2;
      ctx.fillRect(92, 128, 104, 16); ctx.strokeRect(92, 128, 104, 16);
      ctx.fillRect(108, 108, 72, 20); ctx.strokeRect(108, 108, 72, 20);
      ctx.fillStyle = '#d6a543';
      ctx.beginPath();
      ctx.moveTo(118, 108); ctx.lineTo(144, 46); ctx.lineTo(170, 108); ctx.closePath();
      ctx.fill(); ctx.stroke();
      drawScrollFrame(ctx, '奇', '#a87a24');
      break;
    }
    case 'eraAdvance': {
      drawParchmentBase(ctx, '#cfe0ea', '#f7e5b6', '#8aa37c');
      // Rising dawn arch
      const dawn = ctx.createRadialGradient(144, 118, 10, 144, 118, 92);
      dawn.addColorStop(0, 'rgba(255, 224, 122, 0.92)');
      dawn.addColorStop(1, 'rgba(255, 224, 122, 0)');
      ctx.fillStyle = dawn;
      ctx.beginPath(); ctx.arc(144, 118, 92, Math.PI, 0); ctx.fill();
      ctx.strokeStyle = '#9c7128';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(144, 126, 62, Math.PI * 1.08, Math.PI * -0.08); ctx.stroke();
      // Stylized distant birds
      ctx.strokeStyle = '#4a3a28';
      ctx.lineWidth = 1.8;
      for (const [bx, by] of [[104, 62], [128, 48], [174, 58]]) {
        ctx.beginPath();
        ctx.moveTo(bx - 8, by + 3); ctx.quadraticCurveTo(bx - 4, by - 3, bx, by + 1);
        ctx.quadraticCurveTo(bx + 4, by - 3, bx + 8, by + 3);
        ctx.stroke();
      }
      drawScrollFrame(ctx, '纪', '#9d6b1f');
      break;
    }
    case 'cityLost': {
      drawParchmentBase(ctx, '#6e6460', '#c4a992', '#6f6556');
      drawSmokePlume(ctx, 138, 100, 'rgba(54, 46, 42, 0.72)', 1.25);
      // Breached battlements
      ctx.fillStyle = '#9c8f7a';
      ctx.strokeStyle = '#362a20';
      ctx.lineWidth = 2;
      ctx.fillRect(86, 110, 44, 34); ctx.strokeRect(86, 110, 44, 34);
      ctx.fillRect(156, 116, 46, 28); ctx.strokeRect(156, 116, 46, 28);
      // Fallen pole
      ctx.strokeStyle = '#362a20'; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(132, 144); ctx.lineTo(166, 118); ctx.stroke();
      drawScrollFrame(ctx, '失', '#78342e');
      break;
    }
    case 'cityRecaptured': {
      drawParchmentBase(ctx, '#d4e2d8', '#f5e4b8', '#7d9b6c');
      // Intact citadel wall & freshly raised banner
      ctx.fillStyle = '#ded2b6';
      ctx.strokeStyle = '#3d2f22';
      ctx.lineWidth = 2;
      ctx.fillRect(88, 106, 112, 38); ctx.strokeRect(88, 106, 112, 38);
      drawHouse(ctx, 118, 108, 52, 30, '#3a6c82');
      drawBanner(ctx, 144, 80, 46, accent);
      drawScrollFrame(ctx, '复', '#2f6d5c');
      break;
    }
    case 'deficit': {
      drawParchmentBase(ctx, '#7e564a', '#cfa98a', '#7c6954');
      // Empty treasury chest and tilted scale silhouette
      ctx.fillStyle = '#5e4532';
      ctx.strokeStyle = '#36261a';
      ctx.lineWidth = 2;
      ctx.fillRect(102, 106, 84, 38); ctx.strokeRect(102, 106, 84, 38);
      ctx.fillStyle = '#2d2017';
      ctx.fillRect(108, 112, 72, 12);
      ctx.strokeStyle = '#b44834';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(116, 88); ctx.lineTo(172, 72); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(144, 62); ctx.lineTo(144, 102); ctx.stroke();
      drawScrollFrame(ctx, '赤', '#9b3c2d');
      break;
    }
  }
}

/** Returns a cached data URL for the given chronicle milestone illustration. */
export function chronicleArtUrl(kind: ChronicleKind, variant = '', accent = '#3a7a62'): string {
  const key = `${kind}:${variant}:${accent}`;
  const hit = cache.get(key);
  if (hit) return hit;
  if (typeof document === 'undefined') {
    const url = fallbackSvg(kind, accent);
    cache.set(key, url);
    return url;
  }
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const url = fallbackSvg(kind, accent);
    cache.set(key, url);
    return url;
  }
  paintVignette(ctx, kind, accent, variant);
  const url = canvas.toDataURL('image/png');
  cache.set(key, url);
  return url;
}

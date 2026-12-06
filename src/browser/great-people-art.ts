// docs/design/art-gameplay-next.md phase 4 (G5, v28): original procedural 绘卷 character card art for all 20 named Great People.
// Drawn offscreen on parchment with watercolor washes, gold/ink borders, category seal and unique motif illustration (no portraits reused).
import { GREAT_PERSON_CATEGORY_INFO } from '../content/great-people.ts';
import type { GreatPersonDefinition, GreatPersonMotif } from '../content/great-people.ts';

const cache = new Map<string, string>();
const W = 280, H = 160;

function fallbackSvg(person: GreatPersonDefinition): string {
  const cat = GREAT_PERSON_CATEGORY_INFO[person.category];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 80"><rect width="140" height="80" rx="6" fill="#efe2c4" stroke="${person.accent}" stroke-width="2"/><circle cx="70" cy="40" r="24" fill="${person.accent}" fill-opacity="0.22"/><text x="70" y="46" text-anchor="middle" font-size="20" fill="#3a2c1e">${cat.seal}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function drawCardBackdrop(ctx: CanvasRenderingContext2D, accent: string, seal: string): void {
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#f5ead0');
  bg.addColorStop(0.55, '#ebd9b3');
  bg.addColorStop(1, '#dfc594');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Watercolor wash halo
  const halo = ctx.createRadialGradient(W * 0.5, H * 0.52, 8, W * 0.5, H * 0.52, 108);
  halo.addColorStop(0, `${accent}55`);
  halo.addColorStop(0.6, `${accent}1e`);
  halo.addColorStop(1, `${accent}00`);
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, W, H);

  // Subtle decorative cloud bands
  ctx.fillStyle = 'rgba(255, 250, 236, 0.45)';
  ctx.beginPath(); ctx.ellipse(52, 34, 42, 10, -0.1, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.ellipse(224, 126, 46, 11, 0.08, 0, Math.PI * 2); ctx.fill();

  // Ornate concentric frame
  ctx.strokeStyle = 'rgba(84, 62, 38, 0.55)';
  ctx.lineWidth = 3;
  ctx.strokeRect(6, 6, W - 12, H - 12);
  ctx.strokeStyle = `${accent}aa`;
  ctx.lineWidth = 1.4;
  ctx.strokeRect(11, 11, W - 22, H - 22);

  // Corner seal
  ctx.fillStyle = accent;
  ctx.fillRect(W - 40, 16, 24, 24);
  ctx.strokeStyle = 'rgba(255, 246, 224, 0.8)';
  ctx.lineWidth = 1.1;
  ctx.strokeRect(W - 38, 18, 20, 20);
  ctx.fillStyle = '#fff8e6';
  ctx.font = 'bold 14px serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(seal, W - 28, 28.5);
}

function drawMotif(ctx: CanvasRenderingContext2D, motif: GreatPersonMotif, accent: string): void {
  const cx = W * 0.5, cy = H * 0.52;
  ctx.save();
  ctx.strokeStyle = '#382a1c';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  switch (motif) {
    case 'scroll': {
      // Unfurled bamboo scroll + green stalk
      ctx.fillStyle = '#fbf2db'; ctx.lineWidth = 2.2;
      ctx.fillRect(cx - 56, cy - 28, 112, 56); ctx.strokeRect(cx - 56, cy - 28, 112, 56);
      ctx.fillStyle = '#7e5530';
      ctx.fillRect(cx - 64, cy - 33, 10, 66); ctx.strokeRect(cx - 64, cy - 33, 10, 66);
      ctx.fillRect(cx + 54, cy - 33, 10, 66); ctx.strokeRect(cx + 54, cy - 33, 10, 66);
      ctx.strokeStyle = '#3c7a52'; ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(cx - 28, cy + 20); ctx.lineTo(cx - 22, cy - 18); ctx.stroke();
      ctx.fillStyle = '#5ca36c';
      ctx.beginPath(); ctx.ellipse(cx - 10, cy - 8, 12, 4, -0.4, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(cx - 32, cy, 11, 3.5, 0.5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(70,54,36,0.55)'; ctx.lineWidth = 1.6;
      for (let i = 0; i < 4; i++) { ctx.beginPath(); ctx.moveTo(cx + 6 + i * 11, cy - 16); ctx.lineTo(cx + 6 + i * 11, cy + 14); ctx.stroke(); }
      break;
    }
    case 'astrolabe': {
      ctx.lineWidth = 2.4; ctx.strokeStyle = '#9c7128';
      ctx.beginPath(); ctx.arc(cx, cy, 42, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = accent; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.ellipse(cx, cy, 42, 16, 0.45, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(cx, cy, 42, 16, -0.45, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#e8b948'; ctx.beginPath(); ctx.arc(cx, cy, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      break;
    }
    case 'helix': {
      ctx.lineWidth = 3;
      for (let s = 0; s < 2; s++) {
        ctx.strokeStyle = s === 0 ? accent : '#c48636';
        ctx.beginPath();
        for (let t = -58; t <= 58; t += 4) {
          const y = cy + Math.sin(t * 0.085 + s * Math.PI) * 24;
          if (t === -58) ctx.moveTo(cx + t, y); else ctx.lineTo(cx + t, y);
        }
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(60,44,28,0.5)'; ctx.lineWidth = 1.6;
      for (let t = -44; t <= 44; t += 16) {
        const y1 = cy + Math.sin(t * 0.085) * 24, y2 = cy - Math.sin(t * 0.085) * 24;
        ctx.beginPath(); ctx.moveTo(cx + t, y1); ctx.lineTo(cx + t, y2); ctx.stroke();
      }
      break;
    }
    case 'observatory': {
      ctx.fillStyle = '#e7d7b4'; ctx.lineWidth = 2.2;
      ctx.fillRect(cx - 34, cy + 4, 68, 30); ctx.strokeRect(cx - 34, cy + 4, 68, 30);
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.arc(cx, cy + 4, 34, Math.PI, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = '#e6b84c'; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(cx + 12, cy - 16); ctx.lineTo(cx + 42, cy - 38); ctx.stroke();
      ctx.fillStyle = '#fff5cf';
      for (const [sx, sy] of [[cx - 52, cy - 28], [cx - 38, cy - 42], [cx + 50, cy - 22]]) {
        ctx.beginPath(); ctx.arc(sx, sy, 3, 0, Math.PI * 2); ctx.fill();
      }
      break;
    }
    case 'masonry': {
      ctx.lineWidth = 2;
      const colors = ['#b48a62', '#9e744e', '#c69d74'];
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) {
          const x = cx - 54 + col * 27 + (row % 2 ? 12 : 0), y = cy + 20 - row * 18;
          ctx.fillStyle = colors[(row + col) % 3];
          ctx.fillRect(x, y, 24, 15); ctx.strokeRect(x, y, 24, 15);
        }
      }
      ctx.strokeStyle = '#382a1c'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx - 42, cy - 22); ctx.lineTo(cx + 42, cy - 22); ctx.lineTo(cx, cy - 44); ctx.closePath(); ctx.stroke();
      break;
    }
    case 'waterwheel': {
      ctx.fillStyle = 'rgba(72, 140, 168, 0.35)';
      ctx.fillRect(cx - 64, cy + 18, 128, 22);
      ctx.strokeStyle = '#744b28'; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(cx, cy, 34, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 2.4;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * 40, cy + Math.sin(a) * 40); ctx.stroke();
      }
      ctx.fillStyle = '#d6a448'; ctx.beginPath(); ctx.arc(cx, cy, 8, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'dome': {
      ctx.fillStyle = '#e7dac0'; ctx.lineWidth = 2.2;
      ctx.fillRect(cx - 50, cy + 8, 100, 26); ctx.strokeRect(cx - 50, cy + 8, 100, 26);
      ctx.fillStyle = '#4e8a7d';
      ctx.beginPath(); ctx.arc(cx, cy + 8, 42, Math.PI, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#d8a846';
      ctx.beginPath(); ctx.moveTo(cx, cy - 46); ctx.lineTo(cx - 5, cy - 32); ctx.lineTo(cx + 5, cy - 32); ctx.closePath(); ctx.fill();
      for (let k = -34; k <= 34; k += 17) { ctx.beginPath(); ctx.moveTo(cx + k, cy + 8); ctx.lineTo(cx + k, cy + 34); ctx.stroke(); }
      break;
    }
    case 'monument': {
      ctx.fillStyle = '#e8d7b2'; ctx.lineWidth = 2;
      ctx.fillRect(cx - 52, cy + 20, 104, 14); ctx.strokeRect(cx - 52, cy + 20, 104, 14);
      ctx.fillRect(cx - 34, cy + 4, 68, 16); ctx.strokeRect(cx - 34, cy + 4, 68, 16);
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.moveTo(cx - 18, cy + 4); ctx.lineTo(cx, cy - 46); ctx.lineTo(cx + 18, cy + 4); ctx.closePath(); ctx.fill(); ctx.stroke();
      break;
    }
    case 'ship': {
      ctx.fillStyle = 'rgba(72, 132, 162, 0.42)';
      ctx.fillRect(cx - 68, cy + 20, 136, 18);
      ctx.fillStyle = '#8b5732'; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(cx - 48, cy + 12); ctx.lineTo(cx + 48, cy + 12); ctx.lineTo(cx + 34, cy + 28); ctx.lineTo(cx - 34, cy + 28); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 4, cy + 12); ctx.lineTo(cx - 4, cy - 40); ctx.stroke();
      ctx.fillStyle = '#fbf2da';
      ctx.beginPath(); ctx.moveTo(cx - 4, cy - 36); ctx.quadraticCurveTo(cx + 32, cy - 16, cx + 24, cy + 8); ctx.lineTo(cx - 4, cy + 8); ctx.closePath(); ctx.fill(); ctx.stroke();
      break;
    }
    case 'scales': {
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(cx, cy + 32); ctx.lineTo(cx, cy - 34); ctx.moveTo(cx - 44, cy - 22); ctx.lineTo(cx + 44, cy - 22); ctx.stroke();
      for (const sx of [-42, 42]) {
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(cx + sx, cy - 22); ctx.lineTo(cx + sx - 12, cy + 6); ctx.moveTo(cx + sx, cy - 22); ctx.lineTo(cx + sx + 12, cy + 6); ctx.stroke();
        ctx.fillStyle = '#d8a93e';
        ctx.beginPath(); ctx.arc(cx + sx, cy + 6, 14, 0, Math.PI); ctx.closePath(); ctx.fill(); ctx.stroke();
      }
      ctx.fillStyle = '#a47426'; ctx.fillRect(cx - 22, cy + 28, 44, 8); ctx.strokeRect(cx - 22, cy + 28, 44, 8);
      break;
    }
    case 'compass': {
      ctx.lineWidth = 2.4; ctx.fillStyle = '#fbf1d6';
      ctx.beginPath(); ctx.arc(cx, cy, 40, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#b93f32';
      ctx.beginPath(); ctx.moveTo(cx, cy - 32); ctx.lineTo(cx + 9, cy); ctx.lineTo(cx - 9, cy); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#3b5d7a';
      ctx.beginPath(); ctx.moveTo(cx, cy + 32); ctx.lineTo(cx + 9, cy); ctx.lineTo(cx - 9, cy); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#e5bc54'; ctx.beginPath(); ctx.arc(cx, cy, 6, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'vault': {
      ctx.fillStyle = '#9a6b24'; ctx.lineWidth = 2.4;
      ctx.fillRect(cx - 46, cy - 18, 92, 50); ctx.strokeRect(cx - 46, cy - 18, 92, 50);
      ctx.fillStyle = '#d4a33a';
      ctx.beginPath(); ctx.arc(cx, cy - 18, 46, Math.PI, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#f8df84';
      for (const [gx, gy] of [[-22, 6], [-8, 12], [8, 8], [22, 12]]) {
        ctx.beginPath(); ctx.arc(cx + gx, cy + gy, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      break;
    }
    case 'halberd': {
      ctx.lineWidth = 3.2;
      ctx.beginPath(); ctx.moveTo(cx - 42, cy + 34); ctx.lineTo(cx + 42, cy - 34); ctx.moveTo(cx + 42, cy + 34); ctx.lineTo(cx - 42, cy - 34); ctx.stroke();
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.arc(cx, cy, 18, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#f5d678'; ctx.beginPath(); ctx.arc(cx, cy, 7, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'banner': {
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx - 26, cy + 36); ctx.lineTo(cx - 26, cy - 40); ctx.stroke();
      ctx.fillStyle = accent; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(cx - 26, cy - 36); ctx.lineTo(cx + 44, cy - 22); ctx.lineTo(cx + 26, cy - 6); ctx.lineTo(cx + 44, cy + 10); ctx.lineTo(cx - 26, cy + 14); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#f6d674'; ctx.beginPath(); ctx.arc(cx + 4, cy - 11, 9, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'fortress': {
      ctx.fillStyle = '#b4a58c'; ctx.lineWidth = 2.2;
      ctx.fillRect(cx - 52, cy - 10, 104, 42); ctx.strokeRect(cx - 52, cy - 10, 104, 42);
      for (let x = cx - 52; x <= cx + 36; x += 22) { ctx.fillRect(x, cy - 24, 14, 14); ctx.strokeRect(x, cy - 24, 14, 14); }
      ctx.fillStyle = '#4e3927';
      ctx.beginPath(); ctx.arc(cx, cy + 32, 16, Math.PI, 0); ctx.closePath(); ctx.fill();
      break;
    }
    case 'crown': {
      ctx.fillStyle = '#dfae3e'; ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(cx - 44, cy + 22); ctx.lineTo(cx - 52, cy - 18); ctx.lineTo(cx - 20, cy + 2);
      ctx.lineTo(cx, cy - 32); ctx.lineTo(cx + 20, cy + 2); ctx.lineTo(cx + 52, cy - 18); ctx.lineTo(cx + 44, cy + 22);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#c43b30'; ctx.beginPath(); ctx.arc(cx, cy - 4, 7, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'brush': {
      ctx.strokeStyle = '#3a7a6a'; ctx.lineWidth = 10;
      ctx.beginPath(); ctx.moveTo(cx - 54, cy + 18); ctx.bezierCurveTo(cx - 18, cy - 28, cx + 18, cy + 26, cx + 54, cy - 14); ctx.stroke();
      ctx.strokeStyle = '#4b3420'; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.moveTo(cx - 32, cy + 34); ctx.lineTo(cx + 26, cy - 28); ctx.stroke();
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.ellipse(cx + 32, cy - 32, 10, 5, -0.7, 0, Math.PI * 2); ctx.fill();
      break;
    }
    case 'flute': {
      ctx.strokeStyle = '#9a7a42'; ctx.lineWidth = 8;
      ctx.beginPath(); ctx.moveTo(cx - 56, cy + 16); ctx.lineTo(cx + 56, cy - 16); ctx.stroke();
      ctx.fillStyle = '#382a1c';
      for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.arc(cx + i * 16, cy - i * 4.5, 2.5, 0, Math.PI * 2); ctx.fill(); }
      ctx.strokeStyle = accent; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.arc(cx + 12, cy - 28, 7, 0, Math.PI * 2); ctx.moveTo(cx + 19, cy - 28); ctx.lineTo(cx + 19, cy - 46); ctx.stroke();
      break;
    }
    case 'loom': {
      ctx.lineWidth = 2.2;
      const bands = [accent, '#d4a348', '#4c8e7c', '#c76452'];
      for (let i = 0; i < 4; i++) {
        ctx.fillStyle = bands[i];
        ctx.fillRect(cx - 46, cy - 24 + i * 14, 92, 10);
      }
      ctx.strokeStyle = '#4c3520'; ctx.lineWidth = 3;
      ctx.strokeRect(cx - 50, cy - 28, 100, 62);
      break;
    }
    case 'poem': {
      ctx.fillStyle = '#fbf3de'; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.ellipse(cx, cy, 52, 34, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = accent; ctx.lineWidth = 2;
      for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.moveTo(cx + i * 14, cy - 20); ctx.lineTo(cx + i * 14, cy + 20); ctx.stroke(); }
      ctx.fillStyle = '#c84b3e'; ctx.beginPath(); ctx.arc(cx - 34, cy + 18, 6, 0, Math.PI * 2); ctx.fill();
      break;
    }
  }
  ctx.restore();
}

/** Returns a cached procedural 绘卷 card illustration data URL for a named Great Person. */
export function greatPersonCardArt(person: GreatPersonDefinition): string {
  const hit = cache.get(person.id);
  if (hit) return hit;
  if (typeof document === 'undefined') {
    const url = fallbackSvg(person);
    cache.set(person.id, url);
    return url;
  }
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const url = fallbackSvg(person);
    cache.set(person.id, url);
    return url;
  }
  drawCardBackdrop(ctx, person.accent, GREAT_PERSON_CATEGORY_INFO[person.category].seal);
  drawMotif(ctx, person.motif, person.accent);
  const url = canvas.toDataURL('image/png');
  cache.set(person.id, url);
  return url;
}

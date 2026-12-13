import { Buffer } from 'node:buffer';
/** LAN builds use self-drawn heraldic markers. Only the filenames of private art are read. */
import { chromium } from 'playwright';
import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export async function fieldArt(root, dest) {
  const publicDir = join(root, 'public');
  for (const name of ['buildings', 'map-art', 'trainers']) {
    cpSync(join(publicDir, name), join(dest, name), { recursive: true });
  }
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const names = readdirSync(join(publicDir, 'sprites'), { recursive: true }).filter(s => /\.(png|webp)$/.test(s));
    for (const name of names) {
      const id = parseInt(basename(name), 10);
      const data = await page.evaluate(({ id, name }) => {
        const canvas = globalThis.document.createElement('canvas');
        const large = name.endsWith('webp'), size = large ? 192 : 96;
        const c = canvas.getContext('2d');
        canvas.width = canvas.height = size;
        c.scale(size / 100, size / 100);
        c.translate(50, 50);
        const hue = (id * 137) % 360;
        const disk = (radius, color) => {
          c.beginPath(); c.arc(0, 0, radius, 0, Math.PI * 2); c.fillStyle = color; c.fill();
        };
        disk(46, '#332619'); disk(42, '#ffe6a0'); disk(38, 'hsl(' + hue + ' 43% 30%)');
        c.beginPath();
        const points = 4 + id % 5;
        for (let n = 0; n < points * 2; n++) {
          const r = n % 2 ? 13 : 30, a = n * Math.PI / points;
          c.lineTo(Math.sin(a) * r, -Math.cos(a) * r);
        }
        c.closePath(); c.fillStyle = '#ffdf86'; c.fill();
        disk(9, '#fff5d6'); disk(6, 'hsl(' + hue + ' 60% 43%)');
        return canvas.toDataURL(large ? 'image/webp' : 'image/png').split(',')[1];
      }, { id, name });
      const file = join(dest, 'sprites', name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(data, 'base64'));
    }
    const leaders = readdirSync(join(publicDir, 'leaders')).filter(name => name.endsWith('.svg'));
    mkdirSync(join(dest, 'leaders'));
    leaders.forEach((name, index) => {
      const hue = (index * 137) % 360;
      const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M9 9H91V47Q89 78 50 94Q11 78 9 47Z" fill="hsl(${hue},40%,32%)" stroke="#f5d890" stroke-width="6"/><path fill="#f5d890" d="M50 17L58 40L80 48L58 56L50 80L42 56L20 48L42 40Z"/></svg>`;
      writeFileSync(join(dest, 'leaders', name), art);
    });
    return { sprites: names.length, leaders: leaders.length };
  } finally { await browser.close(); }
}

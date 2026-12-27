"""After model.py: /usr/bin/python3 tools/painted/finish.py /path/to/raw/models.png"""
import random, json, sys
from pathlib import Path
from math import sin, cos
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageChops

out = Path(__file__).resolve().parents[2] / 'public/map-art/blender'
(out / 'ground').mkdir(parents=True, exist_ok=True)
rng = np.random.default_rng(2626)
random.seed(8623)
rand = random.randrange
pick = random.choice
cells = []


def save(im, name):
    im.save(out / (name + '.webp'), quality=87, method=5)


def atlas(name, tiles, cols, rows, unit):
    size = tiles[0][1].width
    sheet = Image.new('RGBA', (cols * size, rows * size))
    for i, (key, tile) in enumerate(tiles):
        a = np.array(tile.getchannel('A'))
        t = np.clip((np.minimum(np.arange(size), np.arange(size)[::-1])-4)/(size*.075), 0, 1)
        tile.putalpha(Image.fromarray(np.uint8(a*t[:, None]*t[None, :])))
        x, y = i % cols * size, i // cols * size
        sheet.paste(tile, (x, y))
        cells.append(dict(atlas=name, id=key, x=x, y=y, w=size, h=size, pad=4,
                          ax=size//2, ay=round(size*.625) if unit == 8 else size//2, unit=unit))
    save(sheet, name)


study = Image.open(sys.argv[1]).convert('RGBA')
models = []
names = json.loads(Path(sys.argv[1]).with_suffix('.json').read_text())
assert len(names) == 60 and study.size == (3072, 5120)
for i, key in enumerate(names):
    # The plain biome id belongs to the city skirt, not the model.
    if key == 'volcano':
        key = 'fireMountain'
    x, y = i % 6 * 512, i // 6 * 512
    tile = study.crop((x, y, x+512, y+512)).convert('RGBa').resize((340, 340), Image.Resampling.LANCZOS).convert('RGBA')
    rgba = np.array(tile)
    a = rgba[:, :, 3].astype(float)
    solid = np.clip((a-151)/100, 0, 1)
    rgba[:, :, :3] = np.maximum(rgba[:, :, :3], (1-solid[:, :, None])*[28, 51, 42])
    # Only shadows project southeast of the base. Mask faint spill from the
    # preceding row/column, feathering the tail before it reaches the gutter.
    yy, xx = np.mgrid[:340, :340]
    tail = np.clip((168 - np.maximum(abs(xx-170), abs(yy-170))) / 59, 0, 1)
    shadow = tail * np.clip((yy-112)/32, 0, 1) * np.clip((xx-48)/36, 0, 1)
    rgba[:, :, 3] = 255*(.29*np.clip((a-21)/132, 0, 1)*np.maximum(shadow, solid)+.71*solid)
    edge = Image.fromarray(np.uint8((a > 215)*125))
    outline = Image.new('RGBA', tile.size, '#4c341f')
    outline.putalpha(ImageChops.subtract(edge.filter(ImageFilter.MaxFilter(5)), edge))
    models.append((key, Image.alpha_composite(outline, Image.fromarray(rgba))))
atlas('flora-atlas', models[:36], 6, 6, 8)
atlas('relief-atlas', models[36:], 6, 4, 8)


def noise(n, m=None):
    # Resample the central period with full support on both sides.
    field = rng.normal(size=(m or n, n)).astype('f')
    return np.asarray(Image.fromarray(np.tile(field, (3, 3))).resize(
        (1536, 1536), Image.Resampling.BICUBIC).crop((512, 512, 1024, 1024)))


for key, tone, dye in [
    ('grass', [174, 192, 95], [37, 23, 7]), ('forest', [117, 158, 79], [31, 19, 6]),
    ('snow', [222, 236, 231], [17, 12, 7]), ('desert', [235, 190, 115], [14, 23, 23]),
    ('rock', [174, 161, 123], [21, 22, 19]), ('water', [35, 139, 157], [16, 33, 19]),
    ('paper-tile', [164, 140, 98], [13, 11, 9])]:
    patch = .57*noise(4)+.26*noise(11)+.13*noise(34)+.07*noise(93)
    grain = noise(64, 121)*3+noise(194)*2.8+rng.normal(0, 1.42, (512, 512))
    image = Image.fromarray(np.uint8(np.clip(tone+patch[:, :, None]*dye+grain[:, :, None], 0, 255)))
    d = ImageDraw.Draw(image, 'RGBA')
    for j in range(880 if key == 'paper-tile' else 1450):
        x, y = rand(512), rand(512)
        w, h = rand(2, 8), rand(2, 9)
        colour = pick(['#ffefb543', '#e2efa445', '#3457273e'])
        if key == 'water':
            w, h, colour = w*2, 2, pick(['#bbfff573', '#11456646', '#c2ffef4b'])
        elif key not in ('grass', 'forest'):
            w, h, colour = w*2, 1, pick(['#fff6cf32', '#6139221c'])
        if key == 'paper-tile':
            h, w = rand(-5, 6), rand(2, 10)
            colour = pick(['#ffedba24', '#4e2e101a'])
        for u in (x-512, x, x+512):
            for v in (y-512, y, y+512):
                d.line([(u-w, v-h//2), (u, v), (u+w, v-h)], colour, 1+j%2)
    save(image, key if key == 'paper-tile' else 'ground/'+key)


def shore(tone, wall=False):
    im = Image.new('RGBA', (256, 256))
    d = ImageDraw.Draw(im)
    for offset, width, colour in [(-20, 48, '#5f783c85'), (-7, 35, tone), (10, 16, '#6e947a94'),
                                  (21, 17, '#64cbb6aa'), (18, 5, '#e5fff0d2'), (38, 2, '#d9ffee90')]:
        d.line([(x, 128+offset+sin(x*.06)*3+cos(x*.18)*1.8+rand(3)) for x in range(256)], colour, width)
    for i in range(370):
        x, y = rand(256), rand(104, 157)
        d.ellipse((x, y, x+rand(1, 6), y+2), pick(['#f5e9be97', '#69503345', '#ffe9af86']))
    if wall:
        for x in range(0, 256, 20):
            y = rand(108, 118)
            d.rounded_rectangle((x, y, x+21, y+27), 5, '#564738')
            d.rounded_rectangle((x, y, x+19, y+19), 4, tone, '#e5cc9c', 2)
    return im.filter(ImageFilter.GaussianBlur(1.2))


coasts = [('coast-'+k, shore(c)) for k, c in zip(['sand', 'rock', 'snow', 'volcanic'],
          ['#edce8aff', '#b8a380ff', '#e6f0f2ff', '#6a5951ff'])]
for key in ['flowers', 'dune', 'drift', 'reeds', 'lilypads']:
    im = Image.new('RGBA', (256, 256))
    d = ImageDraw.Draw(im)
    for i in range(24):
        x, y = rand(42, 205), rand(100, 195)
        if key in ('dune', 'drift'):
            d.arc((x-40, y-16, x+40, y+22), 195, 331, '#fff4c9c0' if key == 'dune' else '#ffffffcc', 4)
        elif key == 'lilypads':
            d.pieslice((x-13, y-8, x+13, y+8), 15, 340, '#6b9d41', '#b7cb77')
        else:
            h = rand(15, 85)
            d.line((x, y, x-6, y-h), '#607127', 4)
            d.ellipse((x-14, y-h-9, x+1, y-h+6), pick(['#ffde71', '#f5f1ca', '#ed996b']) if key == 'flowers' else '#815434')
    coasts.append((key, im))
atlas('shore-ground-atlas', coasts, 4, 4, 2)
skirts = []
for key, color in zip('grassland forest desert snow mountain volcano'.split(),
                      ['#a8b55c', '#698845', '#e7bc72', '#dae4e1', '#a19073', '#755449']):
    im = Image.new('RGBA', (256, 256))
    d = ImageDraw.Draw(im)
    d.ellipse((26, 30, 240, 240), '#402e1d75')
    d.ellipse((17, 17, 231, 228), color)
    d.ellipse((33, 37, 222, 217), '#4939219c')
    for i in range(180):
        x = 128+int(101*cos(i*2.4))+rand(-7, 7)
        y = 128+int(99*sin(i*2.4))+rand(-7, 7)
        d.ellipse((x-5, y-4, x+6, y+5), pick([color, '#dec58795', '#5e472c70']))
    skirts.append((key, im.filter(ImageFilter.GaussianBlur(3))))
atlas('citadel-skirts', skirts+[('sun', shore('#d6ae79', True)), ('shade', shore('#92816a', True))], 4, 2, 2)
assert len({cell['id'] for cell in cells}) == len(cells) == 77
(out/'atlas-manifest.json').write_text(json.dumps(cells, indent=2)+'\n')

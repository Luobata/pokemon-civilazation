# 素材许可

仓库所有者于 2026-11-20 决定：本项目**原创**的美术素材按 [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/legalcode) 贡献到公共领域。在法律允许的范围内，作者放弃对这些作品的全部著作权及相关权利；任何人都可以复制、修改、分发和商用，无需署名。

## 适用范围（CC0）

- `public/citadels/` 的三阶微缩城邦为项目原创，用 Blender 4.3.2 的 Cycles 渲染，由初叶镇 Demo 生成。
- `public/map-art/blender/` 为项目原创。36 格植被和 24 格地貌复用该 Demo 的光照、机位和材质，制作脚本见 `tools/painted/model.py`、`finish.py` 和 `register.py`。水彩地表、纸纹、岸缘和城邦裙边采用程序绘制。
- 两张新增图集含八处自然奇观、十种改良和五种区域。徽章、图集和去外圈灌木的三阶城邦均由项目原创模型在 Blender 4.3.2 中本地渲染，采用 CC0 1.0。
- `public/map-art/`：绘卷地图素材（树木、地形、海岸、城镇、地标）
- `public/buildings/`：建筑像素图和六枚绘卷微缩建筑徽章。
- `public/trainers/`：联盟训练家原创头像
- 代码中以调色板网格或 SVG 路径形式编写的原创图标与图案：`src/browser/ui-icons.ts`（含绘卷矢量图标）、`src/browser/map-icons.ts` 等的图形数据，以及胜利路线横幅、对战台背景等程序绘制的原创美术

## 不适用（不是本项目的作品，CC0 不覆盖）

- `public/sprites/`：宝可梦像素图与官方插画，来自 PokeAPI/sprites，图片版权属于 The Pokémon Company / Nintendo / Game Freak / Creatures，来源和提交见各目录的 `manifest.json`。
- `public/leaders/`：领袖头像。画是本项目手绘的，但画的是宝可梦系列里的官方角色（小刚、小霞等），角色形象属于 The Pokémon Company，所以本项目无法、也不把它们贡献到公共领域。
- 宝可梦名称、角色、物种设定等一切宝可梦相关的知识产权。
- 源代码不用 CC0：仓库所有者于 2026-11-20 决定源代码采用 **MIT 许可**，见仓库根目录的 `LICENSE`。MIT 同样不覆盖上面列出的宝可梦相关内容。

## 重建暖润绘卷图集

使用 Blender 4.3.2、Python 3、NumPy 和 Pillow。在仓库根目录执行以下命令，原始渲染留在临时目录。检查轮廓、阴影、透明边和切片后再更新受审清单。

```sh
work=$(mktemp -d)
blender --background --factory-startup --threads 4 --python-exit-code 1 --python tools/painted/model.py -- "$work"
python3 tools/painted/finish.py "$work/raw/models.png"
# source 指向已增强的初叶镇原版 model.py，只读使用。
for step in pilot rest 1 2 3; do
  blender -b -t 4 --python-exit-code 1 -P tools/painted/miniatures.py -- "$work" "$source" "$step"
done
python3 tools/painted/pack-miniatures.py "$work" all
python3 tools/painted/register.py
```

# 安卓横屏客户端、手机布局与局域网预览

> 目标：像宝可梦自走棋（PokeTactics docs/72–74）那样，给宝可梦 × 文明做一个**横屏**安卓客户端：
> 打开即进入游戏，返回键 / 边缘侧滑不会误退，原来在游戏页面之外的内容（训练家手册、联机大厅、图例、设置等）移进游戏里。
> 范围：网页里的手机层（`src/browser/shell/client.ts`、`src/mobile.css` 等）、局域网预览服务（`tools/preview/`）、
> Android 壳 App（`apps/android/`、`tools/android/`）、真机 E2E（`tools/android/shell_e2e.py`）。不改玩法规则与数值；桌面网页版布局不变。
>
> 素材边界：物种精灵图来自开源 / 社区素材（见 README「已知限制」与 `ASSETS-LICENSE.md`），**预览只在公司内网 / VPN 内提供，不要把端口映射到公网**，
> APK 也只在内网下载页分发，不上架、不外发。

下文 `<开发机IP>` 指预览机的局域网地址（`hostname -I` 第一项，`install.sh` 结束时会打印），`<VPN-IP>` 指它的 VPN 地址（云真机只能访问 VPN 地址）。
自走棋的预览（8820/8821、8830/8831）、服务、CA 与签名都**没有动**；文明使用独立的端口、服务、CA、包名与签名。

## 1. 总览

```
手机（横屏）
 └─ 宝可梦文明.apk  com.luobata.pokeciv（apps/android，Kotlin WebView 壳）
     ├─ 锁定横屏 sensorLandscape · 沉浸式全屏 · 常亮 · 返回键 / 侧滑由壳接管
     ├─ 连不上服务器 → 原生错误页「连不上游戏服务器」（重试 / 设置地址）；断网 → 原生横幅
     └─ WebView 加载 https://<开发机IP>:8861/?client=android
            │  （App 内置预览 CA，只信任这台机器的地址）
开发机
 └─ systemd --user: pokemon-civ-preview.service（tools/preview/server.ts，Node 22，无依赖）
     ├─ http :8860 / https :8861 → 生产构建（vite build）的静态文件
     ├─ /api/*  同进程的多人权威服务（server/server.ts），联机与页面同源
     ├─ /app    APK 下载页，/app/PokemonCiv.apk，/ca.crt，/healthz
     └─ pokemon-civ-preview-update.timer：每 2 分钟跟随分支，构建成功后原子切换
```

## 2. 网页里的手机层（客户端结构）

### 2.1 何时启用

`src/browser/shell/client.ts` 的 `decideClientMode()`（单测 `tests/core/client-mode.test.ts`）：

| 条件 | 结果 |
|---|---|
| 壳 App（UA 含 `PokemonCivShell/<版本>`，或 `?client=android`） | 手机布局 + `client-shell` |
| `?layout=phone` / `?layout=desktop` | 强制手机 / 桌面布局（调试用） |
| 触屏（`pointer: coarse`）且视口短边 ≤ 600px | 手机布局（手机浏览器直接打开也能玩） |
| 其他（桌面、带鼠标的小窗口、平板） | **桌面布局，完全不变** |

启用时给 `<html>` 加 `layout-phone`（壳内另加 `client-shell`）。`src/mobile.css` 在样式表最后加载，**每条规则都以 `html.layout-phone` 开头**，
桌面页面匹配不到任何一条；手机层的 DOM（抽屉把手、地图按钮、游戏内页面、菜单入口）也只在手机模式下插入。
验证：同一种子 1280×800 桌面截图与改动前逐像素一致（差异 0 像素）；`tests/browser/mobile-client.spec.ts` 的桌面用例断言没有手机类名、启动器仍是 10 个入口、手册链接仍是新标签页。

### 2.2 文件与分层

| 文件 | 负责 |
|---|---|
| `src/browser/shell/client.ts` | 模式判定；抽屉、地图按钮、游戏内页面、菜单入口；返回键桥 `window.PokemonCivShell`；自动存档与「继续上局」；长按结束回合；联机页的 `installPageClient()` |
| `src/mobile.css` | 横屏手机布局（一行 HUD、全屏地图、滑出抽屉、浮动按钮、全屏页面、触控尺寸） |
| `src/browser/shell/input.ts` | 地图双指捏合缩放（以两指中点为锚点，同时平移）；触屏点按容差 8px；长按（`contextmenu`）后的抬手不再算点击 |
| `src/browser/main.ts` | 给手机层的钩子：选中对象、操作模式、缩放、居中、存读档、只读 `probe`（E2E 用于瞄准真实点击） |
| `src/browser/screens.ts` | `ScreenId` 增加 `guide / multiplayer / settings / legend`（只在手机模式下存在） |
| `src/guide/main.ts` + `src/guide.css` | `guide.html?embed=1`：嵌入游戏时隐藏「返回游戏」链接，两栏、目录项 40px 高 |
| `src/browser/multiplayer.ts` + `src/multiplayer.css` | 联机大厅的手机布局、「← 返回单机游戏」、API 默认同源（非回环地址时） |

### 2.3 横屏手机布局与触控

* **HUD 一行 44px**：轮次、金币、科研、维护、精灵球；系统入口只显示图标（每个 40×40），放不下时横向滚动，「菜单」固定在最右。
* **地图铺满全屏**：单指拖动平移，**双指捏合缩放**，左下角浮动按钮「居中 / 放大 / 缩小」（44px 圆钮）；桌面的地图工具栏隐藏（开关移到「设置」）。
* **上下文抽屉（原右侧侧边栏）**：改为从右侧滑出的面板（宽 `min(400px, 46vw)`），左缘有「详情 / 收起」把手。
  选中城市 / 单位 / 地块时自动滑出，并把选中对象平移到抽屉左侧的可见区域；进入攻击 / 移动 / 设施区选点等模式时自动收起，方便点地图；取消选择时收起。
* **单位操作条**：每个按钮 ≥ 48px，位于回合按钮上方（不与待办条重叠），快捷键角标在触屏上隐藏，悬停提示改为不显示。
* **结束回合**：点「下一回合」照旧先带你去待办；**长按 0.6 秒直接结束回合**（触屏没有 Shift+点击，提示条显示「长按：跳过待办，直接结束回合」）。
* **文案**：选中提示里的「右键」在手机上显示为「长按」（长按远处格子 = 设置多回合前往路标，与桌面右键相同）。
* **开局目标**默认折叠成左上角小标签；吐司、通知位于 HUD 下方；所有全屏页面铺满屏幕，关闭钮 44px，内容区可滚动。
* 手机浏览器竖屏打开时显示「请横屏游玩」（壳 App 锁定横屏，不会出现）。

### 2.4 自动存档与「继续上局」

游戏存档原本只有手动「保存」（`localStorage`）。App 可能随时在后台被系统回收，所以手机 / 壳模式下：
页面进入后台（`visibilitychange` / `pagehide`）和每次结束回合后，把当前对局写到 `pokemon-civilization-autosave`；
下次打开时底部弹出「发现上次未完成的对局（第 N 轮）· 继续上局 / 开始新局」。手动存档槽位不受影响。
壳的「清除网页缓存」只清 HTTP 缓存，不清 `localStorage`。

### 2.5 返回键桥

壳 App 收到任何返回（按键、手势、预测性返回）都只调用 `window.PokemonCivShell.onBack()`，**从不** `WebView.goBack()`。网页按层级关掉最上面的一层：

1. 打开的 `<dialog>`（宣战确认、对局结束等）→ 派发 `cancel`；必须回答的对话框（停战提议拦截了 `cancel`）返回 `false`；
2. 游戏浮层（战斗回放、阵容选择、训练家卡片、道馆 / 挑战卡、战斗预览、术语卡、操作菜单）→ 复用游戏已有的 Esc 处理；
3. 打开的全屏页面（研究、规章、菜单、手册、设置、图例、联机…）→ 关闭；
4. 操作模式 / 选中对象 → 游戏的 Esc（取消目标 → 取消模式 → 取消选择）；
5. 展开的抽屉 → 收起；
6. 什么都没有 → 返回 `false`，壳弹出原生「退出游戏？」（继续游戏 / 退出；不在游戏首页时多一个「回到游戏」）。确认框上再按返回 = 关闭确认框。

联机大厅页面只处理 1–2，其余返回 `false`（壳提供「回到游戏」）。

## 3. 移植清单：原来不在游戏里的内容

| 原位置 | 内容 | 玩家需要？ | 移植后（手机 / 壳） | 桌面网页版 |
|---|---|---|---|---|
| `index.html` 右侧侧边栏 `#context-drawer` | 选中城市 / 单位 / 地块 / 中立营地面板 | 是 | 游戏内滑出抽屉，自动跟随选中，可收起 | 不变 |
| `index.html` 地图工具栏 | 居中、地块产出、移动动画、跳过动画 | 是 | 居中 → 地图浮动按钮；产出 / 动画开关 → 「设置」；跳过动画随回放出现 | 不变 |
| `index.html` 左下「图例」 | 地块产出、群系、阵营图例 | 是 | 菜单 →「地图图例」全屏页面 | 不变 |
| `index.html` 左上开局目标 | 开局目标 | 是 | 默认折叠为小标签，点开查看 | 不变 |
| `guide.html`（新标签页） | 训练家手册：规则、数值表、领袖详解 | 是 | 菜单 →「训练家手册」游戏内页面（`guide.html?embed=1`，可搜索）；菜单里「领袖详解」等链接直接跳到对应章节 | 仍是新标签页 |
| `multiplayer.html`（离开游戏） | 联机大厅：建房、邀请、加入 | 是 | 菜单 →「联机对战」：说明、「进入联机大厅」、粘贴邀请链接「加入」；大厅页有「← 返回单机游戏」，API 默认用预览服务同源 `/api` | 不变 |
| 菜单 → 音频 / 画风 / 地图视角 | 设置 | 是 | 菜单 →「设置」页面（同一套控件，原监听器不变），另含客户端版本、「服务器地址与壳设置」（打开壳的设置页）、重新加载 | 不变 |
| 菜单 → 存档 | 保存 / 读档 / 导出 / 导入 | 是 | 菜单首行「快速保存」+ 原控件；导出在壳内走系统「另存为」（`saveFile` 桥），导入用系统文件选择器；另有自动存档 | 不变 |
| 菜单 → 键盘操作 | 键盘帮助 | 否（触屏） | 手机上隐藏 | 不变 |
| `audit.html` | 系统说明与隔离沙盒审计台 | 否（开发工具） | 不移植；在「设置」里连点版本号 7 次打开开发者选项后，菜单底部「开发、命令回放与调试」抽屉里可进入 | 不变（`?dev=1`） |
| `editor.html` | 隔离内容编辑器 | 否（开发工具） | 同上，放在隐藏的开发者选项里 | 不变 |
| 开发抽屉 `?dev=1` | 诊断覆盖层、上帝视角、命令回放 | 否 | 同上 | 不变 |

## 4. 局域网预览服务（`tools/preview/`）

| 项 | 值 |
|---|---|
| 游戏 | `http://<开发机IP>:8860/`，`https://<开发机IP>:8861/`（安全上下文；App 默认用这个） |
| APK 下载页 | `http://<开发机IP>:8860/app`（用 http，手机浏览器不需要先装证书就能下载） |
| 其他 | `/app/PokemonCiv.apk`、`/app/PokemonCiv.json`（版本、构建时间、提交、默认地址、APK 与签名证书 SHA-256）、`/ca.crt`、`/healthz` |
| 多人 | `/api/*` 由同一进程的 `server/server.ts` 处理（与页面同源），房间存档在 `~/.local/share/pokemon-civ-preview/saves` |
| 代码 | 独立 worktree `~/luobata/pokemon-civilazation-preview`（detached），跟随 `PREVIEW_BRANCH` |
| 构建 | `npm ci`（仅锁文件变化时）→ `vite build` 到新目录 → 原子切换 `www/current`；构建失败继续服务旧版本；保留最近 3 份 |
| 证书 | 独立的「Pokemon Civ Preview CA」，**名称约束**只能为这台机器的局域网 / VPN IP、`127.0.0.1`、`localhost` 签证书；`ca.key` 权限 600，不进仓库 |
| 配置 / 单元 | `~/.config/pokemon-civ-preview/env`；`pokemon-civ-preview.service` + `pokemon-civ-preview-update.{service,timer}`（systemd --user） |

```sh
tools/preview/install.sh                                  # 幂等：端口检查、worktree、证书、首次构建、单元
PREVIEW_BRANCH=main tools/preview/install.sh              # 改为跟随 main（本分支合入后执行）
loginctl enable-linger "$USER"                            # 一次：不登录也开机自启
systemctl --user status pokemon-civ-preview               # 状态与当前提交
journalctl --user -u pokemon-civ-preview-update -f        # 自动更新记录
systemctl --user start pokemon-civ-preview-update         # 立即检查更新
curl -s http://127.0.0.1:8860/healthz                     # 当前服务的提交与构建
systemctl --user disable --now pokemon-civ-preview pokemon-civ-preview-update.timer   # 停用
```

当前（PR 未合入）预览跟随 `feat/android-landscape-client`；合入后用上面的命令改回 `main`。worktree 有人改过文件时拒绝更新，不会覆盖。

## 5. Android 壳 App（`apps/android/`）

| 能力 | 实现 |
|---|---|
| 包名 / 名称 / 图标 | `com.luobata.pokeciv`「宝可梦文明」；原创自适应图标（六角地块上的城堡、旗帜、河流与叶子，游戏配色），矢量绘制，无官方标志与角色；预览图 `apps/android/icon/icon-512.png` |
| 横屏 | `screenOrientation="sensorLandscape"`（左右横屏都行）；设置页可改为跟随系统 |
| 全屏 | 沉浸式隐藏状态栏 / 导航栏，侧滑临时唤出后自动隐藏；挖孔区留黑边 |
| 常亮 | `FLAG_KEEP_SCREEN_ON` |
| 返回 / 侧滑 | `enableOnBackInvokedCallback` + 始终启用的 `OnBackPressedCallback` → `PokemonCivShell.onBack()`（§2.5）；1.2 秒无应答或页面未加载 → 「退出游戏？」 |
| 边缘防误触 | 左右边缘竖直居中 200dp 的带内排除系统手势（`setSystemGestureExclusionRects`），拖地图贴边不会触发返回；设置页可关 |
| 离线 / 断网 | 主文档加载失败、5xx、证书错误或 15 秒连不上 → 原生「连不上游戏服务器」（重试 / 设置地址）；运行中断网 → 顶部横幅「网络已断开，恢复后自动重连」，恢复后若在错误页自动重载 |
| JS 桥 | `WebViewCompat.addWebMessageListener("PokemonCivNative")`，只注入到配置地址的来源；消息 `openSettings` / `vibrate` / `ready` / `exit` / `saveFile`；加载后调用 `PokemonCivShell.setNative({version, versionCode})` |
| 隐藏设置 | **两指同时按住屏幕 2 秒**，或错误页「设置地址」，或游戏「设置」→「服务器地址与壳设置」：服务器地址、跟随系统方向、边缘防误触、恢复默认、清除网页缓存（保留存档） |
| 证书 | 构建时把预览 CA 公钥打包进 network security config，只对上述地址信任它并允许明文；其他域名仅 https + 系统 CA |
| 其他 | 文本缩放 100%、媒体免手势播放、站外链接交给系统浏览器、文件选择（导入存档）、渲染进程崩溃自动重建 WebView |

### 构建、签名、发布

```sh
tools/android/setup_sdk.sh      # 一次：JDK 17 与 Android SDK（与自走棋共用 ~/.local/share/jdk、~/.local/share/android-sdk）
tools/android/build.sh          # 构建并发布到预览：http://<开发机IP>:8860/app
tools/android/build.sh --no-publish
SHELL_URL=https://<VPN-IP>:8861/?client=android tools/android/build.sh   # 换默认地址（例如给 VPN 用户）
```

* 工具链：AGP / Gradle wrapper / Kotlin（见 `apps/android/*.gradle.kts`），compileSdk / targetSdk 36，minSdk 26。
* debug 变体（WebView 可远程调试，真机 E2E 需要），用**固定自签名 key** 签名：`~/.config/pokemon-civ-android/shell.jks` + `keystore.properties`（权限 600，首次构建自动生成，**不进仓库，请自行备份**；丢了 key 新 APK 无法覆盖安装，只能先卸载）。
* 版本：`versionCode` = 提交数，`versionName` = `1.0.<提交数>`（工作区有未提交改动时带 `-dev`）。
* 发布到 `~/.local/share/pokemon-civ-preview/app/`，下载页显示版本、构建时间、提交、默认地址、APK 与签名证书 SHA-256。

## 6. 安装与更新（手机上一步一步）

1. 手机连公司 Wi-Fi（或 VPN），用 Chrome 打开 `http://<开发机IP>:8860/app`（VPN：`http://<VPN-IP>:8860/app`），点「下载 PokemonCiv.apk」。
   Chrome 提示「无法安全地下载文件」→「保留」；「文件可能有害」→「仍然下载」（内网 http 下载 APK 的正常提示）。
2. 下载完成点「打开」（或通知栏 / Chrome「下载内容」里的 APK）。
3. 首次安装提示不允许未知来源 →「设置」→ 打开「允许来自此来源的应用」→ 返回 →「安装」。Play 保护提示时点「更多详情」→「仍然安装」。
4. 打开「宝可梦文明」：横屏全屏，直接进入游戏（不需要装证书）。VPN 用户首次会看到「连不上游戏服务器」：点「设置地址」，填 `https://<VPN-IP>:8861/?client=android`，「保存并重新加载」。
5. **网页内容更新**：预览服务跟随分支自动构建，App 下次打开（或游戏「设置」→「重新加载游戏」）即是新版本，无需重装。
6. **壳 App 更新**（只有原生部分变化时才需要）：重新从下载页下载安装即可覆盖（签名固定），对局自动存档保留。

## 7. 真机 E2E（`tools/android/shell_e2e.py`）

只依赖 Python 标准库与 `adb`（adb / DevTools / 端口转发客户端沿用自走棋 `android_e2e.py`）。点击、拖动、长按、返回键都是 `adb shell input` 的**真实输入**；
双指捏合 adb 只能单指，改用 DevTools 的两点触控事件。页面状态经 App 的 WebView DevTools 套接字读取（`PokemonCivShell.state()` / `probe`）。

```sh
BYTEDCLI_CLOUD_SITE=cn rax dora request --os android --manufacturer google --minutes 120 --no-provision --json
python3 tools/android/shell_e2e.py --serial <adb-serial> --tether-port 8861 --swipe \
    --download-page http://<VPN-IP>:8860/app
BYTEDCLI_CLOUD_SITE=cn rax dora release <serial> --json
```

流程：（下载页截图）→ 从预览下载 APK（校验 MIME）→ `adb install -r` → 清数据 → **系统旋转锁成竖屏** → 启动 → 默认局域网地址在云真机上不可达，
出现「连不上游戏服务器」（离线路径截图）→「设置地址」→ 填地址 → 进入游戏 →
原生检查（横屏、系统栏隐藏、`KEEP_SCREEN_ON`、壳 UA、手机布局）→ 手指拖地图、双指缩放 → 待办条选开拓队（抽屉滑出）→ 点高亮格移动 →
长按「下一回合」结束回合 → 重复直到离所有城市 ≥ 4 格 → 点「建城」→ 点城市打开城市面板 →
菜单依次打开「训练家手册 / 设置 / 地图图例 / 联机对战」和「研究」，每个都用系统返回键关闭 →
无可关闭内容时返回 → 「退出游戏？」→ 再按返回关闭，页面未跳转 →（`--swipe`）手势导航下边缘侧滑：防误触带内无反应，带外交给游戏处理 →
「退出」关闭 App → 重新打开出现「继续上局」并恢复轮次。全程收集 JS 异常、`console.error`、HTTP ≥ 400，有则判失败。
证据（逐步截图、录屏、App 的 logcat、`summary.json`）写到 `reports/evidence/android-civ-<时间>/`。截图含精灵素材，`reports/` 已加入 `.gitignore`，**不提交到（公开的）仓库**，只在本机 / 内网保存。

云真机注意：
* Dora 云真机把屏幕固定在用户旋转方向（`wm fixed-to-user-rotation enabled`），横屏 App 会被信箱显示；真手机会为锁定横屏的 App 旋转屏幕。
  脚本在运行期间关闭该固定（结束后恢复），以复现真手机行为。
* 云真机到开发机 VPN 地址的 TCP 连接不稳定，`--tether-port` 用 App WebView 上的 DevTools 端口转发把手机的 `https://localhost:8861` 经 adb 送到本机（证书含 `localhost`，App 内置 CA 信任）。
* 没有 uiautomator：原生控件用 `dumpsys activity top` 的视图树定位；「退出游戏？」的按钮用键盘焦点按（TAB 一次「退出」，两次「继续游戏」）。

## 8. 测试

* `tests/browser/mobile-client.spec.ts`（915×412 触屏）：一行 HUD / 全屏地图 / 抽屉跟随选中 / 操作条不与回合区重叠；菜单入口打开手册（嵌入模式）、领袖详解跳章节、设置开关仍驱动游戏、图例、联机（拒绝外站链接、进入大厅、返回）；返回键逐层关闭直到返回 `false`；双指捏合与缩放按钮；长按结束回合、自动存档、重载后「继续上局」；壳 UA 与隐藏开发者选项；桌面用例确认桌面不变。
* `tests/core/client-mode.test.ts`：模式判定、邀请链接解析。
* `tests/tools/preview-server.test.ts`：静态文件、路径穿越、`/api` 透传、`/app` 缺失时 404 等。

## 9. 已知限制

* 只在 Pixel 9a / Android 15 / WebView 157（Dora 云真机）上实测；其他厂商手势实现可能不同，但所有返回都只走到同一个回调。
* 两指按住 2 秒打开设置无法用 adb 注入多点触控验证（E2E 走错误页「设置地址」入口），需要人工在真机上试一次。
* 运行中断网横幅：云真机断网会断开 adb，未在真机上自动化；错误页（离线路径）已在 E2E 中覆盖。
* 安装未知来源应用的系统对话框在云真机上无法自动化，E2E 用 `adb install`；手机浏览器下载 → 安装的路径按 §6 人工操作。
* debug 构建（可远程调试 WebView）：只用于内网预览，不要上架或外发。
* 联机大厅仍是独立页面（在 App 内同一窗口打开，带「返回单机游戏」），没有并入单机页面的同一个对局视图。
* iOS 未做（思路同自走棋 docs/73 §8：WKWebView 壳）。

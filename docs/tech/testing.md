# 测试分层：按改动范围选择检查（test plan）

`npm run check` 只跑本次改动需要的检查，smoke 用 **QUICK 抽样**（v30 8 / 48 局，不能作为合并依据）；`npm run check:merge` 同样的选择、smoke 跑满 48 局（合入 main 前必须通过）；`npm run check:full` 是全量门槛（smoke 也是 48 局）。工具：`tools/test-plan.ts`（计划与执行）、`tools/test-plan-map.ts`（人工维护的映射表）、`tools/smoke-parallel.ts`（并行 district smoke + 与基线逐字节比较）。

```sh
npm run check:plan                           # 只打印计划：merge-base(main)..HEAD + 工作区
npm run check                                # 计划并执行；smoke = QUICK（8/48 局，not merge-proof）
npm run check:merge                          # 同上，smoke = 48 局（合入 main 前必须通过）
npm run check:full                           # 全量门槛（配置 / 工具改动、默认值切换）
npm run check:release                        # 全量 + 打印 216 局平衡门槛步骤（发布）
node tools/test-plan.ts --commit <sha>       # 某个提交的计划；--range A..B、--base <ref>、--files a.ts b.css、--json、--merge
```

| 层级 | smoke 局数 | 何时必须 |
| --- | --- | --- |
| `npm run check`（QUICK） | v30 8 局（覆盖 4 个座次轮换 = 全部 7 位 smoke 领袖、4 个种子、3 种性格；smoke 只有 24×16 一种地图） | 开发过程中每次提交前。输出标明 `QUICK — not merge-proof` |
| `npm run check:merge` | v30 48 局 | **合入 main 前必须通过**；字节一致的保证只来自这一层 |
| `npm run check:full` | v30 48 局 + 全部其它检查 | 计划显示 `FULL GATE`（配置、依赖、测试工具改动）或切换全局默认值时，合入前用它代替 `check:merge` |
| `npm run check:release` | 同 full + 平衡门槛步骤 | 发布 |

## 共享机分层并发

**未改 `src/core/`、`src/ai/`、`src/content/` 时严禁手传 `--smoke-versions 30`。** 先看 `check:plan`。运行时导入闭包仍覆盖模拟入口和依赖，配置、规划器和远程执行器改动自动进入完整门槛。计划原本跳过 smoke 时，强行指定版本会报错。

- 不再用 `/tmp/pokemon-civ-review.lock` 包住整段评审。每条分支用独立工作树，同一工作树一次运行一套门禁，避免共用构建目录和截图路径。
- 两套 tsc、ESLint、Vitest 和 Vite 构建免锁并发。已开始的任务全部收尾，失败时默认不启动下一组，`--keep-going` 可继续。随后浏览器与模拟并行，同树开发版与生产版浏览器串行。
- Linux 上通过 npm 入口启动浏览器，调度器用 util-linux `flock` 只在浏览器运行期间持有同一用户的两个槽之一。每次从回环地址申请空闲端口，Vite 严格绑定。保留 `E2E_PORT`、`E2E_PROD_PORT` 显式覆盖。直接运行 Playwright CLI 会绕开槽和随机端口。
- `check`、`check:merge` 和 `npm run test:e2e` 默认桌面组。按完整测试标题过滤纯手机竖屏，包含 360、375、381、390 宽及 map-citadel 中两个使用 390 视口的测试。保留 844×390 横屏、旋转、平板和隐私测试。耗时较长的 performance.spec.ts 在 canvas 项目优先排队，web 项目排除它，两个项目共享 worker 上限。手动运行 `npm run test:e2e:mobile-legacy`，显式 `check:full` 和 `check:release` 跑两组全集。映射仍覆盖全部文件。重命名或新增视口测试后分别加 `-- --list`，核对两组无交集且并集等于 `npx playwright test --list`。
- 共享 64 核主机建议 `npm run check -- --pw-workers 3 --smoke-workers 12`。模拟默认用可用 CPU 的四分之一，最少 2、最多 16 个本机 worker。按实时负载调低，避免并行分支同时用满 CPU。直跑 smoke 用 `--workers`，`--chunk 1` 可缩短长局拖尾。
- `npm run smoke:warm-base` 导出当前 main，生成 48 局供各树复用。省略 `--head` 时被测对象为工作树，有未提交的源码或工具变更就不写 HEAD 缓存。已有缓存会跳过计算，测冷跑请为每次运行指定全新的 `XDG_CACHE_HOME`，不要删除共享缓存。

### 可选远程模拟

仅使用获准接收源码且已验证的 SSH 别名。未设置主机时门禁全程在本机运行。先对同一个 SHA 用独立缓存各跑一次，再对比所有 49 个 JSON。引擎、平台或 Node 变更后重验，结果不一致的节点移出池或用 `alias=/absolute/path/to/node` 固定版本。

```bash
# 填入已核验的 SSH 别名，可指定一个或多个
hosts=box-a,box-b
npm run smoke:warm-base -- --remote-hosts "$hosts" --remote-workers 16
npm run check:merge -- --remote-hosts "$hosts" --fallback-local
CIV_REMOTE_SIM_HOSTS="$hosts" npm run check:full -- --pw-workers 3
OUT=$(mktemp -d)
XDG_CACHE_HOME="$OUT/cache" npm run sim:remote -- smoke --hosts "$hosts" --head main --no-base --out "$OUT/head" --timeout 900
(cd "$OUT/head/v30" && sha256sum -c SHA256SUMS)
```

本机需要 tar 和 SSH，远端需要 Linux、GNU coreutils、tar 和能直接运行 TypeScript 的 Node（建议 22.22.1 或已比对的 24）。探测主机、Node、可用核数和一分钟负载，跳过不可用或满载节点。对可用节点轮转分片，每台默认半数核，受空闲容量限制。显式 `--workers` 同时指定本机和每台远程的上限，`--remote-workers` 可单独覆盖远端。超时单位秒，默认每片 3600。没有可用节点、超时、缺局、错局或 SHA-256 不符时失败，显式 `--fallback-local` 才从头在本机重算。人工中断不回退。

每个提交用 `git archive` 导出的树，工作树模式包含未提交修改。只传模拟用的 TS 源码、package.json 和已解析的任务，补丁按值传输。远端独立的 `/tmp/civ-remote-sim.*` 目录退出时清理。线程随 Node 进程结束，SSH 输入断开和远端 timeout 各自提供退出保障。日志记录源包摘要、分片、耗时和逐局校验和。本机生成相同的 config.json，校验每个对局的编号、状态和字节摘要后才发布结果与完成标记。远端是受信执行环境，校验和只检测传输和文件损坏，不能证明主机诚实。

获准的单格扫描使用 `npm run sim:remote -- balance-run --hosts "$hosts" --preset sweep --gameplay 30 --workers 22 --out "$OUT/sweep"`。要求显式预设和新的本机目录，其余参数沿用 `balance-run.ts`，包括种子、尺寸、混合、图鉴、视野及 `--patch`。按局分片，在本机按原顺序生成 manifest、metrics 和 curves，另存 remote.json 与 SHA256SUMS。manifest 的 Node 为本机编排版本，远端实跑版本及各局归属见 remote.json。预设 sweep 默认 54 局，参数矩阵需逐格按原批准方案执行。216 局 gate 只可在本人另行批准后手动执行，任何检查都不自动启动。

## 怎么决定（每层的依据）

计划尽量来自**导入图**（`typescript` 解析全部 `src/ server/ tools/ tests/` 与 html/css）：静态 `import` / `export from`、动态 `import()`、`vi.mock`、`new URL('…', import.meta.url)` 读的数据文件（模板字符串按目录前缀）、html 的 `<script src>` / `<link href>`、css 的 `@import`。`import type` / `export type` 在运行时被擦除，不算边；测试里写成字符串、在页面中 `import()` 的仓库路径（`'/src/browser/main.ts'`）只对浏览器 spec 算一层。导入图不能表达的部分才查映射表。

| 层 | 何时运行 | 选择方法 |
| --- | --- | --- |
| tsc（两个 tsconfig） | 改了任何脚本或 JSON | 全量（快，跨文件类型错误只能全量查） |
| eslint | 改了 `.ts/.js` | 只查改动的文件（规则都是单文件规则） |
| vite build | 改动落在五个 html 入口的导入闭包内（含 core，客户端会打包它）或 `public/` | — |
| vitest | 有测试的导入闭包包含改动文件 | 导入图 + `VITEST_TEXT_DEPENDENCIES`（用 fs 读源码文本的测试，如 civ-glossary.test 扫 `src/browser/*.ts`） |
| Playwright | 见下 | 导入图 ∪ `SPEC_RULES` 映射 ∪ 常跑三件套 |
| 生产构建 e2e | 改了 CSS、html、`PROD_TRIGGERS`（面板 / 浮层布局文件）或 `tests/browser-prod` 及其夹具 | — |
| district smoke | 改动落在 `tools/district-smoke.ts`、`src/core/step.ts`、`src/core/game.ts` 的运行时导入闭包内 | v30 单一基线；QUICK 8 局 / merge 48 局；用 `tools/smoke-parallel.ts` 与基线逐字节比较 |
| 平衡 | **从不自动跑**。改了 `tools/balance-run.ts` 闭包内的规则 / AI 文件时，建议 `balance-sweep`（`sweep` 预设 54 局）和相关旋钮 | 216 局门槛只在 `--release` 时打印步骤，手动运行 |

### 为什么 smoke 可以跳过（可证明）

规则代码是“导入纯净”的：eslint `boundaries/pure-imports` 规定 `src/core`、`src/content`、`src/ai` 只能导入这三个目录，且禁用 `Date`、`performance`、`Math.random`，不能读文件。所以对局结果只取决于 smoke 入口的导入闭包。闭包外的纯表现改动不影响对局字节。完整门槛仍会强制执行 smoke。

### smoke 基线比较

- 当前引擎只运行 v30。基线提交必须包含 v30 引擎；旧版命令行即使不认识 v30，也使用该提交导出的模拟器进行比较。
- 基线默认是 merge-base(main)，用 `git archive` 导出后同样运行，按提交缓存在 `~/.cache/pokemon-civilization/smoke/<sha>/v30`（机器上所有分支共用；干净工作区的结果也按 HEAD 缓存；QUICK 抽样另存 `v30-c0.5.15…`，完整的基线缓存也能直接用于 QUICK 比较）。`--commit` / `--range` 的计划用 `--head <sha>` 跑那个提交，而不是工作区。

### Playwright 选哪些 spec

1. **导入图**：spec 直接或间接导入了改动文件（很多 spec 从 `src` 导入夹具和规则）。
2. **映射表** `SPEC_RULES`（`tools/test-plan-map.ts`）：源码 glob → spec glob，例如 `src/browser/render/**` → `map*`、`selection`、`combat-presentation`、`waypoints`、`performance` 等；`src/*.css` → 视觉 / 浮层 spec（另触发生产构建 e2e）；`src/guide/**` → `guide`、`civ-glossary`；各面板 → 各自的 spec；规则里在页面显示数字的模块（经济、战斗、科技、领袖、世界系统、兵种）→ 断言这些数字的 spec。`src/browser/main.ts`、`screens.ts`、`src/app/**`、`index.html` 是页面总装，映射到**全部** spec。
3. **常跑三件套** `ALWAYS_SPECS`：`entrypoints`（所有入口页加载）、`shell`（开局与各屏幕）、`turn-and-rail`（结束回合）。只要有任何 spec 要跑、或改了客户端 / 规则代码就带上。

没有映射的客户端文件（`src/browser`、`src/app`、`src/guide`、css、html、`public/`）会跑**全部** spec，计划里提示“add one”。

### 安全阀

- `package.json`、lockfile、`tsconfig*.json`、`eslint.config.js`、`vite.config.ts`、`playwright*.config.ts`、`tools/test-plan*.ts`、`tools/smoke-parallel.ts`、`tools/remote-sim.ts`、`tools/remote-shard.ts` 改动 → 全量门槛。
- 不认识的路径（不在 `src/ server/ tools/ tests/ public/`、根目录脚本 / html、文档之外）→ 更宽的一层：全部 vitest、tsc、eslint、vite build 和常跑三件套；不会是“什么都不跑”。
- 只改文档（`docs/**`、`*.md`，但 `public/` 里被页面读取的不算）→ 不跑任何检查。
- `--full` 强制全量。

## 扩展映射

- **新增 spec**：在 `SPEC_RULES` 里把它加到相关条目（或新增条目）。`tests/tools/test-plan.test.ts` 检查每个 spec 都能由某条非“全部”映射或常跑集合选中，否则失败。
- **新增客户端模块**：在 `SPEC_RULES` 加一条 `files → specs`；否则它的改动会跑全部 spec。
- **用 fs 读源码文本的测试**：加入 `VITEST_TEXT_DEPENDENCIES`。
- 测试同时检查表里每个 glob 都匹配现有文件、`VITEST_INCLUDE` 与 `vite.config.ts` 一致、`smoke-parallel` 与 `district-smoke.ts` 的配置一致。
- 改映射表本身属于“改了 test-plan 工具”，计划走全量。

## 什么时候必须跑哪一层

- `npm run check`：开发中每次提交前。smoke 是 QUICK 抽样（8 局），输出标 `QUICK — not merge-proof`。
- `npm run check:merge`：**合入 main 之前必须通过**。与 `check` 选同样的检查，smoke 跑满 48 局并与基线逐字节比较；字节一致的保证只来自这一层（或 full / release）。
- `npm run check:full`：计划显示 `FULL GATE` 时（改了配置 / 依赖 / 测试工具）合入前用它代替 `check:merge`；切换默认渲染 / 主题等全局默认值时同样需要。
- `npm run check:release`：发布。全量之外按打印的步骤手动跑 216 局平衡门槛（`node tools/balance-run.ts --preset gate …` + `balance-report`）。
- 规则 / AI 改动：`check` 会跑 QUICK smoke，并按影响建议额外模拟，意图调整平衡时按相关旋钮执行 `balance-sweep`（每格默认 54 局）；结论只看门槛档。

## 耗时参考

- QUICK smoke 用 1 局一个任务（延迟低），大批量最多用 4 局一个任务（`smokeChunk`）。
- Playwright 默认 3 个 worker（在共享机器上控制并发）：`--pw-workers N` 调整。
- 计划末尾的 `estimate` 行用 `COST`（`tools/test-plan-map.ts`）粗估，只用于比较量级。

## 额外模拟如何选样

`npm run check:plan` 的 balance 行和 `--json` 的 `balance.actions` 只给人工建议。可用 `node tools/test-plan.ts --files src/core/rivals.ts --merge --json` 预演。先设 `OUT=$(mktemp -d)`。当前只支持 v30，抽样和扫描均使用 `GAMEPLAY=30`。

| 改动 | 先做什么 | 扩样和专项 |
| --- | --- | --- |
| 纯表现、文案、无规则影响的工具 | 额外大图 0 局。照跑计划选中的单测、浏览器、构建和烟测 | 发现权威状态差异即停止按表现处理，定位规则路径 |
| 局部规则或 AI | 构造命中与相反局面，验证旧版、存档和回放，再用计划中的 24×16 三局查方向，覆盖三性格、两种子和三个轮换 | 异常、缺陷拒绝、未完成、范围外差异、指标临界时保留首错，先复现和定位，再对照两侧扩至每种子三性格、九轮换。不能用扩样冲掉失败 |
| 公共核心、多域、合流 | 合并受影响域的专项。战斗对照伤害、击退与损失，经济看发展曲线，AI 看拒绝与胜负，地图看视线与出生，胜利看终局分布 | 按批准范围配对旧版和候选、精简和完整时代，显式对齐地图、图鉴、性格和席次。意图改变平衡时保留相关参数扫描，每格默认 54 局，包含 stock，多格相乘。先核对实际参数和总量 |

平衡抽验仍须按批准的范围、分母和通过线执行。提交、合入、发布照上表，发布的 216 局门禁仅按授权手动执行。

## 可选分批、续跑与复用

一次性 `balance-run.ts` 保持原参数和拒绝已有目录的行为。分批入口复用原编排、worker 和汇总。Linux 需要 util-linux flock，以下命令用 Node 22.22.1。保留工具内部保护输出目录的锁，不外套评审锁。

`balance-run.ts` 和 `balance-sweep.ts` 的命令行也会处理直接发给父 PID 的 INT、TERM、HUP。它们与分批入口都先停派发，等待已启动的 worker 关闭后再按首个信号退出。正常收尾发出退出请求后限时 1 秒，逾期记失败。失败或中断先发 TERM，250 毫秒后仍存活则发 KILL，并继续等系统确认关闭。此时限只约束收尾，不限制对局时长。已发生的 worker 错误优先，须留存 stderr 和原始退出状态。一次性运行和扫描失败后保留原目录，重试用新目录，均无按局续跑。库调用由调用方负责信号管理。

### 独立分批调用

以下为获准后的分步示例，先在 Bash 中设置 `GAMEPLAY` 为本次批准的一个版本，跨版本分别设值、分别保存输出。三局诊断按计划中的两局加一局执行。以下两个局号的轻量示例则每批一局。

```bash
OUT=$(mktemp -d)
opts=(--preset sweep --gameplay "${GAMEPLAY:?先选择批准的玩法版本}" --size 16x12 --players 2 --seeds 1 --rounds 100 --workers 2 --cases s1-aggressive-r0,s1-aggressive-r8)
dir="$OUT/base-v$GAMEPLAY"
node tools/balance-batch.ts "${opts[@]}" --out "$dir" --batch 1
```

首批预期退出 2。核实末行 JSON 中 `remaining=1`、首局收据和首错记录后，在下一时隙单独提交续批。完整结束且无未定位异常后，才可按需复制同版基线。

```bash
node tools/balance-batch.ts "${opts[@]}" --out "$dir" --batch 1 --resume yes
# 仅完整核验后、另一次调用
node tools/balance-batch.ts "${opts[@]}" --out "$OUT/copy-v$GAMEPLAY" --batch 1 --reuse "$dir"
```

已批准采用分批的完整精简大图须另开目录，去掉诊断子集，使用 `opts=(--preset sweep --gameplay "${GAMEPLAY:?先选择批准版本}" --seeds 31-32 --workers 2)`。每次 `--batch 1` 或 `--batch 2`，下次追加 `--resume yes`。不得自动推进至大门禁。保持 worker 数、模拟参数及顺序、补丁和环境一致。已定稿命令和矩阵照原件执行。

使用外部工厂调度时仍按已审固定入口、树、参数和资源限制运行，不另套锁。

### 核验、退出与计时

- 退出 2 表示本批成功但尚有缺局，退出 0 只说明所选集合齐全。带 `--cases` 的目录仅作诊断，报告拒绝验收。退出 1 查原错。父进程收到 INT、TERM 或 HUP 时停止派发，回收 worker 后释放输出目录锁，按原信号退出。外层超时可显示 124，另查子进程原始状态。强杀父进程或宿主异常时须核查现场，禁止盲目重试。
- `attempts/*/invocation.json` 保存原参数。成功的 `summary.json` 与末行 JSON 一致，失败或中断的已建批次也留摘要。`startedAt`、`endedAt` 是批函数起止时间，`elapsedMs` 以单调时钟计入指纹、校验、worker 启停和收尾，不含 Node 加载模块、外层等锁或批间闲置。`playedMs` 仅合计本批新封存局的 worker 时长，失败的半局不记入，不能当作整批墙钟。
- 外部每批记录提交排队、获锁、进程退出三时刻。独立路径由调用方在排队前、获锁后和退出后记录，工厂路径取 `timing.json` 和 `result.json`。获锁减排队起点为本次等锁，进程退出减获锁为包含冷启动的外层运行时长，下批排队起点减上批退出为批间闲置。总交付按开工至交付计时，重叠区间去重。不要再把内层 `elapsedMs` 加进外层运行时长。`manifest.wallSeconds` 包含跨批间隔、缺少首批等锁，`cpuSeconds` 包含复用局的原始计时，均不能替代外层计时。
- 旧目录无逐局收据时仅可作历史对照。完整旧格式可用 `node tools/balance-report.ts "$OUT/candidate" --baseline "$OUT/base" --out "$OUT/report.md"`。报告重建编排并核对原局、状态、时序、汇总。同版复制只接受完整核验过的分批目录，且须在原基线提交运行。不同提交各跑各的，报告的 baseline/anchor 只表示比较关系。不得用相同源码片段跨提交复用。
- `plan.json` 记录提交、变更、源码、工具、依赖锁、运行环境、内容、补丁、配置、命令和编排指纹。收据绑定局号、耗时和原始字节。缺失或损坏项按原顺序补齐，错局、有效内容与收据冲突、额外文件和指纹漂移会阻断。保留 `attempts/` 和 `first-error.json`，原件另存。重跑成功仍需单独查清首错。硬中断后未封存的局要重算，异常退出先确认没有活动 worker。外部日志、计划和收据须一起归档，可信原件另存摘要，目录内校验不能防止整包同时被改写。
- 完整性检查不替代仓检或独立验收。正式证据复用还须符合仓规并通过工厂 `reuse-check`。
- 小图 `leader-balance.ts` 的 `--seeds` 是数量，`--seed-start` 是起点，单文件输出且无 workers。24×16、四方、100 轮、同版同规则时可对齐 setup 做诊断，不能用大图工具的汇总冒充原报告。烟测仍按提交、版本和子集使用原缓存，禁止移植完成标记。工具撤回时停止分批调用、保留仓外目录，恢复原一次性入口。已采用提交可在独立分支用 `git revert --no-commit <工具提交>`，照仓规检查后再提交。

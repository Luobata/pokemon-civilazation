# 测试分层：按改动范围选择检查（test plan）

`npm run check` 只跑本次改动需要的检查，smoke 用 **QUICK 抽样**（v27、v28 各 8 / 48 局，不能作为合并依据）；`npm run check:merge` 同样的选择、smoke 跑满 48 局（合入 main 前必须通过）；`npm run check:full` 是全量门槛（smoke 也是 48 局）。工具：`tools/test-plan.ts`（计划与执行）、`tools/test-plan-map.ts`（人工维护的映射表）、`tools/smoke-parallel.ts`（并行 district smoke + 与基线逐字节比较）。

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
| `npm run check`（QUICK） | v27、v28 各 8 局（覆盖 4 个座次轮换 = 全部 7 位 smoke 领袖、4 个种子、3 种性格；smoke 只有 24×16 一种地图） | 开发过程中每次提交前。输出标明 `QUICK — not merge-proof` |
| `npm run check:merge` | v27、v28 各 48 局 | **合入 main 前必须通过**；字节一致的保证只来自这一层 |
| `npm run check:full` | v27、v28 各 48 局 + 全部其它检查 | 计划显示 `FULL GATE`（配置、依赖、测试工具改动）或切换全局默认值时，合入前用它代替 `check:merge` |
| `npm run check:release` | 同 full + 平衡门槛步骤 | 发布 |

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
| district smoke | 改动落在 `tools/district-smoke.ts`、`src/core/step.ts`、`src/core/game.ts` 的运行时导入闭包内 | v27、v28 各自基线；QUICK 8 局 / merge 48 局；用 `tools/smoke-parallel.ts` 与基线逐字节比较 |
| 平衡 | **从不自动跑**。改了 `tools/balance-run.ts` 闭包内的规则 / AI 文件时，建议 `balance-sweep`（`sweep` 预设 54 局）和相关旋钮 | 216 局门槛只在 `--release` 时打印步骤，手动运行 |

### 为什么 smoke 可以跳过（可证明）

规则代码是“导入纯净”的：eslint `boundaries/pure-imports` 规定 `src/core`、`src/content`、`src/ai` 只能导入这三个目录，且禁用 `Date`、`performance`、`Math.random`，不能读文件。所以对局结果只取决于 smoke 入口的导入闭包。闭包外的纯表现改动不影响对局字节。完整门槛仍会强制执行 smoke。

### smoke 基线比较

- 当前引擎收敛为单一规则基线 `v27`（历史版本存档在 git tag `archive/v0-v27-legacy`）。
- 基线默认是 merge-base(main)，用 `git archive` 导出后同样运行，按提交缓存在 `~/.cache/pokemon-civilization/smoke/<sha>/v27`（机器上所有分支共用；干净工作区的结果也按 HEAD 缓存；QUICK 抽样另存 `v27-c0.5.15…`，完整的基线缓存也能直接用于 QUICK 比较）。`--commit` / `--range` 的计划用 `--head <sha>` 跑那个提交，而不是工作区。

### Playwright 选哪些 spec

1. **导入图**：spec 直接或间接导入了改动文件（很多 spec 从 `src` 导入夹具和规则）。
2. **映射表** `SPEC_RULES`（`tools/test-plan-map.ts`）：源码 glob → spec glob，例如 `src/browser/render/**` → `map*`、`selection`、`combat-presentation`、`waypoints`、`performance` 等；`src/*.css` → 视觉 / 浮层 spec（另触发生产构建 e2e）；`src/guide/**` → `guide`、`civ-glossary`；各面板 → 各自的 spec；规则里在页面显示数字的模块（经济、战斗、科技、领袖、世界系统、兵种）→ 断言这些数字的 spec。`src/browser/main.ts`、`screens.ts`、`src/app/**`、`index.html` 是页面总装，映射到**全部** spec。
3. **常跑三件套** `ALWAYS_SPECS`：`entrypoints`（所有入口页加载）、`shell`（开局与各屏幕）、`turn-and-rail`（结束回合）。只要有任何 spec 要跑、或改了客户端 / 规则代码就带上。

没有映射的客户端文件（`src/browser`、`src/app`、`src/guide`、css、html、`public/`）会跑**全部** spec，计划里提示“add one”。

### 安全阀

- `package.json`、lockfile、`tsconfig*.json`、`eslint.config.js`、`vite.config.ts`、`playwright*.config.ts`、`tools/test-plan*.ts`、`tools/smoke-parallel.ts` 改动 → 全量门槛。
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

- QUICK smoke 用 1 局一个任务（延迟低），大批量用 4 局一个任务（`smokeChunk`）。
- Playwright 默认 4 个 worker（在共享机器上控制并发）：`--pw-workers N` 调整。
- 计划末尾的 `estimate` 行用 `COST`（`tools/test-plan-map.ts`）粗估，只用于比较量级。

## 额外模拟如何选样

`npm run check:plan` 的 balance 行和 `--json` 的 `balance.actions` 只给人工建议。可用 `node tools/test-plan.ts --files src/core/rivals.ts --merge --json` 预演。先设 `OUT=$(mktemp -d)`。改动影响哪个玩法版本，就在命令里明确指定该版本。当前工具支持 v27、v28、v29、v30，稳定默认 v29，v30 需显式指定。按批准范围为每个版本分别设置 `GAMEPLAY`，抽样和扫描使用同一版本，不能由文件名推断版本。

| 改动 | 先做什么 | 扩样和专项 |
| --- | --- | --- |
| 纯表现、文案、无规则影响的工具 | 额外大图 0 局。照跑计划选中的单测、浏览器、构建和烟测 | 发现权威状态差异即停止按表现处理，定位规则路径 |
| 局部规则或 AI | 构造命中与相反局面，验证旧版、存档和回放，再用计划中的 24×16 三局查方向，覆盖三性格、两种子和三个轮换 | 异常、缺陷拒绝、未完成、范围外差异、指标临界时保留首错，先复现和定位，再对照两侧扩至每种子三性格、九轮换。不能用扩样冲掉失败 |
| 公共核心、多域、合流 | 合并受影响域的专项。战斗对照伤害、击退与损失，经济看发展曲线，AI 看拒绝与胜负，地图看视线与出生，胜利看终局分布 | 按批准范围配对旧版和候选、精简和完整时代，显式对齐地图、图鉴、性格和席次。意图改变平衡时保留相关参数扫描，每格默认 54 局，包含 stock，多格相乘。先核对实际参数和总量 |

任何已定稿矩阵均按原命令、分母和通过线执行。劲敌定稿 §5.2 仍保留两版烟测、v29/v30 小图每版 54 局、v30 精简大图双方各 54 局和适用的完整时代抽验（显式 `--seeds 31-32`）。本工具不能自动授权扩量。提交、合入、发布照上表，发布的 216 局门禁仅按授权手动执行。

## 可选分批、续跑与复用

一次性 `balance-run.ts` 保持原参数和拒绝已有目录的行为。分批入口复用原编排、worker 和汇总。Linux 需要 util-linux flock，以下命令用 Node 22.22.1。**每批只选一种调度路径，禁止嵌套。** 调度锁和工具内部保护输出目录的锁是两把不同的锁。

`balance-run.ts` 和 `balance-sweep.ts` 的命令行也会处理直接发给父 PID 的 INT、TERM、HUP。它们与分批入口都先停派发，等待已启动的 worker 关闭后再按首个信号退出，外层 `flock --no-fork` 随父进程退出释放。正常收尾发出退出请求后限时 1 秒，逾期记失败。失败或中断先发 TERM，250 毫秒后仍存活则发 KILL，并继续等系统确认关闭。此时限只约束收尾，不限制对局时长。已发生的 worker 错误优先，须留存 stderr 和原始退出状态。一次性运行和扫描失败后保留原目录，重试用新目录，均无按局续跑。库调用由调用方负责信号管理。

### 路径一 · 独立调用旧锁

无需工厂。旧锁在一批内独占，一批完成后退出，允许其他任务排入。不要在锁内循环。以下为获准后的分步示例，先在 Bash 中设置 `GAMEPLAY` 为本次批准的一个版本，跨版本分别设值、分别保存输出。三局诊断按计划中的两局加一局执行。以下两个局号的轻量示例则每批一局。

```bash
OUT=$(mktemp -d)
lock=/tmp/poketactics-review-20261220.lock
opts=(--preset sweep --gameplay "${GAMEPLAY:?先选择批准的玩法版本}" --size 16x12 --players 2 --seeds 1 --rounds 100 --workers 1 --cases s1-aggressive-r0,s1-aggressive-r8)
dir="$OUT/base-v$GAMEPLAY"
flock --no-fork "$lock" node tools/balance-batch.ts "${opts[@]}" --out "$dir" --batch 1
```

首批预期退出 2。核实末行 JSON 中 `remaining=1`、首局收据和首错记录后，在下一时隙单独提交续批。完整结束且无未定位异常后，才可按需复制同版基线。

```bash
flock --no-fork "$lock" node tools/balance-batch.ts "${opts[@]}" --out "$dir" --batch 1 --resume yes
# 仅完整核验后、另一次调用
flock --no-fork "$lock" node tools/balance-batch.ts "${opts[@]}" --out "$OUT/copy-v$GAMEPLAY" --batch 1 --reuse "$dir"
```

已批准采用分批的完整精简大图须另开目录，去掉诊断子集，使用 `opts=(--preset sweep --gameplay "${GAMEPLAY:?先选择批准版本}" --seeds 31-32 --workers 1)`。每次 `--batch 1` 或 `--batch 2`，下次追加 `--resume yes`。不得自动推进至大门禁。保持 worker 数、模拟参数及顺序、补丁和环境一致。已定稿命令和矩阵照原件执行。

### 路径二 · 工厂经审固定入口

仅在主管完成新树绑定且本批获准后使用。工厂 `test-run` 自行取得指定旧锁，**不得外套 flock，也不得在独立旧锁命令中调用工厂**。准入对象是已审单入口，逐字固定首批和续批各自的 argv、实际版本、种子、局号、输出目录、树、源码、依赖、运行环境和摘要。每次派发一个入口，一个逻辑 CPU、`--workers 1`、`--batch 1` 或 `--batch 2`。核对实际调度结果及退出码，再按需排下一批。

直接把 `node tools/balance-batch.ts ...` 交给调度器按独占处理，写上 simulation 也不能取得分流资格。旧版适配清单绑定旧树，不能直接运行本修订。示例固定适配使用 `admit.py dispatch <已审配置名>`，串行回退用同一配置的 `serial`。实际配置名、路径及权限由调度方核定。没有已审入口时沿用路径一。一次性 `balance-run.ts`、整格扫描 `balance-sweep.ts` 与小图 `leader-balance.ts` 仍独占，均不能套壳冒充分批。

### 核验、退出与计时

- 退出 2 表示本批成功但尚有缺局，退出 0 只说明所选集合齐全。带 `--cases` 的目录仅作诊断，报告拒绝验收。退出 1 查原错。父进程收到 INT、TERM 或 HUP 时停止派发，回收 worker 后解锁，按原信号退出。外层超时可显示 124，另查子进程原始状态。强杀父进程或宿主异常时须核查现场，禁止盲目重试。
- `attempts/*/invocation.json` 保存原参数。成功的 `summary.json` 与末行 JSON 一致，失败或中断的已建批次也留摘要。`startedAt`、`endedAt` 是批函数起止时间，`elapsedMs` 以单调时钟计入指纹、校验、worker 启停和收尾，不含 Node 加载模块、外层等锁或批间闲置。`playedMs` 仅合计本批新封存局的 worker 时长，失败的半局不记入，不能当作整批墙钟。
- 外部每批记录提交排队、获锁、进程退出三时刻。独立路径由调用方在排队前、获锁后和退出后记录，工厂路径取 `timing.json` 和 `result.json`。获锁减排队起点为本次等锁，进程退出减获锁为包含冷启动的外层运行时长，下批排队起点减上批退出为批间闲置。总交付按开工至交付计时，重叠区间去重。不要再把内层 `elapsedMs` 加进外层运行时长。`manifest.wallSeconds` 包含跨批间隔、缺少首批等锁，`cpuSeconds` 包含复用局的原始计时，均不能替代外层计时。
- 旧目录无逐局收据时仅可作历史对照。完整旧格式可用 `node tools/balance-report.ts "$OUT/candidate" --baseline "$OUT/base" --out "$OUT/report.md"`。报告重建编排并核对原局、状态、时序、汇总。同版复制只接受完整核验过的分批目录，且须在原基线提交运行。不同提交各跑各的，报告的 baseline/anchor 只表示比较关系。不得用相同源码片段跨提交复用。
- `plan.json` 记录提交、变更、源码、工具、依赖锁、运行环境、内容、补丁、配置、命令和编排指纹。收据绑定局号、耗时和原始字节。缺失或损坏项按原顺序补齐，错局、有效内容与收据冲突、额外文件和指纹漂移会阻断。保留 `attempts/` 和 `first-error.json`，原件另存。重跑成功仍需单独查清首错。硬中断后未封存的局要重算，异常退出先确认没有活动 worker。外部日志、计划和收据须一起归档，可信原件另存摘要，目录内校验不能防止整包同时被改写。
- 完整性检查不替代仓检或独立验收。正式证据复用还须符合仓规并通过工厂 `reuse-check`。
- 小图 `leader-balance.ts` 的 `--seeds` 是数量，`--seed-start` 是起点，单文件输出且无 workers。24×16、四方、100 轮、同版同规则时可对齐 setup 做诊断，不能用大图工具的汇总冒充原报告。烟测仍按提交、版本和子集使用原缓存，禁止移植完成标记。工具撤回时停止分批调用、保留仓外目录，恢复原一次性入口。已采用提交可在独立分支用 `git revert --no-commit <工具提交>`，照仓规检查后再提交。

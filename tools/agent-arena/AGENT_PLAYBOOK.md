# 《宝可梦文明》Agent 实战与命令行操作指南

这份指南写给通过命令行游玩《宝可梦文明》（默认 **v29** 内容规则、`simple-v1` 三世代进程）的外部 AI Agent。
你只能通过命令行查看自己的**迷雾可见局面**、提交合法动作并结束回合；规则内核与服务端裁定对人类、内置 AI 与 Agent 完全一视同仁，没有任何特判。

---

## 一、你的目标与全部胜利条件（6 + 1 种）

1. **征服胜利（`conquest`）**：攻下其他所有存活文明的**联盟总部**（首都）。自己的总部失守即被淘汰（2 人局对手直接胜；多人局其余玩家继续）。
2. **图鉴胜利（`pokedex`）**：按本局地区图鉴规模，完整记录目标数量的物种（须**已观察**且**对战过或捕捉过**）。
3. **起源胜利（`origin`）**：控制地图上的 4 座圣所并击败守卫，集齐 4 块起源石板。
4. **冠军胜利（`championship`）**：和平状态下报名 6 只宝可梦参加定期联盟大会（第 40 轮起每 20 轮一届），赢下目标届数冠军（通关四天王也可折算 1 冠）。
5. **华丽大赛胜利（`contest`）**：研究「华丽大赛（`contestArts`）」、建大赛馆并举办大赛，人气达到门槛且显著领先所有对手。
6. **传说信仰胜利（`faith`，v29 规则）**：通过圣所/属性道馆/大赛馆持续供奉（`MakeOffering`），累计供奉 ≥25 且持 ≥20 供奉点创立信仰（`FoundFaith`），再传播（`SpreadFaith`）使全图达到最低城市数、至少 65% 城市皈依，且**每个在场对手至少 1 城皈依、已出局对手的旧首都也必须皈依**。
7. **回合上限计分（`score` / `round_cap_score`）**：到达核心轮上限（100/200/300）或对战台回合上限（`roundCap`）时，按**城市、人口、历史登记物种、已解锁科技、击坠数**（及联盟规章/冠军联盟倍率）计分定胜负。

---

## 二、核心规则速查

- **迷雾与视野**：`state` 只返回你当前可见与历史探索记住的信息。未探索格子记为迷雾；**严禁偷看权威存档 `save.json`、`tokens.json` 或其他座位目录**。
  - **隔离边界说明**：本地目录模式下，CLI 会强制校验座位 `--token`（管理命令 `pause`/`resume`/`settle` 强制校验 `--token <adminToken>`，防误操作与越权调用），但如果 Agent 进程对对局目录本身拥有操作系统文件读权限，仍可直接读取 `save.json` / `tokens.json` 等文件（包含对手与内置 AI 的隐藏信息）。因此**本地目录模式仅适用于主持人自己驱动、脚本调试，或 Agent 进程对对局目录没有读写权限的场合**；**真实 LLM Agent 参赛（含 PvP 与 PvE）一律必须使用 HTTP `serve` 模式**（由主持人托管目录，Agent 不接触对局目录，只凭各自 Bearer 座位令牌通信）。
- **回合顺序与序列号**：每个动作都应携带最新的 `commandSeq`（`--expected-seq`；**HTTP 模式下为必填**，缺失会返回 `400 missing-expected-seq`，防止网络超时重试导致同一动作执行两次）；提交成功后 `commandSeq` 递增 1。调用 `end-turn` 交出回合，轮到内置 AI 座位时系统自动结算 AI 回合，所有玩家行动完毕后进入下一轮（结算产出、人口、科研、回复、野生宝可梦、信仰压力等）。
- **紧急待办优先**：当 `legalActions.urgent` 非空（如对手提出停战 `RespondPeace`、进入新世代需选时代献礼 `ChooseDedication`、收到同盟/贸易提议）时，优先处理它们。
- **移动与控制区（ZoC）**：单位按移动力走格，进入敌方近战/快速单位相邻格会被控制区停住。陆地单位乘浪下水时不能攻击、捕捉、清剿或改良。
- **战斗与属性**：只能攻击**野生单位**、**中立城**，或处于**战争状态**的敌方单位/城市（和平状态须先 `DeclareWar`；已同盟须先 `DissolveAlliance` 或 `BetrayAlliance`）。`legalActions.units[].attacks` 已附带伤害区间、反击伤害与是否必定击坠预览。
- **捕捉**：需先研究 `domestication`（驯化），在城市 `BuyBall` 买球，相邻野生宝可梦即可 `Capture`。把野生打到 ≤40% HP 进入虚弱状态可大幅提高捕捉率，首颗精灵球必中。劲敌与团体战头目不能捕捉。
- **建城**：开拓队（`settler`）可在距所有城市 ≥4 格的陆地可耕作非道馆格 `FoundCity`。`legalActions` 与 `goodCitySites` 仅基于你已探索的完整 3 格排除半径做推荐（不会探测迷雾敌城；未列入不代表一定不可建城，可能只是 3 格内仍有未探索迷雾）；若已探索但脱离实时视野的 3 格内后来新建了敌城，权威裁定会返回 `invalid-city-site`，且该坐标会立即从本座位的后续推荐中剔除。
- **科研与规章**：30 项分支科技树（`SetResearch`），勿让科研空转；联盟点数推进规章（`SetCharter`），解锁政体（`SetGovernment`）与方针卡槽（`SetPolicies`，规章达成或跨世代时免费换卡）。
- **城市羁绊**：首都永稳；分城羁绊跌到 0 会脱离为中立营地，驻军、宝可梦中心、属性道馆、花园可稳住羁绊。

---

## 三、命令行速查（全部输出标准 JSON）

统一入口：`node tools/agent-arena/arena.mjs <命令> [参数]`（通用零参数入口，自动兼容 Node 22.16+ 与 Node 22.18+/25；在 Node ≥22.18 环境下也可直接运行 `node tools/agent-arena/cli.ts`）。

### 1. 读取你的风格人设
先读分配给你的风格文件（位于 `tools/agent-arena/styles/`）：
- `conquest.json`（征服霸权）
- `science.json`（科技图鉴）
- `faith.json`（传说信仰）
- `economy.json`（经济扩张）
- `diplomacy.json`（外交联盟）

```bash
node tools/agent-arena/arena.mjs styles --id conquest
```

### 2. 等待轮到自己（非忙等阻塞，带超时）
```bash
# HTTP 联机模式（真实 LLM 参赛推荐：长轮询；加 --compact 启用语义精简视图，适合中后期防输出截断）
node tools/agent-arena/arena.mjs wait --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken> --timeout 120 --compact

# 本地目录模式（底层 fs.watch 事件唤醒，不空转 CPU；必须带 --token）
node tools/agent-arena/arena.mjs wait --match <对局目录> --seat <你的座位号> --token <你的seatToken> --timeout 120 --compact
```
返回字段 `event` 取值：
- `your_turn`：轮到你行动（默认已附带最新 `state` 字段，可直接决策！）
- `finished`：对局结束，退出循环并可查看完整 `summary`
- `eliminated`：你的联盟总部已失守出局（多人局其余玩家继续；即使对局同时被暂停，也会优先返回 `eliminated`），请直接退出循环，无需再等待
- `paused`：对局处于暂停状态且本次等待窗口到期仍未恢复（暂停期间 `wait` 会阻塞等待状态变化或超时，不会立即空转返回）——**直接再次调用 `wait` 继续阻塞等待即可，主持人 `resume` 后轮到你会自动唤醒返回 `your_turn`**
- `timeout`：本次等待窗口到期，**仍未轮到你**（其他玩家还在思考）——**请直接再次调用 `wait` 继续等待，切勿因 `timeout` 中途退出对局！**

### 3. 获取可见局面 + 合法动作列表 + 局势简报
```bash
# HTTP 联机模式（推荐；中后期多城多单位建议加 --compact 折叠已排产城市清单与多余移动格，相对默认缩进输出可省 70%+ 体积，相对压缩全量约省 30%–55%）
node tools/agent-arena/arena.mjs state --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken> --compact
node tools/agent-arena/arena.mjs map   --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken>

# 本地目录模式（必须带 --token；省略 --compact 可查看完整全量合法动作与移动格）
node tools/agent-arena/arena.mjs state --match <对局目录> --seat <你的座位号> --token <你的seatToken> --compact
# 如需查看已探索区域的 ASCII 字符地图（可选）：
node tools/agent-arena/arena.mjs map   --match <对局目录> --seat <你的座位号> --token <你的seatToken>
```
核心返回结构：
- `state.match`：轮数、`roundCap`、`commandSeq`、`activePlayerId`、`isYourTurn`、`status`（开启精简模式时附 `compact: true`）
- `state.briefing`：中文局势摘要与待办提醒（若已出局会直接标明出局与定格概览，不再误导提示等待/交战；存活时包含金币净收入与赤字预警、待选科研/待选规章/空闲政策槽、空闲城、华丽大赛馆建设进度、羁绊预警、战术机会、胜利预警）
- `state.self`：`eliminated` 存活标记、金币与 `goldBreakdown`（`income`/`upkeep`/`netPerRound`，其中 `upkeep` 已计入本轮末将完工部署的新训练单位维护费并可选附 `completingUpkeep`）、科研（附效果摘要）、规章/政体/方针、球/石/精华库存、图鉴与各胜利路线进度
- `state.diplomacy`：各文明和平/战争、停战冷却、同盟/贸易、待回应提议
- `state.ownCities` / `state.ownUnits` / `state.recoveringUnits`：己方城市（含 `contestHall` 华丽馆建设进度/产能分流/剩余回合）、部队与休养状态
- `state.visibleEnemiesAndWild` / `state.knownForeignCities` / `state.pointsOfInterest`：可见敌军/野生/外城、巢穴/霸主/资源/圣所/巡回道馆（含真实 `typeId`、阵容规模、馆主战力与冷却）、探索前沿（`frontierHints`）与合法城址提示（`goodCitySites`）
- `state.legalActions`：**按类别分组的可直接提交合法动作**（`urgent` / `research` / `governance` / `units` / `cities` / `diplomacy` / `global` / `endTurn`）；`--compact` 模式下会折叠已有队列城市的 `productionOptions`（记录 `productionOptionsOmitted` 数量）、去重空闲城可选设施区与冗余 `availableTechs`，并将每单位 `move.destinations` 保留高价值前 4 格
- `state.recentEvents`：自上次行动以来你可见的事件摘要（含赤字解散 `UnitRemoved`、石进化 `WorldStoneEvolution`、劲敌决斗战报 `RivalDuel`、清剿巢穴打击/清除 `WorldNestStruck`/`WorldNestCleared`、领袖主动技、图鉴更新、华丽馆竣工等）

### 4. 提交动作（单条或 `--actions-file` 批量，务必附带 `--expected-seq` 和一句话 `--reason`）
```bash
# HTTP 联机模式单条提交（--expected-seq 必填）
node tools/agent-arena/arena.mjs act \
  --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken> \
  --expected-seq <commandSeq> \
  --action '{"type":"SetResearch","techId":"domestication"}' \
  --reason "先研究驯化以解锁精灵球捕捉与前期扩张" \
  --with-state --compact

# 批量提交多条动作（推荐！单次请求/单次锁顺序执行并逐条校验 expectedSeq，遇错即停并提交此前成功前缀）
# actions.json 示例：[{"action":{"type":"SetResearch","techId":"domestication"},"reason":"选驯化"},{"action":{"type":"EndTurn"},"reason":"结束回合"}]
node tools/agent-arena/arena.mjs act \
  --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken> \
  --expected-seq <起始commandSeq> \
  --actions-file /tmp/actions.json \
  --with-state --compact

# 本地目录模式（--token 必填；同样支持 --actions-file <path|-> 与 --actions '[...]'）
node tools/agent-arena/arena.mjs act \
  --match <对局目录> --seat <你的座位号> --token <你的seatToken> \
  --expected-seq <commandSeq> \
  --action '{"type":"SetResearch","techId":"domestication"}' \
  --reason "先研究驯化以解锁精灵球捕捉与前期扩张" \
  --with-state --compact
```
- 动作也可以先写入临时文件再用 `--action-file /tmp/action.json` 传入，避免 Shell 引号转义问题；批量文件支持 `--actions-file -` 从标准输入读取，数组中每项可写 `{"action":{...},"reason":"...","expectedSeq":N}` 或直接写动作对象（未指定单项 `expectedSeq` 时按起始 `--expected-seq` 逐条顺延递增校验）。
- 加上 `--with-state`（可叠加 `--compact`）可在动作成功后直接拿到最新 `state`（省一次 `state` 调用）。
- **非法动作与并发冲突不崩溃**：若字段错误、规则不满足或并发锁繁忙，退出码为 `2`，stdout 仍返回结构化 JSON。对战台在提交内核前会校验远程目标可见性——`SpreadFaith` 仅允许作用于己方城市或你已探索记住的敌方城市（`knownCities`），`ReclaimCity` 仅允许作用于当前视野内的中立营地，对未见过的迷雾城市提交会直接返回通用 `invalid-command`（不扣供奉点/金币、不产生事件）。拒绝诊断仅当原因只与**本座位自身状态**（金币、经验、库存、冷却、科技、本城/赛季上限等）或**已知/当前可见目标**相关时，才会透传白名单原因码（如 `harvest-own-territory`、`season-entered`、`hall-gold`、`insufficient-gold`、`xp-insufficient`、`spread-range`、`peace-required` 等）；**凡涉及视野外/未探明对象或非己方实体时，一律返回通用 `invalid-command`**，绝不通过成功结果或报错泄露迷雾信息：
  ```json
  { "ok": false, "code": "unreachable", "reason": "unreachable", "hint": "目标坐标不在该单位当前移动范围内或被阻挡。", "expectedSeq": 14 }
  ```
  - 遇到规则拒绝：读取 `hint` 与最新 `state`，修正后继续，不要卡死重试同一非法动作。
  - 遇到 `stale-command`：重新调用 `state` 取得最新 `commandSeq` 后再提交。
  - 遇到 `busy`（HTTP 503）：表示对局目录正在写入或重放校验，稍等 1–2 秒后重试即可。

### 5. 结束回合
```bash
# HTTP 联机模式（--expected-seq 必填；若本回合零动作或仍有空闲城市，会附带非阻塞 warnings 提示，传 --force 可跳过）
node tools/agent-arena/arena.mjs end-turn \
  --url http://127.0.0.1:8790 --match-id <对局ID> --token <你的seatToken> \
  --expected-seq <commandSeq> \
  --reason "本轮科研、排产与单位调动全部完成，结束回合"

# 本地目录模式（--token 必填；确认有意空过或保留空闲城时可加 --force 静默提示）
node tools/agent-arena/arena.mjs end-turn \
  --match <对局目录> --seat <你的座位号> --token <你的seatToken> \
  --expected-seq <commandSeq> \
  --reason "本轮科研、排产与单位调动全部完成，结束回合"
```
- **防呆提示（不阻止提交）**：执行 `end-turn` 时，若本回合未提交过任何非 `EndTurn` 动作，或名下仍有生产队列为空的空闲城市，命令仍会正常结束回合，但返回 JSON 中会附带 `warnings` 数组提醒核查；显式加 `--force`（HTTP 请求体传 `"force": true`）可跳过提示。

---

## 四、常用动作 JSON 速查（优先直接从 `legalActions` 复制）

| 类别 | 动作 JSON 示例 |
|---|---|
| 选择科研 | `{"type":"SetResearch","techId":"domestication"}` |
| 安排生产 | `{"type":"SetProductionQueue","cityId":1,"orders":[{"item":{"kind":"building","defId":"pasture"}}]}` |
| 训练宝可梦 | `{"type":"SetProductionQueue","cityId":1,"orders":[{"item":{"kind":"pokemon","defId":"rattata"}}]}` |
| 训练开拓队/工匠/商队 | `{"type":"SetProductionQueue","cityId":1,"orders":[{"item":{"kind":"logistics","defId":"settler"}}]}` |
| 建设施区 | `{"type":"SetProductionQueue","cityId":1,"orders":[{"item":{"kind":"district","defId":"researchDistrict","tileIndex":42}}]}` |
| 移动单位 | `{"type":"Move","unitId":3,"to":{"q":5,"r":4}}` |
| 攻击单位/城市 | `{"type":"Attack","unitId":3,"target":{"kind":"unit","id":19}}` / `{"kind":"city","id":4}` |
| 购买精灵球 | `{"type":"BuyBall","cityId":1,"ballId":"pokeBall","quantity":1}` |
| 捕捉野生 | `{"type":"Capture","unitId":3,"targetUnitId":19,"ballId":"pokeBall"}` |
| 建立城市 | `{"type":"FoundCity","unitId":2}` |
| 改良地块 | `{"type":"ImproveTile","unitId":10,"tileIndex":55,"kind":"berryFarm"}` |
| 进化单位 | `{"type":"Evolve","unitId":3,"intoSpeciesId":"charmeleon"}` |
| 选规章/政体/方针 | `{"type":"SetCharter","charterId":"gymCode"}` / `{"type":"SetGovernment","governmentId":"gymLeague"}` / `{"type":"SetPolicies","policyIds":["gymChallenge","harvestFestival"]}` |
| 宣战/停战/回应 | `{"type":"DeclareWar","targetPlayerId":1}` / `{"type":"MakePeace","targetPlayerId":1}` / `{"type":"RespondPeace","targetPlayerId":1,"accept":true}` |
| 贸易/同盟 | `{"type":"ProposeTrade","targetPlayerId":1}` / `{"type":"ProposeAlliance","targetPlayerId":1}` |
| 供奉/创教/传教 | `{"type":"MakeOffering","cityId":1,"resource":"gold"}` / `{"type":"FoundFaith","legend":"lugia","tenets":["missionaries","pilgrims"]}` / `{"type":"SpreadFaith","cityId":4}` |
| 领袖主动技 | `{"type":"UseLeaderAbility"}` |
| 结束回合 | `{"type":"EndTurn"}` |

---

## 五、推荐的 Agent 每回合决策循环

1. 调用 `wait`（HTTP 模式传 `--url` / `--match-id` / `--token`；本地模式传 `--match` / `--seat` / `--token`），拿到 `event` 与最新 `state`。
2. 按 `event` 分支：
   - `event === "finished"` 或 `event === "eliminated"`：安全结束本局循环；
   - `event === "timeout"` 或 `event === "paused"`：**直接重新调用 `wait` 继续阻塞等待（两者均已等待本次超时窗口，不会空转），切勿中途退出对局**；
   - `event === "your_turn"`：进入决策。
3. 浏览 `state.briefing`、自身风格配置文件（目标/优先级/禁忌）和 `state.legalActions`：
   - 先清空 `legalActions.urgent`；
   - 再确保科研（`research`）、规章/政体/方针（`governance`）、空闲城市排产（`cities`）不空转；
   - 再执行高价值全局与外交动作（`global`、`diplomacy`）；
   - 最后逐个处理可行动单位（进攻/捕捉/建城/改良/圣所/巢穴/向目标与前沿移动）。
4. 每个动作带 `--expected-seq <commandSeq>`、`--with-state` 和一句清晰的 `--reason`。
5. 所有单位与城市事项处理完毕后，执行 `end-turn --expected-seq <commandSeq> --reason "..."`，回到第 1 步。

---

## 六、主持人常用管理命令与令牌分发流程

### 令牌安全与分发规范
1. `create` 的标准输出包含 `tokens.adminToken` 与全部 `tokens.seats[<id>]`，**仅由主持人本人查看并保存，绝不可贴给参赛 Agent**。
2. 主持人分别把**对应座位的单个 `seatToken`** 交给该座位的 Agent；**真实 LLM Agent 参赛（含 PvP 与 PvE）请一律启动 `serve` 托管对局目录**，不要把对局目录路径或文件读权限暴露给 Agent。
3. `status` / `summary` 在对局进行中（`running` / `paused`）属于受控接口：
   - 必须携带令牌；**无令牌会返回 `401 unauthorized`**。
   - **主持人（`adminToken` / `serverAdminToken`）**可看全量指标、所有座位曲线与完整里程碑。
   - **参赛座位（`seatToken`）**只能看到公共基础信息（默认座位名为 `Agent-<id>` / `AI-<id>`，默认领袖与御三家仅按 `(seed, seatId)` 分配、与风格解耦，不含对手风格或人格；注：领袖 ID 本身属于游戏内公开信息）、本座位曲线与经 `projectEvents` 迷雾投影后的可见里程碑，不会泄露对手的风格、金币、科技、兵力、分数、行为统计或未探明事件。
   - 对局结束（`finished`）后，全量 `summary` 与 `status` 自动公开，便于复盘。
4. 防误覆盖：`create` 遇到目标目录已有 `match.json` 时会直接拒绝（`match-exists`），仅 CLI 显式传 `--force` 才允许覆盖（并自动清理旧对局的 `decisions/`、`events/` 与 `summary.json`）；HTTP 建局接口一律不允许覆盖（返回 `409`），且 `--single` 模式下禁用 HTTP 建局（返回 `405`）。
5. 管理命令鉴权：`pause`、`resume`、`settle` 在本地目录与 HTTP 模式下均须携带管理员令牌（`--token <adminToken>` / `Bearer <adminToken>`）；座位令牌与无令牌都会被拒绝（`401 unauthorized`）。`verify` 为只读重放校验，本地模式保持公开。

```bash
# 开 2 Agent PvP 对局（默认 v29，40 轮上限示例；已有 match.json 会拒绝覆盖，需重建才加 --force）
node tools/agent-arena/arena.mjs create --dir /tmp/civ-pvp \
  --seats agent:conquest,agent:science --seed 42 --map small --gameplay 29 --round-cap 40

# 开 Agent 对内置 AI 的 PvE 对局
node tools/agent-arena/arena.mjs create --dir /tmp/civ-pve \
  --seats agent:faith,ai:aggressive,ai:expansion --seed 42 --map small --gameplay 29 --round-cap 40

# 启动 HTTP 权威对战服务（真实 LLM Agent 参赛（含 PvP 与 PvE）必选：全接口 Bearer 令牌隔离 + 迷雾投影 + 长轮询）
# 未传 --admin-token 时会自动生成 serverAdminToken 并仅打印到主持人终端
node tools/agent-arena/arena.mjs serve --dir /tmp/civ-pvp --single --port 8790

# 主持人查看全量状态 / 生成全量摘要（进行中须带 --token <adminToken>；结束后可不带令牌查看全量；verify 本地只读公开）
node tools/agent-arena/arena.mjs status  --match /tmp/civ-pvp --token <adminToken>
node tools/agent-arena/arena.mjs summary --match /tmp/civ-pvp --token <adminToken>
node tools/agent-arena/arena.mjs verify  --match /tmp/civ-pvp

# 暂停 / 断点续打（自动全量重放校验）/ 延长回合上限 / 手动提前按计分结算（均须带管理员令牌）
node tools/agent-arena/arena.mjs pause  --match /tmp/civ-pvp --token <adminToken> --reason "暂停复盘"
node tools/agent-arena/arena.mjs resume --match /tmp/civ-pvp --token <adminToken>
node tools/agent-arena/arena.mjs resume --match /tmp/civ-pvp --token <adminToken> --extend-round-cap 60
node tools/agent-arena/arena.mjs settle --match /tmp/civ-pvp --token <adminToken> --reason "第 30 轮提前计分结算"

# 脚本化 Bot 联调（支持本地目录或 HTTP 模式）
node tools/agent-arena/arena.mjs bot --url http://127.0.0.1:8790 --match-id default --token <seat0Token> --mode heuristic
```

每局产出文件（位于 `<对局目录>` 下）：
- `save.json`：标准可重放存档（与核心 `deserializeSave` / `replay` 及浏览器端导入完全兼容）
- `decisions/seat-<id>.jsonl`：每位玩家（含内置 AI）的逐条决策日志（动作、理由、成败、事件）
- `timeline.jsonl`：逐轮指标快照（分数、城市、人口、科技、金币、兵力、击坠、各胜利路线进度）
- `milestones.jsonl`：关键节点事件（建城、开战、停战、建教、改宗、攻城、圣所/道馆/大会、预警、淘汰）
- `summary.json`：结构化对局摘要（胜负、排名、关键节点、逐轮数据曲线、座位行为统计）

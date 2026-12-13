# 分支试玩的发布与恢复

网页和联机服务共用一份发布包。定时器只核对远端指定分支和管理员放入收件目录的放行记录。本地领先提交、没有放行记录、校验失败、网络不可用都会保留当前版本。安装新脚本需要单独安排维护窗口。合入代码不会更新已安装的脚本。

## 质量与工单

在带有 main 基线的独立、干净检出上运行。需要 Node 22.18 以上、npm、Git、zip、unzip、tar、Playwright Chromium。以下变量指向绝对路径，OUT 是仓库外的新目录，GAME_ORDER_DIR 是工单目录。先按仓库流程安装锁定依赖。

```bash
cd "$PROJECT"
npm ci
node tools/factory-evidence.mjs prepare "$OUT"
node tools/preview/package.mjs "$PROJECT" "$OUT/candidate.zip"
```

prepare 在工单进程外运行完整 check:full。成功才写 full.json，绑定前后未变的提交、Node 版本、依赖锁、退出码和 full.log 摘要。失败时保留日志，在新目录复跑。测试端口冲突时可通过 E2E_PORT 和 E2E_PROD_PORT 另选端口。截图场景的轮次应在该种子终局之前。

按 game-factory 的阶段契约填写 evidence 下的检查表，把 full.json 与 full.log 一同列入 qa.json 的 files。每阶段在审核附件后执行一次绑定，再由流水线复核。例子中以 qa 为例。

```bash
export GAME_ORDER_DIR
node tools/factory-evidence.mjs bind qa
npm --prefix "$KIT" run -s factory -- resume "$ORDER" --project "$PROJECT" --store "$STORE" --run
```

300 秒的单阶段进程只读检查提交与附件，不运行长测试或部署。已绑定的文件变更会被拒绝。保留原证据，在新工单重新审核改变的内容。

## 上线前

1. 给每个环境单独配置数据目录、端口、服务、存档和收件目录。服务进程必须用包内的 server 与 www。候选包从 Git 提取服务端，在隔离目录验证其模块可加载。前端关闭 Vite 的 public 拷贝，从同一提交提取地形、建筑、原创训练家以及现网已有的 276 张精灵和插画、9 张领袖头像。后两目录锁定到 ce35255 的 Git 树，保留原有来源清单，变化时停止打包并另行复核。角色相关图片不适用 CC0，沿用现有内网范围，授权边界见 ASSETS-LICENSE.md。打包时从回环地址打开实际成品，核对种子 31 首回合妙蛙种子的原图字节和横竖屏截图中可见的像素。截图及 pixels.json 保存在输出 ZIP 旁的 .screens 目录，检查失败不能生成发布包。包内没有 Git 元数据、房间存档、APK、私钥或环境文件。
2. 初始化或从旧版目录结构迁移时，先在隔离环境用已核验的基线包和独立保存的摘要执行下文 restore，确认首页、手册、编辑器、联机、读档都正常。备份已有部署与服务配置。仅有网页静态文件不足以恢复联机。当前包的原始 ZIP 保存在 DATA/archives，摘要在 current/.archive-sha256。
3. 管理员将 candidate.zip、full.json、full.log 和当前原始包 rollback.zip 放在 DATA/inbox。核对测试、包的版本、授权范围和所有摘要，最后原子写入 approval.json。收件目录由可信发布者控制，不能交给构建脚本或游戏用户写入。摘要用于校验完整性，审批权限来自操作系统目录权限。示例中的占位符需换成实际值。

```json
{
  "approved": true,
  "branch": "main",
  "commit": "<远端分支的完整提交 ID>",
  "bundle": "<candidate.zip 的 SHA-256>",
  "qa": "<full.json 的 SHA-256>",
  "rollback": "<rollback.zip 的 SHA-256>"
}
```

4. 初装服务前先确认目标环境。install.sh 管理默认服务，禁止用于并行试玩。并行环境复制 run.sh、release.mjs、update.sh 到自己的 DATA/bin，令 POKEMON_CIV_PREVIEW_ENV 指向专用配置，设置独立的 PREVIEW_UNIT（省略 .service）、PREVIEW_NODE、PREVIEW_WORKTREE、PREVIEW_BRANCH、PREVIEW_DATA、PREVIEW_SAVE_DIR、PREVIEW_APP_DIR、PREVIEW_HOST、PREVIEW_PORT，HTTP 环境留空 PREVIEW_TLS_PORT。让 systemd 用户服务运行 bin/run.sh，发布时在相同环境运行 bin/update.sh。

计时器检查指定远端分支、审批、完整测试日志、锁文件、前后端版本和回退包逐文件散列。检查完成才原子切换 current 并重启。run.sh 固定真实路径，旧进程始终读原版本。新服务健康检查需同时报告目标提交和同版网页，否则切回旧指针并重启。重复检查相同包不重启。发布会中断内存中的房间，先通知玩家导出对局，避开对战时段。恢复后建房重连并复核存读档。

## 手动回退

先暂停对应环境的更新定时器，撤回此次审批，确认恢复目标与可信摘要。只对该环境执行以下命令。

```bash
node "$DATA/bin/release.mjs" restore "$DATA" "$ROLLBACK_ZIP" "$TRUSTED_SHA256"
systemctl --user restart "$PREVIEW_UNIT.service"
curl --noproxy '*' -fsS "http://$PREVIEW_HOST:$PREVIEW_PORT/healthz"
```

复核 build.commit 和服务端 commit。迁移前旧版服务只报告 build.commit，此时还要复核包内服务端文件散列及进程实际路径。核验页面和主资源摘要、建房与座位重连、旧档读入后，另行批准下次更新。恢复程序保留历史目录和压缩包，运维需跟踪磁盘空间。

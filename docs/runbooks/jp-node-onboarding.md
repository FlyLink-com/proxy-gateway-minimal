# JP 子节点（node-vultr-jp-01）接入 Runbook

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: jp_node_onboarding
  superseded_by: null
  last_verified_at: 2026-12-28
  production_authority: false
```

Risk: A（节点/生产/凭据边界）。本 PR 只入仓代码+脚本+物料，
**不合并、不部署、不写生产 D1、不改 secret/DNS、不往 JP 机注入生产凭据**。
每一步生产动作都须 Yi 单独点头；本文件是届时照单执行的清单。

节点事实（2026-12-28 建成）：Vultr 东京 `jp2.gccwebos.com`，
三协议同 BWH 布局/端口（vless-reality TCP 8443 / hy2 UDP 10443 /
tuic UDP 443），channel 名 `channel-vultr-jp-01-{vless-reality-tcp,hy2,tuic}`，
REALITY publicKey/shortId 为公开值（见 secret 组装脚本常量）。
生产现状：JP 未进渲染、注册表无 JP 行、存量用户无 JP 材料、
BWH 计量采集 2026-12-23 起停摆、内部接口原为全局共享 token。

## 顺序总览

注册行 → JP 本机装 sync/metering 并注入节点 token → 存量回填 →
测试账号载体验收 → secret 等价性验证后翻渲染 → 验证与回滚待命。
任一步失败停在该步回滚，不要跳步翻渲染（Worker 渲染无回执门控，
顺序就是门控）。

## 0. 前置

- 本 PR 过独立评审并合并；Worker 部署（含 `INTERNAL_NODE_TOKENS_JSON`
  secret 写入：JP 节点 token → JP 三 channel 白名单）单独点头。
  **底线：JP 机上不放能拉 BWH 材料的全局 token**，只放 JP 节点 token。
  旧全局 token 保留给 BWH 过渡；BWH 后续轮换到节点 token 后再退役。
- 节点 token 生成规范：≥32 字节密码学随机（如
  `openssl rand -base64 48`，在受控环境生成、值不进聊天/日志/仓），
  **必须与全局 token 不同值、也不同于任何其他节点 token**——代码对
  「节点 token 与全局同值」或「同一 token 配给多个节点」一律
  fail-closed 拒绝（等于没作用域，宁可不通也不能默默放宽）。
  生成后只写入 Worker secret 与 JP 机 env（0600）。
- Vultr 充值确认：信用约 7 美元、5 美元/月档约撑 1 个多月，
  接生产前充值防停机；流量档 1024 GB/月，超额按量收费，盯用量。
- JP 机 Node 运行时：仓 engines 要求 `>=20.10.0 <21 || 22.x || …`，
  JP 机尚未装 Node，装 22 LTS（满足 engines）；装后 `node --version`
  核对再落代码。
- 代码落 `/opt/flylink-node`，拷贝清单是 sync+metering 的真实 import
  闭包（照单拷贝即可启动，本地已按此清单组装干跑验证 import 不崩）。
  第 8 批提取后，三采集器、两个 reader、失败封装、计数器解析与计量
  客户端的实现已迁到 `shared/edge-node/`，agent 直接 import shared
  实现；`server/services/` 下的同名文件只是给 server 侧用的转发
  shim，不在节点闭包内，不要拷。清单与实际闭包的一致性由
  `server/tests/jp-node-copy-manifest.test.mjs` 自动核对：代码新增或
  移除 import、或清单漏改，该测试都会失败。
  <!-- node-copy-manifest:start -->
  - `agent/credential-material-sync.mjs`
  - `agent/node-metering-agent.mjs`
  - `shared/edge-node/hysteria2-usage-collector.mjs`
  - `shared/edge-node/metering-worker-client.mjs`
  - `shared/edge-node/mihomo-connection-delta-usage-reader.mjs`
  - `shared/edge-node/mihomo-tuic-usage-collector.mjs`
  - `shared/edge-node/strict-json-scan.mjs`
  - `shared/edge-node/usage-collector-failure.mjs`
  - `shared/edge-node/xray-recovery-counter-parser.mjs`
  - `shared/edge-node/xray-stats-cli-usage-reader.mjs`
  - `shared/edge-node/xray-vless-usage-collector.mjs`
  <!-- node-copy-manifest:end -->
  env 文件 0600 root；`/etc/flylink-node/` 目录手工建（0700 root）。

## 1. 注册行

执行 `ops/jp-node/register-node-vultr-jp-01.sql`（先替换时间占位符）。
一行 `node-vultr-jp-01`、channel_refs 首位 vless、
metadata.autoIssuance=false（礼品卡默认节点不被劫持）。
此后新礼品卡/Admin 载体自动带 JP 三 channel 材料；订阅渲染未开，
用户无感。
回滚：`ops/jp-node/rollback-node-vultr-jp-01.sql`（status=retired）。

## 2. JP 本机 sync + 计量 agent

- 装 systemd 模板 `ops/jp-node/systemd/flylink-credential-sync.*` 与
  `flylink-node-metering.*`（各 1 分钟 timer）。sync unit 带
  `StateDirectory=flylink-node`（0700），systemd 在 ExecStart 前建
  `/var/lib/flylink-node/`，TUIC 材料合并写
  `credential-materials.json` 不再因目录不存在失败；metering unit
  的 `StateDirectory=flylink-node-metering` 同理建状态目录。
- env：`CREDENTIAL_SYNC_CHANNELS` / `NODE_METERING_CHANNELS` 均为
  JP 三名（hy2,tuic,vless 顺序）；write token 填 JP 节点 token；
  protector 钥匙与 BWH 同值（材料同一把钥匙加密，无法按节点拆；
  节点 token 作用域把爆炸半径收窄到 JP 材料）。
- stats secret 来源（JP 本机提取，不打印、不离开 JP 机）：hy2
  `EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN=127.0.0.1:26080`、
  `EDGE_HYSTERIA2_TRAFFIC_STATS_SECRET` 取 `/etc/hysteria/config.yaml`
  的 `trafficStats.secret`；mihomo
  `EDGE_MIHOMO_USAGE_CONTROLLER_URL=http://127.0.0.1:19090`、
  `EDGE_MIHOMO_USAGE_CONTROLLER_SECRET` 取 `/etc/mihomo/config.yaml`
  顶层 `secret`。在本机用脚本把两值直接写进 metering env（0600），
  不要 echo 到终端/日志；写完核对 env 文件权限与变量名齐全。
- 先 `CREDENTIAL_SYNC_DRY_RUN=1` / `NODE_METERING_DRY_RUN=1` 各跑一轮
  看计数，再启用 timer。计量 dry-run 无副作用：hy2 不清计数
  （clear 被剥掉）、TUIC 状态游标不推进、不上报；上线后重跑
  dry-run 也不会吃掉一分钟计量。确认测试凭据条目被孤儿清理删除
  （`/root/flylink-jp-test-credentials.txt` 手动清理并核三份配置）。
- 健康探针：`ops/jp-node/jp-node-health-check.sh`（SSH 经 BWH 跳板，
  只读 JSON：三服务、监听端口、证书到期、sync/metering timer 最近
  结果与触发年龄、计量状态文件年龄）。
回滚：停两个 timer；JP 配置回到测试条目状态或留空用户集，
生产用户不受影响（渲染未开）。

## 3. 存量回填

`ops/jp-node/backfill-jp-materials.mjs`：先 dry-run 看计数
（requests/toBackfill/materialRows），核对量级后 `--execute`
（须 `JP_BACKFILL_CONFIRM` + D1 凭据 + protector 钥匙 env）。
确定性 credential_ref、insert-or-ignore、分批、只输出计数。
中途失败（材料行已落、edge 行未落）直接重跑即收敛：脚本预读已有
材料 digest（含孤儿材料行），edge 行绑已有 digest、不再铸新材料；
重跑 dry-run 报 toBackfill=0 才算回填完成，不要凭 execute 跑过就
翻渲染。权益窗口：已过期权益/已过期 tenant 不回填；未生效（排队）
权益保留回填（窗口打开时仍需 JP 材料）。
前置：注册行先行；单写入端窗口（无其他带外 D1 写并行）。
回滚：JP 材料行留着无害（渲染未开不可见）；确需清理由单独评审的
删除脚本执行，本 PR 不提供批量删除。

## 4. 测试账号载体验收

**选行铁律（翻渲染开关前）**：Admin 链接选注册行决定 tenant 主
channel。测试载体必须选 **BWH vless 行**（autoIssuance 行），
**禁止选 JP 行给任何人发链接（含真实用户）**。原因：翻 secret 前
JP 条目不在渲染配置里，tenant 主 channel 若是 JP vless，渲染配置
无命中 → 订阅空集直接 403，验收与等价性比对都做不了；给真实
用户选 JP 行等于发一张打不开的订阅。注册行 active 到翻开关的
窗口内运营尤其注意。翻开关并验证 JP 在渲染中之后，此禁令解除。

用 Admin 链接给测试账号发载体（选 BWH vless 行，自动带 JP 材料），
验全链：
发证 → JP sync 建用户 → 三协议直连 JP 出口 → 计量上报入账
（source_ref 为 `jp01_*`）→ 订阅渲染（翻开关前应看不到 JP）→
超额/到期停供（sync 删孤儿）。验收后清理测试载体/凭据。
注意不对称风险：BWH 计量停摆未恢复时，JP 用量计入配额而 BWH
不计——用户可能在 JP 被停供、BWH 超额用不完。JP 计量上线与
BWH 采集恢复建议同轮决策，至少在翻渲染前明示。
计量语义注：hy2/TUIC 是 delta 采集，上报失败的那一分钟用量不补
（clear/游标推进在上报前，现行采集语义，JP 沿用）；agent 输出
failed 计数，巡检时看。TUIC 状态文件损坏会自愈（坏文件备份为
`.corrupt-<时间>` 后按首跑 warmup 重建，丢一分钟 delta）。

## 5. Secret 翻渲染

### SGP 决策门（未定夺前默认不静默下线）

现行 secret 里 SGP 三条是否还在，无法直接读 secret 证实；BWH
现行目录文件 2026-12-10 已清理为 3 条目（无 SGP）。**用 3 条目
目录组装并覆盖，若 secret 里仍有 SGP，等于对带 SGP 材料的存量
载体静默下线 SGP**——这正是要防的事。翻渲染前必须先过这个决策门，
三选一并记录定夺人（Yi）与依据：

1. **证实 SGP 已不在现行渲染**：等价性验证必须用**带 SGP 材料的
   存量载体样本**核订阅节点清单（该载体订阅里看不到 SGP，才证明
   secret 里没有 SGP）。新建测试载体无 SGP 材料，per-order 门控
   会把 SGP 条目丢弃，订阅里看不到 SGP ≠ secret 里没有 SGP，
   **新建测试载体测不出这个差异，禁止用它做 SGP 等价性判断**。
   证实后可用现行 3 条目目录 + `--sgp=keep`（或 drop，结果相同）。
2. **保留 SGP**：用 6 条目备份目录组装 keep：
   `--catalog=/etc/gccgw-bwh-catalog/proxy-servers.json.bak-sgp-cleanup-20261211 --sgp=keep`。
   SGP 占位符在 .env 里缺失时脚本报错列变量名，正好暴露物料缺口，
   先补物料再组装，不许绕过。
3. **Yi 明确接受 SGP 随本次覆盖下线**：记录原话后用
   `--sgp=drop`（或 3 条目目录）组装。

未定夺前默认走 2（保留）或停在此步，**不许用 3 条目目录 +
默认 keep 蒙混过关**：builder 在 `--sgp=keep` 但输入无 SGP 条目
时会打印显式警告（stderr）且 summary 带 `sgpWarning`，看到警告
必须停下回到本决策门。`--sgp` 只接受 keep/drop，其他值直接报错。

### 组装与翻开关

在 BWH 本机跑 `ops/jp-node/build-subscription-secret-package.mjs`
（目录文件 + .env 重建现行包 → 加 JP 三条目；值不离开 BWH、
输出 0600、只打印路径、计数与 server 名）。目录文件按上节决策门选
（3 条目现行目录或 6 条目备份目录）。
基线包（回滚件）：脚本先把未加 JP 条目的重建现行包单独写到
基线路径（`--baseline-out=<path>`，缺省为 `--out` 路径加
`.baseline.json` 后缀），0600 并校验无 `${}` 残留/重名，校验与
写入都成功后才写含 JP 的新包；基线写失败则新包不写。基线路径
不得与 `--out` 相同。翻开关前确认基线文件在位（0600、条目数与
输出 `baselineTotal` 一致），它就是回滚时重传的那一份。
硬门：等价性验证——带 SGP 材料的存量载体样本订阅节点名/host
与重建包比对（见决策门 1），BWH 三节点不变、SGP 结论与决策门
一致，才许翻。
验证通过后 `wrangler secret put SUBSCRIPTION_PROXY_CONFIG_JSON`
整包覆盖（无灰度）。JP 条目：host jp2.gccwebos.com、bundle
`vultr-production-a`、vless stable priority 15、hy2 weak-network、
tuic canary、per-order、显示名与 BWH 区分唯一。
回滚：把基线包文件（`--baseline-out` 路径，缺省
`<--out>.baseline.json`）整包重传
`wrangler secret put SUBSCRIPTION_PROXY_CONFIG_JSON`（一分钟级；
基线包在组装时已按 SGP 决策门定版，不需重新组装，禁止临时
重跑脚本现组回滚包）；JP 注册行/材料留着无害。回滚后核订阅
节点清单回到翻开关前（无 JP 三条目），再决定是否重翻。

## 6. 翻后验证

- 测试账号 + 抽存量账号订阅：6 节点（BWH3+JP3）名称/协议/host
  正确，BWH 三节点不变；桌面投影同源顺带看。
- JP 健康探针全绿；计量样本持续入账；sync 每分钟成功。
- 盯 Vultr 用量与 BWH 带宽告警；证书到期（2027-03-28）自动续期
  已实测 dry-run，仍纳入探针。

## 已知后补（骨架，不在本最小路径）

节点注册接口、节点钥匙作用域通用化（本次为最小版：JP token→
JP 三 channel 白名单 + 旧全局过渡）、存量补发任务化、渲染读 D1
节点列表、回执门控、Admin 面板注册/启用/停用与状态查看、
Admin 台账 JP 分类（JP 用量暂落 other_sources）、BWH 计量恢复。
手工步骤清单见工作区 skeleton-backlog。

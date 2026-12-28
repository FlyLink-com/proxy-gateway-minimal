# JP 子节点（node-vultr-jp-01）接入 Runbook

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
- Vultr 充值确认：信用约 7 美元、5 美元/月档约撑 1 个多月，
  接生产前充值防停机；流量档 1024 GB/月，超额按量收费，盯用量。
- JP 机 Node 运行时安装、代码落 `/opt/flylink-node`（agent/ +
  server/services/edge/ + server/services/platform/metering-worker-client.mjs
  + shared/ 依赖树），env 文件 0600 root。

## 1. 注册行

执行 `ops/jp-node/register-node-vultr-jp-01.sql`（先替换时间占位符）。
一行 `node-vultr-jp-01`、channel_refs 首位 vless、
metadata.autoIssuance=false（礼品卡默认节点不被劫持）。
此后新礼品卡/Admin 载体自动带 JP 三 channel 材料；订阅渲染未开，
用户无感。
回滚：`ops/jp-node/rollback-node-vultr-jp-01.sql`（status=retired）。

## 2. JP 本机 sync + 计量 agent

- 装 systemd 模板 `ops/jp-node/systemd/flylink-credential-sync.*` 与
  `flylink-node-metering.*`（各 1 分钟 timer）。
- env：`CREDENTIAL_SYNC_CHANNELS` / `NODE_METERING_CHANNELS` 均为
  JP 三名（hy2,tuic,vless 顺序）；write token 填 JP 节点 token；
  protector 钥匙与 BWH 同值（材料同一把钥匙加密，无法按节点拆；
  节点 token 作用域把爆炸半径收窄到 JP 材料）。
- 先 `CREDENTIAL_SYNC_DRY_RUN=1` / `NODE_METERING_DRY_RUN=1` 各跑一轮
  看计数，再启用 timer。确认测试凭据条目被孤儿清理删除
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
前置：注册行先行；单写入端窗口（无其他带外 D1 写并行）。
回滚：JP 材料行留着无害（渲染未开不可见）；确需清理由单独评审的
删除脚本执行，本 PR 不提供批量删除。

## 4. 测试账号载体验收

用 Admin 链接给测试账号发载体（自动带 JP 材料），验全链：
发证 → JP sync 建用户 → 三协议直连 JP 出口 → 计量上报入账
（source_ref 为 `jp01_*`）→ 订阅渲染（翻开关前应看不到 JP）→
超额/到期停供（sync 删孤儿）。验收后清理测试载体/凭据。
注意不对称风险：BWH 计量停摆未恢复时，JP 用量计入配额而 BWH
不计——用户可能在 JP 被停供、BWH 超额用不完。JP 计量上线与
BWH 采集恢复建议同轮决策，至少在翻渲染前明示。

## 5. Secret 翻渲染

在 BWH 本机跑 `ops/jp-node/build-subscription-secret-package.mjs`
（目录文件 + .env 重建现行包 → 加 JP 三条目；值不离开 BWH、
输出 0600、只打印计数与 server 名）。
硬门：等价性验证——测试账号订阅节点名/host 与重建包比对，
确认 SGP 三条是否仍在现行渲染里，据此选 `--sgp=keep|drop`
（默认 keep；drop 等于下线 SGP，须 Yi 确认）。
验证通过后 `wrangler secret put SUBSCRIPTION_PROXY_CONFIG_JSON`
整包覆盖（无灰度）。JP 条目：host jp2.gccwebos.com、bundle
`vultr-production-a`、vless stable priority 15、hy2 weak-network、
tuic canary、per-order、显示名与 BWH 区分唯一。
回滚：重传第 1 步重建包（一分钟级）；JP 注册行/材料留着无害。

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

# 剩余裁定按推荐推进：逐项方案与停点（2026-12-08）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: recommended_path_decisions
  superseded_by: null
  last_verified_at: 2026-12-08
  production_authority: false
```

基线 master `01acb78c`。Yi 已定全部按推荐推进。本文只记方案与停点：
不合并、不部署、不切写权、不改生产配置/D1/BWH/Access/Vercel/AWS，
不含任何凭证值。业务写仍关闭，写入仍在 BWH。

## 1. relay：找现有入口 / 备新建方案

现状（2026-12-08 实测）：仓库无 relay 调用代码（`CF-Access-Client`
零命中），Vercel 连接器对 gccltd scope 回 403，relay 项目/域名/路由/
环境变量名无记录；公网未认证探针 403，Access 仍挡在 Worker 外。

新建方案（备好，不执行）：

- 在 Vercel 新建独立 relay 项目（与公司站/Portal/Admin 静态项目分开），
  只暴露转发路由，不承载业务逻辑。
- relay 环境变量只放两类：Access service token（client id/secret）
  与 Worker Bearer；值只进 Vercel 环境变量与 1Password，不进仓库/聊天。
- 转发时注入 `CF-Access-Client-Id/Secret` 与 Worker 鉴权头；
  透传方法/路径/查询/正文与幂等键，不缓存写响应。
- 上线前验收：无凭证 403、错凭证 403、带凭证只读全链通、
  写路径仍因业务写关闭回 503。

停点：Vercel gccltd scope 授权（Yi 动手）后先盘点现有项目，
确认真无 relay 再新建；新建项目与注入凭证需 Yi 批准。

## 2. FREEZE_LOCAL_KEY：1Password + BWH 环境文件（不写生产）

现状：代码已就绪（`server/routes/freeze-local-auth.mjs`，≥32 字符、
常量时间比较、带转发头一律拒、未配置 fail-closed），
`server/state.mjs` 从 env `FREEZE_LOCAL_KEY` 读。

方案：Yi 在 1Password 建条目存值；部署时由 Yi/授权管道写入 BWH
环境文件（权限 600、属主服务账号），重启后用 loopback 无转发头
请求验证：无 key 403、错 key 403、对 key 通。轮换 = 换 1Password
值 + 改环境文件 + 重启，旧值立即失效。

停点：生成/写入生产值是 Yi 动手项，本轮不写生产。

## 3. coin 冲突：以 BWH 为准，隔离保留

处置：冲突行不合并、不覆写历史；D1 侧冲突记录隔离保留（标记
来源与冲突字段），钱包余额以 BWH 账本为准；纠正只走获准的
冲正/补偿/调整记录。切写权前逐行对账，冲突未清的账号不切。

停点：真实冲突清单需生产只读对账后才有，本轮不查生产库。

## 4. usage：只迁 rollup/cursor，样本 90 天（已落代码）

- 迁移范围：`platform_usage_rollups` + `platform_usage_counter_cursors`；
  历史样本不迁。
- 样本保留默认 90 天，可配置 `USAGE_SAMPLE_RETENTION_DAYS`
  （1–3650，非法值拒绝）；`pruneUsageSamplesIsolated` 只删过期
  样本，rollup/cursor 永不被该路径删。已加测试。
- 更新（Yi 2026-12-28）：样本保留默认改为 45 天（原 90 天），
  可配置项与只删样本、rollup/cursor 不删的口径不变；本节其余
  90 天字样为 2026-12-08 原始记录。

停点：生产定时清理的挂载（调度器）随计量切换批次做，本轮不挂。

## 5. epoch：服务端现读注入，去 header 依赖（已落代码）

业务写路由（confirm/quote/cancel/scheduler/callback/referral/
distribution/lease/receipt/metering）不再读 `x-writer-epoch`，
每请求从 D1 authority 行现读（`resolveServerEpoch`），非
D1_ACTIVE fail-closed；epoch-fenced batch 门仍在写入时原子复核，
中途翻转整批回滚。伪造/过期 header 被忽略（已加测试）。

Agent 协议路由保留 header 围栏：旧 agent 必须被识别拒绝，
不能被服务端悄悄换成新 epoch。这是刻意保留，不是遗漏。

## 6. 密钥托管：Cloudflare secrets + 1Password

- Worker 运行时密钥只进 Cloudflare secrets；1Password 存母本与
  轮换记录；仓库/聊天/日志不出现值。
- 每把密钥记：用途、注入位置、轮换步骤、失效验证。
- 轮换顺序：1Password 生成新值 → Cloudflare secrets 更新 →
  验证新值通/旧值拒 → 旧值作废。

停点：实际注入/轮换是生产操作，需 Yi 批准后逐把做。

## 7. Cognito：新建正式池 / 强制重登 / B-C-locked-Admin 分开（只备方案）

- 新建正式 Portal 池与 Admin 池（与现有试验池分开），
  Admin 强制 MFA，Portal 按既定策略；B-C-locked-Admin 独立，
  不与 Portal 共用 client。
- 账号不迁密码：切换时强制重登（新池建号/绑定
  `cognito-portal`/`cognito-admin` issuer，一账号一 active 绑定，
  旧绑定先 revoke）。
- Worker 只认正式池 issuer/client 配置；试验池配置切换时移除。

停点：建池、建 client、迁账号均未做，需 Yi 批准 AWS 操作。

## 8. 退款：认现语义（已落文档与测试断言）

capture-after 退款：consumed 退回 available、权益同批 revoke、
订单状态不改写（退款记录承载事实）、幂等键重放只退一次、
同订单新键二次退款 409 `order_already_refunded`；
推荐奖励按累计退款单调冲回。

## 9. 切序：身份 → 钱 → 订阅 → 计量（只备清单）

每批独立开关、独立验收、独立回退，不一刀切：

1. 身份：正式 Cognito 池 + 绑定切换 + 强制重登验收。
2. 钱：coin 对账清冲突 → 钱包/订单写切 D1 → 退款/充值验收。
3. 订阅：发行/链接/desired-state 切 D1 → 节点回执验收。
4. 计量：rollup/cursor 迁入 → 样本 90 天清理挂载 → 配额验收。

每批前置：authority/epoch 状态确认、备份、回退路径、
业务写开关只开本批。停点：任一批切换都需 Yi 单独批准。

## 10. #985 残留（已落代码）

delta guard 触发器预检此前只查子串，`WHEN 0` 或
`BEFORE UPDATE OF <其它列>` 的永不触发触发器能蒙混过关。
已收紧为精确触发形态（BEFORE UPDATE [OF 守卫列] ON 守卫表、
表名后直接 BEGIN、无 WHEN、abort 守卫消息），并加两例测试：
预检拒绝、零写入。G1/G2/G3/G4 等原开放门不变，不在本轮关闭。

## 11. DDL 0008/0009 审查包（不远程应用）

0008（Cognito identity bindings，49 行）：重建
`platform_identity_bindings` 放宽 issuer_ref 到
`cognito-portal/cognito-admin`，行原样复制，三个索引重建，
一账号一 active 绑定保留。审查点：DROP TABLE 前确认无其它表
外键引用它（迁移目录内无引用）；应用窗口内绑定写入须停；
应用后核对行数与索引、旧 issuer 行可读、新 issuer 可写。

0009（subscription/metering，189 行）：新建 issuance/link/
quota/usage sample/rollup/cursor/edge node/receipt/notification/
lease 共 10 表。审查点：entitlement/issuance 引用为不透明文本
（D1 尚无对应表，无外键）；不存订阅 URL/凭证材料；
`platform_usage_samples(edge_credential_ref, observed_at)` 索引
支撑 90 天清理；lease 一 node+channel 一 active 唯一索引。
样本表只为合成验证，生产只迁 rollup/cursor（见第 4 项）。

两份 DDL 均标注 local synthetic only。停点：远程应用需 Yi
批准并绑定目标库/窗口/备份，本轮不应用。

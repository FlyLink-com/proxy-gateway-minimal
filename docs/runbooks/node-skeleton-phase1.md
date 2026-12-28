# 子节点通用骨架一期 runbook（后端，2026-12-28）

Risk: A（节点/auth/schema）· Process: Yi 2026-12-28「同意放行实施」，
克隆施工 + Draft PR；合并/部署/migration 应用/开关翻转均等 Yi 单独点头。
Expected PR count: 后端 1 + Admin 前端 1（并行路）。
Production impact: 本 PR 本身零影响——migration 只写文件不应用，
新接口默认关（见开关表），渲染默认走旧 secret 包逐字节不变。

## 这是什么

把 JP 接入时的手工动作（手写注册 SQL、secret 里塞节点 token、
一次性补发脚本、整包 secret 翻渲染、人工按顺序确认回执）收进
Worker + Admin：一台新节点从注册到进订阅全程走接口，每步有回执
和审计。依赖升级下发/灰度/自动回退是二期，一期只显示版本与落后标记。

## 状态机

注册中 pending → 同步中 syncing → 就绪 ready → 异常 degraded
（心跳超 15 分钟自动摘除渲染 + ops 告警 outbox）/ 已停用 disabled
（停分发：不渲染、不再发新材料，现有连接不动）/ 已退役 retired
（终态，吊销全部钥匙；alias_until 未到期拒绝退役，护 BWH vless
别名行至 2027-03-17）。

就绪门控：listener（协议端口在监听）+ sync（凭据同步成功）+
metering（计量心跳）三回执 15 分钟内齐才进渲染。存量节点 adopt
后、首次就绪前，渲染仍走旧 secret 条目，不中断日本；首次就绪后
D1 状态权威，异常/停用即摘除（secret 里有残留条目也摘）。

## 开关（全部默认关，逐个翻）

| 开关 | 作用 | 翻开前提 |
|---|---|---|
| migration 0039 | 建骨架表 + ops 告警 kind 扩容 | Yi 点头应用生产 D1 |
| `ADMIN_WRITE_PRODUCTION_ENABLED` | Admin 写总闸（已有） | 现状 |
| `NODE_SKELETON_WRITE_PRODUCTION_ENABLED` | 节点 enroll/回执/补发写 | migration 已应用 |
| `NODE_RENDER_FROM_D1_ENABLED` | 渲染读 D1 节点列表 | 日本 adopt+enroll+回执就绪，且等价性核对通过 |
| metadata `node_role=super_admin` 或 `node_capabilities` | Admin 节点权限 | 单独数据动作，Yi 点头 |

## 日本平滑纳入顺序（部署点头后执行，本 PR 不执行）

1. 应用 migration 0039（0038 留给通知线 #1187 改号；若 0039 被占，
   本文件改下一个空号并在 PR 说明）。
2. 给 Yi 的 Admin 账号写 `node_role=super_admin`（数据动作）。
3. Admin adopt `node-vultr-jp-01`：填三条 channel 的 server 配置
   （与现行 secret 包里 JP 三条目逐字段一致），拿一次性安装 token。
4. JP 机装 skeleton agent（ops/node-skeleton/systemd 模板），
   env 放安装 token 跑一次 enroll → 得 per-node API token +
   per-node protector key（落 0600 env 文件，不打印）。
5. credential-sync 切 `NODE_PROTECTOR_KEY(_ID)` + 新 API token；
   计量切新 API token（旧 secret-map token 与全局 protector 在此
   之前一直可用，切换无中断；切完后从 secret 删 JP 条目、节点机
   删全局 protector key）。
6. 回执齐 → 节点 ready。核对等价性：D1 渲染与 secret 渲染逐字节
   对比（测试已钉住同构场景；生产翻开关前再用测试账号订阅比对）。
7. 翻 `NODE_RENDER_FROM_D1_ENABLED=true`；secret 包瘦身：删 JP
   三条目（`slimProxyConfig` 规则），确认 ≤5.1kB（Admin 节点列表
   显示 secret 大小门）。BWH 条目随退役进程处理，别名行不动。

## 新节点接入顺序

Admin 注册（名称/地区/协议端口/月额度）→ 复制一次性安装命令
（token 只显示一次、30 分钟过期）→ 节点开机装 agent enroll →
自动补发全部有效载体材料（进度 x/y，Admin 与节点详情可见）→
回执齐变就绪 → 进订阅。停用/退役在 Admin 危险区，退役打字确认。

## 钥匙模型

- 安装 token：一次性、过期、哈希存储，只显示一次。
- per-node API token：哈希存储、作用域（metering.write /
  materials.read / receipts.write / backfill.run / config.read），
  只能动自己节点；轮换双钥匙重叠（默认 24h），吊销立即生效。
- per-node protector key：D1 里被主钥匙包裹存储，明文只在
  enroll/轮换时给节点一次；材料同步时 Worker 把该节点材料从
  全局钥匙重加密到节点钥匙，节点机不再持有全局钥匙。
- 旧全局 write token 与 INTERNAL_NODE_TOKENS_JSON 过渡保留，
  作用域只限计量+材料；骨架新接口只认 D1 token。

## 未验项（PR 时点）

- 真机新节点全流程未验（开机费用未批准）：用模拟节点全流程测试
  + 日本 adopt 等价性测试代替，生产翻开关前须真机/测试账号复核。
- Admin 前端在并行路，本 PR 只后端接口。
- 告警投递渠道未定：degraded 告警进 ops outbox（默认不发送），
  与节点流量告警共用渠道配置，Yi 定渠道后开启。

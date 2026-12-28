# 子节点通用骨架一期 runbook（后端，2026-12-28）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: node_skeleton_phase1
  superseded_by: null
  last_verified_at: 2026-12-28
  production_authority: false
```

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
（终态，吊销全部钥匙）。

alias 语义（BWH vless 别名行，旧礼品卡领取窗至 2027-03-17）：
alias_until 未到期时退役与停用**都拒绝**（409
node_alias_protected）。停用就是停分发——渲染里无条件摘除，
包括 adopt 后还没就绪的节点；窗口内停用别名 channel 与退役
一样会打断旧礼品卡领取，所以没有「停用但继续渲染」的软停用。
窗口过后停用/退役照常，channel 立即离开渲染。

就绪门控：listener（协议端口在监听）+ sync（凭据同步成功标记
`credential-sync.ok` 新鲜）+ metering（计量成功标记
`node-metering.ok` 新鲜）三回执 15 分钟内齐，**且最新补发任务
已 done（adopt 存量节点无任务则放行）**，才进渲染。存量节点
adopt 后、首次就绪前处于 pending/syncing/degraded 时，渲染仍走
旧 secret 条目，不中断日本；首次就绪后 D1 状态权威，异常/停用
即摘除（secret 里有残留条目也摘）。新注册节点的 autoIssuance
（礼品卡默认节点）同样等首次 ready 才在 registry 生效，
pending 节点不会成为默认发卡节点；停用/退役/degraded 清除。

渠道配置解不开（D1 blob 损坏）只对「本应从 D1 渲染」的渠道
（ready 且 authoritative，或 ready 且无 secret 条目可兜底）整单
503；其余渠道丢弃或保留 secret 条目，不拖垮全部订阅。

三面同源（复评 P2 真修）：订阅渲染、desktop Grant 投影、Admin
分发 inventory 共用同一套 owned 解析（`resolveOwnedServers`：
`d1OwnedChannels` + `mergeOwnedServers` + undecryptable 分级）。
开关开后：secret 瘦身删掉 JP 条目（甚至整个 secret 去掉）不影响
desktop 发 JP、Admin inventory 仍列 JP；节点 degraded/disabled/
retired 时 desktop 与订阅同时停发（现有连接不动，恢复 ready 后
自动可发），Admin inventory 保留该 channel 并标
`nodeState`（ready/degraded/disabled/retired 等）+ 不可用，配置
解不开另标 `configUnreadable`，desktop 对 should-render 解不开
按渲染口径整单拒发（GRANT_CONFIG_UNAVAILABLE）。开关关时三面都
只读 secret、逐字节旧行为，所以瘦身 secret 必须在翻开关之后
（日本顺序第 7 步），翻开关前禁止瘦身。

## 开关（全部默认关，逐个翻）

| 开关 | 作用 | 翻开前提 |
|---|---|---|
| migration 0039 | 建骨架表 + ops 告警 kind 扩容 | Yi 点头应用生产 D1 |
| `ADMIN_WRITE_PRODUCTION_ENABLED` | Admin 写总闸（已有） | 现状 |
| `NODE_SKELETON_WRITE_PRODUCTION_ENABLED` | 节点 enroll/回执/补发写 | migration 已应用 |
| `NODE_RENDER_FROM_D1_ENABLED` | 渲染读 D1 节点列表 | 日本 adopt+enroll+回执就绪、等价性核对接口通过、告警送达证明（见下） |
| metadata `node_role=super_admin` 或 `node_capabilities` | Admin 节点权限 | 单独数据动作，Yi 点头 |

## 日本平滑纳入顺序（部署点头后执行，本 PR 不执行）

1. 应用 migration 0039（0038 留给通知线 #1187 改号；若 0039 被占，
   本文件改下一个空号并在 PR 说明）。
2. 给 Yi 的 Admin 账号写 `node_role=super_admin`（数据动作）。
3. Admin adopt `node-vultr-jp-01`：填三条 channel 的 server 配置
   （与现行 secret 包里 JP 三条目逐字段一致），拿一次性安装 token。
4. JP 机装 skeleton agent（ops/node-skeleton/systemd 模板），
   env 放安装 token 跑一次 enroll → 得 per-node API token +
   per-node protector key（落 0600 env 文件，不打印；默认路径
   `/etc/flylink-node/node-skeleton.env`，与 sync/metering unit
   加载的 enroll env 同一路径，不用另设
   `NODE_SKELETON_ENV_FILE`）。enroll
   先验后消费：节点停用/主钥匙缺失等拒绝不烧一次性 token，
   修好后同一 token 还能兑；停用节点拒绝 enroll。
5. credential-sync 与 node-metering 的 unit 模板已接线：各自
   EnvironmentFile 之后再加载 enroll 的 node-skeleton.env
   （可选文件），`NODE_API_TOKEN` 优先于旧
   `PLATFORM_METERING_WORKER_WRITE_TOKEN`，protector key/id 与
   channel 列表同源，不用手抄第二份。sync/metering 成功后分别
   触碰 `/var/lib/flylink-node/credential-sync.ok` 与
   `node-metering.ok`，skeleton agent 读标记发回执（旧
   secret-map token 与全局 protector 在此之前一直可用，切换
   无中断；切完后从 secret 删 JP 条目、节点机删全局 protector
   key）。再 enroll / 轮换时旧 API token 与旧 protector key
   都进 24h 重叠期，env 切换不用卡秒。
6. 回执齐 + 补发门过 → 节点 ready。翻开关门（三件缺一不可）：
   ① 等价性核对接口 `GET /api/admin/platform/nodes/render-equivalence`
   返回 `equivalent: true`（D1 合并渲染与 secret 包逐条目同序
   同字段、should-render 渠道无解不开；差异只报 channel 名）；
   ② 测试账号订阅在开关关/开下逐字节比对（full/provider/
   profile 三格式，含 supply 勾选），并核 desktop 投影与 Admin
   分发 inventory 在开关开后仍列 JP 且状态 ready；③ **告警送达证明**：
   degraded 告警不能只落 ops outbox——翻开关前必须实证告警
   真送达 Yi（选定渠道 email/telegram 并收到一条测试
   node_degraded 告警，或等价的送达回执）。没有送达证明，
   节点被自动摘除时没人知道，不许翻。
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
  全局钥匙重加密到节点钥匙，节点机不再持有全局钥匙。轮换后
  旧钥匙进 24h overlap（声明旧 key id 的 sync 照常），过期后
  fail-closed；节点 config 拉取能看到当前 active key id 与
  overlap 截止，agent 输出会标 protectorRotationPending。
- 旧全局 write token 与 INTERNAL_NODE_TOKENS_JSON 过渡保留，
  作用域只限计量+材料；骨架新接口只认 D1 token。

## 未验项（PR 时点）

- 真机新节点全流程未验（开机费用未批准）：用模拟节点全流程测试
  + 日本 adopt 等价性测试代替，生产翻开关前须真机/测试账号复核。
- Admin 前端在并行路，本 PR 只后端接口。
- 告警投递渠道未定：degraded 告警进 ops outbox（默认不发送），
  与节点流量告警共用渠道配置，Yi 定渠道后开启；翻渲染开关前
  必须有送达证明（见日本顺序第 6 步③），本 PR 不发送任何告警。

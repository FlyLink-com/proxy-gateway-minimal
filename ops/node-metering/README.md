# 节点计量 agent 通用部署包（JP 为先）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: node_metering_agent
  superseded_by: null
  last_verified_at: 2026-12-28
  production_authority: false
```

Risk: A（节点/systemd/生产计量）；本目录只是源码模板，**不安装、不启用、
不动任何生产服务**。安装与启用是另行批准的部署步骤。

同一套 agent（`agent/node-metering-agent.mjs`）服务所有节点，只换
EnvironmentFile 参数：JP 是主线（默认值即 JP）；其它节点改
`NODE_METERING_NODE_REF / _CHANNELS / _SOURCE_PREFIX` 三项即可，
没有节点专属代码。BWH 到期不续、到期清理（Yi 2026-12-28 定）：
BWH 是否还部署这个 agent 待 Yi 按到期日定，本包只保留参数兼容，
不做 BWH 专属投入。

每分钟一轮做三件事：① per-user 三协议计量（xray 累计 / hy2
read-and-clear delta / mihomo 连接 delta，口径与旧采集器一致）；
② 网卡 rx/tx 累计计数上报（节点→服务商账，与用户账分开），
同一 payload 附带按协议拆分计数（见下节）；③ 每采集器心跳
上报（零流量也报，停摆可检出）。

## 按协议拆分计数（2027-01-02，migration 0056，定因用）

目的：日对账里「网卡 − 用户账」毛差（日本节点约 27 GB/天）
已定性为系统性口径差，但网卡侧没有按协议拆分、构成未定因。
本节计数把毛差拆成三层同日对照：

| 层 | 来源 | 口径 |
|---|---|---|
| 用户账 | `platform_usage_samples`（既有） | 已归属到凭据的 per-user 流量 |
| 协议核心账（新） | `platform_node_traffic_samples` 中 `counter_kind='protocol'` 行，按 channel 求和 | 三个代理核心实际承载的客户侧流量（上行+下行） |
| 网卡账 | 同表 `counter_kind='nic'` 行（既有） | 网卡 rx+tx：客户侧腿 + 目标侧腿 + 封装开销 + 重传 + 节点自身流量 |

计数来源（全部复用本轮采集器已取到的 observations，不二次读
核心——hy2 二次读会偷 read-and-clear 的量）：

- **vless**：xray 采集器的 observations 本身就是核心累计
  per-user 计数，协议值 = 其总和（核心即真相源）。已知边界：
  只含已归属用户的流量；认证失败等未归属流量不在内（预期
  很小）。inbound 级 stats（`inbound>>>` 计数）能覆盖未归属
  部分，但依赖节点 xray policy 的 statsInbound 开关状态
  （未核实，开启属节点运行时配置变更、另行过门），本轮不用。
- **hy2 / tuic**：核心只给 delta（hy2 read-and-clear、mihomo
  连接 delta），累计由 agent 在状态文件
  `protocol-cumulative-state.json` 里合成：仅当本轮 collect
  成功才把该协议 observations 之和累加进去；失败则保持旧值
  重报（Worker 侧无 delta）。TUIC 的未映射连接与用户账同源
  同边界（reader 丢弃无凭据连接，两边都不计，差落残差）。

方向与 NIC 同一约定：`rx` = 客户→节点（observations 的
uploadBytes），`tx` = 节点→客户（downloadBytes）。采样频率
与主计量相同（每分钟一轮）；Worker 游标差分、摘要幂等、
reset 语义全部复用 0036 既有机制，不新增表。

计数器清零/重启的兜底口径：

- Xray 进程重启 → vless 累计回落 → Worker 检出 decrease，
  epoch+1、该窗口差分丢弃不补记（与网卡 boot_id 同语义）；
  #1254 热加载后 Xray 不再因加凭据重启，此路径只剩真重启。
- hy2/tuic 核心进程重启：核心侧未读 delta 随进程丢失（用户
  账同丢，两边同口径），agent 合成累计不倒退，只是少增一
  段；缺口在毛差里表现为残差变大，可与 gap events 对照。
- agent 进程重启：状态在文件里，不受影响。状态文件丢失/
  损坏：损坏文件改名留置（`.corrupt-*`），合成从下一份 delta
  重新起算，上报值回落 → Worker 按 counter reset 处理。
- 状态文件写失败：本轮 delta 协议计数回退到推进前的值上报，
  保证 agent 状态与 Worker 游标不因一次写失败分叉。

隔离性：这组计数是只读旁路。日对账的 verdict / ratio / 倍率
全部输入仍只读 `counter_kind='nic'` 求和与用户账；评估器把
拆分结果 best-effort 写进对账行新列 `nic_protocol_json`
（0056），写失败只记日志。Admin 对账投影展示每协议 rx/tx、
协议客户腿合计与「网卡 − 客户腿」残差。唯一的行为联动是
既有设计：`platform_node_traffic_samples` 出现 protocol 行
后，样本新鲜度评估从节点级切到逐 channel 级（metering-health
里 `hasProtocol` 分支，本来就是为这组计数写的）。

上线后第一天能回答的问题（须满覆盖日，口径同对账覆盖门）：

1. 毛差里各协议占多少：三协议核心账各自的量与占比；
2. 方向构成：每协议上行/下行各多少，网卡残差在 rx 侧还是
   tx 侧更大（倍率出口只看 tx，tx 侧残差直接解释观测倍率）；
3. 差在哪一层：协议核心账 − 用户账 ≈ 记账路径损耗（采集到
   了但没入账的部分）；网卡 − 2×协议核心账 ≈ 目标侧腿与
   开销层。哪一层占大头，下一步定因就往哪层查。

启用/回滚：agent 侧 `NODE_METERING_PROTOCOL_COUNTERS=0` 即停
报协议计数（网卡与心跳不受影响）；Worker 侧 0056 未应用时
评估器自动跳过拆分落列。agent 版本升至
`node-metering-agent/3`，Admin node-traffic 数据层可见每台
节点当前版本。

## 启用前置（缺一不可）

1. **双采集器抢计数风险**：启用前必须确认该节点上旧的进程内采集
   已停止（例如旧 Express 内的 edge usage collectors）。两个采集器
   同时跑会互相偷 hy2 的 read-and-clear 计数、TUIC delta 双记/漏记。
   确认方法：旧服务 inactive 且 disabled、无其它计量 timer/cron、
   进程列表无采集进程。**不要为了恢复计量重启旧 Express**（旧控制面
   与 D1 写权冲突）。
2. Worker 侧已部署含 node-counters 接口的版本，migration 0036 已按
   其自身审批应用，`NODE_METERING_WRITE_PRODUCTION_ENABLED=true`
   已单独批准开启；该节点 token 已配进 `INTERNAL_NODE_TOKENS_JSON`
   （只绑本节点 channels）。
3. env 文件按 `metering.env.example` 在节点上填（0600），密钥不进仓。
4. 先 dry-run 一轮核对：`NODE_METERING_DRY_RUN=1` 手动跑一次，
   看三协议 observations 数、网卡名与 rx/tx 量级；dry-run 不清零
   hy2、不推进 TUIC 状态、不上报。

## 干净重启（采集停摆恢复时）

漏记窗口流量**不补扣**：恢复时刻起计，所有用户同一把尺子。

1. timer 保持 disabled，env 加 `NODE_METERING_BASELINE=1`，
   手动跑**恰好一轮**。这一轮：xray 游标移到当前累计值不记账、
   hy2 累积 delta 读后清零丢弃、TUIC 状态推进丢弃、网卡游标
   首见初始化不记账。
2. **完成判定（全部满足才算 baseline 完成）**：进程退出码 0；
   输出 JSON `ok:true`；三采集器各自 `ok:true` 且 `failed:0`；
   各采集器 `recordStatuses` 只含 `baseline_recorded`（xray）/
   `baseline_discarded`（hy2、TUIC），零 observations 的采集器
   `recordStatuses` 为空也可（无累积可丢弃）；`nodeCounters.ok`
   为 true（网卡 `cursor_initialized` 或正常差分均可，节点账
   差分不扣用户配额）。
   **任一不满足**（采集器抛错、上报失败、状态出现
   `calculated` 等）：保持 timer disabled，修好原因后**重跑
   baseline 一轮**（重跑安全：游标再移位、delta 再丢弃，不会
   重复记账），直到完成判定全满足。绝不能在 baseline 未确认
   完成时启用正常采集——下一轮就会把停摆窗口一笔头入账，
   正是 baseline 要防的补扣。`NODE_METERING_DRY_RUN=1` 与
   baseline 同开不算完成轮（dry-run 不清零、不上报）。
3. 完成判定全满足后，立刻从 env 删除 `NODE_METERING_BASELINE`
   （留着会每分钟丢弃真实用量），再启用 timer。盯第一小时：
   三 channel 都有新样本、单笔为分钟级小量、无一笔头大额
   入账；Admin node-traffic 数据层心跳全 ok、网卡样本每分钟
   连续。

注意：baseline 之前任何人带 clear 读 hy2 统计口都会把累积量清掉；
恢复施工前禁止 clear 读取（诊断轮已证）。

## 额度与告警

- 额度配置走 `seed-node-traffic-quotas.sql.example`：先在服务商
  面板核实额度字节数、周期锚点、计数口径（counting_mode），
  核实前 `enabled=0`（只采集+停摆告警，不发额度告警）。
  启用额度告警前同时把 `interface_name` 填成实际网卡名
  （求和只算该 key；未填时按单网卡 key 假设，换口/多 key 会
  双计）。周期中途才开始采集时已用偏低（Admin 数据层
  `usage.partialCycle=true` 标注），80/90 告警会迟到——等一个
  完整周期或用面板读数校准后再 `enabled=1`。
- 80%/90%/100% 告警与停摆告警（心跳超 15 分钟）由 Worker
  scheduled tick 每 5 分钟评估，落 `platform_ops_alerts` outbox，
  同事件去重（额度每档每周期一条；停摆持续时最多 6 小时重发）。
- **告警通道默认不发**：`OPS_ALERT_CHANNEL` 未设 = 只落 outbox。
  Yi 选定通道后再配：`email`（`OPS_ALERT_EMAIL_TO` +
  `OPS_ALERT_EMAIL_FROM` + `RESEND_API_KEY`）、`telegram`
  （`OPS_ALERT_TELEGRAM_BOT_TOKEN` + `OPS_ALERT_TELEGRAM_CHAT_ID`，
  应为私有 ops 会话，不是用户群）、或 `email+telegram`。
  选了通道但 secret 没配齐时 outbox 记 `not_configured`，不假装已发。
- 生产 Worker 的 cron trigger 周期不在仓内，部署时必须 live 核实；
  没有 trigger 则评估 tick 不跑、告警不评估（加 trigger 属部署
  配置变更，单独过门）。

## 回滚

停 timer 即停采集（`systemctl disable --now
flylink-node-metering.timer`）；Worker 侧关
`NODE_METERING_WRITE_PRODUCTION_ENABLED` 即关节点账写入，
用户计量不受影响。已落的节点样本/心跳保留作对账证据，不删。

## agent 版本同步（一期现状 / 二期设计）

现状：agent 源码单仓（本仓 `agent/` + 依赖的 collector/client
模块），每台节点逐台手动部署，没有自动同步。

一期已做：agent 每轮心跳上报 `agentVersion`
（`NODE_METERING_AGENT_VERSION`，随代码发布递增），Admin
node-traffic 数据层显示每节点当前版本（`agentVersion`，取最近
心跳）——先做到「哪台跑的哪版」可见，版本不一致一眼能查。

二期（未做，待另行施工）：版本化同步——
1. 目标版本：Worker/配置侧声明每节点（或全网）目标 agent 版本，
   Admin 显示 当前版 vs 目标版 与落后节点清单；
2. 版本包校验和：发布包带 SHA-256 清单，节点下载后先验校验和
   再解包，校验失败不切换、保留旧版并上报；
3. 灰度：先推一台，验证心跳恢复 + 计量样本连续（观察窗内无
   停摆告警、无计数跳变）后再推其余节点，任一台验证失败停推；
4. 失败自动回滚：新版启动失败/心跳超时自动切回上一版目录
   （保留上一版整包，指针切换而非覆盖），回滚事件上报；
5. 配置与代码分离：每节点 env（`/etc/flylink-node/metering.env`）
   与状态目录（TUIC delta state）不进版本包、更新不覆盖，
   代码目录只读替换。

## 节点退役 / 停用清理（到期清理场景）

停 timer 后心跳行保留，评估器会把退役节点当停摆永久告警
（每 6 小时重发），必须按序静默：

1. 节点侧停并 disable metering timer（及该节点其它服务按其
   清理单走）；确认不再上报。
2. Worker/D1 侧把该节点额度行设 `stall_enabled=0, enabled=0`
   （没有额度行的节点插入一行 `stall_enabled=0`，其余字段
   占位）；下一评估 tick（≤5 分钟）自动 resolve 存量停摆/额度
   告警并保持静默。
3. Admin node-traffic 数据层核对：该节点无 firing 告警、
   `quota.stallEnabled=false`。
4. 撤销该节点 token（从 `INTERNAL_NODE_TOKENS_JSON` 移除）；
   代码侧 canonical 映射行在节点彻底清理后的下一次代码变更
   里删除，否则 Admin 长期显示该节点 never_reported 卡。
   历史样本/心跳保留作对账证据，不删。

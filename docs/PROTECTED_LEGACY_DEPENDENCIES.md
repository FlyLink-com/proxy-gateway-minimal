# Protected Legacy Dependencies（旧代码保护清单）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: protected_legacy_dependencies
  superseded_by: null
  last_verified_at: 2027-01-01
  production_authority: false
```

> 状态（2027-01-01）：生产控制面是 Cloudflare Worker + D1
> （`workers/control-plane/`），Admin 前端在分仓 `flylink-admin`。
> `server/` 是 BWH 时代旧 Node 服务，仓内 `admin/` 是分仓前的历史本体；
> 两者**冻结新增功能**。本清单列出 `server/` 里仍被生产代码直接/间接
> 引用的 0 个文件（原 15 个；`email-masking`、
> `third-party-subscription-tier`、`third-party-subscription-render`、
> `node-registry`、`clash-subscription`、`order-credential-issuer`
> 已于清理第 8 批提取到 `shared/domain/` 并销项，
> `usage-collector-failure`、`xray-recovery-counter-parser`、
> `hysteria2-usage-collector`、`xray-vless-usage-collector`、
> `mihomo-tuic-usage-collector`、`mihomo-connection-delta-usage-reader`、
> `xray-stats-cli-usage-reader`、`metering-worker-client`、
> `strict-json-scan`
> 已提取到 `shared/edge-node/` 并销项，
> 见下）——原清单 15 个文件至此已全部提取销项，`server/` 里
> 已无仍被生产代码直接/间接引用的文件；各旧路径保留的转发
> shim 待其引用方退役后另行删除。引用关系于 2027-01-01 在 master `454505a` 全仓
> import 图重跑逐条核实（第 6、7 批及 services 清扫合并后）。

## 一、控制面 Worker 直接引用（0 个，另 6 个已提取销项）

| 保护路径 | 直接调用模块 | 工作流路径触发 | 本期处置 |
|---|---|---|---|
| ~~`server/services/clash-subscription.mjs`~~ | 已提取：实现迁至 `shared/domain/subscription/clash-subscription.mjs`（仅两条 shared import 路径前缀按新位置深度调整，渲染逻辑零改、输出逐字节比对一致），Worker 两处（desktop-grant-node-projection / subscription-runtime-routes）改引 shared；旧路径保留转发 shim 供 server 侧 clean-start-control-plane、workers 测试（node-skeleton）与 server 测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批群 A4，2027-01-01） |
| ~~`server/services/edge/order-credential-issuer.mjs`~~ | 已提取（单独审核、签发契约测试全绿后迁移）：实现逐字迁至 `shared/domain/credential/order-credential-issuer.mjs`，Worker 三处（admin-subscription-link-routes / giftcard-fulfillment / node-skeleton）改引 shared；旧路径保留转发 shim 供 `ops/jp-node/backfill-jp-materials.mjs`（运维回填脚本）、`server/state.mjs` 与测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批群 B1，2027-01-01） |
| ~~`server/services/platform/email-masking.mjs`~~ | 已提取：实现逐字迁至 `shared/domain/security/email-masking.mjs`，Worker 三处（admin-backend / admin-recharge-ledger / admin-subscription-link routes）改引 shared；旧路径保留转发 shim 供 server 侧 6 个 import 方与测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批首个提取，2027-01-01） |
| ~~`server/services/platform/third-party-subscription-render.mjs`~~ | 已提取：实现逐字迁至 `shared/domain/subscription/third-party-subscription-render.mjs`，Worker 三处（admin-distribution / desktop-grant-node-projection / subscription-runtime-routes）改引 shared；旧路径保留转发 shim 供 server 侧 3 个 import 方（subscription-distribution-store / third-party-subscription-node-management / third-party-subscription-store）与测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批群 A2，2027-01-01） |
| ~~`server/services/platform/third-party-subscription-tier.mjs`~~ | 已提取：实现逐字迁至 `shared/domain/subscription/third-party-subscription-tier.mjs`，Worker 两处（desktop-grant-node-projection / subscription-runtime-routes）改引 shared；旧路径保留转发 shim 供 server 侧 1 个 import 方（subscription-distribution-store；render 已随群 A2 直引 shared tier）与测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批群 A1，2027-01-01） |
| ~~`server/services/subscriptions/node-registry.mjs`~~ | 已提取：实现逐字迁至 `shared/domain/subscription/node-registry.mjs`，Worker 三处（admin-distribution / desktop-grant-node-projection / subscription-runtime-routes）改引 shared；旧路径保留转发 shim 供 server 侧 4 个 import 方（cli/router / subscription-distribution-store / channel-policy / serializer）与测试，待其退役后删除 | `shared/domain/**` 已覆盖；shim 路径条目保留至 shim 删除 | **已销项**（清理第 8 批群 A3，2027-01-01） |

## 二、节点计量 Agent 引用（0 个，另 9 个已提取销项）

| 保护路径 | 依赖关系 | 直接调用模块 | 本期处置 |
|---|---|---|---|
| ~~`server/services/edge/hysteria2-usage-collector.mjs`~~ | 直接 | 已提取：实现逐字迁至 `shared/edge-node/hysteria2-usage-collector.mjs`；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs`、`scripts/lib/data-pack-physical-scenario.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C5，2027-01-01） |
| ~~`server/services/edge/mihomo-tuic-usage-collector.mjs`~~ | 直接 | 已提取：实现逐字迁至 `shared/edge-node/mihomo-tuic-usage-collector.mjs`；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs`、`scripts/mihomo-connection-delta-usage-sidecar.mjs`、`scripts/tuic-per-credential-usage-proof.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C7，2027-01-01） |
| ~~`server/services/edge/mihomo-connection-delta-usage-reader.mjs`~~ | 直接 | 已提取：实现逐字迁至 `shared/edge-node/mihomo-connection-delta-usage-reader.mjs`；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs`、`scripts/mihomo-connection-delta-usage-sidecar.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C8，2027-01-01） |
| ~~`server/services/edge/xray-stats-cli-usage-reader.mjs`~~ | 直接 | 已提取：实现迁至 `shared/edge-node/xray-stats-cli-usage-reader.mjs`（逐字迁移，仅 `strict-json-scan` 一条相对 import 曾按新位置改指 server 路径，群 C3 迁后已改直引 shared `./strict-json-scan.mjs`；其 `./xray-recovery-counter-parser.mjs` 引用在新位置直接落 shared 实现）；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs`、`scripts/lib/full-metering-local-source.mjs`、`scripts/traffic-full-metering-proof-readonly.mjs`、`scripts/vless-xray-stats-usage-proof.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C4，2027-01-01） |
| ~~`server/services/edge/xray-vless-usage-collector.mjs`~~ | 直接 | 已提取：实现逐字迁至 `shared/edge-node/xray-vless-usage-collector.mjs`；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs`、`scripts/vless-xray-stats-usage-proof.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C6，2027-01-01） |
| ~~`server/services/platform/metering-worker-client.mjs`~~ | 直接 | 已提取：实现逐字迁至 `shared/edge-node/metering-worker-client.mjs`；`agent/node-metering-agent.mjs` 已改引 shared；旧路径保留转发 shim 供 `server/state.mjs` 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C9，2027-01-01） |
| ~~`server/services/deployment/strict-json-scan.mjs`~~ | 间接 | 已提取：实现逐字迁至 `shared/edge-node/strict-json-scan.mjs`；`shared/edge-node/xray-stats-cli-usage-reader.mjs` 已改直引 shared（`./strict-json-scan.mjs`）；旧路径保留转发 shim 供 server 侧 3 个 import 方（canonical-json、full-metering-source-readers、subscription-control-db）、scripts 与测试，待其退役后删除 | **已销项**（清理第 8 批群 C3，2027-01-01） |
| ~~`server/services/edge/usage-collector-failure.mjs`~~ | 间接 | 已提取：实现逐字迁至 `shared/edge-node/usage-collector-failure.mjs`；旧路径保留转发 shim，但全仓实查已无代码直接引用该 shim（三个采集器 hysteria2、xray-vless、mihomo-tuic 已分别随群 C5、C6、C7 迁入 shared/edge-node，其相对引用 `./usage-collector-failure.mjs` 直接落 shared 实现、不再经 shim；测试亦无直接引用），待后续确认后删除 | **已销项**（清理第 8 批群 C1，2027-01-01） |
| ~~`server/services/edge/xray-recovery-counter-parser.mjs`~~ | 间接 | 已提取：实现逐字迁至 `shared/edge-node/xray-recovery-counter-parser.mjs`；旧路径保留转发 shim 供 `scripts/traffic-vless-recovery.mjs` 与测试（edge-xray-cli-protobuf-zero），待其退役后删除（xray-stats-cli-usage-reader 已随群 C4 迁入 shared/edge-node，其相对引用 `./xray-recovery-counter-parser.mjs` 直接落 shared 实现、不再经 shim） | **已销项**（清理第 8 批群 C2，2027-01-01） |

## 三、工作流路径说明

`.github/workflows/control-plane-worker.yml` 的 `paths` 触发清单已列齐
上表 Worker 直接依赖已全部提取销项（email-masking、tier、
render、node-registry、clash-subscription、order-credential-
issuer 共 6 个）；新实现路径由 `shared/domain/**` 覆盖，原 server
路径条目作为 shim 路径条目保留至 shim 删除。计量 Agent 的
9 个依赖已全部提取至 shared/edge-node/（usage-collector-failure、
xray-recovery-counter-parser、hysteria2-usage-collector、
xray-vless-usage-collector、mihomo-tuic-usage-collector、
mihomo-connection-delta-usage-reader、xray-stats-cli-usage-reader、
metering-worker-client、strict-json-scan），本节余下 0 个
不套用 Worker 工作流（由 Agent 打包与采集回归覆盖）。

防回归约定：新增跨目录依赖（Worker/Agent import `server/**`）时，必须
同步更新本清单与工作流 `paths`；归档或移动 `server/` 任何目录前，先对照
本清单确认无保护文件被波及。

## 四、退役标记位置

- `server/README.md`：顶部退役标记（生产在 `workers/control-plane/`，
  本树冻结新增功能，保护文件见本清单）。
- `admin/README.md`：顶部退役标记（生产 Admin 前端在分仓 `flylink-admin`，
  仓内 `admin/` 为历史本体，勿在此施工）。

移动/删除旧代码不在本批范围：等观测期与恢复证明齐了，一次一个可独立
恢复的目录，独立 PR + 独立验收。

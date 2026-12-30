# Protected Legacy Dependencies（旧代码保护清单）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: protected_legacy_dependencies
  superseded_by: null
  last_verified_at: 2026-12-30
  production_authority: false
```

> 状态（2026-12-30）：生产控制面是 Cloudflare Worker + D1
> （`workers/control-plane/`），Admin 前端在分仓 `flylink-admin`。
> `server/` 是 BWH 时代旧 Node 服务，仓内 `admin/` 是分仓前的历史本体；
> 两者**冻结新增功能**，只做保护标记，不删不移。本清单列出 `server/`
> 里仍被生产代码直接/间接引用的 15 个文件——归档 `server/` 前必须先
> 处理这 15 个，否则会打断订阅渲染、凭据签发与节点计量采集。
> 引用关系于 2026-12-30 在 master `0670b00` 回代码逐条核实。

## 一、控制面 Worker 直接引用（6 个）

| 保护路径 | 直接调用模块 | 工作流路径触发 | 本期处置 |
|---|---|---|---|
| `server/services/clash-subscription.mjs` | `workers/control-plane/src/desktop-grant-node-projection.mjs`、`workers/control-plane/src/subscription-runtime-routes.mjs` | 本 PR 补齐 | 保留，后续评估共享领域层 |
| `server/services/edge/order-credential-issuer.mjs` | `workers/control-plane/src/admin-subscription-link-routes.mjs`、`workers/control-plane/src/giftcard-fulfillment.mjs`、`workers/control-plane/src/node-skeleton.mjs` | 本 PR 补齐 | 保护，单独审核身份与签发契约，禁止顺带迁移 |
| `server/services/platform/email-masking.mjs` | `workers/control-plane/src/admin-backend-routes.mjs`、`workers/control-plane/src/admin-recharge-ledger-routes.mjs`、`workers/control-plane/src/admin-subscription-link-routes.mjs` | 已列出 | 首个提取候选，保留旧入口转发，回归充值和用户页 |
| `server/services/platform/third-party-subscription-render.mjs` | `workers/control-plane/src/admin-distribution-routes.mjs`、`workers/control-plane/src/desktop-grant-node-projection.mjs`、`workers/control-plane/src/subscription-runtime-routes.mjs` | 已列出 | 保留，后续评估共享领域层 |
| `server/services/platform/third-party-subscription-tier.mjs` | `server/services/platform/third-party-subscription-render.mjs`、`workers/control-plane/src/desktop-grant-node-projection.mjs`、`workers/control-plane/src/subscription-runtime-routes.mjs` | 已列出 | 保留，后续评估共享领域层 |
| `server/services/subscriptions/node-registry.mjs` | `workers/control-plane/src/admin-distribution-routes.mjs`、`workers/control-plane/src/desktop-grant-node-projection.mjs`、`workers/control-plane/src/subscription-runtime-routes.mjs` | 已列出 | 保留，后续评估共享领域层 |

## 二、节点计量 Agent 引用（9 个，6 直接 + 3 间接）

| 保护路径 | 依赖关系 | 直接调用模块 | 本期处置 |
|---|---|---|---|
| `server/services/edge/hysteria2-usage-collector.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/mihomo-tuic-usage-collector.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/mihomo-connection-delta-usage-reader.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/xray-stats-cli-usage-reader.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/xray-vless-usage-collector.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/platform/metering-worker-client.mjs` | 直接 | `agent/node-metering-agent.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/deployment/strict-json-scan.mjs` | 间接 | `server/services/edge/xray-stats-cli-usage-reader.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/usage-collector-failure.mjs` | 间接 | `server/services/edge/hysteria2-usage-collector.mjs`、`server/services/edge/mihomo-tuic-usage-collector.mjs`、`server/services/edge/xray-vless-usage-collector.mjs` | 保留，核对 Agent 打包与采集回归 |
| `server/services/edge/xray-recovery-counter-parser.mjs` | 间接 | `server/services/edge/xray-stats-cli-usage-reader.mjs` | 保留，核对 Agent 打包与采集回归 |

## 三、工作流路径说明

`.github/workflows/control-plane-worker.yml` 的 `paths` 触发清单此前只列了
上表 6 个 Worker 直接依赖中的 4 个（render / tier / node-registry /
email-masking），缺 `server/services/clash-subscription.mjs` 与
`server/services/edge/order-credential-issuer.mjs`——只改这两个文件的 PR
不会触发 Worker 切片测试。本 PR 已补齐两条路径。计量 Agent 的 9 个依赖
不套用 Worker 工作流（由 Agent 打包与采集回归覆盖）。

防回归约定：新增跨目录依赖（Worker/Agent import `server/**`）时，必须
同步更新本清单与工作流 `paths`；归档或移动 `server/` 任何目录前，先对照
本清单确认无保护文件被波及。

## 四、退役标记位置

- `server/README.md`：顶部退役标记（生产在 `workers/control-plane/`，
  本树冻结新增功能，15 个保护文件见本清单）。
- `admin/README.md`：顶部退役标记（生产 Admin 前端在分仓 `flylink-admin`，
  仓内 `admin/` 为历史本体，勿在此施工）。

移动/删除旧代码不在本批范围：等观测期与恢复证明齐了，一次一个可独立
恢复的目录，独立 PR + 独立验收。

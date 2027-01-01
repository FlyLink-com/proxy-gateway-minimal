# proxy-gateway-minimal

FlyLink（飞连VPN）订阅控制面：Cloudflare Worker + D1 + relay，管账户、订阅、订单、支付、计量与节点交付。

[![Master CI](https://github.com/FlyLink-com/proxy-gateway-minimal/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/FlyLink-com/proxy-gateway-minimal/actions/workflows/ci.yml)

> CI 徽章是 master 最近一次 push 的结果；仅文档变更时工作流只跑文档与治理检查，绿徽章不等于应用测试已运行（见 [Validation Baseline](docs/VALIDATION_BASELINE.md)）。

## 架构速览

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| 控制面 Worker | `workers/control-plane/` | 生产后端：账户、订阅、订单、支付、礼品卡、Admin 接口、告警与计量 |
| D1 | Cloudflare | 生产数据存储，持有唯一生产写权（2026-12-11 C1 切换起） |
| relay | `workers/control-plane/relay-vercel/` | Vercel 转发层：Admin / portal 前端经 relay 按白名单路径访问 Worker |
| 日本节点 | `agent/`、`ops/jp-node/` | 唯一自有节点（东京，VLESS / Hysteria2 / TUIC）：凭据同步、每分钟心跳与计量回传 |

请求路径：前端（Admin / portal / 客户端）→ relay → Worker → D1；节点 Agent 与 Worker 双向同步期望状态与计量数据。

### 关联仓库

| 仓库 | 职责 |
| --- | --- |
| [gccltd/flylink-admin](https://github.com/gccltd/flylink-admin) | Admin 后台前端 |
| [gccltd/flylink-web-portal](https://github.com/gccltd/flylink-web-portal) | 用户中心 portal（订阅、钱包、订单、账户） |
| [gccltd/gccwebos-site](https://github.com/gccltd/gccwebos-site) | 官网 |
| [gccltd/flylink-desktop](https://github.com/gccltd/flylink-desktop) | 桌面客户端（Windows / macOS） |
| [FlyLink-com/gccwebos-android](https://github.com/FlyLink-com/gccwebos-android) | 安卓客户端 |
| [FlyLink-com/proxy-gateway-minimal-archive](https://github.com/FlyLink-com/proxy-gateway-minimal-archive) | 本仓历史文档归档 |

## 仓库地图

| 路径 | 作用 |
| --- | --- |
| `workers/control-plane/` | 生产 Worker 源码、D1 migrations、relay 与 Worker 测试 |
| `shared/` | 跨端共享领域代码（自 `server/` 提取的订阅、安全等模块新址） |
| `agent/` | 节点侧 Agent：凭据同步、计量采集、配速 |
| `ops/` | 运维脚本与节点接入材料（jp-node、node-metering、certificates 等） |
| `scripts/` | 仓库级工具脚本（治理检查、发布门、平台命令实现） |
| `server/` | BWH 时代旧 Node 服务，**已冻结**、不再可启动；其中 12 个文件仍被生产引用（见下） |
| `admin/` | 分仓前的 Admin / portal / 官网历史前端本体，**已冻结**，现行前端在分仓 |
| `docs/` | 现行架构、契约与 runbook（历史文档已出仓，见文档索引） |
| `bin/`、`tools/` | gccgw CLI 与专项工具 |
| `contracts/`、`schemas/` | 接口契约与数据结构定义 |

> **生产实际运行面**：控制面 Worker + 节点 Agent + `server/` 里仍被引用的 12 个文件。保护清单（逐文件、带引用方）见 [docs/PROTECTED_LEGACY_DEPENDENCIES.md](docs/PROTECTED_LEGACY_DEPENDENCIES.md)，动 `server/` 前必查。

## 快速开始

环境：Node.js 遵循根 `package.json` 的 engines（20.x 需 ≥20.10 且 <21，或 22–26.x）。

```bash
npm ci
npm test                                # 根目录服务端测试（test:server）
npm run cli -- capabilities             # 查看 CLI 能力
cd workers/control-plane && npm test    # Worker 测试（本地 Miniflare，合成数据）
```

不要把生产 `.env`、数据库、订阅链接或节点凭据复制到本地开发环境。

## 部署

控制面发布骨架：**D1 书签（回滚点）→ 应用 migration → Worker 灰度部署 → 上线探针核对**，每步在对应 PR 留 Deploy Note。

红线：

- 不在生产机上 build；构建在本地 / CI 完成，生产只走既定部署脚本与门禁。
- 当前发布状态与门禁以 [docs/CURRENT_RELEASE_STATE.md](docs/CURRENT_RELEASE_STATE.md) 与 [RELEASE_MANIFEST.md](RELEASE_MANIFEST.md) 为准；运行车道边界见 [docs/RUNTIME_LANE_AUTHORITY.md](docs/RUNTIME_LANE_AUTHORITY.md)。

## 治理红线

- 生产写权只在 D1（Worker），同一范围只许一个写入端，不切回旧 Node / SQLite。
- `server/` 保护文件（12 个）移动或删除前，先对照保护清单并单独评审。
- 合并、标 Ready、部署、生产切换须 Yi 明确点头；合并 ≠ 部署 ≠ 验收。
- 密钥、token、订阅链接不进仓库、不进日志，只存受控凭据库。
- 本仓只写现状；历史阶段记录已迁归档仓，不回写 README。

## 文档索引

| 想了解 | 从这里开始 |
| --- | --- |
| 完整文档目录 | [docs/README.md](docs/README.md) |
| 架构与领域边界 | [docs/PROJECT_CONTEXT.md](docs/PROJECT_CONTEXT.md) |
| 当前发布状态（带日期快照） | [docs/CURRENT_RELEASE_STATE.md](docs/CURRENT_RELEASE_STATE.md) |
| Worker 工作区 | [workers/control-plane/README.md](workers/control-plane/README.md) |
| 保护文件清单 | [docs/PROTECTED_LEGACY_DEPENDENCIES.md](docs/PROTECTED_LEGACY_DEPENDENCIES.md) |
| 验证基线 | [docs/VALIDATION_BASELINE.md](docs/VALIDATION_BASELINE.md) |
| 贡献 / 安全报告 | [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) |

历史文档（阶段记录、旧设计与证据）已迁至 [FlyLink-com/proxy-gateway-minimal-archive](https://github.com/FlyLink-com/proxy-gateway-minimal-archive)，本仓不再保留。

许可证：根目录暂无 LICENSE 文件，公开可见不等于授予开源许可。

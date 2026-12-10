<p align="center">
  <img src="docs/assets/flylink-gateway-banner.svg" alt="FlyLink Gateway — Subscription Control and Delivery Platform" width="100%">
</p>

<p align="center">
  <a href="README_EN.md">English</a> ·
  <a href="docs/COMMUNITY_GUIDE.md">开发者指南</a> ·
  <a href="docs/README.md">完整文档索引</a> ·
  <a href="CONTRIBUTING.md">贡献指南</a> ·
  <a href="SECURITY.md">安全报告</a>
</p>

<p align="center">
  <img src="https://github.com/FlyLink-com/proxy-gateway-minimal/actions/workflows/ci.yml/badge.svg?branch=master&event=push" alt="Master CI">
  <img src="https://img.shields.io/badge/Node.js-supported-2563EB?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-2563EB?logo=cloudflare&logoColor=white" alt="Cloudflare Workers + D1">
  <img src="https://img.shields.io/badge/Vercel-Frontends-2563EB?logo=vercel&logoColor=white" alt="Vercel">
</p>

> CI 徽章显示 master 最近一次 push 工作流结果。仅文档变更时，工作流可能只执行文档与治理检查；绿色徽章不代表应用测试或构建已运行。详见 [Validation Baseline](docs/VALIDATION_BASELINE.md)。

# FlyLink Gateway

**订阅控制与节点交付平台**

FlyLink Gateway 是一个以 Node.js 为核心的工程项目，围绕账户与订阅生命周期、运营工作流、配置交付和节点协作，提供可审查的服务端、管理界面、CLI 与 Agent 代码。

它不是一个代理客户端，也不意味着仓库中的每项能力都已经部署或对外开放。这里展示的是可追踪的项目源码、模块边界和开发入口。

> **当前生产状态（2026-12-10）：** 前端（官网 / mobile / web / portal / sub / Admin）全部托管在 Vercel，不经 BWH；后端为 Cloudflare Worker + D1，Admin 后端已迁 Worker；BWH 只剩子节点及少量旧接口遗留；计量由 Agent 每 60 秒回传 Worker/D1。购买状态弹窗已去掉，新账号报价已修复。月卡在年卡到期后接上的逻辑进行中，尚未合并部署。带日期的部署证据见 [Current Release State](docs/CURRENT_RELEASE_STATE.md)。

## 项目能做什么

| 模块 | 能力范围 | 源码边界 |
| --- | --- | --- |
| Operator CLI | 统一命令入口、能力发现、项目检查和受控工作流路由 | 命令可用不等于获得生产操作授权 |
| Control Plane | Cloudflare Worker + D1、账户与订阅域、订单与权益、用量证据和审计投影 | 生产控制面；Node.js / Express + SQLite 为旧控制面与本地开发/遗留接口 |
| Admin & Portal | React 管理界面、用户门户和公司站点前端源码 | 前端托管 Vercel；Admin 后端由 Worker 提供 |
| Agent & Delivery | Agent、节点执行适配器、订阅渲染及交付契约；计量每 60 秒回传 Worker/D1 | BWH 只承担子节点职责及少量旧接口遗留 |
| Cloudflare Worker | Workers + D1 生产控制面（账户、订阅、订单、Admin、计量） | 本地测试仍用 Miniflare 合成数据；生产部署须走独立门禁 |

## 架构概览

~~~mermaid
flowchart TB
    subgraph ENTRY["访问与运营入口 · Vercel"]
        SITE["官网 / mobile / web / portal"]
        ADMIN["Admin"]
        SUB["sub 订阅入口"]
        CLIENT["Clash / Mihomo 客户端"]
    end

    subgraph CP["生产控制面 · Cloudflare"]
        WORKER["Cloudflare Worker"]
        D1[("Cloudflare D1")]
        WORKER --> D1
    end

    subgraph DATA["Agent 与数据面"]
        AGENT["Agent / 节点适配器"]
        NODES["子节点（含 BWH）"]
        AGENT --> NODES
    end

    SITE --> WORKER
    ADMIN --> WORKER
    SUB --> WORKER
    WORKER --> CLIENT
    AGENT -- "计量每 60 秒回传" --> WORKER
    WORKER -- "期望状态 / 凭据同步" --> AGENT

    classDef current fill:#EFF6FF,stroke:#60A5FA,color:#1E3A8A
    class WORKER,D1 current
~~~

> **阶段说明：** 这是面向开发者的逻辑架构图，不是实时健康图。生产控制面已切到 Cloudflare Worker + D1，前端全部在 Vercel，BWH 只剩子节点及少量旧接口遗留。仓库中的 Node.js / Express + SQLite 为旧控制面源码与本地开发环境；Worker 本地测试仍用 Miniflare 合成数据。

## 1 分钟快速开始

### 环境要求

- Node.js 版本遵循根目录 package.json 的 engines 声明：20.x 中从 20.10.0 起且低于 21.0.0，以及 22.x–26.x（不支持 21.x）。
- npm 与仓库 lockfile 配套使用。
- Git。

### 安装并检查项目

~~~bash
git clone https://github.com/FlyLink-com/proxy-gateway-minimal.git
cd proxy-gateway-minimal

npm ci

# 查看 CLI 能力
npm run cli -- capabilities

# 查看 CLI 命令
npm run cli -- commands

# 运行根目录服务端源码测试
npm test
~~~

### 启动本地开发界面

需要开发 Admin / Portal 界面时：

~~~bash
npm ci --prefix admin
npm run admin:dev
~~~

Vite 开发服务器绑定本机回环地址。不要将本地开发服务器作为公网 Admin 服务使用。

需要启动后端服务时，先阅读 [Server Workspace](server/README.md) 和 [本地开发环境边界](docs/LIGHTWEIGHT_OPERATING_DEV_ENVIRONMENT.md)，为本机准备隔离的本地配置与测试数据，再执行：

~~~bash
npm run server
~~~

不要把生产环境的 .env、数据库、订阅链接、用户数据或节点凭据复制到本地开发环境。仓库中的 .env.example 是目标运行环境变量模板，不是可直接用于本地的安全配置包。

## 技术栈

| 层次 | 技术 |
| --- | --- |
| Runtime | Node.js |
| 生产后端 | Cloudflare Worker |
| 生产数据存储 | Cloudflare D1 |
| 前端托管 | Vercel |
| 旧控制面 / 本地开发 | Express 5 + SQLite / better-sqlite3 |
| Web UI | React 19 / Vite |
| Operator Tooling | gccgw CLI |
| Agent | Node.js Agent 与节点适配器 |
| 身份 | AWS Cognito（Portal / Admin） |

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| bin/ | gccgw CLI 路由与兼容入口 |
| server/ | 旧控制面 Express 应用、路由、领域服务与持久化适配器（本地开发与遗留接口） |
| admin/ | Admin、User Portal、公司站点的 React / Vite 前端源码 |
| agent/ | 本地 Edge Agent、数据面 Agent Runner 与适配器 |
| workers/control-plane/ | 生产 Cloudflare Worker + D1 控制面源码 |
| schemas/ | 共享数据结构与版本化契约 |
| docs/ | 架构、开发、API、验证与项目治理文档 |

## 文档导航

| 想了解 | 从这里开始 |
| --- | --- |
| 开发者入门与项目目录 | [Community & Developer Guide](docs/COMMUNITY_GUIDE.md) |
| 完整文档分类与权威入口 | [Documentation Index](docs/README.md) |
| 项目定位与领域边界 | [Project Context](docs/PROJECT_CONTEXT.md) |
| 项目架构与当前状态 | [Project Context](docs/PROJECT_CONTEXT.md) |
| API 兼容说明 | [API Compatibility](docs/API_COMPATIBILITY.md) |
| CLI 使用入口 | [CLI Workspace](bin/README.md) |
| 后端服务 | [Server Workspace](server/README.md) |
| 前端工作区 | [Admin Workspace](admin/README.md) |
| Agent 与节点适配 | [Edge Agent Workspace](agent/README.md) |
| Worker 控制面 | [Control-Plane Worker](workers/control-plane/README.md) |
| 验证命令与风险分级 | [Validation Baseline](docs/VALIDATION_BASELINE.md) |
| 安全漏洞报告 | [Security Policy](SECURITY.md) |

## 状态与安全边界

- GitHub 上的 master 是受审查源码，不等于某个生产环境正在运行的版本。
- 源码存在、测试通过、构建成功、制品发布、生产部署和运行时健康是不同状态，不能互相替代。
- Admin 保持受保护边界；不要把本地预览或源代码可用性理解为公网管理入口。
- 真实云资源、数据库迁移、节点、凭据、DNS、部署与生产切换均遵循独立审批和验证流程。
- 报告漏洞时不要创建公开 Issue。请按 [SECURITY.md](SECURITY.md) 使用私密报告渠道。

## 贡献与许可证

欢迎先通过 GitHub Issues 讨论问题与改进方向。代码贡献请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

**许可证状态：** 当前仓库根目录尚无 LICENSE 文件。仓库公开可见不等于已授予 MIT、Apache-2.0 或其他开源许可证；在维护者正式发布许可证前，请不要假定拥有复制、修改、分发或商用权限。

---

<p align="center">
  <sub>FlyLink Gateway · Subscription Control & Delivery Platform</sub>
</p>

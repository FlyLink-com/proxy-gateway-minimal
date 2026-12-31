<p align="center">
  <img src="docs/assets/flylink-gateway-banner.svg" alt="FlyLink Gateway — Subscription Control and Delivery Platform" width="100%">
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="docs/COMMUNITY_GUIDE.md">Community Guide</a> ·
  <a href="docs/README.md">Full Documentation Index</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img src="https://github.com/FlyLink-com/proxy-gateway-minimal/actions/workflows/ci.yml/badge.svg?branch=master&event=push" alt="Master CI">
  <img src="https://img.shields.io/badge/Node.js-supported-2563EB?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-2563EB?logo=express&logoColor=white" alt="Cloudflare Workers + D1">
  <img src="https://img.shields.io/badge/Vercel-Frontends-2563EB?logo=sqlite&logoColor=white" alt="Vercel">
</p>

> The CI badge shows the latest push workflow on master. Documentation-only changes may run only documentation and governance checks; a green badge does not imply that application tests or builds ran. See the [Validation Baseline](docs/VALIDATION_BASELINE.md).

# FlyLink Gateway

**Subscription Control & Delivery Platform**

FlyLink Gateway is a Node.js engineering project for subscription lifecycle management, operator workflows, configuration delivery, and node coordination. It brings together service-side code, web interfaces, a command-line tool, and Agent components under reviewable module boundaries.

It is not a proxy client, and the presence of a capability in the repository does not mean that capability is deployed or publicly enabled. This page describes the source tree, its boundaries, and the entrypoints developers can use.

> **Current production state (2026-12-10):** All frontends (company site / mobile / web / portal / sub / Admin) are hosted on Vercel and do not pass through BWH; the backend is Cloudflare Worker + D1, including the Admin backend; BWH remains only as a child node plus a few legacy endpoints; metering is reported by the Agent to Worker/D1 every 60 seconds. The purchase-status popup has been removed and new-account quoting is fixed. Monthly-card-after-annual-card queueing is in progress and not yet merged or deployed. Dated deployment evidence: [Current Release State](docs/CURRENT_RELEASE_STATE.md).

## What the project provides

| Area | Scope | Source boundary |
| --- | --- | --- |
| Operator CLI | Unified command entrypoint, capability discovery, project checks, and controlled workflow routing | A command being available does not authorize production operations |
| Control Plane | Cloudflare Worker + D1, account and subscription domains, orders and entitlements, usage evidence, and audit projections | Production control plane; Node.js / Express + SQLite is the legacy control plane and local-dev/legacy-endpoint source |
| Admin & Portal | React management UI, user portal, and company-site frontend source | Frontends hosted on Vercel; Admin backend served by the Worker |
| Agent & Delivery | Agent, node execution adapters, subscription rendering, and delivery contracts; metering reported to Worker/D1 every 60 seconds | BWH serves only as a child node plus a few legacy endpoints |
| Cloudflare Worker | Production Workers + D1 control plane (accounts, subscriptions, orders, Admin, metering) | Local tests still use Miniflare synthetic data; production deployment stays separately gated |

## Architecture overview

~~~mermaid
flowchart TB
    subgraph ENTRY["Entry Points · Vercel"]
        SITE["Company site / mobile / web / portal"]
        ADMIN["Admin"]
        SUB["sub subscription entry"]
        CLIENT["Clash / Mihomo Client"]
    end

    subgraph CP["Production Control Plane · Cloudflare"]
        WORKER["Cloudflare Worker"]
        D1[("Cloudflare D1")]
        WORKER --> D1
    end

    subgraph DATA["Agent & Data Plane"]
        AGENT["Agent / Node Adapters"]
        NODES["Child nodes (incl. BWH)"]
        AGENT --> NODES
    end

    SITE --> WORKER
    ADMIN --> WORKER
    SUB --> WORKER
    WORKER --> CLIENT
    AGENT -- "metering every 60 seconds" --> WORKER
    WORKER -- "desired state / credential sync" --> AGENT

    classDef current fill:#EFF6FF,stroke:#60A5FA,color:#1E3A8A
    class WORKER,D1 current
~~~

> **Phase boundary:** This is a logical architecture view for developers, not a live health view. The production control plane has cut over to Cloudflare Worker + D1, all frontends are on Vercel, and BWH remains only as a child node plus a few legacy endpoints. The Node.js / Express + SQLite source is the legacy control plane and local development environment; Worker local tests still use Miniflare synthetic data.

## Quick start

### Requirements

- Node.js versions follow the root package.json engines declaration: 20.x from 20.10.0 onward and below 21.0.0, plus 22.x–26.x (21.x is not supported).
- npm compatible with the repository lockfile.
- Git.

### Install and inspect the project

~~~bash
git clone https://github.com/FlyLink-com/proxy-gateway-minimal.git
cd proxy-gateway-minimal

npm ci

# Discover CLI capabilities
npm run cli -- capabilities

# List CLI commands
npm run cli -- commands

# Run the root server-source test suite
npm test
~~~

### Start the local development UI

For Portal / company-site UI development:

~~~bash
npm ci --prefix admin
npm run admin:dev
~~~

The Vite development server binds to the local loopback interface. Do not use a local development server as a public service.

To start the backend locally, first read [Server Workspace](server/README.md) and the [local development environment boundary](docs/LIGHTWEIGHT_OPERATING_DEV_ENVIRONMENT.md). Prepare isolated local configuration and test data, then run:

~~~bash
npm run server
~~~

Do not copy production .env files, databases, subscription links, user data, or node credentials into local development. The repository .env.example is a target-runtime environment template, not a ready-to-use safe local configuration bundle.

## Technology stack

| Layer | Technology |
| --- | --- |
| Runtime | Node.js |
| Production backend | Cloudflare Worker |
| Production data store | Cloudflare D1 |
| Frontend hosting | Vercel |
| Legacy control plane / local dev | Express 5 + SQLite / better-sqlite3 |
| Web UI | React 19 / Vite |
| Operator tooling | gccgw CLI |
| Agent | Node.js Agent and node adapters |
| Identity | AWS Cognito (Portal / Admin) |

## Repository map

| Path | Responsibility |
| --- | --- |
| bin/ | gccgw CLI routing and compatibility entrypoints |
| server/ | Legacy Express control plane, routes, domain services, and persistence adapters (local dev and legacy endpoints) |
| admin/ | React / Vite source for Admin, User Portal, and company site |
| agent/ | Local Edge Agent, data-plane Agent Runner, and adapters |
| workers/control-plane/ | Production Cloudflare Worker + D1 control-plane source |
| schemas/ | Shared data shapes and versioned contracts |
| docs/ | Architecture, development, API, validation, and project-governance documentation |

## Documentation

| If you want to learn about | Start here |
| --- | --- |
| Developer onboarding and repository map | [Community & Developer Guide](docs/COMMUNITY_GUIDE.md) |
| Full document taxonomy and authoritative entrypoints | [Documentation Index](docs/README.md) |
| Project context and domain boundaries | [Project Context](docs/PROJECT_CONTEXT.md) |
| Project architecture and current state | [Project Context](docs/PROJECT_CONTEXT.md) |
| API compatibility notes | [API Compatibility](docs/API_COMPATIBILITY.md) |
| CLI entrypoint | [CLI Workspace](bin/README.md) |
| Backend service | [Server Workspace](server/README.md) |
| Frontend workspace | [Admin Workspace](admin/README.md) |
| Agent and node adapters | [Edge Agent Workspace](agent/README.md) |
| Worker control plane | [Control-Plane Worker](workers/control-plane/README.md) |
| Validation commands and risk tiers | [Validation Baseline](docs/VALIDATION_BASELINE.md) |
| Vulnerability reporting | [Security Policy](SECURITY.md) |

## Status and security boundaries

- GitHub master is reviewed source; it is not a claim about which version is running in production.
- Source availability, passing tests, successful builds, artifact publication, production deployment, and runtime health are distinct states and must not be conflated.
- Admin remains a protected surface. Local preview or source availability does not make it a public management endpoint.
- Real cloud resources, database migration, nodes, credentials, DNS, deployment, and production cutover follow separate approval and validation processes.
- Do not disclose vulnerability details in a public Issue. Follow the private reporting process in [SECURITY.md](SECURITY.md).

## Contributing and license

Please use GitHub Issues to discuss questions and improvement ideas. For code contributions, read [CONTRIBUTING.md](CONTRIBUTING.md).

**License status:** There is currently no LICENSE file at the repository root. Public repository visibility does not grant an MIT, Apache-2.0, or other open-source license. Until the maintainers publish a license, do not assume permission to copy, modify, distribute, or commercially use the code.

---

<p align="center">
  <sub>FlyLink Gateway · Subscription Control & Delivery Platform</sub>
</p>

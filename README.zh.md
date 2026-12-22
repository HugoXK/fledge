<p align="center">
  <picture>
    <img src="docs/images/fledge-wordmark.svg" alt="Fledge — 羽巢" width="720">
  </picture>
</p>

<p align="center">
  <b>让仓库自己长大。</b><br>
  接入一个仓库。FlyBot 先写失败测试，再做最小修复，最后开一个你可以审查的 PR。
</p>

<p align="center">
  <a href="https://github.com/HugoXK/fledge/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/fledge/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/HugoXK/fledge/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HugoXK/fledge/actions/workflows/codeql.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/HugoXK/fledge/releases"><img alt="Release" src="https://img.shields.io/github/v/release/HugoXK/fledge?display_name=tag"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.9-339933?logo=node.js&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/license-Apache_2.0-green">
  <a href="https://github.com/HugoXK/fledge/pkgs/container/fledge"><img alt="GHCR" src="https://img.shields.io/badge/ghcr.io-hugoxk%2Ffledge-2496ED?logo=docker&logoColor=white"></a>
</p>

<p align="center"><a href="README.md">English</a> | 中文 · <a href="https://docs.fledge.hugoxk.online/">文档</a></p>

---

Fledge 是一个自托管的小平台，做的是**可审查的仓库成长**。用户用 GitHub 登录，
用 fine-grained token 接入一个或多个仓库，给每个仓库一个目标。Fledge 通过签名
bridge 把任务交给 FlyBot 代理；代理先写失败测试，做最小修复，开一个 PR，再回调
平台。Fledge 不会推默认分支、不会自动合并、也不会在本地执行用户仓库。

> **状态：** 最新发布是 `v0.7.1`（2026-12-22）。托管实例是
> <https://fledge.hugoxk.online/>；它与发布分开部署，`GET /healthz` 会报出它
> 实际运行的版本。
> 每周五 20:00 Asia/Shanghai（12:00 UTC，另有 13:00 UTC 补跑）**计划**一次发布，
> 且只在满足发布规则时才开 PR：自上个已发布 tag 起至少 10 个合并 PR、其中 5 个
> feature、至少 1 个 `changelog.d/` fragment、`main` 上 `ci-ok` 为绿。tag 和
> 镜像在有人合并该 PR 之后才产生。UTC 周内第一次发布 bump minor，同周后续
> 发布 bump patch。
> 登录走 GitHub OAuth；托管实例已关闭 token 登录兜底。文档在
> <https://docs.fledge.hugoxk.online/>；项目主页和 Guide 在
> <https://hugoxk.online/fledge/>。

## 目录

- [为什么叫 Fledge](#为什么叫-fledge)
- [功能](#功能)
- [工作方式](#工作方式)
- [架构](#架构)
- [文档](#文档)
- [发布与文档同步](#发布与文档同步)
- [快速开始](#快速开始)
- [配置](#配置)
- [额度](#额度)
- [安全](#安全)
- [部署](#部署)
- [API](#api)
- [开发](#开发)
- [工作流](#工作流)
- [项目结构](#项目结构)
- [路线图](#路线图)
- [FAQ](#faq)
- [贡献](#贡献)
- [许可证](#许可证)
- [致谢](#致谢)

## 为什么叫 Fledge

大多数「AI 写代码」工具优化的是演示：一个 prompt、一个 diff、一段视频。Fledge
优化的是维护者真正需要的东西：**一个聚焦的 PR，带测试，tip 可以被任何人重跑**。

Fledge 是幼鸟长齐飞羽、离巢试飞的那一刻——不是因为被推下去，而是因为准备好了。
仓库留在你的账号里、在你的审查之下，逐步产出自己的改进。取名过程见
[docs/decisions/0001-name.md](docs/decisions/0001-name.md)。

### 它是什么

- FlyBot 代理的**多仓库控制面**。
- 按用户计量的**额度网关**（默认 1 元），用完可以接自己的模型。
- **审查优先**的交付闭环：一个任务一个 PR，默认不自动合并，全程审计。

### 它不是什么

- 不是代码执行器：Fledge 不 clone、不运行用户仓库。
- 不是 CI：它使用仓库自己的测试和 CI。
- 不是自动合并机器人：最终由人或仓库自己的 review gate 决定。
- 不是 GitHub 替代品：它是 GitHub 之上薄薄的一层。

## 功能

### 访问与安全

- **GitHub 登录 + 申请审批**：新用户先签署《免责声明》和《信息安全承诺》，
  提交一次后可在状态页看实时排队位置；管理员收到一次性批准邮件
  （发到 `admin@hugoxk.online`，由运营方转发到自己的收件箱）。
- **Admin 面板**：批准/拒绝、改额度、用户活跃情况（最近登录、仓库、任务）、
  审计、最近任务。仅管理员可见，普通用户看不到。
- **工作区** `/console`：已批准的 Fledge 用户看到仓库、进行中任务和额度的概览，
  以及进入完整仓库列表、设置和文档的快捷入口。Cmd+K（其他平台 Ctrl+K）打开命令
  面板；全局搜索覆盖任务，主题、密度和语言随账号跨设备同步。统一入口 Portal 放在
  页脚；Fledge 审批不会自动开通其他服务。
- **上游 / fork 自动识别**：填写上游仓库后，Fledge 会检查同名 fork，不存在就创建；
  issue 和 PR 提到上游，开发分支推到 fork。若上游 owner 就是你，则直接在原仓库开发。
- **自选仓库角色**：托管仓库时，根据你在该 GitHub 仓库的权限选择 `maintainer`
  或 `developer`。`admin`/`maintain` 两个都能选，其他权限只能选 `developer`。
  maintainer 解锁审核/维护动作和可选的自动合并开关；developer 只跑迭代/计划任务。
  角色按仓库计算，平台管理员不能替你分配。Fledge 会在合并前检查 PR 状态、checks
  和 review 结论；agent 自己不会 merge。
- **审核角色**：仓库 maintainer（GitHub `admin`/`maintain`）可以启用定时审核，FlyBot 会审核上游所有
  open PR（包括不是 Fledge 开的 PR）、打分并发表 COMMENT review；合并由 Fledge 在检查 PR 状态、checks 和 review
  后执行，reviewer 自己不会 merge。
- **fine-grained GitHub token 或 GitHub App 安装**：添加时验证写权限，AES-256-GCM 加密保存，
  只在进程内为 GitHub 调用和任务凭据解密，页面永不回显。
- **Session + CSRF**：所有表单都有 CSRF；审批链接一次性、7 天过期。
- **SSRF 防护**：用户模型 URL 做 HTTPS/内网检查。
- **日志脱敏**：不记录请求体、token、完整邮件。

### 仓库与任务

- **一个账号多个仓库**：每个仓库有独立目标、节奏（手动，15 分钟到 30 天）、
  启用状态和上次状态。间隔是最小运行间隔，不是 PR/issue 数量上限。
- **任务状态**：`queued → running → succeeded | failed | cancelled | paused | quota_exhausted | superseded`。
- **工作项与门禁**：工作项覆盖 triage 到 merge，关联 issue/PR/job；可选“先出计划、批准后执行”并限制允许/禁止路径；任务支持暂停/恢复/取消；任务创建前检查目标分支。开放工作项会改变下一轮定时任务继续做什么，但不会阻塞到期仓库。
- **定时调度**：每个仓库一条 cron 调度，带下次运行预览、暂停、恢复和立即运行。
- **与团队对话**：和仓库 Chief bot 的可审计对话，以及一个收件箱——agent 的问题在这里等你回答；仓库页上有团队实时状态（每个 bot 的活动、工具调用、时间线）。
- **项目记忆**：agent 会提出关于仓库的长期笔记，你逐条接受或拒绝，只有被接受的记忆才会带入后续运行。
- **issue / PR 评论命令**：评论里可用 `status`、`plan`、`fix`、`approve`、`retry`、`pause`、`resume`、`cancel`，另有带治理规则的 `@fledge` 提及触发。
- **定时任务连续性**：下一轮任务会带上最近三次运行摘要和开放工作项的 bounded carry-over；调度器优先完成/审核已有工作，并把每轮产出分类为 `pr`、`issue`、`review`、`zero`、`meta`、`failed`；盘点类 issue 不计为产品产出。
- **每仓库 FlyBot**：每个仓库一个独立容器、独立 bridge/模型代理和团队
  （Chief、Lead、Product、Test、Security、Reviewer、2 个 Dev）。启用每仓库实例
  （文档推荐的部署方式）时，共享的运营方 FlyBot 不接用户任务；只有解析不到每仓库
  bridge 时，Fledge 才回退到 `FLYBOT_BRIDGE_URL`。
- **FlyBot bridge**：Fledge 发任务描述；代理从一次性凭据 URL 取 GitHub token，
  用任务级模型 token 调模型，开 PR，再签名回调。
- **Mock runner**：本地演示和测试不需要网络。
- **超时/陈旧任务处理**：一个仓库同时只跑一个任务，全局有并发上限。

### 审核、交付与发布

- **按 tip 审核**：required `review-gate` 读取精确 head SHA 上最新的结论。T2/T3 需要由非 tip 作者身份的 reviewer 给出带真实 `Ran:` 命令的 PASS；新 commit 会让旧 PASS 作废。
- **从 diff 计算风险等级**：T0/T1 绿 `ci-ok` 即入队；T2/T3 还需要同 tip PASS。等级按全部改动路径计算，不看标签。
- **自动合并显式开启**：只有 maintainer 能开。Fledge 会独立检查 PR 处于 open/mergeable、required checks 全绿、没有 changes requested、path guard 和测试证据通过、同一 PR 最新 iterate 任务成功；同时要求规则变更已确认、指令遵循、CODEOWNERS 归属、分支保护和一次独立对抗性复核全部通过，才按仓库配置的方式合并（默认 squash）。
- **Stage gate**：plan → confirm → apply。确认后的计划是 Fledge 唯一会写进你仓库的地方，每次写入都有记录。
- **CODEOWNERS 评审路由**：`CODEOWNERS` 命中会生成评审包并落库一条路由决定，记录的 owner 在合并时是硬约束。
- **预算作用域**：任务、仓库、主体三层预算，超预算时可 `alert`、`pause` 或 `cancel`。
- **机械发布**：每周工作流计算下一版本、推一个 `release/v<version>` 分支并开一个机械发布 PR，且只在满足发布规则时才开：自上个已发布 tag 起至少 10 个合并 PR、其中 5 个 feature、至少 1 个 `changelog.d/` fragment、`main` 上 `ci-ok` 为绿。UTC 周内第一次发布 bump minor，同周后续发布 bump patch。有人合并后，tag job 写 annotated tag 并触发 publish；发布镜像带 SBOM 和 build-provenance attestation。
- **重复工作 preflight**：iterate 任务开分支前会检查上游 open PR，已有 PR 覆盖时拒绝重复工作。
- **仓库发布**：每个接入仓库在仓库页上做发布就绪检查、打 tag、生成发布说明草稿和对比范围。

### 运维

- **健康与就绪**：`/healthz` 公开返回 `ok`、`service`、`version`、`time`，commit 和构建时间只对 metrics 凭据返回；`/readyz` 报数据库、每仓库实例计数，以及配置后的模型 router。
- **指标与 trace**：Prometheus `/metrics`（Bearer token、常量时间比较）和可选 OTLP/HTTP trace 覆盖 HTTP 请求、GitHub 调用、任务与阶段、工具调用、bridge 派发和模型调用；重试和合并是计数器，不是 span。`npm run slo:report` 对安静窗口输出 `n/a`，不伪造 0（它读 `dist/`，先 build）。
- **告警与 webhook 投递**：运营告警进站内/可选 webhook，带冷却去重；失败的 GitHub webhook delivery 对超级管理员可见，可单次重试。
- **审计链**：`audit_log` 带 SHA-256 哈希链，`npm run audit:verify` 可校验；保留窗口和清理预览在 admin 的 retention 卡片上。
- **备份与恢复**：`npm run db:backup` 在线备份 SQLite；restore drill 会拒绝没有应用 schema 的副本，并在 CI 每次改动时运行。
- **实例健康与会话对齐**：健康检查探测 DSH `state`，空闲实例 DSH 死掉会重启，DSH 恢复后实例回到 ready，派发前刷新团队 session ID。
- **GitHub API 预算**：按 token 的请求预算和 `Retry-After` 处理；webhook 按 delivery 去重。

### 模型与额度

- 新用户初始 **1 元**平台额度（`INITIAL_QUOTA_CNY`）。
- OpenAI 兼容网关 `/v1`；成本优先读 `x-litellm-response-cost`（USD），没有才按
  token 估算。
- 额度用完返回 **HTTP 402 `FLEDGE_QUOTA_EXHAUSTED`**，带设置链接；站内通知 +
  每天最多一封邮件。
- **自带模型**：任意 OpenAI 兼容 Base URL / Key / Model；保存时发 1 token 测试，
  之后不再扣平台额度。
- 每个平台代付请求写一条 `quota_ledger`；Admin 可调额度。

## 工作方式

```mermaid
flowchart LR
  U[用户] -->|GitHub OAuth| F[Fledge]
  F -->|加密保存 token| DB[(SQLite)]
  F -->|验证仓库| G[GitHub API]
  F -->|入队| J[任务队列]
  J -->|签名任务| B[FlyBot bridge]
  B --> A[FlyBot 代理]
  A -->|GET 凭据| F
  A -->|POST 回调| F
  A -->|开 PR| G
  F -->|平台 key / 用户 key| M[模型网关]
  M -->|OpenAI 兼容| P[模型提供方/路由]
  U -->|审查| G
```

1. 用户登录，管理员批准。
2. 用 fine-grained token 添加仓库，写目标。
3. 手动或定时创建任务，带任务级 `flg_` token。
4. FlyBot 代理从凭据 URL 取仓库 token，通过 Fledge 网关调模型，开一个 PR。
5. 代理用任务回调密钥把分支和 PR URL 报回。
6. Fledge 记录结果、撤销任务 token、计量成本、通知用户；人来审查 PR。

## 架构

```
浏览器 ──cookie session──► Fastify (src/app.ts)
                            ├─ SQLite (src/db.ts)        users/repos/jobs/quota/audit
                            ├─ GitHub API (src/repos/)   验证 token、开 PR
                            ├─ SMTP (src/email/)         运营方 SMTP
                            ├─ /v1 (src/gateway/)        按用户额度 / 自带模型
                            └─ jobs (src/jobs/) ──► FlyBot bridge ──► FlyBot 代理
```

细节见 [docs/architecture.md](docs/architecture.md)、信任边界见
[docs/security.md](docs/security.md)、额度口径见 [docs/quota.md](docs/quota.md)。

## 文档

用户 Guide 和参考在 <https://docs.fledge.hugoxk.online/>（镜像：
<https://hugoxk.online/fledge/docs/>）。它们由
[HugoXK/fledge-docs](https://github.com/HugoXK/fledge-docs) 从本仓库的
`README.md`、`README.zh.md` 和 `docs/` 自动构建。

## 发布与文档同步

发布流程每周运行：`.github/workflows/daily-release.yml`（名字是 “Weekly minor
release”）在 **周五 12:00 UTC**（Asia/Shanghai 20:00）调度，另有 13:00 UTC 补跑，
外部触发器也会在 12:00 UTC 触发同一个工作流（[ADR 0030](docs/decisions/0030-weekly-release-cadence.md)）。
满足发布规则时它计算下一版本、推 `release/v<version>`、开一个机械发布 PR，但
从不自己合并。UTC 周内第一次发布 bump minor，同周后续发布 bump patch。有人合并
发布 PR 后，tag job 写 annotated tag 并触发 publish；发布镜像带 SBOM 和
build-provenance attestation。

`README.md`、`README.zh.md` 和 `docs/` 是文档站的源。用户可见行为变化时，发布
PR 同步更新这些文件；文档站每次从本仓库重新构建，不维护一份固定副本。

## 快速开始

要求 **Node 22.9+**（需要 `node:sqlite`）和 npm。

```sh
git clone https://github.com/HugoXK/fledge.git
cd fledge
npm ci
cp .env.example .env

# 生成两个密钥
node -e "console.log('SESSION_SECRET='+require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log('TOKEN_ENCRYPTION_KEY='+require('crypto').randomBytes(32).toString('base64'))"

npm run dev
# http://localhost:8080
```

本地没有 GitHub OAuth 时，在 `.env` 里设 `DEV_LOGIN_LOGIN=dev`，直接打开
<http://localhost:8080/auth/dev>。`NODE_ENV=production` 或 `DEV_LOGIN_LOGIN` 为空时
该入口返回 404；生产环境设了这个变量会拒绝启动。已部署但没有 OAuth App 的实例必须
显式设 `ALLOW_TOKEN_LOGIN_ONLY=true`（否则生产启动 fail closed），之后才能用首页的
**GitHub token 登录**；token 只用于 `GET /user` 确认身份，不会保存。

### Docker

```sh
cp .env.example .env
# 填密钥、OAuth App（或 ALLOW_TOKEN_LOGIN_ONLY=true）、
# METRICS_TOKEN、SMTP、模型
docker compose up -d --build
```

compose 文件以 `NODE_ENV=production` 运行，所以下面那条生产启动门禁同样适用。

发布 tag 时镜像也会推到 `ghcr.io/hugoxk/fledge:<version>`。

### GitHub OAuth App

在 <https://github.com/settings/developers> 新建 OAuth App：

- Homepage: `https://fledge.example.com`（或 `http://localhost:8080`）
- Callback: `https://fledge.example.com/auth/github/callback`

默认 scope：`read:user user:email`。用户加仓库时仍要单独提供 fine-grained token；OAuth 登录本身不需要仓库权限。

### FlyBot bridge

`RUNNER_MODE=mock`（默认）只模拟任务。真实自迭代在 FlyBot 主机上跑 bridge：

```sh
BRIDGE_TOKEN="$(openssl rand -base64 32)" \
FLYBOT_CHAT_SESSION_ID=session-... \
node bridge/flybot-bridge.mjs
```

然后在 Fledge 里设 `RUNNER_MODE=flybot`、`FLYBOT_BRIDGE_URL`、
`FLYBOT_BRIDGE_TOKEN`。详见 [bridge/README.md](bridge/README.md)。

## 配置

全部通过环境变量。[.env.example](.env.example) 带注释写清了常用项，其余见
[docs/deploy.md](docs/deploy.md) 和 `src/config.ts`。

| 变量 | 默认 | 作用 |
|---|---|---|
| `BASE_URL` | `http://localhost:8080` | OAuth、cookie、邮件链接的公网 origin |
| `SESSION_SECRET` | — | 随机密钥，签 CSRF/session 派生值 |
| `TOKEN_ENCRYPTION_KEY` | — | 32 字节 base64，AES-256-GCM |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | — | OAuth App |
| `ALLOW_TOKEN_LOGIN_ONLY` | `false` | 没有 OAuth App 时接受 GitHub token 登录 |
| `ADMIN_GITHUB_LOGIN` | 空 | 自动批准的 bootstrap 超级管理员；请填自己的 GitHub 登录名 |
| `DEV_LOGIN_LOGIN` | 空 | 本地演示登录；生产必须为空 |
| `MAIL_TRANSPORT` | `console` | `console` 写 `.eml`；`smtp` 真发 |
| `MAIL_FROM` / `ADMIN_EMAIL` | `.env.example` 里是 `fledge@hugoxk.online` / `admin@hugoxk.online`（代码默认 `no-reply@example.com` / `admin@example.com`） | 服务发件人与管理员收件人（角色别名） |
| `INITIAL_QUOTA_CNY` | `1` | 每用户初始额度 |
| `USD_CNY_RATE` | `7.2` | 展示与执行换算 |
| `RUNNER_MODE` | `mock` | `mock` 或 `flybot` |
| `FLYBOT_INSTANCE_IMAGE` | 空 | 每仓库容器用的固定 FlyBot 镜像；留空即关闭容器 |
| `FLYBOT_BRIDGE_URL` / `FLYBOT_BRIDGE_TOKEN` | 空 | 共享 bridge，只在没有配置每仓库镜像时使用 |
| `GITHUB_REQUESTS_PER_MINUTE` | `120` | 每个 token 的 GitHub API 预算 |
| `METRICS_TOKEN` | — | `/metrics` 的 Bearer token；生产启动拒绝空值 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 空 | 可选 OTLP/HTTP trace 导出 |
| `NOTIFY_WEBHOOK_URL` | 空 | 可选告警 webhook；必须是绝对 `https:` URL |
| `DATA_DIR` / `DB_PATH` | `./data` / `./data/fledge.db` | 数据根目录与 SQLite 文件 |
| `ALLOW_PRIVATE_MODEL_URLS` | `false` | 开发时允许 loopback 模型 URL |

生产启动在 `buildApp()` 里 fail closed：缺 session/加密 key、缺 OAuth App（或显式
`ALLOW_TOKEN_LOGIN_ONLY=true`）、缺 `METRICS_TOKEN`、`MAIL_TRANSPORT=smtp` 但没有
`SMTP_PASS`、`RUNNER_MODE=flybot` 但没有 `PLATFORM_LLM_KEY`、设了 `DEV_LOGIN_LOGIN`，
或 `NOTIFY_WEBHOOK_URL` / `PRODUCT_LOOP_WEBHOOK_URL` 不是绝对 `https:` URL，都会
拒绝启动。

## 额度

- 新用户初始 **1 元**。
- 网关优先读 `x-litellm-response-cost`（USD），没有才按 token 估。
- 剩余 = `max(0, quota_cny - quota_used_usd * USD_CNY_RATE)`；标记为不限额度的账号
  直接报出完整 `quota_cny`。
- 归零：HTTP 402、`code: FLEDGE_QUOTA_EXHAUSTED`、设置链接、站内通知、每天最多
  一封邮件。
- 用户配置了自己的模型后，网关直接代理，不再扣平台额度。

完整规则、边界和 402 body 见 [docs/quota.md](docs/quota.md)。

## 安全

- GitHub token、用户模型 key 用 AES-256-GCM 加密落盘。
- Session 是 HttpOnly/SameSite；所有表单有 CSRF；审批链接一次性。
- 用户模型 URL 做 SSRF 检查；公网必须 HTTPS。
- `flg_` token 哈希保存、可撤销；任务结束/超时撤销任务 token。
- 日志脱敏；不记录请求体。
- 安全头：每个响应都有 nosniff、referrer policy 和 frame deny；除 `/v1`、`/api/`
  外的响应带 CSP；`BASE_URL` 是 `https:` 时发 HSTS。
- 不 admin-merge、不绕 required check；用户 PR 默认不自动合并，只有 maintainer 显式开启后才允许。

漏洞请私信，见 [SECURITY.md](SECURITY.md)；完整模型见 [docs/security.md](docs/security.md)。

## 部署

- [docs/deploy.md](docs/deploy.md)：OAuth、SMTP、nginx、systemd、Docker、备份。
- [deploy/](deploy/)：systemd unit 和 nginx 样例。
- `npm run db:backup`：在线 SQLite 备份。
- SQLite 单写；一个数据库只跑一个实例。
- FlyBot bridge 只监听 loopback，不要公开。

## API

- 浏览器路由、任务凭据/回调：[docs/api.md](docs/api.md)。
- 带 token 认证的 API v1（`GET /api/v1/jobs`），OpenAPI 3.1 契约发布在
  `GET /api/v1/openapi.json`；`GET /api/auth/me` 是走 session 的身份路由，不属于
  token API。
- 模型网关：`${BASE_URL}/v1`，用 `flg_` token 认证。示例：

```sh
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer flg_…" \
  -H "Content-Type: application/json" \
  -d '{"model":"your-model","messages":[{"role":"user","content":"hi"}],"max_tokens":64}'
```

## 开发

```sh
npm run check        # lint + typecheck + tests + build
npm test             # 完整 node:test 套件（500+ 文件、约 5000 个测试，假 GitHub/模型/SMTP）
npm run dev          # watch
npm run db:backup
```

测试用内存 SQLite 和本地假服务，不需要网络（PostgreSQL 契约套件单独跑：
`npm run test:postgres` 需要真实数据库）。CI 把 lint、typecheck、测试和 build 拆成
独立 job——测试在 Node 24 上跑一遍，再在 Node 22 上带覆盖率跑一遍——并构建、扫描、
冒烟运行 Docker 镜像，审计依赖，检查 changelog fragment，计算风险等级。required
check 是 **`ci-ok`**（由默认分支上的 `ci-ok-publish.yml` 发布；run 内聚合叫
`ci-ok-head`）、**`review-gate`** 和 **`pr-lint`**。

### 项目结构

| 路径 | 作用 |
|---|---|
| `src/app.ts`, `src/index.ts`, `src/worker.ts` | Fastify 路由、启动、任务 worker 入口 |
| `src/config.ts` | 环境变量加载与生产启动门禁 |
| `src/db.ts`, `src/db/`, `src/store.ts` | `Store` 与 schema；dialect 端口、SQLite/PostgreSQL 适配、users facade、调度 lease |
| `src/auth/`, `src/users/` | OAuth、session、审批、试用 |
| `src/repos/` | `SourceProvider` 端口后的 GitHub API 客户端、token 校验 |
| `src/jobs/` | 任务队列、派发、lease、回调、Mock/FlyBot runner |
| `src/flybot/`, `src/gates/`, `src/releases/` | 每仓库工作区、gate 计划、发布流程 |
| `src/gateway/` | 模型网关、额度、SSRF、模型回退 |
| `src/schedules/`, `src/strategy/`, `src/notifications/`, `src/management/` | 调度内核、strategy bundle、通知 outbox、管理回执 |
| `src/identity/`, `src/metrics/`, `src/actions/`, `src/feedback/` | 能力与服务身份、成本与产品指标、证据接入、triage |
| `src/lib/` | 公共库：secrets、审计链、健康、策略、脱敏、evolution |
| `src/routes/`, `src/api/` | 类型化路由注册与 OpenAPI 3.1 契约 |
| `src/email/` | Console/SMTP mailer、模板 |
| `src/views/`, `public/` | 服务端 UI、静态资源 |
| `src/i18n.ts`, `src/rules.ts`, `src/version.ts` | 翻译、仓库规则与技能、版本 |
| `bridge/` | FlyBot 主机上的 bridge |
| `test/` | 单元/集成测试 |
| `deploy/` | systemd、nginx 样例 |
| `docs/` | 架构、API、部署、额度、安全、工作流、路线图、决策 |

## 工作流

Fledge 用自己描述的流水线开发：

```
issue → claim → worktree → 红测试 → 修 → gates → PR
      → tip 评审 → 风险分级 → merge queue → release
```

- [AGENTS.md](AGENTS.md)：约束、流程、风险分级、标签、硬规则。
- [LESSONS.md](LESSONS.md)：日期化教训，≥3 天 promote。
- [docs/code-standards.md](docs/code-standards.md)：Verifier 诚实、评审格式、合并规则。
- [docs/autonomous-dev.md](docs/autonomous-dev.md)：维护、claim、release。
- [docs/evolution.md](docs/evolution.md)：evolution run 契约：数据集归属、egress、
  resume 语义、失败模式。

风险等级从 diff 计算（`node scripts/risk-gate.mjs --base origin/main`），
不看标签。T0/T1 绿 `ci-ok` 即入队；T2/T3 需要同一 tip 的 PASS，且必须有真
`Ran:` 命令。

## 路线图

| 版本 | 重点 |
|---|---|
| `v0.1`–`v0.3` | 登录与审批、多仓库接入、额度网关、每仓库 FlyBot 团队、角色、工作项、计划先行、tip 审核、发布自动化 |
| `v0.4` | 可恢复 attempt 与 lease fencing、决策暂停、strategy bundle、调度 occurrence（含暂停/恢复/立即运行）、通知 outbox、`GET /api/v1/jobs`、仓库规则/技能、分层预算、flight-deck 控制台（`0.4.x` 系列，`v0.4.0`–`v0.4.5`） |
| `v0.5.0` | Owner 授权的累积 `0.4.1`–`0.4.5` 变更与 roadmap 发布（2026-11-23） |
| `v0.5.x` | 地基焕新：把四个单体拆到有边界的模块、架构门禁、dialect 端口、lease/慢查询/数据库维护可见性、审计哈希链、发布故障矩阵（#1224–#1236）、OpenAPI 3.1 契约（#1243）、visual matrix 里的 axe a11y 门禁（#1240） |
| `v0.6` | Owner 闭环与开放：跨设备偏好、worker 入口与按库调度 lease、审计链尾锚点、无需密钥的发布校验。仍未完成：`AgentRunner` 端口（#1242）、i18n 门禁（#1239，只有脚本，没有接入 CI） |
| `v0.7` | 命令面板（#1237）、`SourceProvider` 端口（#1241）、任务 replay、携带 stage gate / 合并方式 / 预算的策略文档、不跑任务的策略检查、users/identity facade（#1224） |
| `v1.0` | Postgres store 与 worker pool（#387——适配器、schema 和迁移器已存在，store 仍拒绝 `DATABASE_URL`）、第二 source provider 与运行时、T3 第二独立身份、merge queue 与签名、审计保留、外部评审 |

完整列表、工作流、退出标准和开放问题见 [docs/roadmap.md](docs/roadmap.md)。

## FAQ

**会直接推默认分支吗？**
不会。任务只创建分支和一个 PR；Fledge 不推 `main`，默认不合并；只有 maintainer 显式开启自动合并后才可能合并。

**GitHub token 存在哪？**
AES-256-GCM 加密，密钥是 `TOKEN_ENCRYPTION_KEY`；只在进程内解密（GitHub 调用、
仓库 token 解析、工作区 bridge token），页面不回显。

**1 元额度用完了怎么办？**
网关返回 402，UI 提示你配置自己的模型 API；配置后任务继续跑，不再扣平台额度。

**平台本身开源吗？**
是，Apache-2.0。`fledge.hugoxk.online` 是同一份代码 + 运维方的 OAuth App 和 bridge。

**能自托管吗？**
能。Docker 或 `npm start` + GitHub OAuth App（或 `ALLOW_TOKEN_LOGIN_ONLY=true`）
+ SMTP + `METRICS_TOKEN` + 可选的 FlyBot bridge；一个 SQLite 文件只跑一个实例，见
[docs/deploy.md](docs/deploy.md)。

**支持 GitLab 吗？**
还不支持：GitHub 是唯一的 source provider。客户端已经站在 `SourceProvider` 端口
（`src/repos/source.ts`）后面，第二个 provider 在路线图上。

**为什么用 `node:sqlite`？**
避免小服务引入原生构建依赖。驱动在一个 dialect 端口（`src/db/dialect.ts`）后面，
有 SQLite 适配器和 PostgreSQL 兄弟实现，`db/postgres/` 里已经有 schema 和迁移，
所以换库是换 store 而不是重写——不过持有 `Store` 和 schema 的 `src/db.ts` 仍然
很大，并且有体积门禁。

## 贡献

欢迎贡献，但请遵守 [CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md) 和
[docs/code-standards.md](docs/code-standards.md)。

- 一个 issue 一个分支一个 PR；已有 PR 就推到那个分支。
- 先写失败测试；报告你跑了什么、没跑什么。
- 不提交密钥；不在公开 issue 里贴漏洞细节。
- 用户可见 UI 是中英双语；两种语言和两个 README 保持同步。

## 许可证

[Apache-2.0](LICENSE)。提交贡献即同意按同样条款授权（许可证第 5 节）。

## 构建于

[Fastify](https://fastify.dev/)、SQLite、GitHub API，以及
[FlyBot](https://github.com/ThinkFlowLab/FlyBot) 作为代理运行时。

---

<p align="center"><sub>Fledge / 羽巢 · 让仓库自己长大 · <a href="https://hugoxk.online/fledge/">hugoxk.online/fledge</a></sub></p>

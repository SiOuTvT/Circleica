# 部署指南

## 目标拓扑

- 部署在带 Docker 的 Linux 服务器上，用 Docker Compose 编排。
- TLS 由 Cloudflare 反向代理终止，应用只跑 HTTP（容器内 3000）。代理层设置 `X-Forwarded-Proto`，应用据此发 HSTS。
- 真实资源（R2）、错误监控（Sentry）、遥测（OTel）、缓存（Redis）均在配置凭证后启用。

## 前置：环境变量

在服务器 `.env` 中至少准备好（生产 compose 已把这些声明为**必需变量**，缺失时 `docker compose` 直接报错退出，不再静默使用默认值）：

- `POSTGRES_PASSWORD`（强随机口令，如 `openssl rand -base64 24`；备份服务也直接读取此项）
- `DATABASE_URL`（PostgreSQL，连接串中的密码必须与 `POSTGRES_PASSWORD` 一致）
- `NEXTAUTH_SECRET`（至少 32 字符，如 `openssl rand -base64 48`；缺失时入口脚本 fail-fast，拒绝启动；**生产必填**）
- `NEXTAUTH_URL`（**生产必填**，见下）
- `REDIS_URL` 或 Upstash 的 `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
- `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME`（如需资源）
- `SENTRY_DSN`（如需错误监控；`SENTRY_AUTH_TOKEN` 仅构建期上传 sourcemap 用）
- `OTEL_EXPORTER_OTLP_ENDPOINT`（如需遥测）

> `docker-compose.yml` 不再内置任何口令默认值：`POSTGRES_PASSWORD` / `DATABASE_URL` / `NEXTAUTH_SECRET` 未设置时 compose 启动即失败并给出变量名。备份服务的 `PGPASSWORD` 也只从 `POSTGRES_PASSWORD` 取，绝不硬编码。本地开发请改用 `docker-compose.dev.yml`（仅供本机，禁止任何共享/生产环境）。

`.env.example` 与 compose 的环境透传已对齐：除标注「仅构建期」（`SENTRY_ORG` / `SENTRY_PROJECT` / `SENTRY_AUTH_TOKEN` / `NEXT_PUBLIC_SENTRY_DSN`）与「仅 ingest 服务」（`CNGL_API_TOKEN` / `BANGUMI_ACCESS_TOKEN`）的变量外，其余文档变量全部透传进 app 容器（服务端运行时读取）。

### 站点基址（SEO，P0 加固）：生产环境必须配置

`sitemap / robots / canonical / OpenGraph / JSON-LD` 统一由 `src/lib/site-url.ts` 解析，读取顺序
`NEXT_PUBLIC_SITE_URL` → `NEXTAUTH_URL` → `NEXT_PUBLIC_APP_URL`：

- **生产环境**（`NODE_ENV=production`）三者全缺或值非法时，在构建 / 首次渲染 / 容器入口**直接抛错终止**，而不是静默产出指向 `localhost` 的 sitemap、canonical、结构化数据污染 SEO。
- 因此线上部署必须设置其中一个（设置 `NEXTAUTH_URL` 即可，它同时是 NextAuth 回调地址）。
- `docker-entrypoint.sh` 会在启动时校验；缺失时容器以非零码退出并打印需要配置的变量名。
- 开发环境未配置时自动回退 `http://localhost:3000`，本地开发不受影响。

## 防滥用（C-1）：应用层 + Cloudflare / WAF 层

游戏资源保持**公开读**（不强制登录、不验证码、不人机验证）。应用层已做匿名频控，但仍建议 Cloudflare / WAF 作为第一道规模化防线。

### 应用层（已实现）
- `src/proxy.ts` 对**未登录**请求做 IP 频控：页面 HTML 500/min/IP、公开 API GET 120/min/IP；登录用户 / Bearer 调用方豁免；搜索等已有 30/min 细粒度限制保留。
- 下载计数接口单 IP 60/min 硬限（纵深防御既有 60s 同分流去重）。
- **必须**：按实际前置链路显式开启 IP 信任开关（`TRUST_CF_CONNECTING_IP=1` / `TRUST_X_REAL_IP=1` / `TRUST_X_FORWARDED_FOR=1`，见 `.env.example`），否则 `getClientIP` 解析不出真实客户端 IP，频控退化为 fail-open（不拦截、也不误杀）。**默认不信任任何客户端可写的转发头**。

### Cloudflare / WAF 层（部署配置，非代码）
- **速率限制规则（Rate Limiting Rules）**：对站点匿名流量设阈值（如 100 req / 10s / IP）；对 R2 公网资源域名（`*.r2.dev` 或自定义域名）设更严阈值，防批量刷下载；命中返回 429 / Challenge。
- **Bot Management / Super Bot Fight Mode**：放行 Googlebot / Bingbot 等已验证好 Bot；对疑似脚本化爬取启用托管质询（Managed Challenge），正常用户无感。
- **WAF 自定义规则**：异常 UA、缺失浏览器头、异常 Range / HEAD 高频、单 IP 短时大量不同资源请求 → 质询 / 拦截。
- **R2 公网域名保护**：R2 管理 API / 签名生成只走 Cloudflare / 服务端凭据，**绝不暴露** Access Key / Secret Key / Bucket 管理权限；公开资源仅经公网 URL 访问。
- **缓存注意**：公开列表 / 详情页可合理边缘缓存，但 CSP nonce 为每请求生成、应用已令全站 dynamic，响应不进 CDN 全页缓存，避免固定 nonce 被复用。

## 部署步骤

1. 把代码与 `.env` 放到服务器。
2. 执行 `./deploy.sh`（内部即 `docker compose build` + `up -d`，并做健康检查）。
3. 应用首次启动前执行数据库迁移：

   ```bash
   docker compose run --rm migrate
   ```

   `migrate` 服务跑的是 `prisma migrate deploy`。
4. 等待 `healthcheck` 通过（应用 `start_period` 约 7 分钟，防止误判）。

## 构建产物形态（standalone 开关）

`next.config.ts` 的 `output` 由环境变量 `NEXT_BUILD_STANDALONE` 控制：

- **Docker 镜像（推荐路径）**：`Dockerfile` 的 builder 阶段已写入 `ENV NEXT_BUILD_STANDALONE=1`，构建产出 `.next/standalone`，runner 阶段把它 COPY 到 `/app`，由 `docker-entrypoint.sh` 执行 `node server.js` 启动。
- **本地 / 裸机**：不设置该变量时 `output` 为 `undefined`，产物是常规 `.next`，直接 `npm run build && npm start`（即 `next start -p 3000`）。

为什么本地不默认开 standalone：开启后每次 `next build` 都会先整目录重建 `.next/standalone`（数百个文件），既拖慢构建，也会让仍在运行的旧进程持有已被删除的文件句柄，出现 `Invariant: The client reference manifest for route ... does not exist` 之类的运行时 500。standalone 只对「镜像里只带最小产物」有意义，本地没有这个需求。

如需在本机复现容器运行形态（验证 standalone 产物本身）：

```bash
NEXT_BUILD_STANDALONE=1 npm run build
npm run start:standalone          # = node .next/standalone/server.js
```

Windows（PowerShell）先执行 `$env:NEXT_BUILD_STANDALONE=1` 再 `npm run build`。
注意：跑 standalone 前必须先停掉 `next start`——两者会争抢 3000 端口，且旧进程占用 `.next` 会导致下一次构建清理失败。

## 健康检查

`/api/health` 同时检查数据库与缓存；任一不通会返回非 200，编排器据此不把流量切到该实例。

## 备份

`backup` 服务每天对 PostgreSQL 做 `pg_dump`，保留 7 天。

## 镜像标签与回滚

### 镜像标签（回滚可执行的前提）

- `deploy.sh` 每次构建产出**不可变镜像标签** `<UTC时间戳>-<git短SHA>`（如 `20261226-213014-4eabcc7`，字典序即时间序），同时补打 `latest` 便利标签（不可变标签不受影响）。
- 标签记录在服务器 `.deploy-state`（仅镜像标签与 git 信息，**不含密钥**，已 gitignore）。`scripts/rollback.sh` 据此与本机镜像列表定位回滚目标。
- **deploy 不清理任何镜像**：旧镜像就是回滚候选。磁盘回收用 `./scripts/cleanup-images.sh [N]`（默认保留最近 5 个标签 + latest + 运行中镜像；它只删 `circleica-*` 旧标签，绝不做 `docker image prune`，绝不碰基础镜像）。

### 回滚 Runbook（逐步执行）

1. **确认故障**：`/api/health` 非 200 / 核心业务不可用，先看 `docker compose logs app`。
2. **定位回滚目标**：
   ```bash
   ./scripts/rollback.sh --list        # 列出本机 circleica-* 标签，时间序
   cat .deploy-state                   # 当前部署标签 / commit
   ```
3. **数据库迁移决策点（回滚前必做）**：
   - 查本次部署是否执行过新迁移：
     ```bash
     git diff <旧COMMIT> <新COMMIT> -- prisma/migrations
     ```
   - **2a 无新迁移** → 纯应用回滚，数据库不动，直接执行第 4 步。
   - **2b 仅新增结构**（新表/新列/新索引，未删改旧结构）→ 旧代码通常兼容，直接回滚镜像，数据库保持现状。
   - **2c 删改了旧结构**（删表/删列/改类型/加 NOT NULL 等）→ 回滚镜像前二选一：
     - **down-migration**：为本批迁移手写可逆 down 迁移并执行，再回滚镜像（不可逆迁移不存在此选项）；
     - **restore-from-backup**：用 `backup` 服务每天 3 点的 `pg_dump` 恢复（会丢部署后增量数据，需停写评估）。
   - 两个都不做就回滚 = 旧代码缺列/缺表连不上库。拿不准一律按 2c 处理。
4. **执行回滚**（脚本会校验三个服务镜像都在本机，拒绝静默重新 build）：
   ```bash
   ./scripts/rollback.sh                    # 无参 = 回滚到上一版本
   ./scripts/rollback.sh <不可变标签>        # 或指定标签
   ```
5. **复验**：应用启动、数据库访问、登录 / 核心业务、游戏资源、R2、Redis、`/api/health` 200。
6. **善后**：
   - 清理已确认无用的旧镜像：`./scripts/cleanup-images.sh 5`；
   - 记录回滚原因与涉及的迁移（下次部署与审计依据）。

> 回滚用旧标签重新 `up -d`，**不重新 build、不 pull**。若本机没有目标标签镜像，只能在原构建机回滚，或 `git checkout` 对应 commit 后重新构建（耗时，且不保证复现同一产物）。

## 最终验收

部署后需逐项实测（不能只靠代码配置判定）：

- C-1 R2：真实 PUT/GET、私有资源签名 URL、下载、bucket 非公开。
- C-2 Sentry：真实异常入站、release / sourcemap 定位。
- C-3 OTel：Collector 可达、trace / metric 实际收到。
- C-4 HTTPS/TLS：HTTP→HTTPS、证书、CSP、真实浏览器请求。
- C-5 Redis：真实连接、读写、缓存路径、降级。
- C-6 CI：在 runner 跑完整门禁（PostgreSQL、migrate deploy、tsc、eslint、Jest、build、Playwright）。
- C-7 回滚：真实回滚演练并复验。

逐项细节见 `docs/launch-audit/DEPLOY_ACCEPTANCE_CHECKLIST.md`。

## 已知产品决策（待定）

- **R2 公开 vs 私有 + 签名 URL**（C-1）。
- **CSP nonce vs unsafe-inline**（C-4）。
这两项目前按现状运行，确定后补充对应代码改造。

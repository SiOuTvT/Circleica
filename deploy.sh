#!/usr/bin/env bash
# Circleica 一键部署脚本（纯 SSH / 无 Coolify）
# 用法：
#   ./deploy.sh                      # 默认拉 main 并重构建部署
#   ./deploy.sh staging              # 指定分支
#   ./deploy.sh --dry-run            # 只打印将要执行的步骤，不做任何变更
#   ./deploy.sh --allow-dirty        # 工作区有未提交改动时继续（默认拒绝）
#   ./deploy.sh --skip-backup        # 跳过迁移前备份（默认：备份失败即中止）
#   ./deploy.sh --hard-reset         # 强制 git reset --hard + clean -fd（破坏性，慎用）
#
# 前置：
#   1) 服务器已装 docker + docker compose v2、git、curl
#   2) 项目目录已 git clone，且 .env 已按 .env.example 填好真实值
#      （DATABASE_URL / NEXTAUTH_SECRET / R2_* / NEXTAUTH_URL 等）
#   3) .env 里 POSTGRES_PASSWORD 必须是强口令（非默认的 circleica）
#
# 安全设计（T06 审计整改 + T07 可回滚）：
#   - 不再默认 git reset --hard + clean -fd：工作区脏则中止，需显式 --hard-reset
#   - 代码更新走 git merge --ff-only，绝不覆盖本地未推送提交
#   - 迁移前先做 pg_dump 备份（复用 compose 的 backup 镜像与 backup_data 卷），
#     备份失败即中止，除非显式 --skip-backup
#   - 迁移失败即中止（不再 best-effort），避免带病上线
#   - 健康检查端口取自 .env 的 APP_PORT（默认 3000），可用 HEALTH_URL 整体覆盖
#   - --dry-run 演练模式：不执行任何 git / docker 变更
#   - 镜像打不可变标签（UTC时间戳-git短SHA），部署不再清理镜像——旧镜像即回滚候选；
#     本次与上一次镜像标签记录到 .deploy-state，供 scripts/rollback.sh 回滚使用

set -euo pipefail

BRANCH="main"
DRY_RUN=0
ALLOW_DIRTY=0
SKIP_BACKUP=0
HARD_RESET=0

usage() {
  cat <<'EOF'
用法: ./deploy.sh [分支] [选项]

参数:
  分支                要部署的远程分支（默认 main）

选项:
  --dry-run           演练模式：只打印步骤，不执行 git/docker 操作
  --allow-dirty       工作区存在未提交改动时继续（默认：脏工作区直接中止）
  --hard-reset        允许 git reset --hard + git clean -fd（会丢弃本地改动，慎用）
  --skip-backup       跳过迁移前数据库备份（默认：备份失败即中止）
  -h, --help          显示本帮助
EOF
}

done

COMPOSE=(docker compose)
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_FILE=".deploy-state"

CURRENT_STEP="初始化"
on_error() {
  echo "" >&2
  echo "ERROR: 部署在「$CURRENT_STEP」处失败，已中止（未做任何半上线状态，请排查后重跑）" >&2
}
trap on_error ERR

# --dry-run 时只打印命令，不执行；否则原样执行。
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "    [dry-run] $*"
  else
    "$@"
  fi
}

step() {
  CURRENT_STEP="$1"
  echo "==> $1"
}

# ── [1/9] 前置检查 ────────────────────────────────────────────────
step "[1/9] 前置检查"
run git --version >/dev/null
run docker --version >/dev/null
run docker compose version >/dev/null
run curl --version >/dev/null

cd "$PROJECT_DIR" || { echo "ERROR: 无法进入项目目录 $PROJECT_DIR" >&2; exit 1; }

# ── [2/9] 拉取最新代码 ────────────────────────────────────────────
step "[2/9] 拉取最新代码 (branch=$BRANCH)"
if [ "$HARD_RESET" -eq 0 ]; then
  if [ -n "$(git status --porcelain)" ]; then
    if [ "$ALLOW_DIRTY" -ne 1 ]; then
      echo "ERROR: 工作区存在未提交改动，拒绝部署。" >&2
      echo "  - 先提交或 stash，再重跑；" >&2
      echo "  - 或显式加 --hard-reset 强制对齐远程（会丢弃本地改动）。" >&2
      exit 1
    fi
    echo "WARNING: --allow-dirty 已启用，继续部署（本地改动不受保护）。" >&2
  fi
  run git fetch origin
  run git merge --ff-only "origin/$BRANCH"
else
  echo "WARNING: --hard-reset 已启用：将执行 git reset --hard + git clean -fd（本地未提交改动会被丢弃）。" >&2
  run git fetch origin
  run git reset --hard "origin/$BRANCH"
  run git clean -fd
fi

# 取版本号（用于镜像 tag / 健康检查展示）
_version="$(git describe --tags --always 2>/dev/null || true)"
VERSION="${_version:-unknown}"
echo "    当前版本: $VERSION"

# 不可变镜像标签：UTC 时间戳 + git 短 SHA（时间戳保证同 commit 重复部署也各自独立）
SHORT_SHA="$(git rev-parse --short HEAD)"
BUILD_TS="$(date -u +%Y%m%d-%H%M%S)"
IMAGE_TAG="${BUILD_TS}-${SHORT_SHA}"
export IMAGE_TAG
echo "    本次镜像标签: $IMAGE_TAG"

# ── [3/9] 校验 .env 存在 ────────────────────────────────────────
step "[3/9] 校验 .env 存在与必需变量"
if [ ! -f .env ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "    [dry-run] 跳过 .env 存在性检查（演练模式不要求真实 .env）"
  else
    echo "ERROR: 找不到 .env，请先 cp .env.example .env 并填好真实值" >&2
    exit 1
  fi
fi

if [ "$DRY_RUN" -eq 0 ]; then
  # 必需变量缺失时尽早失败：compose 的 ${VAR:?} 也会拦，但部署早期给出可操作的提示更好。
  # 只检查 key 是否存在且非空，不读取也不回显任何值。
  for KEY in POSTGRES_PASSWORD DATABASE_URL NEXTAUTH_SECRET; do
    if ! grep -qE "^${KEY}=.+" .env; then
      echo "ERROR: .env 中 ${KEY} 未设置或为空（生产必需，见 .env.example）" >&2
      exit 1
    fi
  done
  # 拒绝默认弱口令（部署层面最后一道闸；compose 已不再内置默认值）。
  if grep -qE "^POSTGRES_PASSWORD=circleica$" .env; then
    echo "ERROR: POSTGRES_PASSWORD 仍是默认弱口令 circleica，拒绝部署" >&2
    exit 1
  fi
fi

# 健康检查端口：优先环境变量，其次 .env 中的 APP_PORT，默认 3000（与 compose 一致）。
_env_app_port=""
if [ -f .env ]; then
  _env_app_port="$(sed -n 's/^APP_PORT=//p' .env | tail -n 1 || true)"
fi
APP_PORT="${APP_PORT:-${_env_app_port:-3000}}"
if [ -n "${HEALTH_URL:-}" ]; then
  HEALTH_URL_EFFECTIVE="$HEALTH_URL"
else
  HEALTH_URL_EFFECTIVE="http://localhost:${APP_PORT}/api/health"
fi
echo "    健康检查目标: $HEALTH_URL_EFFECTIVE"

# ── [4/9] 迁移前数据库备份 ────────────────────────────────────────
step "[4/9] 迁移前数据库备份"
if [ "$SKIP_BACKUP" -eq 1 ]; then
  echo "WARNING: --skip-backup 已启用，跳过迁移前备份（迁移将有去无回，慎用）。" >&2
else
  BACKUP_STAMP="$(date +%Y%m%d-%H%M%S)"
  BACKUP_FILE="/backups/circleica-predeploy-${BACKUP_STAMP}.sql.gz"
  # 复用 compose 的 backup 服务（postgres 镜像 + PGPASSWORD 环境）与 backup_data 卷，
  # 与每日定时备份同一套机制；备份落盘后校验非空再继续。
  run docker compose run --rm --entrypoint sh backup \
    -c "pg_dump -h db -U circleica circleica | gzip > ${BACKUP_FILE} && test -s ${BACKUP_FILE}"
  echo "    备份完成: ${BACKUP_FILE}"
fi

# ── [5/9] 构建镜像 ───────────────────────────────────────────────
step "[5/9] 构建镜像（已强制 --webpack，不会卡）"
# 注入 VERSION 让镜像带上版本标识；IMAGE_TAG 让镜像带上可回滚的不可变标签
run "${COMPOSE[@]}" build --build-arg "VERSION=$VERSION"

# ── [6/9] 补打 latest 便利标签（不可变标签不变）─────────────────
step "[6/9] 补打 latest 便利标签"
for svc in app migrate ingest; do
  run docker tag "circleica-${svc}:${IMAGE_TAG}" "circleica-${svc}:latest" \
    || echo "WARNING: circleica-${svc}:latest 补打失败（不影响本次部署）" >&2
done

# ── [7/9] 数据库迁移（失败即中止）────────────────────────────────
step "[7/9] 数据库迁移"
run "${COMPOSE[@]}" run --rm migrate
echo "    迁移完成"

# ── [8/9] 启动全部服务 ───────────────────────────────────────────
step "[8/9] 启动全部服务"
run "${COMPOSE[@]}" up -d

# ── [9/9] 等待健康检查通过（端口取配置，带重试）────────────────
step "[9/9] 等待健康检查通过"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "    [dry-run] 跳过真实健康探测"
else
  HEALTH_OK=0
  for i in $(seq 1 40); do
    if curl -fs "$HEALTH_URL_EFFECTIVE" >/dev/null 2>&1; then
      echo "    /api/health -> 200 OK（第 ${i} 次探测）"
      HEALTH_OK=1
      break
    fi
    if [ "$i" -eq 40 ]; then
      echo "ERROR: 40 次探测仍未就绪，请 docker compose logs app 排查" >&2
      exit 1
    fi
    if [ $((i % 10)) -eq 0 ]; then
      echo "    等待就绪...（第 ${i}/40 次探测失败）"
    fi
    sleep 5
  done
  [ "$HEALTH_OK" -eq 1 ] || exit 1
fi

# 记录本次与上一次镜像标签到 .deploy-state（供 scripts/rollback.sh 回滚使用，覆盖式单条）。
# 镜像保留策略由 cleanup-images.sh 控制；这里只写标签与 git 信息，不写任何密钥。
PREV_TAG=""
if [ -f "$STATE_FILE" ]; then
  PREV_TAG="$(grep -E '^CURRENT_TAG=' "$STATE_FILE" | tail -1 | cut -d= -f2- || true)"
fi
{
  echo "DEPLOY_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "BRANCH=$BRANCH"
  echo "VERSION=$VERSION"
  echo "COMMIT=$(git rev-parse HEAD)"
  echo "SHORT_SHA=$SHORT_SHA"
  echo "CURRENT_TAG=$IMAGE_TAG"
} > "$STATE_FILE"

echo ""
echo "✅ 部署完成。版本=$VERSION  镜像标签=$IMAGE_TAG"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "   应用容器: [dry-run] 未查询"
else
  echo "   应用容器: $(\"${COMPOSE[@]}\" ps --format '{{.Name}} {{.Status}}' | grep app || true)"
fi
if [ -n "$PREV_TAG" ]; then
  echo "   上一次镜像标签=$PREV_TAG（出问题可执行 ./scripts/rollback.sh 回滚）"
fi
echo "   外部访问经 Cloudflare 代理 -> 服务器IP:${APP_PORT}"
echo ""
echo "   冒烟建议："
echo "     1) GET /api/health -> 200"
echo "     2) 首次访问 /setup 创建首位 SUPER_ADMIN（若未初始化）"
echo "     3) 登录 -> 收藏/评分/签到 -> 检查通知与成就"

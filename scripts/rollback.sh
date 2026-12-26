#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
# Circleica 回滚脚本（可执行回滚）
# ═══════════════════════════════════════════════════════════════════
#
# 前提（由 deploy.sh 保证）：
#   每次部署都会：
#     1) 构建不可变标签镜像 circleica-<svc>:<UTC时间戳>-<git短SHA>
#     2) 补打 latest 便利标签（不可变标签不受影响）
#     3) 把 CURRENT_TAG / COMMIT 等写入 .deploy-state（仅标签与 git 信息）
#
# 用法：
#   ./scripts/rollback.sh                    # 回滚到 .deploy-state 记录的上一版本
#   ./scripts/rollback.sh <tag>              # 回滚到指定不可变标签
#   ./scripts/rollback.sh --list             # 列出本机所有 circleica-* 镜像标签
#
# 回滚做什么 / 不做什么：
#   做   ：用旧标签镜像重新 up -d（镜像在本机，无需重新 build）
#   不做 ：不自动执行任何数据库操作。数据库迁移是否需要处理，
#          由操作者按下述决策点判断（脚本会逐项提示）。
#
# ⚠️ 数据库迁移决策点（回滚前必读）：
#   1) 判断本次部署是否执行过新迁移：查 .deploy-state 记录的 COMMIT，
#      再 `git diff <旧COMMIT> <新COMMIT> -- prisma/migrations` 看有没有新迁移。
#   2a) 没有新迁移 → 纯应用回滚，直接回滚镜像即可，数据库无需动。
#   2b) 有新迁移且【只新增】（新表/新列/新索引，未删改旧结构）→
#          旧代码通常兼容新结构，可直接回滚镜像，数据库保持现状
#          （新结构留着不影响旧代码运行）。
#   2c) 有新迁移且【删改了旧结构】（删表/删列/改类型/加 NOT NULL 等）→
#          回滚镜像前必须先恢复数据，二选一：
#            (i)  down-migration：为本批迁移手写可逆 down 迁移并执行，
#                 再回滚镜像（要求迁移可逆；不可逆迁移不存在此选项）。
#            (ii) restore-from-backup：用 backup 服务每天 3 点的
#                 pg_dump 恢复到旧结构（会丢失部署后的增量数据，
#                 需评估；恢复期间停写）。
#          两个都不做就回滚 = 旧代码连不上库（缺列/缺表），必炸。
#   3) 拿不准时一律按 2c 处理（宁可慢，不可错）。
#
# 建议：回滚完成后跑一遍冒烟（登录/核心业务/游戏资源/健康检查），
#       并确认 Cloudflare 无缓存残留问题。

set -euo pipefail

COMPOSE="docker compose"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_FILE="$PROJECT_DIR/.deploy-state"
cd "$PROJECT_DIR"

# ── 辅助：列出本机 circleica-* 镜像 ────────────────────────────
list_tags() {
  echo "本机 circleica-* 镜像标签（时间序，越靠上越新）："
  docker images --format '{{.Repository}}:{{.Tag}}\t{{.CreatedSince}}\t{{.ID}}' \
    | grep '^circleica-' | sort -r
  echo ""
}

# ── 参数解析 ──────────────────────────────────────────────────
if [ "${1:-}" = "--list" ]; then
  list_tags
  exit 0
fi

TARGET_TAG="${1:-}"

if [ -z "$TARGET_TAG" ]; then
  # 无参数：从 .deploy-state 读上一版本。这里 state 只有「当前」一条，
  # 因此上一版本 = 本机存在的、比 CURRENT_TAG 更早的最近一个标签。
  if [ ! -f "$STATE_FILE" ]; then
    echo "ERROR: 找不到 $STATE_FILE（该机器从未跑过新版 deploy.sh？）" >&2
    echo "       可手动指定标签：./scripts/rollback.sh <tag>" >&2
    list_tags
    exit 1
  fi
  CURRENT_TAG="$(grep -E '^CURRENT_TAG=' "$STATE_FILE" | tail -1 | cut -d= -f2-)"
  PREV_TAG="$(docker images --format '{{.Repository}}:{{.Tag}}' \
    | grep '^circleica-app:' | grep -v ":latest$" \
    | sed 's/^circleica-app://' | sort | grep -v "^${CURRENT_TAG}$" \
    | tail -1 || true)"
  if [ -z "$PREV_TAG" ]; then
    echo "ERROR: 从 .deploy-state($CURRENT_TAG) 推不出更早的可用标签，回滚候选为空。" >&2
    echo "       可手动指定：./scripts/rollback.sh <tag>" >&2
    list_tags
    exit 1
  fi
  TARGET_TAG="$PREV_TAG"
fi

echo "==> 目标回滚标签: $TARGET_TAG"

# ── 校验镜像在本机存在（回滚不 build、不 pull） ─────────────────
# app/migrate/ingest 都用同一 IMAGE_TAG，缺任何一个都会在 up -d 时
# 被 compose 静默重新 build——那不是回滚，是用当前 git HEAD 造新镜像。
for svc in app migrate ingest; do
  if ! docker image inspect "circleica-${svc}:${TARGET_TAG}" >/dev/null 2>&1; then
    echo "ERROR: 本机没有 circleica-${svc}:${TARGET_TAG}。" >&2
    echo "       不可变标签是本机构建产物；若该机器从未构建过此版本，" >&2
    echo "       只能在原构建机上回滚，或先 git checkout 对应 commit 重新构建。" >&2
    list_tags
    exit 1
  fi
done

echo "==> 当前部署记录（.deploy-state）："
grep -E '^(DEPLOY_AT|CURRENT_TAG|COMMIT|BRANCH)=' "$STATE_FILE" 2>/dev/null || true
echo ""

echo "──────────────────────────────────────────────"
echo "⚠️  数据库迁移决策点（回滚前必读）："
echo "   1) 本次部署是否跑过新迁移？"
echo "      git log --oneline -1 \$(grep '^COMMIT=' $STATE_FILE | cut -d= -f2 | head -1)   # 新"
echo "      git diff <旧commit> <新commit> -- prisma/migrations"
echo "   2a) 无新迁移 → 直接回滚镜像即可。"
echo "   2b) 仅新增结构（新表/列/索引）→ 可直接回滚，旧代码兼容新结构。"
echo "   2c) 删改了旧结构 → 必须先 down-migration 或 restore-from-backup，"
echo "      否则旧代码连不上库（缺列/缺表）。拿不准按 2c。"
echo "──────────────────────────────────────────────"
echo ""
read -r -p "确认已按上述决策点检查数据库影响，回滚到 $TARGET_TAG？(yes/no) " ANS
if [ "$ANS" != "yes" ]; then
  echo "已取消，未做任何变更。"
  exit 0
fi

echo "==> 用旧标签重新部署（IMAGE_TAG=$TARGET_TAG，不重新 build）"
IMAGE_TAG="$TARGET_TAG" $COMPOSE up -d

echo "==> 等待健康检查通过"
HEALTH_URL="http://localhost:3000/api/health"
for i in $(seq 1 40); do
  if curl -fs "$HEALTH_URL" >/dev/null 2>&1; then
    echo "    /api/health -> 200 OK（第 ${i} 次探测）"
    break
  fi
  if [ "$i" -eq 40 ]; then
    echo "ERROR: 40 次探测仍未就绪，请 docker compose logs app 排查" >&2
    exit 1
  fi
  sleep 5
done

echo ""
echo "✅ 回滚完成：app/migrate/ingest 现运行 $TARGET_TAG"
echo "   .deploy-state 仍是部署时的记录（历史回滚请用 --list + 显式标签）。"
echo "   建议复验：应用启动、数据库访问、登录/核心业务、游戏资源、R2、Redis、健康检查。"

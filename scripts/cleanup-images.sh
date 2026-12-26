#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
# Circleica 镜像清理脚本（保留回滚候选）
# ═══════════════════════════════════════════════════════════════════
#
# 背景：deploy.sh 不再清理任何镜像——旧镜像就是回滚候选。
#       磁盘紧张时用这个脚本手动回收，默认保留最近 5 个不可变标签。
#
# 用法：
#   ./scripts/cleanup-images.sh            # 保留 circleica-* 最近 5 个标签
#   ./scripts/cleanup-images.sh 3          # 保留最近 3 个
#   ./scripts/cleanup-images.sh --dry-run  # 只列出将要删除的镜像，不删
#
# 安全边界（只做前两件事，绝不做第三件）：
#   1) 只动 circleica-app / circleica-migrate / circleica-ingest 的
#      不可变标签（<UTC时间戳>-<git短SHA> 格式）。
#   2) 保留最近 KEEP 个标签 + latest 便利标签 + 正在运行的镜像。
#   3) 绝不执行 docker image prune / prune -a（那会清掉所有回滚候选），
#      也绝不动 postgres:17-alpine 等基础镜像。
#
# 回滚候选被删的后果：本机无法回滚到该版本，只能用 git checkout
# 重新构建（耗时且可能已不可复现）。因此 KEEP 默认 5，宁多勿少。

set -euo pipefail

KEEP="${1:-5}"
DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  KEEP=5
  DRY_RUN=1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! [[ "$KEEP" =~ ^[0-9]+$ ]] || [ "$KEEP" -lt 1 ]; then
  echo "ERROR: KEEP 必须是 >=1 的整数" >&2
  exit 1
fi

echo "==> 保留最近 $KEEP 个 circleica-* 不可变标签（+ latest + 运行中镜像）"

for svc in app migrate ingest; do
  repo="circleica-${svc}"
  # 时间序：标签即 UTC 时间戳，字典序=时间序；latest 单列保留
  all_tags="$(docker images --format '{{.Tag}}' "${repo}" 2>/dev/null \
    | grep -v '^latest$' | sort || true)"

  keep_list="$(echo "$all_tags" | tail -n "$KEEP")"
  delete_list="$(comm -23 <(echo "$all_tags") <(echo "$keep_list"))"

  # 运行中容器所用镜像按 Image ID 保护（遍历容器 inspect，不依赖模板字段名）
  running_ids=""
  for cid in $(docker ps --filter "ancestor=${repo}" \
    --format '{{.ID}}' 2>/dev/null || true); do
    iid="$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true)"
    [ -n "$iid" ] && running_ids="${running_ids}${iid}
"
  done

  if [ -z "$delete_list" ]; then
    echo "  $repo: 无可删标签"
    continue
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "  $repo [dry-run] 将删除: $(echo "$delete_list" | tr '\n' ' ')"
    continue
  fi

  echo "  $repo: 删除 $(echo "$delete_list" | wc -l) 个旧标签"
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    img_id="$(docker image inspect "${repo}:${tag}" --format '{{.Id}}' 2>/dev/null || true)"
    if echo "$running_ids" | grep -qF "$img_id"; then
      echo "    - ${repo}:${tag} SKIP（运行中容器仍在用）"
      continue
    fi
    echo "    - ${repo}:${tag}"
    docker rmi "${repo}:${tag}" >/dev/null 2>&1 \
      || echo "    WARNING: ${repo}:${tag} 删除失败（可能被依赖，仍保留）" >&2
  done <<< "$delete_list"
done

echo "==> 完成。postgres:17-alpine 等基础镜像及其它镜像不受影响。"
echo "    仍无法回滚的版本已删除；回滚候选见 docker images | grep circleica-"

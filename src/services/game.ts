/**
 * 游戏 Service — 游戏相关业务逻辑
 */

import { gameRepo } from "@/repositories/game"
import { notificationRepo } from "@/repositories/user"
import { NotFoundError, ValidationError, ForbiddenError } from "@/lib/errors"
import { prisma } from "@/lib/prisma"
import { gameResourceCreateSchema } from "@/lib/validations"
import { checkAchievements } from "@/lib/achievements"
import { resolveGameCuid } from "@/lib/serial-id"
import { invalidateHomeStats } from "@/lib/home-stats"
import type { Prisma, UserRole } from "@/generated/prisma/client"
import { hasRole } from "@/lib/permissions"

export const gameService = {
  getPaginated(page: number, limit: number, filters?: { q?: string; sort?: string; tag?: string }) {
    return gameRepo.findPaginated(page, Math.min(limit, 50), filters)
  },

  async getById(id: string) {
    const game = await gameRepo.findById(id)
    if (!game) throw new NotFoundError("游戏")
    return game
  },

  async getBySerialId(serialId: number) {
    const game = await gameRepo.findBySerialId(serialId)
    if (!game) throw new NotFoundError("游戏")
    return game
  },

  getRandom(limit = 5) { return gameRepo.findRandom(limit) },

  /**
   * 游戏详情页动态：按游戏聚合。
   * 第一条 = 游戏发布（取 game.createdAt + 发布者）；
   * 后续 = 该游戏下所有资源的添加 / 编辑（updatedAt>createdAt 判为编辑）。
   * 按时间倒序，纯读、无需鉴权。
   */
  async getGameActivities(gameId: string, opts: { limit?: number } = {}) {
    const limit = Math.min(opts.limit ?? 30, 80)
    const game = await prisma.game.findUnique({
      where: { id: gameId },
      select: {
        id: true,
        serialId: true,
        title: true,
        coverImage: true,
        description: true,
        createdAt: true,
        publisherId: true,
        publisher: { select: { id: true, username: true, avatar: true } },
      },
    })
    if (!game) throw new NotFoundError("游戏")
    const resources = await prisma.gameResource.findMany({
      where: { gameId },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: {
        id: true,
        resourceName: true,
        createdAt: true,
        updatedAt: true,
        user: { select: { id: true, username: true, avatar: true } },
      },
    })

    const items: Array<{
      id: string
      kind: "game_published" | "resource_added" | "resource_edited"
      title: string
      description?: string
      href?: string
      coverImage?: string
      createdAt: string
    }> = []

    // 1) 发布游戏（如有发布者）
    if (game.publisherId && game.publisher) {
      items.push({
        id: `game-${game.id}`,
        kind: "game_published",
        title: `${game.publisher.username || "管理员"} 发布了《${game.title}》`,
        description: game.description ? game.description.slice(0, 60) : undefined,
        href: `/games/${game.serialId}`,
        coverImage: game.coverImage || undefined,
        createdAt: game.createdAt.toISOString(),
      })
    }

    // 2) 资源添加 / 编辑
    for (const r of resources) {
      const edited = r.updatedAt > r.createdAt
      const actor = r.user?.username || "用户"
      items.push({
        id: `res-${r.id}`,
        kind: edited ? "resource_edited" : "resource_added",
        title: `${actor} ${edited ? "编辑了" : "添加了"}资源`,
        description: r.resourceName || undefined,
        href: `/games/${game.serialId}?tab=resources`,
        coverImage: game.coverImage || undefined,
        createdAt: (r.updatedAt > r.createdAt ? r.updatedAt : r.createdAt).toISOString(),
      })
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    return { items: items.slice(0, limit) }
  },

  incrementView(id: string) { return gameRepo.incrementViewCount(id) },

  batchIncrementView(ids: string[]) {
    if (!ids.length) return
    return gameRepo.batchIncrementViewCount(ids.slice(0, 50))
  },

  // ── 收藏 ────────────────────────────

  async toggleFavorite(userId: string, gameId: string, collectionId?: string) {
    const game = await gameRepo.findById(gameId)
    if (!game) throw new NotFoundError("游戏")
    try {
      const favorited = await gameRepo.toggleFavorite(userId, gameId, collectionId)
      if (favorited) checkAchievements(userId).catch(() => {})
      return { favorited }
    } catch (e: unknown) {
      // 并发双触发可能导致唯一约束(P2002)/未找到(P2025)冲突：交互式事务回滚后
      // 状态已落在正确终态，按真实收藏状态返回，避免给第二次并发请求抛错。
      const code = (e as { code?: string })?.code
      if (code === "P2002" || code === "P2025") {
        const stillFav = await gameRepo.isFavorited(userId, gameId)
        return { favorited: !!stillFav }
      }
      throw e
    }
  },

  // ── 评分 ────────────────────────────

  async setRating(userId: string, gameId: string, score: number) {
    if (!Number.isInteger(score) || score < 1 || score > 5) throw new ValidationError("评分必须是 1-5 的整数")
    await gameRepo.setRating(userId, gameId, score)
    return gameRepo.getRatingStats(gameId)
  },

  getRating(userId: string, gameId: string) {
    return gameRepo.getRating(userId, gameId)
  },

  getRatingStats(gameId: string) {
    return gameRepo.getRatingStats(gameId)
  },

  // ── 评论 ────────────────────────────

  getComments(gameId: string, page: number, limit: number) {
    return gameRepo.findComments(gameId, page, Math.min(limit, 50))
  },

  async createComment(userId: string, gameId: string, content: string, imageUrl?: string, parentId?: string) {
    if (!content?.trim() && !imageUrl) throw new ValidationError("评论内容不能为空")
    if (content && content.length > 2000) throw new ValidationError("评论最多 2000 个字符")
    // gameId 也可能是 serialId（/api/games/41/comments）：先解析成 cuid。
    // 解析不到直接 404「游戏不存在」——不让外键失败(P2003)被翻译成 409「还被别的地方引用着」。
    const gameCuid = await resolveGameCuid(gameId)
    if (!gameCuid) throw new NotFoundError("游戏")
    const comment = await gameRepo.createComment(userId, gameCuid, content?.trim() || "", imageUrl, parentId)
    checkAchievements(userId).catch(() => {})
    // 首页动态卡「本周评论」依赖 Comment.createdAt：写后失效统计缓存（顶部导航 router.refresh 已联动）
    invalidateHomeStats().catch(() => {})
    // 通知游戏发布者（新评论）
    prisma.game
      .findUnique({ where: { id: gameCuid }, select: { publisherId: true } })
      .then((game) => {
        if (game?.publisherId) {
          notificationRepo.create({
            userId: game.publisherId,
            actorId: userId,
            type: "game_comment_new",
            targetType: "game",
            targetId: gameCuid,
          }).catch(() => {})
        }
      })
      .catch(() => {})
    return comment
  },

  // ── 举报 ────────────────────────────

  report(userId: string, gameId: string, ip: string, reason?: string) {
    return gameRepo.report(userId, gameId, ip, reason || "")
  },

  // ── 资源 ────────────────────────────

  async getResources(gameId: string) {
    const rows = await gameRepo.findResources(gameId)
    return rows.map(withFlatUser)
  },

  async createResource(gameId: string, userId: string, raw: Record<string, unknown>) {
    // Zod 验证
    const parsed = gameResourceCreateSchema.parse(raw)

    const resource = await gameRepo.createResource({
      gameId, userId,
      resourceName: parsed.resourceName ?? "",
      resourceNote: parsed.resourceNote ?? "",
      platform: JSON.stringify(parsed.platform ?? []),
      language: JSON.stringify(parsed.language ?? []),
      runType: JSON.stringify(parsed.runType ?? []),
      resourceContent: JSON.stringify(parsed.resourceContent ?? []),
      entries: {
        create: parsed.entries.map((e) => ({
          url: e.url,
          extractCode: e.extractCode ?? "",
          decompressCode: e.decompressCode ?? "",
          fileSize: e.fileSize ?? "",
        })),
      },
    })
    // 首页动态卡「资源总数」依赖 GameResource 行数：写后失效统计缓存
    invalidateHomeStats().catch(() => {})
    return withFlatUser(resource)
  },

  async deleteResource(resourceId: string, userId: string, role: string) {
    const resource = await prisma.gameResource.findUnique({
      where: { id: resourceId },
      select: { userId: true },
    })
    if (!resource) throw new NotFoundError("资源")
    if (resource.userId !== userId && !hasRole(role as UserRole, "ADMIN")) {
      throw new ForbiddenError("只能删除自己上传的资源")
    }
    return gameRepo.deleteResource(resourceId)
  },

  reportResource(userId: string, resourceId: string) {
    return gameRepo.reportResource(userId, resourceId)
  },

  async updateResource(resourceId: string, userId: string, role: string, raw: Record<string, unknown>) {
    const resource = await prisma.gameResource.findUnique({
      where: { id: resourceId },
      select: { userId: true },
    })
    if (!resource) throw new NotFoundError("资源")
    if (resource.userId !== userId && !hasRole(role as UserRole, "ADMIN")) {
      throw new ForbiddenError("只能编辑自己上传的资源")
    }
    const parsed = gameResourceCreateSchema.partial().parse(raw)
    const updateData: Record<string, unknown> = {}
    if (parsed.resourceName !== undefined) updateData.resourceName = parsed.resourceName
    if (parsed.resourceNote !== undefined) updateData.resourceNote = parsed.resourceNote
    if (parsed.platform !== undefined) updateData.platform = JSON.stringify(parsed.platform)
    if (parsed.language !== undefined) updateData.language = JSON.stringify(parsed.language)
    if (parsed.runType !== undefined) updateData.runType = JSON.stringify(parsed.runType)
    if (parsed.resourceContent !== undefined) updateData.resourceContent = JSON.stringify(parsed.resourceContent)

    // entries 替换必须原子化：先删后建若 update 中途失败会导致资源条目丢失。
    // 使用交互式事务（$transaction 回调内 tx 是真实事务 client，非代理，无 PrismaPromise 还原问题）。
    const updated = await prisma.$transaction(async (tx) => {
      if (parsed.entries) {
        await tx.gameResourceEntry.deleteMany({ where: { resourceId } })
        updateData.entries = {
          create: parsed.entries.map((e) => ({
            url: e.url,
            extractCode: e.extractCode ?? "",
            decompressCode: e.decompressCode ?? "",
            fileSize: e.fileSize ?? "",
          })),
        }
      }
      return tx.gameResource.update({
        where: { id: resourceId },
        data: updateData as Prisma.GameResourceUpdateInput,
        include: { entries: true, user: { select: { id: true, username: true, avatar: true } } },
      })
    })
    // 与 findResources/createResource 保持一致：标签字段反序列化为数组
    const parseArr = (v: unknown): string[] => {
      if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string")
      if (typeof v !== "string" || v.trim() === "") return []
      try { const p: unknown = JSON.parse(v); return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [] }
      catch { return [] }
    }
    return withFlatUser({
      ...updated,
      platform: parseArr(updated.platform),
      language: parseArr(updated.language),
      runType: parseArr(updated.runType),
      resourceContent: parseArr(updated.resourceContent),
    })
  },
}

/**
 * 资源出口统一形状。
 *
 * repo 返回的是嵌套的 user: { id, username, avatar }，而前端读的是平铺的
 * username / userAvatar（SubmittedResource 就是这个形状）—— 不展平的话前台
 * 只能永远拿到 undefined。这里在 service 出口展平，前端读取方式保持不变。
 */
function withFlatUser<T extends { user?: { username?: string | null; avatar?: string | null } | null }>(resource: T) {
  const { user, ...rest } = resource
  return { ...rest, username: user?.username ?? "", userAvatar: user?.avatar ?? null }
}

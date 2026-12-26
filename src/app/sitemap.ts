import { prisma } from "@/lib/prisma"
import { MetadataRoute } from "next"
import {
  SHARD_SIZE,
  parseShardId,
  shardIdsForTotal,
  shardOffset,
  shardSlice,
} from "@/lib/sitemap-shards"
import { requireSiteBaseUrl } from "@/lib/site-url"

const BASE = requireSiteBaseUrl()

/**
 * Sitemap 静态分片（审计 P0）：
 * - 单份 sitemap 会逼近/超过 Google 50000 URL 上限（games 50000+ / works ~20928 无上限 /
 *   atlas 详情页叠加），旧实现 catch 吞错后静默缩回 staticPages——失败无声、内容缩水。
 * - 现按 generateSitemaps 分片：static（静态页）/ games-N / works-N / atlas-N，
 *   每片 ≤ SHARD_SIZE(20000)，远低 50000 硬上限；分片 id 见 sitemapIndex 路由。
 * - 任何数据查询失败：记 error 日志（带分片上下文）后**重新抛出**，由 Next 以 500 呈现——
 *   不再静默降级；生成期（build）失败会让构建大声炸响，运维立即可见。
 */

const staticPages: MetadataRoute.Sitemap = [
  { url: BASE, lastModified: new Date(), changeFrequency: "daily", priority: 1 },
  { url: `${BASE}/games`, lastModified: new Date(), changeFrequency: "daily", priority: 0.9 },
  { url: `${BASE}/search`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.8 },
  { url: `${BASE}/forum`, lastModified: new Date(), changeFrequency: "daily", priority: 0.7 },
  { url: `${BASE}/credits/tag`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
  { url: `${BASE}/credits/collection`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
  { url: `${BASE}/credits/studio`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
  { url: `${BASE}/credits/creator`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.3 },
  { url: `${BASE}/about`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.3 },
  { url: `${BASE}/rules`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.3 },
  { url: `${BASE}/contact`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.3 },
  { url: `${BASE}/credits`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.2 },
  // Galvelica 资料库子站
  { url: `${BASE}/galvelica`, lastModified: new Date(), changeFrequency: "daily", priority: 0.8 },
  { url: `${BASE}/galvelica/works`, lastModified: new Date(), changeFrequency: "daily", priority: 0.7 },
  { url: `${BASE}/galvelica/tags`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
  { url: `${BASE}/galvelica/years`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
  { url: `${BASE}/galvelica/studios`, lastModified: new Date(), changeFrequency: "weekly", priority: 0.5 },
]

/** 查询计数（generateSitemaps 与 index 路由共用同源数据） */
async function countEntries(): Promise<{
  games: number
  works: number
  studios: number
  creators: number
  tags: number
  collections: number
}> {
  try {
    const [games, works, studios, creators, tags, collections] = await Promise.all([
      prisma.game.count({ where: { isPublished: true } }),
      prisma.work.count({ where: { isCommercial: false } }),
      prisma.studio.count(),
      prisma.creator.count(),
      prisma.tag.count(),
      prisma.curatedCollection.count({ where: { published: true } }),
    ])
    return { games, works, studios, creators, tags, collections }
  } catch (err) {
    console.error("[sitemap] 计数查询失败（generateSitemaps/index 依赖它）:", err)
    throw err
  }
}

/**
 * NSFW 一致性决策（审计要求记录）：
 * 主站 nsfw-mode.ts 的登录要求只作用于**列表/封面过滤切换**（未登录一律 sfw，防 cookie 绕过），
 * 游戏/作品详情页本身公开可访问、无登录门槛（NSFW 仅是封面分级与徽章标记）。
 * 故分片 sitemap 保留 NSFW 条目与登录策略一致：URL 均公开可抓取；
 * 抓取端看到的封面分级由页面按匿名 sfw 模式渲染，不泄漏露骨内容。
 * 若未来详情页加登录门槛，须同步从此查询剔除 isNsfw 条目。
 */
const GAME_NSFW_FILTER = {} as const // 明示：不过滤 isNsfw（决策见上注释）

/** 分片 id 列表（与 sitemap-index.xml 路由共用同源） */
async function computeShardIds(): Promise<string[]> {
  const c = await countEntries()
  const shards: string[] = ["static-0"]
  shards.push(...shardIdsForTotal("games", c.games))
  shards.push(...shardIdsForTotal("works", c.works))
  // 四个详情实体（制作组/创作者/标签/精选合集）按 studios→creators→tags→collections
  // 顺序合并为一个序列分片
  shards.push(...shardIdsForTotal("atlas", c.studios + c.creators + c.tags + c.collections))
  return shards
}

export async function generateSitemaps() {
  return (await computeShardIds()).map((id) => ({ id }))
}

export default async function sitemap(props: {
  id: Promise<string>
}): Promise<MetadataRoute.Sitemap> {
  const rawId = await props.id
  const shard = parseShardId(rawId)
  if (!shard) {
    // 未知分片 id：404 而非假冒空 sitemap（静默缩水即审计所指问题）
    throw new Error(`[sitemap] 未知分片 id: ${rawId}`)
  }

  if (shard.prefix === "static") {
    return staticPages
  }

  try {
    if (shard.prefix === "games") {
      const games = await prisma.game.findMany({
        where: { isPublished: true, ...GAME_NSFW_FILTER },
        select: { serialId: true, updatedAt: true },
        orderBy: [{ updatedAt: "desc" }, { serialId: "asc" }],
        skip: shardOffset(shard.index),
        take: SHARD_SIZE,
      })
      return games.map((g) => ({
        url: `${BASE}/games/${g.serialId}`,
        lastModified: g.updatedAt,
        changeFrequency: "weekly" as const,
        priority: 0.9,
      }))
    }

    if (shard.prefix === "works") {
      const works = await prisma.work.findMany({
        where: { isCommercial: false },
        select: { slug: true, updatedAt: true },
        orderBy: [{ updatedAt: "desc" }, { slug: "asc" }],
        skip: shardOffset(shard.index),
        take: SHARD_SIZE,
      })
      return works.map((w) => ({
        url: `${BASE}/galvelica/works/${w.slug}`,
        lastModified: w.updatedAt,
        changeFrequency: "weekly" as const,
        priority: 0.5,
      }))
    }

    // atlas：制作组 / 创作者 / 标签 / 精选合集详情页 slug 稳定。
    // 稳定全序：studios → creators → tags → collections（分隔边界可预测、便于 dump 核对）。
    const [studios, creators, tags, collections] = await Promise.all([
      prisma.studio.findMany({ select: { slug: true } }),
      prisma.creator.findMany({ select: { slug: true } }),
      prisma.tag.findMany({ select: { slug: true } }),
      prisma.curatedCollection.findMany({ where: { published: true }, select: { slug: true } }),
    ])
    const slugPages: MetadataRoute.Sitemap = [
      ...toSlugPages("/credits/studio", studios),
      ...toSlugPages("/credits/creator", creators),
      ...toSlugPages("/credits/tag", tags),
      ...toSlugPages("/credits/collection", collections),
    ]
    return shardSlice(slugPages, shard.index)
  } catch (err) {
    console.error(`[sitemap] 分片 ${rawId} 数据查询失败:`, err)
    throw err
  }
}

function toSlugPages(
  prefix: string,
  items: { slug: string }[],
): MetadataRoute.Sitemap {
  const now = new Date()
  return items.map((i) => ({
    url: `${BASE}${prefix}/${i.slug}`,
    lastModified: now,
    changeFrequency: "weekly" as const,
    priority: 0.5,
  }))
}

/** 供 sitemap-index.xml 路由引用：分片 id 列表（与 generateSitemaps 同源） */
export async function sitemapShardIds(): Promise<string[]> {
  return computeShardIds()
}

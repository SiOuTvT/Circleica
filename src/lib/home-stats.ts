/**
 * 首页品牌区统计缓存工具
 *
 * 首页「个游戏 / 本周新增 / 今日签到」等统计在 (home)/page.tsx 中带 5 分钟缓存渲染。
 * 当发生会改变这些数字的写操作（签到、发布游戏等）时，调用 invalidateHomeStats()
 * 主动失效缓存，配合客户端 router.refresh() 即可让品牌区即时反映最新数据，
 * 避免用户「签到了但数字不变、必须手动硬刷新」的体验缺陷。
 */

import { cached, cache, cacheKey } from "./redis"
import { toShanghaiDate } from "./date"
import { prisma } from "./prisma"
import type { MainNsfwMode } from "./nsfw-mode"

/** 首页统计缓存 key（按 Asia/Shanghai 日期 + NSFW 模式区分，与首页渲染保持一致） */
export function homeStatsCacheKey(mode: MainNsfwMode, date: Date = new Date()): string {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return cacheKey("homepage:stats", toShanghaiDate(d), mode)
}

/** 统计缓存 TTL：60s，与首页 revalidate=60 及游戏网格缓存保持同一档 */
const HOMEPAGE_STATS_TTL = 60

/** 轮播卡单个指标：key 供指示器点定位，label/value 展示 */
export interface RotatingStat {
  key: string
  label: string
  value: number | string
}

export interface HomeStats {
  /** 相邻静态卡：游戏总数 / 累计签到（沿用既有展示） */
  stats: Array<{ label: string; value: number | string }>
  /** 动态轮播卡指标（A 内容系列 + B 社区系列，按轮换顺序） */
  rotating: RotatingStat[]
}

/**
 * Asia/Shanghai 自然周（周一起始）零点。
 * 以 Shanghai 日字符串解析为 +08:00 定长时刻：Shanghai 00:00 = 前一日 16:00 UTC，
 * 故 getUTCDay() 恰等于「距周一的天数」，直接回退即可，全程不依赖宿主时区。
 */
export function shanghaiWeekStart(now: Date = new Date()): Date {
  const d = new Date(`${toShanghaiDate(now)}T00:00:00+08:00`)
  d.setUTCDate(d.getUTCDate() - d.getUTCDay())
  return d
}

/** Asia/Shanghai 今日零点（CheckIn.date 为 @db.Date，查询按此约定构造） */
function shanghaiToday(now: Date = new Date()): Date {
  return new Date(`${toShanghaiDate(now)}T00:00:00+08:00`)
}

/**
 * 首页统计（服务端读取，全部 count 级查询并行，单次回源）。
 *
 * 指标选型（均基于 schema 实际字段，不虚构）：
 * - A 内容系列：本周新增游戏（Game.isPublished + createdAt）、资源总数（GameResource 全量 count）
 *   —— 游戏总数由相邻静态卡展示，避免重复
 * - B 社区系列：今日签到（CheckIn.date=今日）、本周新用户（User.createdAt）、本周评论（Comment.createdAt）
 *
 * 单指标查询失败按 0 兜底：首页关键路径上统计卡永远渲染得出，不因一条 count 失败而整页报错。
 */
async function fetchHomeStats(now: Date): Promise<HomeStats> {
  const weekStart = shanghaiWeekStart(now)
  const today = shanghaiToday(now)
  const [gamesThisWeek, totalResources, checkinsToday, newUsersThisWeek, commentsThisWeek, totalGames, checkinAgg] =
    await Promise.all([
      prisma.game.count({ where: { isPublished: true, createdAt: { gte: weekStart } } }).catch(() => 0),
      prisma.gameResource.count().catch(() => 0),
      prisma.checkIn.count({ where: { date: today } }).catch(() => 0),
      prisma.user.count({ where: { createdAt: { gte: weekStart } } }).catch(() => 0),
      prisma.comment.count({ where: { createdAt: { gte: weekStart } } }).catch(() => 0),
      prisma.game.count({ where: { isPublished: true } }).catch(() => 0),
      prisma.checkIn.aggregate({ _sum: { marks: true } }).catch(() => null),
    ])
  const totalCheckinMarks = checkinAgg?._sum.marks ?? 0

  return {
    stats: [
      { label: "游戏总数", value: totalGames },
      { label: "累计签到", value: totalCheckinMarks },
    ],
    rotating: [
      { key: "games-week", label: "本周新增", value: gamesThisWeek },
      { key: "resources", label: "资源总数", value: totalResources },
      { key: "checkins-today", label: "今日签到", value: checkinsToday },
      { key: "users-week", label: "本周新用户", value: newUsersThisWeek },
      { key: "comments-week", label: "本周评论", value: commentsThisWeek },
    ],
  }
}

/** 读取首页统计（cache-aside + single-flight + TTL 抖动），key 含 NSFW 模式防跨用户污染 */
export async function getHomeStats(mode: MainNsfwMode, now: Date = new Date()): Promise<HomeStats> {
  return cached<HomeStats>(homeStatsCacheKey(mode, now), () => fetchHomeStats(now), HOMEPAGE_STATS_TTL)
}

/** 失效首页统计缓存（三种 NSFW 模式变体一并清除）。内部吞掉异常，绝不因缓存失败阻断主流程。 */
export async function invalidateHomeStats(): Promise<void> {
  await Promise.all(
    (["sfw", "nsfw", "all"] as MainNsfwMode[]).map((m) => cache.del(homeStatsCacheKey(m))),
  ).catch(() => {})
}

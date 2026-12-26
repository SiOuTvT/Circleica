/**
 * Sitemap 分片纯函数（可单测、无 DB 依赖）。
 *
 * 背景：单份 sitemap 接近/超过 Google 的 50000 URL 上限（games 50000+ +
 * works ~20928 无上限 + atlas 详情页），且旧实现失败时 catch 吞错静默缩水。
 * 现按 generateSitemaps 静态分片：static / games-N / works-N / atlas-N，
 * 每片 ≤ SHARD_SIZE（远低于 50000 硬上限）。
 */

/** Google 单份 sitemap 硬上限 */
export const SITEMAP_MAX_URLS = 50_000
/** 实际分片大小：留足余量，DB 计数增长也不会触碰上限 */
export const SHARD_SIZE = 20_000

/** 分片前缀：与 sitemap.ts / sitemap-index.xml 路由保持一致 */
export const SHARD_PREFIXES = ["static", "games", "works", "atlas"] as const
export type ShardPrefix = (typeof SHARD_PREFIXES)[number]

export interface ShardId {
  prefix: ShardPrefix
  index: number
}

/** 算出总数分几片：0 条 → 0 片；恰好整除 → 精确片数 */
export function shardCountForTotal(total: number, size: number = SHARD_SIZE): number {
  if (!Number.isFinite(total) || total < 0) return 0
  return Math.ceil(total / size)
}

/** 列出某前缀的全部分片 id（0 条 → 空数组） */
export function shardIdsForTotal(
  prefix: ShardPrefix,
  total: number,
  size: number = SHARD_SIZE,
): string[] {
  const count = shardCountForTotal(total, size)
  return Array.from({ length: count }, (_, i) => shardId(prefix, i))
}

/** 单个分片 id，如 "games-2" */
export function shardId(prefix: ShardPrefix, index: number): string {
  return `${prefix}-${index}`
}

/** 解析分片 id；非法输入返回 null（路由层据此 404，不静默当空片） */
export function parseShardId(id: string | null | undefined): ShardId | null {
  if (!id) return null
  const m = /^([a-z]+)-(\d+)$/.exec(id)
  if (!m) return null
  const prefix = (SHARD_PREFIXES as readonly string[]).includes(m[1])
    ? (m[1] as ShardPrefix)
    : null
  if (!prefix) return null
  const index = Number(m[2])
  if (!Number.isInteger(index) || index < 0) return null
  return { prefix, index }
}

/** 分片在有序全集中的偏移（配合 orderBy 稳定排序使用） */
export function shardOffset(index: number, size: number = SHARD_SIZE): number {
  return index * size
}

/** 分片切片：越界/负数安全，返回空数组 */
export function shardSlice<T>(items: T[], index: number, size: number = SHARD_SIZE): T[] {
  if (!Array.isArray(items) || index < 0) return []
  return items.slice(shardOffset(index, size), shardOffset(index, size) + size)
}

/** 分片 URL（Next 把 generateSitemaps 的 id 暴露在 /sitemap/<id>.xml） */
export function shardUrl(base: string, shard: ShardId | string): string {
  const id = typeof shard === "string" ? shard : shardId(shard.prefix, shard.index)
  const cleanBase = base.replace(/\/+$/, "")
  return `${cleanBase}/sitemap/${id}.xml`
}

/** sitemap index 文档列出的分片集合（id 字符串数组，供渲染器消费） */
export function sitemapIndexEntries(shards: string[]): { loc: string }[] {
  return shards.map((id) => ({ loc: id }))
}

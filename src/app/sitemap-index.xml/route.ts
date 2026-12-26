import { NextResponse } from "next/server"
import { sitemapShardIds } from "@/app/sitemap"
import { shardUrl } from "@/lib/sitemap-shards"

const BASE = process.env.NEXTAUTH_URL ?? "http://localhost:3000"

/**
 * Sitemap index（审计 P0 配套）：
 * generateSitemaps 后 Next 只提供 /sitemap/<id>.xml 分片，不自动生成 index，
 * 故本路由显式产出 sitemapindex 文档，robots.txt 指向它。
 * 分片清单与 generateSitemaps 同源（sitemapShardIds），任何失败大声抛出（500），
 * 不静默产出残缺索引。
 */
export async function GET() {
  let shards: string[]
  try {
    shards = await sitemapShardIds()
  } catch (err) {
    console.error("[sitemap-index] 分片清单查询失败:", err)
    throw err
  }

  const entries = shards
    .map((id) => `  <sitemap><loc>${shardUrl(BASE, id)}</loc></sitemap>`)
    .join("\n")

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</sitemapindex>
`
  return new NextResponse(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  })
}

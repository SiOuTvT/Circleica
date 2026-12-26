import { MetadataRoute } from "next"
import { requireSiteBaseUrl } from "@/lib/site-url"

export default function robots(): MetadataRoute.Robots {
  // 生产环境缺失基址时在此抛错（不静默回退 localhost），见 src/lib/site-url.ts
  const BASE = requireSiteBaseUrl()

  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/admin/", "/api/", "/login", "/register", "/forgot-password", "/reset-password", "/profile/edit", "/notifications"],
      },
    ],
    // 分片架构：指向 sitemapindex（列出 /sitemap/<id>.xml 各分片）
    sitemap: `${BASE}/sitemap-index.xml`,
  }
}
/**
 * site-url 解析器测试（审计 P0：SEO 基址加固）
 *
 * 覆盖：
 * - 生产环境基址缺失/非法 → 抛错（fail loudly，绝不静默产 localhost）
 * - 生产环境配置后 → sitemap/robots/canonical/JSON-LD 用的绝对地址正确
 * - 开发环境 → localhost 回退仍可用
 * - robots 产物（sitemap 绝对地址）
 */

import { parseSiteUrl, requireSiteBaseUrl, absoluteSiteUrl } from "@/lib/site-url"

const PROD: NodeJS.ProcessEnv = { NODE_ENV: "production" }
const DEV: NodeJS.ProcessEnv = { NODE_ENV: "development" }
const TEST: NodeJS.ProcessEnv = { NODE_ENV: "test" }

describe("parseSiteUrl", () => {
  it("解析合法 http(s) 地址并去掉尾斜杠", () => {
    expect(parseSiteUrl("https://example.com/")).toBe("https://example.com")
    expect(parseSiteUrl("  http://example.com  ")).toBe("http://example.com")
  })

  it("空值与非法值返回 null（不抛错）", () => {
    expect(parseSiteUrl(undefined)).toBeNull()
    expect(parseSiteUrl("")).toBeNull()
    expect(parseSiteUrl("   ")).toBeNull()
    expect(parseSiteUrl("not a url")).toBeNull()
    expect(parseSiteUrl("ftp://example.com")).toBeNull()
  })
})

describe("requireSiteBaseUrl — 生产环境", () => {
  it("生产环境缺失基址 → 抛错并提示要配置哪些变量", () => {
    expect(() => requireSiteBaseUrl(PROD, "production")).toThrow(/缺少站点基址/)
    expect(() => requireSiteBaseUrl(PROD, "production")).toThrow(/NEXTAUTH_URL/)
  })

  it("生产环境仅有非法值 → 抛错并在消息里带上原值", () => {
    expect(() => requireSiteBaseUrl({ ...PROD, NEXTAUTH_URL: "not a url" }, "production")).toThrow(
      /非法值：not a url/,
    )
  })

  it("生产环境 NEXTAUTH_URL 配置后 → 返回正确绝对基址", () => {
    expect(requireSiteBaseUrl({ ...PROD, NEXTAUTH_URL: "https://fangame.example.com" }, "production")).toBe(
      "https://fangame.example.com",
    )
  })

  it("NEXT_PUBLIC_SITE_URL 优先于 NEXTAUTH_URL，且 NEXT_PUBLIC_APP_URL 可兜底（CI build 用法）", () => {
    const env = {
      ...PROD,
      NEXT_PUBLIC_SITE_URL: "https://primary.example.com",
      NEXTAUTH_URL: "https://secondary.example.com",
    }
    expect(requireSiteBaseUrl(env, "production")).toBe("https://primary.example.com")

    const fallback = { ...PROD, NEXTAUTH_URL: "https://secondary.example.com", NEXT_PUBLIC_APP_URL: "https://ci.example.com" }
    expect(requireSiteBaseUrl(fallback, "production")).toBe("https://secondary.example.com")

    const onlyCi = { ...PROD, NEXT_PUBLIC_APP_URL: "https://ci.example.com" }
    expect(requireSiteBaseUrl(onlyCi, "production")).toBe("https://ci.example.com")
  })

  it("绝对地址拼接：canonical / JSON-LD / sitemap 条目用的 /games/123 形如 https://host/games/123", () => {
    const env = { ...PROD, NEXTAUTH_URL: "https://fangame.example.com" }
    expect(absoluteSiteUrl("/games/123", env, "production")).toBe("https://fangame.example.com/games/123")
    expect(absoluteSiteUrl("/", env, "production")).toBe("https://fangame.example.com")
    // 无前导斜杠也安全
    expect(absoluteSiteUrl("games/123", env, "production")).toBe("https://fangame.example.com/games/123")
  })
})

describe("requireSiteBaseUrl — 开发 / 测试环境", () => {
  it("开发环境缺失基址 → 回退 localhost:3000", () => {
    expect(requireSiteBaseUrl(DEV, "development")).toBe("http://localhost:3000")
    expect(requireSiteBaseUrl({ ...TEST }, "test")).toBe("http://localhost:3000")
  })

  it("开发环境配置了变量 → 用配置值而非回退", () => {
    expect(requireSiteBaseUrl({ ...DEV, NEXTAUTH_URL: "http://10.0.0.5:3000" }, "development")).toBe(
      "http://10.0.0.5:3000",
    )
  })
})

describe("robots 产物", () => {
  it("生产环境配置后 sitemap 指向绝对地址", async () => {
    Object.assign(process.env, { NODE_ENV: "production" })
    process.env.NEXTAUTH_URL = "https://fangame.example.com"
    delete process.env.NEXT_PUBLIC_SITE_URL
    delete process.env.NEXT_PUBLIC_APP_URL
    try {
      const robots = (await import("@/app/robots")).default
      const result = robots()
      // 分片架构（T05）：robots 指向 sitemapindex（列出 /sitemap/<id>.xml 各分片）
      expect(result.sitemap).toBe("https://fangame.example.com/sitemap-index.xml")
    } finally {
      delete process.env.NEXTAUTH_URL
      Object.assign(process.env, { NODE_ENV: "test" })
    }
  })

  it("生产环境缺失基址 → robots 导出即抛错（不产出 localhost sitemap）", async () => {
    Object.assign(process.env, { NODE_ENV: "production" })
    delete process.env.NEXTAUTH_URL
    delete process.env.NEXT_PUBLIC_SITE_URL
    delete process.env.NEXT_PUBLIC_APP_URL
    try {
      const robots = (await import("@/app/robots")).default
      expect(() => robots()).toThrow(/缺少站点基址/)
    } finally {
      Object.assign(process.env, { NODE_ENV: "test" })
    }
  })
})

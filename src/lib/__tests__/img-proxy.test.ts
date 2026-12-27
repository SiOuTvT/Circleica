/**
 * img-proxy 域名/内容类型/响应头纯逻辑
 */
import {
  STATIC_ALLOWED_HOSTS,
  ALLOWED_PROXY_CONTENT_TYPES,
  resolveR2Hosts,
  isAllowedHost,
  isAllowedProxyContentType,
  buildProxyResponseHeaders,
} from "@/lib/img-proxy"

describe("img-proxy 安全策略", () => {
  it("静态 CDN 白名单保持同步（vndb/utfs/eccdnx）", () => {
    expect(STATIC_ALLOWED_HOSTS).toContain("t.vndb.org")
    expect(STATIC_ALLOWED_HOSTS).toContain("utfs.io")
    expect(STATIC_ALLOWED_HOSTS).toContain("media.st.dl.eccdnx.com")
  })

  it("R2 主机按实例配置解析：R2_PUBLIC_URL / R2_ACCOUNT_ID / R2_ENDPOINT", () => {
    expect(resolveR2Hosts({})).toEqual(new Set())
    expect(resolveR2Hosts({ R2_PUBLIC_URL: "https://cdn.example.com" })).toEqual(
      new Set(["cdn.example.com"]),
    )
    expect(resolveR2Hosts({ R2_ACCOUNT_ID: "acc" })).toEqual(new Set(["acc.r2.dev"]))
    expect(resolveR2Hosts({ R2_ENDPOINT: "https://acc.r2.cloudflarestorage.com" })).toEqual(
      new Set(["acc.r2.cloudflarestorage.com"]),
    )
  })

  it("未配置 R2 时任意 *.r2.dev 不再被兜底放行（开放代理面关闭）", () => {
    expect(isAllowedHost("evil.r2.dev", new Set(STATIC_ALLOWED_HOSTS), new Set())).toBe(false)
    expect(isAllowedHost("victim.r2.dev")).toBe(false)
    // 显式配置的桶主机放行
    expect(isAllowedHost("cdn.example.com", new Set(STATIC_ALLOWED_HOSTS), new Set(["cdn.example.com"]))).toBe(
      true,
    )
  })

  it("非白名单域名一律拒绝（含大小写/前后空格）", () => {
    expect(isAllowedHost("example.com")).toBe(false)
    expect(isAllowedHost("EVIL.COM")).toBe(false)
    expect(isAllowedHost("sub.t.vndb.org")).toBe(false)
  })

  it("内容类型白名单：剥离参数后精确匹配；SVG 显式拒绝", () => {
    for (const mime of ALLOWED_PROXY_CONTENT_TYPES) {
      expect(isAllowedProxyContentType(mime)).toBe(true)
      expect(isAllowedProxyContentType(`${mime}; charset=utf-8`)).toBe(true)
    }
    // SVG 同源服务即存储型 XSS 面，必须拒绝
    expect(isAllowedProxyContentType("image/svg+xml")).toBe(false)
    expect(isAllowedProxyContentType("image/svg")).toBe(false)
    expect(isAllowedProxyContentType("text/html")).toBe(false)
    expect(isAllowedProxyContentType("application/octet-stream")).toBe(false)
    expect(isAllowedProxyContentType("")).toBe(false)
  })

  it("代理响应附 CSP sandbox + nosniff（纵深防御：即便类型判定被绕过脚本也无法执行）", () => {
    const headers = buildProxyResponseHeaders("image/png", "https://t.vndb.org")
    expect(headers["Content-Security-Policy"]).toBe("sandbox")
    expect(headers["X-Content-Type-Options"]).toBe("nosniff")
    expect(headers["Content-Type"]).toBe("image/png")
    expect(headers["Access-Control-Allow-Origin"]).toBe("*")
  })
})

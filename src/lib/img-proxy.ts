/**
 * 图片 CORS 代理的纯逻辑层（域名/内容类型/响应头判定）。
 *
 * 从 route.ts 抽出供单测覆盖：代理的安全策略（白名单、内容类型、CSP 沙箱）
 * 与网络 IO 分离，任何策略变更都能被测试直接验证。
 */

/**
 * 允许代理的图片域（除 R2 配置主机外均为静态 CDN，与 next.config remotePatterns / CSP img-src 保持同步）。
 * R2 桶主机不在此处硬编码：运行时从 R2_PUBLIC_URL 解析（见 resolveR2Hosts），
 * 杜绝「任意 *.r2.dev 子域均可代理」的开放代理面（任何 Cloudflare 客户都能注册自己的 r2.dev 桶）。
 */
export const STATIC_ALLOWED_HOSTS: readonly string[] = [
  "t.vndb.org",
  "static.vndb.org",
  "s.vndb.org",
  "utfs.io",
  "uploadthing.com",
  "shared.cdn.queniuqe.com",
  "media.st.dl.eccdnx.com",
]

/** 代理内容类型白名单：显式排除 SVG（SVG 可内嵌 <script>，同源服务即存储型 XSS 面）。 */
export const ALLOWED_PROXY_CONTENT_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]

export const MAX_PROXY_BYTES = 20 * 1024 * 1024 // 20MB
export const MAX_PROXY_REDIRECTS = 5
export const PROXY_FETCH_TIMEOUT_MS = 15_000

/**
 * 由 R2 环境变量解析允许代理的 R2 主机集合。
 * - R2_PUBLIC_URL（若走自定义域名）→ 其主机
 * - R2_ACCOUNT_ID → <accountId>.r2.dev（桶虚拟主机地址）
 * - R2_ENDPOINT（若为 https 虚拟主机风格）→ 其主机
 * 未配置 R2 时返回空集：代理不再兜底任意 *.r2.dev。
 */
export function resolveR2Hosts(env: Record<string, string | undefined>): Set<string> {
  const hosts = new Set<string>()
  const publicUrl = env.R2_PUBLIC_URL
  if (publicUrl) {
    try {
      hosts.add(new URL(publicUrl).hostname)
    } catch {
      // 非法 URL：忽略该项，不因配置错误整体放行
    }
  }
  const accountId = env.R2_ACCOUNT_ID
  if (accountId) hosts.add(`${accountId}.r2.dev`)
  const endpoint = env.R2_ENDPOINT
  if (endpoint) {
    try {
      const u = new URL(endpoint)
      // 仅接受 https 虚拟主机风格端点；路径风格/自定义协议不纳入白名单
      if (u.protocol === "https:" && !u.pathname.replace(/\/$/, "").includes("/")) {
        hosts.add(u.hostname)
      }
    } catch {
      // 非法端点：忽略
    }
  }
  return hosts
}

/**
 * 是否允许代理该主机。**每一跳（含重定向跳转目标）都必须通过**，
 * 否则「白名单域名 302 到内网/任意域」即可绕过。
 */
export function isAllowedHost(
  hostname: string,
  staticHosts: ReadonlySet<string> = new Set(STATIC_ALLOWED_HOSTS),
  r2Hosts: ReadonlySet<string> = new Set(),
): boolean {
  const h = hostname.toLowerCase()
  if (staticHosts.has(h)) return true
  if (r2Hosts.has(h)) return true
  return false
}

/** Content-Type 剥离参数后精确匹配白名单（SVG 显式拒绝）。 */
export function isAllowedProxyContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0].trim().toLowerCase()
  return ALLOWED_PROXY_CONTENT_TYPES.includes(mime)
}

/**
 * 代理响应的安全响应头。
 * - CSP sandbox：即使有内容类型判定疏漏，SVG/HTML 的脚本也无法执行（纵深防御）；
 * - nosniff：禁止浏览器 MIME 嗅探成 text/html 后当文档渲染。
 * - CORS *：html2canvas 跨域读取所需（业务需求，保留）。
 */
export function buildProxyResponseHeaders(contentType: string, source: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
    "Cache-Control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400",
    "X-Proxy-Source": source,
  }
}

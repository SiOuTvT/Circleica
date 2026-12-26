/**
 * 站点基址（SEO / 对外链接基址）统一解析
 *
 * 背景（审计 P0）：此前 sitemap / robots / canonical 的 metadataBase / JSON-LD 各自
 * `process.env.NEXTAUTH_URL ?? "http://localhost:3000"`，生产环境忘配变量时会静默
 * 产出指向 localhost 的 sitemap、robots、canonical、结构化数据 —— 部署后 SEO 被污染
 * 且无人察觉（代码不报错、日志不吭声）。
 *
 * 规则：
 * - 生产（NODE_ENV=production）：基址缺失或非法 → 抛错（fail loudly）。
 *   出现在 sitemap / robots / metadataBase / JSON-LD 首次被求值时，等效于
 *   启动/构建即失败，而不是静默把 localhost 写进每个页面。
 * - 开发 / 测试：缺失时回退 http://localhost:3000，仅本地开发体验，不进生产。
 *
 * 读取顺序：NEXT_PUBLIC_SITE_URL → NEXTAUTH_URL → NEXT_PUBLIC_APP_URL
 * （CI 的 build 作业以 NEXT_PUBLIC_APP_URL 注入本地基址，见 .github/workflows/ci.yml）。
 */

export const DEFAULT_DEV_BASE_URL = "http://localhost:3000"

/** 生产环境要求站点基址必须配置（CI build 以 NEXT_PUBLIC_APP_URL 提供） */
const PROD_ENV_KEYS = ["NEXT_PUBLIC_SITE_URL", "NEXTAUTH_URL", "NEXT_PUBLIC_APP_URL"] as const

/** 去尾斜杠、trim；无法解析为 http(s) URL 时返回 null */
export function parseSiteUrl(raw: string | undefined | null): string | null {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "")
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return trimmed
  } catch {
    return null
  }
}

function resolveFromEnv(env: NodeJS.ProcessEnv): string | null {
  for (const key of PROD_ENV_KEYS) {
    const value = parseSiteUrl(env[key])
    if (value) return value
  }
  return null
}

/**
 * 解析站点基址；生产环境缺失/非法时抛错。
 * @param env 测试注入用，缺省读 process.env
 * @param nodeEnv 测试注入用，缺省读 process.env.NODE_ENV
 */
export function requireSiteBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const base = resolveFromEnv(env)
  if (base) return base

  const configured = env.NEXTAUTH_URL?.trim() || env.NEXT_PUBLIC_SITE_URL?.trim()
  if (nodeEnv === "production") {
    throw new Error(
      `[site-url] 生产环境缺少站点基址：未配置 ${PROD_ENV_KEYS.join(" / ")}。` +
        `sitemap / robots / canonical / OpenGraph / JSON-LD 需要绝对地址，` +
        `缺失时会产出指向 localhost 的错误元数据而无人察觉。请在部署环境变量中设置站点绝对地址（如 https://example.com）。` +
        (configured ? `（检测到非法值：${configured}）` : ""),
    )
  }

  return DEFAULT_DEV_BASE_URL
}

/** 把站内路径拼成绝对 URL（生产环境基址缺失时同样抛错） */
export function absoluteSiteUrl(path: string, env?: NodeJS.ProcessEnv, nodeEnv?: string): string {
  const base = requireSiteBaseUrl(env, nodeEnv)
  if (path === "/" || path === "") return base
  return `${base}${path.startsWith("/") ? path : `/${path}`}`
}

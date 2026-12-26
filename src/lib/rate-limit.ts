/**
 * 速率限制器 - 支持 Redis（分布式）和内存（单实例）两种后端
 * 自动根据环境配置选择后端
 */

import { cache, isRedisAvailable } from "./redis"

interface RateLimitEntry {
  count: number
  resetTime: number
}

export interface RateLimitConfig {
  windowMs: number // 时间窗口（毫秒）
  maxRequests: number // 最大请求数
  message?: string // 超限时的错误消息
}

// ============ 内存后端 ============
// 用 globalThis 承载，避免 dev HMR / proxy 按请求重估模块时丢失计数
// （Next dev 下 proxy.ts 可能每请求重新求值，模块级 const 会被重置；globalThis 跨重估持久）。
// 生产环境为单实例长生命周期，globalThis 同样稳定；多实例部署应配置 Redis 走分布式限流。
const memoryStore: Map<string, RateLimitEntry> =
  (globalThis as unknown as { __circleica_rl_store?: Map<string, RateLimitEntry> })
    .__circleica_rl_store ??
  ((globalThis as unknown as { __circleica_rl_store?: Map<string, RateLimitEntry> })
    .__circleica_rl_store = new Map<string, RateLimitEntry>())
const MAX_STORE_SIZE = 10000

// 清理过期记录（每10分钟执行一次）
if (typeof setInterval !== "undefined") {
  setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of memoryStore.entries()) {
      if (entry.resetTime < now) {
        memoryStore.delete(key)
      }
    }
  }, 600000)
}

function memoryRateLimit(key: string, config: RateLimitConfig): {
  allowed: boolean
  remaining: number
  resetTime: number
} {
  const now = Date.now()
  const entry = memoryStore.get(key)

  if (!entry || entry.resetTime < now) {
    // 防止内存溢出
    if (memoryStore.size >= MAX_STORE_SIZE) {
      const oldestKey = memoryStore.keys().next().value
      if (oldestKey) memoryStore.delete(oldestKey)
    }
    memoryStore.set(key, { count: 1, resetTime: now + config.windowMs })
    return { allowed: true, remaining: config.maxRequests - 1, resetTime: now + config.windowMs }
  }

  if (entry.count >= config.maxRequests) {
    return { allowed: false, remaining: 0, resetTime: entry.resetTime }
  }

  entry.count++
  return { allowed: true, remaining: config.maxRequests - entry.count, resetTime: entry.resetTime }
}

// ============ Redis 后端 ============
async function redisRateLimit(key: string, config: RateLimitConfig): Promise<{
  allowed: boolean
  remaining: number
  resetTime: number
}> {
  const redisKey = `rl:${key}`
  const now = Date.now()
  const windowSec = Math.ceil(config.windowMs / 1000)

  try {
    // 使用原子 INCR 操作，避免竞态条件
    const newCount = await cache.incr(redisKey, windowSec)

    if (newCount > config.maxRequests) {
      return { allowed: false, remaining: 0, resetTime: now + config.windowMs }
    }

    return {
      allowed: true,
      remaining: Math.max(0, config.maxRequests - newCount),
      resetTime: now + config.windowMs,
    }
  } catch {
    // Redis 失败时降级到内存限流
    return memoryRateLimit(key, config)
  }
}

// ============ 统一接口 ============
export async function getRateLimit(key: string, config: RateLimitConfig): Promise<{
  allowed: boolean
  remaining: number
  resetTime: number
}> {
  if (isRedisAvailable()) {
    return redisRateLimit(key, config)
  }
  return memoryRateLimit(key, config)
}

/**
 * 获取客户端 IP 地址（用于限流键，不作永久存储）
 *
 * 安全前提：**这些头全部由客户端可写**，默认一律不信任。
 * 每个头只在其对应的「信任开关」显式置 1 时才采信 —— 部署拓扑决定信任谁，
 * 由部署方在 .env 里逐头声明，而不是靠优先级猜测。全部未开启时返回 "unknown"，
 * 限流层据此 fail-open（不误杀全体；部署方须配置开关或让边缘代理正确 reset 头）。
 *
 * 开关（部署在对应基础设施后面时才设置）：
 *  - TRUST_CF_CONNECTING_IP=1  挂在 Cloudflare 后面：`cf-connecting-ip` 由 CF 强制写入。
 *  - TRUST_X_REAL_IP=1        前置 nginx/HAProxy 等，且已配置 `set_real_ip_from`：
 *                             `x-real-ip` 由可信代理覆写。
 *  - TRUST_X_FORWARDED_FOR=1  前置代理会先 reset 再追加 `x-forwarded-for`
 *                             （如 nginx `proxy_set_header X-Forwarded-For $remote_addr;`）：
 *                             此时最右一段是可信代理追加的对端地址，取最右。
 *
 * 未配置任何开关却直接信任这些头，等于把限流键交给攻击者自填——
 * 登录(5/min)、注册(3/h) 等限流随之失效，暴力破解防护被绕过。
 */
export function getClientIP(req: Request | Headers): string {
  const get = (k: string) => (req instanceof Headers ? req.get(k) : req.headers.get(k))

  if (process.env.TRUST_CF_CONNECTING_IP === "1") {
    const cf = get("cf-connecting-ip")
    if (cf) return cf.trim()
  }

  if (process.env.TRUST_X_REAL_IP === "1") {
    const realIP = get("x-real-ip")
    if (realIP) return realIP.trim()
  }

  if (process.env.TRUST_X_FORWARDED_FOR === "1") {
    const forwarded = get("x-forwarded-for")
    if (forwarded) {
      // X-Forwarded-For: client, proxy1, proxy2 …… 最左可由客户端伪造；
      // 开关仅在「代理先 reset 再追加」的部署下可信，最右一段是紧邻的可信代理
      // 追加的、它实际看到的对端地址，故取最右。
      const segments = forwarded.split(",").map((s) => s.trim()).filter(Boolean)
      return segments[segments.length - 1] ?? "unknown"
    }
  }
  return "unknown"
}

// 预定义的速率限制配置
export const rateLimits = {
  /** API 通用限制：每分钟 60 次请求 */
  api: { windowMs: 60_000, maxRequests: 60, message: "请求过于频繁，请稍后再试" },
  /** 登录限制：每分钟 5 次尝试 */
  auth: { windowMs: 60_000, maxRequests: 5, message: "登录尝试次数过多，请 1 分钟后再试" },
  /** 注册限制：每小时 3 次 */
  register: { windowMs: 3_600_000, maxRequests: 3, message: "注册次数过多，请 1 小时后再试" },
  /** 初始化（setup）限制：每小时 5 次（初始化是低频一次性操作，同时防令牌爆破） */
  setup: { windowMs: 3_600_000, maxRequests: 5, message: "初始化操作过于频繁，请稍后再试" },
  /** 评论限制：每分钟 10 次 */
  comment: { windowMs: 60_000, maxRequests: 10, message: "评论发布过于频繁，请稍后再试" },
  /** 文件上传限制：每小时 20 次 */
  upload: { windowMs: 3_600_000, maxRequests: 20, message: "上传次数过多，请 1 小时后再试" },
  /** 搜索限制：每分钟 30 次 */
  search: { windowMs: 60_000, maxRequests: 30, message: "搜索过于频繁，请稍后再试" },
  /** 密码重置：每小时 3 次 */
  passwordReset: { windowMs: 3_600_000, maxRequests: 3, message: "密码重置请求过多，请 1 小时后再试" },
  /** 点赞限制：每分钟 30 次（登录用户，防通知骚扰） */
  like: { windowMs: 60_000, maxRequests: 30, message: "操作过于频繁，请稍后再试" },
  /** 关注限制：每分钟 20 次（登录用户，防关注通知骚扰） */
  follow: { windowMs: 60_000, maxRequests: 20, message: "关注操作过于频繁，请稍后再试" },
  /** 交互类写操作限制：每分钟 30 次（收藏切换/评分/播放状态/签到/收藏夹等登录用户中频写操作） */
  interact: { windowMs: 60_000, maxRequests: 30, message: "操作过于频繁，请稍后再试" },
  /** 举报限制：每分钟 10 次（登录用户，防灌水管理员队列） */
  report: { windowMs: 60_000, maxRequests: 10, message: "举报过于频繁，请稍后再试" },
  /** 公开资源下载计数接口：每分钟 60 次（防批量刷下载计数 / 探测 entry.url） */
  download: { windowMs: 60_000, maxRequests: 60, message: "下载请求过于频繁，请稍后再试" },
} as const

/**
 * 便捷的速率限制检查函数（用于 API 路由）
 * @example
 * ```ts
 * const result = await checkRateLimit(rateLimits.auth)
 * if (!result.success) {
 *   return NextResponse.json({ error: "请求过于频繁" }, { status: 429 })
 * }
 * ```
 */
export async function checkRateLimit(config: RateLimitConfig, keySuffix = ""): Promise<{
  success: boolean
  limit: number
  remaining: number
  reset: number
}> {
  const { headers } = await import("next/headers")
  const headersList = await headers()
  const ip = getClientIP(headersList)

  const key = `ip:${ip}${keySuffix ? `:${keySuffix}` : ""}`
  const result = await getRateLimit(key, config)

  return {
    success: result.allowed,
    limit: config.maxRequests,
    remaining: result.remaining,
    // Retry-After 需要的是「距现在的剩余秒数」(delta)，而非绝对 epoch 秒
    reset: Math.max(0, Math.ceil((result.resetTime - Date.now()) / 1000)),
  }
}
import crypto from "crypto"
import { prisma } from "./prisma"
import { ForbiddenError } from "./errors"

/**
 * SEC-G：setup 初始化接口的一次性令牌门禁。
 *
 * 背景：`/api/setup` 与 `/api/setup/upload` 此前无任何鉴权，且注册接口会把
 * 首个注册用户直接提升为 SUPER_ADMIN —— 任何抢先访问全新部署的人都能自封站长。
 *
 * 行为约定（有意选择更安全的分支）：
 * - SETUP_TOKEN 已配置：请求必须携带等值令牌（请求头 `x-setup-token`），
 *   比较使用常量时间算法（两侧先 SHA-256 摘要再 timingSafeEqual，避免长度/前缀侧信道）。
 * - SETUP_TOKEN 未配置：仅在「非生产环境 且 数据库尚无任何用户 且 请求来自 localhost」
 *   时放行。生产环境（NODE_ENV=production）下未配置令牌一律 403，无任何兜底 ——
 *   Host 与 X-Forwarded-For 均可被直接暴露的部署伪造，本机判定不可作为生产鉴权依据，
 *   否则空库裸奔可被远程抢注 SUPER_ADMIN。
 *
 * 本地判定基于 Host 头或 X-Forwarded-For 最右段（经可信代理覆写后的对端地址），
 * 任一命中回环地址即认为来自 localhost；两者皆缺失视为非本机（fail-closed）。
 * 注意这是弱证据，仅在非生产环境作为便利，不构成生产可信边界。
 */

export const SETUP_TOKEN_HEADER = "x-setup-token"

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function headerValue(req: Request | Headers, name: string): string | null {
  return req instanceof Headers ? req.get(name) : req.headers.get(name)
}

/**
 * 判断请求是否来自本机回环地址。
 * Host 头（去除端口）或代理转发的对端地址命中回环集合才算；
 * 两者皆缺失（无法证明来源）时一律视为非本机（fail-closed）。
 */
export function isLoopbackRequest(req: Request | Headers): boolean {
  const host = headerValue(req, "host")
  if (host) {
    const hostname = host.split(":")[0].replace(/^\[|\]$/g, "").toLowerCase()
    if (LOOPBACK_HOSTS.has(hostname)) return true
  }
  const forwarded = headerValue(req, "x-forwarded-for")
  if (forwarded) {
    const last = forwarded.split(",").pop()?.trim() ?? ""
    if (last && LOOPBACK_HOSTS.has(last.toLowerCase())) return true
  }
  return false
}

/** 常量时间字符串比较：先摘要成等长缓冲再 timingSafeEqual，长度不同也走完整比较。 */
function constantTimeEqual(a: string, b: string): boolean {
  const da = crypto.createHash("sha256").update(a).digest()
  const db = crypto.createHash("sha256").update(b).digest()
  return crypto.timingSafeEqual(da, db)
}

/**
 * setup 接口门禁：校验令牌（或「无用户 + localhost」兜底放行）。
 * 失败抛 ForbiddenError（403），由 withHandler 统一转响应。
 */
export async function assertSetupAuthorized(req: Request | Headers): Promise<void> {
  const configured = (process.env.SETUP_TOKEN ?? "").trim()

  if (configured) {
    const provided = headerValue(req, SETUP_TOKEN_HEADER) ?? ""
    if (!provided || !constantTimeEqual(provided, configured)) {
      throw new ForbiddenError("初始化令牌无效，请检查请求头 x-setup-token")
    }
    return
  }

  // 未配置 SETUP_TOKEN：生产环境无条件拒绝 —— localhost 判定可被伪造的头绕过，
  // 空库裸奔的 setup 接口绝不能对公网开放。
  if (process.env.NODE_ENV === "production") {
    throw new ForbiddenError("生产环境未配置初始化令牌（SETUP_TOKEN），禁止通过 setup 接口初始化")
  }

  // 非生产环境：允许「尚无任何用户 且 请求来自 localhost」的本地初始化（开发便利）。
  const userCount = await prisma.user.count()
  if (userCount > 0) {
    throw new ForbiddenError("站点已有用户，未配置初始化令牌时禁止初始化")
  }
  if (!isLoopbackRequest(req)) {
    throw new ForbiddenError("未配置初始化令牌（SETUP_TOKEN），仅允许从本机初始化站点")
  }
}

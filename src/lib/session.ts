/**
 * 会话令牌读取（验签单一入口）。
 *
 * 登录态判定必须验签：仅凭 cookie / `Authorization: Bearer` 头的「存在」不算登录——
 * 攻击者塞一个伪造的 cookie 或 Bearer 值即可绕过匿名限流 / 误认已登录。
 * 这里复用 next-auth 的 `getToken`（JWE 解密 + 密钥校验），不新造鉴权方案：
 *  - cookie：`circleica-session-token`（签发侧 auth.ts 同名，改名需两处同步）；
 *  - `Authorization: Bearer <token>`：getToken 同样从该头取令牌并验签。
 * 伪造 / 过期 / 损坏 / 密钥不匹配的令牌一律返回 null（= 匿名）。
 */
import { getToken } from "next-auth/jwt"

export const SESSION_COOKIE_NAME = "circleica-session-token"

export async function readSessionToken(req: Request): Promise<Record<string, unknown> | null> {
  try {
    // getToken 的 salt 默认取 cookieName（见 @auth/core/jwt 的 `salt = cookieName`），
    // 与签发侧保持同名，否则解密静默失败、恒返回 null。
    return (await getToken({
      req,
      secret: process.env.NEXTAUTH_SECRET,
      cookieName: SESSION_COOKIE_NAME,
    })) as Record<string, unknown> | null
  } catch {
    // 密钥缺失 / 解码异常：fail-closed 判匿名，绝不因校验异常放行。
    return null
  }
}

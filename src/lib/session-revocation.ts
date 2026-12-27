/**
 * 会话吊销判定（）——纯函数，供 auth.ts 的 jwt callback 与单测共用。
 *
 * 吊销语义（返回 true = 该会话必须失效，等价强制登出）：
 * - 服务端记录 banned → 立即吊销（含部署前签发的无版本号老令牌）；
 * - JWT 内固化 version 与服务端 tokenVersion 不一致 → 吊销（改密码 / 管理员重置密码后自增）；
 * - dbUser 拿不到（离线回退）→ fail-open：保持既有会话，不因校验异常把全站登出。
 */

export interface SessionRevocationInput {
  /** JWT 内签发时固化的 tokenVersion；undefined = 部署前老令牌 */
  tokenVersion?: number
  /** JWT 内签发时固化的 banned（正常签发恒 false） */
  tokenBanned?: boolean
  /** 服务端用户记录；null = 数据库不可达（离线回退） */
  dbUser: { banned: boolean; tokenVersion: number | null } | null
}

export function shouldRevokeSession(input: SessionRevocationInput): boolean {
  const { dbUser } = input
  if (!dbUser) return false // 离线：fail-open，保会话
  if (dbUser.banned) return true // 封禁：立即踢出（含老令牌）
  if (
    typeof input.tokenVersion === "number" &&
    typeof dbUser.tokenVersion === "number" &&
    input.tokenVersion !== dbUser.tokenVersion
  ) {
    return true // 密码变更后既有会话全部失效
  }
  return false
}

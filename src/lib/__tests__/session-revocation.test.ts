/**
 * 会话吊销判定（banned / tokenVersion）
 */
import { shouldRevokeSession } from "@/lib/session-revocation"

const ACTIVE_USER = { banned: false, tokenVersion: 1 }

describe("shouldRevokeSession", () => {
  it("服务端记录 banned → 立即吊销（含部署前无版本号的老令牌）", () => {
    expect(shouldRevokeSession({ tokenVersion: 1, dbUser: { banned: true, tokenVersion: 1 } })).toBe(true)
    expect(shouldRevokeSession({ dbUser: { banned: true, tokenVersion: null } })).toBe(true)
    expect(shouldRevokeSession({ tokenVersion: undefined, dbUser: { banned: true, tokenVersion: 1 } })).toBe(true)
  })

  it("版本一致 → 正常会话保留（普通用户 UX 无感）", () => {
    expect(shouldRevokeSession({ tokenVersion: 1, dbUser: ACTIVE_USER })).toBe(false)
    expect(shouldRevokeSession({ tokenVersion: 3, dbUser: { banned: false, tokenVersion: 3 } })).toBe(false)
  })

  it("服务端版本高于令牌版本 → 改密/重置后旧会话失效", () => {
    expect(shouldRevokeSession({ tokenVersion: 1, dbUser: { banned: false, tokenVersion: 2 } })).toBe(true)
    expect(shouldRevokeSession({ tokenVersion: 5, dbUser: { banned: false, tokenVersion: 6 } })).toBe(true)
  })

  it("数据库不可达（离线回退）→ fail-open，不把全站登出", () => {
    expect(shouldRevokeSession({ tokenVersion: 1, dbUser: null })).toBe(false)
    expect(shouldRevokeSession({ dbUser: null })).toBe(false)
  })

  it("服务端版本为 null（脏数据）时不误杀", () => {
    expect(shouldRevokeSession({ tokenVersion: 1, dbUser: { banned: false, tokenVersion: null } })).toBe(false)
  })
})


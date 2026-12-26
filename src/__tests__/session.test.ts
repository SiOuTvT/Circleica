/**
 * 会话验签测试（SEC-G T03：匿名判定必须验签）
 * @jest-environment node
 *
 * next-auth/jwt 是纯 ESM，CJS 的 Jest 无法直接加载，故 mock 之。
 * 测的是「我们的代码是否把伪造/无效凭证判为匿名」，而非 next-auth 自身实现。
 */
jest.mock("next-auth/jwt", () => ({
  getToken: jest.fn(),
}))

import { getToken } from "next-auth/jwt"
import { readSessionToken, SESSION_COOKIE_NAME } from "@/lib/session"

const mockedGetToken = getToken as jest.MockedFunction<typeof getToken>

function mkReq(cookie?: string, authz?: string): Request {
  return new Request("http://localhost/profile", {
    headers: {
      ...(cookie ? { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } : {}),
      ...(authz ? { authorization: authz } : {}),
    },
  })
}

describe("readSessionToken（验签判定登录态）", () => {
  beforeEach(() => {
    mockedGetToken.mockReset()
    delete process.env.NEXTAUTH_SECRET
  })

  it("伪造的 session cookie → getToken 被调用验签 → 判为匿名（null）", async () => {
    process.env.NEXTAUTH_SECRET = "test-secret"
    mockedGetToken.mockResolvedValue(null) // 伪造令牌解密失败，next-auth 返回 null
    const token = await readSessionToken(mkReq("garbage-token-value"))
    expect(token).toBeNull()
    // 关键断言：判定路径确实走了验签（cookie 名与签发侧一致）
    expect(mockedGetToken).toHaveBeenCalledWith(
      expect.objectContaining({
        cookieName: SESSION_COOKIE_NAME,
        secret: "test-secret",
      }),
    )
  })

  it("无 cookie 也无 Bearer 头 → getToken 零开销提前返回 null，判匿名", async () => {
    // next-auth 的 getToken 在无 cookie/Bearer 时于解密之前直接返回 null（无 crypto 开销），
    // 我们的判定同样落到匿名分支。
    mockedGetToken.mockResolvedValue(null)
    const token = await readSessionToken(mkReq())
    expect(token).toBeNull()
  })

  it("Bearer 头伪造值 → 同样走 getToken 验签，判匿名", async () => {
    process.env.NEXTAUTH_SECRET = "test-secret"
    mockedGetToken.mockResolvedValue(null)
    const token = await readSessionToken(mkReq(undefined, "Bearer forged-token"))
    expect(token).toBeNull()
    expect(mockedGetToken).toHaveBeenCalled()
  })

  it("验签通过的令牌 → 返回 payload（非匿名，登录用户不受匿名限流）", async () => {
    process.env.NEXTAUTH_SECRET = "test-secret"
    mockedGetToken.mockResolvedValue({ id: "u1", role: "USER" })
    const token = await readSessionToken(mkReq("valid-jwt"))
    expect(token).toEqual({ id: "u1", role: "USER" })
  })

  it("getToken 抛错（密钥缺失/解码异常）→ fail-closed 判匿名，不向上抛", async () => {
    mockedGetToken.mockRejectedValue(new Error("boom"))
    const token = await readSessionToken(mkReq("whatever"))
    expect(token).toBeNull()
  })
})

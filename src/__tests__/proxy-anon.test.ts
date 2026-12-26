/**
 * proxy 匿名限流集成测试（SEC-G T03）
 * @jest-environment node
 *
 * 核心回归：伪造的 session cookie / Bearer 头不再豁免匿名限流——
 * 匿名判定必须验签（readSessionToken 返回 null 即匿名），伪造凭证 = 匿名。
 */
jest.mock("@/lib/session", () => ({
  readSessionToken: jest.fn(),
}))
jest.mock("@/lib/rate-limit", () => ({
  getRateLimit: jest.fn(),
  getClientIP: jest.fn(() => "203.0.113.7"),
}))

import { NextRequest } from "next/server"
import { readSessionToken } from "@/lib/session"
import { getRateLimit } from "@/lib/rate-limit"
import { proxy } from "@/proxy"

const mockedReadSessionToken = readSessionToken as jest.MockedFunction<typeof readSessionToken>
const mockedGetRateLimit = getRateLimit as jest.MockedFunction<typeof getRateLimit>

function mkGet(cookie?: string, authz?: string): NextRequest {
  return new NextRequest("http://localhost/games", {
    headers: {
      ...(cookie ? { cookie: `circleica-session-token=${cookie}` } : {}),
      ...(authz ? { authorization: authz } : {}),
    },
  })
}

describe("proxy 匿名限流（验签判定）", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedGetRateLimit.mockResolvedValue({ allowed: true, remaining: 499, resetTime: Date.now() + 60_000 })
  })

  it("伪造 cookie → 验签失败判匿名 → 按匿名限流（key 含 anon-page）", async () => {
    mockedReadSessionToken.mockResolvedValue(null)
    const res = await proxy(mkGet("forged"))
    expect(res.status).toBe(200)
    expect(mockedGetRateLimit).toHaveBeenCalledWith(
      "anon-page:203.0.113.7",
      expect.objectContaining({ windowMs: 60_000, maxRequests: 500 }),
    )
  })

  it("伪造 Bearer 头 → 同样判匿名限流", async () => {
    mockedReadSessionToken.mockResolvedValue(null)
    await proxy(mkGet(undefined, "Bearer forged"))
    expect(mockedGetRateLimit).toHaveBeenCalledWith(
      "anon-page:203.0.113.7",
      expect.anything(),
    )
  })

  it("验签通过的登录用户 → 不受匿名限流约束（行为不变）", async () => {
    mockedReadSessionToken.mockResolvedValue({ id: "u1", role: "USER" })
    await proxy(mkGet("real-jwt"))
    expect(mockedGetRateLimit).not.toHaveBeenCalled()
  })

  it("匿名超限 → 页面返回 429 HTML", async () => {
    mockedReadSessionToken.mockResolvedValue(null)
    mockedGetRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetTime: Date.now() + 30_000 })
    const res = await proxy(mkGet("forged"))
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("30")
  })

  it("公开 API GET 匿名超限 → 429 JSON", async () => {
    mockedReadSessionToken.mockResolvedValue(null)
    mockedGetRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetTime: Date.now() + 30_000 })
    const req = new NextRequest("http://localhost/api/games", {})
    const res = await proxy(req)
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("30")
  })

  it("/api/auth/ 豁免匿名限流（NextAuth 内部路由）", async () => {
    mockedReadSessionToken.mockResolvedValue(null)
    await proxy(new NextRequest("http://localhost/api/auth/session", { method: "GET" }))
    expect(mockedGetRateLimit).not.toHaveBeenCalled()
  })
})

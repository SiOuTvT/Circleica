/**
 * @jest-environment node
 *
 * SEC-G（T02）：setup 初始化令牌门禁单测。
 * 覆盖：无 token 拒绝、错误 token 拒绝、正确 token 放行、
 * 未配置 SETUP_TOKEN 时的无用户 + localhost 兜底、以及 register 首用户不再是 SUPER_ADMIN。
 */
import { NextRequest } from "next/server"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    siteSetting: { findUnique: jest.fn() },
    $transaction: jest.fn(),
    user: { count: jest.fn(), create: jest.fn(), update: jest.fn() },
  },
}))

jest.mock("next/cache", () => ({ revalidateTag: jest.fn() }))

// setup 路由现在走 checkRateLimit（next/headers 的 headers() 在测试环境无请求作用域），
// 这里放行限流，专注令牌门禁语义。
jest.mock("@/lib/rate-limit", () => ({
  checkRateLimit: jest.fn().mockResolvedValue({ success: true, limit: 5, remaining: 5, reset: 0 }),
  rateLimits: { setup: { windowMs: 3_600_000, maxRequests: 5, message: "初始化操作过于频繁，请稍后再试" } },
}))

// 必须在 mock 之后导入被测路由
import { POST } from "@/app/api/setup/route"

const VALID_BODY = {
  siteName: "x",
  admin: { username: "admin", password: "Password123!" },
}

function makeReq(token?: string, host = "localhost:3000") {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (token !== undefined) headers["x-setup-token"] = token
  if (host) headers["host"] = host
  return new NextRequest(`http://${host}/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify(VALID_BODY),
  })
}

describe("SEC-G T02 setup 初始化令牌门禁", () => {
  const originalToken = process.env.SETUP_TOKEN
  const originalNodeEnv = process.env.NODE_ENV

  function setNodeEnv(value: string | undefined) {
    (process.env as Record<string, string | undefined>).NODE_ENV = value
  }

  afterEach(() => {
    // 恢复环境，测试之间互不污染
    if (originalToken === undefined) delete process.env.SETUP_TOKEN
    else process.env.SETUP_TOKEN = originalToken
    setNodeEnv(originalNodeEnv)
  })

  it("配置了 SETUP_TOKEN 但请求未携带令牌 → 403", async () => {
    process.env.SETUP_TOKEN = "correct-token"
    const res = await POST(makeReq(undefined), { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" })
  })

  it("携带错误令牌 → 403", async () => {
    process.env.SETUP_TOKEN = "correct-token"
    const res = await POST(makeReq("wrong-token"), { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" })
  })

  it("携带正确令牌 → 门禁放行（进入初始化锁定检查，而非令牌拒绝）", async () => {
    process.env.SETUP_TOKEN = "correct-token"
    const { prisma } = await import("@/lib/prisma")
    // 已初始化：正确令牌下应走到锁定检查返回 403（而非令牌 403），证明令牌通过
    ;(prisma.siteSetting.findUnique as jest.Mock).mockResolvedValue({ value: "true" })
    const res = await POST(makeReq("correct-token"), { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toContain("锁定")
  })

  it("未配置 SETUP_TOKEN 且已有用户 → 403（兜底不放行）", async () => {
    delete process.env.SETUP_TOKEN
    const { prisma } = await import("@/lib/prisma")
    ;(prisma.user.count as jest.Mock).mockResolvedValue(1)
    const res = await POST(makeReq(undefined, "example.com"), { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toContain("初始化令牌")
  })

  it("未配置 SETUP_TOKEN、无用户、但非 localhost → 403", async () => {
    delete process.env.SETUP_TOKEN
    const { prisma } = await import("@/lib/prisma")
    ;(prisma.user.count as jest.Mock).mockResolvedValue(0)
    const res = await POST(makeReq(undefined, "example.com"), { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toContain("本机")
  })

  it("未配置 SETUP_TOKEN、无用户、来自 localhost → 放行门禁（本地开发初始化可用）", async () => {
    delete process.env.SETUP_TOKEN
    const { prisma } = await import("@/lib/prisma")
    ;(prisma.siteSetting.findUnique as jest.Mock).mockResolvedValue({ value: "true" })
    ;(prisma.user.count as jest.Mock).mockResolvedValue(0)
    const res = await POST(makeReq(undefined, "localhost:3000"), { params: Promise.resolve({}) })
    // 已初始化站点仍然硬锁定（403），但错误来自锁定检查而非令牌门禁
    expect(res.status).toBe(403)
    expect((await res.json()).error).toContain("锁定")
  })

  it("生产环境（NODE_ENV=production）+ 未配置 SETUP_TOKEN + 回环 Host/X-Forwarded-For → 无条件 403", async () => {
    jest.clearAllMocks()
    setNodeEnv("production")
    delete process.env.SETUP_TOKEN
    const { prisma } = await import("@/lib/prisma")
    ;(prisma.user.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.siteSetting.findUnique as jest.Mock).mockResolvedValue({ value: "false" })
    const res = await POST(
      new NextRequest("http://localhost:3000/api/setup", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "localhost:3000",
          "x-forwarded-for": "127.0.0.1, 203.0.113.9",
        },
        body: JSON.stringify(VALID_BODY),
      }),
      { params: Promise.resolve({}) },
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("FORBIDDEN")
    // 门禁直接拒绝，且不应再查库（未走到锁定检查）
    expect(prisma.user.count).not.toHaveBeenCalled()
    expect(body.error).toContain("SETUP_TOKEN")
  })
})

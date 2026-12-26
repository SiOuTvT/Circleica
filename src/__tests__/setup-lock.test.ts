/**
 * @jest-environment node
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
// 这里放行限流，专注锁定语义。
jest.mock("@/lib/rate-limit", () => ({
  checkRateLimit: jest.fn().mockResolvedValue({ success: true, limit: 5, remaining: 5, reset: 0 }),
  rateLimits: { setup: { windowMs: 3_600_000, maxRequests: 5, message: "初始化操作过于频繁，请稍后再试" } },
}))

// 必须在 mock 之后导入被测路由
import { POST } from "@/app/api/setup/route"

describe("A-4 SEC-G setup 路由锁定", () => {
  it("已完成初始化的站点再次调用 setup 返回 403（硬锁定）", async () => {
    const { prisma } = await import("@/lib/prisma")
    ;(prisma.siteSetting.findUnique as jest.Mock).mockResolvedValue({ value: "true" })

    // 令牌门禁放行后才会走到初始化锁定；这里配置令牌并携带，确保测的是锁定而非令牌拒绝
    process.env.SETUP_TOKEN = "test-token"

    const req = new NextRequest("http://localhost:3000/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-setup-token": "test-token" },
      body: JSON.stringify({
        siteName: "x",
        admin: { username: "admin", password: "Password123!" },
      }),
    })
    const res = await POST(req, { params: Promise.resolve({}) })
    expect(res.status).toBe(403)
  })
})

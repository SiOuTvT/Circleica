/**
 * 速率限制器测试（内存后端）
 * @jest-environment node
 */

// 需要 mock service-config 以避免 Redis 检查
jest.mock("@/lib/service-config", () => ({
  getRedisConfig: () => null, // 强制使用内存后端
}))

import { getRateLimit, getClientIP, rateLimits } from "@/lib/rate-limit"

describe("getRateLimit (memory backend)", () => {
  it("allows requests within limit", async () => {
    const config = { windowMs: 60_000, maxRequests: 5 }
    const result = await getRateLimit("test:allow", config)
    expect(result.allowed).toBe(true)
    expect(result.remaining).toBe(4)
  })

  it("blocks requests exceeding limit", async () => {
    const config = { windowMs: 60_000, maxRequests: 2 }
    const key = `test:block:${Date.now()}`
    await getRateLimit(key, config)
    await getRateLimit(key, config)
    const result = await getRateLimit(key, config)
    expect(result.allowed).toBe(false)
    expect(result.remaining).toBe(0)
  })

  it("resets after window expires", async () => {
    const config = { windowMs: 1, maxRequests: 1 } // 1ms window
    const key = `test:reset:${Date.now()}`
    await getRateLimit(key, config)
    const blocked = await getRateLimit(key, config)
    expect(blocked.allowed).toBe(false)

    // Wait for window to expire
    await new Promise(r => setTimeout(r, 10))
    const allowed = await getRateLimit(key, config)
    expect(allowed.allowed).toBe(true)
  })
})

describe("getClientIP", () => {
  const ENV_KEYS = ["TRUST_CF_CONNECTING_IP", "TRUST_X_REAL_IP", "TRUST_X_FORWARDED_FOR"] as const

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k]
  })
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k]
  })

  it("returns unknown when no headers", () => {
    const req = new Request("http://localhost")
    expect(getClientIP(req)).toBe("unknown")
  })

  // ── 默认不信任任何客户端可写的转发头（伪造头必须被忽略）──
  it("ignores spoofed x-real-ip by default (no trust switch)", () => {
    const req = new Request("http://localhost", {
      headers: { "x-real-ip": "10.0.0.1" },
    })
    expect(getClientIP(req)).toBe("unknown")
  })

  it("ignores spoofed x-forwarded-for by default (no trust switch)", () => {
    const req = new Request("http://localhost", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    })
    expect(getClientIP(req)).toBe("unknown")
  })

  it("ignores spoofed cf-connecting-ip by default (no trust switch)", () => {
    const req = new Request("http://localhost", {
      headers: { "cf-connecting-ip": "9.9.9.9" },
    })
    expect(getClientIP(req)).toBe("unknown")
  })

  // ── 显式开关开启后采信 ──
  it("honors x-real-ip when TRUST_X_REAL_IP=1", () => {
    process.env.TRUST_X_REAL_IP = "1"
    const req = new Request("http://localhost", {
      headers: { "x-real-ip": "10.0.0.1" },
    })
    expect(getClientIP(req)).toBe("10.0.0.1")
  })

  it("honors last segment of x-forwarded-for when TRUST_X_FORWARDED_FOR=1", () => {
    process.env.TRUST_X_FORWARDED_FOR = "1"
    const req = new Request("http://localhost", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    })
    expect(getClientIP(req)).toBe("5.6.7.8")
  })

  it("honors cf-connecting-ip when TRUST_CF_CONNECTING_IP=1", () => {
    process.env.TRUST_CF_CONNECTING_IP = "1"
    const req = new Request("http://localhost", {
      headers: { "cf-connecting-ip": "9.9.9.9" },
    })
    expect(getClientIP(req)).toBe("9.9.9.9")
  })

  it("x-real-ip takes priority over x-forwarded-for (both switches on)", () => {
    process.env.TRUST_X_REAL_IP = "1"
    process.env.TRUST_X_FORWARDED_FOR = "1"
    const req = new Request("http://localhost", {
      headers: {
        "x-forwarded-for": "1.1.1.1",
        "x-real-ip": "2.2.2.2",
      },
    })
    expect(getClientIP(req)).toBe("2.2.2.2")
  })

  it("switches only trust the exact value 1", () => {
    process.env.TRUST_X_REAL_IP = "true"
    const req = new Request("http://localhost", {
      headers: { "x-real-ip": "10.0.0.1" },
    })
    expect(getClientIP(req)).toBe("unknown")
  })
})

describe("rateLimits configs", () => {
  it("has all expected presets", () => {
    expect(rateLimits.api.maxRequests).toBe(60)
    expect(rateLimits.auth.maxRequests).toBe(5)
    expect(rateLimits.register.maxRequests).toBe(3)
    expect(rateLimits.comment.maxRequests).toBe(10)
    expect(rateLimits.upload.maxRequests).toBe(20)
    expect(rateLimits.search.maxRequests).toBe(30)
    expect(rateLimits.passwordReset.maxRequests).toBe(3)
  })
})

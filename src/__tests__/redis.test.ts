/**
 * Redis incr 原子性与故障降级测试（SEC-G T03）
 * @jest-environment node
 *
 * 覆盖：
 *  - incr + 条件 EXPIRE 走 /eval Lua 原子脚本：仅 count == 1 设 TTL，
 *    后续递增不再刷新窗口（旧实现每次 pipeline 都 expire，持续流量下窗口永不结束）；
 *  - Redis 失败时抛错（而不是静默返回 0），让 getRateLimit 的内存降级真正生效。
 */
jest.mock("@/lib/service-config", () => ({
  getRedisConfig: () => ({ url: "https://redis.example.com", token: "tok" }),
}))

import { cache } from "@/lib/redis"
import { getRateLimit } from "@/lib/rate-limit"

function mockFetchOk(result: unknown) {
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ result }),
  })
  jest.spyOn(globalThis, "fetch").mockImplementation(fetchMock as never)
  return fetchMock
}

describe("cache.incr（Redis 后端）", () => {
  it("首次递增：/eval 原子脚本，EXPIRE 仅在 n == 1 时执行", async () => {
    const fetchMock = mockFetchOk(1)
    const count = await cache.incr("rl:key1", 60)
    expect(count).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://redis.example.com/eval")
    const body = JSON.parse(String(init.body)) as { script: string; keys: string[]; args: string[] }
    expect(body.keys).toEqual(["rl:key1"])
    expect(body.args).toEqual(["60"])
    expect(body.script).toContain("INCR")
    expect(body.script).toContain("n == 1")
    expect(body.script).toContain("EXPIRE")
    // 不存在独立的 expire 调用路径
    expect(fetchMock.mock.calls.every((c) => String(c[0]).includes("/eval"))).toBe(true)
  })

  it("后续递增：仍走同一脚本，TTL 不被刷新（无独立 expire 请求）", async () => {
    const fetchMock = mockFetchOk(2)
    await cache.incr("rl:key2", 60)
    await cache.incr("rl:key2", 60)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).toBe("https://redis.example.com/eval")
    }
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)) as {
      script: string
    }
    // 脚本仍是条件式 expire（服务端只在 n==1 执行），客户端不额外发 expire
    expect(secondBody.script).toContain("if n == 1 then")
    expect(secondBody.script).toContain("EXPIRE")
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/expire"))).toBe(false)
  })

  it("返回非数值结果 → 抛错（结构异常视为 Redis 故障）", async () => {
    mockFetchOk(null)
    await expect(cache.incr("rl:bad", 60)).rejects.toThrow(/non-numeric/)
  })

  it("Redis 不可用（fetch 失败）→ incr 抛错，绝不静默返回 0", async () => {
    jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down") as never)
    await expect(cache.incr("rl:down", 60)).rejects.toThrow("network down")
  })

  it("Redis 故障 → getRateLimit 回退内存限流（fail-closed 到内存，不放行无限流）", async () => {
    jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down") as never)
    const r1 = await getRateLimit("rl:fallback:1", { windowMs: 60_000, maxRequests: 1 })
    expect(r1.allowed).toBe(true)
    const r2 = await getRateLimit("rl:fallback:1", { windowMs: 60_000, maxRequests: 1 })
    expect(r2.allowed).toBe(false) // 内存后端仍在计数，限流生效
  })
})

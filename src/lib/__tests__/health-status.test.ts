/**
 * 健康状态推导 —— 「数据库离线降级 = 假空数据」必须显式 signal
 */
import { deriveHealthStatus, healthHttpStatus, databaseDegradedSignal } from "@/lib/health-status"

const OK_DB = { database: { status: "ok" as const }, redis: { status: "disabled" as const }, storage: { status: "disabled" as const } }

describe("deriveHealthStatus", () => {
  it("全绿 → healthy", () => {
    expect(deriveHealthStatus({ ...OK_DB, redis: { status: "ok" }, storage: { status: "ok" } })).toBe("healthy")
  })

  it("数据库探测失败 → unhealthy（探活失败，503）", () => {
    expect(deriveHealthStatus({ ...OK_DB, database: { status: "error" } })).toBe("unhealthy")
    expect(healthHttpStatus("unhealthy")).toBe(503)
  })

  it("数据库在线但处于离线降级窗口（读接口正在返回假空数据）→ degraded，绝不能报 healthy", () => {
    expect(deriveHealthStatus({ ...OK_DB, database: { status: "ok", degraded: true } })).toBe("degraded")
    expect(healthHttpStatus("degraded")).toBe(200)
  })

  it("Redis / Storage 故障 → degraded", () => {
    expect(deriveHealthStatus({ ...OK_DB, redis: { status: "error" } })).toBe("degraded")
    expect(deriveHealthStatus({ ...OK_DB, storage: { status: "error" } })).toBe("degraded")
  })
})

describe("databaseDegradedSignal", () => {
  it("在线无信号；离线打标（让 API 消费者识别假空数据）", () => {
    expect(databaseDegradedSignal(true)).toBe(false)
    expect(databaseDegradedSignal(false)).toBe(true)
  })
})

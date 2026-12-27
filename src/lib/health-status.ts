/**
 * 健康状态推导——纯函数：/api/health 的 status 派生与「假空数据」信号判定。
 *
 * 关键语义：数据库离线降级 = 全站读接口正在返回**假空数据**（≠ 真实空库）。
 * 这种状态必须显式 signal「degraded」，绝不能报 healthy——否则监控看到一片绿，
 * 实际用户在看空页面，正是审计指出的静默故障。
 */

export interface HealthChecks {
  database: { status: "ok" | "error"; degraded?: boolean }
  redis: { status: "ok" | "error" | "disabled" }
  storage: { status: "ok" | "error" | "disabled" }
}

export type HealthStatus = "healthy" | "degraded" | "unhealthy"

export function deriveHealthStatus(checks: HealthChecks): HealthStatus {
  if (checks.database.status === "error") return "unhealthy"
  if (
    checks.database.degraded ||
    checks.redis.status === "error" ||
    checks.storage.status === "error"
  ) {
    return "degraded"
  }
  return "healthy"
}

/** HTTP 状态码：unhealthy → 503（探活失败），其余 200（degraded 也 200，语义由 body.status 表达） */
export function healthHttpStatus(status: HealthStatus): number {
  return status === "unhealthy" ? 503 : 200
}

/**
 * 数据库降级信号：离线窗口激活时，API 响应应携带 x-database-degraded: 1，
 * 让网关/监控/前端识别「本次返回的是降级空数据」。
 */
export function databaseDegradedSignal(online: boolean): boolean {
  return !online
}

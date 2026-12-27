import { withHandler, json, noContent, safeParseJson } from "@/lib/api-handler"
import { requireAdminRole } from "@/lib/auth-context"
import { adminUserService } from "@/services/admin"
import { createPasswordResetToken } from "@/services/user"
import { logAudit } from "@/lib/audit-log"
import { logger } from "@/lib/logger"
import { ValidationError } from "@/lib/errors"
import { parseSiteUrl } from "@/lib/site-url"

export const GET = withHandler(async (_req, ctx) => {
  await requireAdminRole()
  const { id } = await ctx!.params
  return json(await adminUserService.getById(id))
})

export const PUT = withHandler(async (req, ctx) => {
  // 角色管理属于超级管理员专属操作：只有 SUPER_ADMIN 可以修改任何用户角色，
  // 避免 ADMIN 自行提升其他用户为 ADMIN（权限提升）。
  const auth = await requireAdminRole("SUPER_ADMIN")
  const { id } = await ctx!.params
  const body = await safeParseJson(req)

  // 三个互不干扰的分支：role 改角色，newPassword 重置密码，banned 封禁/解封
  if (body.role !== undefined) {
    return json(await adminUserService.updateRole(id, body.role, auth.role))
  }
  if (body.newPassword !== undefined) {
    return json(await adminUserService.resetPasswordById(id, String(body.newPassword)))
  }
  if (body.banned !== undefined) {
    if (typeof body.banned !== "boolean") throw new ValidationError("banned 必须为布尔值")
    return json(await adminUserService.setBanStatus(id, body.banned, body.banReason ?? null, auth.role, auth.userId))
  }
  throw new ValidationError("没有要修改的内容")
})

/** 生成一次性密码重置链接（不发邮件，链接直接回给管理员去转交） */
export const POST = withHandler(async (_req, ctx) => {
  await requireAdminRole("SUPER_ADMIN")
  const { id } = await ctx!.params

  // 与 sitemap/robots/邮件共用同一解析（site-url.ts），但此处是管理员操作 → 友好报错而非抛错
  const base =
    parseSiteUrl(process.env.NEXT_PUBLIC_SITE_URL) ??
    parseSiteUrl(process.env.NEXTAUTH_URL) ??
    parseSiteUrl(process.env.NEXT_PUBLIC_APP_URL)
  if (!base) throw new ValidationError("未配置站点地址（NEXTAUTH_URL / NEXT_PUBLIC_SITE_URL），请先配置后再生成重置链接")

  const user = await adminUserService.getById(id)
  // 明文 token 只出现在这里的响应里，库里存的是哈希，也不进日志
  const token = await createPasswordResetToken(id)
  const resetUrl = `${base}/reset-password?token=${token}`

  await logAudit({
    userId: "ADMIN",
    action: "user.issueResetLink",
    target: id,
    detail: `《${user.username}》生成一次性重置链接（1 小时有效）`,
  }).catch((e) => logger.system.error("[Audit] 审计日志写入失败", e))

  return json({ resetUrl })
})

export const DELETE = withHandler(async (_req, ctx) => {
  const auth = await requireAdminRole("SUPER_ADMIN")
  const { id } = await ctx!.params
  await adminUserService.delete(id, auth.role, auth.userId)
  return noContent()
})

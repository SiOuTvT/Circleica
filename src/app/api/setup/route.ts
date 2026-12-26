import { withHandler, json, safeParseJson } from "@/lib/api-handler"
import { prisma } from "@/lib/prisma"
import { revalidateTag } from "next/cache"
import bcrypt from "bcryptjs"
import { serialIdToUid } from "@/lib/serial-id"
import { ValidationError, ForbiddenError, RateLimitError } from "@/lib/errors"
import { validatePassword } from "@/lib/password"
import { PRESET_TAG_GROUPS } from "@/lib/preset-tag-groups"
import { checkRateLimit, rateLimits } from "@/lib/rate-limit"
import { assertSetupAuthorized } from "@/lib/setup-token"

interface SetupBody {
  siteName: string
  siteDescription?: string
  siteLogo?: string
  logoMode?: string
  placeholderImage?: string
  registrationEnabled: boolean
  themeColor?: string
  tagGroupColors?: Record<string, string>
  admin: {
    username: string
    email?: string
    password: string
  }
}

export const POST = withHandler(async (req) => {
  // SEC-G 限流：初始化接口按 IP 限流（配置了 SETUP_TOKEN 时额外防令牌爆破）。
  const rl = await checkRateLimit(rateLimits.setup)
  if (!rl.success) throw new RateLimitError(rateLimits.setup.message ?? "请求过于频繁，请稍后再试", rl.reset)

  // SEC-G 初始化令牌：setup 是全站唯一能创建 SUPER_ADMIN 的入口，
  // 必须带 SETUP_TOKEN（或满足「无用户 + localhost」兜底条件），拒绝任何未授权初始化。
  await assertSetupAuthorized(req)

  // SEC-G 安装锁定：已完成初始化的站点，setup 路由硬锁定，禁止任何二次初始化尝试。
  // 放在最前，避免无谓的密码哈希 / 事务开销，并给出明确的 403「已锁定」语义。
  const initFlag = await prisma.siteSetting.findUnique({
    where: { key: "initialized" },
    select: { value: true },
  })
  if (initFlag?.value === "true") {
    throw new ForbiddenError("站点已完成初始化，设置接口已锁定")
  }

  const body: SetupBody = await safeParseJson(req)
  const { siteName, admin } = body

  if (!siteName?.trim()) throw new ValidationError("网站名称不能为空")
  if (!admin?.username?.trim()) throw new ValidationError("管理员用户名不能为空")
  const pwErr = validatePassword(admin.password)
  if (pwErr) throw new ValidationError(pwErr)

  const email = admin.email?.trim() ? admin.email.trim().toLowerCase() : `${admin.username.trim()}@placeholder.local`

  const hashed = await bcrypt.hash(admin.password, 12)

  // Serializable 事务：原子性检查 + 创建，杜绝并发初始化
  const result = await prisma.$transaction(async (tx) => {
    const initialized = await tx.siteSetting.findUnique({
      where: { key: "initialized" },
      select: { value: true },
    })
    if (initialized?.value === "true") {
      return { error: "already_initialized" as const }
    }
    const userCount = await tx.user.count()
    if (userCount > 0) {
      return { error: "already_initialized" as const }
    }
    // 注意：下方 result.error 分支统一抛 ForbiddenError（见文件末尾），与提前锁定保持一致。

    const newUser = await tx.user.create({
      data: {
        username: admin.username.trim(),
        email,
        password: hashed,
        role: "SUPER_ADMIN",
      },
      select: { id: true, serialId: true },
    })

    const uid = serialIdToUid(newUser.serialId)
    await tx.user.update({
      where: { id: newUser.id },
      data: { uid },
    })

    const settings: Array<{ key: string; value: string }> = [
      { key: "initialized", value: "true" },
      { key: "site_name", value: siteName.trim() },
      { key: "site_description", value: (body.siteDescription || "").trim() },
      { key: "site_logo", value: body.siteLogo || "" },
      { key: "logo_mode", value: body.logoMode === "icon" ? "icon" : "full" },
      { key: "default_placeholder_image", value: body.placeholderImage || "" },
      { key: "registration_enabled", value: String(body.registrationEnabled ?? true) },
      { key: "themeColor", value: body.themeColor || "#4C7E96" },
    ]

    for (const s of settings) {
      await tx.siteSetting.upsert({
        where: { key: s.key },
        update: { value: s.value },
        create: s,
      })
    }

    // 写入标签组颜色（upsert：如标签组不存在则创建，存在则更新颜色）
    // 预设组的 id/名称/描述/positions 一律取 PRESET_TAG_GROUPS，
    // 与 ensurePresetTagGroups 自愈逻辑共用同一份定义，避免两套 positions 不一致。
    if (body.tagGroupColors) {
      for (const [id, color] of Object.entries(body.tagGroupColors)) {
        const preset = PRESET_TAG_GROUPS.find((g) => g.id === id)
        if (!preset) continue
        await tx.tagGroup.upsert({
          where: { id },
          update: { color },
          create: {
            id,
            name: preset.name,
            description: preset.description,
            color,
            isPreset: true,
            positions: JSON.stringify(preset.positions),
          },
        })
      }
    }

    return { user: newUser }
  }, { isolationLevel: "Serializable" })

  if ("error" in result) {
    throw new ForbiddenError("站点已完成初始化，设置接口已锁定")
  }

  revalidateTag("site-settings", { expire: 0 })

  return json({
    userId: result.user.id,
    username: admin.username.trim(),
    email,
  })
})

/**
 * 用户 Service — 用户/认证/通知/关注/搜索等公共业务逻辑
 */

import { userRepo, collectionRepo, notificationRepo, followRepo, commentRepo, searchRepo, checkinRepo, profileRepo } from "@/repositories/user"
import { Prisma } from "@/generated/prisma/client"
import { NotFoundError, ValidationError, ConflictError, UnauthorizedError, ForbiddenError } from "@/lib/errors"
import { collectionCreateSchema } from "@/lib/validations"
import { sendPasswordResetEmail, sendVerificationEmail, sendEmailChangeEmail, sendWelcomeEmail } from "@/lib/email"
import { getEmailConfigured } from "@/lib/service-config"
import { toShanghaiDate } from "@/lib/date"
import { sanitizeUrl } from "@/lib/sanitize"
import { deleteByUrl } from "@/lib/storage"
import { validatePassword } from "@/lib/password"
import { checkAchievements } from "@/lib/achievements"
import { invalidateHomeStats } from "@/lib/home-stats"
import bcrypt from "bcryptjs"
import crypto from "crypto"
import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"

/**
 * 邮件发送结果。
 * 失败时带 message，供路由返回 4xx + 文案 —— 不能再用 200 {success:true}，
 * 否则 apiFetchSafe 判定 ok，前端会弹「已发送」，而用户一封邮件都收不到。
 * 用可辨别联合（success 取字面量类型）才能让路由侧 `if (!result.success)` 后拿到 message。
 */
export type EmailSendOutcome = { success: true } | { success: false; message: string }

/**
 * 邮件实际没发出去时给用户的统一文案。
 * 发送失败时 lib/email.ts 是 return false（不抛异常），调用方必须接住这个布尔值。
 */
const EMAIL_SEND_FAILED_MESSAGE = "邮件没能发出去，请稍后再试或联系管理员（后台邮件服务可能未配置）"

// ── Token 工具 ──────────────────────

function generateToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(32).toString("hex")
  const hash = crypto.createHash("sha256").update(raw).digest("hex")
  return { raw, hash }
}

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex")
}

// ── 认证 ────────────────────────────

export const authService = {
  async register(raw: Record<string, unknown>) {
    const username = String(raw.username || "").trim()
    const email = String(raw.email || "").trim().toLowerCase()
    const password = String(raw.password || "")

    if (!username || username.length < 3 || username.length > 20) throw new ValidationError("用户名 3-20 个字符")
    if (!/^[a-zA-Z0-9_]+$/.test(username)) throw new ValidationError("用户名只能包含字母、数字和下划线")
    if (!email || !email.includes("@")) throw new ValidationError("邮箱格式不正确")
    const pwErr = validatePassword(password)
    if (pwErr) throw new ValidationError(pwErr)

    const existingUser = await userRepo.findByUsername(username)
    if (existingUser) throw new ConflictError("用户名已被注册")
    const existingEmail = await userRepo.findByEmail(email)
    if (existingEmail) throw new ConflictError("邮箱已被注册")

    const hashed = await bcrypt.hash(password, 12)
    const userCount = await prisma.user.count()
    if (userCount > 0) {
      const regSetting = await prisma.siteSetting.findUnique({
        where: { key: "registration_enabled" },
        select: { value: true },
      })
      if (regSetting?.value === "false") {
        throw new UnauthorizedError("注册已关闭，请联系管理员")
      }
    }

    // SEC-G（T02）：注册不再授予首个用户 SUPER_ADMIN —— 站长只能通过带
    // SETUP_TOKEN 的 /api/setup 初始化接口创建（SUPER_ADMIN 唯一入口），
    // 普通注册一律 USER，无论站点上有多少用户、是否为第一个注册者。
    // 读取邮件验证配置（在创建用户前，避免创建后无法发送邮件）
    const [verifySetting, welcomeSetting] = await Promise.all([
      prisma.siteSetting.findUnique({ where: { key: "email_verification_enabled" }, select: { value: true } }),
      prisma.siteSetting.findUnique({ where: { key: "send_welcome_email" }, select: { value: true } }),
    ])
    const needVerify = verifySetting?.value === "true"
    const needWelcome = welcomeSetting?.value === "true"

    // 如果需要发送邮件，检查邮件服务是否配置
    if ((needVerify || needWelcome) && !getEmailConfigured()) {
      if (needVerify) {
        throw new ValidationError("邮件服务未配置，无法发送验证邮件。请联系管理员在后台配置邮件服务。")
      }
      // 仅欢迎邮件未配置时不阻断注册，仅跳过
    }

    const role = "USER"
    const emailVerified = false
    const user = await userRepo.create({ username, email, password: hashed, role, emailVerified })

    // 首页动态卡「本周新用户」依赖 User.createdAt：注册写后失效统计缓存
    invalidateHomeStats().catch(() => {})

    if (needVerify) {
      await this.sendVerificationEmail(user.id, email).catch(e =>
        logger.system.error("[Register] 验证邮件发送失败", e)
      )
    }

    if (needWelcome) {
      await sendWelcomeEmail(email, username).catch(e =>
        logger.system.error("[Register] 欢迎邮件发送失败", e)
      )
    }

    return { ...user, emailVerificationSent: needVerify }
  },

  // ── 邮箱验证 ──────────────────────

  async sendVerificationEmail(userId: string, email?: string): Promise<EmailSendOutcome> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, username: true } })
    if (!user) throw new NotFoundError("用户")
    if (user.email !== (email || user.email)) throw new ValidationError("邮箱不匹配")

    // 冷却检查：同一用户 5 分钟内不可重复发送
    const recent = await prisma.emailVerificationToken.findFirst({
      where: { userId, type: "verify", usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    })
    if (recent) {
      const elapsed = Date.now() - recent.createdAt.getTime()
      if (elapsed < 5 * 60 * 1000) {
        throw new ValidationError("请等待 5 分钟后再发送验证邮件")
      }
    }

    // 清除旧的未使用 token
    await prisma.emailVerificationToken.deleteMany({
      where: { userId, type: "verify", usedAt: null },
    })

    const { raw, hash } = generateToken()
    await prisma.emailVerificationToken.create({
      data: { userId, email: email || user.email, tokenHash: hash, type: "verify", expiresAt: new Date(Date.now() + 24 * 3600 * 1000) },
    })

    const sent = await sendVerificationEmail(email || user.email, raw, user.username).catch((e: unknown) => {
      logger.system.error("[ResendVerification] 验证邮件发送失败", e)
      return false
    })
    if (!sent) {
      logger.system.error("[ResendVerification] 验证邮件未发出", { userId })
      return { success: false, message: EMAIL_SEND_FAILED_MESSAGE }
    }
    return { success: true }
  },

  async verifyEmail(rawToken: string) {
    if (!rawToken) throw new ValidationError("验证令牌不能为空")
    const tokenHash = hashToken(rawToken)

    const record = await prisma.emailVerificationToken.findUnique({ where: { tokenHash } })
    if (!record) throw new ValidationError("验证链接无效")
    if (record.usedAt) throw new ValidationError("验证链接已使用")
    if (record.expiresAt < new Date()) throw new ValidationError("验证链接已过期，请重新发送")

    await prisma.$transaction([
      prisma.user.update({
        where: { id: record.userId },
        data: { emailVerified: true, emailVerifiedAt: new Date(), email: record.email },
      }),
      prisma.emailVerificationToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
    ])

    return { success: true, email: record.email }
  },

  // ── 修改邮箱 ──────────────────────

  async requestEmailChange(userId: string, newEmail: string, currentPassword: string): Promise<EmailSendOutcome> {
    if (!newEmail || !newEmail.includes("@")) throw new ValidationError("邮箱格式不正确")
    if (!currentPassword) throw new ValidationError("请输入当前密码")

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, password: true } })
    if (!user) throw new NotFoundError("用户")

    const valid = await bcrypt.compare(currentPassword, user.password)
    if (!valid) throw new UnauthorizedError("当前密码不正确")

    const normalizedEmail = newEmail.trim().toLowerCase()
    if (normalizedEmail === user.email) throw new ValidationError("新邮箱与当前邮箱相同")

    const existing = await userRepo.findByEmail(normalizedEmail)
    if (existing) throw new ConflictError("该邮箱已被使用")

    // 冷却检查
    const recent = await prisma.emailVerificationToken.findFirst({
      where: { userId, type: "change_email", usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    })
    if (recent) {
      const elapsed = Date.now() - recent.createdAt.getTime()
      if (elapsed < 5 * 60 * 1000) {
        throw new ValidationError("请等待 5 分钟后再发送验证邮件")
      }
    }

    // 清除旧的未使用 token
    await prisma.emailVerificationToken.deleteMany({
      where: { userId, type: "change_email", usedAt: null },
    })

    const { raw, hash } = generateToken()
    await prisma.emailVerificationToken.create({
      data: { userId, email: normalizedEmail, tokenHash: hash, type: "change_email", expiresAt: new Date(Date.now() + 3600 * 1000) },
    })

    const sent = await sendEmailChangeEmail(normalizedEmail, raw).catch((e: unknown) => {
      logger.system.error("[ChangeEmail] 变更邮件发送失败", e)
      return false
    })
    if (!sent) {
      logger.system.error("[ChangeEmail] 变更邮件未发出", { userId })
      return { success: false, message: EMAIL_SEND_FAILED_MESSAGE }
    }
    return { success: true }
  },

  async confirmEmailChange(rawToken: string) {
    if (!rawToken) throw new ValidationError("验证令牌不能为空")
    const tokenHash = hashToken(rawToken)

    const record = await prisma.emailVerificationToken.findUnique({ where: { tokenHash } })
    if (!record) throw new ValidationError("验证链接无效")
    if (record.type !== "change_email") throw new ValidationError("令牌类型不正确")
    if (record.usedAt) throw new ValidationError("验证链接已使用")
    if (record.expiresAt < new Date()) throw new ValidationError("验证链接已过期")

    await prisma.$transaction([
      prisma.user.update({
        where: { id: record.userId },
        data: { email: record.email, emailVerified: true, emailVerifiedAt: new Date() },
      }),
      prisma.emailVerificationToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
    ])

    return { success: true, email: record.email }
  },

  async forgotPassword(email: string): Promise<EmailSendOutcome> {
    if (!email) throw new ValidationError("邮箱不能为空")
    const user = await userRepo.findByEmail(email.toLowerCase().trim())
    if (!user) return { success: true }
    const raw = await createPasswordResetToken(user.id)
    const sent = await sendPasswordResetEmail(email.toLowerCase().trim(), raw).catch((e: unknown) => {
      logger.system.error("[ForgotPassword] 重置邮件发送失败", e)
      return false
    })
    if (!sent) {
      logger.system.error("[ForgotPassword] 重置邮件未发出", { userId: user.id })
      return { success: false, message: EMAIL_SEND_FAILED_MESSAGE }
    }
    return { success: true }
  },

  async resetPassword(token: string, password: string) {
    if (!token) throw new ValidationError("重置令牌不能为空")
    const pwErr = validatePassword(password)
    if (pwErr) throw new ValidationError(pwErr)
    const hash = hashToken(token)
    const record = await prisma.passwordResetToken.findUnique({ where: { token: hash } })
    if (!record || record.usedAt || record.expiresAt < new Date()) throw new ValidationError("令牌无效或已过期")
    const hashed = await bcrypt.hash(password, 12)
    await prisma.$transaction([
      // 重置密码同样吊销既有会话（与 updateProfile 改密同口径）
      prisma.user.update({ where: { id: record.userId }, data: { password: hashed, tokenVersion: { increment: 1 } } }),
      prisma.passwordResetToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
    ])
    return { success: true }
  },
}

/**
 * 生成一次性密码重置令牌（管理员代发与「忘记密码」共用同一套逻辑，避免哈希规则复制两份）。
 * 库里存的是 sha256 哈希；返回的是明文 token，只应出现在邮件或响应里，绝不写进日志。
 */
export async function createPasswordResetToken(userId: string): Promise<string> {
  // 清理该用户之前未使用的重置令牌，避免令牌堆积
  await prisma.passwordResetToken.deleteMany({ where: { userId, usedAt: null } })
  const { raw, hash } = generateToken()
  const expiresAt = new Date(Date.now() + 3600000)
  await prisma.passwordResetToken.create({ data: { userId, token: hash, expiresAt } })
  return raw
}

// ── 用户资料 ────────────────────────

export const userService = {
  async updateProfile(userId: string, raw: Record<string, unknown>) {
    const data: Record<string, unknown> = {}
    if (raw.username !== undefined) {
      const username = String(raw.username).trim()
      if (username.length < 3 || username.length > 20) throw new ValidationError("用户名 3-20 个字符")
      if (!/^[a-zA-Z0-9_]+$/.test(username)) throw new ValidationError("用户名只能包含字母、数字和下划线")
      const existing = await userRepo.findByUsername(username)
      if (existing && existing.id !== userId) throw new ConflictError("用户名已被占用")
      data.username = username
    }
    if (raw.bio !== undefined) data.bio = String(raw.bio).slice(0, 500)
    // 用户可控的 URL 字段必须校验协议，禁止 javascript:/data: 等（M6/M19）
    if (raw.avatar !== undefined) {
      const v = raw.avatar ? sanitizeUrl(String(raw.avatar)) : ""
      if (raw.avatar && v === null) throw new ValidationError("头像链接格式不正确")
      data.avatar = v ?? ""
    }
    if (raw.banner !== undefined) {
      const v = raw.banner ? sanitizeUrl(String(raw.banner)) : ""
      if (raw.banner && v === null) throw new ValidationError("封面链接格式不正确")
      data.banner = v ?? ""
    }
    if (raw.faveGameId !== undefined) {
      // 类型守卫：仅接受字符串，避免非字符串写入（schema 漂移补强）
      data.faveGameId = typeof raw.faveGameId === "string" && raw.faveGameId.trim() ? raw.faveGameId : null
    }

    // 取旧头像/封面/密码，替换成功后清理旧文件，避免孤儿文件持续堆积（L10）
    const current = await prisma.user.findUnique({
      where: { id: userId },
      select: { avatar: true, banner: true, password: true },
    })

    // 修改密码：校验当前密码（已设密码时）+ 新密码强度，再写入（M6）
    if (raw.newPassword !== undefined && raw.newPassword) {
      if (current?.password) {
        if (!raw.oldPassword) throw new ValidationError("请输入当前密码")
        const oldOk = await bcrypt.compare(String(raw.oldPassword), current.password)
        if (!oldOk) throw new ValidationError("当前密码不正确")
      }
      const pwErr = validatePassword(String(raw.newPassword))
      if (pwErr) throw new ValidationError(pwErr)
      data.password = await bcrypt.hash(String(raw.newPassword), 12)
      // 改密码即吊销所有既有会话（JWT 内 version 与服务端失配 → 强制重登）
      data.tokenVersion = { increment: 1 }
    }

    const result = await userRepo.updateProfile(userId, data)

    // 仅在字段被更新且实际变化时删除旧文件（best-effort，失败不影响主流程）
    if (current?.avatar && raw.avatar !== undefined && data.avatar !== current.avatar) {
      deleteByUrl(current.avatar).catch(() => {})
    }
    if (current?.banner && raw.banner !== undefined && data.banner !== current.banner) {
      deleteByUrl(current.banner).catch(() => {})
    }
    return result
  },

  async setAvatarFrame(userId: string, frameId: string | null) {
    if (frameId && frameId !== "none") {
      const frame = await prisma.avatarFrame.findUnique({ where: { id: frameId } })
      if (!frame) throw new NotFoundError("头像框")
    }
    return userRepo.updateAvatarFrame(userId, frameId === "none" ? null : frameId)
  },

  /**
   * 印记商店：兑换付费头像框（price > 0）。
   * - 免费框 / 已拥有的付费框：直接设置，不扣印记
   * - 未拥有的付费框：校验可用印记（总印记 - 已消费）≥ price，事务内原子扣减 + 记录拥有 + 设置当前框
   * - 并发安全：用 updateMany 条件更新（marksSpent ≤ 可用上限）保证不会超扣
   */
  async purchaseAvatarFrame(userId: string, frameId: string) {
    const frame = await prisma.avatarFrame.findUnique({ where: { id: frameId } })
    if (!frame) throw new NotFoundError("头像框")
    if (!frame.isPublic) throw new ForbiddenError("该头像框不可购买")

    // 免费框直接设置
    if (frame.price <= 0) {
      return userRepo.updateAvatarFrame(userId, frameId)
    }

    // 已拥有：直接设置，不重复扣费
    const owned = await prisma.userAvatarFrame.findUnique({
      where: { userId_avatarFrameId: { userId, avatarFrameId: frameId } },
    })
    if (owned) {
      return userRepo.updateAvatarFrame(userId, frameId)
    }

    // 事务内：计算可用印记 → 原子扣减 → 记录拥有 → 设置当前框
    const result = await prisma.$transaction(async (tx) => {
      const [marksSum, user] = await Promise.all([
        tx.checkIn.aggregate({ where: { userId }, _sum: { marks: true } }),
        tx.user.findUnique({ where: { id: userId }, select: { marksSpent: true } }),
      ])
      const totalMarks = marksSum._sum.marks ?? 0
      const available = totalMarks - (user?.marksSpent ?? 0)
      if (available < frame.price) {
        throw new ValidationError(`印记不足：需要 ${frame.price} 印记，当前可用 ${available}`)
      }
      // 原子条件更新：仅当已消费印记仍在可用上限内才扣减，防止并发超扣
      const updated = await tx.user.updateMany({
        where: { id: userId, marksSpent: { lte: totalMarks - frame.price } },
        data: { marksSpent: { increment: frame.price } },
      })
      if (updated.count === 0) {
        throw new ValidationError("印记不足，兑换失败")
      }
      await tx.userAvatarFrame.create({
        data: { userId, avatarFrameId: frameId },
      })
      return tx.user.update({ where: { id: userId }, data: { avatarFrameId: frameId } })
    })
    return result
  },

  getStats(userId: string) { return userRepo.getStats(userId) },
}

// ── 收藏夹 ──────────────────────────

export const collectionService = {
  getByUserId(userId: string) { return collectionRepo.findByUserId(userId) },

  async getById(id: string, userId: string) {
    const c = await collectionRepo.findById(id)
    if (!c) throw new NotFoundError("收藏夹")
    if (c.userId !== userId) throw new NotFoundError("收藏夹")
    return c
  },

  async create(userId: string, raw: Record<string, unknown>) {
    // Zod 验证
    const parsed = collectionCreateSchema.parse(raw)
    return collectionRepo.create(userId, {
      name: parsed.name.trim(),
      description: parsed.description ?? "",
    })
  },

  async update(userId: string, id: string, raw: Record<string, unknown>) {
    const c = await collectionRepo.findById(id)
    if (!c) throw new NotFoundError("收藏夹")
    if (c.userId !== userId) throw new NotFoundError("收藏夹")
    // Zod 验证（partial 模式，所有字段可选）
    const parsed = collectionCreateSchema.partial().parse(raw)
    const data: Record<string, unknown> = {}
    if (parsed.name !== undefined) data.name = parsed.name.trim()
    if (parsed.description !== undefined) data.description = parsed.description
    // 公开状态切换不走 Zod 文本校验，单独处理布尔字段
    if (typeof raw.isPublic === "boolean") data.isPublic = raw.isPublic
    return collectionRepo.update(id, data)
  },

  // 公开分享页数据源：按 shareId 取已公开的收藏夹（不鉴权）
  async getPublicByShareId(shareId: string) {
    return collectionRepo.findPublicByShareId(shareId)
  },

  async delete(userId: string, id: string) {
    const c = await collectionRepo.findById(id)
    if (!c) throw new NotFoundError("收藏夹")
    if (c.userId !== userId) throw new NotFoundError("收藏夹")
    return collectionRepo.delete(id)
  },
}

// ── 通知 ────────────────────────────

export const notificationService = {
  getPaginated(userId: string, page: number, unreadOnly?: boolean) {
    return notificationRepo.findPaginated(userId, page, 20, unreadOnly)
  },

  getUnreadCount(userId: string) { return notificationRepo.getUnreadCount(userId) },

  markAllRead(userId: string) { return notificationRepo.markAllRead(userId) },

  markRead(ids: string[], userId: string) {
    if (!ids.length) return
    return notificationRepo.markReadBulk(ids, userId)
  },

  deleteNotifications(ids: string[], userId: string) {
    if (!ids.length) return
    return notificationRepo.deleteMany(ids, userId)
  },

  deleteAllRead(userId: string) {
    return notificationRepo.deleteAllRead(userId)
  },
}

// ── 关注 ────────────────────────────

export const followService = {
  async toggle(followerId: string, followingId: string) {
    if (followerId === followingId) throw new ValidationError("不能关注自己")
    const target = await userRepo.findById(followingId)
    if (!target) throw new NotFoundError("用户")
    const existing = await followRepo.isFollowing(followerId, followingId)
    if (existing) {
      await followRepo.unfollow(followerId, followingId)
      return { following: false }
    } else {
      await followRepo.follow(followerId, followingId)
      // 通知
      notificationRepo.create({
        userId: followingId,
        actorId: followerId,
        type: "follow",
        targetType: "user",
        targetId: followerId,
      }).catch(() => {})
      return { following: true }
    }
  },
}

// ── 评论（公共）────────────────────

export const commentService = {
  async delete(userId: string, commentId: string, isAdmin = false) {
    const comment = await commentRepo.findById(commentId)
    if (!comment) throw new NotFoundError("评论")
    if (!isAdmin && comment.userId !== userId) throw new NotFoundError("评论")
    return commentRepo.delete(commentId)
  },

  async toggleLike(userId: string, commentId: string) {
    const comment = await commentRepo.findById(commentId)
    if (!comment) throw new NotFoundError("评论")
    const result = await commentRepo.toggleLike(userId, commentId)
    // 新增点赞时通知评论作者
    if (result.liked && comment.userId !== userId) {
      notificationRepo.create({
        userId: comment.userId,
        actorId: userId,
        type: "game_comment_like",
        targetType: "game",
        targetId: comment.gameId,
      }).catch(() => {})
    }
    return result
  },
}

// ── 搜索 ────────────────────────────

export const searchService = {
  search(q: string, page: number, limit: number) {
    if (!q?.trim()) return Promise.resolve([[], 0] as [never[], number])
    return searchRepo.search(q.trim(), page, Math.min(limit, 50))
  },

  suggestions(q: string) {
    if (!q?.trim() || q.trim().length < 2) return Promise.resolve([])
    return searchRepo.suggestions(q.trim())
  },
}

// ── 签到 ────────────────────────────

export const checkinService = {
  async checkIn(userId: string) {
    const todayStr = toShanghaiDate(new Date())
    const today = new Date(todayStr + "T00:00:00+08:00")
    const existing = await checkinRepo.findByDate(userId, today)
    if (existing) throw new ConflictError("今天已经签到过了")
    const marks = Math.floor(Math.random() * 10) + 1
    // 并发保护：唯一约束 [userId, date] 会在并发重复签到时抛 P2002，
    // 这里捕获并转为友好的"已签到"提示，避免返回泛化 409（M2/M3 竞态）。
    try {
      await checkinRepo.create(userId, marks, today)
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictError("今天已经签到过了")
      }
      throw e
    }
    // 连续签到天数（统一按 Asia/Shanghai 计算，避免服务器时区导致的跨日偏差）
    const records = await checkinRepo.getUserStreak(userId)
    let streak = 0
    for (let i = 0; i < records.length; i++) {
      const expectedStr = toShanghaiDate(new Date(Date.now() - i * 86400000))
      const recordStr = toShanghaiDate(records[i].date)
      if (expectedStr === recordStr) streak++
      else break
    }
    // 触发成就检查
    checkAchievements(userId).catch(() => {})
    // 「今日签到」是全站统计，签到后失效首页缓存，配合客户端 router.refresh() 即时反映
    await invalidateHomeStats()
    return { marks, streak }
  },

  async getStatus(userId: string) {
    const todayStr = toShanghaiDate(new Date())
    const today = new Date(todayStr + "T00:00:00+08:00")
    const existing = await checkinRepo.findByDate(userId, today)
    return { checkedIn: !!existing }
  },
}

// ── 个人资料页 ─────────────────────

export type ActivityKind = "game_published" | "resource_added" | "resource_edited" | "other"
export interface ActivityItemData {
  id: string
  kind: ActivityKind
  title: string
  description?: string
  href?: string
  coverImage?: string
  createdAt: string | Date
  demo?: boolean
}

export const profileDataService = {
  getComments(userId: string, page: number) { return profileRepo.findComments(userId, page, 20) },
  getFavorites(userId: string, opts: { page?: number; limit?: number } = {}) { return profileRepo.findFavorites(userId, opts) },
  getFollowing(userId: string, opts: { page?: number; limit?: number } = {}) { return profileRepo.findFollowing(userId, opts) },
  async getActivities(userId: string, opts: { limit?: number } = {}) {
    const limit = Math.min(opts.limit ?? 20, 50)
    // 用户主页动态（方案 A）：只聚合"在游戏下添加 / 编辑资源"两类真实足迹，
    // 不再包含"发布游戏"（发布游戏仅保留在游戏详情页动态里）。
    const resources = await prisma.gameResource.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { id: true, resourceName: true, gameId: true, createdAt: true, updatedAt: true, game: { select: { serialId: true, title: true, coverImage: true } } },
    })
    const items: ActivityItemData[] = []
    for (const r of resources) {
      const edited = r.updatedAt > r.createdAt
      items.push({
        id: `res-${r.id}`,
        // 修改时间晚于创建时间 → 视为"编辑了资源"，否则为"添加了资源"
        kind: edited ? "resource_edited" : "resource_added",
        title: r.game?.title ? `在《${r.game.title}》下${edited ? "编辑了" : "添加了"}资源` : `${edited ? "编辑了" : "添加了"}资源`,
        description: r.resourceName || undefined,
        href: r.game?.serialId ? `/games/${r.game.serialId}?tab=resources` : undefined,
        coverImage: r.game?.coverImage || undefined,
        createdAt: r.updatedAt > r.createdAt ? r.updatedAt : r.createdAt,
      })
    }
    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    return { items: items.slice(0, limit) }
  },
}

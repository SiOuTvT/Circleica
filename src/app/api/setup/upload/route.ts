import { withHandler, json } from "@/lib/api-handler"
import { prisma } from "@/lib/prisma"
import { writeFile, mkdir } from "fs/promises"
import path from "path"
import { ValidationError, ForbiddenError, RateLimitError } from "@/lib/errors"
import crypto from "crypto"
import { checkRateLimit, rateLimits } from "@/lib/rate-limit"
import { assertSetupAuthorized } from "@/lib/setup-token"
import { sanitizeImage } from "@/lib/image-sanitize"

const MAX_SIZE = 2 * 1024 * 1024 // 2MB
// SVG 已移除 — 可嵌入脚本导致 XSS
const ALLOWED_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

export const POST = withHandler(async (req) => {
  // SEC-G 限流：初始化上传按 IP 限流。
  const rl = await checkRateLimit(rateLimits.setup)
  if (!rl.success) throw new RateLimitError(rateLimits.setup.message ?? "请求过于频繁，请稍后再试", rl.reset)

  // SEC-G 初始化令牌：与 /api/setup 同口径拒绝未授权调用（初始化 logo 也走 setup 令牌）。
  await assertSetupAuthorized(req)

  // 防止已初始化站点使用此接口
  const initialized = await prisma.siteSetting.findUnique({
    where: { key: "initialized" },
    select: { value: true },
  })
  if (initialized?.value === "true") {
    throw new ForbiddenError("站点已初始化，设置接口已锁定")
  }

  const formData = await req.formData()
  const file = formData.get("file") as File | null
  if (!file) throw new ValidationError("请选择文件")
  if (file.size > MAX_SIZE) throw new ValidationError("文件大小不能超过 2MB")
  const ext = ALLOWED_TYPES[file.type]
  if (!ext) throw new ValidationError("仅支持 PNG、JPEG、WebP、GIF 格式")

  const filename = `site-logo-${crypto.randomBytes(8).toString("hex")}.${ext}`
  const uploadDir = path.join(process.cwd(), "public", "uploads", "site")
  await mkdir(uploadDir, { recursive: true })

  const buffer = Buffer.from(await file.arrayBuffer())

  // 服务端消毒：剥离 EXIF/恶意元数据（站点 Logo 与公共上传同口径，不信任客户端字节）
  const sanitized = await sanitizeImage(buffer, file.type)
  await writeFile(path.join(uploadDir, filename), sanitized.buffer)

  const url = `/uploads/site/${filename}`
  return json({ url })
})

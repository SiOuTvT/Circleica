import sharp from "sharp"

/**
 * 上传图片服务端消毒（）
 *
 * 目的：EXIF（拍摄 GPS/设备/时间等隐私元数据）与潜在恶意元数据一律在服务端剥离。
 *
 * 策略：
 * - JPEG / PNG / WebP / AVIF：**服务端重编码**。sharp 不带 `withMetadata` 输出时，
 *   EXIF/XMP/ICCP 等元数据全部被丢弃（仅保留像素），同时 `.rotate()` 依据 EXIF 方向
 *   自动摆正，避免「剥离元数据后照片躺倒」的观感回退。重编码即消毒，格式签名保持一致。
 * - GIF：**直通不重编码**。sharp 重编码 GIF 会丢失动画帧（若启用多页输出又依赖 gifsicle
 *   且行为因平台而异），而 GIF 格式本身不携带 EXIF（仅 comment 扩展块，无执行能力），
 *   魔数签名已校验过真伪 → 无隐私元数据面可剥离，直通是安全与画质的最优折中。
 *
 * 本模块不判断「是否允许该类型」——白名单由调用方（route 的 UPLOAD.IMAGE_TYPES）在上游完成。
 */

/** 可重编码（EXIF 剥离）的类型 → sharp 输出格式 */
const REENCODE_FORMATS: Record<string, "jpeg" | "png" | "webp" | "avif"> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
}

export interface SanitizedImage {
  buffer: Buffer
  /** 消毒后实际存储的字节数（与文件头声明大小可能不同，供响应 size） */
  size: number
}

/**
 * 消毒上传图片：剥离 EXIF/恶意元数据。
 * @throws 图片损坏无法解码（重编码失败）时抛错，由调用方转 400
 */
export async function sanitizeImage(buffer: Buffer, mime: string): Promise<SanitizedImage> {
  const format = REENCODE_FORMATS[mime]
  if (!format) {
    // GIF 等不支持重编码的类型：签名校验 + sharp metadata 校验由调用方先行完成
    return { buffer, size: buffer.length }
  }

  // rotate() 无参 = 按 EXIF orientation 自动摆正（随后元数据整体丢弃）
  const out = await sharp(buffer).rotate().toFormat(format).toBuffer()
  return { buffer: out, size: out.length }
}

/** 消毒后再次确认可解码（防重编码环节的静默损坏） */
export async function assertDecodable(buffer: Buffer): Promise<void> {
  const meta = await sharp(buffer).metadata()
  if (!meta.width) throw new Error("undecodable")
}

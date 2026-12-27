/**
 * @jest-environment node
 *
 * 上传图片服务端消毒（EXIF 剥离）
 */
import sharp from "sharp"
import { sanitizeImage, assertDecodable } from "@/lib/image-sanitize"

/** 生成一张带 EXIF 方向（orientation=6）的 JPEG：剥离前必须躺倒，剥离后应被摆正 */
async function makeExifJpeg(): Promise<Buffer> {
  const svg = Buffer.from(
    `<svg width="40" height="20"><rect width="40" height="20" fill="#c0ffee"/></svg>`,
  )
  return sharp(svg).rotate(0).jpeg().withMetadata({ orientation: 6 }).toBuffer()
}

async function makePng(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer()
}

describe("sanitizeImage EXIF 剥离", () => {
  it("JPEG：重编码后 EXIF/方向元数据全部剥离，且 orientation 已被应用（不躺倒）", async () => {
    const src = await makeExifJpeg()
    // 前置校验：源图确实带 EXIF orientation=6（否则本测试毫无意义）
    const srcMeta = await sharp(src).metadata()
    expect(srcMeta.exif).toBeTruthy()

    const out = await sanitizeImage(src, "image/jpeg")
    const meta = await sharp(out.buffer).metadata()
    expect(meta.exif ?? null).toBeNull() // EXIF 剥离
    expect(meta.orientation ?? 1).toBe(1) // 方向已应用
    // orientation=6 应把 40x20 旋转为 20x40
    expect(meta.width).toBe(20)
    expect(meta.height).toBe(40)
    expect(out.size).toBe(out.buffer.length)
  })

  it("PNG：重编码后剥离元数据且尺寸保持", async () => {
    const src = await makePng()
    const out = await sanitizeImage(src, "image/png")
    const meta = await sharp(out.buffer).metadata()
    expect(meta.format).toBe("png")
    expect(meta.width).toBe(8)
    expect(meta.exif ?? null).toBeNull()
    expect(out.size).toBe(out.buffer.length)
  })

  it("GIF：直通不重编码（无 EXIF 面；重编码会丢动画帧）", async () => {
    // GIF89a 魔数头即可触发直通分支（不经 sharp 重编码）
    const gif = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00")
    const out = await sanitizeImage(gif, "image/gif")
    expect(out.buffer).toBe(gif) // 同一 buffer 引用 = 未重编码
    expect(out.size).toBe(gif.length)
  })

  it("不支持的类型（理论上白名单已在上游拦截）按直通处理", async () => {
    const buf = Buffer.from("whatever")
    const out = await sanitizeImage(buf, "image/bmp")
    expect(out.buffer).toBe(buf)
  })

  it("损坏图片重编码失败时抛错（由 route 转 400）", async () => {
    const broken = Buffer.from("GIF89a-not-a-real-image")
    await expect(sanitizeImage(broken, "image/jpeg")).rejects.toBeDefined()
  })

  it("assertDecodable：损坏图抛错，完好图通过", async () => {
    await expect(assertDecodable(Buffer.from("jpeg-not-real"))).rejects.toBeDefined()
    await expect(assertDecodable(await makePng())).resolves.toBeUndefined()
  })
})

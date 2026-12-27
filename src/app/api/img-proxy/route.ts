import { NextResponse } from "next/server"
import dns from "node:dns/promises"
import net from "node:net"
import {
  STATIC_ALLOWED_HOSTS,
  ALLOWED_PROXY_CONTENT_TYPES,
  MAX_PROXY_BYTES,
  MAX_PROXY_REDIRECTS,
  PROXY_FETCH_TIMEOUT_MS,
  resolveR2Hosts,
  isAllowedHost,
  isAllowedProxyContentType,
  buildProxyResponseHeaders,
} from "@/lib/img-proxy"

/**
 * 图片 CORS 代理
 *
 * 用途：外部图源（如 t.vndb.org）不带 `Access-Control-Allow-Origin` 头，
 *       html2canvas 等 Canvas 读取跨域图片时会失败（CORS taint）。
 *       本端点把外部图片拉回本站并以同源响应返回，附 CORS 头，供名片截图使用。
 *
 * 安全（加固）：
 *  - 仅允许白名单域名 + **本实例 R2 配置主机**（不再兜底任意 *.r2.dev，
 *    任何 Cloudflare 客户都能注册自己的 r2.dev 桶，开放代理面即 XSS/钓鱼跳板）
 *  - 限制单图大小（默认 20MB），防内存爆炸
 *  - Content-Type 必须精确命中图片白名单（SVG 显式拒绝：同源服务 SVG 即存储型 XSS 面）
 *  - **手动跟随重定向**：`redirect` 设为 `manual`，每一跳都重新校验协议 + 域名白名单 + DNS，
 *    杜绝「初始白名单域名 302 跳转到内网地址」的 SSRF 绕过
 *  - **DNS 重绑定防护**：每次请求解析目标主机名，拒绝任何解析到私有/环回/链路本地地址的记录
 *  - 响应附 CSP sandbox + nosniff：即便内容类型判定被绕过，脚本也无法执行
 */
export const runtime = "nodejs"

// R2 主机按实例配置解析（未配置 R2 时为空集 → *.r2.dev 不再被兜底放行）
const R2_HOSTS = resolveR2Hosts(process.env)

function assertPublicHost(hostname: string): Promise<void> {
  return dns.lookup(hostname, { all: true }).then((records) => {
    for (const r of records) {
      if (isPrivateIp(r.address)) throw new Error("private-ip")
    }
  }, () => {
    throw new Error("dns-resolve-failed")
  })
}

/** DNS 重绑定防护：判断一个 IP 是否为私有/环回/链路本地/保留地址 */
function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number)
    if (a === 10) return true // 10.0.0.0/8
    if (a === 127) return true // 环回
    if (a === 169 && b === 254) return true // 链路本地 169.254.0.0/16（云元数据）
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
    if (a === 192 && b === 168) return true // 192.168.0.0/16
    if (a === 0) return true // 0.0.0.0/8
    if (a >= 224) return true // 组播/保留
    return false
  }
  const v = ip.toLowerCase()
  if (v === "::1" || v === "::") return true
  if (v.startsWith("fe80")) return true // 链路本地
  if (v.startsWith("fc") || v.startsWith("fd")) return true // 唯一本地
  if (v.startsWith("::ffff:")) return isPrivateIp(v.slice("::ffff:".length)) // IPv4 映射
  return false
}

/**
 * 手动跟随重定向：每一跳都重新校验 协议 + 白名单域名 + DNS 重绑定，
 * 命中内网/非白名单即中止，杜绝 SSRF。
 */
async function fetchWithRedirectGuard(
  initial: URL,
): Promise<{ res: Response; finalUrl: URL }> {
  let current = initial
  for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop++) {
    if (current.protocol !== "https:" && current.protocol !== "http:") {
      throw new Error("bad-protocol")
    }
    if (!isAllowedHost(current.hostname, new Set(STATIC_ALLOWED_HOSTS), R2_HOSTS)) {
      throw new Error("host-not-allowed")
    }
    await assertPublicHost(current.hostname)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PROXY_FETCH_TIMEOUT_MS)
    let res: Response
    try {
      res = await fetch(current.toString(), {
        headers: {
          "User-Agent": "Circleica-ImageProxy/1.0",
          "Accept": ALLOWED_PROXY_CONTENT_TYPES.join(","),
        },
        // 关键：关闭自动跟随，由本函数逐跳校验
        redirect: "manual",
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location")
      if (!loc) throw new Error("redirect-no-location")
      // 以当前 URL 为基解析相对地址（含协议相对 //host 形式）
      current = new URL(loc, current)
      continue
    }
    return { res, finalUrl: current }
  }
  throw new Error("too-many-redirects")
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  const target = url.searchParams.get("url")

  if (!target) {
    return new Response("缺少 url 参数", { status: 400 })
  }

  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    return new Response("非法 url", { status: 400 })
  }

  try {
    const { res, finalUrl } = await fetchWithRedirectGuard(parsed)

    if (!res.ok) {
      return new Response("上游拉取失败", { status: res.status })
    }

    // 校验 Content-Type 必须精确命中图片白名单（SVG 显式拒绝）
    const contentType = res.headers.get("content-type") || ""
    if (!isAllowedProxyContentType(contentType)) {
      return new Response("非图片内容", { status: 415 })
    }

    // 限制大小（防内存爆炸）
    const contentLength = Number(res.headers.get("content-length") || 0)
    if (contentLength > MAX_PROXY_BYTES) {
      return new Response("图片过大", { status: 413 })
    }

    const buffer = await res.arrayBuffer()
    if (buffer.byteLength > MAX_PROXY_BYTES) {
      return new Response("图片过大", { status: 413 })
    }

    // 以同源响应返回，附 CORS 头（关键：让 html2canvas 可读取）
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: buildProxyResponseHeaders(contentType, finalUrl.origin),
    })
  } catch {
    // 上游超时 / DNS 重绑定 / 跳转到非白名单 / 解析失败 等统一返回 502
    return new Response("代理失败", { status: 502 })
  }
}

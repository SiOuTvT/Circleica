import { LayoutShiftGuard } from "@/components/layout-shift-guard"
import { LayoutWrapper } from "@/components/layout-wrapper"
import { Providers } from "@/components/providers"
import { ThemeScript } from "@/components/theme-script"
import { resolveThemeTokens } from "@/lib/theme-colors-shared"
import { DEFAULT_SETTINGS } from "@/components/theme-provider"
import { isSiteInitialized, getSiteName, getSiteDescription, getSiteLogo, getSiteSetting, getLogoMode } from "@/lib/site-settings"
import { waitForServiceConfig } from "@/lib/service-config"
import { checkSecurity } from "@/lib/security-check"
import { requireSiteBaseUrl } from "@/lib/site-url"
import type { Metadata, Viewport } from "next"
import { headers } from "next/headers"
import NextTopLoader from "nextjs-toploader"
import { SetupWizard } from "@/components/setup-wizard"
import { RippleController } from "@/components/ripple-controller"
import "./globals.css"

// 启动时安全检查（仅开发环境输出警告）
checkSecurity()

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
}

export async function generateMetadata(): Promise<Metadata> {
  let siteName = "Circleica"
  let siteDesc = "Circleica - 极客同人社区 | 完全免费开放的视觉小说档案库"
  let siteLogo: string | null = null

  try {
    ;[siteName, siteDesc, siteLogo] = await Promise.all([
      getSiteName(),
      getSiteDescription(),
      getSiteLogo(),
    ])
  } catch {
    // 构建期无数据库连接，使用默认值
  }

  const ogImages = siteLogo ? [siteLogo] : ["/opengraph-image"]

  return {
    title: "Circleica",
    description: siteDesc || "专注同人视觉小说资源收录",
    keywords: ["同人游戏", "东方Project", "月姬", "Fate", "同人", "二次元游戏", "Galgame"],
    authors: [{ name: siteName }],
    creator: siteName,
    // 生产环境缺失基址时在此抛错（canonical 等相对路径都相对它解析），
    // 绝不静默回退 localhost 污染全站 SEO —— 见 src/lib/site-url.ts
    metadataBase: new URL(requireSiteBaseUrl()),
    openGraph: {
      type: "website",
      locale: "zh_CN",
      siteName,
      description: siteDesc || "专注同人视觉小说资源收录",
      images: ogImages,
    },
    twitter: {
      card: "summary_large_image",
      description: siteDesc || "专注同人视觉小说资源收录",
      images: ogImages,
    },
    robots: {
      index: true,
      follow: true,
      googleBot: { index: true, follow: true },
    },
    alternates: {
      canonical: "/",
    },
  }
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // 等待服务配置从数据库加载完成（仅首次请求时阻塞，后续立即返回）
  await waitForServiceConfig()

  const initialized = await isSiteInitialized()

  // 权威主题色：走 unstable_cache（TTL 60s），后台改主题色时 updateSiteSettings 已 revalidateTag
  // 即时失效 → 写后立即生效，且不再每个请求直查 DB。
  // nonce：proxy.ts 每请求生成并写入请求头 x-nonce；此处读取后透传给 ThemeScript 内联脚本。
  // 读取 headers() 会令全站转为 dynamic 渲染 —— 这是 nonce CSP 的硬性前提（否则静态缓存页
  // 的 nonce 与响应头 nonce 不匹配 → 框架脚本被拦 → 白屏），正确性优先于静态缓存的微小幅能收益。
  const nonce = (await headers()).get("x-nonce") ?? ""
  // 主题四维设置（颜色 / 圆角 / 阴影 / 透明度）全部服务端直出：
  // 颜色走派生令牌 + <html> 内联 style；圆角 / 阴影 / 透明度写进三个 CSS 变量。
  // ThemeProvider 不再客户端回源 fetch /api/site-settings（其公开白名单不含 radius/shadow/alpha，
  // 且服务端内联已是权威值，回源纯冗余）。
  const themeColor = await getSiteSetting("themeColor", DEFAULT_SETTINGS.themeColor)
  const themeRadius = Number(await getSiteSetting("themeRadius", String(DEFAULT_SETTINGS.themeRadius))) || DEFAULT_SETTINGS.themeRadius
  const themeShadowIntensity =
    Number(await getSiteSetting("themeShadowIntensity", String(DEFAULT_SETTINGS.themeShadowIntensity))) ||
    DEFAULT_SETTINGS.themeShadowIntensity
  const themeAlpha = Number(await getSiteSetting("themeAlpha", String(DEFAULT_SETTINGS.themeAlpha))) || DEFAULT_SETTINGS.themeAlpha
  const initialSettings = { themeColor, themeRadius, themeShadowIntensity, themeAlpha }
  const t = resolveThemeTokens(themeColor)
  const themeStyle = `:root{--primary:${t.primary};--theme-color:${t.primary};--theme-color-hover:${t.primary};--theme-color-active:${t.primary};--clr-blue:${t.primary};--clr-sky:${t.accent};--ring:${t.ring};--clr-glow:${t.glow};--theme-radius:${themeRadius}px;--theme-shadow-intensity:${themeShadowIntensity / 100};--theme-alpha:${themeAlpha}%;}`
  // 内联 <html> style：元素内联样式优先级高于任何 :root 规则（含 globals.css 默认薄荷绿），
  // 首帧即正确主题色，彻底摆脱 <head> 级联顺序依赖，消除主题闪烁（FOUC）。
  const themeVars = {
    "--primary": t.primary,
    "--theme-color": t.primary,
    "--theme-color-hover": t.primary,
    "--theme-color-active": t.primary,
    "--clr-blue": t.primary,
    "--clr-sky": t.accent,
    "--ring": t.ring,
    "--clr-glow": t.glow,
    "--theme-radius": `${themeRadius}px`,
    "--theme-shadow-intensity": `${themeShadowIntensity / 100}`,
    "--theme-alpha": `${themeAlpha}%`,
  } as React.CSSProperties

  // 未初始化时：仍渲染完整 HTML + SessionProvider，但显示 Setup Wizard
  // 这样 Setup 中的 signIn() 可以正常工作
  if (!initialized) {
    return (
    <html lang="zh-CN" className="h-full antialiased" style={themeVars} suppressHydrationWarning>
      <head>
        <style dangerouslySetInnerHTML={{ __html: themeStyle }} />
        <ThemeScript nonce={nonce} />
      </head>
        <body className="min-h-screen bg-background text-foreground">
          <Providers initialSettings={initialSettings}>
            <div className="min-h-screen flex items-center justify-center p-4">
              <SetupWizard />
            </div>
          </Providers>
        </body>
      </html>
    )
  }

  const siteName = await getSiteName()
  const [logoMode, siteLogo] = await Promise.all([getLogoMode(), getSiteLogo()])

  return (
    <html lang="zh-CN" className="h-full antialiased" style={themeVars} suppressHydrationWarning>
      <head>
        <style dangerouslySetInnerHTML={{ __html: themeStyle }} />
        <ThemeScript nonce={nonce} />
      </head>
      <body className="min-h-full overflow-x-hidden bg-background text-foreground" suppressHydrationWarning>
        <LayoutShiftGuard />
        <RippleController />
        <NextTopLoader
          color="var(--primary)"
          initialPosition={0.08}
          crawlSpeed={200}
          height={3}
          crawl={true}
          showSpinner={false}
          easing="ease"
          speed={200}
          shadow="0 0 10px var(--primary),0 0 5px var(--primary)"
          zIndex={9999}
        />
        <Providers initialSettings={initialSettings}>
          <LayoutWrapper siteName={siteName} logoMode={logoMode} siteLogo={siteLogo}>
            {children}
          </LayoutWrapper>
        </Providers>
      </body>
    </html>
  )
}

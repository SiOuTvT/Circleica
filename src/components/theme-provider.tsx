"use client"

import { applyThemeTokens, resolveTokens } from "@/lib/theme-colors"
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"

export interface FullThemeSettings {
  themeColor: string
  themeRadius: number
  themeShadowIntensity: number
  themeAlpha: number
}

interface ThemeContextType {
  settings: FullThemeSettings
  setColor: (color: string) => void
  setRadius: (r: number) => void
  setShadowIntensity: (v: number) => void
  setAlpha: (v: number) => void
  applyAll: (s: FullThemeSettings) => void
}

export const DEFAULT_SETTINGS: FullThemeSettings = {
  themeColor: "#4C7E96",
  themeRadius: 12,
  themeShadowIntensity: 50,
  themeAlpha: 15,
}

const ThemeContext = createContext<ThemeContextType>({
  settings: DEFAULT_SETTINGS,
  setColor: () => {},
  setRadius: () => {},
  setShadowIntensity: () => {},
  setAlpha: () => {},
  applyAll: () => {},
})

export function useThemeSettings() {
  return useContext(ThemeContext)
}

// Legacy compat
export function useThemeColor() {
  const { settings, setColor } = useThemeSettings()
  return { themeColor: settings.themeColor, setThemeColor: setColor, presets: [], currentPreset: null }
}

function doApply(s: FullThemeSettings) {
  document.documentElement.setAttribute("data-theme", "custom")
  // 应用 Token（不自动派生颜色）
  applyThemeTokens(resolveTokens(s.themeColor))
  // 半径 / 阴影 / 透明度作为独立 CSS 变量
  document.documentElement.style.setProperty("--theme-radius", `${s.themeRadius}px`)
  document.documentElement.style.setProperty("--theme-shadow-intensity", `${s.themeShadowIntensity / 100}`)
  document.documentElement.style.setProperty("--theme-alpha", `${(s.themeAlpha ?? 15)}%`)
}

/**
 * 主题提供者（ThemeProvider）
 *
 * 主题四维设置（颜色 / 圆角 / 阴影 / 透明度）全部由服务端在根 layout 直出：
 * - 颜色：resolveThemeTokens 派生令牌经 <html> 内联 style + <style> 首帧即正确；
 * - 圆角 / 阴影 / 透明度：layout 直接写入 --theme-radius / --theme-shadow-intensity /
 *   --theme-alpha 三个 CSS 变量（见 layout.tsx 的 themeVars）。
 *
 * 因此本组件**不再做客户端回源 fetch**（此前 mount 时 GET /api/site-settings 有两个问题：
 * 1) dev 下 reactStrictMode 的 effect 双调用会让首个请求被自己的 cleanup abort 成
 *    net::ERR_ABORTED，每页一次纯噪声请求；2) /api/site-settings 的公开白名单
 *    PUBLIC_SETTING_KEYS 根本不含 themeRadius/themeShadowIntensity/themeAlpha，
 *    回源永远拿不到这三个值，颜色又已由服务端内联 —— 整条请求纯冗余）。
 * 服务端是权威来源：后台保存后 router.refresh() 会让 layout 重渲染并下发新值。
 */
export function ThemeProvider({
  children,
  initialSettings,
}: {
  children: ReactNode
  initialSettings?: FullThemeSettings
}) {
  const [settings, setSettings] = useState<FullThemeSettings>(initialSettings ?? DEFAULT_SETTINGS)

  // 水合后应用一次服务端下发的完整设置（幂等：变量值与服务端内联一致，无闪烁）。
  useEffect(() => {
    doApply(settings)
  }, [settings])

  // Re-apply on dark/light toggle
  useEffect(() => {
    const observer = new MutationObserver(() => doApply(settings))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
  }, [settings])

  const updateAndApply = useCallback((patch: Partial<FullThemeSettings>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch }
      doApply(next)
      return next
    })
  }, [])

  const setColor = useCallback((c: string) => updateAndApply({ themeColor: c }), [updateAndApply])
  const setRadius = useCallback((r: number) => updateAndApply({ themeRadius: r }), [updateAndApply])
  const setShadowIntensity = useCallback((v: number) => updateAndApply({ themeShadowIntensity: v }), [updateAndApply])
  const setAlpha = useCallback((v: number) => updateAndApply({ themeAlpha: v }), [updateAndApply])
  const applyAll = useCallback((s: FullThemeSettings) => {
    setSettings(s)
    doApply(s)
  }, [])

  const value = useMemo(() => ({ settings, setColor, setRadius, setShadowIntensity, setAlpha, applyAll }), [settings, setColor, setRadius, setShadowIntensity, setAlpha, applyAll])

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  )
}

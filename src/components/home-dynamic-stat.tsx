"use client"

import { useCallback, useEffect, useState } from "react"
import type { RotatingStat } from "@/lib/home-stats"

/** 轮播间隔：约 4s 一切，长到读得清、短到不显静态 */
const ROTATE_INTERVAL_MS = 4000

/** prefers-reduced-motion 查询（SSR 安全：仅在客户端读取） */
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/**
 * 轮播索引逻辑（纯 hook，组件可测）：
 * - 每 intervalMs 前进一档，末尾回绕
 * - paused（hover/focus）时挂起，恢复后从当前档继续
 * - reducedMotion（prefers-reduced-motion）时不自动轮播，保持首档
 */
export function useStatRotation(itemCount: number, opts?: { intervalMs?: number; paused?: boolean; reducedMotion?: boolean }) {
  const intervalMs = opts?.intervalMs ?? ROTATE_INTERVAL_MS
  const paused = opts?.paused ?? false
  const reducedMotion = opts?.reducedMotion ?? false
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (itemCount <= 1 || paused || reducedMotion) return
    const id = setInterval(() => {
      setIndex((i) => (i + 1) % itemCount)
    }, intervalMs)
    return () => clearInterval(id)
  }, [itemCount, paused, reducedMotion, intervalMs])

  const goTo = useCallback(
    (i: number) => {
      if (itemCount <= 0) return
      setIndex(((i % itemCount) + itemCount) % itemCount)
    },
    [itemCount],
  )

  return { index, goTo }
}

/**
 * 首页动态统计卡：替代「预留」占位，与相邻静态卡（home-announce-bar.tsx 的 stats.map）
 * 逐类一致 —— 同尺寸（flex-1 + min-w-[44%] sm:min-w-0）、同内边距、同字号字重字色、
 * 同标签样式（whitespace-nowrap + 单行省略）。轮播只换内容，版式与邻居完全相同。
 *
 * 行为：
 * - 每 ~4s 轮换一次指标，淡入 + 轻微上滑
 * - hover / 键盘 focus 暂停轮播（读得清、不闪）
 * - prefers-reduced-motion：不自动轮播，静态展示首档
 * - 无障碍：aria-live 区域播报当前指标（标签 + 数值）
 */
export function HomeDynamicStat({ items }: { items: RotatingStat[] }) {
  const [reducedMotion, setReducedMotion] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  // 跟随系统「减少动态」偏好变化（客户端挂载后读取）
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia(REDUCED_MOTION_QUERY)
    setReducedMotion(mq.matches)
    const onChange = () => setReducedMotion(mq.matches)
    mq.addEventListener?.("change", onChange)
    return () => mq.removeEventListener?.("change", onChange)
  }, [])

  const paused = hovered || focused
  const { index } = useStatRotation(items.length, { paused, reducedMotion })
  const item = items[index]

  const valueText = typeof item.value === "number" ? item.value.toLocaleString() : item.value

  return (
    <div
      className="flex-1 min-w-[44%] sm:min-w-0 rounded-xl bg-card border border-border px-3.5 py-2 text-center shadow-sm"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {/* 播报当前指标：轮播切换时屏幕阅读器读到「标签 数值」 */}
      <span aria-live="polite" className="sr-only">
        {item.label} {valueText}
      </span>
      <div key={item.key} className="animate-stat-fade-slide">
        <span className="text-2xl font-bold text-foreground tabular-nums">
          {valueText}
        </span>
        <p className="text-xs text-muted-foreground mt-1.5 font-medium whitespace-nowrap overflow-hidden text-ellipsis">
          {item.label}
        </p>
      </div>
    </div>
  )
}

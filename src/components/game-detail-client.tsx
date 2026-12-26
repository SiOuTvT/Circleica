"use client"

import { useEmotionalMessages } from "@/hooks/use-emotional-messages"
import { EmotionalIcon } from "@/components/emotional-icon"
import dynamic from "next/dynamic"
import { useSearchParams } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { useSession } from "next-auth/react"
import { toast } from "sonner"
import { apiFetchSafe } from "@/lib/api-client"
import { ROLE_LABELS } from "@/lib/role-labels"
import { IntroTab } from "./game-detail/intro-tab"
import { GameInfoList } from "./game-detail/game-info-list"
import { GameRating } from "./game-rating"
import { ReportDialog } from "./game-detail/report-dialog"
import { ResourceTab, type ResourceRailData } from "./game-detail/resource-tab"
import { UserActivityTimeline } from "@/components/user-activity-timeline"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { OverviewRow } from "./comment-section"
import { Plus } from "lucide-react"

/** 评论 */
const CommentSection = dynamic(() => import("./comment-section").then(m => ({ default: m.CommentSection })), {
  loading: () => <div className="mt-4 h-40 animate-pulse rounded-xl bg-muted" />,
  ssr: false,
})

type Creator = {
  id: string
  slug?: string | null
  name: string
  nameJa: string | null
  avatar: string | null
  role: string
}

type DownloadLink = { label: string; url: string }

type Comment = {
  id: string
  content: string
  imageUrl?: string
  likeCount: number
  createdAt: string
  /** 楼中楼：指向父评论 id，顶层评论为 null/undefined */
  parentId?: string | null
  user: { id: string; username: string; avatar: string | null }
}

type TagInfo = { name: string; color: string; groupName?: string }

const TABS = [
  { key: "intro" as const, label: "简介" },
  { key: "resource" as const, label: "资源" },
  { key: "comments" as const, label: "评论" },
]

const favMsgKeys = ["favorite_added", "favorite_removed"]

export default function GameDetailClient({
  description,
  allDescriptions,
  downloadLinks,
  creators,
  comments,
  gameId,
  gameTitle,
  favCount,
  gameTags,
  screenshots,
  originalWork,
  vndbId,
  releaseDate,
  gameDuration,
  studios,
  platforms,
  officialWebsite,
  languages,
  originalLanguage,
  ageRating,
  englishName,
  status,
  resourceTagColor,
  publisherId,
  resourceCount = 0,
}: {
  description: string
  allDescriptions?: { lang: string; label: string; text: string }[]
  downloadLinks: DownloadLink[]
  creators: Creator[]
  comments: Comment[]
  gameId: string
  gameTitle: string
  favCount: number
  gameTags?: TagInfo[]
  /** 截图：用于简介 tab 的截图网格（alt 文案用 gameTitle） */
  screenshots?: string[]
  originalWork?: string
  vndbId?: string
  releaseDate?: string
  gameDuration?: string
  studios?: { name: string; normalized: string; slug?: string | null; role?: string | null }[]
  platforms?: string[]
  officialWebsite?: string
  languages?: string[]
  originalLanguage?: string
  ageRating?: string
  englishName?: string
  status?: string
  resourceTagColor?: string
  publisherId?: string
  /** 资源数（服务端直出，简介 tab 的跳转锚点计数用；进入资源 tab 后仍以 API 回报为准） */
  resourceCount?: number
}) {
  const { data: session } = useSession()
  // A-8：个性化身份改由客户端 session 提供（页面已走 Data Cache），不进入缓存键。
  const isLoggedIn = !!session?.user
  const currentUserId = session?.user?.id
  const username = session?.user?.name
  const userAvatar = session?.user?.image ?? null

  const searchParams = useSearchParams()
  const [tab, setTab] = useState<"intro" | "resource" | "comments">(() => {
    const t = searchParams.get("tab")
    if (t === "resource" || t === "intro" || t === "comments") return t
    return "intro"
  })
  const [fav, setFav] = useState(false)
  const [favCnt, setFavCnt] = useState(favCount)
  const [commentCnt, setCommentCnt] = useState(comments.length)
  // 资源数：服务端直出初值（简介 tab 的锚点计数），进入资源 tab 后由 ResourceTab 回报精确值
  const [resourceCnt, setResourceCnt] = useState(resourceCount)
  // 右栏槽位内容：资源 tab 由 ResourceTab 回报，评论 tab 由 CommentSection 回报
  const [resourceRail, setResourceRail] = useState<ResourceRailData>({ activities: [], stats: [] })
  const [commentOverview, setCommentOverview] = useState<OverviewRow[]>([])
  const [favPending, setFavPending] = useState(false)
  const favAbortRef = useRef<AbortController | null>(null)
  const { messages: favMsgs } = useEmotionalMessages(favMsgKeys)
  const sliderRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  // 同步来自 GameDetailTopClient 的收藏状态变化
  useEffect(() => {
    function onFavChange(e: Event) {
      const detail = (e as CustomEvent).detail as { isFav: boolean }
      setFav(detail.isFav)
      setFavCnt((c) => detail.isFav ? c + 1 : Math.max(0, c - 1))
    }
    window.addEventListener("game-fav-change", onFavChange)
    return () => window.removeEventListener("game-fav-change", onFavChange)
  }, [])

  // A-8：个性化收藏状态改由客户端 API 拉取（页面已走 Data Cache），避免污染缓存键。
  useEffect(() => {
    let cancelled = false
    apiFetchSafe<{ isFav: boolean }>(`/api/games/${gameId}/personalization`)
      .then(({ ok, data }) => { if (ok && data && !cancelled) setFav(data.isFav) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [gameId])

  // 举报
  const [reportOpen, setReportOpen] = useState(false)
  const [reportSubmitting, setReportSubmitting] = useState(false)
  const handleReport = useCallback(async (reason: string) => {
    if (!reason || reportSubmitting) return
    setReportSubmitting(true)
    try {
      const { ok } = await apiFetchSafe(`/api/games/${gameId}/report`, {
        method: "POST",
        body: { reason },
      })
      if (ok) {
        toast.success("举报已提交，感谢反馈")
        setReportOpen(false)
      } else {
        toast.error("举报失败，请稍后重试")
      }
    } catch {
      toast.error("举报失败，请稍后重试")
    } finally {
      setReportSubmitting(false)
    }
  }, [gameId, reportSubmitting])

  // Sliding block animation - 使用 requestAnimationFrame 替代 useLayoutEffect 避免强制同步布局
  useEffect(() => {
    const updateSlider = () => {
      requestAnimationFrame(() => {
        const container = containerRef.current
        const slider = sliderRef.current
        if (!container || !slider) return
        const idx = TABS.findIndex(t => t.key === tab)
        const buttons = container.querySelectorAll<HTMLButtonElement>('[data-tab-btn]')
        const btn = buttons[idx]
        if (!btn) return
        const containerRect = container.getBoundingClientRect()
        const btnRect = btn.getBoundingClientRect()
        slider.style.width = `${btnRect.width}px`
        slider.style.transform = `translateX(${btnRect.left - containerRect.left - 2}px)`
      })
    }
    updateSlider()
  }, [tab])

  // 监听下载按钮切换 Tab 事件
  useEffect(() => {
    function handleSwitchTab(e: CustomEvent) {
      const tabName = e.detail
      if (tabName === "resource" || tabName === "intro" || tabName === "comments") {
        setTab(tabName as "intro" | "resource" | "comments")
      }
    }
    window.addEventListener("game-detail-switch-tab", handleSwitchTab as EventListener)
    return () => window.removeEventListener("game-detail-switch-tab", handleSwitchTab as EventListener)
  }, [])

  const toggleFav = useCallback(async () => {
    if (!isLoggedIn || favPending) return
    setFavPending(true)

    if (favAbortRef.current) favAbortRef.current.abort()
    const controller = new AbortController()
    favAbortRef.current = controller

    const prevFav = fav
    const prevCnt = favCnt
    setFav(!prevFav)
    setFavCnt(prevFav ? prevCnt - 1 : prevCnt + 1)

    try {
      const { ok, data } = await apiFetchSafe<{ isFav?: boolean; count?: number }>(`/api/games/${gameId}/favorite`, { method: "POST", signal: controller.signal })
      if (controller.signal.aborted) return
      // apiFetchSafe 返回完整响应体 { success, data: { isFav, count } }，需再解一层 data.data
      const inner = (data as unknown as { data?: { isFav?: boolean; count?: number } })?.data
      if (ok) {
        const newFav = inner?.isFav ?? prevFav
        const newCnt = inner?.count ?? prevCnt
        setFav(newFav)
        setFavCnt(newCnt)
        window.dispatchEvent(new CustomEvent("game-fav-change", { detail: { isFav: newFav } }))
        toast.success(newFav
          ? (favMsgs.favorite_added ? favMsgs.favorite_added.title : "已收藏")
          : (favMsgs.favorite_removed ? favMsgs.favorite_removed.title : "已取消收藏"), {
            icon: <EmotionalIcon emoji={newFav ? favMsgs.favorite_added?.emoji : favMsgs.favorite_removed?.emoji} className="h-4 w-4" />
          })
      } else {
        setFav(prevFav)
        setFavCnt(prevCnt)
      }
    } catch {
      if (!controller.signal.aborted) {
        setFav(prevFav)
        setFavCnt(prevCnt)
      }
    } finally {
      if (!controller.signal.aborted) setFavPending(false)
    }
  }, [isLoggedIn, favPending, fav, favCnt, gameId, favMsgs])


  return (
    <TooltipProvider>
    <div>
      {/* ══════ Tab 行：通栏独占一行（自身按内容宽贴左、带计数，不拉满）；
           间距只由外层（page.tsx 内容区上内边距）提供，这里不再自己叠 mt ══════ */}
      <div ref={containerRef}
        className="relative flex w-fit rounded-xl p-0.5"
        role="tablist"
        aria-label="游戏详情导航"
        style={{
          backgroundColor: "var(--tab-trough, var(--secondary))",
          boxShadow: "inset 0 1px 3px rgba(0,0,0,0.06)",
        }}>
            {/* 滑块 */}
            <div ref={sliderRef}
              className="absolute top-0.5 left-0 h-[calc(100%-4px)] rounded-xl transition-all duration-300 ease-out"
              aria-hidden="true"
              style={{
                backgroundColor: "var(--tab-active, var(--background))",
                boxShadow: "var(--shadow-2)",
              }}
            />
            {TABS.map((t) => (
              <button
                key={t.key}
                data-tab-btn
                role="tab"
                aria-selected={tab === t.key}
                aria-controls={`tabpanel-${t.key}`}
                id={`tab-${t.key}`}
                onClick={() => setTab(t.key)}
                className="relative z-10 inline-flex h-9 items-center rounded-xl px-4 text-sm font-semibold transition-colors duration-300"
                style={{
                  color: tab === t.key ? "var(--tab-active-text, var(--foreground))" : "var(--tab-inactive-text, var(--muted-foreground))",
                  fontWeight: tab === t.key ? 600 : 500,
                }}
              >
                {t.label}
                {/* 计数：0 也显示，用 11px muted 文本，不做色块 badge。
                    与 tab 名之间加「·」分隔，避免计数黏在 tab 名上读成「资源0」 */}
                {t.key !== "intro" && (
                  <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                    · {t.key === "resource" ? resourceCnt : commentCnt}
                  </span>
                )}
              </button>
            ))}
          </div>

      {/* ══════ 内容行：tabpanel 与右栏槽位同一个 flex 行（顶边对齐）══════ */}
      <div className="mt-4 flex flex-col gap-5 lg:flex-row lg:items-start">

        {/* ─── 左列: Tab 内容（三个 tab 下都占满剩余宽度）─── */}
        <div className="min-w-0 flex-1">
            {/* 游戏简介 — 提取至 IntroTab 组件 */}
            {tab === "intro" && (
              <div role="tabpanel" id="tabpanel-intro" aria-labelledby="tab-intro">
                <IntroTab
                  description={description}
                  allDescriptions={allDescriptions}
                  creators={creators}
                  gameTags={gameTags}
                  screenshots={screenshots}
                  gameTitle={gameTitle}
                  resourceCount={resourceCnt}
                  onJumpToResources={() => {
                    // 复用既有事件链路切 tab（与下载按钮一致），随后滚动到资源面板
                    window.dispatchEvent(new CustomEvent("game-detail-switch-tab", { detail: "resource" }))
                    setTimeout(() => {
                      document.getElementById("tabpanel-resource")?.scrollIntoView({ behavior: "smooth", block: "start" })
                    }, 260)
                  }}
                />
                {/* 评分 — 移动端（右栏槽位在窄屏排在下方，这里保持跟随简介内容） */}
                <div className="mt-3 rounded-2xl bg-card p-4 ring-1 ring-border lg:hidden">
                  <GameRating gameId={gameId} />
                </div>
              </div>
            )}

            {/* 游戏资源 */}
            {tab === "resource" && (
              <div role="tabpanel" id="tabpanel-resource" aria-labelledby="tab-resource" data-section="resources">
                <ResourceTab
                  downloadLinks={downloadLinks}
                  isLoggedIn={isLoggedIn}
                  isFav={fav}
                  favCount={favCnt}
                  onToggleFav={toggleFav}
                  roleLabels={ROLE_LABELS}
                  gameId={gameId}
                  currentUserId={currentUserId}
                  username={username}
                  userAvatar={userAvatar}
                  publisherId={publisherId}
                  resourceTagColor={resourceTagColor}
                  onResourceCountChange={setResourceCnt}
                  onRailChange={setResourceRail}
                />
              </div>
            )}

            {/* 评论 */}
            {tab === "comments" && (
              <div role="tabpanel" id="tabpanel-comments" aria-labelledby="tab-comments">
                <CommentSection
                  gameId={gameId}
                  comments={comments}
                  isLoggedIn={isLoggedIn}
                  currentUserId={currentUserId}
                  onCountChange={setCommentCnt}
                  onOverviewChange={setCommentOverview}
                />
              </div>
            )}
        </div>

        {/* ─── 右栏：整页唯一槽位（宽 360 恒定、x 恒定，内容随 tab 切换）；
             窄屏退化为跟在 tab 内容后面的整宽块 ─── */}
        <aside className="w-full shrink-0 lg:w-[360px]">
          {/* 简介 tab → 游戏档案卡 */}
          {tab === "intro" && (
            <div className="rounded-2xl bg-card p-6 ring-1 ring-border card-shadow">
              <GameInfoList
                showTitle
                data={{
                  releaseDate,
                  status,
                  studios,
                  gameDuration,
                  platforms,
                  officialWebsite,
                  languages,
                  originalLanguage,
                  ageRating,
                  englishName,
                  originalWork,
                  vndbId,
                  gameId,
                }}
              />
            </div>
          )}

          {/* 资源 tab → 资源动态 + 本游戏资源 */}
          {tab === "resource" && (
            <div className="space-y-3">
              <section className="rounded-xl bg-card p-4 ring-1 ring-border">
                <h3 className="text-[13px] font-semibold text-foreground">资源动态</h3>
                <div className="mt-2.5">
                  {resourceRail.activities.length === 0 ? (
                    <p className="text-[13px] text-muted-foreground">暂无动态</p>
                  ) : (
                    <UserActivityTimeline items={resourceRail.activities} compact />
                  )}
                </div>
              </section>

              <section className="rounded-xl bg-card p-4 ring-1 ring-border">
                <h3 className="text-[13px] font-semibold text-foreground">本游戏资源</h3>
                <div className="mt-1.5">
                  {resourceRail.stats.map((row) => (
                    <div
                      key={row.label}
                      className="flex items-center justify-between gap-2.5 border-t border-border py-1.5 text-[13px] first:border-t-0"
                    >
                      <span className="text-muted-foreground">{row.label}</span>
                      <span className="text-right font-semibold tabular-nums text-foreground">{row.value}</span>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent("game-detail-add-resource"))}
                  className="mt-2.5 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md bg-primary text-[13px] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                  添加资源
                </button>
              </section>
            </div>
          )}

          {/* 评论 tab → 评论概览 */}
          {tab === "comments" && (
            <section className="rounded-xl bg-card p-4 ring-1 ring-border">
              <h3 className="text-[13px] font-semibold text-foreground">评论概览</h3>
              <div className="mt-1.5">
                {commentOverview.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-2.5 border-t border-border py-1.5 text-[13px] first:border-t-0"
                  >
                    <span className="text-muted-foreground">{row.label}</span>
                    <span className="text-right font-semibold tabular-nums text-foreground">{row.value}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </aside>
      </div>

      <ReportDialog
        show={reportOpen}
        onClose={() => setReportOpen(false)}
        reportSubmitting={reportSubmitting}
        onSubmit={handleReport}
      />
    </div>
    </TooltipProvider>
  )
}
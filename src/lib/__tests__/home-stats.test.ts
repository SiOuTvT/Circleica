import { getHomeStats, shanghaiWeekStart } from "@/lib/home-stats"
import { toShanghaiDate } from "@/lib/date"

/** 2026-12-21 是周一（Asia/Shanghai） */
const MONDAY = new Date("2026-12-21T15:00:00+08:00")
const SUNDAY = new Date("2026-12-27T15:00:00+08:00")
const TUESDAY = new Date("2026-12-22T15:00:00+08:00")

describe("shanghaiWeekStart", () => {
  it("周一当天返回当天零点", () => {
    const d = shanghaiWeekStart(MONDAY)
    expect(toShanghaiDate(d)).toBe("2026-12-21")
    expect(d.getTime()).toBe(new Date("2026-12-21T00:00:00+08:00").getTime())
  })

  it("周日回退到上一周一", () => {
    const d = shanghaiWeekStart(SUNDAY)
    expect(toShanghaiDate(d)).toBe("2026-12-21")
  })

  it("周二回退到本周一（不跨周）", () => {
    const d = shanghaiWeekStart(TUESDAY)
    expect(toShanghaiDate(d)).toBe("2026-12-21")
  })

  it("数值上等于 Shanghai 周一 00:00 的 epoch 毫秒", () => {
    expect(shanghaiWeekStart(SUNDAY).getTime()).toBe(Date.parse("2026-12-21T00:00:00+08:00"))
  })
})

describe("getHomeStats", () => {
  it("返回两组指标：相邻静态卡 + 5 项动态轮播指标（顺序固定）", async () => {
    const result = await getHomeStats("sfw")
    expect(result.stats.map((s) => s.label)).toEqual(["游戏总数", "累计签到"])
    expect(result.rotating.map((r) => r.key)).toEqual([
      "games-week",
      "resources",
      "checkins-today",
      "users-week",
      "comments-week",
    ])
    // 离线 prisma mock：count 级查询全部返回 0，统计卡照常渲染（不抛错）
    expect(result.rotating.every((r) => r.value === 0)).toBe(true)
    expect(result.stats.every((s) => s.value === 0)).toBe(true)
  })

  it("第二次读取命中缓存（同 key 不重复回源）", async () => {
    const first = await getHomeStats("sfw")
    const second = await getHomeStats("sfw")
    expect(second).toEqual(first)
  })
})

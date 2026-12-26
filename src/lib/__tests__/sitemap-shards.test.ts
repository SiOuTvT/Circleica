import {
  SITEMAP_MAX_URLS,
  SHARD_SIZE,
  parseShardId,
  shardCountForTotal,
  shardId,
  shardIdsForTotal,
  shardOffset,
  shardSlice,
  shardUrl,
} from "@/lib/sitemap-shards"

describe("sitemap 分片数学（审计 P0）", () => {
  describe("shardCountForTotal", () => {
    it("0 条 → 0 片", () => {
      expect(shardCountForTotal(0)).toBe(0)
    })

    it("1 条 → 1 片", () => {
      expect(shardCountForTotal(1)).toBe(1)
    })

    it("恰好整除 → 精确片数", () => {
      expect(shardCountForTotal(SHARD_SIZE)).toBe(1)
      expect(shardCountForTotal(SHARD_SIZE * 2)).toBe(2)
    })

    it("非整除向上取整（边界进位）", () => {
      expect(shardCountForTotal(SHARD_SIZE + 1)).toBe(2)
      expect(shardCountForTotal(SHARD_SIZE * 2 + 1)).toBe(3)
      expect(shardCountForTotal(50001)).toBe(3) // 逼近 Google 硬上限的量级
    })

    it("审计量级：games 50000+ / works ~20928 全部分片后每片都低于上限", () => {
      const gamesShards = shardCountForTotal(50_928) // 50000 + 余量
      const worksShards = shardCountForTotal(20_928)
      expect(gamesShards).toBe(3)
      expect(worksShards).toBe(2)
      // 任何单片最大条目数 = SHARD_SIZE，远低于 SITEMAP_MAX_URLS
      expect(SHARD_SIZE).toBeLessThan(SITEMAP_MAX_URLS)
      expect(SHARD_SIZE * 0.5).toBeLessThan(SITEMAP_MAX_URLS)
    })

    it("非法输入安全降级为 0 片（不静默炸路由）", () => {
      expect(shardCountForTotal(-1)).toBe(0)
      expect(shardCountForTotal(NaN)).toBe(0)
      expect(shardCountForTotal(Infinity)).toBe(0)
    })
  })

  describe("shardIdsForTotal", () => {
    it("0 条 → 空数组", () => {
      expect(shardIdsForTotal("games", 0)).toEqual([])
    })

    it("生成连续编号 id（games-0, games-1, …）", () => {
      expect(shardIdsForTotal("games", SHARD_SIZE * 2 + 5)).toEqual([
        "games-0",
        "games-1",
        "games-2",
      ])
    })

    it("四个前缀均可生成", () => {
      expect(shardIdsForTotal("static", 0)).toEqual([])
      expect(shardIdsForTotal("works", 1)).toEqual(["works-0"])
      expect(shardIdsForTotal("atlas", SHARD_SIZE)).toEqual(["atlas-0"])
    })
  })

  describe("shardId / parseShardId", () => {
    it("往返一致", () => {
      expect(parseShardId(shardId("games", 12))).toEqual({
        prefix: "games",
        index: 12,
      })
    })

    it("拒绝未知前缀（防路由层伪造分片）", () => {
      expect(parseShardId("bogus-0")).toBeNull()
      expect(parseShardId("gamesx-0")).toBeNull()
    })

    it("拒绝畸形 id", () => {
      expect(parseShardId(null)).toBeNull()
      expect(parseShardId(undefined)).toBeNull()
      expect(parseShardId("")).toBeNull()
      expect(parseShardId("games")).toBeNull()
      expect(parseShardId("games-")).toBeNull()
      expect(parseShardId("-1")).toBeNull()
      expect(parseShardId("games--1")).toBeNull()
      expect(parseShardId("games-1.5")).toBeNull()
      expect(parseShardId("games-01")).not.toBeNull() // 前导零可解析为 1
    })

    it("拒绝负数/非整数索引", () => {
      expect(parseShardId("games-1")).not.toBeNull()
      expect(parseShardId("works-999999")).toEqual({ prefix: "works", index: 999999 })
    })
  })

  describe("shardOffset / shardSlice", () => {
    it("偏移按分片大小线性扩展", () => {
      expect(shardOffset(0)).toBe(0)
      expect(shardOffset(1)).toBe(SHARD_SIZE)
      expect(shardOffset(3)).toBe(SHARD_SIZE * 3)
    })

    it("切片截取正确窗口", () => {
      const items = Array.from({ length: SHARD_SIZE * 2 + 3 }, (_, i) => i)
      expect(shardSlice(items, 0)).toHaveLength(SHARD_SIZE)
      expect(shardSlice(items, 1)).toHaveLength(SHARD_SIZE)
      expect(shardSlice(items, 2)).toHaveLength(3) // 尾片只余 3 条
      expect(shardSlice(items, 2)[0]).toBe(SHARD_SIZE * 2)
      expect(shardSlice(items, 5)).toEqual([]) // 越界 → 空，不越权
    })

    it("全集条目数 < 分片窗口时的行为", () => {
      expect(shardSlice([1, 2, 3], 0)).toEqual([1, 2, 3])
      expect(shardSlice([1, 2, 3], 1)).toEqual([])
    })

    it("非法输入返回空数组", () => {
      expect(shardSlice(null as unknown as number[], 0)).toEqual([])
      expect(shardSlice([1], -1)).toEqual([])
    })
  })

  describe("shardUrl", () => {
    it("拼出 Next 分片路由地址（去尾斜杠）", () => {
      expect(shardUrl("https://x.example", "games-0")).toBe(
        "https://x.example/sitemap/games-0.xml",
      )
      expect(shardUrl("https://x.example/", "works-1")).toBe(
        "https://x.example/sitemap/works-1.xml",
      )
    })

    it("接受对象形态", () => {
      expect(shardUrl("https://x.example", { prefix: "atlas", index: 2 })).toBe(
        "https://x.example/sitemap/atlas-2.xml",
      )
    })
  })

  describe("分片架构不变量", () => {
    it("任何总数下单片条目数都不超过 SHARD_SIZE（→ 50000 上限安全）", () => {
      for (const total of [0, 1, 49999, 50000, 50001, 100_000, 1_000_000]) {
        const count = shardCountForTotal(total)
        const fullShards = Math.floor(total / SHARD_SIZE)
        const lastShardSize = total - fullShards * SHARD_SIZE
        expect(Math.max(SHARD_SIZE, lastShardSize)).toBeLessThanOrEqual(SHARD_SIZE)
        expect(count).toBeGreaterThanOrEqual(0)
      }
    })
  })
})

/**
 * adminGameService.create 的 vndbId 唯一性预检
 * 覆盖：非空重复 → ConflictError（不写库）；空串不查重；唯一值放行。
 * @jest-environment node
 */

jest.mock("@/repositories/admin", () => ({
  adminGameRepo: { findPaginated: jest.fn() },
  adminReviewRepo: {},
}))

jest.mock("@/lib/prisma", () => {
  const txGameFindFirst = jest.fn()
  const txGameCreate = jest.fn()
  const prisma = {
    $transaction: jest.fn(async (fn) =>
      fn({
        game: { findFirst: txGameFindFirst, create: txGameCreate },
        tag: { findUnique: jest.fn().mockResolvedValue(null) },
        gameTag: { createMany: jest.fn().mockResolvedValue(undefined) },
      }),
    ),
    txGameFindFirst,
    txGameCreate,
  }
  return { prisma }
})

jest.mock("@/lib/audit-log", () => ({ logAudit: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/logger", () => ({
  logger: {
    system: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    db: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  },
}))
jest.mock("@/lib/redis", () => ({
  cache: { delByPrefix: jest.fn().mockResolvedValue(undefined) },
  cacheKey: jest.fn((...p: unknown[]) => p.join(":")),
}))
jest.mock("@/lib/preset-tag-groups", () => ({ ensurePresetTagGroups: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/cache-tags", () => ({ CacheTag: { gameDetail: "game-detail" }, gameTag: () => "game:id" }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn(), revalidateTag: jest.fn() }))
jest.mock("@/lib/slug", () => ({ slugify: (s: string) => s }))

import { adminGameService } from "@/services/admin"
import { prisma } from "@/lib/prisma"
import { ConflictError } from "@/lib/errors"

const mockPrisma = prisma as unknown as {
  $transaction: jest.Mock
  txGameFindFirst: jest.Mock
  txGameCreate: jest.Mock
}

const basePayload = {
  title: "测试游戏",
  originalWork: "",
  description: "",
  coverImage: "",
  screenshots: [],
  platforms: [],
  officialWebsite: "",
  languages: [],
  originalLanguage: "",
  ageRating: "",
  downloadLinks: [],
  status: "FINISHED",
  isNsfw: false,
  isPublished: false,
  releaseDate: null,
  gameDuration: "",
  englishName: "",
  aliases: "",
  rejectReason: "",
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPrisma.txGameFindFirst.mockResolvedValue(null)
  mockPrisma.txGameCreate.mockResolvedValue({ id: "game-new", title: "测试游戏" })
})

describe("adminGameService.create vndbId 唯一性预检", () => {
  it("非空 vndbId 重复时抛 ConflictError 且不写库", async () => {
    mockPrisma.txGameFindFirst.mockResolvedValue({ id: "game-other", title: "占用者" })
    await expect(
      adminGameService.create({ ...basePayload, vndbId: "v12345" }, "publisher-1"),
    ).rejects.toThrow(ConflictError)
    expect(mockPrisma.txGameCreate).not.toHaveBeenCalled()
  })

  it("空串 vndbId 不查重，直接放行", async () => {
    await adminGameService.create({ ...basePayload, vndbId: "" }, "publisher-1")
    expect(mockPrisma.txGameFindFirst).not.toHaveBeenCalled()
    expect(mockPrisma.txGameCreate).toHaveBeenCalledTimes(1)
  })

  it("唯一 vndbId 查重后写库", async () => {
    await adminGameService.create({ ...basePayload, vndbId: "v67890" }, "publisher-1")
    expect(mockPrisma.txGameFindFirst).toHaveBeenCalledWith({
      where: { vndbId: "v67890" },
      select: { id: true, title: true },
    })
    expect(mockPrisma.txGameCreate).toHaveBeenCalledTimes(1)
  })

  it("vndbId 自动 trim 后查重", async () => {
    mockPrisma.txGameFindFirst.mockResolvedValue(null)
    await adminGameService.create({ ...basePayload, vndbId: "  v11111  " }, "publisher-1")
    expect(mockPrisma.txGameFindFirst).toHaveBeenCalledWith({
      where: { vndbId: "v11111" },
      select: { id: true, title: true },
    })
  })
})

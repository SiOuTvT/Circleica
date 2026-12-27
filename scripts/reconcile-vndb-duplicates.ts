/**
 * Game.vndbId 重复对账（只读，绝不改数据）
 *
 * 迁移 20261227200000 会在存在重复时中止：
 *   Game.vndbId 存在 % 组重复值，加唯一索引前必须先人工合并。
 * 本脚本先跑一遍，输出重复组明细，供人工合并后再执行迁移。
 *
 * 用法：npx tsx scripts/reconcile-vndb-duplicates.ts
 */
import { realPrisma as prisma } from "@/lib/prisma"

async function main() {
  const dupGroups = (await prisma.$queryRawUnsafe(
    `SELECT "vndbId", COUNT(*)::int AS cnt, array_agg("id") AS ids
     FROM "Game" WHERE "vndbId" <> '' GROUP BY "vndbId" HAVING COUNT(*) > 1
     ORDER BY cnt DESC`,
  )) as Array<{ vndbId: string; cnt: number; ids: string[] }>

  if (dupGroups.length === 0) {
    console.log("[reconcile-vndb-duplicates] 无重复 vndbId，可安全执行 迁移")
    return
  }
  console.log(`[reconcile-vndb-duplicates] 发现 ${dupGroups.length} 组重复：`)
  for (const g of dupGroups) {
    console.log(`  vndbId=${g.vndbId} × ${g.cnt} 行 ids=${g.ids.join(",")}`)
  }
  console.log("=> 请人工合并（保留 serialId 较小者的字段、转移收藏/资源后删除其余），再执行迁移")
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error("[reconcile-vndb-duplicates] 失败", e)
    await prisma.$disconnect()
    process.exit(1)
  })

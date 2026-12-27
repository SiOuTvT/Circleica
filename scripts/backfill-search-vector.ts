/**
 * searchVector 回填脚本（默认 dry-run，--apply 才写库）
 *
 * 覆盖：title / originalWork / englishName / aliases / 制作组名（GameStudio→Studio.displayName），
 * 与迁移 20261227200000 的触发器口径完全一致（触发器已负责增量，这里修存量与触发器之前的漂移）。
 *
 * 行为：
 *   1. 统计将变化的行数（dry-run 默认，只 SELECT 不 UPDATE）。
 *   2. --apply 时按新口径 UPDATE，结果稳定可重放（幂等）。
 *   3. 事务：单条 UPDATE 整体提交，失败回滚不留下半新半旧。
 *
 * 用法：
 *   npx tsx scripts/backfill-search-vector.ts           # dry-run：只报告
 *   npx tsx scripts/backfill-search-vector.ts --apply   # 实际回填
 */
import { realPrisma as prisma } from "@/lib/prisma"

const APPLY = process.argv.includes("--apply")

/** 与迁移触发器一致的口径：五段文本用空格拼接后 to_tsvector('simple') */
const VECTOR_SQL = `to_tsvector('simple',
  coalesce("title", '') || ' ' ||
  coalesce("originalWork", '') || ' ' ||
  coalesce("englishName", '') || ' ' ||
  coalesce("aliases", '') || ' ' ||
  coalesce((SELECT COALESCE(string_agg(s."displayName", ' '), '')
           FROM "GameStudio" gs JOIN "Studio" s ON s.id = gs."studioId"
           WHERE gs."gameId" = "Game"."id"), '')
)::text`

async function main() {
  const total = await prisma.game.count()
  const stale = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(*)::int AS n FROM "Game"
     WHERE "searchVector" IS DISTINCT FROM (${VECTOR_SQL})`,
  )) as { n: number }[]

  console.log(`[backfill-search-vector] 总行数=${total} 与新口径不一致=${stale[0]?.n ?? 0}（dry-run=${!APPLY}）`)
  if ((stale[0]?.n ?? 0) === 0) {
    console.log("[OK] 全部一致，无需回填")
    return
  }
  if (!APPLY) {
    console.log("DRY-RUN：仅报告，未写库。确认无误后加 --apply 执行回填。")
    const samples = (await prisma.$queryRawUnsafe(
      `SELECT id, title FROM "Game"
       WHERE "searchVector" IS DISTINCT FROM (${VECTOR_SQL})
       LIMIT 10`,
    )) as { id: string; title: string }[]
    for (const s of samples) console.log(`   id=${s.id} 《${s.title}》`)
    return
  }
  const updated = (await prisma.$executeRawUnsafe(
    `UPDATE "Game" SET "searchVector" = (${VECTOR_SQL})`,
  )) as number
  console.log(`[FIXED] 已按新口径回填 ${updated} 行`)
  const remaining = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(*)::int AS n FROM "Game" WHERE "searchVector" IS DISTINCT FROM (${VECTOR_SQL})`,
  )) as { n: number }[]
  console.log(`[verify] 回填后不一致行数=${remaining[0]?.n ?? "?"}（应为 0；非 0 说明存在并发写入或口径漂移，需人工排查）`)
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error("[backfill-search-vector] 失败", e)
    await prisma.$disconnect()
    process.exit(1)
  })

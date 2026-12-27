-- 数据完整性批处理（P1 系列）
-- 1) Game.vndbId 唯一约束（仅非空值；空串大量存在，全列唯一会误伤）
-- 2) AuditLog.userId 外键 Cascade → SetNull（删除用户保留审计轨迹）
-- 3) Game.searchVector 触发器扩展（aliases + 制作组名），并回填存量
-- 注：counters 对账脚本 scripts/reconcile-counters.ts 已存在（dry-run 默认），本迁移不涉及计数。

-- ============================================================
-- 1) Game.vndbId 部分唯一索引（只约束非空值）
--    安全性：加索引前先查重，重复即中止（不静默合并数据）。
--    幂等：索引 IF NOT EXISTS；查重用守卫块，重复存在时 RAISE 阻止重复施加约束失败。
-- ============================================================
DO $$
DECLARE
  dup_groups integer;
BEGIN
  SELECT COUNT(*) INTO dup_groups
  FROM (
    SELECT "vndbId" FROM "Game" WHERE "vndbId" <> '' GROUP BY "vndbId" HAVING COUNT(*) > 1
  ) d;
  IF dup_groups > 0 THEN
    RAISE EXCEPTION 'Game.vndbId 存在 % 组重复值，加唯一索引前必须先人工合并（详见迁移注释跑 scripts/reconcile-vndb-duplicates.ts 对账）', dup_groups
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

-- PG 的部分唯一索引（schema.prisma 无法表达，沿用本仓库既有 raw-SQL 迁移先例）
CREATE UNIQUE INDEX IF NOT EXISTS "Game_vndbId_not_empty_unique_idx"
  ON "Game" ("vndbId") WHERE "vndbId" <> '';

-- ============================================================
-- 2) AuditLog.userId：NOT NULL → 可空；外键 CASCADE → SET NULL
--    目标：删除用户时审计日志不随行级联消失，userId 置 NULL，轨迹保留。
--    幂等：改列可空可重放；约束按 conname 守卫，存在则先删后加。
-- ============================================================
ALTER TABLE "AuditLog" ALTER COLUMN "userId" DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AuditLog_userId_fkey') THEN
    ALTER TABLE "AuditLog" DROP CONSTRAINT "AuditLog_userId_fkey";
  END IF;
  ALTER TABLE "AuditLog"
    ADD CONSTRAINT "AuditLog_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
END
$$;

-- ============================================================
-- 3) searchVector 覆盖扩展 + 回填
--    覆盖：title / originalWork / englishName / aliases / 制作组名（社团，GameStudio→Studio）
--    幂等：FUNCTION OR REPLACE、TRIGGER 先删后建、回填 UPDATE 结果稳定可重放。
-- ============================================================

-- 3a. 通用刷新函数（Game 行级触发器回调用；GameStudio 变更后补刷父 Game）
CREATE OR REPLACE FUNCTION game_search_vector_refresh(g_id text) RETURNS void AS $$
BEGIN
  UPDATE "Game" SET "searchVector" = to_tsvector('simple',
    coalesce("title", '') || ' ' ||
    coalesce("originalWork", '') || ' ' ||
    coalesce("englishName", '') || ' ' ||
    coalesce("aliases", '') || ' ' ||
    coalesce((SELECT COALESCE(string_agg(s."displayName", ' '), '')
              FROM "GameStudio" gs JOIN "Studio" s ON s.id = gs."studioId"
              WHERE gs."gameId" = g_id), '')
  )::text
  WHERE "id" = g_id;
END;
$$ LANGUAGE plpgsql;

-- 3b. Game 触发器：insert / 关键文本字段 update 时重算（覆盖 aliases）
CREATE OR REPLACE FUNCTION game_search_vector_update() RETURNS trigger AS $$
BEGIN
  NEW."searchVector" := to_tsvector('simple',
    coalesce(NEW."title", '') || ' ' ||
    coalesce(NEW."originalWork", '') || ' ' ||
    coalesce(NEW."englishName", '') || ' ' ||
    coalesce(NEW."aliases", '') || ' ' ||
    coalesce((SELECT COALESCE(string_agg(s."displayName", ' '), '')
              FROM "GameStudio" gs JOIN "Studio" s ON s.id = gs."studioId"
              WHERE gs."gameId" = NEW."id"), '')
  )::text;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS game_search_vector_trigger ON "Game";
CREATE TRIGGER game_search_vector_trigger
  BEFORE INSERT OR UPDATE OF "title", "originalWork", "englishName", "aliases"
  ON "Game"
  FOR EACH ROW
  EXECUTE FUNCTION game_search_vector_update();

-- 3c. GameStudio 变更后补刷父 Game（制作组增删不触 Game 行，需显式刷新）
CREATE OR REPLACE FUNCTION game_studio_search_vector_refresh_trigger_fn() RETURNS trigger AS $$
BEGIN
  PERFORM game_search_vector_refresh(COALESCE(NEW."gameId", OLD."gameId"));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS game_studio_search_vector_refresh_trigger ON "GameStudio";
CREATE TRIGGER game_studio_search_vector_refresh_trigger
  AFTER INSERT OR UPDATE OR DELETE ON "GameStudio"
  FOR EACH ROW
  EXECUTE FUNCTION game_studio_search_vector_refresh_trigger_fn();

-- 3d. 回填存量（结果稳定，重放无副作用）
UPDATE "Game" SET "searchVector" = to_tsvector('simple',
  coalesce("title", '') || ' ' ||
  coalesce("originalWork", '') || ' ' ||
  coalesce("englishName", '') || ' ' ||
  coalesce("aliases", '') || ' ' ||
  coalesce((SELECT COALESCE(string_agg(s."displayName", ' '), '')
            FROM "GameStudio" gs JOIN "Studio" s ON s.id = gs."studioId"
            WHERE gs."gameId" = "Game"."id"), '')
)::text;

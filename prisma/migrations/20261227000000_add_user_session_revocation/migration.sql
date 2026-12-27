-- 会话吊销支持
-- banned：管理员封禁（登录 + 既有会话全部失效）；tokenVersion：密码变更计数（JWT 内版本失配即吊销）。
-- 全部带默认值，历史行自动回填；幂等守卫避免重复执行报错。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid
                 WHERE c.relname = 'User' AND a.attname = 'banned' AND a.attnum > 0) THEN
    ALTER TABLE "User" ADD COLUMN "banned" BOOLEAN NOT NULL DEFAULT false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid
                 WHERE c.relname = 'User' AND a.attname = 'banReason' AND a.attnum > 0) THEN
    ALTER TABLE "User" ADD COLUMN "banReason" TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid
                 WHERE c.relname = 'User' AND a.attname = 'tokenVersion' AND a.attnum > 0) THEN
    ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 1;
  END IF;
END
$$;

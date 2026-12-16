-- 0014_backfill_onboarding.sql
-- ---------------------------------------------------------------------------
-- 存量工作区不回填「首次引导」
--
-- 0013 之后 onboarding_done_at 默认 null = 「该给这个工作区看引导」。
-- 但 0013 之前就存在的工作区（作者自己 7 个库、访客工作区等）早就用惯了，
-- 给他们弹引导只会显得莫名其妙。
--
-- 判定口径：已经建过知识库的工作区 = 不是新手，直接标记成已看过。
-- 新注册用户确认邮箱时才有第一个库，那时这条 UPDATE 早跑完了，不受影响。
-- ---------------------------------------------------------------------------

update workspaces w
   set onboarding_done_at = coalesce(w.onboarding_done_at, w.created_at)
 where w.onboarding_done_at is null
   and exists (select 1 from domains d where d.workspace_id = w.id);

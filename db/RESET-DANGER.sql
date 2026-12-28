-- ============================================================================
-- Skill Arena · 重置（危险：会删掉所有数据）
-- ============================================================================
-- 只有你想「推倒重来」时才执行。执行完请按顺序重跑：
--   db/schema.sql → db/migrations/*.sql（升序）
-- ============================================================================

drop view  if exists leaderboard;
drop view  if exists scenario_stats;
drop view  if exists technique_rating_stats;
drop view  if exists tag_usage_stats;

drop table if exists battles         cascade;
drop table if exists technique_parts cascade;
drop table if exists ratings    cascade;
drop table if exists techniques cascade;
drop table if exists tags       cascade;

drop function if exists battles_recompute_stmt();
drop function if exists technique_parts_check_cycle();
drop function if exists arena_recompute_scenario(text);
drop function if exists arena_rebuild_all_ratings();
drop function if exists arena_k_factor(integer);
drop function if exists battles_normalize();
drop function if exists techniques_normalize_tags();
drop function if exists touch_updated_at();
drop function if exists app_allowed_email();
drop function if exists app_is_allowed();

select 'reset done' as status;

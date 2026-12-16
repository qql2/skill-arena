-- 0015_reap_empty_default.sql
-- 「默认知识库」让 0010 的回收失效了，这里把它修好
-- ---------------------------------------------------------------------------
-- 0013 之后，用户确认邮箱的瞬间就会自动建一个默认库「我的技巧」。于是 0010 里
-- 「成员已空 且 没有任何 domain」这个条件几乎永远不成立 —— 每间空房都躺着一个空库，
-- 删测试账号会留下孤儿工作区（2026-12-13 用 admin API 删 `shot1213b@…` 时复现）。
--
-- 新口径：成员已空 且 所有库里都没有内容（技巧/对战/标签/复习卡）才删。
-- 判空只看这四张表：其余（ratings / pair_flags / excluded_combos / technique_parts /
-- review_logs）都派生自它们，清空后重建没有信息损失。
--
-- 回滚：重跑 0010 的 create or replace function 段即可。

create or replace function app_reap_workspace()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  -- 成员表里指向已不存在用户的脏行先清掉
  delete from workspace_members m
  where not exists (select 1 from auth.users u where u.id = m.user_id);

  -- 成员已空、且所有库都空的（默认库不算内容）
  delete from workspaces w
  where not exists (select 1 from workspace_members m where m.workspace_id = w.id)
    and not exists (
      select 1
      from domains d
      where d.workspace_id = w.id
        and (
          exists (select 1 from techniques t where t.domain_id = d.id)
          or exists (select 1 from battles b where b.domain_id = d.id)
          or exists (select 1 from tags g where g.domain_id = d.id)
          or exists (select 1 from review_cards r where r.domain_id = d.id)
        )
    );

  return null;
end;
$$;

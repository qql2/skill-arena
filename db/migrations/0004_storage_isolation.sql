-- ============================================================================
-- 0004 · 图片存储按工作区隔离
-- ============================================================================
-- 问题：桶 skill-arena 的写策略只判「桶名 + 邮箱白名单」，路径不参与判定
--       （db/migrate-2026-11-30-image-upload-auth.sql:47-48 的注释也承认）。
--       任何登录用户只要知道某个 technique uuid，就能覆盖或删除别人的封面/配图。
-- 做法：写策略改成「路径要能解析到一个我有写权限的知识库」。
--
-- 桶内路径约定（src/db/image-paths.js）：
--   techniques/<technique uuid>/cover.<ext>
--   domains/<domain id>/cover.<ext>
-- 读保持公开（配图不是敏感数据，前端 <img> 直接引 URL，改签名 URL 会拖慢首屏）。
--
-- 幂等：create or replace / 先 drop 后建策略 / 桶用 on conflict do nothing
-- 回滚：drop policy 0004 的三条，重新执行 db/migrate-2026-11-30-image-upload-auth.sql
-- 依赖：0001（workspaces）、0003（app_can_write_domain）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 桶（staging 等新库需要；生产上已存在则跳过）
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'skill-arena', 'skill-arena', true,
  5242880,
  array['image/webp', 'image/jpeg', 'image/png', 'image/gif']
)
on conflict (id) do nothing;


-- ---------------------------------------------------------------------------
-- 2. 路径 → 归属 的判定
-- ---------------------------------------------------------------------------
create or replace function app_can_write_object(p_name text) returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  parts text[];
  v_tech uuid;
  v_dom  text;
begin
  if p_name is null or btrim(p_name) = '' then
    return false;
  end if;
  if app_is_service() then
    return true;   -- AI 通道（saa image-upload）走 service_role
  end if;

  parts := string_to_array(p_name, '/');
  if array_length(parts, 1) < 2 then
    return false;
  end if;

  if parts[1] = 'techniques' then
    begin
      v_tech := parts[2]::uuid;
    exception when others then
      return false;   -- 路径里的 id 不是 uuid：不认
    end;
    select t.domain_id into v_dom from techniques t where t.id = v_tech;
    return app_can_write_domain(v_dom);

  elsif parts[1] = 'domains' then
    return app_can_write_domain(parts[2]);
  end if;

  return false;   -- 其他前缀（含早期遗留路径）一律不允许写
end $$;

comment on function app_can_write_object(text) is
  '桶内对象路径能否被当前用户写入：解析 techniques/<uuid> 或 domains/<id> 后判工作区权限';


-- ---------------------------------------------------------------------------
-- 3. 换写策略（读策略保持 skill_arena_public_read 不动）
-- ---------------------------------------------------------------------------
drop policy if exists skill_arena_auth_insert on storage.objects;
drop policy if exists skill_arena_auth_update on storage.objects;
drop policy if exists skill_arena_auth_delete on storage.objects;
drop policy if exists skill_arena_tenant_write  on storage.objects;
drop policy if exists skill_arena_public_read  on storage.objects;

-- 读：桶是 public，前端 <img> 直接吃公开 URL；给 anon/authenticated 一个显式 select 策略，
-- 保证 /object/authenticated/ 与 SDK 路径也能读（公网直链本来就不走 RLS）。
create policy skill_arena_public_read on storage.objects
  for select to anon, authenticated
  using (bucket_id = 'skill-arena');

-- 写：路径必须能解析到一个我有写权限的知识库
create policy skill_arena_tenant_write on storage.objects
  for all to authenticated
  using (bucket_id = 'skill-arena' and app_can_write_object(name))
  with check (bucket_id = 'skill-arena' and app_can_write_object(name));


-- ---------------------------------------------------------------------------
-- 4. 权限
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function app_can_write_object(text) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function app_can_write_object(text) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function app_can_write_object(text) to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 5. 检查
-- ---------------------------------------------------------------------------
select policyname, cmd, roles::text
  from pg_policies
 where schemaname = 'storage' and tablename = 'objects'
 order by policyname;

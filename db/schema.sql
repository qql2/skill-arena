-- ============================================================================
-- skill-arena · 数据模型  (PostgreSQL 15+，Supabase / 自建 PostgREST 通用)
-- ============================================================================
-- 这是什么：**通用技巧竞技场**——任意知识库（领域）里的技巧两两对决，按 Elo
--           积分评出「在什么场景下，什么技巧对你真正管用」。
--
-- 多知识库设计：
--   · domains：一个知识库一个域，每个域一套独立的标签、技巧、对战与积分
--   · tags 主键是 (domain_id, id)：每个域有自己的标签体系，id 可跨域复用
--   · techniques / battles 带 domain_id；ratings 通过 technique 归属域，天然隔离
--   · arena_recompute_scenario 带 domain 参数：同名场景键在不同域互不干扰
-- 其余几条关键约定：
--   · 场景不单独建表 = 标签组合（tag_ids + 派生 scenario_key）
--   · battles 是唯一事实，ratings 由触发器全量重放维护，永不漂移
--   · 组合技 technique_parts 防循环；旧的「双败排除」excluded_combos 保留（不再写入）
--   · 组合避让 pair_flags（计数降权，替代永久排除）+ 标签别名 tags.aliases
--
-- 本文件幂等、非破坏性：可重复执行，不会删除已有数据。清空重建用 db/reset.sql。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 0. 知识库 domains
-- ---------------------------------------------------------------------------
create table if not exists domains (
  id          text        primary key,
  name        text        not null,
  emoji       text        not null default '🏆',
  description text,
  sort_order  integer     not null default 100,
  is_active   boolean     not null default true,
  created_at  timestamptz not null default now(),
  constraint domains_id_slug    check (id ~ '^[a-z][a-z0-9_]*$'),
  constraint domains_name_filled check (btrim(name) <> '')
);

create unique index if not exists domains_name_uniq on domains (lower(btrim(name)));
create index if not exists domains_sort_idx on domains (is_active, sort_order);

-- 知识库封面（2026-11-30）：存对象存储里的公开 URL
alter table domains add column if not exists image_url text;

comment on table  domains       is '知识库（领域）：每个域一套标签、技巧、对战与积分';
comment on column domains.emoji is '切换器/知识库页的图标';
comment on column domains.image_url is
  '知识库封面公开 URL（Storage 桶 skill-arena）；空 = 没有封面';

create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- 1. 标签 tags（域内标签体系；场景 = 域内标签组合）
-- ---------------------------------------------------------------------------
create table if not exists tags (
  domain_id  text        not null references domains(id) on delete cascade,
  id         text        not null,
  label      text        not null,
  grp        text        not null default '其他',
  sort_order integer     not null default 100,
  created_at timestamptz not null default now(),
  primary key (domain_id, id),
  constraint tags_id_slug     check (id ~ '^[a-z0-9_]+$'),
  constraint tags_label_filled check (btrim(label) <> '')
);

create unique index if not exists tags_label_uniq on tags (domain_id, lower(btrim(label)));
create index if not exists tags_sort_idx on tags (domain_id, sort_order, label);

-- 别名（2026-11-26）：同义词/口语说法，只用于搜索匹配，不参与场景键。
-- 例：标签 X 的 aliases = {X1, X2}; 输入里出现别名 X1 时同样能切出标签 X。
-- 不加唯一约束：两个标签共享一个别名是允许的，匹配到谁由分词结果决定。
alter table tags add column if not exists aliases text[] not null default '{}';

comment on table  tags is '情境标签，域内唯一；场景 = 标签组合';
comment on column tags.grp is '仅用于界面分组展示';
comment on column tags.aliases is '搜索别名（同义词/口语），不参与场景键；不唯一，可跨标签重复';

-- ---------------------------------------------------------------------------
-- 2. 技巧 techniques
-- ---------------------------------------------------------------------------
create table if not exists techniques (
  id            uuid        primary key default gen_random_uuid(),
  domain_id     text        not null references domains(id) on delete cascade,
  name          text        not null,
  detail        text,
  source        text,
  problem       text,
  expected_tags text[]      not null default '{}',
  note          text,
  is_active     boolean     not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint techniques_name_filled check (btrim(name) <> '')
);

-- 技巧名在域内唯一（跨域允许重名：不同域可以有同名但含义不同的技巧）
create unique index if not exists techniques_name_uniq
  on techniques (domain_id, lower(btrim(name)));
create index if not exists techniques_domain_active_idx
  on techniques (domain_id, is_active, created_at desc);

-- 技巧配图（2026-11-30）：存对象存储里的公开 URL
-- 网页选图和 AI（saa image-upload）写的是同一列、同一个桶，桶内路径 techniques/<uuid>/cover.<ext>
alter table techniques add column if not exists image_url text;

comment on table  techniques is '一条可执行的技术要点，属于且只属于一个知识库';
comment on column techniques.expected_tags is '预计适用场景（本域标签 id 数组），竞技场抽签时优先';
comment on column techniques.is_active     is 'false = 归档，不再上场，但历史对战保留';
comment on column techniques.image_url is
  '技巧配图公开 URL（Storage 桶 skill-arena）；空 = 没有配图，网页回落到本机图/内置图';

-- 写入时规范化 expected_tags：去重 + 排序 + 校验「标签必须属于本域」
create or replace function techniques_normalize_tags() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  missing text;
begin
  new.expected_tags := coalesce(
    (select array_agg(distinct t order by t) from unnest(new.expected_tags) as t),
    '{}'::text[]
  );

  select string_agg(x, '、') into missing
  from unnest(new.expected_tags) as x
  where not exists (
    select 1 from tags
    where tags.id = x and tags.domain_id = new.domain_id
  );

  if missing is not null then
    raise exception '标签不存在或属于其他知识库：%', missing
      using errcode = 'foreign_key_violation';
  end if;

  return new;
end $$;

drop trigger if exists techniques_normalize_tags_trg on techniques;
create trigger techniques_normalize_tags_trg
  before insert or update of expected_tags, domain_id on techniques
  for each row execute function techniques_normalize_tags();

drop trigger if exists techniques_touch on techniques;
create trigger techniques_touch
  before update on techniques
  for each row execute function touch_updated_at();

-- ---------------------------------------------------------------------------
-- 3. 技巧组合 technique_parts（组合技 = 父技巧 + 多条子技巧；父子必须同域）
-- ---------------------------------------------------------------------------
create table if not exists technique_parts (
  parent_id uuid not null references techniques(id) on delete cascade,
  child_id  uuid not null references techniques(id) on delete cascade,
  note      text,
  primary key (parent_id, child_id),
  constraint technique_parts_no_self check (parent_id <> child_id)
);

create index if not exists technique_parts_child_idx on technique_parts (child_id);

-- 组合技跨域没意义：父与子必须属于同一个知识库
create or replace function technique_parts_check_domain() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p_dom text; c_dom text;
begin
  select domain_id into p_dom from techniques where id = new.parent_id;
  select domain_id into c_dom from techniques where id = new.child_id;
  if p_dom is null or c_dom is null or p_dom <> c_dom then
    raise exception '组合技父子必须属于同一个知识库' using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists technique_parts_domain_trg on technique_parts;
create trigger technique_parts_domain_trg
  before insert or update on technique_parts
  for each row execute function technique_parts_check_domain();

-- 阻止循环组合：A→B→C→A 这类结构会让前端渲染无限递归
create or replace function technique_parts_check_cycle() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if exists (
    with recursive reach as (
      select child_id from technique_parts where parent_id = new.child_id
      union
      select tp.child_id from technique_parts tp join reach r on tp.parent_id = r.child_id
    )
    select 1 from reach where child_id = new.parent_id
  ) then
    raise exception '技巧组合出现循环：% 已经（间接）包含 %', new.child_id, new.parent_id
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists technique_parts_cycle on technique_parts;
create trigger technique_parts_cycle
  before insert or update on technique_parts
  for each row execute function technique_parts_check_cycle();

-- ---------------------------------------------------------------------------
-- 4. 积分榜 ratings：「技巧 × 场景」的当前积分状态（触发器维护，勿手改）
-- ---------------------------------------------------------------------------
create table if not exists ratings (
  technique_id  uuid        not null references techniques(id) on delete cascade,
  scenario_key  text        not null,
  rating        integer     not null default 1500,
  battles       integer     not null default 0,
  wins          integer     not null default 0,
  losses        integer     not null default 0,
  best_rating   integer     not null default 1500,
  last_battle_at timestamptz,
  updated_at    timestamptz not null default now(),
  primary key (technique_id, scenario_key),
  constraint ratings_battles_nonneg check (battles >= 0 and battles = wins + losses),
  constraint ratings_rating_range   check (rating > 0)
);

create index if not exists ratings_scenario_idx on ratings (scenario_key, rating desc);

comment on table  ratings is '「技巧 × 场景」Elo 积分，由 battles 重放触发器维护，禁止手工修改';
comment on column ratings.rating      is '当前积分，初始 1500';
comment on column ratings.best_rating is '历史最高积分（重放窗口内）';
comment on column ratings.battles     is '该场景已战场次 = wins + losses';

-- ---------------------------------------------------------------------------
-- 5. 对战记录 battles（核心事实表：哪个域、谁和谁、在哪、谁赢）
-- ---------------------------------------------------------------------------
create table if not exists battles (
  id           uuid        primary key default gen_random_uuid(),
  domain_id    text        not null references domains(id) on delete cascade,
  a_id         uuid        not null references techniques(id) on delete restrict,
  b_id         uuid        not null references techniques(id) on delete restrict,
  result       text        not null,
  tag_ids      text[]      not null,
  scenario_key text        not null,
  occurred_on  date        not null default current_date,
  note         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint battles_result_values       check (result in ('a','b')),
  constraint battles_distinct_techniques check (a_id <> b_id),
  constraint battles_tags_not_empty      check (cardinality(tag_ids) >= 1)
);

create index if not exists battles_domain_scenario_idx on battles (domain_id, scenario_key);

comment on table  battles is '一场对战：在本域某场景下，技巧 A 与技巧 B 对决，胜负记在 result';
comment on column battles.domain_id  is '知识库；触发器校验双方技巧与标签都属本域';
comment on column battles.result     is 'a = A 胜，b = B 胜（无平局：对比类判定二选一）';
comment on column battles.tag_ids    is '场景标签（域内 id，由触发器去重并排序）';
comment on column battles.scenario_key is '由 tag_ids 派生的稳定文本键（排序后用 + 连接）';

-- 写入时规范化：tag_ids 去重排序、校验域一致性、派生 scenario_key
create or replace function battles_normalize() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  missing text;
begin
  new.tag_ids := coalesce(
    (select array_agg(distinct t order by t) from unnest(new.tag_ids) as t),
    '{}'::text[]
  );

  if cardinality(new.tag_ids) = 0 then
    raise exception '场景至少要有一个标签' using errcode = 'check_violation';
  end if;

  -- 标签必须全部属于本域
  select string_agg(x, '、') into missing
  from unnest(new.tag_ids) as x
  where not exists (
    select 1 from tags
    where tags.id = x and tags.domain_id = new.domain_id
  );
  if missing is not null then
    raise exception '标签不存在或属于其他知识库：%', missing
      using errcode = 'foreign_key_violation';
  end if;

  -- 对战双方技巧必须属于本域
  if exists (
    select 1 from techniques t
    where t.id in (new.a_id, new.b_id) and t.domain_id <> new.domain_id
  ) then
    raise exception '对战技巧必须属于本知识库' using errcode = 'foreign_key_violation';
  end if;

  new.scenario_key := array_to_string(new.tag_ids, '+');
  new.updated_at   = now();
  return new;
end $$;

drop trigger if exists battles_normalize_trg on battles;
create trigger battles_normalize_trg
  before insert or update of tag_ids, domain_id, a_id, b_id on battles
  for each row execute function battles_normalize();

-- K 因子：按该技巧在该场景的「已战场次」递减（FIDE 等排位体系的思路）
create or replace function arena_k_factor(p_completed integer) returns integer
language sql
immutable
as $$
  select case
    when coalesce(p_completed, 0) < 10 then 48
    when coalesce(p_completed, 0) < 30 then 32
    else 20
  end
$$;

comment on function arena_k_factor(integer) is
  'Elo K 因子：<10 场 48（新秀快速定位），<30 场 32，≥30 场 20（稳定）';

-- ---------------------------------------------------------------------------
-- 6. 积分重放引擎：把某个「域 × 场景」的全部对战按时间顺序重放，重建积分
-- ---------------------------------------------------------------------------
-- 签名带 p_domain_id：同名场景键可以在两个域同时存在，
-- 重放必须限定在域内，积分才不会串场。
create or replace function arena_recompute_scenario(p_domain_id text, p_scenario_key text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  b record;
  r_a numeric; r_b numeric;
  n_a integer; n_b integer;
  w_a integer; l_a integer;
  w_b integer; l_b integer;
  best_a integer; best_b integer;
  k_a numeric; k_b numeric;
  e_a numeric; s_a numeric;
  r2_a integer; r2_b integer;
begin
  delete from ratings r
  where r.scenario_key = p_scenario_key
    and r.technique_id in (select id from techniques where domain_id = p_domain_id);

  for b in
    select id, a_id, b_id, result, occurred_on, created_at
    from battles
    where domain_id = p_domain_id and scenario_key = p_scenario_key
    order by occurred_on asc, created_at asc, id asc
  loop
    select rating, battles, wins, losses, best_rating
      into r_a, n_a, w_a, l_a, best_a
      from ratings
     where technique_id = b.a_id and scenario_key = p_scenario_key;
    if not found then
      r_a := 1500; n_a := 0; w_a := 0; l_a := 0; best_a := 1500;
    end if;

    select rating, battles, wins, losses, best_rating
      into r_b, n_b, w_b, l_b, best_b
      from ratings
     where technique_id = b.b_id and scenario_key = p_scenario_key;
    if not found then
      r_b := 1500; n_b := 0; w_b := 0; l_b := 0; best_b := 1500;
    end if;

    k_a := arena_k_factor(n_a);
    k_b := arena_k_factor(n_b);
    e_a := 1.0 / (1.0 + power(10.0, (r_b - r_a) / 400.0));
    s_a := case b.result when 'a' then 1.0::numeric else 0.0::numeric end;

    r2_a := round(r_a + k_a * (s_a - e_a))::integer;
    r2_b := round(r_b + k_b * ((1.0 - s_a) - (1.0 - e_a)))::integer;

    insert into ratings as rt
      (technique_id, scenario_key, rating, battles, wins, losses,
       best_rating, last_battle_at, updated_at)
    values
      (b.a_id, p_scenario_key, r2_a, n_a + 1,
       w_a + (s_a = 1.0)::integer, l_a + (s_a = 0.0)::integer,
       greatest(best_a, r2_a), b.created_at, now()),
      (b.b_id, p_scenario_key, r2_b, n_b + 1,
       w_b + (s_a = 0.0)::integer, l_b + (s_a = 1.0)::integer,
       greatest(best_b, r2_b), b.created_at, now())
    on conflict (technique_id, scenario_key) do update set
      rating         = excluded.rating,
      battles        = excluded.battles,
      wins           = excluded.wins,
      losses         = excluded.losses,
      best_rating    = greatest(rt.best_rating, excluded.rating),
      last_battle_at = excluded.last_battle_at,
      updated_at     = now();
  end loop;
end $$;

comment on function arena_recompute_scenario(text, text) is
  '重放某域某场景全部对战重建积分：删该域该场景 ratings → 按 occurred_on/created_at/id 顺序重算 Elo';

-- 对战任何变化（新增 / 改判 / 删除）→ 重算涉及的每个「域 × 场景」
-- statement 级触发器：批量导入也只重放一次
create or replace function battles_recompute_stmt() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- 任何对战变动 → 受影响的「域 × 场景」全量重放
  perform arena_recompute_scenario(d.domain_id, d.scenario_key)
  from (select distinct domain_id, scenario_key from battles) d;

  -- 某场景的对战全删光后，清掉残留积分行（技巧归域判定）
  delete from ratings r
   where not exists (
     select 1 from battles b
     join techniques t on t.id = r.technique_id
     where b.domain_id = t.domain_id and b.scenario_key = r.scenario_key
   );
  return null;
end $$;

drop trigger if exists battles_recompute_trg on battles;
create trigger battles_recompute_trg
  after insert or update or delete on battles
  for each statement execute function battles_recompute_stmt();

-- 全量重建（改了 K 因子 / 初始分等参数后跑一次即可）
create or replace function arena_rebuild_all_ratings() returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform arena_recompute_scenario(d.domain_id, d.scenario_key)
  from (select distinct domain_id, scenario_key from battles) d;
end $$;

comment on function arena_rebuild_all_ratings() is
  '全量重放所有域所有场景的积分，调整 Elo 参数后执行一次';

-- ---------------------------------------------------------------------------
-- 6.5 双败排除 excluded_combos：「都不适用」出口 + 技巧×场景抽取排除
-- ---------------------------------------------------------------------------
-- 语义：只记「该技巧在此场景下不适用」，不碰 battles/ratings。
-- 域归属经 technique 传递（技巧属于哪个域，排除就发生在哪个域）。
create table if not exists excluded_combos (
  technique_id uuid not null references techniques(id) on delete cascade,
  scenario_key text not null,
  created_at   timestamptz not null default now(),
  primary key (technique_id, scenario_key)
);

create index if not exists excluded_combos_scenario_idx on excluded_combos (scenario_key);

comment on table excluded_combos is
  '双败排除：该技巧在此场景被判「都不适用」，抽取时跳过（不碰 battles/ratings）；
   2026-11-26 起不再产生新记录——新出口改走 pair_flags 计数降权，历史记录保留可撤';

-- ---------------------------------------------------------------------------
-- 6.6 组合避让 pair_flags：「这一对比不出 / 都不行」的累计次数（软权重）
-- ---------------------------------------------------------------------------
-- 语义（2026-11-26 用户裁定，替换原永久排除）：
--   · 一对技巧在某场景被判「比不出 / 都不行」→ 计数 +1，不写 battles、不动积分
--   · 抽卡按跳过概率 N/(N+1) 降权：1 次 50%、2 次 67%、3 次 75%、5 次 83%
--   · 永远留一线（软避让），不做硬排除
--   · 场景级隔离：换个场景这对重新评估，不跨场景连坐
--   · 后来真的判出胜负（写了一场 battles）→ 该对的计数自动清零（能分出来了，无需避让）
create table if not exists pair_flags (
  domain_id    text        not null references domains(id) on delete cascade,
  a_id         uuid        not null references techniques(id) on delete cascade,
  b_id         uuid        not null references techniques(id) on delete cascade,
  scenario_key text        not null,
  skip_count   integer     not null default 1,
  last_skip_at timestamptz not null default now(),
  primary key (domain_id, a_id, b_id, scenario_key),
  -- 归一化顺序：A/B 谁在左都一样，避免 (A,B) 与 (B,A) 两条重复计数
  constraint pair_flags_order     check (a_id < b_id),
  constraint pair_flags_count_pos check (skip_count > 0),
  constraint pair_flags_scene     check (btrim(scenario_key) <> '')
);

create index if not exists pair_flags_lookup_idx
  on pair_flags (domain_id, scenario_key, skip_count desc);

comment on table  pair_flags is
  '组合避让计数：同域同场景下这一对技巧被判「比不出 / 都不行」的累计次数，抽卡按 N/(N+1) 降权';
comment on column pair_flags.skip_count is '累计次数；抽卡跳过概率 = skip_count/(skip_count+1)';

-- 双方技巧必须存在且属于该域（域列冗余是为了让 PostgREST 的 domFilter 直接生效）
create or replace function pair_flags_check_domain() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  dom_a text; dom_b text;
begin
  select domain_id into dom_a from techniques where id = new.a_id;
  select domain_id into dom_b from techniques where id = new.b_id;
  if dom_a is null or dom_b is null then
    raise exception '组合避让的技巧不存在' using errcode = 'foreign_key_violation';
  end if;
  if dom_a <> new.domain_id or dom_b <> new.domain_id then
    raise exception '组合避让的技巧必须属于同一知识库' using errcode = 'foreign_key_violation';
  end if;
  new.last_skip_at := now();
  return new;
end $$;

drop trigger if exists pair_flags_domain_trg on pair_flags;
create trigger pair_flags_domain_trg
  before insert or update on pair_flags
  for each row execute function pair_flags_check_domain();

-- 真打了一场（判出胜负）→ 这对已经能比较，清掉避让计数
create or replace function pair_flags_clear_on_battle() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from pair_flags pf
   where pf.domain_id = new.domain_id
     and pf.scenario_key = new.scenario_key
     and ((pf.a_id = new.a_id and pf.b_id = new.b_id)
       or (pf.a_id = new.b_id and pf.b_id = new.a_id));
  return null;
end $$;

drop trigger if exists pair_flags_clear_trg on battles;
create trigger pair_flags_clear_trg
  after insert on battles
  for each row execute function pair_flags_clear_on_battle();

-- 计数 +1（原子 upsert），返回累计次数。前端一次 RPC 完成「查+增」，避免两次往返的竞态。
-- 域由 a 技巧的归属推导，前端不用传；A/B 顺序在这里归一化。
create or replace function arena_bump_pair_flag(p_a uuid, p_b uuid, p_scenario_key text)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_dom   text;
  v_count integer;
begin
  if p_a is null or p_b is null or p_a = p_b then
    raise exception '组合避让需要两个不同的技巧' using errcode = 'check_violation';
  end if;
  if btrim(coalesce(p_scenario_key, '')) = '' then
    raise exception '组合避让必须指定场景' using errcode = 'check_violation';
  end if;

  select domain_id into v_dom from techniques where id = p_a;
  if v_dom is null then
    raise exception '技巧不存在：%', p_a using errcode = 'foreign_key_violation';
  end if;

  insert into pair_flags as pf (domain_id, a_id, b_id, scenario_key, skip_count)
  values (
    v_dom,
    least(p_a, p_b),
    greatest(p_a, p_b),
    p_scenario_key,
    1
  )
  on conflict (domain_id, a_id, b_id, scenario_key) do update
    set skip_count = pf.skip_count + 1
  returning pf.skip_count into v_count;

  return v_count;
end $$;

comment on function arena_bump_pair_flag(uuid, uuid, text) is
  '组合避让计数 +1（原子 upsert），返回累计次数；抽卡按 N/(N+1) 降权';



-- ---------------------------------------------------------------------------
-- 7. 统计视图（前端只查视图和表，不自己 group by）—— 全部带域维度
-- ---------------------------------------------------------------------------

-- 7.1 排行榜：域 × 场景 × 技巧 的积分榜（核心视图）
--     ?domain_id=eq.demo&scenario_key=eq.tag_a+tag_b&order=rating.desc
drop view if exists leaderboard;
create view leaderboard as
select
  t.domain_id,
  r.scenario_key,
  r.technique_id,
  t.name       as technique_name,
  t.is_active  as technique_is_active,
  r.rating,
  r.battles,
  r.wins,
  r.losses,
  round(r.wins::numeric / nullif(r.battles, 0), 4) as win_rate,
  r.best_rating,
  r.last_battle_at
from ratings r
join techniques t on t.id = r.technique_id;

comment on view leaderboard is '排行榜数据源：某域某场景下所有上过场的技巧的积分/场次/胜负';

-- 7.2 场景清单：每个域里对战过的所有标签组合
drop view if exists scenario_stats;
create view scenario_stats as
select
  b.domain_id,
  b.scenario_key,
  b.tag_ids,
  count(*)::integer                                        as battles,
  (select count(*)::integer from
     (select bb.a_id as x from battles bb
       where bb.domain_id = b.domain_id and bb.scenario_key = b.scenario_key
      union
      select bb2.b_id from battles bb2
       where bb2.domain_id = b.domain_id and bb2.scenario_key = b.scenario_key) u)
                                                           as technique_count,
  min(b.occurred_on)                                       as first_battle_on,
  max(b.occurred_on)                                       as last_battle_on,
  max(b.created_at)                                        as last_battle_at
from battles b
group by b.domain_id, b.scenario_key, b.tag_ids;

comment on view scenario_stats is '用过的场景（域内标签组合）清单及对战次数';

-- 7.3 技巧总览：技巧页用 —— 域内跨场景汇总 + 场次加权平均积分
drop view if exists technique_rating_stats;
create view technique_rating_stats as
select
  t.domain_id,
  t.id            as technique_id,
  t.name          as technique_name,
  t.is_active     as technique_is_active,
  count(r.technique_id)::integer                                       as scenario_count,
  coalesce(sum(r.battles), 0)::integer                                 as battles,
  coalesce(sum(r.wins), 0)::integer                                    as wins,
  coalesce(sum(r.losses), 0)::integer                                  as losses,
  round(coalesce(sum(r.wins), 0)::numeric / nullif(coalesce(sum(r.battles), 0), 0), 4)
                                                                       as win_rate,
  coalesce(round(sum(r.rating * r.battles) / nullif(sum(r.battles), 0)), 1500)::integer
                                                                       as overall_rating,
  max(r.rating)                                                        as best_scenario_rating,
  max(r.best_rating)                                                   as peak_rating
from techniques t
left join ratings r on r.technique_id = t.id
group by t.id, t.domain_id, t.name, t.is_active;

comment on view technique_rating_stats is
  '每个技巧的跨场景汇总：overall_rating 是按场次加权的平均积分，没打过 = 1500';

-- 7.4 标签用量：标签管理页用（域内标签被多少场对战使用）
drop view if exists tag_usage_stats;
create view tag_usage_stats as
select
  t.domain_id,
  t.id,
  t.label,
  count(b.id)::integer as usage_count
from tags t
left join battles b
  on b.domain_id = t.domain_id and b.tag_ids @> array[t.id]
group by t.domain_id, t.id, t.label;

comment on view tag_usage_stats is '每个标签被多少场对战使用（域内）';

-- 7.5 知识库总览：切换器/知识库页用（域级统计）
drop view if exists domain_stats;
create view domain_stats as
select
  d.id            as domain_id,
  d.name          as domain_name,
  d.emoji,
  d.description,
  d.sort_order,
  d.is_active,
  (select count(*)::integer from techniques t
    where t.domain_id = d.id and t.is_active)                as technique_count,
  (select count(*)::integer from battles b
    where b.domain_id = d.id)                                as battle_count,
  (select count(*)::integer from tags t
    where t.domain_id = d.id)                                as tag_count,
  (select max(b.created_at) from battles b
    where b.domain_id = d.id)                                as last_battle_at
from domains d;

comment on view domain_stats is '知识库页数据源：每个域的技巧/对战/标签统计';

-- ---------------------------------------------------------------------------
-- 8. 视图一律 security_invoker：RLS 才对视图真正生效（PostgreSQL 15+）
-- ---------------------------------------------------------------------------
do $$
declare
  v text;
begin
  foreach v in array array[
    'leaderboard', 'scenario_stats', 'technique_rating_stats',
    'tag_usage_stats', 'domain_stats'
  ] loop
    begin
      execute format('alter view %I set (security_invoker = on)', v);
    exception when others then
      raise notice '跳过 %：当前 PostgreSQL 版本不支持 security_invoker（需要 15+）', v;
    end;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 9. 图片上云（Supabase Storage，2026-11-30）
-- ---------------------------------------------------------------------------
-- 业务表只存公开 URL（techniques.image_url / domains.image_url），图片本体放在
-- Storage 公开桶 skill-arena。建桶与策略不在本文件（属 storage schema），见
--   db/migrate-2026-11-30-images.sql          桶 + 公开读策略
--   db/migrate-2026-11-30-image-upload-auth.sql 登录用户的写权限
--
--   桶     skill-arena：public 读、5 MB 上限、只收 webp/jpeg/png/gif
--   写入   authenticated + 工作区权限（app_can_write_domain()）；匿名一律拒绝
--   路径   techniques/<uuid>/cover.<ext> · domains/<domain_id>/cover.<ext>
--
-- 网页选图与 AI（saa image-upload）写的是同一列、同一路径，所以谁后写谁生效。
-- 自建 PostgREST 没有 Storage：图片上云不可用，网页自动回落到本机存图。

-- ---------------------------------------------------------------------------
-- 10. 站内复习（自建 SRS，2026-12-02）
-- ---------------------------------------------------------------------------
-- 卡片内容不落库：每次按当前数据现算（冠军换人自动生效），这里只存记忆状态。
-- 迁移文件：db/migrate-2026-12-02-review-cards.sql
create table if not exists review_cards (
  domain_id   text        not null references domains(id) on delete cascade,
  card_key    text        not null,
  kind        text        not null default 'scenario',
  front       text        not null default '',
  back        text        not null default '',
  sig         text,
  due            timestamptz not null default now(),
  stability      double precision not null default 0,
  difficulty     double precision not null default 0,
  elapsed_days   integer     not null default 0,
  scheduled_days integer     not null default 0,
  learning_steps integer     not null default 0,
  reps           integer     not null default 0,
  lapses         integer     not null default 0,
  state          smallint    not null default 0,
  last_review    timestamptz,
  last_rating    smallint,
  first_seen     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (domain_id, card_key),
  constraint review_cards_state_range check (state between 0 and 3),
  constraint review_cards_key_filled  check (btrim(card_key) <> '')
);
create index if not exists review_cards_due_idx on review_cards (domain_id, due);

create table if not exists review_logs (
  id             bigserial primary key,
  domain_id      text        not null references domains(id) on delete cascade,
  card_key       text        not null,
  rating         smallint    not null,
  state          smallint    not null default 0,
  due            timestamptz,
  stability      double precision,
  difficulty     double precision,
  scheduled_days integer,
  elapsed_days   integer,
  reviewed_at    timestamptz not null default now(),
  constraint review_logs_rating_range check (rating between 1 and 4)
);
create index if not exists review_logs_domain_time_idx on review_logs (domain_id, reviewed_at desc);

drop trigger if exists review_cards_touch on review_cards;
create trigger review_cards_touch
  before update on review_cards
  for each row execute function touch_updated_at();

-- ---------------------------------------------------------------------------
-- 11. 轻量埋点（2026-12-26）：只在此建表；RLS（仅 INSERT）/ user_id 默认
--     auth.uid() / grant 都在 db/migrations/0021_analytics.sql
-- ---------------------------------------------------------------------------
create table if not exists analytics_events (
  id           bigserial   primary key,
  created_at   timestamptz not null default now(),
  visitor_id   text        not null,
  user_id      uuid,
  event        text        not null,
  path         text,
  referrer     text,
  domain_id    text,
  utm_source   text,
  utm_medium   text,
  utm_campaign text,
  utm_content  text,
  utm_term     text,
  meta         jsonb,
  constraint analytics_events_event_ck   check (event ~ '^[a-z][a-z0-9_]{1,39}$'),
  constraint analytics_events_visitor_ck check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')
);
create index if not exists analytics_events_created_idx on analytics_events (created_at desc);
create index if not exists analytics_events_event_idx   on analytics_events (event, created_at desc);
create index if not exists analytics_events_utm_idx     on analytics_events (utm_source, utm_campaign);

-- ---------------------------------------------------------------------------
-- 12. 收费台账（0017 / 0020 / 0022）：订单与购买请求只给 service_role 碰
--     RLS 无策略（= 拒绝 anon/authenticated），授权在 db/migrations/0017 / 0020 / 0022
-- ---------------------------------------------------------------------------
alter table workspaces add column if not exists pro_until timestamptz;

create table if not exists afdian_orders (
  out_trade_no         text primary key,
  afdian_user_id       text,
  title                text,
  plan_id              text,
  month                integer,
  total_amount         numeric(12,2),
  status               integer,
  remark               text,
  product_type         integer,
  sku_detail           jsonb not null default '[]'::jsonb,
  raw                  jsonb not null default '{}'::jsonb,
  days_granted         integer not null default 0,
  claimed_user_id      uuid,
  claimed_workspace_id uuid references workspaces(id) on delete set null,
  claimed_at           timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists afdian_orders_claimed_user_idx on afdian_orders (claimed_user_id);
create index if not exists afdian_orders_created_idx on afdian_orders (created_at desc);

create table if not exists vibepay_purchases (
  out_request_no   text primary key,
  user_id          uuid not null,
  workspace_id     uuid references workspaces(id) on delete set null,
  sku_id           text,
  duration_period  text,
  display_name     text,
  price            numeric(12,2),
  purchase_url     text,
  purchase_qr_code text,
  expire_time      timestamptz,
  created_at       timestamptz not null default now(),
  -- 0022：付费成功埋点归因与去重
  visitor_id       text,
  utm_source       text,
  utm_medium       text,
  utm_campaign     text,
  utm_content      text,
  utm_term         text,
  paid_recorded_at timestamptz
);
create index if not exists vibepay_purchases_user_idx on vibepay_purchases (user_id, created_at desc);

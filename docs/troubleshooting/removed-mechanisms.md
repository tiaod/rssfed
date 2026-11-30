# 已删除的机制（历史现象）

[← 排障索引](README.md)

旧模型（共享源库 / 复制扇出 / 水位 / 孤儿源 / 双库）留下的现象、残留数据与处置脚本。**这些机制已不存在，只在遇到存量数据时才有用。**

> **这里每一条都是「该机制已删除」**：先确认你看到的是不是存量数据造成的。
> 若是，处置脚本基本都在 `packages/hono-server/scripts/`。

## 服务器被打满、站点 502：几百条**常驻**复制一起追赶（**该形态已整体删除**）

- **现象**（仅旧版本）：站点间歇 502，`uptime` 显示 2 核负载 20+、swap 用满；CouchDB 日志成片
  `replication_auth_error ... _session ... sel_conn_closed`、`changes_reader_died`、
  `filter_fetch_error: Could not open source database`。
- **原因**（仅旧版本）：「每个 (用户 × 订阅源) 一条**常驻**复制」—— 一个 625 个源的账号就是 625 条。
  用 `max_jobs` 压并发必然**饿死**（常驻任务跑到 running 就永不结束、不释放槽位）。
- **现状**：整条链路（常驻复制 → 按需一次性复制 → **共享源库本身**）已经删除。
  新模型里**没有 CouchDB 复制**、**没有 `_replicator` 任务**、**没有 PostgreSQL 水位表**：
  抓取按 owner 各自进行，直接写进各自用户库（见 [ARCHITECTURE.md](../../ARCHITECTURE.md#同步架构分层)）。
  如果现在的部署里还能看到 `_replicator` 文档或 `timeline_source_sync` 表，
  说明还有旧数据残留 —— 跑一次 `scripts/reset-to-owner-model.ts`：
  ```bash
  cd packages/hono-server
  npx tsx scripts/reset-to-owner-model.ts --dry-run   # 先看会删什么
  npx tsx scripts/reset-to-owner-model.ts --yes       # 真删
  ```

## 重建 / 新订阅时一次写入几千到几万条：墓碑重放（**机制上已不可能**）

- **现象**（仅旧版本）：`[Timeline] 同步源 xxx（用户=…）写入 4782 份、5070ms` 出现在新订阅/重建时；
  用户库 `doc_del_count` 一路涨。
- **现状**：产生墓碑的两条前提都不存在了 ——
  1. 没有复制，所以没有「从 0 重扫把源库墓碑再搬一遍」；
  2. 保留只用 **`_purge`**（`couchdb/retention.ts`），库里不产生墓碑。
- **如果仍然看到 `doc_del_count` 上涨**，那是旧版本留下的存量墓碑，不是新产生的。
  新模型下直接删库重建更省事（用户重新订阅即可）；历史清墓碑脚本已随旧链路删除。

## 「重建」之后内容回来了，但浏览器里看不见（**该现象已不存在**）

- **旧现象**：`POST /api/timeline/rebuild` 之后，服务端新库里有条目，但页面上的时间线还是空的。
- **旧原因**：旧模型的重建是**换一个空聚合库**，于是 ① 库名变了、客户端缓存的寻址信息还指着被删掉的旧库；② 本地为「被剪掉的条目」留着删除记录（tombstone），重建搬回来的内容在本地会被判成冲突。
- **现状**：`/api/timeline/rebuild` **不再换库**，它只是「绕开缓存、把该用户的全部订阅入队抓一遍」
  （与 `POST /refresh?force=1` 等价）。用户库就是唯一真相，新抓到的条目照常走 live 复制到端，
  所以不存在"库名变了要重挂"这一步，客户端也不再有那段等库名的轮询。
  前端若还留着 `useTimelineSettings.rebuild()`，它现在只是发一次请求。
- **别手工 `DELETE /<用户库>`**：那会连用户写的订阅/已读收藏一起删。要整体重来用
  `scripts/reset-user-timelines.ts`（换新库并让客户端重拉）。

## 升级后每个账号都"重建"了一次：v1 → v2 换库重搬（**代码已删除**）

这条只对应旧版本的一次性迁移（`_local/state.version` 从 1 升到 2 时换库重搬）。
新模型里**没有派生库**，也就没有"换库重搬"这条链路：`STATE_VERSION` 那套判断与抓取路径里的调用
已随扇出一起删除（进程内的换库实现 `rederiveUserTimeline` 也已删掉，换库只剩
`scripts/reset-user-timelines.ts` 这一个入口）。

从旧版本升级上来时，跑一次 `scripts/reset-to-owner-model.ts` 即可 ——
它会清掉旧库内容，客户端重新订阅一次就回到干净状态。

## 某个订阅源一直不搬东西（水位 / 脏源 —— **该机制已删除**）

旧版本用 PostgreSQL `timeline_source_sync` 记每 (用户 × 源) 的同步水位，
再用 `feeds.lastChangedAt` 判断"源那边有没有变化"。**整套已删除**：
没有复制、没有水位、没有脏源判定，抓取是按 owner 各自跑的。

现在遇到"这个源不更新"，看三处就够：
1. `_local/schedule` 里这个源的 `lastFetchedAt` / `errorStreak`（抓没抓、失败几次）；
2. 服务端日志里的 `[Fetch] ... 源=<feedId>`（新增/裁剪/缓存命中）；
3. 订阅文档的 `paused` 字段（用户自己暂停了）。

**不要手工编辑 `_local/schedule`** —— 它是"上次什么时候抓过"的唯一依据，
改坏了要么重复抓、要么长期不抓。要立刻重抓就 `POST /api/feeds/subscriptions/<feedId>/refetch`。

## 管理后台「编辑订阅源」改 Feed URL 报 500 `Internal Server Error`（**该入口已删除**）

旧版本后台有「订阅源管理」页，可以对全局源改标题/地址/图片参数。新模型里**没有全局源**，
那个页面与它的全部端点（`GET /api/feeds`、`PUT/DELETE /api/feeds/:feedId`、`PATCH` 暂停、
`/orphans/*` 孤儿清扫）已整体删除。

现在源级操作全是**订阅级**的：

| 想做的事 | 新入口 |
| --- | --- |
| 改显示名 / 分组 / **抓取地址** | `PATCH /api/feeds/subscriptions/:feedId`（或前端「编辑订阅」弹窗） |
| 暂停 / 恢复抓取 | `POST /api/feeds/subscriptions/:feedId/{pause,resume}` |
| 立即重抓 | `POST /api/feeds/subscriptions/:feedId/refetch` |
| 退订 | `DELETE /api/feeds/subscriptions/:feedId` |

**改地址是支持的**（`feedId` 与 url 无关，条目与已读状态原地保留）。改完会立刻触发一次抓取，
让「换过去抓不到」马上暴露，而不是等到下一轮调度。地址合法性不在这条路径上单独预检 ——
抓取前的 SSRF 闸门会判（它是唯一能检查「即将连接的 IP」的位置）。

## 删除订阅源后，用户那边「列表里还在、点进去空白」（**该场景已不存在**）

旧模型里一个 feed 的内容散在五处（注册表、水位表、`bot_feeds`、各用户库、共享源库），
所以"删一个源"要按顺序清五处，漏一处就留幽灵。**新模型没有共享源，这个问题从结构上消失**：

- 一个用户退订 = 只清他自己的库（订阅文档 → `entry:{feedId}:*` 前缀 `_purge` → FeedDoc 副本 →
  `_local/schedule` 里那条状态），见 `services/timeline.ts` 的 `purgeSubscriptionContent`；
- 别人订阅同一个 URL 时**完全不受影响**（他们有自己的条目副本与订阅文档）；
- `bot_feeds` 里有引用时，Bot 照旧抓它那份 —— 也没有"该删谁"的问题。

**唯一残留的风险是条目没清干净**（比如清理过程中进程被杀）。表现为"侧边栏没这个源了，
但时间线里还能翻到它的旧条目"。修法：再退订一次（清理是幂等的），或者
`DELETE /api/feeds/subscriptions/<feedId>`。

## 抓取配额被没人订阅的源占满：孤儿源清理（**该问题已不存在**）

旧模型里抓取调度只看 `feeds.status = 'active'`，不看有没有人订阅 —— 实测 707 条源里
**578 条（82%）是零订阅孤儿**，全都还在打外网、写库、占抓取配额。所以要有一整套
「标记 → 暂停 → 删除」的三级清理，还带 `orphan_since` 冷静期与管理员后台。

**新模型从结构上消除它**：没有全局源表，调度就是枚举各 owner 自己的订阅文档 ——
没人订阅 = 没有那条文档 = 没人抓。退订即时停止（最多多抓一轮在途的 job）。

顺带一并删掉的还有：`feeds.orphan_since` / `paused_by_system` 两列、
`services/feed-orphans.ts`、`services/feed-orphan-sweep.ts`、`/api/feeds/orphans/*` 全部端点、
以及后台「孤儿源清理」面板。

## 升级到单库方案后，旧的 user-state 库怎么处理

- **背景**：用户状态与聚合条目曾是两个库（`user-state_<随机>` + `user-timeline_<随机>`）。合并成单库后服务端只创建/下发一个库（`user.timeline_db_name`），`user.couch_db_name` 列与 `user-state_*` 库全部废弃。
- **升级动作**：先搬状态再切流量，用 [scripts/merge-user-state-into-timeline.ts](../../packages/hono-server/scripts/merge-user-state-into-timeline.ts)。**搬运必须带原 `_rev`**（`new_edits: false`）：客户端本地那份状态文档的 rev 与远端一致，才不会把整份状态重新推一遍。脚本默认 dry-run、可反复执行（幂等），`--apply` 真搬、`--delete-source` 顺手删老库：
  ```bash
  docker compose --env-file .env.production -f docker-compose.prod.yml pull
  # 切 server/web 之前先搬（脚本用的是新镜像里的新代码，会把用户库建出来）
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/merge-user-state-into-timeline.ts            # 先看要搬什么
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/merge-user-state-into-timeline.ts --apply    # 真搬
  docker compose --env-file .env.production -f docker-compose.prod.yml up -d --no-build
  ```
- **别急着删老库**：回滚镜像时旧代码读的还是 `user-state_*`，删早了就没得回滚。确认新架构稳定后再 `--apply --delete-source`（或手工 `DELETE /user-state_xxx`）。
- **不搬会怎样**：客户端升级时 v5 清理标记会删掉本地 `rssfed-user-state-<uid>`，服务端又只认用户库 —— 该用户**永久失去订阅关系与已读/收藏**（订阅不在 PostgreSQL 里，重建不出来；条目可以重新聚合）。
- **注意**：代理的库名前缀白名单里已不含 `user-state_`，历史库名经代理访问会直接 400 `invalid_database`。

## 合并单库后订阅/已读收藏"消失"了：老 `user-state_` 库没搬

- **现象**：升级到合并单库（`user-timeline_`）的版本后，账号能登录，但订阅列表是空的、已读收藏也没了；
  CouchDB 里还躺着一个 `user-state_<随机>` 库，里面 `subscription:` / `entry-state:` 文档都在。
- **原因**：合并后服务端只读写 `user-timeline_<随机>`（`user.timeline_db_name`），
  而老用户的状态文档留在 `user-state_<随机>` 里；代理白名单也已不再放行 `user-state_` 前缀，
  客户端连读都读不到。**订阅关系不在 PostgreSQL 里，服务端重建不出来** ——
  一旦客户端升级把本地 `rssfed-user-state-<uid>` 清掉，这些数据就永久没了。
- **解法**：跑仓库自带的一次性搬运脚本（幂等，可反复执行；先 dry-run，再 `--apply`，确认稳定后才删源库）：
  ```bash
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/merge-user-state-into-timeline.ts            # dry-run：列出要搬什么
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/merge-user-state-into-timeline.ts --apply    # 真搬，保留源库做回滚
  ```
  脚本按库级 `_security.members.names[0]` 认领主，所以即使 `user.couch_db_name` 已经不存在也能对上。
  搬完确认新库里 `subscription:` / `entry-state:` 数量与老库一致，再等复制器把条目聚合进来
  （窗口内的条目由复制器按 `user.timeline_db_name` 搬，不在这份脚本里）。

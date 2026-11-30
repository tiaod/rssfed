# 踩坑记录

按现象组织，便于搜索。每条记录**现象 → 原因 → 解法**。机制与设计取舍见 [ARCHITECTURE.md](../ARCHITECTURE.md)、[offline-and-pwa.md](offline-and-pwa.md)。

## 构建与启动

### `node dist/index.js` 报 `ERR_MODULE_NOT_FOUND`

- **现象**：tsc 构建成功，node 跑产物时找不到 `./app` 等相对模块。
- **原因**：`moduleResolution: bundler` 下相对导入不带扩展名，tsc 原样输出，Node ESM 却要求显式扩展名。
- **解法**：改用 esbuild 打包（`build:bundle`）内联本地源码、第三方依赖保持 external；镜像与 CI 都走这条。

### 容器里跑临时脚本报 `ERR_MODULE_NOT_FOUND`

- **现象**：`docker compose exec server node /tmp/check.mjs` 找不到 `@aws-sdk/client-s3` 等依赖。
- **原因**：ESM 从**脚本所在位置**向上找 `node_modules`，`/tmp` 不在 `/app` 之下。
- **解法**：把脚本放进应用目录，如 `docker compose cp check.mjs server:/app/packages/hono-server/`；或用 `exec -w /app/packages/hono-server`。

## 配置与环境变量

### server 报 `You are not a server admin`，CouchDB 代理认证配置失败

- **现象**：容器日志出现该错误，proxy auth 没配上。
- **原因**：`COUCHDB_USER` 没设或只在 `env_file` 里，而 `couchdb/client.ts` 的默认值是**空字符串**（不是 `admin`），Basic 认证变成 `:password`。
- **解法**：编排里给 server 显式传 `COUCHDB_USER: ${COUCHDB_USER:-admin}`，与 CouchDB 容器同用户名。

### 登录后看不到任何订阅内容，`/api/couchdb/proxy/*` 全部 401

- **现象**：能登录，但时间线与订阅列表空白；`/api/couchdb/proxy/<库名>/...` 全 401，响应体 `{"error":"unauthorized","reason":"You are not authorized to access this db."}` —— 这是 **CouchDB** 的措辞；Hono 拦下的是 `{"error":"unauthorized"}`（那才是会话 cookie 失效）。
- **原因**：CouchDB **只在启动时**读 `chttpd/authentication_handlers`（启动后改 config 无效，3.5 已移除 `POST /_restart`），而 server 是「连上 CouchDB 才写配置」，`proxy_authentication_handler` 因此从未挂载：带 `X-Auth-CouchDB-*` 的请求全被当匿名用户、被库级 `_security` 拒绝，同步整体失败。
- **排查**：进 CouchDB 容器看运行时认证链——
  ```bash
  docker exec <couchdb 容器> curl -s http://localhost:5984/_session
  # 正常：{"info":{"authentication_handlers":["cookie","proxy","default"]}}
  # 故障：{"info":{"authentication_handlers":["cookie","default"]}}   ← 缺 proxy
  ```
  `_node/_local/_config/chttpd/authentication_handlers` 里写着 proxy 也算不了数，那只是配置而非运行时状态。
- **解法**：把配置固化到 CouchDB 启动时会读的 ini —— [deploy/couchdb-proxy-auth.ini](../deploy/couchdb-proxy-auth.ini)，两个 compose 已挂到 `/opt/couchdb/etc/local.d/00-proxy-auth.ini`。两个坑：**不能加 `:ro`**（只读会让 entrypoint 的 chown 失败，容器无日志直接 exit 1）；**前缀必须 `00-`**（否则 `COUCHDB_PROXY_SECRET` 会被写进 local.d 里最后加载的 `docker.ini`，即受版本控制的文件）。跑歪的实例重建即可：`docker compose --env-file .env.production -f docker-compose.prod.yml up -d couchdb server`（重建 couchdb 会丢掉容器内的 `docker.ini`，两个要一起重建）。启动时自动校验（[couchdb/proxy-auth.ts](../packages/hono-server/src/couchdb/proxy-auth.ts)），未挂载会在日志里给出修复动作。
- **注意**：`chttpd_auth/secret` 与 `proxy_use_secret` 每次请求读取，仍由 server 启动时写入，不进 ini、不入版本控制。

### 改了 `.env.production` 却不生效

- **原因**：`env_file` 的变量在**容器创建时**注入，`docker compose restart` 不会重新读取。
- **解法**：用 `up -d --no-build <service>` 重建容器。

### 未知的 `STORAGE_DRIVER` 静默走了别的后端

- **现象**：驱动名拼错，服务照常启动但头像上传失败。
- **原因**：分派逻辑只判断已知值，其余落到默认分支。
- **解法**：`createStorageFromEnv()` 现在对未知取值**直接抛错**，配置错误在启动时暴露。

### 示例配置与真实环境脱节

- **现象**：`.env.example` 写的是 Garage（`localhost:3900` / `region=garage`），实际 dev 用的是 SeaweedFS（`8333` / `us-east-1`），照示例配连不上。
- **教训**：示例文件是文档，改环境时容易忘记同步；已把示例对齐到实际在用的服务。

### 控制台刷 `GET /api/couchdb/proxy/` 404（数量≈订阅数+1）

- **现象**：同步时控制台出现一条 `GET /api/couchdb/proxy/` 404，功能正常，没有别的报错。
- **原因**：这是 **PouchDB 建立复制前对远端库的 uuid 探测**，不是脏数据 —— 探测打的是「去掉库名段后的路径」，所以整次同步只有这一条 404；拿不到 uuid 时 PouchDB 回退用远端库 URL 当复制 id，同步不受影响。
- **快速验证**（库名从 `GET /api/couchdb/sync-targets` 拿，只有一个用户库）：
  ```js
  const PouchDB = require('pouchdb')
  const db = new PouchDB('http://localhost:3001/api/couchdb/proxy/user-timeline_xxxxxxxxxxxxxxxx')
  await db.id() // 实际发出 GET .../user-timeline_xxx/ 和 GET .../proxy/（后者就是那条 404）
  ```
- **解法**：后端对探测路径返回 CouchDB 风格的根信息（`couchRootInfo`）：[routes/couchdb.ts](../packages/hono-server/src/routes/couchdb.ts)，回归用例 [couchdb-proxy-route.test.ts](../packages/hono-server/src/__tests__/couchdb-proxy-route.test.ts)。**响应里必须不带 `uuid`**：带上后 `api.id` 就改用 `uuid + 库名` 当复制 id，既有 checkpoint 全部失效、用户库白跑一次全量重同步（第一版带 uuid 时每个库都多出一条 `_local/...` 404）。
- **别从这条 404 推断「有脏订阅」**：代理不再按业务 id 拼地址，空 feedId 的订阅在前后端都会被过滤掉（[usePouchDb.ts](../packages/nuxt-client/app/composables/usePouchDb.ts) 的 `isValidDbId`、[services/feeds.ts](../packages/hono-server/src/services/feeds.ts) 的 `listSubscriptionsForUser`），不会进入同步队列。

### 同步时 `.../proxy/<库名>/_local/<id>` 返回 404

- **现象**：`GET /api/couchdb/proxy/<库名>/_local/xxxx==` 404，响应体 `{"error":"not_found","reason":"missing"}`。
- **原因**：PouchDB 复制前的 **checkpoint 读取**：checkpoint 尚不存在时 CouchDB 就返回 404，PouchDB 据此从头复制、结束时 PUT 写入。**属于正常链路**，只有首次会 404，之后同一复制 id 会命中并返回 200。
- **排查**（路径里的库名是随机生成的，不是 `feed_<feedId>`；库名在 `user.timeline_db_name` 列，`GET /api/couchdb/sync-targets` 下发的就是它）：
  ```bash
  docker exec hono-server-postgres-1 psql -U rssfed -d rssfed -c \
    "select timeline_db_name from \"user\" where id='<userId>';"
  curl -s -u admin:admin "http://localhost:5984/<timeline_db_name>/_local_docs?include_docs=true"
  ```
  复制过就能看到 `_local/<replicationId>` 文档（`_rev` 递增、带 `last_seq`）。
- **什么时候才是真问题**：**每次**同步都 404 且库里始终没有 checkpoint —— 说明 PUT 失败（权限或代理问题），每个订阅会反复全量复制。
- **复制 id 一变就重同步**：id 由本地库名 + 远端库 URL 决定，改过 `COUCHDB_PROXY_SECRET`、库名重建、代理地址格式调整都会让 checkpoint 作废。

### 同步成片 `400 invalid_database`：前端还是旧版本

- **现象**：升级后端后，同步请求全部 `400 {"error":"invalid_database","reason":"... 不是本服务可代理的库名", ...}`。
- **原因**：代理只接受真实库名，旧版前端仍按业务 id 拼地址（`/api/couchdb/proxy/feed/<feedId>`）；旧页面还跑着旧 JS（新版 SW 先待命，等用户点更新才激活，见 [offline-and-pwa.md](offline-and-pwa.md)）。
- **解法**：刷新页面即可，错误响应里的 `hint` 也写了这条。

### 服务器被打满、站点 502：几百条**常驻**复制一起追赶（**该形态已整体删除**）

- **现象**（仅旧版本）：站点间歇 502，`uptime` 显示 2 核负载 20+、swap 用满；CouchDB 日志成片
  `replication_auth_error ... _session ... sel_conn_closed`、`changes_reader_died`、
  `filter_fetch_error: Could not open source database`。
- **原因**（仅旧版本）：「每个 (用户 × 订阅源) 一条**常驻**复制」—— 一个 625 个源的账号就是 625 条。
  用 `max_jobs` 压并发必然**饿死**（常驻任务跑到 running 就永不结束、不释放槽位）。
- **现状**：整条链路（常驻复制 → 按需一次性复制 → **共享源库本身**）已经删除。
  新模型里**没有 CouchDB 复制**、**没有 `_replicator` 任务**、**没有 PostgreSQL 水位表**：
  抓取按 owner 各自进行，直接写进各自用户库（见 [ARCHITECTURE.md](../ARCHITECTURE.md#同步架构分层)）。
  如果现在的部署里还能看到 `_replicator` 文档或 `timeline_source_sync` 表，
  说明还有旧数据残留 —— 跑一次 `scripts/reset-to-owner-model.ts`：
  ```bash
  cd packages/hono-server
  npx tsx scripts/reset-to-owner-model.ts --dry-run   # 先看会删什么
  npx tsx scripts/reset-to-owner-model.ts --yes       # 真删
  ```

### 重建 / 新订阅时一次写入几千到几万条：墓碑重放（**机制上已不可能**）

- **现象**（仅旧版本）：`[Timeline] 同步源 xxx（用户=…）写入 4782 份、5070ms` 出现在新订阅/重建时；
  用户库 `doc_del_count` 一路涨。
- **现状**：产生墓碑的两条前提都不存在了 ——
  1. 没有复制，所以没有「从 0 重扫把源库墓碑再搬一遍」；
  2. 保留只用 **`_purge`**（`couchdb/retention.ts`），库里不产生墓碑。
- **如果仍然看到 `doc_del_count` 上涨**，那是旧版本留下的存量墓碑，不是新产生的。
  新模型下直接删库重建更省事（用户重新订阅即可）；历史清墓碑脚本已随旧链路删除。

### 条目没有配图：抓取时图片压缩失败

- **现象**：worker 日志里出现 `[EntryImages] … 失败 N 张 原因[…]`，对应条目照常入库、只是没有图片附件。
- **原因**：看 `reason`（取值见 `images/fetch.ts` 的 `ImageFailReason`）——`http-status`（403 防盗链 / 404 / 5xx）、`content-type`（返回的不是图片）、`too-large`（源图超过 `maxSourceImageBytes`）、`timeout` / `network`（连不上或读取超时）、`redirect-limit`（跳转超过 3 次）、`decode`（sharp 解不出来）、`invalid-url`（地址不合法或不是 http(s)）。这条链路只在**抓取**时跑，失败只记数不阻塞，聚合不会再重试。
- **解法**：先直接 `curl -I <源图 URL>` 确认可达；大图调大 `MAX_SOURCE_IMAGE_BYTES`（全局唯一入口 —— 按源覆盖的图片参数随「订阅源管理」一起删除了）。同一张图 + 同一组参数只会失败一次，不会反复重试拖慢抓取；已经入库的条目要等下次抓到新条目或按源重抓才会带上图。

### 同步全报 `Database does not exist`：库名还登记着，库却没了

- **现象**：订阅列表正常、`GET /api/couchdb/sync-targets` 也下发库名，但同步返回 CouchDB 的 `{"error":"not_found","reason":"Database does not exist."}`。
- **原因**：库名解析走快路径：已登记的库名直接返回、不再校验库是否还在（[client.ts](../packages/hono-server/src/couchdb/client.ts) 的 `resolveDatabase`），手工删库、数据卷丢失**不会自动重建**。
- **解法**：把对应行的库名置空，下次寻址/抓取会重新建库：
  ```bash
  # 用户库（最常见）
  docker exec hono-server-postgres-1 psql -U rssfed -d rssfed -c \
    "update \"user\" set timeline_db_name = null where id='<userId>';"
  # Bot 产出库
  docker exec hono-server-postgres-1 psql -U rssfed -d rssfed -c \
    "update bots set couch_db_name = null where id='<botId>';"
  ```
  重建出来的是**新库**，旧数据不会回来，本地 PouchDB 也会因远端库 URL 变化全量重同步一次（用户状态文档要从客户端再推上来，见下面那条）。库级 `_security` 只在建库时设置一次，改坏了同样用置空库名的方式重建。
  旧版本还有第三条 `update feeds set couch_db_name = null ...` —— `feeds` 表已随共享源库删除，现在没有这一行可改。

### 约 1/64 的源「订阅在、队列在跑、这个源永远抓不动」：feedId 以下划线开头

> **新数据不会再发生**：feedId 已改为随机生成（小写字母+数字，不含 `_`），见
> [`subscription-doc.ts`](../packages/hono-server/src/couchdb/subscription-doc.ts) 的 `generateFeedId`。
> 但**存量订阅还在用旧的 base64url id**，所以下面这套前缀逻辑必须保留，删了那批源会立刻复发。

- **现象**：这个源每次抓取都失败（`_local/schedule` 里 `errorStreak` 一直涨），
  用户库里的条目与 FeedDoc 都不会更新。
- **原因**：存量 feedId 由 `sha256(url).base64url.slice(0, 16)` 派生，base64url 字母表含 `_`，
  于是约 1/64 的源 feedId 以 `_` 开头，而 CouchDB **保留** `_` 开头的文档 id：
  ```
  Error: Only reserved document ids may start with underscore.
  ```
  `updateFeedDoc` 在写条目**之前**跑且没有 try/catch，所以这个错会把整轮抓取带走 —— 不是
  "只有图标丢了"。错误只落在那一次 job 上，没有回显到任何用户可见的地方，很容易漏看。
- **解法**：所有 owner 库里 FeedDoc 的文档 id 一律走 [`doc-ids.ts`](../packages/hono-server/src/couchdb/doc-ids.ts)
  的 `feedDocId()` —— 以 `_` 开头的 feedId 加 `feed` 前缀（加完长度 20，与未加前缀的 12/16 位不可能撞车），
  其余原样返回，所以存量文档不受影响、**不需要迁移**。前端
  [`utils/feedDocId.ts`](../packages/nuxt-client/app/utils/feedDocId.ts) 有一份同样的实现，两边必须同步改。
- **排查**：没有全局源表可查了，只能直接看用户库 —— 里面 `feed_`/`feed` 开头的文档是否缺了某个订阅。
  按 `_` 前缀判断源已经不可行（`feedId` 只存在订阅文档里），真要定位就遍历该用户的 `subscription:` 文档，
  对照 `feedDocId(feedId)` 在库里是否存在。

### 「重建」之后内容回来了，但浏览器里看不见（**该现象已不存在**）

- **旧现象**：`POST /api/timeline/rebuild` 之后，服务端新库里有条目，但页面上的时间线还是空的。
- **旧原因**：旧模型的重建是**换一个空聚合库**，于是 ① 库名变了、客户端缓存的寻址信息还指着被删掉的旧库；② 本地为「被剪掉的条目」留着删除记录（tombstone），重建搬回来的内容在本地会被判成冲突。
- **现状**：`/api/timeline/rebuild` **不再换库**，它只是「绕开缓存、把该用户的全部订阅入队抓一遍」
  （与 `POST /refresh?force=1` 等价）。用户库就是唯一真相，新抓到的条目照常走 live 复制到端，
  所以不存在"库名变了要重挂"这一步，客户端也不再有那段等库名的轮询。
  前端若还留着 `useTimelineSettings.rebuild()`，它现在只是发一次请求。
- **别手工 `DELETE /<用户库>`**：那会连用户写的订阅/已读收藏一起删。要整体重来用
  `scripts/reset-user-timelines.ts`（换新库并让客户端重拉）。

### 升级后每个账号都"重建"了一次：v1 → v2 换库重搬（**代码已删除**）

这条只对应旧版本的一次性迁移（`_local/state.version` 从 1 升到 2 时换库重搬）。
新模型里**没有派生库**，也就没有"换库重搬"这条链路：`STATE_VERSION` 那套判断与抓取路径里的调用
已随扇出一起删除（进程内的换库实现 `rederiveUserTimeline` 也已删掉，换库只剩
`scripts/reset-user-timelines.ts` 这一个入口）。

从旧版本升级上来时，跑一次 `scripts/reset-to-owner-model.ts` 即可 ——
它会清掉旧库内容，客户端重新订阅一次就回到干净状态。

### 某个订阅源的页面永远是「暂无条目」，但源站明明有文章

- **现象**：`/rss/feed/<feedId>` 一直空，而源站有文章。
- **新模型下只有三道闸门**（没有窗口过滤、没有"脏源"、没有复制）：

  | 闸门 | 判据 | 怎么查 |
  | --- | --- | --- |
  | ① 订阅文档有效 | 有 `url`，且 `feedId` 形状合法（字母数字，可含 `-`/`_`） | 用户库里的 `subscription:<feedId>`；日志里 `[Fetch] 跳过脏订阅`；**同步日志里会写「N 条订阅需重新订阅」** |
  | ② 该源到期了 | `_local/schedule` 里的 `lastFetchedAt` + 自适应间隔 | `GET /<user-timeline 库>/_local/schedule` |
  | ③ 抓取真的成功了 | 条目数 > 0，且没被保留策略立刻裁掉 | 日志 `[Fetch] ... 新增=N 裁剪=M`；`by-feed-date` 视图 |

  最多人踩的是 ①：**重构前写入的订阅文档没有 `url`**，调度读到直接跳过。
  另一个来源是 `feedId` 形状非法（含 `/`、`:`、空白或超长）—— 它会进文档 id，
  客户端改过本地 PouchDB 就能写出这种文档。
  这些订阅在**订阅管理页显示为「错误」并说明原因**，同步日志的每轮结论里也会带
  「N 条订阅需重新订阅」，不是静默少抓。

  > `feedId` 现在是**随机的**、与 url 无关，所以「id 和地址对不上」不再是错误。
  > 要查的只有「有没有 url」和「id 形状」。换地址直接在编辑弹窗里改即可，
  > 条目与已读状态原地保留。
- **诊断**：
  ```bash
  # 订阅文档有没有 url（输出为空 = 老订阅，必须重新订阅）
  curl -s -u "$COUCHDB_USER:$COUCHDB_PASSWORD" \
    "http://localhost:5984/<user-timeline 库名>/subscription:<feedId>" | grep -o '"url":"[^"]*"'
  # 这个源抓过没有
  curl -s -u "$COUCHDB_USER:$COUCHDB_PASSWORD" \
    "http://localhost:5984/<user-timeline 库名>/_local/schedule" | head -c 600
  # 手动强抓一次（绕开缓存与"刚抓过"判定）
  curl -s -b "<cookie>" -X POST "http://localhost:3001/api/feeds/subscriptions/<feedId>/refetch"
  ```
- **解法**：缺 url → 重新订阅；没到期 → 等或 refetch；抓取失败 → 看日志里这个源的错误。
  **「重订之后历史没回来」在新模型里不再是问题**：没有 checkpoint 也不会只补增量，
  重新订阅会按发布方**当前还列着**的条目重新抓一遍（最多到保留条数 N）。

### 某个订阅源一直不搬东西（水位 / 脏源 —— **该机制已删除**）

旧版本用 PostgreSQL `timeline_source_sync` 记每 (用户 × 源) 的同步水位，
再用 `feeds.lastChangedAt` 判断"源那边有没有变化"。**整套已删除**：
没有复制、没有水位、没有脏源判定，抓取是按 owner 各自跑的。

现在遇到"这个源不更新"，看三处就够：
1. `_local/schedule` 里这个源的 `lastFetchedAt` / `errorStreak`（抓没抓、失败几次）；
2. 服务端日志里的 `[Fetch] ... 源=<feedId>`（新增/裁剪/缓存命中）；
3. 订阅文档的 `paused` 字段（用户自己暂停了）。

**不要手工编辑 `_local/schedule`** —— 它是"上次什么时候抓过"的唯一依据，
改坏了要么重复抓、要么长期不抓。要立刻重抓就 `POST /api/feeds/subscriptions/<feedId>/refetch`。

### 管理后台「编辑订阅源」改 Feed URL 报 500 `Internal Server Error`（**该入口已删除**）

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

### 订阅源/正文图片指向内网地址：SSRF 防护

- **现象**：添加或编辑订阅源时报
  `Failed to parse feed: <url>: 拒绝访问内网/保留地址: 127.0.0.1`；
  或图片缓存日志里出现 `invalid-url` 原因码。抓取失败但服务本身正常。
- **背景**：`POST /api/feeds/discover` 与抓取链路都会**按调用方给的 URL 真实发请求**，
  等于「替调用方访问任意地址」。2026-11 实测未登录即可 `POST /api/feeds/discover`
  指着 `http://127.0.0.1:5984/` 拿到内网 CouchDB 的响应体（被当成"不是 feed"而报格式错误）。
  这既是 SSRF，也是内网探测通道。
- **现在的两道闸门**（都在 `packages/hono-server/src/rss/ssrf-guard.ts`）：
  1. **鉴权**：`/discover` 要求登录（`requireAuth`）。
  2. **地址校验**：拒绝私网 / 环回 / 链路本地 / 云元数据等地址，覆盖 IPv4 与 IPv6，
     以及把 IPv4 藏在 IPv6 里的写法（`::ffff:127.0.0.1`、NAT64 `64:ff9b::`、6to4 `2002::`）。
- **为什么不写成「先解析再判断」**：那会被 DNS rebinding 绕过（第一次解析到公网、第二次
  到 `127.0.0.1`）。这里对齐 Miniflux 的 `Dialer.Control` 思路——校验放在 **Node 的
  `lookup` 回调**里（`rss/ssrf-guard.ts` 的 `GuardedHttpAgent`），**被检查的 IP 就是要连接的
  IP**，中间没有二次解析的窗口。（Go 用 `Control`，Node 用 `lookup`，语义等价。）
- **⚠️ 这个 `lookup` 钩子曾经是死代码**（2026-11 修掉，见下面「抓取直连没走受保护的 agent」）。
  只写对 `ssrf-guard.ts` 是不够的，调用方必须**真的用上**那个 agent ——
  回归用例 `src/__tests__/fetch-agent.test.ts` 钉的就是这件事。
- **本地 RSSHub 为什么不受影响**：校验只作用于**用户提交的原始 URL**，在
  `rewriteRssHubUrl()` **之前**执行；`RSSHUB_BASE_URL` 会被自动登记为可信端点
  （`allowTrustedEndpoint`），改写产物豁免。若反过来先改写再校验，本地 RSSHub 上的
  所有源会一起失效。
- **可信端点按 `协议://host:port` 精确匹配，不认裸主机名**：早先 `allowTrustedEndpoint`
  同时登记了 `host:port` 和裸 hostname，而豁免判断优先命中裸的。结果是
  「配了 `RSSHUB_BASE_URL=http://localhost:1200`」（文档推荐配置）就等于把同一台主机上的
  CouchDB(5984)、Redis(6379)、SeaweedFS(8888) 一起放行 —— 每个注册用户都白拿一个内网
  探测入口（实测 `http://localhost:5984/_all_dbs` 被判 ALLOWED）。现在端口与协议都进 key。
- **残余边界**：配置了 `RSS_FETCH_PROXY` 时，目标 IP 由代理服务器解析，本地 `lookup`
  拦不到——那条路径只剩「拒绝 URL 里直接写内网 IP」的前置检查。代理本身必须可信。
- **开关**：`SSRF_GUARD_ALLOW_PRIVATE=1` 放行全部内网地址，**仅供测试**（单测大量依赖
  `127.0.0.1` 的临时 HTTP 服务，见 `vitest.config.ts`）。生产开启等于这层防护不存在。

### 抓取直连没走受保护的 agent（SSRF 防护整体失效）

- **现象**：没有外在现象。服务正常、抓取正常、日志正常 —— 这套防护失效是**静默**的。
- **原因**：`rss/parser.ts` 的 `requestOnce` 写的是
  `const agent = useProxy ? (isHttps ? httpsAgent : httpAgent) : undefined`。
  没配 `RSS_FETCH_PROXY` 时（自建常态）`useProxy` 恒为 false，`agent` 就是 `undefined`，
  Node 用全局 agent 发请求 —— `ssrf-guard.ts` 里 `GuardedHttpAgent` 的 `lookup` 钩子
  **一次都不会被调用**。直连路径上只剩 `assertFetchableUrl()` 那次「先解析、再请求」的
  检查，而它正是 `ssrf-guard.ts` 文件头点名批评的 TOCTOU 写法：DNS rebinding 可以
  第一次解析到公网（通过检查）、第二次解析到内网（真正连接）。
  同一处写法在 `images/fetch.ts` 的 `httpGet` 里也有一份。
- **为什么没被发现**：`ssrf-guard.test.ts` 里那条「真正建连时拦下内网目标」是**直接**
  `http.get(..., { agent: guardedHttpAgent })`，验证的是 agent 本身好用，
  而不是**抓取链路有没有用它**。两个文件各自都是对的，缺的是它们之间的那一环。
- **怎么发现的**：给 `guardedHttpAgent.createConnection` 和 `http.globalAgent.createConnection`
  各包一层计数，跑一次真实 `fetchFeed`，实测输出
  `guardPaths= 0  defaultGlobalAgentPaths= 1`。
- **解法**：新增 `fetchAgentFor(useProxy, isHttps)`，直连时回落到
  `guardedHttpAgent` / `guardedHttpsAgent`；feed 抓取与图片下载共用它。
  回归用例 `src/__tests__/fetch-agent.test.ts` 断言「guard 路径 >0 且全局 agent ==0」
  （已验证：把旧写法改回去，这条用例立刻失败）。
- **教训**：安全模块**写完 ≠ 接上**。凡是「在库内部生效」的防护，都要有一条从**真实
  调用入口**出发的用例，而不是只测库自己的函数。

### 调度重叠：上一轮没跑完，`setInterval` 又进来一轮

- **现象**：同步日志里的数字对不上（来源数/到期数与实际抓取量明显不一致），
  服务端日志里同一批源在短时间内被重复入队。owner 少时完全看不出来。
- **原因**：`scheduleOwnerFetches()` 是 O(owner 数) 的，且对每个 owner **串行** await
  两次 CouchDB 往返（订阅区间查询 + `_local/schedule`）。owner 上千时一轮可能吃掉数分钟，
  而 `interval` 到点就再进来一个。两轮并行跑同一批 owner 的后果不只是重复入队：
  两轮的 `fetchRounds.begin()` 会互相覆盖对方的令牌，而令牌对不上的 job 结果会被丢弃
  （设计如此，见 `workers/fetch-round.ts`），于是流水里的「新增/失败」静默变少。
- **为什么是这里漏了**：`workers/maintenance.ts` 的两个定时器（休眠判定、自适应保留）
  都有 `running` 标志，唯独最重的抓取调度没有。
- **解法**：`scheduleOwnerFetches()` 加 `scheduleRunning` 标志，上一轮没结束就**跳过**这一轮
  （不排队等，否则积压越滚越大；调度没有「必须补跑」的义务，下一轮会重新判到期）。
  真正的一轮拆进 `runScheduleRound()`，便于单测直接驱动。
- **怎么验证的**：用例 `fetch-schedule-guard.test.ts` 把 `collectScheduleTargets` 拖慢后
  并发调三次，断言真实调用次数为 1（加标志前是 3 —— 已实测）。
- **⚠️ 这不是并行化**：它只防止重叠，不会让一轮变快。owner 数继续涨时，
  串行枚举本身仍是天花板，那时才需要改成分批并发。

### 被源站限流后仍按自己的节奏敲门（`Retry-After` / `<ttl>` 被忽略）

- **现象**：某个源进了 429，它的 `lastErrorAt` 每 15 分钟更新一次、`errorStreak` 一路上涨，
  最后停在 6 小时退避 —— 但源站其实已经明确给了"什么时候再来"。
- **原因**：`requestOnce` 面对非 200 是 `reject(new Error("HTTP 429"))`，头信息在那一句
  就丢了。而错误对象是抓取层到 worker 之间**唯一**的载体（`fetch-cache` 把 `error`
  原样透传），于是 worker 只剩 `errorStreak` 可算。同理，成功响应里的
  `Cache-Control: max-age` / `Expires` / RSS `<ttl>` 也一个都没读。
- **为什么这不是小事**：对已经被限流的源继续按 15 分钟敲门是二次伤害，也更容易被永久封。
  对照 Miniflux：`IsRateLimited()` + `ParseRetryDelay()` 会读 `Retry-After` 并写进
  `next_check_at`；成功响应则取 `max(feedTTL, cacheControlMaxAge, expires)` 作为下次间隔。
- **解法**：
  - `HttpStatusError` 带上 `status` 与响应头，429/503 的 `Retry-After` 一路传到 worker；
  - `parseRetryAfter` 同时支持 delta-seconds 与 HTTP-date，**非法值返回 null 而不是 0**
    （若当成 0，一个写坏头的限流响应就等于没有任何退避）；
  - `parseServerPacing` 取 `Retry-After` / `max-age` / `Expires` 的 max，
    但**不**把 `no-cache` / `no-store` 当成 max-age（它们与轮询频率无关）；
  - `parseFeedTtl` 处理 RSS `<ttl>`（只有 RSS 有，Atom 没有）；
  - 结果都折成 `_local/schedule` 的 `nextCheckAt`（绝对时刻 ISO 串）。
- **优先级**：`nextCheckAt` 在 `isFeedDue` 里**排在所有判定之前**，包括
  `lastFetchedAt` 判空 —— 首次抓取也可能撞上限流。且它**不给 tick 容差**：
  普通间隔有 `baseIntervalMs` 的容差（避免 15m 档塌成 30m），但"早一个 tick"
  正是源站明确拒绝的那件事，差一毫秒都不行。
- **成功时显式置 null**：源站恢复后要清掉旧时间窗，否则一个已经正常的源会被
  上一轮（限流时）写下的窗口一直压着。
- **上限 24h**：源站可以写 `Retry-After: 31536000`（一年），照单全收等于把这个源
  永久关掉、而且用户在界面上看不出原因。
- **缓存命中不带节奏**：`CachedFeed.serverPacingMs` 只在真发过请求的那一次有值。
  缓存命中意味着本来就没发请求、正处在 TTL 窗口里，再按旧声明压一次会让间隔滚雪球。

### 加 CSP 时两个 Caddy 头互相覆盖，策略静默失效

- **现象**：`deploy/Caddyfile` 里明明写了完整的 Content-Security-Policy，但浏览器
  DevTools 里只有 `frame-ancestors 'none'` 那一条 —— 脚本/连接等指令**根本没发出去**。
  更糟的是页面看起来一切正常（因为那一条本来就无害）。
- **原因**：Caddy 的 `header` 指令对**同一个响应头**是覆盖语义，不是追加。
  实测：全局 `header { ... }` 里写一条 CSP、再用 `header @matcher` 写另一条，
  带 matcher 的那条会被全局那条盖掉 —— 顺序与具体路径无关，全局块里的值永远最后生效。
- **为什么难发现**：`caddy validate` 只检查语法，**不会**告诉你两条 header 在打架；
  而浏览器只会执行最后收到的那一条（多条同名 CSP 头其实会被取交集，但这里压根没发出来）。
- **解法**：用**互补 matcher** 分发，两个 `header` 各管一段，互不重叠（清单收敛见下一条）：
  ```caddyfile
  @not_pages path /api/* /mcp ... /admin/* /favicon.ico
  @nuxt_pages not path /api/* /mcp ... /admin/* /favicon.ico
  header @nuxt_pages  Content-Security-Policy "<完整策略，含 frame-ancestors>"
  header @not_pages   Content-Security-Policy "frame-ancestors 'none'"
  ```
  两份 matcher 必须**严格互补**，否则会出现既不匹配页面、也不匹配接口的路径（谁都拿不到 CSP）。
  这份后端路径清单与 `@backend` 保持一致 —— 改一处要同步三处。
- **怎么验证的**：把真实 Caddyfile 跑成容器、反代到真实 Nuxt，逐个路径 `curl -I`
  看实际下发的是哪一条；再用无头 Chrome 打开页面确认内联脚本仍然执行
  （`window.__NUXT__` 存在、`class="light"` 被内联脚本加上）。
  只跑 `caddy validate` 会漏掉这类问题。

### 为什么 Caddyfile 的 CSP 里还留着 'unsafe-inline'

> 现状：Nuxt 侧已用 nuxt-security 注入 nonce（见下面「用 nuxt-security 补 nonce」），
> Caddy 这条**只是兜底**，不再是唯一防线。两者叠加时浏览器取交集，实测更严者生效。

- **不是偷懒**：Nuxt SSR 的每个页面都输出 **6 个内联可执行脚本**（不是 JSON-LD）：
  1. `rssfed-site-settings` 的 localStorage 预读（首屏防白闪）
  2. `__NUXT_DEVTOOLS_TIME_METRIC__`
  3. nuxt-color-mode 的同步执行（防深浅色闪烁）
  4. `window.__NUXT__` 的 config 赋值
  5. / 6. 两个 `application/json` payload
- **实测**：用无头 Chrome 验证，`script-src 'self'`（不带 unsafe-inline）会让 1~4
  全部不执行 —— 页面还能渲染，但色彩模式不生效、`__NUXT__` 缺失、首屏白闪回来。
- **要收掉它只能上 nonce**：nonce 必须在**生成 HTML 的那一刻**注入，而 Caddy 是流式反代、
  拿不到 Nuxt 的渲染上下文。可行路线是引入 nuxt-security 之类在 Nitro 层改写，
  那是另一个量级的改动。
- **所以收益放在其它指令上**：`object-src 'none'`、`base-uri 'self'`、
  `form-action 'self'`、`frame-ancestors 'none'`、`connect-src 'self'`。
  其中 `base-uri` 对 XSS 是实打实的加成（防 `<base>` 劫持页面内所有相对地址）。
- **connect-src 'self' 的前提**：生产 compose 把 `NUXT_PUBLIC_API_BASE_URL` /
  `NUXT_PUBLIC_AUTH_BASE_URL` 都设成 `${PUBLIC_URL}`（同域）。dev 是 3000/3001 分端口，
  这条会拦掉登录态查询 —— 但 `deploy/Caddyfile` 只在生产反代里生效，dev 不经 Caddy。
  实测时在 dev 栈上确实看到 `connect-src 'self'` 拦掉 `localhost:3001/api/auth/get-session`，
  属预期，不是缺陷。
- **frame-src 没有枚举那 24 个播放器白名单**：白名单由管理员在后台维护、会变，
  写死在 Caddyfile 里会与运行时配置漂移。实际拦截已在前端 `resolveIframeSrc`
  完成（见 `utils/iframePolicy.ts`），所以这里放宽到 `https:`。

### 坏源永久重试：解析失败从不放弃

- **现象**：某些订阅在同步日志里每轮都记「失败 N 个源」，`lastErrorAt` 一直更新，
  但 `errorStreak` 到 5 之后就不再增长（退避封顶 6h），于是这个源**永远**以 6 小时
  一次的节奏重试 —— 占队列、白费流量，而用户看到的是「订阅在、时间线不动」。
- **原因**：所有失败都走同一个 `errorStreak` 指数退避，没有区分「会自愈的」和
  「重试没用的」。而后者（这个 URL 已经是 HTML 登录页 / 一个 JSON API / 一份坏 XML）
  重试一万次也是同一个结果。对照 Miniflux：有独立的 `POLLING_PARSING_ERROR_LIMIT`
  （默认 3），到达后停止轮询、必须由用户手动刷新。
- **解法**：
  - `FeedParseError` 把「内容拿到了但解析不出 feed」与网络错误分开
    （feedsmith 抛的是普通 Error，多种文案，不适合调用方匹配字符串）；
  - `parseFailStreak` 与 `errorStreak` 是**两个独立计数器**，只有前者触发停止；
  - `shouldStopFetching()` 达上限返回可读原因，写入 `fetchingStoppedAt` /
    `fetchingStoppedReason`，调度侧见到 `fetchingStoppedAt` 直接跳过（不发请求）。
- **为什么只对解析失败计数**：若把网络错误也算进来，一个被墙的源（连续超时）会在
  几次之后被永久停掉 —— 而那类源正是最需要继续重试的（换代理线路、节点恢复都能自愈）。
- **为什么是 3 不是 1**：源站可能短暂吐出维护页 / Cloudflare 挑战页，一次就永久停太激进。
- **"停止"不是"静默"**：这是这套设计里最容易被做坏的一环。三处必须同时改，少一处
  就退化成「订阅在、时间线不动」：
  1. `services/feeds.ts` 的 `status`：`fetchingStoppedAt` 非空时报 `error`（否则显示 active）；
  2. `errorMessage`：带上原因并告诉用户怎么恢复（只说"出错了"等于无从下手）；
  3. **恢复入口**：`setSubscriptionPaused(false)` 与 `refetchFeed()` 都要清掉
     `fetchingStoppedAt` / `parseFailStreak`。只清 paused 的话，用户点「恢复」或
     「立即抓取」会看到接口 200、job 也入队了，但调度侧照样跳过 —— 就是"点了没反应"。
- **空 feed 不算失败**：合法但零条目的源（新开的博客）必须判成功，否则一个正常源
  会在三次之后被自动停掉。用例 `fetch-parse-limit.test.ts` 钉了这一条。

### 同一个站被同时打：`FETCH_CONCURRENCY` 不限「打谁」

- **现象**：某个源站连着返回 429 / 连接被重置，日志里它总是和另外几个源一起失败；
  但单独抓它又是好的。
- **原因**：`FETCH_CONCURRENCY`（默认 4）限制的是「同时跑几个 job」，
  **不限制目标**。一个 tick 里到期的几百个源里，完全可能有 4 个都指向同一台服务器
  （同一站点的多个栏目、或两个用户订了同一批源），它们会在同一秒对该 host
  打出 4 个并发请求。而触发限流之后又要靠 Retry-After 退避 —— 等于自己制造问题。
- **解法**：`utils/host-pacing.ts` 的 `withHostSlot(url, fn)`，按 **hostname** 分组
  （忽略端口：同一台机器的 8080 与 443 是同一套服务），默认每个 host 只允许 **1** 个
  并发请求。接在 `withProxyFallback` 上 —— 那里是 feed 抓取与图片下载的唯一出网出口，
  所以两条链路共享同一个 host 队列（这正是想要的：别让"抓 feed"和"下这张图"同时打一个站）。
- **为什么默认 1 而不是 2**：目标不是"稍微少打一点"，而是完全串行 —— 同一 host 的
  多个源往往出自同一套后端，串行反而更快（省掉连接竞争）。排队成本可忽略：
  并发 4 时最多 3 个在等，单请求最长 10s 超时。真正需要并行的是**不同 host**，
  那层没受影响（用例里专门钉了「不同 host 仍并行」）。
- **已知代价**：名额包住整条 fallback，所以「代理挂死 10s → 再试直连」期间该 host
  的其它请求也在排队。严格说代理超时那次没打到目标站、本可不占名额，
  但收窄到单次 attempt 会让代码复杂不少，而收益只在代理坏掉时体现 —— 那时整条
  链路本来就慢。
- **关闭**：`FETCH_PER_HOST_CONCURRENCY=0`（回到不限）。
- **多副本边界**：与图片并发闸门同理，这是**进程内**的。多副本部署会退化成
  「每个副本各限 N 个」，要跨副本合并得引入 Redis 信号量，复杂度超过收益。

### 「已存在条目不更新」：先统计了一轮，再按数据决定写回

- **现象**：某些源在别的阅读器里能看到全文，在这里一直是摘要。或者源站事后更正了
  正文（改错字、补数据、加「更新：」段落），本地始终是首次抓取的那一版。
- **原因**：抓取路径对已存在条目是**写一次即定稿** —— `partitionByExistence` 见到
  `present` / `tombstoned` 就 `continue`。对照 Miniflux：默认会更新已存在条目
  （`IgnoreEntryUpdates` 可关，且开了 crawler 时不更新）。
- **为什么没有直接照搬**：反过来的代价是真的。每轮全量 diff 所有条目意味着：
  每个源每轮多读 N 份**带正文**的文档（CouchDB 的 `_all_docs` 不支持 `fields` 投影，
  只能整份取回），命中修订时还要重写 —— 而每次重写都会让该库的每个浏览器收到一次变更。
  收益则取决于「源站修订到底有多常见」，那是个**经验问题**，不该靠推测决定。
- **这一版做了什么**：只**统计不写回**。`fetchOwnerFeed` 对已存在的条目按
  `content` / `description` 的长度 + sha1 指纹比对，数出「源站已修订=N」，
  由 worker 打进日志（`[Fetch] ... 源站已修订=N`）。
- **指纹为什么要带哈希**：只比长度会把「先发 100 字摘要、后补 100 字全文」判成没变
  （同长度替换）。误报会让我们高估收益而错误开启写回，漏报会让我们永远不开 ——
  两个方向都失真，所以用例 `entry-revision.test.ts` 两个方向都钉了。
- **不做归一化**：条目 content 原样入库、原样送前端，所以 `"abc "` 与 `"abc"`
  必须判为不同。trim 掉就等于对「只是多了个空格」的修订视而不见。
- **下一步（攒够数据后）**：若这个数字在真实源里经常非零，再实现写回，并且
  **只对「发布时间在 N 小时内」的条目生效** —— 老条目的修订价值低，而写放大的代价
  一样高。这个窗口取值同样需要数据支撑。
- **边界**：一次 500 份带正文的文档进内存，在 2G 的机器上可接受；
  要调大 `EXISTENCE_CHECK_CHUNK` 需先评估峰值内存。

#### 后续：已改为真正写回（`ENTRY_REVISION_WINDOW_HOURS`，默认 24）

统计跑了一轮之后改成写回，因为成本结构比原先担心的低得多：

- **没有额外读取**。`partitionByExistence` 的 `_all_docs` 查询加上 `include_docs`
  之后，正文本来就跟着回来了（CouchDB 的 `_all_docs` **不支持 `fields` 投影**，
  反正要整份取回）。原先"先查存在性、再查一遍内容"是白读一整遍，已合并。
- **代价只在命中修订时**：一次 CouchDB 写 + 该库每个客户端收一次变更。
- 每源保留 50 条（`DEFAULT_SOURCE_RETENTION_ENTRIES`），所以一轮最多比对 50 条。

三道约束（改这里时不要弄丢）：

1. **窗口**：只更新发布时间在 `ENTRY_REVISION_WINDOW_HOURS`（默认 24h）内的条目。
   老条目修订价值低，而重写代价一样高。设 0 关闭，回到"写一次即定稿"。
2. **只改文本字段**：`content` / `description` / `title`。**不重下图片** ——
   那要走下载 + AVIF 压缩（`withImageSlot` 进程级串行），代价高两个数量级，
   而旧图仍能显示。这是显式取舍：宁可图片稍旧，也不为一次文字更正重跑图片流水线。
3. **保留元数据**：`insertedAt` / `publishedAt` / `images` / 附件原样不动，
   只写 `revisedAt` 标记。

**负向路径同样重要**（用例两个方向都钉了）：
- 内容未变 → 不写（否则每轮全量重写，变成写放大）；
- 发布时间解析不出 → 不写（猜成"新条目"会让每次抓取都可能重写老内容）；
- 拿到的 `_rev` 过期 → 单条失败不影响其余，下一轮还会比对到它。

**验证方式**：起真实 CouchDB 做端到端 —— 写入带 `images` 的条目、模拟源站补全文、
确认写回后 `content` 变了而 `images` / `insertedAt` 保留；再验窗口外与内容未变
两种情况都**不写**（`_rev` 未变）。`caddy validate` 式的静态检查在这里没有意义。

### 调度成为瓶颈：owner 数增长时一轮跑不完

- **现象**：owner（用户 + Bot）数量上去之后，`[Fetch] 调度:` 那行日志的出现时刻开始
  漂移、间隔超过 `FETCH_INTERVAL`，有时和前一轮的时间戳几乎重叠。抓取本身正常。
- **原因**：`runScheduleRound` 对每个 owner 要有**两次串行 CouchDB 往返**
  （订阅区间查询 + `_local/schedule`），原来是单个 `for` 循环串行 await。
  owner 上千时一轮本身就要几分钟 —— **天花板不在抓取、在调度**。
  这也是这套「每 owner 一个库」模型相对 Miniflux 的固有劣势：那边一句
  `SELECT ... WHERE next_check_at <= now() LIMIT BATCH_SIZE` 就绕过了，
  而这里注定要逐个库去问（没有订阅关系的投影表，见 ARCHITECTURE.md 的取舍）。
- **解法**：按 owner 并发枚举，`SCHEDULE_OWNER_CONCURRENCY`（默认 4）。
  并发度与 `FETCH_CONCURRENCY` 同量级而不是一把梭：每个 owner 都是一次 CouchDB
  查询，太高会把同机的 CouchDB 打满（生产机 2G，CouchDB 与 server 共用）。
- **保住的两个语义**（改这里时不要弄丢）：
  1. **每个 owner 内部**仍然是「先结算上一轮记账、再判休眠」，且该 owner 的源
     仍然逐个入队 —— 并发只发生在 owner **之间**；
  2. 计数（`dueTotal` / `sourceTotal`）用闭包累加。并发改造最经典的 bug 是共享游标
     导致漏项，用例 `schedule-concurrency.test.ts` 专门钉了「每个 owner 都被处理一次」。
- **怎么验证并发真的发生了**：不测「并发度 == 4」（实现细节），而是观察各 owner 的
  **处理区间是否重叠** —— 并发会重叠，串行严格不重叠。这比绑定具体实现稳，
  而 `for` 循环一定会失败（把并发度改成 1 实测会让用例失败）。
- **与防重入的关系**：两者是不同问题。防重入挡的是「两轮叠加」，并发枚举让**一轮**
  变快。即使并发之后一轮仍然超时，防重入会跳过下一轮并打 warn（见「调度重叠」一节）——
  所以这两条要一起留着。

### Caddyfile 的路径清单被写三遍，已经漂移过

- **现象**：没有报错。但联邦兜底路径 `/users/*`、`/inbox`、`/inbox/*` 被当成"页面"
  套上了完整 CSP（而它们本该走非页面分支）；或者更糟 —— 某条路径既不匹配页面、
  也不匹配接口，于是**谁都拿不到 CSP**。
- **原因**：这份后端路径清单在文件里要被用三次：决定反代给谁（`@backend`）、
  决定谁拿完整 CSP（`@nuxt_pages`）、以及它的补集（`@not_pages`）。
  三处各写一遍必然漂移 —— 实际就已经漂了一处：`@backend` 比另外两处多出
  `/users/* /inbox /inbox/*`。
- **解法**：收敛成一个 `(backend_routes)` snippet，站点块里 `import` 一次展开，
  三个 matcher 由它同时给出。
- **Caddy 的三个限制**（都实测过，决定了只能这么写）：
  1. **matcher 不能定义在全局作用域** —— 会报
     `request matchers may not be defined globally, they must be in a site block`。
     所以 snippet 要定义在全局（snippet 本身合法），由站点块里的 `import` 展开；
  2. snippet **必须先定义后引用**，否则报 `File to import not found`；
  3. `{args[0]}` 这类占位符**不会**展开成一个路径列表 —— 整串会被当成单个字面量
     （实测 adapt 出来的 JSON 里就是一个带空格的字符串）。所以没法用"传参"复用清单。
- **为什么不用独立文件**：`docker-compose.prod.yml` 只挂载了 `./deploy/Caddyfile`
  这一个文件。新增 fragment 文件就要同步改 compose 挂载，而这正是之前
  「宿主机缺文件 → CouchDB 反复崩溃 → 整站 502」那类事故的诱因
  （见本文档「整站 502」一节）。**内联 snippet 不引入新的挂载面**，是这里的关键考量。
- **怎么验证的**：`caddy validate` 只保证语法；行为要靠真的跑起来 ——
  起 Caddy 容器反代真实 Nuxt，逐路径 `curl -I` 看拿到的是哪一条 CSP，
  并确认 `/api/health` 返回 Hono 的 JSON、`/welcome` 含 `__NUXT_DATA__`。

### `pnpm lint` 一直存在却没人执行，债务静默累积

- **现象**：本地跑 `pnpm lint` 报错，报的还是**早就合并的**文件 —— 实测有 4 处
  `@stylistic/arrow-parens` 错误跟着某个 PR 进了 master 并存活了很久。
- **原因**：CI 只跑 `typecheck` + `test`。`AGENTS.md` 里那句「别指望 lint 挡住问题」
  说的是实情，但根因不是工具不行，而是**没人执行**。
- **另一个更隐蔽的缺口**：根 `pnpm lint` 是 `pnpm -r run lint`，而只有 `nuxt-client`
  定义了 lint 脚本。**`hono-server` 会被静默跳过**（输出是 `Scope: 2 of 3`），
  后端的质量门禁实际上只有 `typecheck`。这不是 bug，但要知道覆盖范围 ——
  否则会以为"CI 有 lint，所以都覆盖了"。
- **解法**：`lint` 进两个 workflow：
  1. `ci.yml` —— 快速反馈；
  2. **`build-images.yml`** —— 这条才是关键的。两个 workflow 由同一次 push **并行**
     触发、彼此没有依赖（见 build-images.yml 里 test job 的注释），只加在 ci.yml
     的话 lint 挂了镜像照样会被推上 ghcr，等于把红灯代码送上生产。
- **验证**：`eslint` 在有错时退出码 1、干净时 0，所以 `run: pnpm run lint` 会真的挡住
  （用一条故意违规的临时文件实测过）。workflow 的 YAML 用 `yaml.safe_load` 解析并断言
  `Lint` 步骤在 `Test` 之前 —— 光看 diff 容易漏掉步骤顺序问题。

### 用 nuxt-security 补 nonce（替代 'unsafe-inline'）

- **为什么需要**：Caddy 是流式反代、拿不到 Nuxt 的渲染上下文，没法给 SSR 输出的
  6 个内联脚本打 nonce，只能放行 `'unsafe-inline'` —— 那等于脚本防护基本没生效。
- **解法**：`nuxt-security` 的 `40-cspSsrNonce` 插件挂在 Nitro 的 `render:html` 上，
  在 HTML 生成时给每个 `<script>` / `<style>` / `<link>` 打 nonce，并把同一个值写进
  CSP 头。这正好是 Caddy 做不到的那一步。
- **关键原理**：按 CSP3，`script-src` 里只要出现 `'nonce-xxx'`，同一策略内的
  `'unsafe-inline'` 就被忽略。所以 `nuxt.config.ts` 里**不写** unsafe-inline。
- **两条 CSP 同时存在会怎样**（实测，别凭直觉）：浏览器对**多个** CSP 头取**交集**：
  | 场景 | 内联脚本 |
  | --- | --- |
  | 只发 Caddy 的 `'unsafe-inline'` | 可执行 |
  | 只发 Nuxt 的 nonce 策略 | 被拦 |
  | 两条同时发（顺序无关） | **被拦** |
  → 所以 Caddy 那条的 `'unsafe-inline'` **不会架空** nonce 策略，它只是 Nuxt 渲染失败
  （没有 nonce 头）时的兜底。不要为"看起来干净"删掉它。
- **踩过的两个坑**：
  1. **`upgrade-insecure-requests` 会继承默认值**。传的 `contentSecurityPolicy` 对象是
     **浅合并**进默认 config 的，默认里它是 `true`，不显式写 `false` 就会带上 ——
     本地 http 试跑时浏览器把同源资源全升级成 https，整站打不开。
     第一次验证时确实在 CSP 头里看到它，漏了这条。
  2. **选项名要照 `ModuleOptions` 写**。SRI 那个叫 `sri` 而不是 `subresourceIntegrity`，
     写错 `nuxt typecheck` 会报 TS2353。
- **dev 的 connect-src**：前后端分端口，登录态查询走 `localhost:3001`。不额外放行会
  **登录不上**（better-auth 的 `/api/auth/get-session` 被拒，按钮点了没反应）。
  所以 `connect-src` 在 isDev 时追加 `backendOrigin`；生产产物里只有 `'self'`
  （已 grep 构建产物确认，dev 的 origin 不会漏进去）。
- **只开非ce 相关能力**：nuxt-security 默认还开 rateLimiter / requestSizeLimiter /
  xssValidator / csrf / sri / corsHandler / allowedMethodsRestricter，全部显式关掉。
  理由：限流在反代层考虑（在 Nuxt 层加内存 LRU 限流，多副本时失真且影响 PouchDB
  的大量小请求）；上传/表单走 Hono，到不了 Nuxt；SRI 会与 SW 预缓存清单的版本机制打架。
- **验证方式**：`curl -I` 看 CSP 头里有 nonce 且无 upgrade-insecure-requests；
  数页面里 `nonce="..."` 的个数；再用无头 Chrome 确认 `window.__NUXT__` 存在、
  `class="light"` 被内联脚本设置、CSP 违规数为 0。生产产物另外起
  `node .output/server/index.mjs` 验一遍（dev 能跑不代表 build 产物对）。
- **构建内存**：`npx nuxt build` 在本机默认 heap 下会 OOM（7.9G 机器、Node 默认约 2G），
  加 `NODE_OPTIONS=--max-old-space-size=6144` 可过。CI 的 runner 内存更大；
  但本地要构建映像时得记得这条。

### 中文源抓进来全是乱码（`body.toString("utf-8")`）

- **现象**：GBK/GB2312 编码的中文 RSS，标题和正文入库后是一串 `���ı���`。
  **入库后不可逆** —— 重抓也不会修（条目已存在，抓取路径对已有条目直接跳过）。
- **原因**：`fetchFeedWithRedirects` 拿到解压后的 `Buffer` 后直接
  `body.toString("utf-8")`，无视 `Content-Type: charset=` 与 XML 声明的 `encoding=`。
  实测一个 `<?xml ... encoding="gb2312"?>` 的源，正确解码应为 `中文标题`，
  硬解 UTF-8 得到 `���ı���`。
- **feedsmith 为什么不处理**：它底层是 `fast-xml-parser`，`parse` 的入参就是
  **JS 字符串**（`parserConfig` 里只有 `trimValues` / `processEntities` 之类的解析选项，
  没有任何编码/字节相关的项）。字节 → 字符串这一步在它之前、由调用方负责。
  对照 Miniflux：它有独立的 `internal/reader/encoding` 包（`NewCharsetReader`），
  在交给 XML 解码器之前就把 `io.Reader` 包成了正确的字符集。
- **解法**：`decodeFeedBody(body, contentType)`，顺序是
  `Content-Type` 的 charset（HTTP 头优先，RFC 7231）→ XML 声明 → UTF-8 兜底；
  JSON Feed 强制 UTF-8（RFC 8259 §8.1，按头声明的编码解反而会解坏）。
  编码名不认识时退 UTF-8，不让抓取失败。用例见 `src/__tests__/feed-decode.test.ts`。
- **注**：XML 声明必须是纯 ASCII（XML 1.0 §4.3.3），所以扫声明时按 `latin1` 读字节是安全的。

### 条目链接是 `javascript:` 时能成为同源 XSS 的一次点击

- **现象**：没有报错。恶意源的 `<link>javascript:alert(document.domain)</link>`
  原样落库，客户端把它当 `<a href>` 用。
- **原因**：条目 `link` 在 `parser.ts` 里是 `link: item.link` 原样透传。客户端
  `EntryDetail.vue` 的标题链接、`EntryToolbar` 的「阅读原文」、`useEntryShortcuts` 的
  `window.open` 都直接吃 `entry.url`，**不经过 DOMPurify** —— 净化只作用于 `content`
  那段 HTML，`url` 是独立字段。点中即是登录态，能直接打 `/api/couchdb/proxy/*`。
- **同类入口：`feed.image`**。`parsed.image?.url` 原样进 FeedDoc（`feed-doc.ts`），再被客户端
  三处 `<UAvatar :src>` 消费。危害比 link 低（`<img src="javascript:">` 现代浏览器不执行脚本），
  但它是同一个根因、同一个入口，也已经一并过 `safeLink`。
- **解法**：服务端 `safeLink()` 统一只放行 http/https（Atom 在 `findAtomLink` 出口过滤，
  因为调用点用的是 `findAtomLink(a) ?? findAtomLink(b)` 回退写法，只在调用点包容易写错）。
  在服务端置空比在每个渲染点补白名单可靠：新增渲染点不会重新引入问题。
  客户端 `EntrySocialItem.vue` 补了 `v-if="entry.url"`（`:to=""` 会被解析成当前页，
  点一下等于重新加载列表 —— 与 `EntryToolbar` 同一口径）。

### 删除订阅源后，用户那边「列表里还在、点进去空白」（**该场景已不存在**）

旧模型里一个 feed 的内容散在五处（注册表、水位表、`bot_feeds`、各用户库、共享源库），
所以"删一个源"要按顺序清五处，漏一处就留幽灵。**新模型没有共享源，这个问题从结构上消失**：

- 一个用户退订 = 只清他自己的库（订阅文档 → `entry:{feedId}:*` 前缀 `_purge` → FeedDoc 副本 →
  `_local/schedule` 里那条状态），见 `services/timeline.ts` 的 `purgeSubscriptionContent`；
- 别人订阅同一个 URL 时**完全不受影响**（他们有自己的条目副本与订阅文档）；
- `bot_feeds` 里有引用时，Bot 照旧抓它那份 —— 也没有"该删谁"的问题。

**唯一残留的风险是条目没清干净**（比如清理过程中进程被杀）。表现为"侧边栏没这个源了，
但时间线里还能翻到它的旧条目"。修法：再退订一次（清理是幂等的），或者
`DELETE /api/feeds/subscriptions/<feedId>`。

### 编辑订阅源时能存进非法地址 / `javascript:` 链接

- **现象**：把 `url` 改成 `abc`、把 `siteUrl` 改成 `javascript:alert(1)` 能存进去；
  之后抓取一直失败，或点「访问网站」执行了脚本。
- **现状**：**这个入口已经没了** —— `url` / `siteUrl` / `image` 不再接受用户修改。
  `PATCH /api/feeds/subscriptions/:feedId` 只收 `title` / `category`
  （见 `services/feeds.ts` 的 `updateUserSubscription`）；抓取地址与展示字段由抓取路径从
  订阅文档和解析结果维护。
- **但校验仍然必须存在，而且理由更强了**：订阅文档里的 `url` 是**客户端可写**的
  （PouchDB 双向同步），用户能绕过所有接口直接改本地库再同步上来。所以：
  - 写入路径（`POST /api/feeds/discover` / `subscriptions`）过一遍 `assertFetchableUrl`；
  - **抓取路径每次再验一遍**（`rss/parser.ts` 的 `fetchFeed` 第一句，含重定向逐跳校验），
    这是真正兜底的那道 —— 不能因为"写入时校验过"就跳过。
  校验规则见 `rss/ssrf-guard.ts`（内网/环回/链路本地/云元数据地址全拦）。

### 抓取配额被没人订阅的源占满：孤儿源清理（**该问题已不存在**）

旧模型里抓取调度只看 `feeds.status = 'active'`，不看有没有人订阅 —— 实测 707 条源里
**578 条（82%）是零订阅孤儿**，全都还在打外网、写库、占抓取配额。所以要有一整套
「标记 → 暂停 → 删除」的三级清理，还带 `orphan_since` 冷静期与管理员后台。

**新模型从结构上消除它**：没有全局源表，调度就是枚举各 owner 自己的订阅文档 ——
没人订阅 = 没有那条文档 = 没人抓。退订即时停止（最多多抓一轮在途的 job）。

顺带一并删掉的还有：`feeds.orphan_since` / `paused_by_system` 两列、
`services/feed-orphans.ts`、`services/feed-orphan-sweep.ts`、`/api/feeds/orphans/*` 全部端点、
以及后台「孤儿源清理」面板。

## 反向代理与网络

### https 页面上附件地址是 `http://`，图片被浏览器拦截

- **现象**：头像上传成功，`avatarUrl` 返回 `http://<域名>/api/files/...`。
- **原因**：`avatar.ts` 用 `new URL(c.req.url).origin` 拼 URL，反代之后 Node 适配器拿到的协议仍是 http。
- **解法**：优先取配置的对外地址（`BOTS_BASE_URL` / `BETTER_AUTH_URL`），都没配才回退到请求 origin。

### 只转 `/api/*` 会让联邦功能整体 404

- **原因**：Hono 除 `/api/*` 外，还用 `app.all("*")` 兜底承载 ActivityPub 端点。
- **解法**：反代必须同时转发 `/mcp`、`/mcp/*`、`/.well-known/*`、`/nodeinfo/*`、`/ap/*`、`/@*`（规则见 [deploy/Caddyfile](../deploy/Caddyfile)）。`/users/*`、`/inbox` 是 Fedify 默认路由与共享 inbox，当前未启用、实测 404，留着只为将来启用时不至于又漏。`/mcp` 不能做 301/307，否则 MCP 客户端跟随跳转会丢掉 `Authorization` 头。

### webfinger 正常但 actor 取不到：反代漏放行 `/ap/*`

- **现象**：Mastodon 里能搜到 bot 账号，但账号加载不出来、无法关注、收不到投递；站点首页与 `/api/*` 一切正常，极易误判成联邦代码有问题。
- **原因**：BotKit 的 actor 真实路径是 **`/ap/actor/{username}`**，而反代 matcher 放行的是**后端并不存在的 `/users/*`**（实测 404）。webfinger 走已放行的 `/.well-known/*`，照常返回 200 并给出 `/ap/actor/...` 链接，外部实例回来取时才落到 Nuxt 上 404。
- **解法**：反代 matcher 必须包含 `/ap/*`（以及 profile 页的 `/@*`），改完 `caddy reload`，用这条确认：
  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' -H 'Accept: application/activity+json' \
    https://<域名>/ap/actor/<bot名>     # 必须 200；返回形如 {"statusCode":404,...} 的 JSON 就是漏了
  ```
- **记录**：上线验收实测踩到，详见 [cloud-deployment-todo.md](cloud-deployment-todo.md)。

### 页面文字正常但图标整片空白：`/api/*` 抢走了 Nuxt 的图标接口

- **现象**：页面文字都在，但所有 lucide 图标空白；控制台里 `/api/_nuxt_icon/lucide.json?icons=...` 返回 404 `404 Not Found`（`content-type: text/plain`、带 `access-control-allow-credentials`，是 Hono 的 404 而不是 Nuxt 的）。
- **原因**：`@nuxt/icon` 的图标 API 挂在 Nitro 上（**`/api/_nuxt_icon/:collection`**，本项目唯一一条 `/api` 前缀的 Nitro 路由），反代的 `path /api/*` 把它一并甩给 Hono → 后端没有该路由返回 404；SSR 只输出 `<span class="iconify i-lucide:xxx">`，图标数据由客户端另取，取不到就整片空白。
- **解法**：在 `@backend` 那条 `reverse_proxy` **之前**放行（顺序不能反，Caddy 同指令按书写顺序匹配）：
  ```
  @nuxt_icon path /api/_nuxt_icon /api/_nuxt_icon/*
  reverse_proxy @nuxt_icon web:3000
  ```
  改完 `caddy reload`，用 `curl -s -o /dev/null -w '%{http_code}\n' 'https://<域名>/api/_nuxt_icon/lucide.json?icons=refresh-cw'` 验证：返回 200 且是 `application/json` 才算修好；只改前端重新构建没用。
- **另**：前端已开 `icon.clientBundle`（`nuxt.config.ts`），图标数据编译期内联进 bundle，客户端不再请求这个接口；上面的放行规则仍建议保留，将来有没进 bundle 的图标名时还会回退到它。

### 大部分图标显示、个别不显示：图标名写在 `.ts` 里，没进 client bundle

- **现象**：线上「切换视图」菜单只有「博客文章」一项有图标，其余五项空白；同一个菜单里其余 UI 图标都正常。
- **原因**：`clientBundle.scan: true` 的默认 glob 是 `**/*.{vue,jsx,tsx,md,mdc,mdx,yml,yaml}`，**不含 `.ts`**。六个版式图标的定义在 [listViews.ts](../packages/nuxt-client/app/utils/listViews.ts)（.ts 文件），扫描不到；只有 `i-lucide-newspaper` 恰好也写在 .vue 里才进了 bundle。线上客户端再回退请求 `/api/_nuxt_icon/lucide.json`，被反代分流给后端 404，于是只有这一项有图标。
- **解法**：`scan` 改成显式 glob，补上 ts/mts/js/mjs（见 [nuxt.config.ts](../packages/nuxt-client/nuxt.config.ts)）。`nuxi prepare` 后确认 `.nuxt/nuxt-icon-client-bundle.mjs` 里有这些名字即可，无需起浏览器。

### 两个「创建机器人」按钮的图标一直不显示：图标名在 lucide 里不存在

- **现象**：[bots/index.vue](../packages/nuxt-client/app/pages/bots/index.vue)、[bots/explore.vue](../packages/nuxt-client/app/pages/bots/explore.vue) 的按钮图标空白，与网络、反代、离线状态都无关。
- **原因**：写的是 `i-lucide-bot-plus`，而 lucide 里只有 `bot` / `bot-message-square` / `bot-off`，**没有 `bot-plus`**。开了 `clientBundle` 后这类错误会让构建直接失败，反而更容易发现。
- **解法**：换成集合里存在的图标（本次改为 `i-lucide-plus`）；全量校验脚本见下一条。

### 图标名全量校验（改了图标或升级图标集后跑一次）

```bash
node - <<'JS'
const fs=require('fs'),path=require('path')
const cols=fs.readdirSync('node_modules/@iconify-json')
const data=Object.fromEntries(cols.map(c=>[c,JSON.parse(fs.readFileSync(`node_modules/@iconify-json/${c}/icons.json`,'utf8'))]))
const RE=new RegExp(`i-(${cols.join('|')})-([a-z0-9-]+)`,'g')
const walk=(d,acc=[])=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);e.isDirectory()?walk(p,acc):/\.(vue|ts|js|mjs)$/.test(e.name)&&acc.push(p)}return acc}
for(const f of walk('packages/nuxt-client/app'))
  for(const m of fs.readFileSync(f,'utf8').matchAll(RE))
    if(!(m[2] in data[m[1]].icons)&&!(m[2] in (data[m[1]].aliases||{})))console.log(`无效图标 ${m[0]} → ${f}`)
JS
```

### 代理流量异常高：几百个源每 15 分钟全量重下，且能直连的源也走代理

- **现象**：代理/机场流量持续消耗，像一个常驻下载任务；抓取本身看起来一切正常（条目在更新、队列在跑）。
- **原因**：三条叠加的抓取行为，都是当初按「稳」做的取舍，不是故障：
  1. **每个源每 15 分钟抓一次、且不带条件请求** —— 内容没变也重下整份 XML（705 个源 ≈ 6.8 万次/天）；
  2. **请求不声明 `Accept-Encoding`** —— Node 的 http 默认不发，服务端就一直回未压缩全文；
     实测压缩后只剩 1/5~1/7（wechat2rss 658KB→134KB、youtube 28.7KB→4.1KB、macworld 536KB→95KB）；
  3. **默认「先代理」** —— 能直连的源（实测 wechat2rss、rsshub.bestblogs.dev、macworld）也走代理，
     这部分对计费代理是纯浪费。
- **排查**（先量级、再来源，别凭感觉调参）：
  ```bash
  # ① 本机对外入向速率（两次采样相减；WSL/宿主机都可）
  awk '/eth0/{print $2}' /proc/net/dev; sleep 30; awk '/eth0/{print $2}' /proc/net/dev
  # ② 抽样一个源，对比压缩前后传输字节（走代理时加 -x <proxy>）
  curl -s -o /dev/null -w 'plain %{size_download}\n' '<feed-url>'
  curl -s -o /dev/null --compressed -w 'gzip  %{size_download}\n' '<feed-url>'
  # ③ 看响应头有没有 ETag / Last-Modified —— 有就能在下一轮只换回 304
  curl -s -D - -o /dev/null '<feed-url>' | grep -iE 'etag|last-modified|content-encoding'
  ```
- **解法**：抓取层现在会带 `Accept-Encoding: gzip, deflate, br` 并在响应头有
  `ETag` / `Last-Modified` 时发条件请求（304 直接短路，不解析、不写入、不裁剪）。
  计费代理环境再加一行配置来避免「能直连的源也走代理」：
  ```bash
  RSS_FETCH_PREFER=direct   # 先直连；被墙域名网络级失败一次后记住并自动改走代理
  ```
  调度侧还有自适应降频（`FETCH_ADAPTIVE`，默认开）：按「距上次抓到新条目多久」把轮询从
  15m 逐级拉到 30m / 1h / 3h / 6h，抓到新内容立刻回到 15m；内容安静的源不再每 15 分钟全量轮询。
  `FETCH_ADAPTIVE=0` 可恢复旧的全量轮询，`FETCH_MAX_INTERVAL` 调整降频上限。
  代价：`direct` 下被墙源第一轮会先等满一次 10s 直连超时，之后由路由记忆（默认 30 分钟）走代理；
  想恢复旧行为删掉该变量即可（默认 `proxy`）。
- **验证**：重启服务后看连续两轮抓取——支持验证器的源第二轮应是 304（抓取耗时骤降），
  代理侧流量明显下降；订阅列表里各源的 `lastFetchedAt`（`_local/schedule`）仍照常滚动。

## 前端交互

### 条目弹窗里的正文无法用鼠标选中

- **现象**：弹窗里用鼠标拖过正文没有任何选区（`document.getSelection()` 一直是空），标题/按钮照常能点。
- **原因**：**拖选是从 `mousedown` 开始的**，而这条链路上有两处第三方默认行为在 `pointerdown` 上 `preventDefault()` —— 一旦被取消，浏览器就不再补发 `mousedown`：
  1. `scrollable` 的 `UModal`（居中弹窗，以及全屏但不固定顶/底栏）把内容**嵌在遮罩层里面**，reka-ui 给遮罩层挂了 `pointerdown` + `.left.prevent`，事件从正文冒泡上去照样被取消；
  2. 全屏档的 Swiper 默认 `simulateTouch`，把鼠标拖动也当划卡手势，同样在 `pointerdown` 上取消默认行为。
- **排查手法**：弹窗里执行 `document.addEventListener('pointerdown', e => console.log(e.defaultPrevented, e.target))`，打印 `true` 即命中本条。
- **解法**：见 `EntryDetailModal.vue` 的 `neutralizeOverlayPreventDefault`（保留冒泡、只把遮罩层那一次 `preventDefault` 置空）与 Swiper 的 `:simulate-touch="false"`（桌面翻页走浮钮与 ←/→ 键，触屏滑动不受影响）。
- **别改回 `stopPropagation`**：在正文层掐断冒泡会让 reka-ui 的外部点击状态机漏收一次 `pointerdown`，症状变成下一条（点遮罩要关两次）。

### 阅读视频类订阅源时，嵌入的视频比屏幕还宽（整页横向滚动）

- **现象**：打开一篇正文里嵌了播放器（B 站 / YouTube / 源站自建）的文章，iframe 按源站声明的 `width="800"` 铺开，在手机上把正文容器顶出视口，整页可以左右拖；同一篇里的图片却是正常的。
- **原因**：`main.css` 里「绝不超出容器」的规则只写了 `img, video`。iframe 是**替换元素**且**没有内在宽高比**，`overflow-wrap` 管不到它，`width`/`height` 属性就是它的 CSS 尺寸 —— 于是源站写多宽就渲染多宽。
- **为什么补一条 CSS 不够**：`max-width: 100%` 只能把宽度压到容器宽，`height` 仍停在源站声明的 500px，播放器被拉成竖条；而给 iframe 写 `height: auto`（img/video 那条规则）又没有比例可依，会塌成浏览器默认的 150px 横条。实测（375 视口、正文可用宽 343）三种写法分别是 `343×500`、`343×150`、`343×214`，只有第三种是对的。
- **解法**：净化阶段（`useSafeHtml` 的 `afterSanitizeAttributes`）按源站声明的宽高补 `aspect-ratio`，宽度改成 `min(声明值, 100%)`，见 [utils/iframeSizing.ts](../packages/nuxt-client/app/utils/iframeSizing.ts)；`main.css` 另补一条只兜宽度的 `iframe` 规则。内联一律带 `!important`：源站也常写 `width: 800px !important`，不带优先级会输给它。
- **不要**把 `iframe` 并进 `img, video` 那条 `height: auto` 规则（原因见上）。
- **验证**：`app/__tests__/utils/iframeSizing.test.ts`（换算规则 + 与净化管线的串联）；真实排版在 Chromium 里量过：修复前 320 视口下 `documentElement.scrollWidth` 是 1100，修复后等于视口宽。

### 视频播放器在正文里只有一条缝（高度 150px）或缩在左边一小块

- **现象**：打开一篇视频条目（B 站 / IT 之家 / B 站每周必看 / Coding Horror），播放器要么是「宽度铺满、高度只有 150px」的一条横缝，视频被压扁；要么是一个 640×360 的小方块挤在正文左边，右边一大片空白。
- **原因**：上一条只按「源站声明的宽高」缩放，而播放器的声明往往不可用：
  1. **只说宽度不说高度**：`<iframe width="100%" allowfullscreen>`（B 站 / IT 之家的导出）。宽度铺满了，高度没有比例可依，停在浏览器默认的 150px —— 1104 宽的阅读栏里就是一条 1104×150 的缝。
  2. **写的是源站自己窄栏里的尺寸**：B 站每周必看 / 旧版 YouTube 的默认嵌入是 `640×360`。照抄等于把一个 640 宽的小播放器摆在 1104 宽的正文中间偏左。
- **解法**：`isVideoEmbed` 认出播放器（`allowfullscreen`、`allow` 里的 fullscreen、class/title/id 里的 video/player/embed、地址路径里的 player/embed/video），**横向**播放器（宽 ≥ 高，或没给比例）一律 `width: 100%` + 源站比例（没给就 16:9）。
- **什么样的不铺满**：一是**竖版视频**（宽 < 高），拉成 100% 宽会变成一屏高的竖条；二是**定高嵌入**（`width="100%" height="152"` 的音频条，Spotify / SoundCloud / 腾讯视频都这么写）——高度是它自己算好的，按 16:9 撑开会变成一条 621px 高的空条，所以这条分支必须排在视频判断**前面**。
- **为什么不给所有 iframe 都铺满**：认不出来的嵌入可能是投票、地图、评论区，猜一个比例只会制造一整屏空白。所以「铺满」只给认出是播放器的，且只给横向的。
- **另一处顺带的坑**：Ghost 导出的 iframe 带 `position: absolute; top: 0; left: 0`，高度靠源站脚本写到外层 `figure` 上。那套脚本在阅读器里不存在，`figure` 高度塌成 0，一部里嵌三四个视频时全叠在正文同一位置。`applyResponsiveIframeSizing` 强制 `position: static !important` 把它按回行内。
- **验证**：`app/__tests__/utils/iframeSizing.test.ts` 的「播放器没有声明高度时补 16:9」一组（无高度补 16:9、640×360 铺满、竖版不铺满、定高音频条不动、绝对定位被清掉）。真实浏览器里量过（1264 视口、正文可用宽 1104）：IT 之家那篇从 `1104×150` 变成 `1104×621`；Coding Horror 那篇四个嵌入从叠在 `y=120` 变成依次排开、各 `1104×621`；390 视口下 `documentElement.scrollWidth` 仍等于视口宽。

### 弹窗里点过正文之后，点遮罩（弹窗外）要关两次

- **现象**：打开条目弹窗、先在正文里点一下，再点弹窗外侧**不会关闭**；再点一次才关。没点过正文时行为正常。
- **原因**：reka-ui 的 `DismissableLayer`（`DismissableLayer/utils.ts` 的 `usePointerDownOutside`）用一个内部标记 `isPointerInsideDOMTree` 区分「这次按下发生在层内还是层外」：层内按下时由 content 的 capture 阶段置 `true`，同一个 `pointerdown` 冒泡到 `document` 时再清回 `false`。正文区早先为修上一条挂了 `pointerdown` + `stopPropagation`，事件到不了 `document`，标记就一直停在 `true`；下一次点遮罩被误判成「这次也点在层内」，既不关也顺手清了标记，于是第二下才生效。
- **排查**：DevTools 里在 `EntryDetailModal` 的正文节点上确认没有 `pointerdown` 的 `stopPropagation`；或直接按「点一下正文 → 点遮罩」复现。
- **解法**：同见 `neutralizeOverlayPreventDefault` —— 不阻断冒泡，只抵消遮罩层的 `preventDefault`。回归用例：`EntryDetailModal.test.ts` 的「正文区的 pointerdown」两条；真实浏览器回归见 `report/verify-modal-outside.mjs`（未纳入版本控制）。

### 同步成功后，同步弹层里还挂着几行「已同步 0%」

- **现象**：左下角同步指示器的悬停弹层里，标题已经是「同步成功」，明细里却还留着一串上一轮的「已同步 0%」；长同步里会越攒越多（每撞一次 key 多留一行），刷新页面才干净。
- **原因**：[SyncStatusIndicator.vue](../packages/nuxt-client/app/components/SyncStatusIndicator.vue) 的明细行 `v-for` 原先拿**行文本**当 `:key`，而文本会重复 —— 并发上限是 2，两个源都还没报进度时两行都是「已同步 0%」。重复 key 会让 Vue 的 keyed diff 把两个旧节点解析到同一个新节点上，先被解析的那个节点从此没人引用，留在 DOM 里再也不会被清理（开发模式只在控制台打一条 `Duplicate keys found during update`）。
- **解法**：明细行按位置取 key（`v-for="(line, i) in details"` + `:key="i"`）—— 这些行都是纯文本、没有身份。回归用例：`app/__tests__/components/SyncStatusIndicator.test.ts` 的「明细行会重复时：重渲染不留孤儿节点」。

### 同步了几百条之后，点提示条的「查看」要卡几秒

- **现象**：长时间没开页面、同步攒下几百条新条目后，点「已同步 N 条」上的「查看」，界面要僵住几秒才换成新列表；条数越多越久，第二次点又很快。同步本身是后台跑的，同步期间并不卡。
- **原因**：PouchDB 的 map view 索引是**懒**的。`db.query` 不带 `stale` 时会先跑 `updateView()`，把 `view.seq` 之后的所有变更按 50 条一批补进索引（`pouchdb-abstract-mapreduce@9.0.0` 的 `lib/index.js`，`CHANGES_BATCH_SIZE = 50`）。同步写了几百上千条，这份积压就全压在用户点「查看」的那一次查询上。实测（`report/`，未纳入版本控制）：落后 600 条 179ms、1500 条 561ms、2000 条 880ms；索引热了之后 3–9ms。
- **不是这个原因**：`view_update_changes_batch_size` 改批大小只是把同样的活切成不同块，实测 50→737ms / 200→779ms / 500→692ms / 1200→707ms（1200 条积压），没有区别；把 `VALUE_EXPR` 投影裁小同样量不出来（142ms vs 154ms）。`stale: 'ok'` / `'update_after'` 能跳过这次补索引，但代价是**刚同步下来的条目查不出来**——提示条刚说完「已同步 N 条」，点进去却看不到，不能用。
- **解法**：既然总工作量固定，就把它从用户的点击里挪走 —— 空闲维护（`usePouchDb` 的 `runIdleIndexCatchup`）在同步静下来 30s、用户 8s 没操作时把 `timeline` 与 `by_feed` 各查一次（`limit: 1`）逼索引追上，十分钟最多一次；同时 `useSyncedEntryList` 置 `applying`，让「查看」立刻变成转圈 + 禁用（`NewEntriesBanner` 的 `loading`），加载期间提示条保持展开。
- **排查手法**：Performance 面板里点「查看」，会看到一串 `updateView` 触发的长任务；或在控制台 `db.query('local_entries_v1/timeline', { limit: 1 })` 手动计时，第一次慢、第二次快就是本条。
- **注意**：不要为了「同步时就追索引」在复制的 `change` 回调里加查询 —— 那等于把这段开销摊进同步本身，且每批都查一次反而更慢。追平只在空闲维护里做。

## 离线与 Service Worker

### 断网后页面完全打不开（连壳都没有）

- **现象**：断网后访问站点是浏览器的「无法访问此网站」，不是应用内的离线提示。
- **原因**：`public/sw.js` 没注册或注册失败。**开发环境故意不注册**（`import.meta.dev` 短路，否则缓存优先会挡住 HMR），要看离线效果必须跑生产构建：`pnpm --filter @rssfed/nuxt-client build && node packages/nuxt-client/.output/server/index.mjs`。
- **排查**：DevTools → Application → Service Workers，应看到 `/sw.js` 处于 activated；Cache Storage 里应有 `rssfed-<构建号>` 且条目数 ≈ 60。另确认 `/sw.js` 与 `/sw-manifest.json` 能直接打开（反代别拦这两条路径）。
- **注意**：SW 只在安全上下文生效（HTTPS 或 localhost）。**前面若套了 CDN，要给 `/sw.js` 禁用缓存**，否则更新永远下不来。

### 部署了新版本，页面还是旧的

- **原因与解法**：SW 更新后不会立刻接管，页面弹「有新版本可用」，点刷新才切换 —— 刻意不自动 `skipWaiting`，否则新版一激活就清旧缓存、让还在用旧页面的标签页白屏（见 [offline-and-pwa.md](offline-and-pwa.md)）。
- 提示一直不出现，多半是 `/sw.js` 被中间层缓存了（见上一条）。

### 离线打开某个页面，看到的是「当前处于离线状态」

- **说明**：该路径之前没访问过，SW 没有同路径 HTML，回退到预渲染的离线外壳 `/offline`（回退链见 [offline-and-pwa.md](offline-and-pwa.md)）；客户端接管后一般会按地址栏 URL 渲染真实页面，数据还没同步到本机就停在外壳上。
- 想让某个入口离线必达，在线时至少访问一次即可（HTML 会被缓存）。

### 离线时数据是空的

- **数据不在 Service Worker 里**：条目、订阅、已读/收藏都在浏览器 PouchDB（IndexedDB）。新设备/新浏览器首次必须联网同步一次，之后才有离线内容；SW 只负责让页面能打开。
- 清过浏览器站点数据、或换过浏览器配置，都会丢掉本地库，需要重新联网同步。

### 时间线/单源页列表空着，但同步计数在涨、右栏显示本地有几千条

- **现象**：时间线（以及单源 / 分组 / 「只看未读」）显示「暂无条目，先订阅一些 RSS 源吧」，而同一页面上「已同步 N 条」在涨、右栏「本站缓存」几百 MB；订阅列表正常、文章详情也能打开。**加 CSP 之后才出现**。
- **原因**：本地条目列表**只**走 PouchDB 的 map view（见 [utils/localViews.ts](../packages/nuxt-client/app/utils/localViews.ts)），而 map 函数在设计文档里存的是**字符串**，复制到浏览器后要用 `new Function` 现场编译（pouchdb 的 `scopeEval`）。CSP 的 `script-src` 里没有 `'unsafe-eval'` 时这一步抛 `EvalError`，`queryViewFrom` 的 catch 把它吞成空数组 —— 于是「库里几千条」和「列表空态」在界面上完全一样。
- **定位**：看 IndexedDB。主库 `_pouch_rssfed-timeline-*` 有文档，但 `-mrview-*` 索引库里 `document-store` 是 **0 行**，即索引从来没建成功过。这个对比是决定性的（同步正常也会建 mrview 库，但行数会是条目数量级）。
- **注意两处 CSP 都要改**：浏览器对多个 `Content-Security-Policy` 头取**交集**，Nuxt（`nuxt.config.ts` 的 `security.headers.contentSecurityPolicy`）与 Caddy（`deploy/Caddyfile` 的 `@nuxt_pages`）各发一条，只改一处等于没改。改完 `script-src` 里要能看到 `'unsafe-eval'`：
  ```bash
  curl -sI http://localhost:3000/ | grep -i content-security-policy
  ```
- **防复发**：[cspEval.test.ts](../packages/nuxt-client/app/__tests__/utils/cspEval.test.ts) 对两处配置都做字面量断言，删掉 `'unsafe-eval'` 会直接让 CI 红。

### 同步弹层里「本站缓存」比「云端库」大很多（有时接近一倍）

- **现象**：侧边栏同步弹层显示「云端库 379.8 MB · 3861 条 / 本站缓存 647.3 MB」，看起来像本地存了两份。
- **原因**：两个数字口径不同，不该直接比。云端是 CouchDB `GET /{db}` 的 `sizes.external`（该库**活文档**的 JSON + 附件解码字节，不含墓碑、旧修订与视图索引，见 [useTimelineCloudInfo.ts](../packages/nuxt-client/app/composables/useTimelineCloudInfo.ts)）；本地是 `navigator.storage.estimate()` 的**整站**占用（所有 IndexedDB + Service Worker 缓存 + localStorage，见 [useStorageEstimate.ts](../packages/nuxt-client/app/composables/useStorageEstimate.ts)）。多出来的部分通常是：① PouchDB 不 compact 时旧修订正文与**已删除条目的附件**不会回收（服务端在裁剪/墓碑 GC 后会 compact，见 [couchdb/retention.ts](../packages/hono-server/src/couchdb/retention.ts)，本地这份此前没人压）；② 两个 map view 各建一个 `-mrview-` 库，条目再存一份列表投影；③ IndexedDB 物理占用（LevelDB + blob 文件）比逻辑字节大 10%~30%；④ SW 的页面/静态资源缓存；⑤ 本浏览器登录过的其它账号各留一份整库副本（本地库按账号隔离且「换回来还能离线读」）。
- **现状与解法**：客户端会在同步空闲后按天 `compact()` 本地库（回收已删条目残留），设置弹窗「数据 → 其它账号的本地缓存」可一键清掉用不到的账号副本；两项都不影响服务器数据。想核对具体占用，DevTools → Application → IndexedDB 里看 `_pouch_rssfed-timeline-*` 与 `-mrview-*` 各库；清站点数据会丢掉本地缓存并整库重新同步。

### 同一浏览器换账号后，看到（并写进了）上一个账号的数据

- **现象**：A 登出、B 登录后，B 的时间线/订阅里出现 A 的订阅或已读状态；更麻烦的是 **B 的服务端用户库被写入了 A 的文档**。
- **原因**：旧版本本地 PouchDB 用固定库名（`rssfed-entries` / `rssfed-user-state`），而用户库是**双向**同步的，装着 A 数据的本地库会把文档推到 B 的远端库；增量同步记录（localStorage 的 `rssfed-synced-feeds`）也是全局 key，会让 B 整段跳过。
- **解法**：本地库名与同步记录 key 都带上账号 id（[utils/localDbName.ts](../packages/nuxt-client/app/utils/localDbName.ts)），换账号即换一套本地库；会话未就绪或未登录落到 `guest`。启动清理**删除**旧固定库名而非搬进新库 —— 旧库混着多个账号的数据，搬进去会把上个账号的数据固化后再推上远端。
- **已经被写脏的远端库**：查该账号用户库里的 `subscription:` 文档（`GET /api/couchdb/proxy/<库名>/_all_docs?startkey="subscription:"&endkey="subscription:\uffff"&include_docs=true`，库名从 `GET /api/couchdb/sync-targets` 拿），删掉不属于该账号的文档；本地侧换了库名会重新全量同步一次。

### 升级到单库方案后，旧的 user-state 库怎么处理

- **背景**：用户状态与聚合条目曾是两个库（`user-state_<随机>` + `user-timeline_<随机>`）。合并成单库后服务端只创建/下发一个库（`user.timeline_db_name`），`user.couch_db_name` 列与 `user-state_*` 库全部废弃。
- **升级动作**：先搬状态再切流量，用 [scripts/merge-user-state-into-timeline.ts](../packages/hono-server/scripts/merge-user-state-into-timeline.ts)。**搬运必须带原 `_rev`**（`new_edits: false`）：客户端本地那份状态文档的 rev 与远端一致，才不会把整份状态重新推一遍。脚本默认 dry-run、可反复执行（幂等），`--apply` 真搬、`--delete-source` 顺手删老库：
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

## PWA 与安装到手机

### 手机上「添加到主屏幕」后图标是网页截图、打开还带地址栏

- **现象**：iOS 加完主屏幕后图标是页面缩略图，点开仍是带 Safari 地址栏的普通网页。
- **原因**：`<link rel="manifest">` 没被读到（404 或路径跨域），iOS 退化成「页面截图当图标 + 普通浏览器窗口打开」（为什么必须静态同源见 [offline-and-pwa.md](offline-and-pwa.md)）。
- **排查**（**必须用站点自身的同源地址**）：

  ```bash
  curl -sI https://你的域名/api/site-settings/manifest.webmanifest   # 期望 200 application/manifest+json
  curl -s  https://你的域名/api/site-settings/manifest.webmanifest   # 看 name / icons 是否来自站点配置
  curl -sI https://你的域名/api/site-settings/icon/512.png           # 期望 200 image/png
  ```

- **反代**：三条路径都在 `/api/site-settings` 下，落在既有 `/api/*` 规则内；若把 manifest 改挂到域名根下（`/manifest.webmanifest`），必须同步加转发，否则会落到 Nuxt 上 404。
- **开发环境**：前后端分端口（3000 / 3001），靠 `nuxt.config.ts` 的 `nitro.routeRules` 把 `/api/site-settings/**` 代理到后端。⚠️ 规则**必须保持精确前缀**：写成 `/api/**` 会连带抢走 `/api/_nuxt_icon/*`，导致图标整片空白（见「反向代理与网络」那条）。

### 图标装上后显示异常，或干脆装不上

- **尺寸不符是最常见原因**：manifest 声明 `512x512` 而实际输出别的像素时，Chrome **静默丢弃**该图标，表现为「manifest 看着完全正确，但安装入口不出现」。核对实际像素：

  ```bash
  curl -s https://你的域名/api/site-settings/icon/512.png -o /tmp/i.png && file /tmp/i.png
  ```

- **Android 图标边缘被裁**：maskable 不能拿普通方图顶替 —— 用 `/api/site-settings/icon/maskable-512.png`。
- **iOS 图标发黑**：iOS 把透明区域填黑，apple-touch 图标必须不透明 —— 用 `/api/site-settings/icon/apple-touch-180.png`。
- **改了配置但手机上还是旧图标**：已安装的 PWA 会缓存图标，需要先移除再重新「添加到主屏幕」。

### 改了站点设置，manifest 没更新

- manifest 响应是 `Cache-Control: no-cache` + ETag，浏览器每次带 `If-None-Match` 验证，正常应立即生效。
- 图标 URL 带 `?v=<配置版本>`，配置一变 URL 就变、绕开长缓存；不带 `v` 的手工访问只短缓存 5 分钟（机制见 [offline-and-pwa.md](offline-and-pwa.md)）。
- 若中间层 CDN 强行缓存了 `/api/site-settings/*`，需要为该路径放行或缩短 TTL。

## 数据库与迁移

### `drizzle-kit push` 要 DROP `fedify_kv_v2`，会删掉 Bot 私钥

- **现象**：本地 `pnpm db:push` 提示 `You're about to delete fedify_kv_v2 table with N items`；线上 migrate 跑的是 `push --force`，会**自动批准**这条 DROP。⚠️ 更隐蔽的是：**表为空时连提示都不出现**，drizzle 静默 DROP。
- **原因**：`fedify_kv_v2` / `fedify_message_v2` 由 `@fedify/postgres` 自建自管、不在本仓库 Drizzle schema 里，push 把它们当成「多余的副本」；而 `fedify_kv_v2` 存着 Bot 的 ActivityPub **密钥对**（键形如 `["_botkit","bots",{username},"keyPairs"]`），删掉即永久丢失联邦身份。
- **解法**：把这两张表移出 `public` —— Fedify 的表统一建在独立 schema `fedify` 下（独立连接设 `search_path`，启动时 `ensureFedifySchema()` 幂等建 schema），drizzle 默认只管理 `public`，结构上够不着；`drizzle.config.ts` 另留 `tablesFilter: ["*", "!fedify_*"]` 作第二道防线。
- **注意**：`fedify` schema 必须先于 Fedify 建表存在（Fedify 只建表不建 schema，缺失时建表会失败）。移库后 `public` 里的旧 `fedify_*` 空表可手工 DROP。

### 加唯一约束时 `push` 会问「是否 truncate 表」

- **现象**：给已有数据的表加 `.unique()` 后，`drizzle-kit push` 会问 `Do you want to truncate <table> table?`，而 `--force` 会走 truncate 分支（清空该表）。
- **解法**：别用 `--force` 硬跑。先用等价 SQL 手工加约束 —— 数据无重复时必然成功且保留数据，之后 `push` 会认为结构已对齐：
  ```sql
  ALTER TABLE bots ADD CONSTRAINT bots_preferred_username_unique UNIQUE (preferred_username);
  ```
- **同坑的非交互表现**：CI / 管道里没有 TTY 时 drizzle 直接报 `Interactive prompts require a TTY terminal` 退出，什么都没改；想加约束就走上面的手工 SQL（旧值全是 NULL 时 NULL 之间不冲突，加约束不会因重复失败）。
- **推论**：**新加的可空列别顺手加 `.unique()`** —— 唯一性是装饰性的，代价却是一次可能清空整表的迁移（`user.timeline_db_name` 就是这么处理的，见 [auth-schema.ts](../packages/hono-server/src/db/auth-schema.ts) 的注释）。

### `pnpm db:push` 没跑，登录接口直接 500

- **现象**：`POST /api/auth/sign-in/email` 返回 500 且**响应体为空**，所有需要登录的接口都 401（看起来像认证坏了）；只有 `psql` 里能看到 `column "timeline_db_name" does not exist`。
- **原因**：Better Auth 查询 `user` 表用的是 Drizzle schema 里的完整列集合，**代码先于结构上线**（新增 `user.timeline_db_name` / `user_timeline_settings` 但没 `db:push`）时，任何读用户行的查询都报 SQL 错误。错误没有回显到 HTTP 响应里，很容易误判成 cookie / 代理认证问题。
- **解法**：`pnpm db:push`（生产由 compose 里的 migrate 服务跑 `push --force`）。排查时先看服务端日志里的 Postgres 报错，别急着怀疑认证链路。

## 对象存储

### 上传报 `NoSuchBucket`

- **原因**：应用只做 PutObject，**不会自动建桶**。
- **解法**：首次部署后手动建一次（命令见 [docker-deployment.md](docker-deployment.md) 第 9 节）。

### 用未签名请求探测 SeaweedFS 的 S3 端口返回 403

- **说明**：这是 `AccessDenied` 的正常响应，说明服务在监听，**不是故障**。

## 本地环境与工具

### `git push` 报 `Bad owner or permissions on /etc/ssh/ssh_config.d/...`

- **现象**：SSH 到 GitHub 直接失败，提示该文件属主/权限不对（WSL 里该符号链接属主成了 `nobody:nogroup`）。
- **解法**（二选一）：
  - 修正系统文件：`sudo chown -R root:root /etc/ssh/ssh_config.d /usr/lib/systemd/ssh_config.d`
  - 或让 git 绕过所有 ssh 配置：`git config --global core.sshCommand "ssh -F /dev/null -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes"`

### dev compose 的服务绑在 `0.0.0.0`，局域网可直连

- **风险**：PostgreSQL / CouchDB / Redis 都是弱口令（`rssfed` / `admin` / 无密码），而端口映射是 `5432:5432` 这类全网卡绑定，同网段设备可直接连上开发数据库。
- **解法**：全部改成 `127.0.0.1:5432:5432`，只绑宿主回环。手机调试用不到这些端口（只用到前端 3000 与后端 3001）。

## 部署环境相关

### 服务器无法 `git clone` 或拉取 Docker Hub 镜像

- **现象**：`github.com` 的 HTTPS 与 `registry-1.docker.io` 均超时；但 **GitHub SSH(22) 可用**、`ghcr.io` 可用、云厂商内网镜像加速源可用。
- **影响**：代码同步走 SSH；基础镜像走加速源；自有镜像走 ghcr。

### 服务器内存不足，构建 Nuxt 会 OOM

- **现象**：容器内 `nuxt build` 被 OOM killer 干掉（机器约 2G 内存）。
- **解法**：镜像一律在 CI（或本地）构建后推送/传输，服务器只 `pull` 与运行。见 [docker-deployment.md](docker-deployment.md) 第 10 节。

### migrate 容器退出码 0，但表/列根本没建出来（登录 500、`42703`）

- **现象**：部署"成功"、容器全绿，但登录报 500，日志里是
  `PostgresError: column "timeline_db_name" does not exist`（`code: '42703'`）；
  或者某个功能报字段不存在。`docker ps -a` 里 `migrate` 是 `Exited (0)`。
- **原因**：`drizzle-kit push` 遇到"这是重命名吗"这类**需要确认**的差异时走交互提示，而容器里没有 TTY：
  ```
  Error: Interactive prompts require a TTY terminal ... at promptColumnsConflicts
  ```
  它**打印了错误却仍然以 0 退出**。compose 的 `depends_on: migrate: service_completed_successfully`
  只看退出码，于是判定迁移成功、`server` 照常启动，而库结构停在上一个版本。
  真实事故（2026-10-11）：`user` 表要从 `couch_db_name` 改名成 `timeline_db_name`，
  这个提示从 10-09 起就把**所有**待应用的变更一起卡住 —— 连新增的
  `user_timeline_settings` 表也没建出来，而 `user.timeline_db_name` 的缺失让
  聚合链路（用户库解析）根本跑不起来，表现为"用户库里一条条目都没有"。
- **排查**：
  ```bash
  docker logs $(docker ps -aq -f name=rssfed-prod-migrate) | tail -20   # 看有没有 promptColumnsConflicts
  docker exec rssfed-prod-postgres-1 psql -U rssfed -d rssfed -c '\d "user"'   # 与 src/db/*.ts 对照
  # 或直接让下面的校验脚本点名：
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/verify-schema.ts
  ```
- **解法**：把结构手工对齐到代码声明的样子（先在本地 `drizzle-kit push --verbose` 看清它想做什么），
  然后确认 `push` 能干净跑完：
  ```sql
  -- 例：把遗留列换成代码要的列（值需要另作迁移，见下一条）
  BEGIN;
  ALTER TABLE "user" DROP CONSTRAINT IF EXISTS "user_couch_db_name_unique";
  ALTER TABLE "user" RENAME COLUMN couch_db_name TO timeline_db_name;
  UPDATE "user" SET timeline_db_name = NULL;
  COMMIT;
  ```
- **防复发**：migrate 镜像的 CMD 现在是
  `drizzle-kit push --force && tsx scripts/verify-schema.ts`。后者直接对着数据库断言
  「代码声明的表/列都在」，缺任何一项就**非 0 退出**，`server` 因此不会被启动 ——
  这个哨兵覆盖的不只是 TTY 提示，而是"push 没真正生效"的整类问题。

### 合并单库后订阅/已读收藏"消失"了：老 `user-state_` 库没搬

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

### 整站 502：CouchDB 反复重启，日志报 `{error,eisdir}`

- **现象**：反代返回 502（Caddy 没有上游）。`docker ps -a` 里 `couchdb` 是 `Restarting`，而 `server` / `web` 停在 `Created`（**从未启动过**）；doco-cd 每轮都是 `dependency failed to start: container rssfed-prod-couchdb-1 is unhealthy`，重试永远失败。
- **原因**：CouchDB 启动时遍历 `local.d/` 读配置，撞上一个**目录** —— `config:read_ini_file` 返回 `{error,eisdir}`，Erlang 直接 `application_start_failure` 崩掉。
  这个目录是 Docker 建的：bind 挂载源缺失时，短语法 `源:目标` 会**自动把源创建成一个空目录**。而 compose 里的源是宿主机路径 `${RSSFED_DEPLOY_DIR}/couchdb-replicator.ini`，那份拷贝在 doco-cd 的 clone 目录之外、**靠手工维护**，没人同步就缺文件。
  链路是：源缺失 → Docker 建出空目录 → CouchDB crash loop → 永远不 healthy → `depends_on: service_healthy` 的 server/web 不启动 → 整站 502。
  **2026-10-11 的线上事故**就是这条：仓库新增 `deploy/couchdb-replicator.ini` 后，宿主机 `/home/ubuntu/rssfed/deploy/` 里没有这个文件，被建成了空目录。**11:55:16** 第一次报 `couchdb-1 is unhealthy`，此后 doco-cd 每 3 分钟重试、失败 200+ 次，整站 502 一直到 **18:39** 恢复 —— 共 6 小时 44 分。
- **排查**：
  ```bash
  docker ps -a --filter name=rssfed-prod        # couchdb Restarting、server/web Created
  docker logs --tail 40 rssfed-prod-couchdb-1   # case_clause,{error,eisdir} + config:read_ini_file
  ls -ld /home/ubuntu/rssfed/deploy/*.ini       # 看哪一项是 drwx 而不是 -rw
  ```
- **解法**：把宿主机上的那个目录换成仓库里的真实文件，然后重建 couchdb。**不用手工介入重建**：doco-cd 下一轮（≤3 分钟）会重试上一次失败的部署，文件补齐后自然成功。
  ```bash
  # 在服务器上
  ls -ld /home/ubuntu/rssfed/deploy/couchdb-replicator.ini   # drwx 即中招
  sudo rmdir /home/ubuntu/rssfed/deploy/couchdb-replicator.ini
  # 文件从本地仓库传（scp deploy/couchdb-replicator.ini ubuntu@<服务器>:/tmp/）之后：
  sudo cp /tmp/couchdb-replicator.ini /home/ubuntu/rssfed/deploy/
  md5sum /home/ubuntu/rssfed/deploy/couchdb-replicator.ini   # 与仓库里的对齐
  ```
  手工兜底重建：`docker compose --env-file .env.production -f docker-compose.prod.yml up -d`。
- **防复发**：compose 里这两条 bind 已改用**长语法 + `create_host_path: false`**，源缺失时部署直接**硬失败**（`invalid mount config ... bind source path does not exist`），既不会悄悄建目录，也不会把一个健康的 stack 换成崩溃的 stack。代价是宿主机那份 `RSSFED_DEPLOY_DIR` 必须与 `deploy/` 同步 —— 改动 `deploy/*.ini` 后要先传再部署，见 [docker-deployment.md](docker-deployment.md) 第 10 节。
- **排查完顺手确认配置真生效**（挂上了不等于读到了）：
  ```bash
  docker exec <couchdb 容器> cat /opt/couchdb/etc/local.d/01-replicator.ini
  # 变量要在容器内展开，所以套一层 sh -c（直接写在 exec 后面会被宿主 shell 展开成空）
  docker exec <couchdb 容器> sh -c 'curl -s -u "$COUCHDB_USER:$COUCHDB_PASSWORD" \
    http://localhost:5984/_node/_local/_config/replicator'   # 期望 max_jobs=1000、max_churn=100
  ```

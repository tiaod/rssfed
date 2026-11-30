# CouchDB 与用户库

[← 排障索引](README.md)

代理认证、库名与库寻址、PouchDB 同步的 404 / 400 / 401、换账号串数据。

## server 报 `You are not a server admin`，CouchDB 代理认证配置失败

- **现象**：容器日志出现该错误，proxy auth 没配上。
- **原因**：`COUCHDB_USER` 没设或只在 `env_file` 里，而 `couchdb/client.ts` 的默认值是**空字符串**（不是 `admin`），Basic 认证变成 `:password`。
- **解法**：编排里给 server 显式传 `COUCHDB_USER: ${COUCHDB_USER:-admin}`，与 CouchDB 容器同用户名。

## 登录后看不到任何订阅内容，`/api/couchdb/proxy/*` 全部 401

- **现象**：能登录，但时间线与订阅列表空白；`/api/couchdb/proxy/<库名>/...` 全 401，响应体 `{"error":"unauthorized","reason":"You are not authorized to access this db."}` —— 这是 **CouchDB** 的措辞；Hono 拦下的是 `{"error":"unauthorized"}`（那才是会话 cookie 失效）。
- **原因**：CouchDB **只在启动时**读 `chttpd/authentication_handlers`（启动后改 config 无效，3.5 已移除 `POST /_restart`），而 server 是「连上 CouchDB 才写配置」，`proxy_authentication_handler` 因此从未挂载：带 `X-Auth-CouchDB-*` 的请求全被当匿名用户、被库级 `_security` 拒绝，同步整体失败。
- **排查**：进 CouchDB 容器看运行时认证链——
  ```bash
  docker exec <couchdb 容器> curl -s http://localhost:5984/_session
  # 正常：{"info":{"authentication_handlers":["cookie","proxy","default"]}}
  # 故障：{"info":{"authentication_handlers":["cookie","default"]}}   ← 缺 proxy
  ```
  `_node/_local/_config/chttpd/authentication_handlers` 里写着 proxy 也算不了数，那只是配置而非运行时状态。
- **解法**：把配置固化到 CouchDB 启动时会读的 ini —— [deploy/couchdb-proxy-auth.ini](../../deploy/couchdb-proxy-auth.ini)，两个 compose 已挂到 `/opt/couchdb/etc/local.d/00-proxy-auth.ini`。两个坑：**不能加 `:ro`**（只读会让 entrypoint 的 chown 失败，容器无日志直接 exit 1）；**前缀必须 `00-`**（否则 `COUCHDB_PROXY_SECRET` 会被写进 local.d 里最后加载的 `docker.ini`，即受版本控制的文件）。跑歪的实例重建即可：`docker compose --env-file .env.production -f docker-compose.prod.yml up -d couchdb server`（重建 couchdb 会丢掉容器内的 `docker.ini`，两个要一起重建）。启动时自动校验（[couchdb/proxy-auth.ts](../../packages/hono-server/src/couchdb/proxy-auth.ts)），未挂载会在日志里给出修复动作。
- **注意**：`chttpd_auth/secret` 与 `proxy_use_secret` 每次请求读取，仍由 server 启动时写入，不进 ini、不入版本控制。

## 控制台刷 `GET /api/couchdb/proxy/` 404（数量≈订阅数+1）

- **现象**：同步时控制台出现一条 `GET /api/couchdb/proxy/` 404，功能正常，没有别的报错。
- **原因**：这是 **PouchDB 建立复制前对远端库的 uuid 探测**，不是脏数据 —— 探测打的是「去掉库名段后的路径」，所以整次同步只有这一条 404；拿不到 uuid 时 PouchDB 回退用远端库 URL 当复制 id，同步不受影响。
- **快速验证**（库名从 `GET /api/couchdb/sync-targets` 拿，只有一个用户库）：
  ```js
  const PouchDB = require('pouchdb')
  const db = new PouchDB('http://localhost:3001/api/couchdb/proxy/user-timeline_xxxxxxxxxxxxxxxx')
  await db.id() // 实际发出 GET .../user-timeline_xxx/ 和 GET .../proxy/（后者就是那条 404）
  ```
- **解法**：后端对探测路径返回 CouchDB 风格的根信息（`couchRootInfo`）：[routes/couchdb.ts](../../packages/hono-server/src/routes/couchdb.ts)，回归用例 [couchdb-proxy-route.test.ts](../../packages/hono-server/src/__tests__/couchdb-proxy-route.test.ts)。**响应里必须不带 `uuid`**：带上后 `api.id` 就改用 `uuid + 库名` 当复制 id，既有 checkpoint 全部失效、用户库白跑一次全量重同步（第一版带 uuid 时每个库都多出一条 `_local/...` 404）。
- **别从这条 404 推断「有脏订阅」**：代理不再按业务 id 拼地址，空 feedId 的订阅在前后端都会被过滤掉（[usePouchDb.ts](../../packages/nuxt-client/app/composables/usePouchDb.ts) 的 `isValidDbId`、[services/feeds.ts](../../packages/hono-server/src/services/feeds.ts) 的 `listSubscriptionsForUser`），不会进入同步队列。

## 同步时 `.../proxy/<库名>/_local/<id>` 返回 404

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

## 同步成片 `400 invalid_database`：前端还是旧版本

- **现象**：升级后端后，同步请求全部 `400 {"error":"invalid_database","reason":"... 不是本服务可代理的库名", ...}`。
- **原因**：代理只接受真实库名，旧版前端仍按业务 id 拼地址（`/api/couchdb/proxy/feed/<feedId>`）；旧页面还跑着旧 JS（新版 SW 先待命，等用户点更新才激活，见 [offline-and-pwa.md](../offline-and-pwa.md)）。
- **解法**：刷新页面即可，错误响应里的 `hint` 也写了这条。

## 同步全报 `Database does not exist`：库名还登记着，库却没了

- **现象**：订阅列表正常、`GET /api/couchdb/sync-targets` 也下发库名，但同步返回 CouchDB 的 `{"error":"not_found","reason":"Database does not exist."}`。
- **原因**：库名解析走快路径：已登记的库名直接返回、不再校验库是否还在（[client.ts](../../packages/hono-server/src/couchdb/client.ts) 的 `resolveDatabase`），手工删库、数据卷丢失**不会自动重建**。
- **解法**：把对应行的库名置空，下次寻址/抓取会重新建库：
  ```bash
  # 用户库（最常见）
  docker exec hono-server-postgres-1 psql -U rssfed -d rssfed -c \
    "update \"user\" set timeline_db_name = null where id='<userId>';"
  # Bot 产出库
  docker exec hono-server-postgres-1 psql -U rssfed -d rssfed -c \
    "update bots set couch_db_name = null where id='<botId>';"
  ```
  重建出来的是**新库**，旧数据不会回来，本地 PouchDB 也会因远端库 URL 变化全量重同步一次（用户状态文档要从客户端再推上来）。库级 `_security` 只在建库时设置一次，改坏了同样用置空库名的方式重建。
  旧版本还有第三条 `update feeds set couch_db_name = null ...` —— `feeds` 表已随共享源库删除，现在没有这一行可改。

## 约 1/64 的源「订阅在、队列在跑、这个源永远抓不动」：feedId 以下划线开头

> **新数据不会再发生**：feedId 已改为随机生成（小写字母+数字，不含 `_`），见
> [`subscription-doc.ts`](../../packages/hono-server/src/couchdb/subscription-doc.ts) 的 `generateFeedId`。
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
- **解法**：所有 owner 库里 FeedDoc 的文档 id 一律走 [`doc-ids.ts`](../../packages/hono-server/src/couchdb/doc-ids.ts)
  的 `feedDocId()` —— 以 `_` 开头的 feedId 加 `feed` 前缀（加完长度 20，与未加前缀的 12/16 位不可能撞车），
  其余原样返回，所以存量文档不受影响、**不需要迁移**。前端
  [`utils/feedDocId.ts`](../../packages/nuxt-client/app/utils/feedDocId.ts) 有一份同样的实现，两边必须同步改。
- **排查**：没有全局源表可查了，只能直接看用户库 —— 里面 `feed_`/`feed` 开头的文档是否缺了某个订阅。
  按 `_` 前缀判断源已经不可行（`feedId` 只存在订阅文档里），真要定位就遍历该用户的 `subscription:` 文档，
  对照 `feedDocId(feedId)` 在库里是否存在。

## 某个订阅源的页面永远是「暂无条目」，但源站明明有文章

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

## 同步弹层里「本站缓存」比「云端库」大很多（有时接近一倍）

- **现象**：侧边栏同步弹层显示「云端库 379.8 MB · 3861 条 / 本站缓存 647.3 MB」，看起来像本地存了两份。
- **原因**：两个数字口径不同，不该直接比。云端是 CouchDB `GET /{db}` 的 `sizes.external`（该库**活文档**的 JSON + 附件解码字节，不含墓碑、旧修订与视图索引，见 [useTimelineCloudInfo.ts](../../packages/nuxt-client/app/composables/useTimelineCloudInfo.ts)）；本地是 `navigator.storage.estimate()` 的**整站**占用（所有 IndexedDB + Service Worker 缓存 + localStorage，见 [useStorageEstimate.ts](../../packages/nuxt-client/app/composables/useStorageEstimate.ts)）。多出来的部分通常是：① PouchDB 不 compact 时旧修订正文与**已删除条目的附件**不会回收（服务端在裁剪/墓碑 GC 后会 compact，见 [couchdb/retention.ts](../../packages/hono-server/src/couchdb/retention.ts)，本地这份此前没人压）；② 两个 map view 各建一个 `-mrview-` 库，条目再存一份列表投影；③ IndexedDB 物理占用（LevelDB + blob 文件）比逻辑字节大 10%~30%；④ SW 的页面/静态资源缓存；⑤ 本浏览器登录过的其它账号各留一份整库副本（本地库按账号隔离且「换回来还能离线读」）。
- **现状与解法**：客户端会在同步空闲后按天 `compact()` 本地库（回收已删条目残留），设置弹窗「数据 → 其它账号的本地缓存」可一键清掉用不到的账号副本；两项都不影响服务器数据。想核对具体占用，DevTools → Application → IndexedDB 里看 `_pouch_rssfed-timeline-*` 与 `-mrview-*` 各库；清站点数据会丢掉本地缓存并整库重新同步。

## 同一浏览器换账号后，看到（并写进了）上一个账号的数据

- **现象**：A 登出、B 登录后，B 的时间线/订阅里出现 A 的订阅或已读状态；更麻烦的是 **B 的服务端用户库被写入了 A 的文档**。
- **原因**：旧版本本地 PouchDB 用固定库名（`rssfed-entries` / `rssfed-user-state`），而用户库是**双向**同步的，装着 A 数据的本地库会把文档推到 B 的远端库；增量同步记录（localStorage 的 `rssfed-synced-feeds`）也是全局 key，会让 B 整段跳过。
- **解法**：本地库名与同步记录 key 都带上账号 id（[utils/localDbName.ts](../../packages/nuxt-client/app/utils/localDbName.ts)），换账号即换一套本地库；会话未就绪或未登录落到 `guest`。启动清理**删除**旧固定库名而非搬进新库 —— 旧库混着多个账号的数据，搬进去会把上个账号的数据固化后再推上远端。
- **已经被写脏的远端库**：查该账号用户库里的 `subscription:` 文档（`GET /api/couchdb/proxy/<库名>/_all_docs?startkey="subscription:"&endkey="subscription:\uffff"&include_docs=true`，库名从 `GET /api/couchdb/sync-targets` 拿），删掉不属于该账号的文档；本地侧换了库名会重新全量同步一次。

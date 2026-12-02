# 抓取链路

[← 排障索引](README.md)

调度与防重入、限流与退避、SSRF 防护、解析失败与放弃、编码、图片与出网流量。

## 条目没有配图：抓取时图片压缩失败

- **现象**：worker 日志里出现 `[EntryImages] … 失败 N 张 原因[…]`，对应条目照常入库、只是没有图片附件。
- **原因**：看 `reason`（取值见 `images/fetch.ts` 的 `ImageFailReason`）——`http-status`（403 防盗链 / 404 / 5xx）、`content-type`（返回的不是图片）、`too-large`（源图超过 `maxSourceImageBytes`）、`timeout` / `network`（连不上或读取超时）、`redirect-limit`（跳转超过 3 次）、`decode`（sharp 解不出来）、`invalid-url`（地址不合法或不是 http(s)）。这条链路只在**抓取**时跑，失败只记数不阻塞，聚合不会再重试。
- **解法**：先直接 `curl -I <源图 URL>` 确认可达；大图调大 `MAX_SOURCE_IMAGE_BYTES`（全局唯一入口 —— 按源覆盖的图片参数随「订阅源管理」一起删除了）。同一张图 + 同一组参数只会失败一次，不会反复重试拖慢抓取；已经入库的条目要等下次抓到新条目或按源重抓才会带上图。

## 订阅源/正文图片指向内网地址：SSRF 防护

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
- **⚠️ 这个 `lookup` 钩子曾经是死代码**（2026-11 修掉，见下面[「抓取直连没走受保护的 agent」](#抓取直连没走受保护的-agentssrf-防护整体失效)）。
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

## 抓取直连没走受保护的 agent（SSRF 防护整体失效）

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

## 调度重叠：上一轮没跑完，`setInterval` 又进来一轮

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

## 被源站限流后仍按自己的节奏敲门（`Retry-After` / `<ttl>` 被忽略）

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

## 坏源永久重试：解析失败从不放弃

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

## 同一个站被同时打：`FETCH_CONCURRENCY` 不限「打谁」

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

## 「已存在条目不更新」：先统计了一轮，再按数据决定写回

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

## 调度成为瓶颈：owner 数增长时一轮跑不完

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

## 中文源抓进来全是乱码（`body.toString("utf-8")`）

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

## 代理流量异常高：几百个源每 15 分钟全量重下，且能直连的源也走代理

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
  计费代理环境再用白名单限定「哪些域名才走代理」（见下一节）：
  ```bash
  RSS_FETCH_PROXY_HOSTS=huggingface.co   # 只有被墙的源走代理，其余直连不烧流量
  ```
  调度侧还有自适应降频（`FETCH_ADAPTIVE`，默认开）：按「距上次抓到新条目多久」把轮询从
  15m 逐级拉到 30m / 1h / 3h / 6h，抓到新内容立刻回到 15m；内容安静的源不再每 15 分钟全量轮询。
  `FETCH_ADAPTIVE=0` 可恢复旧的全量轮询，`FETCH_MAX_INTERVAL` 调整降频上限。
- **验证**：重启服务后看连续两轮抓取——支持验证器的源第二轮应是 304（抓取耗时骤降），
  代理侧流量明显下降；订阅列表里各源的 `lastFetchedAt`（`_local/schedule`）仍照常滚动。

## 抓取走了哪条链路取决于「上次哪条走通过」—— 配置说不清、故障被掩盖

- **现象**：配的是直连（或配的是代理），实际抓取却走另一条；代理挂死时抓取看起来全正常，
  直到所有依赖代理的源一起失败才发现。看 `RSS_FETCH_PROXY` / `RSS_FETCH_NO_PROXY` 推不出
  某个源这次走的哪条链路，日志里也没有痕迹。
- **原因**：早期实现是「先试一条 → 网络级失败就自动换另一条 → 把走通的那条按域名记住
  （`routeMemos`，TTL 默认 30 分钟）」。三项叠加：
  1. 先试哪条由 `RSS_FETCH_PREFER`（proxy/direct）决定，但**只影响「没有记忆时」**，
     有记忆就一律沿用记录；
  2. 网络级失败（超时/重置/ENOTFOUND）自动换另一条重试，HTTP 4xx/5xx 不换；
  3. 成功后把链路写进内存记忆，后续请求不再看配置。
  于是「走不走代理」实际是**运行时学习出来的**，不是配置出来的：同一份配置在不同机器、
  不同时间表现不同，而它本来应该是可预期的运维决定。它还是为了省事把故障藏起来 ——
  代理不可用时静默回落直连，等于代理这一层形同虚设。
- **解法**（2026-12-02）：**删掉路由记忆与失败自动切换**，`withProxyFallback` 退化成
  「`shouldProxy()` 判一次就定死」，失败如实上抛给调度层记 `errorStreak` / 退避。
  现在只有两个显式开关：
  ```bash
  RSS_FETCH_PROXY=http://172.29.96.1:7897   # 留空 = 永不使用代理
  RSS_FETCH_PROXY_HOSTS=huggingface.co      # 留空 = 配了代理就全局走；填了 = 只有名单内走代理
  ```
  `RSS_FETCH_NO_PROXY`（默认本机）优先级高于名单 —— 本地 RSSHub 永远不会被丢进代理。
  `RSS_FETCH_PREFER` / `RSS_FETCH_ROUTE_TTL` 已移除，留着也不生效。
- **名单可以在后台维护**（2026-12-02 追加）：`RSS_FETCH_PROXY_HOSTS` 要改就得动 .env 再重启，
  而名单恰恰是「逐域名试出来、源多了要长期加」的东西，所以搬进了数据库：
  管理后台 →「抓取代理」→「走代理的域名」（`site_settings.proxy_hosts`，组件是
  `components/admin/SiteSettingsManager.vue` 的 `UInputTags`，与 iframe 白名单同款）。
  保存后**立即生效、不需要重启**（写库成功后刷新 `rss/parser.ts` 的 `runtimeProxyHosts`）。
  优先级是「数据库 → 环境变量」：库里为 `null` 时回退 env（单机部署行为与以前一致），
  存过就以库为准；**空数组 ≠ null** —— 前者是「不限制」（配了代理就全局走），后者是「没配过」。
  校验在 `rss/proxy-hosts.ts`（纯函数，只收主机名，粘整条 URL 会被拒）。
- **代价（已知且接受）**：被墙的源必须**显式列进名单**，否则它会一直直连、一直失败。
  排查时看 `_local/schedule` 里该源的 `lastErrorKind` / `errorStreak` 就能定位。
  迁移时逐个域名实测一遍（`curl` 直连与 `-x <proxy>` 各跑一次），只把直连确实不通的放进去 ——
  2026-12-02 本机 121 个订阅 URL 里，只有 `huggingface.co` 直连不通、经代理 200。
- **注意**：单个 URL 的一次超时不算「被墙」（网络抖动、源站偶发慢都会这样），
  实测要取多次、或直接看调度里是否连续失败，别凭一次 `curl` 就把域名塞进名单。

## 会跳转的 feed 稳定报 403：跳转链上把 `Set-Cookie` 丢了

- **现象**：某个源加进订阅后一直报 `HTTP 403`，但在浏览器里打开同一个地址一切正常
  （能看到 XML）。反复「立即重试」、改代理都没用。
  实例：`https://cn.technode.com/feed`（2026-12-02）。
- **原因**：该站的真实行为是**先 301、再验一块 cookie**：
  1. `GET /feed` → `301 Location: /feed/`，响应头带 `Set-Cookie: __cf_bm=…`；
  2. `GET /feed/` **不带**这块 cookie → `403`（Cloudflare 挑战页）；
     带上 → `200 application/rss+xml`。

  而 `fetchFeedWithRedirects` 原先逐跳跟随时**一个 `Set-Cookie` 都不保存** ——
  等于一个"记不住东西"的客户端，第二跳永远拿不到第一跳发的通行证。
  浏览器不会这样（RFC 6265），所以浏览器能打开、我们打不开。
- **怎么确认的**（别猜，取分布）：反复请求直到出现 301，用**那次响应自己的** `Set-Cookie`
  请求下一跳，与不带 cookie 的请求对照。实测 4 轮：

  ```
  带 cookie  -> /feed/ = 200（4/4）
  不带 cookie -> /feed/ = 403（12 次里 11 次，偶尔 200 是边缘节点差异）
  ```

  同一实验也排除了两个常见猜测：**换 UA 没用**（`RSSFed/0.1.0` 与完整 Chrome UA 各 25 次
  全 403）、**补齐浏览器头也没用**（`sec-ch-ua` / `Sec-Fetch-*` / `Accept-Language` 四组
  组合各 25 次全 403）。所以不是"被当成爬虫"，就是缺凭证。
- **解法**：新增 `rss/cookie-jar.ts`（`tough-cookie` 上的薄适配层），在
  `fetchFeedWithRedirects` 里逐跳 `jar.store(url, res.headers["set-cookie"])` /
  `jar.headerFor(url)`。图片下载（`images/fetch.ts` 的 `downloadImage`）同样的跟随结构，
  一并接上。
- **为什么用 `tough-cookie` 而不是自己解析**：这块规则比看上去多得多 —— host-only 与
  `Domain` 的差别、后缀必须落在 `.` 边界（`evilexample.com` 不能命中 `example.com`）、
  `Max-Age` 压过 `Expires`、`Path` 的目录默认值与匹配、`Secure` 降级、public suffix
  （`Domain=com` 要拒掉，靠 tldts 的 PSL 数据）—— 而**每一条错了都只是静默的抓取失败**
  （表现是"某个源一直 403"），排查成本极高。`tough-cookie` 是这件事的事实标准
  （axios、got、jsdom、fetch-cookie 都在用）。它本来就已经在依赖树里（jsdom 带进来的），
  现在从传递依赖升为直接依赖，没有真正多装一份。
  - 本模块只做两件事：收敛 `Set-Cookie` 的 `string | string[]` 形状，以及
    **让畸形头不抛错**（`ignoreError`）。其余语义全交给库，不做二次判断。
  - `looseMode` 是必需的：严格模式会因"不在 public suffix 下"丢掉单段主机名
    （本地自建服务如 `http://wiki/feed` 很常见），而那正是最容易踩到跳转 + cookie 的场景。
    实测 `Domain=com` 在 loose 下仍被正确拒绝。

  刻意守住的边界（改这里时别弄丢）：
  - **jar 的生命周期 = 一次 `fetchFeed`**，不跨轮次持久化。源站用 cookie 表达的是「这次给
    跳转目标的通行证」；`__cf_bm` 本身也只活 30 分钟，留到下一轮既没依据又让行为随时间漂移。
  - **非 200 的响应也收 cookie**：挑战页自己会发 `__cf_bm`，"先被塞一块饼、下一跳才放行"
    的站点不必单独写一遍。
  - **https 设下的 cookie 不发给明文 http**（中间跳降级时不泄密）。这条会让"本地 http 测试
    服务带 `Secure`"的场景失败 —— 那是**对的**，测试里别硬塞 `Secure`（见用例注释）。
  - **不因为畸形条目不抓取**：抓取失败只该由网络/源站决定，不该由一行坏响应头决定。
    注意 `novalue` 这类输入在 Cookie 头语法里其实是合法的 nameless cookie，
    所以用例只断言"不抛错"，不断言"被丢弃" —— 该不该留是库的判断。
- **这不是绕过访问控制**：用的是源站自己在 301 里给出的 cookie，浏览器同款行为。
  **真正的** Cloudflare 挑战页（`403 + cf-mitigated: challenge`、**没有任何跳转**）照样失败，
  见下一节。
- **回归用例**：`src/__tests__/cookie-jar.test.ts`（解析与作用域规则）、
  `src/__tests__/fetch-redirect-cookie.test.ts`（起一个 301 + 校验 cookie 的本地源站，
  **从真实 `fetchFeed` 入口**断言拿到正文）。把 parser 里那行 `headers["Cookie"] = cookie`
  删掉，后者立刻变红（已验证）。
- **教训**：与[「抓取直连没走受保护的 agent」](#抓取直连没走受保护的-agentssrf-防护整体失效)
  同一类 —— **库写对了 ≠ 链路用上了**。手里有一个会跳转的真实源时，`curl -L` 通过而
  抓取失败，就该去看"我们在跳转间丢了什么头"，而不是继续调 UA / 代理。

## 源站返回人机验证页，却只报一句「HTTP 403」

- **现象**：勾上一条还跳起来的 403（上一节修完之后仍失败的那种），订阅卡片只说
  「源站拒绝访问（HTTP 403）」并让人「用浏览器确认该 feed 是否需要登录」——
  方向是错的，用户去改地址、挂代理，全是白费。
  实例：`https://cn.technode.com/feed` 在 301 修复后仍稳定 403，因为**源站直接**返回
  Cloudflare 挑战页（`cf-mitigated: challenge` + `content-type: text/html`），连 301 都不给。
- **原因**：`toErrorFacts` 只取了 `status`，响应头丢掉了。而「挑战页」与「普通 403」在
  事实层面都是 403、处置却**相反**：
  - 普通 403：被拉黑 / 要登录 / 按 IP 限制 —— 换地址、调代理可能有用；
  - 挑战页：源站要一个**能执行 JS 的浏览器**来验人 —— 服务端抓取结构上做不到，
    重试一万次也只是同一张 HTML。浏览器能打开不代表抓取能打开。
- **解法**：`FetchErrorFacts` 增加 `errorChallenge`（取自响应头 `cf-mitigated`），
  沿 `_local/schedule` 的 `lastErrorChallenge` → 订阅列表接口 → 前端
  `utils/fetchErrorHint.ts` 一路透传；前端把它归成独立的 `challenge` 类，
  文案明确说「重试 / 换地址 / 换代理都不会有用」，并指出唯一出路是换一个不设验证的源
  （例如该站的 RSSHub 镜像路由）。
- **只认 `cf-mitigated`，不按 HTML 猜**：它是源站自己声明的，稳定；而按
  "含 Just a moment" 之类去匹配会把普通错误页误判，给出错方向。
- **`challenge` 必须排在 HTTP 状态判定之前**：否则会被归进 `http` 分支，
  又回到"确认是否需要登录"那句误导上。用例
  `app/__tests__/utils/fetchErrorHint.test.ts` 的「人机验证页不能被当成普通 403」钉了这条。
- **历史列表也要带上**：`normalizeHistoryItem` 原先只挑已知键名，`errorChallenge` 会被丢掉，
  于是历史里的挑战页仍显示成「源站拒绝访问」。加字段时要连这里一起改。

### 附：为什么抓取层不用 `ofetch` / `fetch`（2026-12-02 实测结论）

换 `fetch` 类客户端能省掉 `decodeContent`（自动解压）和一部分包装代码，但实测有两个硬问题：

1. **SSRF 的 `lookup` 钩子挂不上去**。`fetch`/`ofetch` 用 `dispatcher` 注入连接配置，
   而 Node 24 内置的 undici 是 **7.29.0**、依赖树里的 `undici` 包是 **8.11.0**，
   跨版本传 dispatcher 直接报 `UND_ERR_INVALID_ARG: invalid onRequestStart method`。
   实测三种写法全 `fetch failed`：`ofetch` + `new Agent({connect:{lookup}})`、
   原生 `fetch` + 同一 dispatcher、`fetch` + 我们现有的 `https.Agent` 基类。
   连"换成默认 undici Agent"都失败，可见问题在版本契约而非我们的钩子写法。
   （`node:internal/deps/undici/undici` 在 Node 24 不允许直接 import，绕不过去。）
   结果是只剩 `assertFetchableUrl()` 的"先解析再请求"，正是
   [上面那节](#抓取直连没走受保护的-agentssrf-防护整体失效)批评的 TOCTOU 写法。
2. **`fetch` 自动解压会抹掉 `content-length`**（实测同域请求返回 `null`），于是
   「先按 Content-Length 零成本拒绝」失效，`MAX_FEED_BYTES` / `MAX_FEED_DECODED_BYTES`
   两级计量（压缩态 / 解压后）也无从分别计量 —— 而那套上限是按生产机 2G、
   4 个 worker 峰值 256MB 推出来的。

另外 `ofetch` 默认对 408/429/5xx **自动重试**，与本项目「失败不自动换链路、退避交给
`Retry-After` + `errorStreak`」的设计相反（要显式 `retry: false`，Folo 的 SSR 侧也是这么做的）。

**如果将来真要换**，正确的方向是 `undici.request()`（**不是** `fetch`）：实测
`request(url, { dispatcher: new Agent({ connect: { lookup } }) })` 的 `lookup` 钩子正常触发、
返回 200。但它给的是未解压流，`decodeContent` 仍得留着，净收益只有 `requestOnce` 的包装，
而要重写整个安全模块与代理层 —— 收益不划算。真要动，**单独立项验证**，不要混在修 bug 的改动里。

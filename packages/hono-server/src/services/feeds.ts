import { inArray } from "drizzle-orm"
import { parseFeedUrl, formatFeedError, type ParsedFeed } from "../rss/parser"
import type { OpmlFeed } from "../rss/opml"
import { createCouchDb, ensureTimelineDatabase } from "../couchdb/client"
import {
  describeSubscriptionReject,
  generateFeedId,
  normalizeFeedUrl,
  parseSubscription,
  SUBSCRIPTION_TYPE,
  subscriptionDocId,
  type SubscriptionDoc,
} from "../couchdb/subscription-doc"
import { feedDocId } from "../couchdb/doc-ids"
import { db, bots } from "../db"
import { enqueueOwnerFetch } from "../workers"
import { readSchedule, dropSourceSchedule, mergeSourceSchedule, type ScheduleState } from "./owner-schedule"
import { touchTimelineActivity } from "./timeline-lifecycle"

/**
 * 订阅服务层 —— 订阅关系的**唯一权威**是用户库里的 `subscription:{feedId}` 文档。
 *
 * ## 为什么订阅在 CouchDB 而不在 PostgreSQL
 *
 * 离线优先：用户断网时也要能订阅/退订，这些改动先落浏览器 PouchDB，联网后与服务端合并。
 * 关系型表没有对应的客户端副本与冲突合并机制，跨端修改无法收敛。
 *
 * ## 这份文档为什么必须带 `url`
 *
 * 抓取按 **owner**（用户 / Bot）各自进行，没有共享的 `feeds` 注册表了。调度读到订阅文档后
 * 必须能直接拿到抓取地址 —— `feedId` 是 `sha256(url)` 截断，不可逆。
 *
 * 代价：`url` 是**客户端可写**的，所以它属于不可信输入。写入时（discover）校验过一次，
 * 但用户能直接改本地 PouchDB 再同步上来，因此**每次抓取前都要重新过 SSRF 闸门**
 * （`rss/parser.ts` 的 `assertFetchableUrl`，含重定向逐跳校验）。
 *
 * ## 原则
 *
 * 所有函数都以 userId 为边界，只操作该用户的数据；不提供任何 admin 级全局源操作
 * （"全局源"这个概念已经不存在了）。
 */

/** 注册后的 feed 元信息，用于写入订阅文档 */
export interface FeedMeta {
  feedId: string
  /** 抓取地址（订阅文档的 url 字段，调度据此抓取） */
  url: string
  title: string
  siteUrl?: string
  description?: string
  image?: string
}

/**
 * 在新订阅创建前解析出该用哪个 feedId。
 *
 * 语义是「这条 url 已经订过就复用它的 id，否则生成一个新的」—— 以前那是
 * `deriveFeedId(url)` 的副作用（同一 url 恒定同一 id，靠 `_id` 409 去重）。
 * id 改随机之后**去重必须显式做**，否则同一个 url 订两次会得到两条互不相干的订阅：
 * 各自抓取、各写一份条目、已读状态也不共享。
 *
 * @param userId 去重只看这个用户自己的订阅（每 owner 各抓各的，跨用户没有共享 id 的意义）
 */
export async function resolveFeedId(userId: string, url: string): Promise<string> {
  const existing = await findFeedIdByUrl(userId, normalizeFeedUrl(url))
  return existing || generateFeedId()
}

/**
 * 在当前用户的订阅里找「已经是这个地址」的那条，返回它的 feedId。
 *
 * 只查**本人**的订阅：跨用户的 id 没有共享意义（每 owner 各抓各的、各有各的库），
 * 而订阅文档是唯一权威，所以去重范围就是这个用户的库。
 */
async function findFeedIdByUrl(userId: string, url: string): Promise<string> {
  const docs = await listSubscriptionDocs(userId)
  const hit = docs.find((doc) => doc.kind !== "bot" && typeof doc.url === "string"
    && normalizeFeedUrl(doc.url) === url)
  return hit?.feedId ?? ""
}

/**
 * 确保该用户的订阅存在（含 url），并按需触发一次抓取。
 *
 * 对**已订阅**的源：不重复写文档、不重复入队（调度器本来就在轮询）。
 * 对**新**订阅：写订阅文档 + 入队一次首抓；标题用解析结果或 OPML 里的兜底。
 *
 * 去重按 **url** 而不是 id（id 现在是随机的，不再能当去重键），同一地址第二次订阅
 * 会复用已有那条订阅的 id，行为与改造前一致。
 *
 * @param options.probe 是否内联解析一次拿标题（单条添加要即时确认；OPML 导入关掉，
 *   几十上百个源同步下载会很慢，而且 worker 马上还要再抓一遍）
 */
export async function ensureFeedSubscribed(
  userId: string,
  item: OpmlFeed,
  options: { probe?: boolean } = {},
): Promise<{ meta: FeedMeta, added: boolean }> {
  const probe = options.probe ?? true
  const url = normalizeFeedUrl(item.url)
  const feedId = (await findFeedIdByUrl(userId, url)) || generateFeedId()

  let parsed: ParsedFeed | null = null
  if (probe) {
    try {
      parsed = await parseFeedUrl(url)
    } catch {
      // 忽略：用标题兜底，错误状态由 worker 抓取时标记（订阅本身不因一次探测失败而失败）
    }
  }

  const meta: FeedMeta = {
    feedId,
    url,
    title: parsed?.title ?? item.title ?? url,
    siteUrl: parsed?.link,
    description: parsed?.description,
    image: parsed?.image?.url,
  }

  const userDb = createCouchDb(await ensureTimelineDatabase(userId))
  const added = await addSubscriptionIfAbsent(userDb, item, meta)
  if (added) {
    // 首抓：新订阅立刻抓一次，用户不用等下一轮调度
    await enqueueOwnerFetch({ owner: { kind: "user", id: userId }, feedId, url }).catch(() => {})
  }
  return { meta, added }
}

/**
 * 写入订阅文档；已订阅过（id 冲突 409）则跳过并返回 false。
 *
 * 文档里同时更新 FeedDoc（展示字段）—— 订阅列表的标题/图标来自它，
 * 而 FeedDoc 由抓取路径维护，首抓之前先放一份占位，避免界面空白。
 */
export async function addSubscriptionIfAbsent(
  userDb: ReturnType<typeof createCouchDb>,
  item: OpmlFeed,
  meta: FeedMeta,
): Promise<boolean> {
  try {
    await userDb.insert({
      _id: subscriptionDocId(meta.feedId),
      type: SUBSCRIPTION_TYPE,
      feedId: meta.feedId,
      // 抓取地址：调度与 worker 的唯一依据（见文件头）
      url: meta.url,
      title: meta.title,
      siteUrl: meta.siteUrl,
      description: meta.description,
      image: meta.image,
      category: item.category,
      paused: false,
      createdAt: new Date().toISOString(),
    } as never)
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode === 409) return false
    throw err
  }
  // 占位 FeedDoc：首抓成功后会由抓取路径覆盖成解析结果
  try {
    await userDb.get(feedDocId(meta.feedId))
  } catch {
    await userDb.insert({
      _id: feedDocId(meta.feedId),
      type: "feed",
      url: meta.url,
      title: meta.title,
      description: meta.description,
      siteUrl: meta.siteUrl,
      image: meta.image,
      createdAt: new Date().toISOString(),
    } as never).catch(() => {})
  }
  return true
}

/**
 * 读取用户的全部订阅文档（原始形状）。
 *
 * 读失败的区分很重要：404 类错误只可能是"这个用户还没有库"，返回空数组；
 * 其它错误必须抛 —— 一次 CouchDB 抖动被当成"没有订阅"，会让上游把这些源全判成退订。
 */
export async function listSubscriptionDocs(userId: string): Promise<Array<SubscriptionDoc & { kind?: unknown }>> {
  const userDb = createCouchDb(await ensureTimelineDatabase(userId))
  const { rows } = await userDb.list({
    startkey: "subscription:",
    endkey: "subscription:\uffff",
    include_docs: true,
  })
  return rows.map((row) => row.doc as SubscriptionDoc & { kind?: unknown }).filter(Boolean)
}

/** 当前用户的订阅 feedId 集合（含 bot 订阅；调用方自己按 `bot:` 前缀区分） */
export async function getSubscribedFeedIds(userId: string): Promise<Set<string>> {
  const docs = await listSubscriptionDocs(userId)
  return new Set(
    docs
      .map((doc) => doc.feedId)
      .filter((value): value is string => typeof value === "string" && value.length > 0),
  )
}

/**
 * 删除当前用户的某个订阅（用户库里的 subscription 文档）。
 *
 * 只删订阅文档：条目由调用方的退订清理按前缀 purge（见 `purgeSubscriptionContent`），
 * `_local/schedule` 里的状态也一并清掉，避免重新订阅时继承旧的 lastFetchedAt。
 */
export async function removeSubscription(userId: string, feedId: string): Promise<boolean> {
  const dbName = await ensureTimelineDatabase(userId)
  const userDb = createCouchDb(dbName)
  const docId = subscriptionDocId(feedId)
  try {
    const doc = await userDb.get(docId) as { _id: string, _rev: string }
    await userDb.destroy(docId, doc._rev)
    await dropSourceSchedule(dbName, feedId)
    return true
  } catch {
    return false
  }
}

/**
 * 暂停/恢复某条订阅的抓取。
 *
 * 写的是订阅文档的 `paused` 字段（客户端可写文档，所以必须读改写 + 409 重试），
 * 同时镜像进 `_local/schedule` —— 调度器每轮读的是 schedule，不必再去解析每个订阅文档。
 *
 * @returns true=已写入；false=该用户没订阅这个源
 */
export async function setSubscriptionPaused(userId: string, feedId: string, paused: boolean): Promise<boolean> {
  const dbName = await ensureTimelineDatabase(userId)
  const userDb = createCouchDb(dbName)
  const docId = subscriptionDocId(feedId)

  for (let attempt = 0; attempt < 5; attempt++) {
    let doc: Record<string, unknown>
    try {
      doc = await userDb.get(docId) as unknown as Record<string, unknown>
    } catch {
      // 读不到 = 没订阅（或订阅文档已失效），不是"更新失败"
      return false
    }
    try {
      await userDb.insert({ ...doc, paused } as never)
      await mergeSourceSchedule(dbName, feedId, {
        paused,
        // 恢复（paused=false）同时意味着"再试一次"：清掉系统自动停止的状态与
        // 解析失败计数，否则用户点了恢复也不会动（调度看到 fetchingStoppedAt 就跳过）。
        ...(paused
          ? {}
          : { fetchingStoppedAt: null, fetchingStoppedReason: null, parseFailStreak: 0 }),
      })
      return true
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 409) throw err
      // 409：客户端同时改了这条文档，重读重算
    }
  }
  return false
}

/** 可改的订阅字段。`url` 改的是**抓取目标** */
export interface SubscriptionPatch {
  title?: string
  category?: string
  /** 新的抓取地址 */
  url?: string
}

/**
 * 用户对**自己这一个订阅**的个性化修改（显示名 / 分组 / 抓取地址）。
 *
 * 写的是用户库里的 `subscription:{feedId}` 文档，与前端「编辑订阅」弹窗
 * （`usePouchDb.updateSubscription`）完全同源 —— 客户端从用户库读的正是这份 title/category，
 * 所以改完立刻可见。
 *
 * ## 改地址（`url`）
 *
 * `feedId` 是随机标识、与 url 无关，所以改地址**不动订阅身份**：条目、已读收藏、调度状态
 * 全都原地保留（它们按 feedId 索引），只是下一轮抓取换个目标。这是 `feedId` 随机化买到的能力。
 *
 * 地址本身是否可访问不在这里判断：批量的地址校验留给抓取前的 SSRF 闸门
 * （每次抓取都跑，含重定向逐跳；`rss/ssrf-guard.ts`）。这里只做「写进去」这一件事。
 *
 * @returns true=已写入；false=该 feed 不在当前用户的订阅里
 */
export async function updateUserSubscription(
  userId: string,
  feedId: string,
  patch: SubscriptionPatch,
): Promise<boolean> {
  const touched = patch.title !== undefined || patch.category !== undefined || patch.url !== undefined
  if (!touched) return false

  const userDb = createCouchDb(await ensureTimelineDatabase(userId))
  const docId = subscriptionDocId(feedId)
  for (let attempt = 0; attempt < 5; attempt++) {
    let doc: Record<string, any>
    try {
      doc = await userDb.get(docId) as Record<string, any>
    } catch {
      return false
    }
    // 只合入传入的字段：undefined 表示"不动这个字段"，与前端 updateSubscription 的语义一致
    if (patch.title !== undefined) doc.title = patch.title
    if (patch.category !== undefined) doc.category = patch.category
    if (patch.url !== undefined) doc.url = normalizeFeedUrl(patch.url)
    try {
      await userDb.insert(doc as never)
      return true
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 409) throw err
      // 409：客户端同时改了这条文档，重读重算
    }
  }
  return false
}

/**
 * 触发某条订阅立即重新抓取（清空调度里的失败计数并入队）。
 *
 * @returns true=已入队；false=该用户没订阅这个源
 */
export async function refetchFeed(userId: string, feedId: string): Promise<boolean> {
  const docs = await listSubscriptionDocs(userId)
  const doc = docs.find((item) => item.feedId === feedId && item.kind !== "bot")
  if (!doc) return false
  const parsed = parseSubscription(doc)
  if (!parsed.ok) return false

  const dbName = await ensureTimelineDatabase(userId)
  // 清掉失败计数与"刚抓过"的时间，让这一轮立刻入队并真正发请求。
  //
  // 同时清掉**自动停止**状态：被系统停掉的源如果不清，用户点「立即抓取」会看到
  // 接口返回 200、队列也真的收下了 job，但调度侧看到 fetchingStoppedAt 直接跳过 ——
  // 表现就是"点了没反应"。手动触发本身就是"再试一次"的意思。
  await mergeSourceSchedule(dbName, feedId, {
    errorStreak: 0,
    lastFetchedAt: undefined,
    fetchingStoppedAt: null,
    fetchingStoppedReason: null,
    parseFailStreak: 0,
    // 上次失败的原因也要一起清掉。不清的话，「重试」之后状态变回 active、计数归零，
    // 但 `lastErrorMessage` 还挂着上一轮的原文 —— 界面会一边显示「活跃」一边显示错误，
    // 而侧边栏（按 errorMessage 是否存在判断「有源出问题」）会一直报「有源抓取失败」。
    // 新结果由 worker 这一轮抓完自己写回。
    lastErrorAt: null,
    lastErrorMessage: null,
    lastErrorStatus: null,
    lastErrorCode: null,
    lastErrorName: null,
    lastErrorChallenge: null,
    errorHistory: null,
    // 上一轮的时间窗也一并清掉：手动刷新不该被系统写下的 nextCheckAt 挡住
    nextCheckAt: null,
  })
  await enqueueOwnerFetch({
    owner: { kind: "user", id: userId },
    feedId: parsed.feedId,
    url: parsed.url,
    title: parsed.title,
    // 立即抓取要真的发一次网络请求：缓存命中会让"点了没反应"变成常态
    bypassCache: true,
  })
  return true
}

/** 当前用户订阅列表（feed + bot），状态来自 `_local/schedule` 与 bots 表 */
export async function listSubscriptionsForUser(userId: string) {
  const dbName = await ensureTimelineDatabase(userId)
  const [docs, schedule] = await Promise.all([
    listSubscriptionDocs(userId),
    readSchedule(dbName).catch(() => null as ScheduleState | null),
  ])

  const feedDocs = docs.filter((doc) => doc.kind !== "bot")
  const botDocs = docs.filter((doc) => doc.kind === "bot")
  const botIds = botDocs
    .map((doc) => String(doc.feedId ?? "").replace(/^bot:/, ""))
    .filter(Boolean)

  const botRegistry = botIds.length
    ? await db.select().from(bots).where(inArray(bots.id, botIds))
    : []
  const botById = new Map(botRegistry.map((bot) => [bot.id, bot]))

  return [
    ...feedDocs.map((doc) => {
      const entry = doc.feedId ? schedule?.sources?.[doc.feedId] : undefined
      // 脏订阅要给用户看见：它不会进抓取队列，也就永远不会有 lastErrorAt / errorStreak，
      // 只看 schedule 的话它会一直显示"活跃"—— 正是「订阅在、时间线不动」那个现象。
      const parsed = parseSubscription(doc)
      // 被系统自动停止抓取的源也必须报 error：否则它会显示 "active"，
      // 而实际上永远不会再发请求 —— 正是「订阅在、时间线不动」那个现象。
      const status = doc.paused === true || entry?.paused === true
        ? "paused" as const
        : !parsed.ok
          ? "error" as const
          : entry?.fetchingStoppedAt
            ? "error" as const
            : entry?.lastErrorAt && (entry.errorStreak ?? 0) > 0 ? "error" as const : "active" as const
      return {
        feedId: doc.feedId,
        kind: "feed" as const,
        title: doc.title,
        siteUrl: doc.siteUrl,
        image: doc.image,
        description: doc.description,
        category: doc.category,
        createdAt: doc.createdAt,
        status,
        /**
         * 失败**事实**，一律原样下发，服务端不做翻译。
         *
         * 这组字段的形状是刻意的：`errorMessage` 是抓取时捕获的原始异常文本，
         * `errorStatus` / `errorCode` / `errorName` 是结构化事实。分类与「该怎么办」
         * 全部由前端决定（见 nuxt-client 的 utils/fetchErrorHint.ts）——
         * 放在服务端会让前端拿不到真正的原文，且改一句措辞要重发后端。
         *
         * 两类特殊值要注意：
         *   - `errorStoppedReason`：这不是抓取错误，而是**服务端决定停止抓取**的结论
         *     （如「连续 3 次无法解析成订阅源」）。它有自己的语义，所以单独一个字段。
         *   - 脏订阅（`!parsed.ok`）：压根没进抓取队列，没有抓取错误，只有一个数据问题原因。
         */
        errorMessage: !parsed.ok
          ? describeSubscriptionReject(parsed.reason)
          // 只有真处于 error 才下发原文。
          //
          // 为什么必须加这个门：worker 抓成功时会把 errorStreak 清 0，但
          // `lastErrorMessage` 要等到**下一次**成功抓取才被清（而且走的是另一条路径）。
          // 中间这段窗口里 status 已经是 active、`errorStreak` 也是 0，可原文还挂着 ——
          // 于是前端会一边显示「活跃」一边显示错误，侧边栏还会把它算进「有源抓取失败」。
          // 判断口径统一用 status，别让前端从「有没有 errorMessage」推断健康状态。
          : (status === "error" ? (entry?.lastErrorMessage ?? undefined) : undefined),
        /** HTTP 状态码（源站答复过才有）：403 与 404 的处置相反，不能让前端从文本里猜 */
        errorStatus: status === "error" ? (entry?.lastErrorStatus ?? undefined) : undefined,
        /** errno code（`ETIMEDOUT` / `ENOTFOUND` / `ESSRFBLOCKED` …）：比文本稳定 */
        errorCode: status === "error" ? (entry?.lastErrorCode ?? undefined) : undefined,
        /** 异常类名（`FeedParseError` / `HttpStatusError` / `Error`） */
        errorName: status === "error" ? (entry?.lastErrorName ?? undefined) : undefined,
        /**
         * 源站返回的是人机验证页（响应头 `cf-mitigated`，通常是 `challenge`）。
         *
         * 单独下发是因为它和普通 403 在界面上必须区分：普通 403 还能试着换地址/挂代理，
         * 挑战页要一个能跑 JS 的浏览器，服务端永远拿不到正文，重试只会一直撞同一张 HTML。
         */
        errorChallenge: status === "error" ? (entry?.lastErrorChallenge ?? undefined) : undefined,
        /**
         * 连续失败期间报过的**不同错误**（旧 → 新，最多 5 种）。
         *
         * 上面几个 `error*` 字段只描述**最后一次**失败；历史回答的是另一个问题：
         * 「这段时间里错误变过没有」。一个源先 502（源站挂）后 ETIMEDOUT（网络也变了）时，
         * 只看最后一条会把前一个问题完全掩盖掉，排查方向就错了。
         */
        errorHistory: status === "error" ? (entry?.errorHistory ?? undefined) : undefined,
        /**
         * 被系统自动停止抓取的原因（服务端结论，非抓取错误）。
         * 有它意味着「它不会再自己重试了」，前端据此把「重试」升成主按钮。
         */
        errorStoppedReason: status === "error" ? (entry?.fetchingStoppedReason ?? undefined) : undefined,
        /** 失败了多少次（连续）：前端用它区分「偶发一次」与「已经连续 60 次」 */
        errorStreak: status === "error" ? (entry?.errorStreak ?? undefined) : undefined,
        /** 最近一次失败的时刻（ISO）：前端显示相对时间 */
        lastErrorAt: status === "error" ? (entry?.lastErrorAt ?? undefined) : undefined,
        lastFetchedAt: entry?.lastFetchedAt,
        lastNewEntryAt: entry?.lastNewEntryAt,
        // 抓取地址：编辑订阅弹窗只读展示（前端离线时回退本地 FeedDoc）
        feedUrl: doc.url,
      }
    }),
    ...botDocs.map((doc) => {
      const botId = String(doc.feedId ?? "").replace(/^bot:/, "")
      const reg = botById.get(botId)
      return {
        feedId: doc.feedId,
        kind: "bot" as const,
        title: doc.title ?? reg?.name,
        siteUrl: undefined,
        image: doc.image ?? reg?.avatarUrl,
        description: doc.description ?? reg?.description,
        category: doc.category,
        createdAt: doc.createdAt,
        status: reg?.isActive === false ? "paused" as const : "active" as const,
        lastNewEntryAt: reg?.lastNewEntryAt?.toISOString(),
        // bot 没有 RSS 地址：前端用它在编辑订阅弹窗里拼联邦地址 `@用户名@域名`
        preferredUsername: reg?.preferredUsername,
      }
    }),
  ]
}

/** MCP / 路由用的「订阅一个 URL」组合操作 */
export async function addSubscriptionByUrl(
  userId: string,
  url: string,
  category?: string,
): Promise<{ feedId: string, added: boolean, title: string }> {
  // 地址是否可访问交给抓取前的 SSRF 闸门；这里只做「订上」这一件事。
  // probe 默认开：单条添加要即时给出标题；解析失败的源也照样订阅（错误由 worker 标记）
  const { meta, added } = await ensureFeedSubscribed(userId, {
    url,
    title: url,
    category,
  })
  void touchTimelineActivity(userId)
  return { feedId: meta.feedId, added, title: meta.title }
}

/** 复用格式错误导出，供 MCP 工具在解析失败时返回可读信息 */
export { formatFeedError }

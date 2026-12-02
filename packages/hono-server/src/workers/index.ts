import { Worker, Queue, type Job } from "bullmq"
import { eq } from "drizzle-orm"
import { createCouchDb, ensureBotDatabase, ensureTimelineDatabase } from "../couchdb/client"
import { db, botFeeds, user } from "../db"
import { connection, createWorkerConnection } from "./connection"
import { envInt } from "../env"
import { fetchOwnerFeed, normalizeRetention } from "../services/owner-fetch"
import { mergeSourceSchedule, readSchedule } from "../services/owner-schedule"
import { isFeedDue, fetchIntervalMs, feedJitterMs, nextCheckAtFrom, shouldStopFetching, type FetchScheduleOptions } from "./fetch-schedule"
import { parseSubscription, normalizeFeedUrl, type ParsedSubscription } from "../couchdb/subscription-doc"
import { FeedParseError, HttpStatusError } from "../rss/parser"
import { appendErrorHistory, toErrorFacts } from "../rss/fetch-error"
import { collectScheduleTargets } from "../services/owner-platform"
import { listBotSubscribers, syncBotEntriesToUser } from "../services/bot-subscription-sync"
import { recordFetchRound } from "../services/timeline-events"
import { createFetchRoundBook, roundKey } from "./fetch-round"
import { mapWithConcurrency } from "../utils/concurrency"

/**
 * 抓取队列 —— 一个 job = **(owner, 源)** 的一次抓取。
 *
 * ## 与旧模型的根本差别
 *
 * 旧 job 是「一个全局源」：写进共享的 `feed_*` 库，再由另一套队列按需复制进各用户库。
 * 新 job 是「某个用户或某个 Bot 的一个源」：直接写进它自己的库，**没有中间库、没有复制**。
 *
 * 代价是同一个源被 N 个 owner 订阅就抓 N 次；省下的是整套扇出机器（复制器、水位、脏源判定、
 * 两侧各裁一遍、孤儿源清扫）。实测那套机器服务的共享倍率只有 1.03×（707 源 / 133 订阅关系），
 * 所以这笔交换是划算的 —— 而重复的网络请求由 `rss/fetch-cache.ts` 的 URL 级缓存 + 单飞摊平。
 *
 * ## jobId
 *
 * `{ownerKind}:{ownerId}@{feedId}` 的变体，**不能含冒号**（BullMQ 限制），
 * 所以两侧都做 URL 编码。同一个 (owner, 源) 同时只有一个 job：定时调度、手动刷新、
 * 订阅后首抓三方同时打过来也只会跑一次。
 */

export const fetchQueue = new Queue("rss-fetch", { connection })

/**
 * 本轮记账簿（进程内，见 ./fetch-round.ts）。
 *
 * 放在模块级是因为调度器与 worker 都在这个文件里、都只用这一份：job 靠令牌认领自己那一轮。
 * 单测不碰它 —— 测试进程里 worker 为 null，没有人会写进来。
 */
const fetchRounds = createFetchRoundBook()

/**
 * 抓取并发度：单个源最慢要拖满 10s（没有代理时直连被墙站点必然超时），串行跑几百个 job
 * 会让队列永远追不上调度间隔（实测积压 600+，一条 refetch 要排十几分钟）。
 * 默认 4，可用 FETCH_CONCURRENCY 调整。
 */
const FETCH_CONCURRENCY = envInt("FETCH_CONCURRENCY", 4)

/**
 * 调度阶段同时枚举多少个 owner。
 *
 * 每个 owner 要两次 CouchDB 往返，而这一层是 O(owner 数) 的串行瓶颈 —— owner 上千时
 * 一轮调度本身就要几分钟。并发 4 与 FETCH_CONCURRENCY 同量级：能显著缩短这一轮，
 * 又不会把同机的 CouchDB 打满（生产机 2G，CouchDB 与 server 共用）。
 */
const SCHEDULE_OWNER_CONCURRENCY = envInt("SCHEDULE_OWNER_CONCURRENCY", 4, { min: 1 })

export type FetchOwnerJob =
  | { kind: "user", id: string }
  | { kind: "bot", id: string }

export interface FetchJobData {
  owner: FetchOwnerJob
  feedId: string
  url: string
  title?: string
  /** 绕开抓取缓存（"立即抓取"按钮用；调度产生的 job 不传） */
  bypassCache?: boolean
  /**
   * 所属调度轮次的令牌（见 ./fetch-round.ts）。
   *
   * 只有定时调度会带：手动同步 / 订阅后首抓是用户触发的，不该混进「这一轮抓取了什么」。
   * **不参与 jobId** —— 带上它会让同一 (owner, 源) 在每轮都变成不同的 job，去重就失效了。
   */
  roundToken?: string
}

/** jobId：BullMQ 不允许冒号，两侧都编码 */
export function fetchJobId(owner: FetchOwnerJob, feedId: string): string {
  return `${owner.kind}_${encodeURIComponent(owner.id)}@${encodeURIComponent(feedId)}`
}

/**
 * 测试进程里不启动 worker。
 *
 * mcp.test.ts / health.test.ts 会 `import "../app"`，把本模块整个拉进测试进程；模块顶层的
 * `new Worker(...)` 会让测试跑起来就去消费**真实 Redis 队列** —— 抢走线上待抓任务，
 * 而且测试进程没有加载 .env。2026-10-10 跑一次全量测试就吃掉 2 个刚入队的 job。
 */
const isTestProcess = process.env.VITEST === "true" || process.env.NODE_ENV === "test"

export const worker: Worker | null = isTestProcess ? null : new Worker("rss-fetch", async (job: Job<FetchJobData>) => {
  return await runFetchJob(job)
}, { connection: createWorkerConnection(), concurrency: FETCH_CONCURRENCY })

/**
 * 一个 job 的完整流程：读调度状态 → 抓取写库 → 回写调度状态。
 *
 * 失败路径**也必须回写**（记 `errorStreak` 与 `lastErrorAt`）：否则坏源会被下一轮调度
 * 立刻再判成到期、反复重试，把队列堵死。
 */
export async function runFetchJob(job: Job<FetchJobData>): Promise<{
  owner: FetchOwnerJob, feedId: string, newEntries: number, trimmed: number, networkFetch: boolean, skipped?: string
}> {
  const { owner, feedId, url, title, bypassCache, roundToken } = job.data
  const ownerDbName = await resolveOwnerDbName(owner)
  const startedAt = new Date()

  // 读该源在这个 owner 库里的保留条数（自适应算出来的，见 services/feed-retention-policy.ts）
  const schedule = await readSchedule(ownerDbName).catch(() => null)
  const entry = schedule?.sources?.[feedId]
  const retentionEntries = normalizeRetention(entry?.retentionEntries)

  try {
    if (bypassCache) await dropFetchCache(url)

    const result = await fetchOwnerFeed({
      owner: { kind: owner.kind, id: owner.id },
      feedId,
      url,
      title,
      paused: entry?.paused === true,
      retentionEntries,
    })

    if (result.skipped) {
      return { owner, feedId, newEntries: 0, trimmed: 0, networkFetch: false, skipped: result.skipped }
    }

    // 记进本轮记账簿（见 ./fetch-round.ts）：只加数字，不写库。令牌对不上（迟到/手动触发的 job）
    // 会被安静丢弃 —— 同步日志是给人看的，不该为记账再引入一次写入失败的可能。
    fetchRounds.note(roundKey(owner.kind, owner.id), roundToken, {
      newEntries: result.newEntries,
      trimmedEntries: result.trimmed,
    })

    // 抓取成功（含"没新内容"）：归零失败计数，记下验证器能力（自适应降频的输入）
    const hasValidators = await detectValidators(url)
    await mergeSourceSchedule(ownerDbName, feedId, {
      lastFetchedAt: startedAt.toISOString(),
      ...(result.newEntries > 0 ? { lastNewEntryAt: startedAt.toISOString() } : {}),
      errorStreak: 0,
      // 上次失败的原因必须一起清掉：不清的话一个已经恢复的源会永远挂着老错误，
      // 用户看到「HTTP 404」而现在其实抓得好好的 —— 与 nextCheckAt 显式置 null 同一个理由。
      lastErrorMessage: null,
      lastErrorStatus: null,
      lastErrorCode: null,
      lastErrorName: null,
      lastErrorChallenge: null,
      errorHistory: null,
      // 抓成功了就说明能解析（哪怕是空 feed）：清掉解析失败计数与自动停止状态
      parseFailStreak: 0,
      hasValidators,
      retentionEntries,
      // 源站自己声明的节奏优先于自适应降频：<ttl> / Cache-Control / Expires 说"60 分钟内
      // 别来"就真的别来。没有声明时置 null —— 必须显式清掉，否则一个已经恢复正常的源
      // 会被上一轮（限流时）写下的时间窗一直压着。
      nextCheckAt: nextCheckAtFrom(result.serverPacingMs ?? null, startedAt.getTime())?.toISOString() ?? null,
    })

    if (result.newEntries > 0 || result.trimmed > 0 || result.revisedEntries > 0) {
      // revisedEntries 是"已存在条目被源站改过"的条数。当前**只统计不写回** ——
      // 它回答的是「该不该实现条目更新」这个经验问题，而不是功能本身。
      // 攒够数据后（看这个数字在真实源里出现的频率）再决定要不要写回、
      // 以及是否只对「发布时间在 N 小时内」的条目生效。
      console.log(
        `[Fetch] ${owner.kind}=${owner.id} 源=${feedId} 新增=${result.newEntries} `
        + `裁剪=${result.trimmed}`
        + (result.revisedEntries > 0 ? ` 源站已修订=${result.revisedEntries}` : "")
        + `${result.networkFetch ? "" : "（缓存命中）"}`,
      )
    }

    // Bot 有新产出 → 搬给订阅了这个 Bot 的用户。
    //
    // 为什么放在这里而不是另开队列：用户库与 Bot 库之间没有复制（新模型按 owner 各写各的），
    // 而"订阅了一个 Bot"是用户侧的订阅文档，只能由我们主动送过去。
    // Bot 产出是低频事件（一个 Bot 一天几条），不是 RSS 源那种"几百个源 × 每源几十条"，
    // 所以不会重新长出一个扇出层。
    if (owner.kind === "bot" && result.newEntries > 0) {
      void syncBotEntryToSubscribers(owner.id).catch((err) => {
        console.warn(`[Bot] ${owner.id} 产出同步失败：${(err as Error)?.message ?? err}`)
      })
    }
    return {
      owner,
      feedId,
      newEntries: result.newEntries,
      trimmed: result.trimmed,
      networkFetch: result.networkFetch,
    }
  } catch (err) {
    const previous = entry?.errorStreak ?? 0
    // 解析失败单独计数：这类错误重试没用，到达上限就停下来（见 shouldStopFetching）。
    // 网络/HTTP 错误不碰这个计数器 —— 它们会自愈，只走 errorStreak 退避。
    const isParseFail = err instanceof FeedParseError
    const parseFailStreak = isParseFail ? (entry?.parseFailStreak ?? 0) + 1 : 0
    // 源站明确说了「等到 X 点」（429/503 + Retry-After）：按它说的等，不要再叠加
    // 自己的 errorStreak 退避。两者取**更晚**的那个，因为目的都是"别现在再来"。
    const serverWaitMs = err instanceof HttpStatusError ? err.retryAfterMs : undefined
    const backoffMs = fetchIntervalMs(
      { lastFetchedAt: null, lastNewEntryAt: null, createdAt: null, errorMessage: err instanceof Error ? err.message : "error", errorStreak: previous + 1 },
      fetchScheduleOptions,
      startedAt.getTime(),
    )
    const waitMs = Math.max(serverWaitMs ?? 0, backoffMs)
    // 达到上限就自动停止抓取（保留订阅与已抓内容），把原因写给用户看
    const stopReason = shouldStopFetching({ parseFailStreak })
    // 这一次失败**到底是什么错**：只记「什么时候失败过、连续几次」的话，
    // 订阅管理页只能显示一句「最近一次抓取失败于 X」，用户看不出该改地址还是该等。
    //
    // 这里只提取**事实**（原文 / 状态码 / errno / 异常类名），不做翻译也不分类 ——
    // 那是前端的职责（见 rss/fetch-error.ts 文件头）。
    const facts = toErrorFacts(err)
    // 连续失败期间保留**错误历史**：`last*` 只记得住最后一次，而中间可能换过错误
    // （502 源站挂 → ETIMEDOUT 网络也变了）。只看最后一条会把前一个问题掩盖掉。
    // 内容相同的连续失败会合并成一条（见 appendErrorHistory），不会膨胀。
    const errorHistory = appendErrorHistory(entry?.errorHistory, facts, startedAt.toISOString())
    await mergeSourceSchedule(ownerDbName, feedId, {
      // 失败也算"抓过一次"，否则坏源会被同一轮反复重试
      lastFetchedAt: startedAt.toISOString(),
      lastErrorAt: startedAt.toISOString(),
      errorStreak: previous + 1,
      parseFailStreak,
      lastErrorMessage: facts.errorMessage,
      lastErrorStatus: facts.errorStatus ?? null,
      lastErrorCode: facts.errorCode ?? null,
      lastErrorName: facts.errorName ?? null,
      lastErrorChallenge: facts.errorChallenge ?? null,
      errorHistory,
      // 成功路径会把它清回 0；这里只在真的判定停止时写非空
      ...(stopReason
        ? { fetchingStoppedAt: startedAt.toISOString(), fetchingStoppedReason: stopReason }
        : {}),
      nextCheckAt: nextCheckAtFrom(waitMs, startedAt.getTime())?.toISOString() ?? null,
    }).catch(() => {})

    if (stopReason) {
      // 这条必须打日志：停止抓取是"静默"的一种形式，服务端要留痕
      console.warn(`[Fetch] ${owner.kind}=${owner.id} 源=${feedId} 已停止抓取：${stopReason}`)
    }
    // 失败同样记进本轮：同步日志里「失败 N 个源」就是靠这一行
    fetchRounds.note(roundKey(owner.kind, owner.id), roundToken, { failures: 1 })
    throw err
  }
}

/**
 * 该源最近一次响应有没有条件请求验证器（决定自适应降频是否更激进）。
 *
 * 读缓存 meta 而不是再发一次请求：`getFeedContent` 刚刚写过它。
 * 读不到就按"有验证器"处理（保守：不提前降频，宁可多抓几次也别漏内容）。
 */
async function detectValidators(url: string): Promise<boolean> {
  try {
    const { readFetchCacheMeta } = await import("../rss/fetch-cache")
    const meta = await readFetchCacheMeta(url)
    return meta?.hasValidators ?? true
  } catch {
    return true
  }
}

async function dropFetchCache(url: string): Promise<void> {
  const { invalidateFetchCache } = await import("../rss/fetch-cache")
  await invalidateFetchCache(url).catch(() => {})
}

async function resolveOwnerDbName(owner: FetchOwnerJob): Promise<string> {
  return owner.kind === "user"
    ? await ensureTimelineDatabase(owner.id)
    : await ensureBotDatabase(owner.id)
}

/**
 * 入队一次抓取（单 owner 单源）。
 *
 * 已结束的旧 job 必须先删掉，否则 jobId 会被 BullMQ 判定为重复而拒绝新 job
 * —— 这正是 `enqueueFetchJob` 里那段"改地址后点立即抓取没反应"的坑，逻辑一致。
 */
export async function enqueueFetchJobFor(
  queue: Queue,
  data: FetchJobData,
  options: { delay?: number } = {},
): Promise<void> {
  const jobId = fetchJobId(data.owner, data.feedId)
  const existing = await queue.getJob(jobId)
  if (existing) {
    const state = await existing.getState()
    if (state === "active") {
      // 正在跑：BullMQ 不允许删除 active job，尽力把 data 换成最新值
      await existing.updateData(data).catch(() => {})
      return
    }
    await existing.remove()
  }
  await queue.add(`fetch:${jobId}`, data, {
    jobId,
    delay: options.delay ?? 0,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 50 },
  })
}

/**
 * 入队一次抓取（供服务层调用）。
 *
 * 与队列内部的 `enqueueFetchJobFor` 分开，是为了让服务层不必知道队列实例：
 * 它只表达「这个 owner 的这个源该抓了」。
 */
export async function enqueueOwnerFetch(data: FetchJobData): Promise<void> {
  await enqueueFetchJobFor(fetchQueue, data)
}

/**
 * 入队该 owner 全部订阅源的一次抓取（订阅后首抓 / 手动刷新用）。
 *
 * 从库里读订阅文档而不是接收参数：调用方（路由）不该重复实现"哪些订阅要抓"。
 */
export async function enqueueOwnerSubscriptions(owner: FetchOwnerJob, options: { bypassCache?: boolean } = {}): Promise<number> {
  const { sources: jobs, dirty } = await collectOwnerSources(owner)
  if (dirty.length > 0) {
    console.warn(`[Fetch] ${owner.kind}=${owner.id} 有 ${dirty.length} 条订阅被判脏、不会抓取：${dirty.map((d) => d.docId).join(", ")}`)
  }
  let queued = 0
  for (const source of jobs) {
    if (source.paused) continue
    try {
      await enqueueOwnerFetch({
        owner,
        feedId: source.feedId,
        url: source.url,
        title: source.title,
        bypassCache: options.bypassCache,
      })
      queued += 1
    } catch (err) {
      // 单个源入队失败不该拦下其余几百个
      console.warn(`[Fetch] 源 ${source.feedId} 入队失败：${(err as Error)?.message ?? err}`)
    }
  }
  return queued
}

export interface OwnerSource {
  feedId: string
  url: string
  title: string
  /**
   * 暂停了这条订阅（不抓、但保留已抓内容）。
   *
   * 只有**用户**订阅带这个状态（存在库里的 `subscription:` 文档上，客户端能改）；
   * Bot 关联没有暂停入口，恒为 false —— 见下面 bot 分支的说明。
   */
  paused: boolean
}

/** 一条被判脏、因此不会被抓取的订阅（要让它出现在同步日志里，不能静默少抓） */
export interface DirtySubscription {
  /** 订阅文档 id（`subscription:{feedId}`） */
  docId: string
  /** 展示名：文档标题，取不到时用文档 id */
  title: string
  /** 拒绝原因（枚举，见 subscription-doc.ts） */
  reason: Exclude<ParsedSubscription, { ok: true }>["reason"]
}

/** collectOwnerSources 的结果：可抓的源 + 被判脏的订阅 */
export interface CollectedOwnerSources {
  sources: OwnerSource[]
  dirty: DirtySubscription[]
}

/**
 * 收集某 owner 当前要抓的源（用户：库里的订阅文档；Bot：`bot_feeds` 表）。
 *
 * 脏文档（缺 url / feedId 与 url 不匹配 / `kind: 'bot'` 的 Bot 订阅）在这里被过滤掉，
 * **并在返回值里带出来**（`dirty`）—— 只写一行 console.warn 是不够的：
 * 用户看到的是「订阅在、时间线不动」，而服务端日志他看不到。
 */
export async function collectOwnerSources(owner: FetchOwnerJob): Promise<CollectedOwnerSources> {
  if (owner.kind === "bot") {
    const rows = await db.select().from(botFeeds).where(eq(botFeeds.botId, owner.id))
    // Bot 关联没有"暂停"这个概念，也没有对应端点（`bot_feeds` 那一列已随旧模型删掉），
    // 所以恒为 false：调度照常按自适应间隔抓它关联的源。
    return {
      sources: rows.map((row) => ({
        feedId: row.feedId,
        // 存量行可能带着写入时的首尾空白：抓取与派生 id 都用同一个规范化串
        url: normalizeFeedUrl(row.url),
        title: row.title,
        paused: false,
      })),
      dirty: [],
    }
  }

  const dbName = await ensureTimelineDatabase(owner.id)
  const scope = createCouchDb(dbName)
  const { rows } = await scope.list({
    startkey: "subscription:",
    endkey: "subscription:\uffff",
    include_docs: true,
  })
  const sources: OwnerSource[] = []
  const dirty: DirtySubscription[] = []
  for (const row of rows) {
    // 客户端可写这份文档，所以地址不可信 —— 但这里**不**判它能不能访问：
    // 真正的 SSRF 闸门在每次抓取前跑（fetchOwnerFeed → assertFetchableUrl），
    // 那才检查「即将连接的 IP」，也是唯一能防 DNS rebinding 的位置。
    const parsed = parseSubscription(row.doc as never)
    if (!parsed.ok) {
      // Bot 订阅不是脏数据，它本来就不该抓
      if (parsed.reason === "bot-subscription") continue
      const doc = row.doc as { title?: unknown } | undefined
      dirty.push({
        docId: row.id,
        title: typeof doc?.title === "string" && doc.title.trim() ? doc.title.trim() : row.id,
        reason: parsed.reason,
      })
      console.warn(`[Fetch] 跳过脏订阅 ${row.id}：${parsed.reason}`)
      continue
    }
    sources.push({ feedId: parsed.feedId, url: parsed.url, title: parsed.title, paused: parsed.paused })
  }
  return { sources, dirty }
}

const FETCH_INTERVAL = envInt("FETCH_INTERVAL", 900_000)
/**
 * 自适应抓取间隔（默认开）：内容久未更新的源降低轮询频率（15m→30m→1h→3h→6h），
 * 抓到新条目后立刻回到基础间隔。规则见 workers/fetch-schedule.ts。
 * 设为 0 恢复「每轮把全部源都入队」的旧行为。
 */
const FETCH_ADAPTIVE = process.env.FETCH_ADAPTIVE !== "0"
/** 自适应降频的上限（默认 6 小时） */
const FETCH_MAX_INTERVAL = envInt("FETCH_MAX_INTERVAL", 6 * 60 * 60 * 1000)
/** 无验证器源提前一档降频（默认开；`FETCH_NO_VALIDATOR_SLOWDOWN=0` 关闭，见 fetch-schedule.ts） */
const FETCH_NO_VALIDATOR_SLOWDOWN = process.env.FETCH_NO_VALIDATOR_SLOWDOWN !== "0"
/** 调度错峰窗口：基础间隔的 10%（默认 90s），把同一 tick 到期的几百个源摊开入队 */
const FETCH_JITTER_SPAN_MS = Math.max(0, Math.floor(FETCH_INTERVAL * 0.1))
export const fetchScheduleOptions: FetchScheduleOptions = {
  baseIntervalMs: FETCH_INTERVAL,
  maxIntervalMs: FETCH_MAX_INTERVAL,
  enabled: FETCH_ADAPTIVE,
  slowNonValidator: FETCH_NO_VALIDATOR_SLOWDOWN,
}

/**
 * 调度一轮：枚举所有用户的库 + 所有 Bot，按各自的 `_local/schedule` 判断哪些源到期。
 *
 * 这一轮的成本 = 每个 owner 2 个 CouchDB 请求（订阅区间查询 + `_local/schedule`）。
 * 相比旧实现的一条 `SELECT * FROM feeds WHERE status='active'` 是变贵了，
 * 但它换来的是**没有订阅关系的投影表**（那张表必须从客户端可写文档同步、会漂移）。
 *
 * 每一轮都顺手把**上一轮**的记账结算成一条同步日志（见 ./fetch-round.ts）：
 * 调度时只能定下「订阅多少源 / 到期多少源」，新增与失败要等 job 跑完才知道，
 * 所以流水总是晚一个 tick 出现 —— 它记的是「上一轮抓取干了什么」，不是「这一轮正在干什么」。
 * 心跳同样在结算时更新，「正在跑」这件事由本轮的 job 自己体现（列表顶部有同步指示器）。
 */
/**
 * 上一轮调度还在跑吗。
 *
 * ## 为什么必须有这个标志
 *
 * `scheduleOwnerFetches()` 的工作量是 **O(owner 数)**：每个 owner 至少两次 CouchDB 往返
 * （订阅区间查询 + `_local/schedule`），而且是**串行 await** 的（见下面那个 for 循环）。
 * owner 上千时这一轮本身就可能吃掉数分钟。`setInterval` 不管上一轮有没有跑完 ——
 * 到点就再进来一个，于是两轮并行跑同一批 owner：重复入队、重复读库，
 * 而且两轮的 `fetchRounds.begin()` 会互相覆盖对方的令牌，让同步日志的数字彻底对不上。
 *
 * 这与 `workers/maintenance.ts` 里两个定时器的做法一致（那里都有 `running` 标志），
 * 抓取调度反而漏了 —— 而它是三者里最重的一个。
 *
 * 语义选择：**跳过**这一轮，不排队等。调度没有"必须补跑"的义务（下一轮会重新判到期），
 * 而排队会让积压越滚越大。
 */
let scheduleRunning = false

export async function scheduleOwnerFetches(): Promise<void> {
  if (scheduleRunning) {
    console.warn("[Fetch] 上一轮调度还没结束，跳过本轮（owner 太多或 CouchDB 变慢）")
    return
  }
  scheduleRunning = true
  try {
    await runScheduleRound()
  } finally {
    scheduleRunning = false
  }
}

/** 真正的一轮调度（与防重入外壳分开，便于单测直接驱动且不受标志影响） */
async function runScheduleRound(): Promise<void> {
  const targets = await collectScheduleTargets()
  const now = Date.now()
  let dueTotal = 0
  let sourceTotal = 0

  // 并发枚举 owner，而不是串行 for。
  //
  // 原来这里是 `for (const target of targets)`，每个 owner 串行 await 两次 CouchDB
  // 往返（订阅区间查询 + `_local/schedule`）。owner 上千时这一轮本身就要跑好几分钟，
  // 而 tick 间隔是 15 分钟 —— 天花板不在抓取、在调度。
  //
  // 并发度取 4（与 FETCH_CONCURRENCY 同量级）而不是一把梭：这是「读状态 + 入队」
  // 的轻活，但每个 owner 都是一次 CouchDB 查询，太高会把 CouchDB 打满
  // （生产机 2G，CouchDB 与 server 同机）。
  //
  // 语义上要保住的两点：
  //   1. 每个 owner 内部仍然是「先结算上一轮、再判休眠」（见下面的注释）——
  //      这部分在单个任务里串行执行，并发只发生在 owner 之间；
  //   2. 计数用闭包累加，tasks 之间不共享游标（mapWithConcurrency 已保证每个
  //      item 只被处理一次）。
  await mapWithConcurrency(targets, SCHEDULE_OWNER_CONCURRENCY, async (target) => {
    // 先结算上一轮，再判休眠：休眠用户的未结算轮次也不能永远挂在记账簿里。
    // 记账只针对用户 —— 流水表按 userId 归属，Bot 没有对应的用户行（Bot 抓取失败只进服务端日志）。
    const bookKey = target.owner.kind === "user" ? roundKey("user", target.owner.id) : null
    const settled = bookKey ? fetchRounds.settle(bookKey, now) : null
    if (settled) {
      void recordFetchRound({ userId: target.owner.id, round: settled.round, ms: settled.ms })
    }

    if (target.paused) return

    const collected = await collectOwnerSources(target.owner).catch((err) => {
      console.warn(`[Fetch] 读取 ${target.owner.kind}=${target.owner.id} 的订阅失败：${(err as Error)?.message ?? err}`)
      return { sources: [] as OwnerSource[], dirty: [] as DirtySubscription[] }
    })
    const { sources, dirty } = collected
    sourceTotal += sources.length
    // 全是脏订阅时也要开一轮：否则「订阅在、时间线不动」永远不会出现在同步日志里
    if (sources.length === 0 && dirty.length === 0) return

    const schedule = await readSchedule(target.dbName).catch(() => null)
    const due = sources.filter((source) => {
      if (source.paused) return false
      const entry = schedule?.sources?.[source.feedId]
      // 被自动停止抓取的源直接跳过：不做网络请求。
      // 但**不是**静默的 —— 订阅列表的 status 会显示 error 并带上 fetchingStoppedReason
      // （见 services/feeds.ts），用户能看见为什么不动、也知道该做什么。
      if (entry?.fetchingStoppedAt) return false
      return isFeedDue({
        lastFetchedAt: entry?.lastFetchedAt ? new Date(entry.lastFetchedAt) : null,
        lastNewEntryAt: entry?.lastNewEntryAt ? new Date(entry.lastNewEntryAt) : null,
        createdAt: null,
        errorMessage: entry?.errorStreak && entry.errorStreak > 0 ? "error" : null,
        errorStreak: entry?.errorStreak ?? 0,
        hasFetchValidators: entry?.hasValidators ?? null,
        // 源站声明的"别再来"时间窗（Retry-After / ttl / Cache-Control），见 fetch-schedule.ts
        nextCheckAt: entry?.nextCheckAt ? new Date(entry.nextCheckAt) : null,
      }, fetchScheduleOptions, now)
    })

    // 到期为 0 也要开一轮：空转本身是答案（「跑过但没有要抓的」≠「没跑」）。
    // 少记一条由 recordFetchRound 的合并窗口负责，调度这边不省。
    const roundToken = bookKey
      ? fetchRounds.begin(bookKey, { sources: sources.length, due: due.length, dirty: dirty.length, now })
      : undefined
    if (due.length === 0) return
    dueTotal += due.length

    for (const source of due) {
      await enqueueFetchJobFor(fetchQueue, {
        owner: target.owner,
        feedId: source.feedId,
        url: source.url,
        title: source.title,
        // 令牌只为结算服务：手动触发的 job 不带它，于是不会混进定时轮次的账
        ...(roundToken ? { roundToken } : {}),
      }, {
        // 错峰：一个 tick 内到期的几百个源不必同一秒开跑（延迟按 jobId 确定性哈希）
        delay: feedJitterMs(fetchJobId(target.owner, source.feedId), FETCH_JITTER_SPAN_MS),
      })
    }
  })

  // 每 15 分钟一行，方便在日志里对照「本轮为什么少了这么多源」
  console.log(`[Fetch] 调度: ${dueTotal}/${sourceTotal} 个源到期（${targets.length} 个 owner）`)
}

// 测试进程里也不挂调度定时器：`vitest --watch` 一挂几小时的话，它会按 FETCH_INTERVAL
// 往真实队列里灌任务。调度里的任何一步（PG/Redis/CouchDB）失败都不该把进程带走。
const fetchInterval = isTestProcess ? null : setInterval(() => {
  scheduleOwnerFetches().catch((err) => {
    console.error("[Fetch] 调度失败（下一轮继续）:", err instanceof Error ? err.message : err)
  })
}, FETCH_INTERVAL)

export async function shutdownFetchWorker(): Promise<void> {
  if (fetchInterval) clearInterval(fetchInterval)
  // 测试进程里 worker 为 null（见 isTestProcess 注释）
  await worker?.close()
  await fetchQueue.close()
}

/**
 * 把某个 Bot 的最新产出同步给它所有的用户订阅者。
 *
 * 枚举订阅者要扫所有用户库（没有订阅关系的投影表 —— 取舍见 ARCHITECTURE.md），
 * 所以只在**这个 Bot 真的有新产出**时才跑（调用点已判 `newEntries > 0`）。
 */
async function syncBotEntryToSubscribers(botId: string): Promise<void> {
  const users = await db.select({ id: user.id, dbName: user.timelineDbName }).from(user)
  const subscribers = await listBotSubscribers(botId, users)
  if (subscribers.length === 0) return
  for (const userId of subscribers) {
    const result = await syncBotEntriesToUser(botId, userId)
    if (result.copied > 0) {
      console.log(`[Bot] ${botId} 产出同步给 user=${userId}：${result.copied} 条`)
    }
  }
}

/** 解析并规范化一条订阅文档（导出给路由/工具复用） */
export { parseSubscription }

import { createCouchDb } from "../couchdb/client"
import type { FetchErrorHistoryItem } from "../rss/fetch-error"

/**
 * 每个 owner 库里的 `_local/schedule` 文档 —— 抓取调度状态与每源保留条数的**唯一存放处**。
 *
 * ## 为什么是 `_local`
 *
 * `_local` 文档**不参与复制**：浏览器不会同步到「服务端啥时候抓过这个源」这种纯内部状态，
 * 也不会在客户端看到一个自己改不了、还会被服务端反复覆盖的文档。它同时随库一起删除，
 * 所以「换库 = 状态归零」天然成立。
 *
 * ## 为什么不放回 PostgreSQL
 *
 * 新模型里调度输入是 **(owner, feedId)** 维度的：`lastFetchedAt` / `errorStreak` /
 * `retentionEntries` 全都只对某个人订阅的某个源有意义。放 PG 就是又一张按用户切分的投影表，
 * 而它唯一的好处（能按源反查所有人）在这个模型里已经不存在了 —— 没有扇出要反查。
 *
 * ## 为什么整库一个文档而不是每源一个
 *
 * 每源一个 `_local/sched:{feedId}` 的话，一轮调度要为 600 个源发 600 次 GET；
 * 整库一个文档是一次 GET。代价是写放大（每个抓取完成都要重写整份 map），但写入是
 * **单写者**（同一 owner 的抓取 job 串行度由 BullMQ 的 jobId 保证同一 (owner, feedId)
 * 不会并发，而不同源之间的并发写会互相覆盖 —— 见下面的 mergeSchedule 说明）。
 */

/** 文档 id（`_local/` 前缀，不参与复制） */
export const SCHEDULE_DOC_ID = "_local/schedule"

/** schedule 文档的版本：结构变化时 +1，读到旧版本按空状态处理 */
export const SCHEDULE_VERSION = 1

/** 单个源的调度状态 */
export interface SourceScheduleEntry {
  /** 上次成功抓取（200 或 304）的时刻 */
  lastFetchedAt?: string
  /** 上次抓到**新条目**的时刻；自适应降频按它算 */
  lastNewEntryAt?: string
  /**
   * 上次抓取失败的最近时刻（失败也算一次抓取，否则坏源会被每轮重试）。
   *
   * 可为 null：手动重试时显式清空（见 refetchFeed）。`mergeSourceSchedule` 里
   * `undefined` 表示「不动这个字段」，要清值得用 null —— 与 `nextCheckAt` 同一套路。
   */
  lastErrorAt?: string | null
  /**
   * 上次失败的**原始**错误文本（未经翻译，见 rss/fetch-error.ts 的 toErrorFacts）。
   *
   * 只存计数不存原因时，订阅管理页只能显示「最近一次抓取失败于 X」——
   * 用户看不出是域名没了、被墙、还是站点返回了登录页，也就无从决定该改地址还是该等。
   *
   * 这里刻意存**原文**而不是「给人看的一句话」：翻译与措辞是展示层的职责，
   * 放服务端会让前端拿不到真正的原始错误，且改文案要发后端。
   */
  lastErrorMessage?: string | null
  /** 上次失败的 HTTP 状态码（源站答复过才有）。403 与 404 的处置相反，前端不该从文本里猜。 */
  lastErrorStatus?: number | null
  /** 上次失败的 errno code（`ETIMEDOUT` / `ENOTFOUND` / `ESSRFBLOCKED` …）。比文本稳定。 */
  lastErrorCode?: string | null
  /** 上次失败的异常类名（`FeedParseError` / `HttpStatusError` / `Error`）。 */
  lastErrorName?: string | null
  /**
   * 上次失败时源站返回的是**人机验证页**（取自响应头 `cf-mitigated`，通常是 `challenge`）。
   *
   * 与 `lastErrorStatus` 分开存，因为它在事实层面和多一个 403 没区别、处置却完全相反：
   * 普通 403 还能换地址/调代理试试，挑战页是源站要一个能跑 JS 的浏览器 ——
   * 服务端抓取结构上做不到（见 rss/fetch-error.ts 的 FetchErrorFacts.errorChallenge）。
   */
  lastErrorChallenge?: string | null
  /**
   * 连续失败期间的**错误历史**（旧 → 新，最多 `MAX_ERROR_HISTORY` 种）。
   *
   * 为什么需要它：上面那几个 `last*` 字段只记得住**最后一次**错误。而一个源连续
   * 失败几十次时，中间可能换过错误（502 源站挂 → ETIMEDOUT 网络也变了），
   * 只看最后一条会把前一个问题完全掩盖掉，排查方向是错的。
   *
   * 内容相同的连续失败会合并成一条（累加 `count`），所以这里存的是
   * 「最近报过哪几种不同的错误」而不是每次失败的流水账。
   * 抓取成功时清空（与其它 last* 字段一起）。
   */
  errorHistory?: FetchErrorHistoryItem[] | null
  /** 连续失败次数（成功一次归零，调度器按它指数退避） */
  errorStreak?: number
  /** 上次响应是否带条件请求验证器（无验证器的源降频更激进，见 workers/fetch-schedule.ts） */
  hasValidators?: boolean
  /** 该源在这个库里保留多少条（自适应算出；null/缺失 = 全局默认） */
  retentionEntries?: number | null
  /** 用户暂停了这条订阅（镜像订阅文档的 paused，供调度快速判断） */
  paused?: boolean
  /**
   * 源站声明的"下次最早何时可以抓"（`Retry-After` / `<ttl>` / `Cache-Control` / `Expires`）。
   *
   * 存**绝对时刻**的 ISO 串（与相邻字段一致，便于直接写进 CouchDB 文档）。
   * 抓取成功时显式置 null 清掉 —— 否则一个恢复了的源会被上一轮的时间窗一直压着。
   */
  nextCheckAt?: string | null
  /**
   * 连续**解析**失败次数（内容拿到了、但解析不出 feed）。
   *
   * 与 `errorStreak` 分开：后者含网络错误（会自愈），这个只记「重试也没用」的那类。
   * 到达上限后停止抓取（`fetchingStoppedAt`），由用户在界面上手动恢复。
   */
  parseFailStreak?: number
  /**
   * 因解析连续失败而被**自动停止**抓取的时刻。
   *
   * 停止而不是永久删除：订阅关系、已抓到的条目、已读状态都保留，用户修好地址
   * （或源站修复）后点「恢复」即可继续。这与「暂停」是同一语义，只是触发者是系统。
   */
  fetchingStoppedAt?: string | null
  /**
   * 停止抓取的原因 —— 注意这是**服务端的判定结论**，不是抓取错误原文。
   *
   * 例如「连续 3 次无法解析成订阅源」。它描述的是「我们为什么决定不再试」，
   * 与「这一次抓取得了什么错」（lastErrorMessage）是两件事，所以分开存。
   */
  fetchingStoppedReason?: string | null
}

export interface ScheduleState {
  version: number
  /** feedId → 状态 */
  sources: Record<string, SourceScheduleEntry>
}

export function emptySchedule(): ScheduleState {
  return { version: SCHEDULE_VERSION, sources: {} }
}

/** 读 schedule 文档；不存在或版本不符返回空状态 */
export async function readSchedule(dbName: string): Promise<ScheduleState> {
  const db = createCouchDb(dbName)
  try {
    const doc = await db.get(SCHEDULE_DOC_ID) as Partial<ScheduleState> & { _rev?: string }
    if (doc?.version !== SCHEDULE_VERSION || typeof doc.sources !== "object" || !doc.sources) {
      return emptySchedule()
    }
    return { version: SCHEDULE_VERSION, sources: doc.sources }
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode
    if (status !== 404) {
      // 读失败（库忙/权限）不能当成"没有状态"：那会让所有源被判定为"从没抓过"，
      // 于是一轮里把几百个源全抓一遍。抛出去让调用方跳过这一轮。
      throw err
    }
    return emptySchedule()
  }
}

/**
 * 合并式更新一个源的状态并写回。
 *
 * **必须走读改写**：同一个 owner 的多个源可能同时在抓（`FETCH_CONCURRENCY=4`），
 * 各自持有一份读到的旧 map，直接覆盖写会把别人的更新抹掉。所以：
 * 读最新一版 → 只合并本次要改的字段 → 写回，409 则重读重算（与 `entry-state` 同一套路）。
 *
 * 冲突时最多重试 `maxAttempts` 次；仍失败则放弃（只是这一轮的状态没记上，
 * 代价是下一轮多重抓一次，不影响正确性）。
 */
export async function mergeSourceSchedule(
  dbName: string,
  feedId: string,
  patch: SourceScheduleEntry,
  options: { maxAttempts?: number } = {},
): Promise<boolean> {
  const db = createCouchDb(dbName)
  const maxAttempts = options.maxAttempts ?? 5

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let current: (Partial<ScheduleState> & { _rev?: string }) | null = null
    try {
      current = await db.get(SCHEDULE_DOC_ID) as Partial<ScheduleState> & { _rev?: string }
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 404) return false
      current = null
    }
    const sources = (current?.version === SCHEDULE_VERSION && current.sources) ? { ...current.sources } : {}
    const previous = sources[feedId] ?? {}
    // 只合并传入的字段：undefined 表示"不动这个字段"，与订阅文档的更新语义一致
    const merged: SourceScheduleEntry = { ...previous }
    for (const [key, value] of Object.entries(patch) as Array<[keyof SourceScheduleEntry, unknown]>) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value
    }
    sources[feedId] = merged

    const body: Record<string, unknown> = { _id: SCHEDULE_DOC_ID, version: SCHEDULE_VERSION, sources }
    if (current?._rev) body._rev = current._rev
    try {
      await db.insert(body as never)
      return true
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 409) return false
      // 409：被别的抓取抢先写了，重读再来
    }
  }
  return false
}

/** 整份写回（重建/批量计算保留条数时用；同样是读改写语义） */
export async function writeSchedule(dbName: string, state: ScheduleState): Promise<boolean> {
  const db = createCouchDb(dbName)
  for (let attempt = 0; attempt < 5; attempt++) {
    let rev: string | undefined
    try {
      const current = await db.get(SCHEDULE_DOC_ID) as { _rev?: string }
      rev = current?._rev
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 404) return false
    }
    try {
      await db.insert({ _id: SCHEDULE_DOC_ID, version: SCHEDULE_VERSION, sources: state.sources, ...(rev ? { _rev: rev } : {}) } as never)
      return true
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode !== 409) return false
    }
  }
  return false
}

/** 退订时清掉该源的状态（否则它占着 map 且下次重新订阅会继承旧的 lastFetchedAt） */
export async function dropSourceSchedule(dbName: string, feedId: string): Promise<void> {
  const db = createCouchDb(dbName)
  try {
    const current = await db.get(SCHEDULE_DOC_ID) as Partial<ScheduleState> & { _rev?: string }
    if (!current?.sources || !(feedId in current.sources)) return
    const sources = { ...current.sources }
    delete sources[feedId]
    await db.insert({
      _id: SCHEDULE_DOC_ID,
      _rev: current._rev,
      version: SCHEDULE_VERSION,
      sources,
    } as never)
  } catch {
    // 文档不存在/写入冲突：退订清理的其余步骤会兜住（条目按前缀 purge 与状态无关）
  }
}

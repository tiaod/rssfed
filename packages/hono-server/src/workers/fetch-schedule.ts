/**
 * 自适应抓取间隔（调度侧纯函数，不依赖 Redis / 数据库，便于单测）。
 *
 * 背景：几百个源每 15 分钟全量跑一轮，其中大多数源一整天也没几条新内容。
 * 对拿不到 `ETag`/`Last-Modified` 的源，每一轮都是整份下载；即使能 304，也仍是一次
 * 请求 + 一次 FeedDoc 写入。按「距上次抓到新条目多久」把轮询间隔分级拉长，抓到新内容
 * 立刻回到基础间隔，可以同时省流量、请求数和 CouchDB 写入：
 *
 *   quiet < 2h    → 1×base（默认 15m）
 *   quiet < 12h   → 2×base（30m）
 *   quiet < 3d    → 4×base（1h）
 *   quiet < 14d   → 12×base（3h）
 *   更久           → max（默认 6h）
 *
 * 用「新条目时间」而不是「连续空轮次数」做输入，是为了不引入持久化计数器：PostgreSQL 的
 * `feeds.lastNewEntryAt` 已经是这份信息的系统记录，调度器直接读它即可（重启不丢、无需迁移）。
 *
 * **没有条件请求验证器的源**（`hasFetchValidators === false`，worker 抓取时记录）：
 * 每轮都是整份下载，降频档位整体提前一档（见 NON_VALIDATOR_TIERS），用「最多晚一点发现」
 * 换掉近一半的全量下载（实测这类源占 345/705，贡献约 7,250 次全量下载/天）。
 *
 * **失败源**按连续失败次数指数退避（15m→30m→1h→2h→4h→6h），避免 19 个已失效的源
 * 每 15 分钟白打一次外网；成功一次即清零（`errorStreak` 由 worker 维护）。
 */

export interface FeedScheduleState {
  /** 上次抓取时间（失败也算，见 markFeedError）；null = 从未抓过 */
  lastFetchedAt: Date | null
  /** 上次抓到**新条目**的时间；null = 订阅以来还没抓到过新内容 */
  lastNewEntryAt: Date | null
  /** 订阅创建时间：新订阅、还没抓到新内容时用它当「安静起点」 */
  createdAt: Date | null
  /** 上次抓取失败的错误信息：非空时走错误退避 */
  errorMessage?: string | null
  /** 连续失败次数（成功抓取后归零，见 worker 的 errorStreak） */
  errorStreak?: number | null
  /**
   * 上一次成功响应是否带回了 ETag/Last-Modified。
   * `false` = 每轮都整份下载（用更激进的降频）；`null`/`undefined`（老数据、从未抓过）= 按有验证器处理。
   */
  hasFetchValidators?: boolean | null
  /**
   * 源站明确要求「这个时刻之前别再来」—— 由 `Retry-After`（429/503）或 RSS `<ttl>`、
   * `Cache-Control: max-age`、`Expires` 算出。
   *
   * 这个字段**优先于**自适应降频与错误退避：源站自己说的节奏比我们的推测可靠。
   * 它是绝对时刻而不是间隔，因为算的时候已经知道「从什么时候开始等」了。
   */
  nextCheckAt?: Date | null
  /**
   * 连续解析失败次数（内容拿到了但解析不出 feed）。
   * 达到 `parseFailLimit` 后停止抓取，见 `shouldStopFetching`。
   */
  parseFailStreak?: number | null
  /** 已被自动停止抓取（非空即停止），见 `shouldStopFetching` */
  fetchingStoppedAt?: Date | null
}

export interface FetchScheduleOptions {
  /** 基础间隔 = 调度定时器的 tick 间隔（FETCH_INTERVAL） */
  baseIntervalMs: number
  /** 降频上限（FETCH_MAX_INTERVAL） */
  maxIntervalMs: number
  /** false 时退化成旧的「每轮全量入队」行为（FETCH_ADAPTIVE=0） */
  enabled: boolean
  /** 无验证器源的降频档位提前一档（FETCH_NO_VALIDATOR_SLOWDOWN=0 关闭） */
  slowNonValidator?: boolean
}

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** 安静时长 → 间隔倍数；未达到第一档即为基础间隔 */
const TIERS: ReadonlyArray<{ quietMs: number, multiplier: number }> = [
  { quietMs: 2 * HOUR, multiplier: 2 },
  { quietMs: 12 * HOUR, multiplier: 4 },
  { quietMs: 3 * DAY, multiplier: 12 },
  { quietMs: 14 * DAY, multiplier: 24 },
]

/**
 * 无验证器源的档位：相对 TIERS **整体提前一档**。
 * 对照：1h 安静时 30m 一次（有验证器源是 15m）；6h 时 1h 一次；2d 时 3h 一次。
 */
const NON_VALIDATOR_TIERS: ReadonlyArray<{ quietMs: number, multiplier: number }> = [
  { quietMs: 30 * MINUTE, multiplier: 2 },
  { quietMs: 3 * HOUR, multiplier: 4 },
  { quietMs: 18 * HOUR, multiplier: 12 },
  { quietMs: 3 * DAY + 12 * HOUR, multiplier: 24 },
]

/** 错误源退避的最大倍数（15m × 2^5 = 8h，再被 maxIntervalMs 封顶） */
const MAX_ERROR_BACKOFF_STEPS = 5

/** 该源当前应使用的轮询间隔（ms） */
export function fetchIntervalMs(state: FeedScheduleState, opts: FetchScheduleOptions, nowMs = Date.now()): number {
  if (!opts.enabled) return opts.baseIntervalMs
  // 失败源：先按连续失败次数退避，不要再叠加静态降频（否则两个维度相乘很难解释）
  if (state.errorMessage) {
    const steps = Math.min(Math.max(1, state.errorStreak ?? 1), MAX_ERROR_BACKOFF_STEPS + 1) - 1
    return Math.min(opts.baseIntervalMs * 2 ** steps, opts.maxIntervalMs)
  }
  const quietSince = Math.max(state.lastNewEntryAt?.getTime() ?? 0, state.createdAt?.getTime() ?? 0)
  // 两个时间都没有（理论上不会发生）：按新源处理，用基础间隔
  if (quietSince === 0) return opts.baseIntervalMs
  const quiet = nowMs - quietSince
  const tiers = opts.slowNonValidator !== false && state.hasFetchValidators === false
    ? NON_VALIDATOR_TIERS
    : TIERS
  let interval = opts.baseIntervalMs
  for (const tier of tiers) {
    if (quiet < tier.quietMs) break
    interval = opts.baseIntervalMs * tier.multiplier
  }
  return Math.min(interval, opts.maxIntervalMs)
}

/** 本轮是否应该为该源入队抓取任务 */
export function isFeedDue(state: FeedScheduleState, opts: FetchScheduleOptions, nowMs = Date.now()): boolean {
  // 源站要求的时间窗没到就一律不抓 —— 优先级高于「从未抓过」「自适应降频」「错误退避」。
  // 必须排在 lastFetchedAt 判空**之前**：首次抓取也可能撞上限流（429 会写下时间窗，
  // 而那时 lastFetchedAt 可能还没落库），否则一个新订阅会立刻无视源站的拒绝再打一次。
  // 这里也**不**给 tick 容差（见下面 interval 分支的说明），因为「早一个 tick」正是
  // 源站明确拒绝的那件事；宁可晚一个 tick 再抓。
  if (state.nextCheckAt && nowMs < state.nextCheckAt.getTime()) return false
  if (!state.lastFetchedAt) return true // 从未抓过：立刻抓
  const interval = fetchIntervalMs(state, opts, nowMs)
  // 所有档位都是基础间隔的整数倍，而调度器每 baseIntervalMs 才检查一次。
  // 留一个 tick 的容差：否则「job 在 tick 之后几分钟才跑完」会让 15m 档实际变成 30m
  //（elapsed 12m < 15m → 本轮跳过 → 下一轮才是 27m）。
  return nowMs - state.lastFetchedAt.getTime() + opts.baseIntervalMs >= interval
}

/**
 * 确定性调度抖动（同一 feed 恒定，落在 `0..spanMs-1`）。
 *
 * 一个 tick 里到期的源可能有两三百个（实测 275），同时入队会让 worker 在同一时刻
 * 打出几百个请求（对代理和目标站都不友好）。用 `job.opts.delay` 把它们摊到 `spanMs`
 * 内错峰；哈希取 feedId 而不是随机数，保证同一次抓取延迟稳定、便于复现。
 */
export function feedJitterMs(feedId: string, spanMs: number): number {
  if (!Number.isFinite(spanMs) || spanMs <= 0) return 0
  let hash = 0
  for (let i = 0; i < feedId.length; i++) hash = (hash * 31 + feedId.charCodeAt(i)) >>> 0
  return hash % spanMs
}

// ── 源站自己声明的节奏（Retry-After / ttl / Cache-Control / Expires） ──────────

/**
 * `Retry-After` 的上限。
 *
 * 源站可以随便写 `Retry-After: 31536000`（一年）。照单全收等于把这个源永久停掉，
 * 而且用户没有任何入口能看出来它为什么不动（订阅状态只显示"上次抓取时间"）。
 * 对齐 Miniflux 的 `SCHEDULER_ROUND_ROBIN_MAX_INTERVAL`（默认 24h）：
 * 超过就按上限算，下一轮仍会重试。
 */
export const MAX_RETRY_AFTER_MS = 24 * HOUR

/**
 * 解析 `Retry-After` 头（RFC 9110 §10.2.3），返回**毫秒数**；解析不了返回 null。
 *
 * 两种格式都要支持：
 *   - `Retry-After: 120`            —— delta-seconds
 *   - `Retry-After: Fri, 31 Dec 1999 23:59:59 GMT` —— HTTP-date
 *
 * 负数/非整数一律当无效：`Retry-After: -5` 没有任何语义，按"没给"处理比按"立刻重试"安全。
 */
export function parseRetryAfter(value: string | undefined | null, nowMs = Date.now()): number | null {
  if (typeof value !== "string") return null
  const raw = value.trim()
  if (!raw) return null

  // 纯数字 = delta-seconds。用正则而不是 Number()：后者会把 "1e3" / " 12 " / "0x10"
  // 也当数字收下，而 HTTP 头里只允许十进制非负整数。
  if (/^\d+$/.test(raw)) {
    const seconds = Number.parseInt(raw, 10)
    if (!Number.isFinite(seconds) || seconds < 0) return null
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  }

  // 带符号的数字（`-5` / `+5`）既不是合法的 delta-seconds，也解析不成日期 ——
  // 交给 Date.parse 之前先挡掉，否则 `Date.parse("-5")` 在某些实现里会被当成日期片段。
  if (/^[+-]/.test(raw)) return null

  // HTTP-date（IMf-fixdate 为主，也容忍 RFC 850 / asctime —— Date.parse 认这些）
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return null
  // HTTP-date 已经是过去的时间点 = 源站在说"早就可以抓了"，按 0 处理（不要返回负数）。
  // 注意这与下面 `-5` 的处置不同：负的 delta-seconds 不是合法输入，见上面的说明。
  const delta = at - nowMs
  if (delta <= 0) return 0
  return Math.min(delta, MAX_RETRY_AFTER_MS)
}

/**
 * 从响应头解析出「下次最早什么时候可以再抓」，返回毫秒间隔；没有任何声明时返回 null。
 *
 * 三项取 **max**（对齐 Miniflux 的 `max(feedTTL, cacheControlMaxAge, expires)`）：
 * 任何一个说"还早"都该等。
 *
 * 注意 `Cache-Control: no-cache` / `no-store` 这类**不是** max-age，不该被当成"立刻抓"
 * —— 它们只是禁止缓存正文，与轮询频率无关。所以这里只认 `max-age=N`。
 */
export function parseServerPacing(
  headers: {
    "retry-after"?: string | string[]
    "cache-control"?: string | string[]
    "expires"?: string | string[]
  },
  nowMs = Date.now(),
): number | null {
  const one = (v: string | string[] | undefined): string | undefined =>
    (Array.isArray(v) ? v[0] : v)

  const candidates: number[] = []

  const retryAfter = parseRetryAfter(one(headers["retry-after"]), nowMs)
  if (retryAfter !== null) candidates.push(retryAfter)

  const cacheControl = one(headers["cache-control"])
  if (cacheControl) {
    const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl)
    if (match?.[1]) {
      const seconds = Number.parseInt(match[1], 10)
      if (Number.isFinite(seconds) && seconds >= 0) {
        candidates.push(Math.min(seconds * 1000, MAX_RETRY_AFTER_MS))
      }
    }
  }

  // Expires 为 "0" 或 "-1" 是历史遗留的"不要缓存"写法，不是时间点（Miniflux 同样特判掉）
  const expires = one(headers["expires"])
  if (expires && expires !== "0" && expires !== "-1") {
    const at = Date.parse(expires)
    if (Number.isFinite(at)) {
      const delta = at - nowMs
      if (delta > 0) candidates.push(Math.min(delta, MAX_RETRY_AFTER_MS))
    }
  }

  return candidates.length > 0 ? Math.max(...candidates) : null
}

/**
 * RSS `<ttl>`（分钟）→ 毫秒；缺失或非法返回 null。
 *
 * `<ttl>` 是 RSS 0.91/2.0 里源站自报的"建议缓存分钟数"，很多新闻站会写 60。
 * 它是**建议**不是承诺，所以同样受 MAX_RETRY_AFTER_MS 封顶。
 */
export function parseFeedTtl(ttl: unknown): number | null {
  if (ttl === undefined || ttl === null) return null
  const minutes = typeof ttl === "number" ? ttl : Number.parseInt(String(ttl).trim(), 10)
  if (!Number.isFinite(minutes) || minutes <= 0) return null
  return Math.min(minutes * MINUTE, MAX_RETRY_AFTER_MS)
}

/**
 * 把"源站声明的等待时长"折算成绝对时刻。
 *
 * 单独抽出来是因为 `nextCheckAt` 存的是**绝对时刻**：算的时候必须用同一个 now 基准，
 * 否则「间隔」与「时刻」的换算会差出 job 的执行耗时。
 */
export function nextCheckAtFrom(intervalMs: number | null, nowMs = Date.now()): Date | null {
  if (intervalMs === null || !Number.isFinite(intervalMs) || intervalMs <= 0) return null
  return new Date(nowMs + intervalMs)
}

// ── 解析失败上限（重试没用的那类错误） ────────────────────────────────────────

/**
 * 连续解析失败多少次后停止抓取。
 *
 * 对齐 Miniflux 的 `POLLING_PARSING_ERROR_LIMIT`（默认 3，且它的文档明确说
 * 「到达后必须由用户手动刷新」，见 configuration.html）。
 *
 * 为什么必须设上限：网络错误会自愈（重试有意义），但「这个 URL 返回的是 HTML 登录页 /
 * 一个 JSON API / 一份坏掉的 XML」重试一万次也是同一个结果。现在这类源会永久以 6h
 * 间隔重试 —— 占用队列、白费流量，而用户看到的是「订阅在、时间线不动」。
 *
 * 为什么是 3 而不是 1：源站可能短暂地吐出一张维护页 / Cloudflare 挑战页，一次失败
 * 就永久停掉太激进。
 */
export const DEFAULT_PARSE_FAIL_LIMIT = 3

/**
 * 这次应该停止抓取吗？返回停止原因（给人看的一句话），不该停时返回 null。
 *
 * **只对解析失败计数**，且只在 `parseFailStreak` 达到上限时返回原因。
 * 网络/HTTP 错误绝不触发停止：它们的退避由 `errorStreak` + `Retry-After` 负责。
 */
export function shouldStopFetching(
  state: Pick<FeedScheduleState, "parseFailStreak" | "fetchingStoppedAt">,
  limit: number = DEFAULT_PARSE_FAIL_LIMIT,
): string | null {
  // 已经停过就不再重复判定（保持首次停止时的原因，便于用户看到最初那次）
  if (state.fetchingStoppedAt) return null
  const streak = state.parseFailStreak ?? 0
  if (streak < limit) return null
  return `连续 ${streak} 次无法解析成订阅源（可能已不是 RSS/Atom，或返回了登录页/维护页）`
}

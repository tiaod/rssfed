import { describe, expect, it } from "vitest"
import {
  MAX_RETRY_AFTER_MS,
  isFeedDue,
  nextCheckAtFrom,
  parseFeedTtl,
  parseRetryAfter,
  parseServerPacing,
} from "../workers/fetch-schedule"

/**
 * 尊重源站自己声明的节奏。
 *
 * 原先的行为是：429 只是 `reject(new Error("HTTP 429"))`，然后按 `errorStreak` 指数退避；
 * `<ttl>`、`Cache-Control: max-age`、`Expires` 一个都不看。也就是说源站明确说了
 * 「60 分钟后再来」「等到 14:30」，我们仍然按自己的 15 分钟节奏敲门 ——
 * 对被限流的源是二次伤害，也更容易被永久封。
 *
 * 这里钉五件事：两种 Retry-After 格式都要认、非法值不能被当成「立刻重试」、
 * 上限必须有、三项头取 max、以及 `nextCheckAt` 在 `isFeedDue` 里**优先于**其它所有判定。
 */

const NOW = Date.parse("2026-11-30T00:00:00Z")

describe("parseRetryAfter", () => {
  it("delta-seconds", () => {
    expect(parseRetryAfter("120", NOW)).toBe(120_000)
    expect(parseRetryAfter("0", NOW)).toBe(0)
    expect(parseRetryAfter("  90  ", NOW)).toBe(90_000)
  })

  it("HTTP-date", () => {
    // 10 分钟后
    expect(parseRetryAfter("Mon, 30 Nov 2026 00:10:00 GMT", NOW)).toBe(600_000)
  })

  it("已经是过去的日期按 0 处理（源站在说「早就可以抓了」）", () => {
    expect(parseRetryAfter("Sun, 29 Nov 2026 00:00:00 GMT", NOW)).toBe(0)
  })

  it("非法值返回 null，而不是当成「立刻重试」", () => {
    // 这条是关键：若把非法值当成 0，一个写坏头的限流响应就等于没有任何退避
    expect(parseRetryAfter("abc", NOW)).toBeNull()
    expect(parseRetryAfter("", NOW)).toBeNull()
    expect(parseRetryAfter(undefined, NOW)).toBeNull()
    expect(parseRetryAfter("-5", NOW)).toBeNull()
    expect(parseRetryAfter("+5", NOW)).toBeNull()
    // 科学计数法不是合法的 delta-seconds
    expect(parseRetryAfter("1e3", NOW)).toBeNull()
    expect(parseRetryAfter("0x10", NOW)).toBeNull()
  })

  it("超长等待被上限截断（源站不该能把一个源永久关掉）", () => {
    expect(parseRetryAfter("31536000", NOW)).toBe(MAX_RETRY_AFTER_MS)
    expect(MAX_RETRY_AFTER_MS).toBe(24 * 60 * 60 * 1000)
  })
})

describe("parseServerPacing", () => {
  it("Cache-Control 的 max-age", () => {
    expect(parseServerPacing({ "cache-control": "public, max-age=600" }, NOW)).toBe(600_000)
    expect(parseServerPacing({ "cache-control": "max-age=0" }, NOW)).toBe(0)
  })

  it("不把 no-cache / no-store 当成「立刻抓」（它们与轮询频率无关）", () => {
    expect(parseServerPacing({ "cache-control": "no-cache" }, NOW)).toBeNull()
    expect(parseServerPacing({ "cache-control": "no-store, must-revalidate" }, NOW)).toBeNull()
  })

  it("Expires 转成间隔；历史遗留的 0 / -1 忽略", () => {
    expect(parseServerPacing({ expires: "Mon, 30 Nov 2026 00:05:00 GMT" }, NOW)).toBe(300_000)
    expect(parseServerPacing({ expires: "0" }, NOW)).toBeNull()
    expect(parseServerPacing({ expires: "-1" }, NOW)).toBeNull()
  })

  it("三项取 max（任何一个说「还早」都该等）", () => {
    expect(parseServerPacing({
      "retry-after": "60",
      "cache-control": "max-age=600",
      expires: "Mon, 30 Nov 2026 00:05:00 GMT",
    }, NOW)).toBe(600_000)
  })

  it("什么都没有时返回 null", () => {
    expect(parseServerPacing({}, NOW)).toBeNull()
  })

  it("头字段是数组时取第一个（Node 对重复头会这么给）", () => {
    expect(parseServerPacing({ "retry-after": ["30", "99"] }, NOW)).toBe(30_000)
  })
})

describe("parseFeedTtl", () => {
  it("分钟转毫秒", () => {
    expect(parseFeedTtl(60)).toBe(3_600_000)
    expect(parseFeedTtl("60")).toBe(3_600_000)
  })

  it("缺失/非法/非正数返回 null", () => {
    expect(parseFeedTtl(undefined)).toBeNull()
    expect(parseFeedTtl(null)).toBeNull()
    expect(parseFeedTtl(0)).toBeNull()
    expect(parseFeedTtl(-5)).toBeNull()
    expect(parseFeedTtl("abc")).toBeNull()
  })

  it("同样受上限封顶", () => {
    expect(parseFeedTtl(60 * 24 * 365)).toBe(MAX_RETRY_AFTER_MS)
  })
})

describe("nextCheckAtFrom", () => {
  it("折成绝对时刻", () => {
    expect(nextCheckAtFrom(60_000, NOW)?.toISOString()).toBe("2026-11-30T00:01:00.000Z")
  })

  it("null / 0 / 非法都不产生时刻", () => {
    expect(nextCheckAtFrom(null, NOW)).toBeNull()
    expect(nextCheckAtFrom(0, NOW)).toBeNull()
    expect(nextCheckAtFrom(Number.NaN, NOW)).toBeNull()
  })
})

describe("isFeedDue 里 nextCheckAt 的优先级", () => {
  const opts = { baseIntervalMs: 15 * 60_000, maxIntervalMs: 6 * 3_600_000, enabled: true }
  const base = {
    lastFetchedAt: new Date(NOW - 60 * 60_000), // 一小时前抓过：按基础间隔本来早就到期
    lastNewEntryAt: new Date(NOW - 60 * 60_000),
    createdAt: null,
    errorMessage: null,
    errorStreak: 0,
    hasFetchValidators: true,
  }

  it("时间窗没到就不抓——即使自适应降频认为早该抓了", () => {
    expect(isFeedDue(base, opts, NOW)).toBe(true) // 前提：没有时间窗时是到期的
    expect(isFeedDue({ ...base, nextCheckAt: new Date(NOW + 60_000) }, opts, NOW)).toBe(false)
  })

  it("时间窗过了就恢复抓取", () => {
    expect(isFeedDue({ ...base, nextCheckAt: new Date(NOW - 1000) }, opts, NOW)).toBe(true)
  })

  it("也压过错误退避（源站说的比我们猜的可靠）", () => {
    const failing = { ...base, errorMessage: "HTTP 429", errorStreak: 1 }
    expect(isFeedDue(failing, opts, NOW)).toBe(true)
    expect(isFeedDue({ ...failing, nextCheckAt: new Date(NOW + 60_000) }, opts, NOW)).toBe(false)
  })

  it("不给 tick 容差：早一个 tick 正是源站拒绝的那件事", () => {
    // isFeedDue 对普通间隔留了一个 baseIntervalMs 的容差（避免 15m 档塌成 30m）。
    // 但 nextCheckAt 不能有——差一毫秒都还在源站拒绝的窗口里。
    expect(isFeedDue({ ...base, nextCheckAt: new Date(NOW + 1) }, opts, NOW)).toBe(false)
  })

  it("从未抓过的源也要先看时间窗（onboarding 时也可能撞上限流）", () => {
    const fresh = { ...base, lastFetchedAt: null, nextCheckAt: new Date(NOW + 60_000) }
    expect(isFeedDue(fresh, opts, NOW)).toBe(false)
  })
})

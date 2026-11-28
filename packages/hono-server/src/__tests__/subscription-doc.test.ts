import { describe, expect, it } from "vitest"
import {
  describeSubscriptionReject,
  generateFeedId,
  isValidFeedId,
  normalizeFeedUrl,
  parseSubscription,
  subscriptionDocId,
  SUBSCRIPTION_TYPE,
  FEED_ID_LENGTH,
} from "../couchdb/subscription-doc"

/**
 * 订阅文档的校验与 feedId 生成。
 *
 * 这是新模型的**入口闸门**：调度读到的每条订阅都要过这里，判错的代价不对称 ——
 * 多拒一条 = 那个源不再被抓（用户看到"订阅在、一直没内容"）；
 * 少拒一条坏文档 = 条目会以非法前缀落库 / 退订清理的按前缀 purge 会漏。
 *
 * feedId 现在是**随机的不透明标识**（与 url 无关）。所以这里的判据从「等于 url 的哈希」
 * 换成了「形状合法」，而「同一个 url 不要订成两个源」这件事移到服务层按 url 显式去重。
 */

describe("normalizeFeedUrl", () => {
  it("只去首尾空白，不动大小写/路径/查询串（改别的会让同一个源被当成两个）", () => {
    expect(normalizeFeedUrl("  https://Example.com/Rss?A=1  ")).toBe("https://Example.com/Rss?A=1")
  })
})

describe("generateFeedId", () => {
  it("16 位小写字母数字，与存量 id 同长（entry:{feedId}:{hash} 的总长不变）", () => {
    const id = generateFeedId()
    expect(id).toHaveLength(FEED_ID_LENGTH)
    expect(id).toMatch(/^[a-z0-9]{16}$/)
  })

  it("永不以 `_` 开头（CouchDB 保留前缀，老代码要额外加 feed 前缀的那个坑）", () => {
    for (let i = 0; i < 500; i++) expect(generateFeedId().startsWith("_")).toBe(false)
  })

  it("每次不同（不是按 url 派生的，所以同一个 url 两次订阅也拿到不同 id）", () => {
    const ids = new Set(Array.from({ length: 200 }, () => generateFeedId()))
    expect(ids.size).toBe(200)
  })
})

describe("isValidFeedId", () => {
  it("接受新生成的 id 与存量 base64url id（老数据含 - 和 _，升级后不能一起变脏）", () => {
    expect(isValidFeedId(generateFeedId())).toBe(true)
    expect(isValidFeedId("_2lv5T_YCYekFKFn")).toBe(true)
    expect(isValidFeedId("X8UTXapde4-lWrB2")).toBe(true)
    expect(isValidFeedId("up3NhjCYA4Ra")).toBe(true)
  })

  it("拒绝会破坏文档 id 的形状（进 subscription:/entry:/feed: 前缀，还会被按前缀扫）", () => {
    expect(isValidFeedId("")).toBe(false)
    expect(isValidFeedId("a/b")).toBe(false)
    expect(isValidFeedId("has space")).toBe(false)
    expect(isValidFeedId("with:colon")).toBe(false)
    expect(isValidFeedId("x".repeat(65))).toBe(false)
  })
})

describe("subscriptionDocId", () => {
  it("前缀固定为 subscription:", () => {
    expect(subscriptionDocId("abc")).toBe("subscription:abc")
    expect(SUBSCRIPTION_TYPE).toBe("subscription")
  })
})

describe("parseSubscription", () => {
  const url = "https://example.com/feed.xml"
  const feedId = generateFeedId()

  it("正常订阅：返回规范化后的字段", () => {
    const parsed = parseSubscription({
      _id: subscriptionDocId(feedId),
      type: SUBSCRIPTION_TYPE,
      feedId,
      url,
      title: "示例源",
      paused: true,
    })
    expect(parsed).toEqual({
      ok: true,
      feedId,
      url,
      title: "示例源",
      paused: true,
    })
  })

  it("缺标题时用 url 兜底", () => {
    const parsed = parseSubscription({ feedId, url, title: "   " })
    expect(parsed).toMatchObject({ ok: true, title: url })
  })

  it("paused 只有明确 true 才算暂停（老文档没有这个字段 = 未暂停）", () => {
    expect(parseSubscription({ feedId, url })).toMatchObject({ ok: true, paused: false })
    expect(parseSubscription({ feedId, url, paused: false })).toMatchObject({ ok: true, paused: false })
    // 脏值（字符串 "true"）不认 —— 客户端可写，不能信类型
    expect(parseSubscription({ feedId, url, paused: "true" } as never)).toMatchObject({ ok: true, paused: false })
  })

  it("Bot 订阅不算 RSS 源：不抓", () => {
    expect(parseSubscription({ feedId: "bot:abc", url: "https://x.test/rss", kind: "bot" }))
      .toEqual({ ok: false, reason: "bot-subscription" })
  })

  it("缺 feedId → 拒绝", () => {
    expect(parseSubscription({ url })).toEqual({ ok: false, reason: "missing-feed-id" })
    expect(parseSubscription({ feedId: "", url })).toEqual({ ok: false, reason: "missing-feed-id" })
    expect(parseSubscription(null)).toEqual({ ok: false, reason: "missing-feed-id" })
  })

  it("feedId 形状非法 → 拒绝（它会进文档 id，还会被按前缀扫）", () => {
    expect(parseSubscription({ feedId: "a/b", url })).toEqual({ ok: false, reason: "invalid-feed-id" })
    expect(parseSubscription({ feedId: "with space", url })).toEqual({ ok: false, reason: "invalid-feed-id" })
  })

  it("缺 url → 拒绝（重构前写入的老订阅就是这种，没法自动补）", () => {
    expect(parseSubscription({ feedId })).toEqual({ ok: false, reason: "missing-url" })
    expect(parseSubscription({ feedId, url: "   " })).toEqual({ ok: false, reason: "missing-url" })
    expect(parseSubscription({ feedId, url: 42 } as never)).toEqual({ ok: false, reason: "missing-url" })
  })

  it("url 前后的空白会被 trim 掉（粘贴带空格的地址不该被判脏）", () => {
    expect(parseSubscription({ feedId, url: `  ${url}  ` })).toMatchObject({ ok: true, url })
  })

  it("url 换了但 feedId 不变 → 仍然有效（换地址不再等于换源，这正是随机 id 买到的东西）", () => {
    expect(parseSubscription({ feedId, url: "https://mirror.test/feed.xml" })).toMatchObject({ ok: true })
  })
})

describe("describeSubscriptionReject", () => {
  it("每种拒绝原因都有一句给用户看的话（不能露枚举值）", () => {
    for (const reason of ["missing-url", "missing-feed-id", "invalid-feed-id", "bot-subscription"] as const) {
      const text = describeSubscriptionReject(reason)
      expect(text).not.toBe(reason)
      expect(text.length).toBeGreaterThan(0)
    }
    // 需要用户动手的原因都要明确说「重新订阅」
    expect(describeSubscriptionReject("missing-url")).toContain("重新订阅")
    expect(describeSubscriptionReject("invalid-feed-id")).toContain("重新订阅")
  })
})

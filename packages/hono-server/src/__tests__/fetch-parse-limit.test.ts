import { describe, expect, it } from "vitest"
import {
  DEFAULT_PARSE_FAIL_LIMIT,
  shouldStopFetching,
} from "../workers/fetch-schedule"
import { FeedParseError, parseFeedContent } from "../rss/parser"

/**
 * 解析失败上限：连续解析失败到一定次数后**停止抓取**。
 *
 * ## 为什么需要
 *
 * 网络错误会自愈（重试有意义），但「这个 URL 返回的是 HTML 登录页 / 一个 JSON API /
 * 一份坏掉的 XML」重试一万次也是同一个结果。原先这类源永久以 6h 间隔重试：
 * 占队列、白费流量，而用户看到的是「订阅在、时间线不动」。
 *
 * ## 为什么必须只对解析失败计数
 *
 * 若把网络/HTTP 错误也算进来，一个被墙的源（连续超时）会在几次之后被永久停掉 ——
 * 而那类源正是最需要继续重试的（节点恢复、代理换线路都能让它自愈）。
 * 所以 `parseFailStreak` 与 `errorStreak` 是两个独立计数器，只有前者触发停止。
 *
 * ## 为什么停止而不是删除
 *
 * 订阅关系、已抓条目、已读收藏都要保留；用户修好地址或源站修复后点「恢复」就能继续。
 * 但**必须让用户看见**（订阅列表 status=error + 原因），否则又是一次静默失效。
 */

describe("shouldStopFetching", () => {
  it("未达上限时不停（返回 null）", () => {
    expect(shouldStopFetching({ parseFailStreak: 0 })).toBeNull()
    expect(shouldStopFetching({ parseFailStreak: 1 })).toBeNull()
    expect(shouldStopFetching({ parseFailStreak: DEFAULT_PARSE_FAIL_LIMIT - 1 })).toBeNull()
  })

  it("达到上限时返回可读原因", () => {
    const reason = shouldStopFetching({ parseFailStreak: DEFAULT_PARSE_FAIL_LIMIT })
    expect(reason).toBeTruthy()
    // 原因要能解释"为什么不动"，不是一句泛泛的"出错了"
    expect(reason).toContain(String(DEFAULT_PARSE_FAIL_LIMIT))
    expect(reason).toMatch(/解析/)
  })

  it("缺失计数按 0 处理（老数据没有这个字段）", () => {
    expect(shouldStopFetching({})).toBeNull()
    expect(shouldStopFetching({ parseFailStreak: null })).toBeNull()
    expect(shouldStopFetching({ parseFailStreak: undefined })).toBeNull()
  })

  it("已经停过就不再重复判定（保留首次停止时的原因）", () => {
    // 第二次判定若覆盖原因，用户看到的就是"连续 4 次"而不是最初那次"连续 3 次"，
    // 与 fetchingStoppedAt 的时刻也会对不上
    expect(shouldStopFetching({
      parseFailStreak: DEFAULT_PARSE_FAIL_LIMIT,
      fetchingStoppedAt: new Date(),
    })).toBeNull()
  })

  it("上限可配置，且 1 次即可停（用于测试或更激进的策略）", () => {
    expect(shouldStopFetching({ parseFailStreak: 1 }, 1)).toBeTruthy()
    expect(shouldStopFetching({ parseFailStreak: 5 }, 10)).toBeNull()
  })

  it("默认上限是 3（对齐 Miniflux 的 POLLING_PARSING_ERROR_LIMIT）", () => {
    // 不设 1：源站可能短暂吐维护页 / Cloudflare 挑战页，一次就永久停太激进
    expect(DEFAULT_PARSE_FAIL_LIMIT).toBe(3)
  })
})

describe("FeedParseError：哪些情况算「解析失败」", () => {
  /**
   * 这个分类直接决定「会不会被自动停掉」，所以两侧都要钉住：
   * 该判失败的必须判失败（否则无限重试），不该判失败的绝不能判失败
   * （否则把一个好源停掉）。
   */
  it.each([
    ["HTML 登录页", "<!DOCTYPE html><html><body>Please login</body></html>"],
    ["JSON API 而非 feed", '{"status":"ok","data":[]}'],
    ["空字符串", ""],
    ["完全不是标记语言", "just some plain text"],
  ])("%s → 抛 FeedParseError", (_name, content) => {
    expect(() => parseFeedContent(content)).toThrow(FeedParseError)
  })

  it("合法但**没有条目**的 feed 仍然算成功（空 feed 不是失败）", () => {
    // 新开的博客、还没发文的源都是合法的。如果这里判失败，三次之后
    // 一个正常的源会被自动停掉 —— 这是最容易写错的一处。
    const feed = parseFeedContent(
      '<?xml version="1.0"?><rss version="2.0"><channel><title>新博客</title></channel></rss>',
    )
    expect(feed.title).toBe("新博客")
    expect(feed.items).toHaveLength(0)
  })

  it("FeedParseError 带上 feedsmith 的原始信息（便于排查）", () => {
    try {
      parseFeedContent("not a feed")
    } catch (err) {
      expect(err).toBeInstanceOf(FeedParseError)
      const detail = (err as FeedParseError).detail
      expect(detail).toBeTruthy()
      // 原始错误也保留着，不丢上下文
      expect((err as FeedParseError).cause).toBeInstanceOf(Error)
    }
  })
})

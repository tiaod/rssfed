import { describe, expect, it } from "vitest"
import { feedDocId } from "../couchdb/doc-ids"
import { generateFeedId, isValidFeedId } from "../couchdb/subscription-doc"

/**
 * FeedDoc 的 CouchDB 文档 id 规则。
 *
 * 存量 feedId 来自 `sha256(url).base64url`，会以 `_` 开头（现网 707 个源里 9 个），而
 * CouchDB 保留 `_` 开头的文档 id：直接用它们当 `_id` 的源，每次抓取都在写 FeedDoc 时失败，
 * 库里只剩 `_design/main`，表现为「订阅在、永远没数据」。
 *
 * 现在 feedId 改为随机生成（不含 `_`），这个坑对新数据不再出现；但**存量订阅还在用旧 id**，
 * 所以 `feedDocId` 的前缀逻辑不能删 —— 删了那 9 个源会立刻复发。
 */

describe("feedDocId", () => {
  it("下划线开头的 feedId 加前缀，CouchDB 才肯收（存量数据）", () => {
    expect(feedDocId("_2lv5T_YCYekFKFn")).toBe("feed_2lv5T_YCYekFKFn")
    expect(feedDocId("_2lv5T_YCYekFKFn").startsWith("_")).toBe(false)
  })

  it("普通 feedId（含历史 12 位短 id）原样返回，存量文档不受影响", () => {
    expect(feedDocId("bggSCJ7OCiDyRiZ5")).toBe("bggSCJ7OCiDyRiZ5")
    expect(feedDocId("up3NhjCYA4Ra")).toBe("up3NhjCYA4Ra")
  })

  it("加前缀后长度 20，与未加前缀的 12/16 位 id 不可能撞车", () => {
    const escaped = feedDocId("_2lv5T_YCYekFKFn")
    const plain = feedDocId("2lv5T_YCYekFKFn1")
    expect(escaped).toHaveLength(20)
    expect(plain).toHaveLength(16)
    expect(escaped).not.toBe(plain)
  })

  it("任何 feedId 都转不出下划线开头的文档 id", () => {
    const ids = ["_x", "_2lv5T_YCYekFKFn", "-2lv5T_YCYekFKFn", "normalId12345678"]
    for (const id of ids) expect(feedDocId(id).startsWith("_")).toBe(false)
  })

  it("新生成的 feedId 不会被前缀函数改写（它本来就不含 `_`）", () => {
    for (let i = 0; i < 200; i++) {
      const id = generateFeedId()
      expect(feedDocId(id)).toBe(id)
    }
  })

  it("随机 id 与存量 base64url id 都通过形状校验（升级后老订阅不能一起变脏）", () => {
    expect(isValidFeedId("_2lv5T_YCYekFKFn")).toBe(true)
    expect(isValidFeedId(generateFeedId())).toBe(true)
  })
})

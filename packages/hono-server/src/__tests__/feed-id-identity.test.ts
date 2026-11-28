import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 订阅身份的契约：`feedId` **随机生成**，去重按 **url** 显式做。
 *
 * 改造前 `feedId = sha256(url)`，于是「同一个 url 订两次」靠 `_id` 冲突 409 天然去重，
 * 不需要谁写代码。id 改随机后这个免费的去重闸门没了 —— 不显式按 url 查一次，
 * 同一个源就会变成两条互不相干的订阅：各自抓取、各写一份条目、已读状态还不共享。
 *
 * 这里钉的正是那条补偿逻辑：
 *   1. `resolveFeedId` 对已订过的地址返回**现有** id，对没订过的返回一个新 id；
 *   2. `ensureFeedSubscribed` 对已订过的地址不新建文档（added=false）；
 *   3. 新生成的 id 形状合法（能进 `subscription:` / `entry:` 前缀）。
 */

const state = vi.hoisted(() => ({
  /** 用户库里的订阅文档（list 区间查询的返回） */
  docs: [] as Array<Record<string, unknown>>,
  /** insert 收到的订阅文档 */
  inserts: [] as Array<Record<string, unknown>>,
  /** FeedDoc 是否已存在（get 成功 = 存在，不写占位） */
  feedDocExists: false,
}))

const uuid = () => {
  throw new Error("不应访问 PostgreSQL")
}

vi.mock("../couchdb/client", () => ({
  createCouchDb: () => ({
    list: async () => ({
      rows: state.docs.map((doc) => ({ id: doc._id, doc: JSON.parse(JSON.stringify(doc)) })),
    }),
    get: async () => {
      if (state.feedDocExists) return { _id: "feed" }
      throw new Error("missing")
    },
    insert: async (doc: Record<string, unknown>) => {
      if (String(doc._id).startsWith("subscription:")) {
        // 模拟 CouchDB 的 id 冲突：已有同 _id 文档时按 409 抛
        if (state.docs.some((d) => d._id === doc._id)) {
          const err = new Error("conflict") as Error & { statusCode: number }
          err.statusCode = 409
          throw err
        }
        state.inserts.push(JSON.parse(JSON.stringify(doc)))
        state.docs.push(doc)
        return { ok: true }
      }
      state.inserts.push(JSON.parse(JSON.stringify(doc)))
      return { ok: true }
    },
  }),
  ensureTimelineDatabase: async () => "user-timeline_test",
}))

vi.mock("../db", () => ({
  db: { select: uuid, insert: uuid, update: uuid, query: {} },
  bots: { id: "id" },
}))

vi.mock("../workers", () => ({ enqueueOwnerFetch: async () => {} }))

const { ensureFeedSubscribed, resolveFeedId } = await import("../services/feeds")
const { isValidFeedId } = await import("../couchdb/subscription-doc")

beforeEach(() => {
  state.docs = []
  state.inserts = []
  state.feedDocExists = false
})

describe("resolveFeedId（feedId 随机化之后的显式去重）", () => {
  it("没订过这个地址：给一个新的随机 id（形状合法）", async () => {
    const id = await resolveFeedId("u1", "https://new.test/rss")
    expect(isValidFeedId(id)).toBe(true)
    expect(state.docs).toHaveLength(0)
  })

  it("已经订过同一个地址：返回**那个**订阅的 id，不新造一个", async () => {
    state.docs = [{ _id: "subscription:existing00000001", type: "subscription", feedId: "existing00000001", url: "https://old.test/rss" }]

    expect(await resolveFeedId("u1", "https://old.test/rss")).toBe("existing00000001")
    // 带空白也算同一个地址
    expect(await resolveFeedId("u1", "  https://old.test/rss  ")).toBe("existing00000001")
  })

  it("每次调用给的新 id 不同（这样就没人能靠派生猜出别人的 id）", async () => {
    const a = await resolveFeedId("u1", "https://a.test/rss")
    const b = await resolveFeedId("u1", "https://a.test/rss")
    expect(a).not.toBe(b)
  })

  it("bot 订阅不参与 url 去重（它不是 RSS 源）", async () => {
    state.docs = [{ _id: "subscription:bot:42", type: "subscription", feedId: "bot:42", kind: "bot", url: "https://x.test/rss" }]
    const id = await resolveFeedId("u1", "https://x.test/rss")
    expect(id).not.toBe("bot:42")
  })
})

describe("ensureFeedSubscribed", () => {
  it("首次订阅：写一条订阅文档，url 被规范化", async () => {
    const { meta, added } = await ensureFeedSubscribed("u1", { url: "  https://new.test/rss  ", title: "新源" }, { probe: false })

    expect(added).toBe(true)
    expect(meta.url).toBe("https://new.test/rss")
    expect(state.inserts.filter((d) => String(d._id).startsWith("subscription:"))).toHaveLength(1)
    expect(state.inserts.find((d) => String(d._id).startsWith("subscription:"))).toMatchObject({
      feedId: meta.feedId,
      url: "https://new.test/rss",
    })
  })

  it("同一地址第二次订阅：复用现有 id，不再写第二条（add 之后仍是 1 条）", async () => {
    const first = await ensureFeedSubscribed("u1", { url: "https://same.test/rss", title: "源" }, { probe: false })
    expect(first.added).toBe(true)

    const second = await ensureFeedSubscribed("u1", { url: "https://same.test/rss", title: "源（改名）" }, { probe: false })
    expect(second.added).toBe(false)
    expect(second.meta.feedId).toBe(first.meta.feedId)

    const subs = state.docs.filter((d) => String(d._id).startsWith("subscription:"))
    expect(subs).toHaveLength(1)
  })

  it("同址但带空白：仍算同一个源，不新造订阅", async () => {
    const first = await ensureFeedSubscribed("u1", { url: "https://pad.test/rss", title: "源" }, { probe: false })
    const second = await ensureFeedSubscribed("u1", { url: "   https://pad.test/rss   ", title: "源" }, { probe: false })

    expect(second.meta.feedId).toBe(first.meta.feedId)
    expect(state.docs.filter((d) => String(d._id).startsWith("subscription:"))).toHaveLength(1)
  })

  it("不同地址：各自的 id 互不相同（不会撞成一条）", async () => {
    const a = await ensureFeedSubscribed("u1", { url: "https://a.test/rss", title: "A" }, { probe: false })
    const b = await ensureFeedSubscribed("u1", { url: "https://b.test/rss", title: "B" }, { probe: false })

    expect(a.meta.feedId).not.toBe(b.meta.feedId)
    expect(state.docs.filter((d) => String(d._id).startsWith("subscription:"))).toHaveLength(2)
  })
})

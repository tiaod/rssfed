import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `PATCH /api/feeds/subscriptions/:feedId` —— 改显示名 / 分组 / **抓取地址**。
 *
 * 这个文件存在的直接原因：改地址上线后发现线上仍报 `no fields to update`，
 * 根因是跑着的后端进程没加载新代码（旧版只认 title/category，只传 `{url}` 时补丁为空）。
 * 也就是说**源码对、但没有测试钉住它** —— 加地址支持时忘了给路由补用例。
 *
 * 所以这里把三条钉死：
 *  1. 只传 `{url}` 也必须被接受（这正是当时失败的那条）；
 *  2. 多个字段混着传时全部合入；
 *  3. 一个可改字段都没有时才报 `no fields to update`。
 */

const H = vi.hoisted(() => ({
  session: { user: { id: "u1" } } as { user: { id: string } } | null,
  /** updateUserSubscription 收到的补丁 */
  patches: [] as Array<{ feedId: string, patch: Record<string, unknown> }>,
  /** updateUserSubscription 的返回值（false = 没订阅） */
  updateOk: true,
  /** refetchFeed 是否被调用（换地址后应当调） */
  refetched: [] as string[],
}))

vi.mock("../auth", () => ({
  auth: {
    api: { getSession: async () => H.session },
    handler: async () => new Response(null, { status: 404 }),
  },
}))

vi.mock("../services/feeds", () => ({
  // 真实签名是 (userId, feedId, patch)
  updateUserSubscription: async (_userId: string, feedId: string, patch: Record<string, unknown>) => {
    H.patches.push({ feedId, patch })
    return H.updateOk
  },
  refetchFeed: async (_userId: string, feedId: string) => {
    H.refetched.push(feedId)
    return true
  },
  // 路由模块还会 import 其余这些；本文件用不到，给空实现
  addSubscriptionIfAbsent: async () => true,
  ensureFeedSubscribed: async () => ({ meta: { feedId: "x", url: "x", title: "x" }, added: true }),
  listSubscriptionDocs: async () => [],
  listSubscriptionsForUser: async () => [],
  removeSubscription: async () => true,
  resolveFeedId: async () => "generated-id",
}))

vi.mock("../couchdb/client", () => ({
  createCouchDb: () => ({ insert: async () => ({}), get: async () => { throw new Error("404") } }),
  ensureTimelineDatabase: async () => "user-timeline_test",
}))

vi.mock("../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
  bots: { id: "id" },
}))

vi.mock("../services/timeline", () => ({ purgeSubscriptionContent: async () => ({ removedEntries: 0 }) }))
vi.mock("../services/bot-subscription-sync", () => ({
  purgeBotFromUser: async () => 0,
  syncBotEntriesToUser: async () => ({ copied: 0, scanned: 0 }),
}))

const { feedsRouter } = await import("../routes/feeds")
const { Hono } = await import("hono")

const app = new Hono().route("/api/feeds", feedsRouter)

function patchSub(feedId: string, body: unknown) {
  return app.request(`/api/feeds/subscriptions/${feedId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  H.session = { user: { id: "u1" } }
  H.patches = []
  H.updateOk = true
  H.refetched = []
})

describe("PATCH 订阅：只改地址", () => {
  it("只传 { url } 就能被接受（线上那次 no fields to update 的回归用例）", async () => {
    const res = await patchSub("feed-1", { url: "https://new.example/rss" })

    expect(res.status).toBe(200)
    expect(H.patches).toHaveLength(1)
    expect(H.patches[0]).toMatchObject({
      feedId: "feed-1",
      patch: { url: "https://new.example/rss" },
    })
  })

  it("地址会被规范化（去首尾空白）后再落库", async () => {
    await patchSub("feed-1", { url: "  https://new.example/rss  " })
    expect(H.patches[0]!.patch.url).toBe("https://new.example/rss")
  })

  it("换地址后立刻重抓一次（让「换过去抓不到」当场暴露）", async () => {
    const res = await patchSub("feed-1", { url: "https://new.example/rss" })
    expect(res.status).toBe(200)
    expect(H.refetched).toEqual(["feed-1"])
  })

  it("返回体带上规范化后的 url（前端据此更新本地显示）", async () => {
    const res = await patchSub("feed-1", { url: " https://new.example/rss " })
    expect(await res.json()).toEqual({ ok: true, url: "https://new.example/rss" })
  })

  it("空地址 → 400（不能把 url 写成空串）", async () => {
    const res = await patchSub("feed-1", { url: "   " })
    expect(res.status).toBe(400)
    expect(H.patches).toHaveLength(0)
    expect(H.refetched).toEqual([])
  })

  it("非字符串 url → 400", async () => {
    const res = await patchSub("feed-1", { url: 42 })
    expect(res.status).toBe(400)
    expect(H.patches).toHaveLength(0)
  })
})

describe("PATCH 订阅：混合字段与空补丁", () => {
  it("title + category + url 一起传：全部合入，且只重抓一次", async () => {
    const res = await patchSub("feed-1", {
      title: '新名字',
      category: '游戏',
      url: 'https://new.example/rss',
    })

    expect(res.status).toBe(200)
    expect(H.patches[0]!.patch).toEqual({
      title: '新名字',
      category: '游戏',
      url: 'https://new.example/rss',
    })
    expect(H.refetched).toEqual(["feed-1"])
  })

  it("只改名字 / 分类：不触发重抓（没动抓取目标）", async () => {
    const res = await patchSub("feed-1", { title: '新名字' })

    expect(res.status).toBe(200)
    expect(H.patches[0]!.patch).toEqual({ title: '新名字' })
    expect(H.refetched).toEqual([])
  })

  it("一个可改字段都没有 → 才报 no fields to update", async () => {
    const res = await patchSub("feed-1", {})

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "no fields to update" })
    expect(H.patches).toHaveLength(0)
  })

  it("没有可改字段、但带了些无关字段 → 同样 400", async () => {
    expect((await patchSub("feed-1", { siteUrl: 'https://x', image: 'https://y' })).status).toBe(400)
  })

  it("没订阅这个源（updateUserSubscription 返回 false）→ 404", async () => {
    H.updateOk = false
    const res = await patchSub("ghost", { url: "https://new.example/rss" })

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "not subscribed" })
    // 没写成功就不该去重抓
    expect(H.refetched).toEqual([])
  })
})

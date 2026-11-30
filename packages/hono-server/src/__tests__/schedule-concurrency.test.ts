import { describe, expect, it, vi } from "vitest"

/**
 * 调度阶段的**并发枚举**。
 *
 * ## 为什么需要
 *
 * `runScheduleRound` 对每个 owner 都要两次 CouchDB 往返（订阅区间查询 +
 * `_local/schedule`）。原来是串行 `for`，owner 上千时这一轮本身就要跑好几分钟，
 * 而 tick 间隔是 15 分钟 —— 天花板不在抓取、在调度。
 *
 * ## 这条用例怎么测
 *
 * 直接观察每个 owner 的**处理区间是否重叠**：并发时会重叠，串行时严格不重叠。
 * 这比断言「并发度 == 4」更稳 —— 不绑定具体实现（mapWithConcurrency / Promise.all
 * 都能通过），但 `for` 循环一定会失败。
 *
 * 为此把两处外部依赖换成可打点的假实现（不连 CouchDB、不连 PG）：
 *   - `collectScheduleTargets`：返回 8 个 owner；
 *   - `readSchedule`：打点后抛错（调度对它 catch，走"没有调度状态"分支）。
 *
 * 注意 `readSchedule` 只在 `collectOwnerSources` 返回**非空** sources 之后才会被调到，
 * 所以还要让订阅查询返回带 url 的文档。
 */

process.env.VITEST = "true"

describe("调度并发枚举 owner", () => {
  it("多个 owner 的处理区间重叠（说明是并发而非串行）", async () => {
    const owners = Array.from({ length: 8 }, (_, i) => ({
      owner: { kind: "user" as const, id: `u${i}` },
      dbName: `db-u${i}`,
      paused: false,
    }))

    const spans: Array<{ id: string, start: number, end: number }> = []
    const started = new Set<string>()

    vi.doMock("../services/owner-platform", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../services/owner-platform")>()
      return {
        ...actual,
        collectScheduleTargets: async () => owners,
        pauseDormantOwners: async () => [],
        recomputeOwnerRetention: async () => [],
      }
    })

    // 让「读订阅文档」返回一条合法订阅：这样调度会继续走到 readSchedule（打点位置）
    vi.doMock("../couchdb/client", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../couchdb/client")>()
      return {
        ...actual,
        ensureTimelineDatabase: async (id: string) => `db-${id}`,
        ensureBotDatabase: async (id: string) => `db-${id}`,
        createCouchDb: () => ({
          list: async () => ({
            rows: [{
              id: "subscription:abcdef0123456789",
              doc: {
                _id: "subscription:abcdef0123456789",
                type: "subscription",
                feedId: "abcdef0123456789",
                url: "https://example.com/feed.xml",
                title: "示例源",
                paused: false,
              },
            }],
          }),
        }),
      }
    })

    vi.doMock("../services/owner-schedule", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../services/owner-schedule")>()
      return {
        ...actual,
        readSchedule: async (dbName: string) => {
          const id = dbName.replace("db-", "")
          if (!started.has(id)) {
            started.add(id)
            const span = { id, start: Date.now(), end: 0 }
            spans.push(span)
            // 模拟一次 CouchDB 往返
            await new Promise((r) => setTimeout(r, 40))
            span.end = Date.now()
          }
          throw new Error("no couchdb in unit test") // 走调度里的 catch 分支
        },
      }
    })

    const { scheduleOwnerFetches } = await import("../workers")
    await scheduleOwnerFetches()

    expect(spans.length).toBe(owners.length)

    const overlapping = spans.some((a) =>
      spans.some((b) => a.id !== b.id && a.start < b.end && b.start < a.end),
    )
    expect(overlapping).toBe(true)

    vi.doUnmock("../services/owner-platform")
    vi.doUnmock("../couchdb/client")
    vi.doUnmock("../services/owner-schedule")
    vi.resetModules()
  }, 30_000)
})

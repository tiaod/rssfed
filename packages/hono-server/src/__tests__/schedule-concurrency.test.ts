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
 * 为此把三处外部依赖换成可打点的假实现（不连 CouchDB、不连 PG、不连 Redis）：
 *   - `collectScheduleTargets`：返回 8 个 owner；
 *   - `readSchedule`：打点后抛错（调度对它 catch，走"没有调度状态"分支）；
 *   - `bullmq` 的 Queue/Worker：换成不连真 Redis 的假实现。
 *
 * 注意 `readSchedule` 只在 `collectOwnerSources` 返回**非空** sources 之后才会被调到，
 * 所以还要让订阅查询返回带 url 的文档。
 *
 * ## 为什么连 bullmq 也要换掉
 *
 * 这 8 个 owner 的源都会判成到期，于是调度会走到 `enqueueFetchJobFor(fetchQueue, …)`，
 * 而 `fetchQueue` 是模块顶层 `new Queue("rss-fetch", { connection })`，连接指向真实 Redis，
 * 且 `maxRetriesPerRequest: null` 让它**无限重连**。
 *
 * 于是这条用例的通过与否取决于跑它的机器上有没有 Redis：
 *   - 开发者本机有 6379 上的 Redis → 0.7s 通过；
 *   - GitHub Runner 上没有 → `queue.add()` 一直挂着等重连 → 30s 超时。
 * 2026-11-30 起 `build-images` 连续失败就是这个原因（测试本身没坏，是环境耦合），
 * 而它挡在 `needs: test` 的门禁上，发布指针（deploy/release.env）因此一直停在 11-27。
 *
 * 这条用例要验的是「处理区间是否重叠」，跟入队无关，所以入队这步本就该是假的。
 * 这与 AGENTS.md 的约定一致：`pnpm test` 不依赖任何外部服务。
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

    // 入队这一步的替身：只记账，不碰 Redis。
    // 断言它确有被调到，是为了防止「把入队整个 mock 没了、调度其实走不到这条路」的假通过 ——
    // 那样 spans 也照样填满 8 个，用例会空转着过。
    const enqueued: Array<{ jobId: string, delay?: number }> = []
    vi.doMock("bullmq", () => ({
      // Queue 侧只需 getJob / add（见 workers/index.ts 的 enqueueFetchJobFor）
      Queue: class {
        async getJob() {
          return null
        }

        async add(_name: string, _data: unknown, opts: { jobId: string, delay?: number }) {
          enqueued.push({ jobId: opts.jobId, delay: opts.delay })
        }

        async close() {}
      },
      // 测试进程里 worker 本就是 null（见 workers/index.ts 的 isTestProcess），
      // 这里给个占位即可 —— 模块顶层仍然会执行 `new Worker(...)` 那一行。
      Worker: class {
        async close() {}
      },
      Job: class {},
    }))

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

    // 每个 owner 都该入队一次（各 1 个到期源）。这也证明上面的假队列确实被走到了，
    // 否则并发断言是在一条没跑通的路径上成立的。
    expect(enqueued.length).toBe(owners.length)
    expect(enqueued.every((job) => typeof job.jobId === "string" && job.jobId.length > 0)).toBe(true)

    vi.doUnmock("../services/owner-platform")
    vi.doUnmock("../couchdb/client")
    vi.doUnmock("../services/owner-schedule")
    vi.doUnmock("bullmq")
    vi.resetModules()
  }, 30_000)
})

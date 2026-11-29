import { describe, expect, it, vi } from "vitest"

/**
 * 调度的**防重入**。
 *
 * ## 为什么需要这条用例
 *
 * `scheduleOwnerFetches()` 是 O(owner 数) 的，且对每个 owner 串行 await 两次 CouchDB 往返。
 * owner 上千时一轮可能吃掉数分钟，而 `setInterval` 到点就再进来一个 —— 于是两轮并行跑
 * 同一批 owner：重复读库、重复入队；更糟的是两轮的 `fetchRounds.begin()` 会互相覆盖令牌
 * （见 `workers/fetch-round.ts` 的 token 语义），同步日志里的数字会彻底对不上。
 *
 * `workers/maintenance.ts` 的两个定时器都有 `running` 标志，只有抓取调度漏了。
 *
 * ## 断言方式
 *
 * 不测「标志位等于多少」（那是实现细节），而是**数副作用**：让
 * `collectScheduleTargets` 变慢并并发调三次，真实调用次数必须只有 1。
 * 这条用例在加标志之前会拿到 3。
 */

// workers 模块顶层会 `new Worker(...)`，测试进程里靠 VITEST 判断跳过（见 workers/index.ts），
// 这里显式设置，避免依赖运行环境的既有值。
process.env.VITEST = "true"

describe("scheduleOwnerFetches 防重入", () => {
  it("并发调用只真正跑一轮", async () => {
    let collectCalls = 0
    // 通过 doMock 拖慢「枚举目标」这一步，制造上一轮未结束的重叠窗口
    vi.doMock("../services/owner-platform", () => ({
      collectScheduleTargets: async () => {
        collectCalls += 1
        await new Promise((r) => setTimeout(r, 80))
        return []
      },
      pauseDormantOwners: async () => [],
      recomputeOwnerRetention: async () => [],
    }))

    const { scheduleOwnerFetches } = await import("../workers")
    await Promise.all([
      scheduleOwnerFetches(),
      scheduleOwnerFetches(),
      scheduleOwnerFetches(),
    ])

    expect(collectCalls).toBe(1)
    vi.doUnmock("../services/owner-platform")
    vi.resetModules()
  }, 20_000)
})

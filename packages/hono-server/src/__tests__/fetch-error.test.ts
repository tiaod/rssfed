import { describe, expect, it } from "vitest"
import { MAX_ERROR_HISTORY, appendErrorHistory, describeFetchError, toErrorFacts } from "../rss/fetch-error"
import { FeedParseError, HttpStatusError } from "../rss/parser"

/**
 * 失败事实提取层。
 *
 * ## 这里**不测**「该给什么建议」
 *
 * 这一层只回答「我收到了什么」：原始文本、HTTP 状态码、errno code、异常类名。
 * 分类与建议全在前端（见 nuxt-client 的 utils/fetchErrorHint.test.ts）——
 * 把翻译放服务端会让前端拿不到真正的原文，且改一句措辞要重发后端。
 *
 * 所以这里盯的是：**事实有没有被完整、无损地取出来**。
 */

/** 造一个带 errno code 的错误（Node 的 http 层就是这样抛的） */
function errnoError(message: string, code: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

describe("toErrorFacts 提取事实", () => {
  it("errno code 单独取出来（比文本稳定）", () => {
    const f = toErrorFacts(errnoError("getaddrinfo ENOTFOUND news.example.com", "ENOTFOUND"))
    expect(f.errorCode).toBe("ENOTFOUND")
    // 原文要留着：这是唯一能看出具体是哪个域名解析失败的证据
    expect(f.errorMessage).toContain("news.example.com")
    expect(f.errorName).toBe("Error")
  })

  it("HTTP 状态码单独取出来（403 与 404 的处置相反，前端不该从文本里猜）", () => {
    const f = toErrorFacts(new HttpStatusError(403, {}))
    expect(f.errorStatus).toBe(403)
    expect(f.errorName).toBe("HttpStatusError")
  })

  it("解析失败保留异常类名（前端据此判「返回的不是订阅源」）", () => {
    const f = toErrorFacts(new FeedParseError("Unrecognized feed format"))
    expect(f.errorName).toBe("FeedParseError")
    expect(f.errorMessage).toContain("Unrecognized feed format")
  })

  it("SSRF 闸门的 ESSRFBLOCKED 要能认出来（不能说成通用网络问题）", () => {
    const f = toErrorFacts(errnoError("拒绝访问内网/保留地址: 127.0.0.1", "ESSRFBLOCKED"))
    expect(f.errorCode).toBe("ESSRFBLOCKED")
  })

  it("**原文不被加工**：不做任何翻译或包装", () => {
    const f = toErrorFacts(new HttpStatusError(502, {}))
    // 只该是异常自己的 message，不能变成「源站自己出错了」这种 UI 文案
    expect(f.errorMessage).toBe("HTTP 502")
  })

  it("人机验证页标记取自响应头 cf-mitigated（与普通 403 区分开）", () => {
    // 实测 cn.technode.com 的响应：403 + cf-mitigated: challenge + text/html。
    // 不把这个头带出来，前端只能看到"403"，而去建议用户"确认是否需要登录"——方向是错的。
    const f = toErrorFacts(new HttpStatusError(403, { "cf-mitigated": "challenge" }))
    expect(f.errorChallenge).toBe("challenge")
    expect(f.errorStatus).toBe(403)
  })

  it("没有 cf-mitigated 时不留这个字段（普通 403 不能被当成验证页）", () => {
    const f = toErrorFacts(new HttpStatusError(403, {}))
    expect(f.errorChallenge).toBeUndefined()
    expect(f.errorStatus).toBe(403)
  })

  it("cf-mitigated 是数组时取第一个（Node 的响应头形态）", () => {
    const f = toErrorFacts(new HttpStatusError(503, { "cf-mitigated": ["challenge", "other"] }))
    expect(f.errorChallenge).toBe("challenge")
  })

  it("拿不到的信息不硬编（缺失字段就是 undefined，不是空串或占位符）", () => {
    const f = toErrorFacts(new Error("某种失败"))
    expect(f.errorStatus).toBeUndefined()
    expect(f.errorCode).toBeUndefined()
  })

  it("AggregateError 摊开所有子项（happy-eyeballs 多 IP 全失败时就是这个形态）", () => {
    const agg = new AggregateError([
      errnoError("connect ECONNREFUSED 1.1.1.1", "ECONNREFUSED"),
      errnoError("connect ETIMEDOUT 2.2.2.2", "ETIMEDOUT")
    ], "all failed")
    const f = toErrorFacts(agg)
    expect(f.errorMessage).toContain("1.1.1.1")
    expect(f.errorMessage).toContain("2.2.2.2")
    expect(f.errorMessage).toContain("ECONNREFUSED")
    // 摊开后能拿到任一子项的 code（首层 AggregateError 自己没有 code）
    expect(f.errorCode).toBe("ECONNREFUSED")
  })
})

describe("describeFetchError 的文本压缩", () => {
  it("折叠换行：写进 CouchDB 文档的值不该是一段多行文本", () => {
    expect(describeFetchError(new Error("第一行\n\n第二行"))).toBe("第一行 第二行")
  })

  it("超长文本被截断（用户看不过来，列表行也不该被撑爆）", () => {
    const text = describeFetchError(new Error("x".repeat(2000)))
    expect(text.length).toBeLessThanOrEqual(500)
    expect(text.endsWith("…")).toBe(true)
  })

  it("空 message 的 Error 也给出可读文本（不是空串）", () => {
    expect(describeFetchError(new Error(""))).toBe("未知错误")
  })
})

describe("appendErrorHistory 错误历史", () => {
  const T = (n: number) => `2026-05-01T10:0${n}:00.000Z`

  it("第一次失败就成为历史第一条（count=1，起点终点同刻）", () => {
    const h = appendErrorHistory(undefined, { errorMessage: "HTTP 502" }, T(1))
    expect(h).toHaveLength(1)
    expect(h[0]).toMatchObject({ errorMessage: "HTTP 502", at: T(1), lastAt: T(1), count: 1 })
  })

  it("连续同样的错误合并成一条（不刷屏，靠 count 表达次数）", () => {
    let h = appendErrorHistory(undefined, { errorMessage: "HTTP 502" }, T(1))
    h = appendErrorHistory(h, { errorMessage: "HTTP 502" }, T(2))
    h = appendErrorHistory(h, { errorMessage: "HTTP 502" }, T(3))

    // 一个源连续 60 次 502 时，历史不该是 60 条一模一样的记录
    expect(h).toHaveLength(1)
    expect(h[0]!.count).toBe(3)
    // 起点保留第一次的时刻，终点跟到最近一次
    expect(h[0]!.at).toBe(T(1))
    expect(h[0]!.lastAt).toBe(T(3))
  })

  it("错误变形时新增一条 —— 这正是历史存在的理由", () => {
    let h = appendErrorHistory(undefined, { errorMessage: "HTTP 502", errorStatus: 502 }, T(1))
    h = appendErrorHistory(h, { errorMessage: "connect ETIMEDOUT", errorCode: "ETIMEDOUT" }, T(2))

    expect(h).toHaveLength(2)
    expect(h[0]!.errorMessage).toBe("HTTP 502")
    expect(h[1]!.errorMessage).toBe("connect ETIMEDOUT")
  })

  it("A → B → A 时末尾的 A 是新的一条（不是并进最早的 A）", () => {
    let h = appendErrorHistory(undefined, { errorMessage: "A" }, T(1))
    h = appendErrorHistory(h, { errorMessage: "B" }, T(2))
    h = appendErrorHistory(h, { errorMessage: "A" }, T(3))

    // 「又变回来了」本身是信息：可能两个问题在交替出现
    expect(h).toHaveLength(3)
    expect(h.map(i => i.errorMessage)).toEqual(["A", "B", "A"])
    expect(h[2]!.count).toBe(1)
  })

  it("只保留最近 5 种，丢最老的（文档不能无限长）", () => {
    let h: ReturnType<typeof appendErrorHistory> = []
    for (let i = 1; i <= 8; i++) h = appendErrorHistory(h, { errorMessage: `E${i}` }, T(i))

    expect(h).toHaveLength(MAX_ERROR_HISTORY)
    // 留下的是最新的 5 种
    expect(h.map(i => i.errorMessage)).toEqual(["E4", "E5", "E6", "E7", "E8"])
  })

  it("结构化事实跟着条目一起存（前端要靠它分类）", () => {
    const h = appendErrorHistory(undefined, {
      errorMessage: "HTTP 403",
      errorStatus: 403,
      errorName: "HttpStatusError"
    }, T(1))
    expect(h[0]).toMatchObject({ errorStatus: 403, errorName: "HttpStatusError" })
  })

  it("不会改动传入的旧数组（避免共享引用被就地改）", () => {
    const prev = [{ errorMessage: "A", at: T(1), lastAt: T(1), count: 1 }]
    const next = appendErrorHistory(prev, { errorMessage: "A" }, T(2))
    expect(prev[0]!.count).toBe(1)
    expect(next[0]!.count).toBe(2)
    expect(next).not.toBe(prev)
  })

  it("null / undefined 历史按空处理（老数据没有这个字段）", () => {
    expect(appendErrorHistory(null, { errorMessage: "A" }, T(1))).toHaveLength(1)
  })
})

describe("历史条目的字段名与前端契约一致", () => {
  /**
   * 回归：历史条目曾用 `message` / `status` / `name`，
   * 而前端 `FetchErrorHistoryItem` 读的是 `errorMessage` / `errorStatus` / `errorName`
   * （它继承自 `FetchErrorFacts`，那是订阅列表接口的字段命名）。
   *
   * 结果：界面显示「（这次失败没有留下原文）」，而库里其实有完整的错误 ——
   * 一个纯字段名不匹配的 bug，前后端各自的测试都不会发现（都只测自己那一侧）。
   *
   * 这条用例把「写进 CouchDB 的形状」钉死成前端的读法。
   */
  it("appendErrorHistory 产出的键名是 errorMessage/errorStatus/errorCode/errorName", () => {
    const h = appendErrorHistory(undefined, {
      errorMessage: "HTTP 403",
      errorStatus: 403,
      errorCode: "ECONNRESET",
      errorName: "HttpStatusError"
    }, "2026-05-01T10:00:00.000Z")

    const item = h[0] as unknown as Record<string, unknown>
    expect(item.errorMessage).toBe("HTTP 403")
    expect(item.errorStatus).toBe(403)
    expect(item.errorCode).toBe("ECONNRESET")
    expect(item.errorName).toBe("HttpStatusError")
    // 旧的裸键名不该残留（否则前端又会读到 undefined）
    expect(item.message).toBeUndefined()
    expect(item.status).toBeUndefined()
    expect(item.name).toBeUndefined()
  })

  it("合并同一条错误时也保持同样的键名", () => {
    let h = appendErrorHistory(undefined, { errorMessage: "HTTP 502", errorStatus: 502 }, "T1")
    h = appendErrorHistory(h, { errorMessage: "HTTP 502", errorStatus: 502 }, "T2")

    const item = h[0] as unknown as Record<string, unknown>
    expect(item.errorMessage).toBe("HTTP 502")
    expect(item.errorStatus).toBe(502)
    expect(item.count).toBe(2)
  })
})

describe("appendErrorHistory 兼容旧键名的存量条目", () => {
  /**
   * 回归：早期写进库的历史条目用裸键名（message/status/name）。
   * 写端若不认出来，同一条错误会被判成「新增」，历史里就冒出重复项 ——
   * 实测在真库里看到过 `HTTP 502` 连着两条一模一样、各 ×1。
   */
  it("旧条目与新事实是同一错误时合并，而不是新增重复项", () => {
    const legacy = [{
      message: "HTTP 502", status: 502, name: "HttpStatusError",
      at: "2026-12-01T00:58:48.459Z", lastAt: "2026-12-01T01:03:15.539Z", count: 2
    }] as never

    const h = appendErrorHistory(legacy, { errorMessage: "HTTP 502", errorStatus: 502 }, "T9")

    expect(h).toHaveLength(1)
    expect(h[0]!.errorMessage).toBe("HTTP 502")
    expect(h[0]!.count).toBe(3)
    // 起点保留最早的，终点更新到这一次
    expect(h[0]!.at).toBe("2026-12-01T00:58:48.459Z")
    expect(h[0]!.lastAt).toBe("T9")
  })

  it("旧条目里不同的错误仍然各自保留", () => {
    const legacy = [
      { message: "HTTP 502", status: 502, at: "T1", lastAt: "T1", count: 5 },
      { message: "connect ETIMEDOUT", code: "ETIMEDOUT", at: "T2", lastAt: "T2", count: 1 }
    ] as never

    const h = appendErrorHistory(legacy, { errorMessage: "HTTP 403", errorStatus: 403 }, "T3")

    expect(h.map(i => i.errorMessage)).toEqual(["HTTP 502", "connect ETIMEDOUT", "HTTP 403"])
    // 规范化之后结构化字段也要在（前端靠它分类）
    expect(h[0]!.errorStatus).toBe(502)
    expect(h[1]!.errorCode).toBe("ETIMEDOUT")
  })
})

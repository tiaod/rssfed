import { describe, expect, it } from 'vitest'
import { classifyFetchError, describeErrorHistory, fetchErrorAdvice } from '~/utils/fetchErrorHint'
import type { FetchErrorFacts } from '~/types/rss'

/**
 * 抓取失败 → 「这是什么 + 该怎么办」。
 *
 * ## 为什么分类在前端（这段测试守的就是这个设计）
 *
 * 服务端只下发事实：原始错误文本、HTTP 状态码、errno code、异常类名。
 * 翻译与建议全在这里做。这个分工的价值在于**兜底**：
 * 服务端一旦自己翻译，遇到它没覆盖的异常就只能写「详见下方」，
 * 而下方那句同样是被加工过的 —— 真正的原文反而丢了。
 *
 * 所以下面除了「各类错误给什么建议」，还有一组专门钉住
 * **认不出的错误不会丢信息**。
 */

describe('classifyFetchError 按结构化事实分类', () => {
  it('异常类名优先于文本（FeedParseError 就是解析失败）', () => {
    expect(classifyFetchError({ errorName: 'FeedParseError', errorMessage: 'whatever' })).toBe('parse')
  })

  it('errno code 比文本可靠', () => {
    expect(classifyFetchError({ errorCode: 'ENOTFOUND', errorMessage: '随便什么文案' })).toBe('dns')
    expect(classifyFetchError({ errorCode: 'ETIMEDOUT', errorMessage: '随便什么文案' })).toBe('network')
    expect(classifyFetchError({ errorCode: 'ECONNREFUSED', errorMessage: '' })).toBe('network')
  })

  it('HTTP 状态码 → http（哪怕没有文案）', () => {
    expect(classifyFetchError({ errorStatus: 403 })).toBe('http')
    expect(classifyFetchError({ errorStatus: 502 })).toBe('http')
  })

  it('SSRF 闸门不能被当成普通网络问题', () => {
    expect(classifyFetchError({ errorCode: 'ESSRFBLOCKED', errorMessage: '拒绝访问内网/保留地址' })).toBe('blocked')
  })

  it('只有文本的老记录也能认出来（升级前存的数据没有 code/name）', () => {
    expect(classifyFetchError({ errorMessage: 'getaddrinfo ENOTFOUND x.com' })).toBe('dns')
    expect(classifyFetchError({ errorMessage: 'socket hang up' })).toBe('network')
    // 老服务端写过「HTTP 404：…」这种句子
    expect(classifyFetchError({ errorMessage: 'HTTP 404：源站说这个地址不存在' })).toBe('http')
  })

  it('认不出就是 unknown（不瞎猜成某类）', () => {
    expect(classifyFetchError({ errorMessage: '某种没见过的新错误' })).toBe('unknown')
    expect(classifyFetchError({})).toBe('unknown')
  })
})

describe('各类错误给的建议', () => {
  it('HTTP 403：说清「换地址没用」，且不推改地址', () => {
    const a = fetchErrorAdvice({ errorStatus: 403 })
    expect(a.title).toContain('403')
    expect(a.action).toContain('换地址')
    expect(a.actionable).toBe(false)
  })

  it('HTTP 404：引导去改地址，且标成结构性（不会自愈）', () => {
    const a = fetchErrorAdvice({ errorStatus: 404, errorStreak: 2 })
    expect(a.title).toContain('404')
    expect(a.actionable).toBe(true)
    expect(a.structural).toBe(true)
    // 只失败 2 次也不能说「下一轮会恢复」
    expect(a.action).not.toContain('不用处理')
  })

  it('HTTP 429：让等着，别反复点', () => {
    const a = fetchErrorAdvice({ errorStatus: 429 })
    expect(a.actionable).toBe(false)
    expect(a.action).toMatch(/等|退避/)
  })

  it('HTTP 5xx：归因给对方服务器', () => {
    const a = fetchErrorAdvice({ errorStatus: 503 })
    expect(a.title).toContain('源站')
    expect(a.actionable).toBe(false)
  })

  it('网络不通提到代理配置（服务器的 RSS_FETCH_PROXY）', () => {
    expect(fetchErrorAdvice({ errorCode: 'ETIMEDOUT', errorStreak: 9 }).action).toContain('RSS_FETCH_PROXY')
  })

  it('DNS 问题指向「检查域名拼写」', () => {
    const a = fetchErrorAdvice({ errorCode: 'ENOTFOUND' })
    expect(a.title).toContain('域名')
  })

  it('解析失败要用户自己去看那个地址返回了什么', () => {
    const a = fetchErrorAdvice({ errorName: 'FeedParseError' })
    expect(a.title).toContain('不是订阅源')
    expect(a.action).toMatch(/浏览器|登录页|维护页/)
  })
})

describe('人机验证页不能被当成普通 403', () => {
  /**
   * 事实层面两者都是「403」，处置却相反：
   *   - 普通 403：被拉黑 / 要登录 —— 还能试换地址、调代理；
   *   - 挑战页：源站要一个能跑 JS 的浏览器 —— 服务端结构上做不到，重试只会撞同一张 HTML。
   *
   * 若走成普通 403 的分支，界面会把用户推向"去确认是否需要登录"，方向完全错。
   * 实测来源：`https://cn.technode.com/feed`（Cloudflare，`cf-mitigated: challenge`）。
   */
  it('有 errorChallenge 时归为 challenge，而不是 http', () => {
    expect(classifyFetchError({ errorStatus: 403, errorChallenge: 'challenge' })).toBe('challenge')
    // 没有这个事实时仍然是普通 403（别把普通拒绝也当成验证页）
    expect(classifyFetchError({ errorStatus: 403 })).toBe('http')
  })

  it('说清「重试/换地址/换代理都没用」，并指出真正的出路', () => {
    const a = fetchErrorAdvice({ errorStatus: 403, errorChallenge: 'challenge' })
    expect(a.kind).toBe('challenge')
    expect(a.title).toContain('人机验证')
    expect(a.action).toMatch(/重试|代理/)
    // 唯一可行方向：换一个不设验证的源（例如镜像）
    expect(a.action).toMatch(/镜像|RSSHub/)
  })

  it('结构性失败：不套「下一轮会自己恢复」那句话', () => {
    const a = fetchErrorAdvice({ errorStatus: 403, errorChallenge: 'challenge', errorStreak: 2 })
    expect(a.action).not.toContain('不用处理')
    expect(a.structural).toBe(true)
  })

  it('挑战页不会出现「确认是否需要登录」这种误导（那是普通 403 的建议）', () => {
    const a = fetchErrorAdvice({ errorStatus: 403, errorChallenge: 'challenge' })
    expect(a.action).not.toContain('需要登录')
  })

  it('历史列表里也用挑战页的标题，而不是「源站拒绝访问」', () => {
    const entries = describeErrorHistory([
      {
        errorMessage: 'HTTP 403',
        errorStatus: 403,
        errorChallenge: 'challenge',
        count: 5,
        at: '2026-12-01T00:00:00.000Z',
        lastAt: '2026-12-02T00:00:00.000Z'
      }
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]!.kind).toBe('challenge')
    expect(entries[0]!.title).toContain('人机验证')
    // 原文仍然原样保留（扫读看标题，核对看原文）
    expect(entries[0]!.raw).toBe('HTTP 403')
  })
})

describe('未知错误不丢信息', () => {
  it('标题是「抓取失败」，但明确指向下方原文', () => {
    const a = fetchErrorAdvice({ errorMessage: '某种没见过的新错误' })
    expect(a.title).toBe('抓取失败')
    expect(a.kind).toBe('unknown')
    // 原文由卡片默认展开显示，所以这句「见下方」确实有东西可看
    expect(a.action).toContain('原始错误')
  })

  it('建议里不编造原因（认不出就是认不出）', () => {
    const a = fetchErrorAdvice({ errorMessage: 'ECC_SOMETHING_NEW' })
    // 不该冒出「网络不通」「地址不存在」这类它并不知道的猜测
    expect(a.action).not.toContain('网络不通')
    expect(a.action).not.toContain('地址不存在')
  })

  it('连原文都没有（老记录）时如实说明，并给出可做的动作', () => {
    const a = fetchErrorAdvice({ errorStreak: 12, lastErrorAt: '2026-01-01T00:00:00.000Z' })
    expect(a.title).toBe('抓取失败')
    // 不能让它指向一片空白的「原始错误」
    expect(a.action).toContain('没有留下具体原因')
    expect(a.actionable).toBe(true)
  })
})

describe('偶发与持续的区别', () => {
  it('偶发几次（< 5）明确告诉用户不用处理', () => {
    const a = fetchErrorAdvice({ errorCode: 'ETIMEDOUT', errorStreak: 2 })
    expect(a.action).toContain('自动重试')
    expect(a.action).toContain('不用处理')
  })

  it('连续多次后回到真正的建议', () => {
    const a = fetchErrorAdvice({ errorCode: 'ETIMEDOUT', errorStreak: 60 })
    expect(a.action).not.toContain('不用处理')
    expect(a.action).toContain('RSS_FETCH_PROXY')
  })

  it('结构性失败即使只失败 2 次也不说「会自动恢复」', () => {
    const a = fetchErrorAdvice({ errorStatus: 404, errorStreak: 2 })
    expect(a.action).not.toContain('不用处理')
  })
})

describe('自动停止优先于一切', () => {
  it('被系统停掉时引用服务端给的停止原因', () => {
    const a = fetchErrorAdvice({
      errorStoppedReason: '连续 3 次无法解析成订阅源',
      errorName: 'FeedParseError',
      errorStreak: 11
    })
    expect(a.title).toBe('已自动停止抓取')
    // 停止原因原样带出来：它是「为什么不再试」的直接答案
    expect(a.action).toContain('连续 3 次无法解析成订阅源')
    expect(a.action).toContain('重试抓取')
  })

  it('停止状态下绝不说「下一轮会恢复」——它已经不会再重试了', () => {
    const a = fetchErrorAdvice({ errorStoppedReason: '连续 3 次失败', errorCode: 'ETIMEDOUT' })
    expect(a.action).not.toContain('自动重试')
    expect(a.action).not.toContain('不用处理')
  })

  it('也可以显式传 stopped（不必依赖字段）', () => {
    expect(fetchErrorAdvice({}, { stopped: true }).title).toBe('已自动停止抓取')
  })
})

describe('原文完整性', () => {
  it('给建议时不改写、不吞掉原始错误（那是唯一的证据）', () => {
    const facts: FetchErrorFacts = {
      errorMessage: 'getaddrinfo ENOTFOUND news.example.com',
      errorCode: 'ENOTFOUND'
    }
    const a = fetchErrorAdvice(facts)
    // 建议是额外一层，不该顶替原文 —— 原文由卡片单独渲染
    expect(facts.errorMessage).toBe('getaddrinfo ENOTFOUND news.example.com')
    expect(a.title).toContain('域名')
  })
})

describe('describeErrorHistory 错误历史', () => {
  it('每一条都带上分类与原文（概括不能替代证据）', () => {
    const out = describeErrorHistory([
      { errorMessage: 'HTTP 502', errorStatus: 502, at: 'a', lastAt: 'b', count: 58 },
      { errorMessage: 'connect ETIMEDOUT', errorCode: 'ETIMEDOUT', at: 'c', lastAt: 'd', count: 4 }
    ])

    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ kind: 'http', title: '源站自己出错了（HTTP 502）', raw: 'HTTP 502', count: 58 })
    expect(out[1]!.kind).toBe('network')
    // 原文必须留着：分类标题是概述，原文才是证据
    expect(out[1]!.raw).toBe('connect ETIMEDOUT')
  })

  it('认不出的错误拿原文开头当标题（不能显示成一句空概括）', () => {
    const out = describeErrorHistory([
      { errorMessage: 'SomethingNew: nobody classified this', at: 'a', lastAt: 'a', count: 1 }
    ])
    expect(out[0]!.kind).toBe('unknown')
    expect(out[0]!.title).toContain('SomethingNew')
    // 认不出时 title 与 raw 相同，模板据此避免重复渲染
    expect(out[0]!.title).toBe(out[0]!.raw)
  })

  it('超长原文当标题时被截断（不撑破列表行）', () => {
    const long = `X:${'y'.repeat(200)}`
    const out = describeErrorHistory([{ errorMessage: long, at: 'a', lastAt: 'a', count: 1 }])
    expect(out[0]!.title.length).toBeLessThanOrEqual(80)
    expect(out[0]!.title.endsWith('…')).toBe(true)
    // 但 raw 保持完整
    expect(out[0]!.raw).toBe(long)
  })

  it('保持服务端给的顺序（旧 → 新，最新的在最后）', () => {
    const out = describeErrorHistory([
      { errorMessage: 'A', at: '1', lastAt: '1', count: 1 },
      { errorMessage: 'B', at: '2', lastAt: '2', count: 1 },
      { errorMessage: 'C', at: '3', lastAt: '3', count: 1 }
    ])
    expect(out.map(i => i.raw)).toEqual(['A', 'B', 'C'])
  })

  it('空 / 缺失历史返回空数组（不报错）', () => {
    expect(describeErrorHistory(undefined)).toEqual([])
    expect(describeErrorHistory(null)).toEqual([])
    expect(describeErrorHistory([])).toEqual([])
  })

  it('缺 count 时按 1 处理（老数据）', () => {
    const out = describeErrorHistory([{ errorMessage: 'HTTP 500', errorStatus: 500, at: 'a', lastAt: 'a' }])
    expect(out[0]!.count).toBe(1)
  })
})

describe('describeErrorHistory 兼容旧键名', () => {
  /**
   * 回归：历史条目曾用裸键名（message/status/name），后来统一成 errorMessage/…
   * 已经落库的旧条目不会自己重写 —— 尤其「被自动停止抓取」的源可能永远不再失败一次。
   *
   * 曾经的 bug 表现：界面显示「（这次失败没有留下原文）」，而库里明明有完整的错误。
   */
  it('旧键名（message/status/name）也能正确读出原文与分类', () => {
    const out = describeErrorHistory([
      // 模拟早期写入的数据形状
      { message: 'HTTP 502', status: 502, name: 'HttpStatusError', at: 'a', lastAt: 'b', count: 2 } as never
    ])

    expect(out).toHaveLength(1)
    expect(out[0]!.raw).toBe('HTTP 502')
    expect(out[0]!.kind).toBe('http')
    expect(out[0]!.title).toContain('502')
    expect(out[0]!.count).toBe(2)
  })

  it('旧键名里的 errno code 也能认出来', () => {
    const out = describeErrorHistory([
      { message: 'connect ETIMEDOUT', code: 'ETIMEDOUT', at: 'a', lastAt: 'a', count: 1 } as never
    ])
    expect(out[0]!.kind).toBe('network')
    expect(out[0]!.raw).toBe('connect ETIMEDOUT')
  })

  it('新旧键名混在同一个数组里都能读（迁移期间的正常形态）', () => {
    const out = describeErrorHistory([
      { message: 'HTTP 502', status: 502, at: 'a', lastAt: 'a', count: 58 } as never,
      { errorMessage: 'connect ETIMEDOUT', errorCode: 'ETIMEDOUT', at: 'b', lastAt: 'b', count: 4 }
    ])
    expect(out.map(i => i.raw)).toEqual(['HTTP 502', 'connect ETIMEDOUT'])
    expect(out[0]!.kind).toBe('http')
    expect(out[1]!.kind).toBe('network')
  })

  it('真的没有原文时才显示兜底文案（不能把旧键名的数据误判成空）', () => {
    const out = describeErrorHistory([{ at: 'a', lastAt: 'a', count: 1 }])
    expect(out[0]!.raw).toBe('（这条历史没有留下原文）')
  })
})

describe('describeErrorHistory 折叠相邻重复项', () => {
  /**
   * 回归：旧键名条目与新键名条目并排时，界面会显示两行一模一样的错误
   * （实测见过 `HTTP 502 ×2` 紧跟 `HTTP 502 ×3`）。
   *
   * 根因是历史只追加、而规范化只能管之后写入的数据。读端也必须折叠，
   * 否则已有的坏数据永远显示成两行。
   */
  it('相邻的同一条错误合并成一条，次数相加', () => {
    const out = describeErrorHistory([
      { message: 'HTTP 502', status: 502, at: '2026-12-01T00:58:46.000Z', lastAt: '2026-12-01T01:04:00.000Z', count: 2 } as never,
      { errorMessage: 'HTTP 502', errorStatus: 502, at: '2026-12-01T01:06:58.000Z', lastAt: '2026-12-01T01:07:55.000Z', count: 3 }
    ])

    expect(out).toHaveLength(1)
    expect(out[0]!.count).toBe(5)
    // 区间要接上：起点取早的、终点取晚的
    expect(out[0]!.at).toBe('2026-12-01T00:58:46.000Z')
    expect(out[0]!.lastAt).toBe('2026-12-01T01:07:55.000Z')
  })

  it('不相邻的重复**不**合并（A → B → A 里两个 A 各自有意义）', () => {
    const out = describeErrorHistory([
      { errorMessage: 'A', at: '1', lastAt: '1', count: 1 },
      { errorMessage: 'B', at: '2', lastAt: '2', count: 1 },
      { errorMessage: 'A', at: '3', lastAt: '3', count: 1 }
    ])
    expect(out.map(i => i.raw)).toEqual(['A', 'B', 'A'])
  })

  it('真正不同的错误不受影响', () => {
    const out = describeErrorHistory([
      { errorMessage: 'HTTP 502', errorStatus: 502, at: '1', lastAt: '1', count: 58 },
      { errorMessage: 'connect ETIMEDOUT', errorCode: 'ETIMEDOUT', at: '2', lastAt: '2', count: 4 }
    ])
    expect(out).toHaveLength(2)
    expect(out[0]!.count).toBe(58)
    expect(out[1]!.count).toBe(4)
  })
})

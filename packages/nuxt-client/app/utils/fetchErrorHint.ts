/**
 * 抓取失败 → 「这是什么 + 该怎么办」。
 *
 * ## 为什么分类在前端
 *
 * 服务端只下发**事实**（原始错误文本、HTTP 状态码、errno code、异常类名），
 * 分类与措辞全在这里。这个分工不是随意的：
 *
 *   - 翻译文案是 UI 决策（口吻、长度、要不要提代理配置），改一句不该要发后端；
 *   - 最关键的是**兜底**：服务端一旦自己翻译，遇到它没覆盖的异常就只能写
 *     「抓取失败，详见下方」，而下方那句同样是被加工过的 —— 真正的原文反而丢了。
 *     前端来翻译时，认不出的错误至少还能把原文一字不改地摆出来。
 *
 * ## 判据的优先级
 *
 * 结构化事实（`status` / `code` / `name`）优先于对文本的正则匹配。后者只是兜底：
 * 文案会随 Node 版本与源站措辞漂移，但 `ETIMEDOUT`、`HTTP 403` 这些是稳定的。
 */

import type { FetchErrorFacts } from '~/types/rss'

/** 失败分类。`unknown` 是兜底：认不出时就照原样显示原文 */
export type FetchErrorKind
  /** 域名解析不出来：地址写错、域名过期、DNS 问题 */
  = | 'dns'
  /** 连不上 / 超时 / 连接被重置：被墙、站点挂了、代理配置不对 */
    | 'network'
  /** 源站返回 4xx/5xx（具体含义看 status） */
    | 'http'
  /** 源站返回人机验证/挑战页（Cloudflare 等）：要一个能跑 JS 的浏览器，服务端拿不到正文 */
    | 'challenge'
  /** 目标地址是内网/保留地址，被 SSRF 闸门拦下 */
    | 'blocked'
  /** 响应体不是 RSS/Atom/JSON Feed（登录页、维护页、WAF 挑战页） */
    | 'parse'
  /** 响应体超过上限 */
    | 'too-large'
  /** 认不出 —— 原文照原样显示，不做任何改写 */
    | 'unknown'

/**
 * 分类：从事实推导类别。
 *
 * 顺序有意为之：
 *   1. 先看**可判别的结构化事实**（异常类名、errno code）—— 最准确；
 *   2. 再看 HTTP 状态 —— 源站明确答复过，比 errno 更贴近「用户该做什么」；
 *   3. 最后才匹配文本 —— 兜底，因为文案会漂移。
 */
export function classifyFetchError(facts: FetchErrorFacts): FetchErrorKind {
  const code = facts.errorCode
  const text = facts.errorMessage ?? ''

  // ① 异常类名：解析失败是可判别的，比任何文本匹配都可靠
  if (facts.errorName === 'FeedParseError') return 'parse'

  // ② SSRF 闸门：不能笼统说成"网络不可达"——它是**我们**主动拒绝的
  if (code === 'ESSRFBLOCKED' || /拒绝访问内网|拒绝连接内网|非法 URL|只支持 http/i.test(text)) {
    return 'blocked'
  }

  // ③ 人机验证页：**排在 HTTP 状态之前**。它通常也是 403，但处置和普通 403 相反 ——
  //    走 ④ 就会告诉用户"换地址通常没用、去确认是否要登录"，而真正的原因是
  //    "对方要浏览器跑 JS 验人"。这类事实由服务端从响应头 cf-mitigated 取下来。
  if (facts.errorChallenge) return 'challenge'

  // ④ HTTP 状态：源站答复过，分类最确定
  if (typeof facts.errorStatus === 'number' && facts.errorStatus >= 400) {
    return 'http'
  }

  // ⑤ 响应体超限 / 解压失败
  if (/响应体超过上限/.test(text)) return 'too-large'

  // ⑥ 解析失败形态的文案（有些路径把解析错误包成了普通 Error，name 不是 FeedParseError）
  if (/Unrecognized feed format|Invalid feed format|Unsupported feed format/i.test(text)) {
    return 'parse'
  }

  // ⑦ errno code
  if (code === 'ENOTFOUND') return 'dns'
  if (
    code && [
      'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH',
      'EHOSTUNREACH', 'EPIPE', 'EAI_AGAIN', 'ECONNABORTED'
    ].includes(code)
  ) {
    return 'network'
  }

  // ⑧ 文本兜底（老记录没有 code/name，只有一句 message）
  if (/ENOTFOUND|getaddrinfo/i.test(text)) return 'dns'
  if (/timeout|timed out|socket hang up|network socket disconnected|EAI_AGAIN/i.test(text)) {
    return 'network'
  }
  // 老服务端写过「HTTP 404」这类文本；抠一个状态码出来
  const legacyStatus = text.match(/HTTP\s+(\d{3})/i)
  if (legacyStatus) return 'http'

  return 'unknown'
}

export interface FetchErrorAdvice {
  kind: FetchErrorKind
  /** 摘要标题：一句话说清是什么问题。unknown 时是「抓取失败」 */
  title: string
  /** 该怎么办 */
  action: string
  /**
   * 是否存在**用户自己能做的修复动作**（改地址、改配置）。
   *
   * false 时（403 被站点拒绝、429 被限流、5xx 源站崩了）界面不该推「编辑地址」——
   * 那不是能靠改地址解决的事。「重试」仍然保留：它是「过一会儿再看看好了没」的唯一手段。
   */
  actionable: boolean
  /**
   * 结构性失败：重试多半不会让它变好（404 / 403 / 不是订阅源）。
   *
   * 与 `actionable` 不是一回事：404 要用户动手改地址（actionable=true），
   * 但绝不能说「下一轮会自动恢复」——那会让用户白等。网络抖动则相反。
   */
  structural: boolean
}

/** 连续失败到这个次数以上，就是「这条路根本不通」而不是「偶发抖动」 */
const PERSISTENT_STREAK = 5

/** 从文本里抠一个 HTTP 状态码（老记录只有一句 message） */
function legacyStatus(facts: FetchErrorFacts): number | undefined {
  if (typeof facts.errorStatus === 'number') return facts.errorStatus
  const m = facts.errorMessage?.match(/HTTP\s+(\d{3})/i)
  return m ? Number(m[1]) : undefined
}

function httpAdvice(status: number | undefined): FetchErrorAdvice {
  if (status === 401 || status === 403) {
    return {
      kind: 'http',
      title: `源站拒绝访问（HTTP ${status}）`,
      action: '站点拒绝了这个请求，常见原因是需要登录、按 UA 拦爬虫、或对服务器 IP 做了限制。换地址通常没用；可以先用浏览器确认该 feed 地址是否需要登录。',
      actionable: false,
      structural: true
    }
  }
  if (status === 404) {
    return {
      kind: 'http',
      title: '地址不存在（HTTP 404）',
      action: '站点说这个地址没有内容，多半是 feed 搬家了。请在站点上找到新的订阅地址，用「编辑」改掉它。',
      actionable: true,
      structural: true
    }
  }
  if (status === 410) {
    return {
      kind: 'http',
      title: '订阅源已永久下线（HTTP 410）',
      action: '站点明确表示这个源不会再更新了，只能取消订阅或换一个替代源。',
      actionable: true,
      structural: true
    }
  }
  if (status === 429) {
    return {
      kind: 'http',
      title: '被源站限流（HTTP 429）',
      action: '请求太频繁，站点要求稍后再来。抓取已按源站要求的间隔自动退避，等着就行，不用反复点重试。',
      actionable: false,
      structural: false
    }
  }
  if (status === 451) {
    return {
      kind: 'http',
      title: '源站因法律原因不可访问（HTTP 451）',
      action: '这是站点按地区限制的结果，换地址或改代理都可能无效。',
      actionable: false,
      structural: true
    }
  }
  if (typeof status === 'number' && status >= 500) {
    return {
      kind: 'http',
      title: `源站自己出错了（HTTP ${status}）`,
      action: '问题在对方服务器，不在我们这边。通常它自己会恢复，等下一轮抓取即可。',
      actionable: false,
      structural: false
    }
  }
  return {
    kind: 'http',
    title: `源站返回错误状态${status ? `（HTTP ${status}）` : ''}`,
    action: '具体原因见下方的原始错误。',
    actionable: true,
    structural: false
  }
}

/**
 * 未知错误：**保持朴素**，不加判断，只说「看下方原文」。
 *
 * 这里刻意不编一句「可能是网络问题」之类的猜测 —— 没认出来就是没认出来，
 * 让用户（或来报障的人）直接读原始错误，比一句错的猜测有用得多。
 * 原文由卡片默认展开显示，所以「见下方」确实有东西可看。
 */
function unknownAdvice(facts: FetchErrorFacts): FetchErrorAdvice {
  // 老记录（升级前服务端只存了时间与次数）连原文都没有：这时必须说清楚，
  // 否则「见下方原始错误」会指向一片空白。
  if (!facts.errorMessage) {
    return {
      kind: 'unknown',
      title: '抓取失败',
      action: '这次失败没有留下具体原因（可能是升级前的老记录）。下一轮抓取会重新记录，或者点「立即重试」让它现在就试一次。',
      actionable: true,
      structural: false
    }
  }
  return {
    kind: 'unknown',
    title: '抓取失败',
    action: '这个错误暂时没法自动归类，下方是服务端记录的原始错误，可据此判断问题所在。若反复出现，把它一并反馈会很有帮助。',
    actionable: true,
    structural: false
  }
}

const ADVICE: Record<Exclude<FetchErrorKind, 'http' | 'unknown' | 'challenge'>, Omit<FetchErrorAdvice, 'kind'>> = {
  'dns': {
    title: '域名解析不出来',
    action: '检查订阅地址里的域名有没有拼错；如果地址是复制来的，确认站点没有改域名。域名过期或 DNS 异常也会这样。',
    actionable: true,
    structural: true
  },
  'network': {
    title: '连不上目标站点',
    action: '站点可能挂了、被墙，或服务器到它之间的网络不通。若其它源正常，多半是这个站的问题；若很多源都这样，检查服务器的抓取代理（RSS_FETCH_PROXY）。',
    actionable: true,
    structural: false
  },
  'blocked': {
    title: '地址被安全策略拦下',
    action: '这个地址指向内网或保留网段，出于安全考虑不允许服务端去抓。请确认订阅地址确实是公网可访问的 RSS 源。',
    actionable: true,
    structural: true
  },
  'parse': {
    title: '返回的内容不是订阅源',
    action: '服务端拿到了响应，但它不是 RSS/Atom/JSON Feed —— 常见于站点改成了登录页、维护页，或加了云厂商的验证页。用浏览器打开这个地址看看显示的是什么。',
    actionable: true,
    structural: true
  },
  'too-large': {
    title: '响应体太大',
    action: '这个地址返回的内容超过了单次抓取的上限（多半不是订阅源，而是一个大文件或整站页面）。确认地址指向的是 feed 本身。',
    actionable: true,
    structural: true
  }
}

/**
 * 人机验证页（Cloudflare / Turnstile 之类）。
 *
 * 与普通 403 分开写，因为处置完全相反：普通 403 还能试着换地址、换代理、改 UA，
 * 而这一类的本质是**源站要一个能执行 JS 的浏览器来验人**。服务端抓取结构上做不到，
 * 重试一万次也只会拿到同一张挑战页 HTML —— 所以这里明确说"别改地址、也别指望代理"，
 * 并把"换用 RSSHub 之类的镜像源"作为唯一的出路摆出来。
 */
function challengeAdvice(facts: FetchErrorFacts): FetchErrorAdvice {
  const server = facts.errorChallenge && facts.errorChallenge !== 'challenge'
    ? `（对方标记：${facts.errorChallenge}）`
    : ''
  return {
    kind: 'challenge',
    title: '源站要求浏览器人机验证',
    action: `源站前面挡了一层人机验证（Cloudflare 之类）${server}，只对能执行脚本的浏览器放行。服务端抓取跑不了那套验证，所以重试、改地址、换代理都不会有用 —— 用浏览器能打开不代表抓取能打开。可行的做法是换一个不设验证的源（例如该站的 RSSHub 镜像路由），或直接用镜像站提供的订阅地址。`,
    actionable: true,
    structural: true
  }
}

/**
 * 按事实给建议。`stopped` 优先于一切。
 *
 * 为什么 stopped 最高优先级：被系统自动停止的源**不会再重试**，
 * 这时说「下一轮会恢复」是彻头彻尾的误导 —— 必须有人点一下重试。
 */
export function fetchErrorAdvice(
  facts: FetchErrorFacts,
  options: { stopped?: boolean } = {}
): FetchErrorAdvice {
  const stopped = options.stopped ?? Boolean(facts.errorStoppedReason)

  if (stopped) {
    return {
      kind: classifyFetchError(facts),
      title: '已自动停止抓取',
      // 停止原因由服务端给（它是「为什么不再试」的结论，不是抓取错误），原样引用
      action: `${facts.errorStoppedReason ? `${facts.errorStoppedReason}。` : ''}重试多次仍是同样的结果，系统先停下，避免一直白打外网。修好地址（或等源站恢复）后点「重试抓取」继续；已抓到的内容与已读状态都还在。`,
      actionable: true,
      structural: true
    }
  }

  const kind = classifyFetchError(facts)
  const base = kind === 'http'
    ? httpAdvice(legacyStatus(facts))
    : kind === 'challenge'
      ? challengeAdvice(facts)
      : kind === 'unknown'
        ? unknownAdvice(facts)
        : { kind, ...ADVICE[kind] }

  const streak = facts.errorStreak ?? 0
  // 偶发几次：不值得让用户动手。把「下一轮会自己再试」明说出来，
  // 否则用户看见红色错误就去改地址，反而把好好的订阅改坏。
  // 结构性失败（404 / 不是订阅源）不套这句 —— 它们不会自愈。
  if (streak > 0 && streak < PERSISTENT_STREAK && !base.structural) {
    return {
      ...base,
      action: `已连续失败 ${streak} 次，抓取会自动重试；多数情况下下一轮就会恢复，暂时不用处理。`
    }
  }

  return base
}

// ── 错误历史 ────────────────────────────────────────────────────────────────

/** 历史里某一条错误的展示形态（已分类、已本地化） */
export interface ErrorHistoryEntry {
  /** 这一条对应的错误种类（供图标 / 配色用） */
  kind: FetchErrorKind
  /** 一句话说清这是什么错：优先用分类标题，认不出就用原文 */
  title: string
  /** 原文（与 title 相同或更详细），用于等宽字体展示 */
  raw: string
  /** 这一种错误连续出现了多少次 */
  count: number
  /** 第一次出现的时刻（ISO） */
  at: string
  /** 最近一次出现的时刻（ISO） */
  lastAt: string
}

/**
 * 把服务端下发的错误历史转成可展示的列表（**旧 → 新**，最新的在最后）。
 *
 * 为什么标题优先用分类、认不出才用原文：
 * 历史列表是**扫读**用的 —— 用户想知道「这段时间都报了什么」，一行一个概括最有效。
 * 但概括不能替代原文，所以 `raw` 始终保留，卡片里用等宽字体展示。
 *
 * 为什么 unknown 要截断原文当标题：一条没认出的错误，原文开头往往就是最有信息量的部分
 * （异常类名 + 首句），截到 80 字既够读又不撑破列表行。
 */
export function describeErrorHistory(
  history: readonly (FetchErrorFacts & { count?: number, at?: string, lastAt?: string })[] | null | undefined
): ErrorHistoryEntry[] {
  if (!history?.length) return []
  // 折叠相邻的重复项：历史是只追加的，规范化旧键名只能管之后写入的数据 ——
  // 已经落库的「旧键名条目 + 新键名条目」会并排显示成一模一样的两行
  // （实测见过 `HTTP 502 ×2` 紧跟 `HTTP 502 ×3`）。
  // 只折叠相邻：A → B → A 时末尾的 A 是有效信息（两个问题可能交替出现）。
  // 判重键要在规范化之后再取（旧键名的 message 与新键名的 errorMessage 是同一件事）
  const normalized = history.map(item => normalizeHistoryItem(item))
  return dedupeAdjacent(normalized, item => item.errorMessage ?? '').map((facts) => {
    const kind = classifyFetchError(facts)
    const raw = facts.errorMessage?.trim() || '（这条历史没有留下原文）'
    // 认不出类时拿原文开头当标题：异常类名 + 首句就是最有信息量的部分，
    // 截到 80 字既够读又不撑破列表行
    const title = kind === 'unknown'
      ? (raw.length > 80 ? `${raw.slice(0, 79)}…` : raw)
      : advTitleFor(facts)
    return {
      kind,
      title,
      raw,
      count: facts.count ?? 1,
      at: facts.at ?? '',
      lastAt: facts.lastAt ?? ''
    }
  })
}

/** 折叠相邻的同一条错误（累计次数、接上区间） */
function dedupeAdjacent<T extends { count?: number, at?: string, lastAt?: string }>(
  list: readonly T[],
  messageOf: (item: T) => string
): T[] {
  const out: T[] = []
  for (const item of list) {
    const prev = out[out.length - 1]
    if (prev && messageOf(prev) === messageOf(item)) {
      const prevAt = prev.at ?? ''
      const itemAt = item.at ?? ''
      const prevLast = prev.lastAt ?? ''
      const itemLast = item.lastAt ?? ''
      out[out.length - 1] = {
        ...prev,
        at: prevAt && itemAt ? (prevAt <= itemAt ? prevAt : itemAt) : (prevAt || itemAt),
        lastAt: prevLast && itemLast ? (prevLast >= itemLast ? prevLast : itemLast) : (prevLast || itemLast),
        count: (prev.count ?? 1) + (item.count ?? 1)
      }
      continue
    }
    out.push({ ...item })
  }
  return out
}

/**
 * 把历史条目规范成 `FetchErrorFacts` 的字段名。
 *
 * 历史条目曾经用裸键名（`message` / `status` / `code` / `name`），后来统一成
 * `errorMessage` / …（与订阅列表接口一致，见 hono-server 的 rss/fetch-error.ts）。
 * 已经落库的旧条目不会被自动重写 —— 它们要等该源下一次失败才更新，
 * 而一个被自动停止抓取的源可能永远不会再失败一次。
 *
 * 所以这里做一次读取端兼容：两种键名都认。这比「要求用户等数据自己迁移」
 * 靠谱 —— 那个 bug 的表现正是「界面说没有原文，但库里明明有」。
 */
function normalizeHistoryItem(
  item: FetchErrorFacts & { count?: number, at?: string, lastAt?: string }
): FetchErrorFacts & { count?: number, at?: string, lastAt?: string } {
  // 旧键名不在 `FetchErrorFacts` 里，只能按未知形状探测
  const legacy = item as unknown as { message?: unknown, status?: unknown, code?: unknown, name?: unknown }
  return {
    errorMessage: item.errorMessage
      ?? (typeof legacy.message === 'string' ? legacy.message : undefined),
    errorStatus: item.errorStatus
      ?? (typeof legacy.status === 'number' ? legacy.status : undefined),
    errorCode: item.errorCode
      ?? (typeof legacy.code === 'string' ? legacy.code : undefined),
    errorName: item.errorName
      ?? (typeof legacy.name === 'string' ? legacy.name : undefined),
    // `errorChallenge` 没有旧键名（它比这套键名晚出现），原样带过即可。
    // 不带上它，历史里的挑战页会被当成普通 403 显示 —— 正是这次要修的那个混淆。
    errorChallenge: item.errorChallenge,
    // 记账字段原样带过：它们没有新旧两种写法，但丢了就没法折叠与显示次数
    count: item.count,
    at: item.at,
    lastAt: item.lastAt
  }
}

/** 取分类对应的标题（复用建议表里的 title，避免两处措辞漂移） */
function advTitleFor(facts: FetchErrorFacts): string {
  const kind = classifyFetchError(facts)
  if (kind === 'http') return httpAdvice(legacyStatus(facts)).title
  if (kind === 'challenge') return challengeAdvice(facts).title
  if (kind === 'unknown') return '抓取失败'
  return ADVICE[kind].title
}

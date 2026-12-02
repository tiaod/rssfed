/**
 * 从抓取异常里提取**事实**，交给下游（订阅列表接口 → 前端）。
 *
 * ## 这里只做提取，不做解释
 *
 * 早期版本在这一层直接把异常翻译成给人看的句子（`HTTP 502：源站自己出错了`），
 * 分类（`kind`）也在这里判。那个设计有个说不通的地方：**它把 UI 文案搬到了服务端**。
 *
 *   - 前端拿到的「原始错误」其实是二手加工品 —— 它看到的是 `HTTP 502：源站自己出错了`，
 *     而不是 `HTTP 502`，真正的原文反而丢了；
 *   - 服务端判不出类的情况（各种没见过的异常）就没有对应文案，只能退化成
 *     「抓取失败，具体原因见下方」—— 而下方那句同样是被加工过的，等于什么都没说；
 *   - 想改一句措辞要发后端，想支持一种新错误要前后端一起改。
 *
 * 现在职责这么切：
 *   - **服务端**只回答「我收到了什么」：原始文本、HTTP 状态码、errno code、异常类型名。
 *     这些都是客观事实，不掺判断；
 *   - **前端**负责「这是什么、该怎么办」（见 nuxt-client 的 utils/fetchErrorHint.ts）。
 *
 * 于是任何没被覆盖的错误，前端至少还能把原文一字不改地摆给用户看。
 */

/**
 * 一次抓取失败的事实。字段都可缺失 —— 不同失败路径能拿到的信息本来就不一样。
 *
 * ## 键名为什么带 `error` 前缀
 *
 * 这套字段会**原样**流到订阅列表接口和 `_local/schedule` 里的错误历史，
 * 前端读的也是同一套名字（nuxt-client 的 `FetchErrorFacts`）。
 * 全链路一个命名，中间不做改名映射 —— 少一层映射就少一个「键名对不上」的机会。
 *
 * 曾经这里用的是裸名 `message` / `status` / `name`，而前端读 `errorMessage` / …，
 * 结果界面显示「（这次失败没有留下原文）」，而库里其实有完整的错误。
 * 前后端各自的测试都绿，因为都只测自己那一侧的形状。
 */
export interface FetchErrorFacts {
  /**
   * 原始错误文本，**未经加工**（除了折叠空白与截断，见 `compact`）。
   *
   * 这是排障时唯一的证据：`getaddrinfo ENOTFOUND news.example.com`、
   * `代理失败（connect ETIMEDOUT）；直连也失败（…）` 这类原文必须原样保留。
   */
  errorMessage: string
  /**
   * HTTP 状态码（源站答复过才有）。
   *
   * 单独成一个字段而不是留在文本里：403 与 404 的处置完全相反
   * （前者换地址没用，后者必须换），前端不该靠正则从 `HTTP 403` 里抠数字。
   */
  errorStatus?: number
  /** Node 的 errno code（`ETIMEDOUT` / `ENOTFOUND` / `ESSRFBLOCKED` …）。比文本稳定。 */
  errorCode?: string
  /**
   * 异常类名（`FeedParseError` / `HttpStatusError` / `Error`）。
   *
   * 用 name 而不是 instanceof：worker 与 rss/parser 可能被不同模块实例加载
   * （vitest 模块隔离、将来若拆包），name 是稳定的判别面。
   */
  errorName?: string
  /**
   * 源站这次返回的是**人机验证/挑战页**（值取自响应头 `cf-mitigated`，通常是 `challenge`）。
   *
   * 为什么值得单独拎出来：它和普通 403 的处置完全不同，而两者在事实层面都只是"403"。
   *   - 普通 403：需要登录 / 按 UA 拦爬虫 / 按 IP 拉黑 —— 换地址或加代理可能有用；
   *   - 挑战页：源站要一个能跑 JS 的浏览器来验人。服务端抓取**结构上做不到**，
   *     也不是配置能解决的，硬试只会一直拿到同一张 HTML。
   * 不把它带出来，界面就只能说"被拒绝"，用户会去反复改地址、加代理，全是白费。
   *
   * 实测（2026-12-02）：`https://cn.technode.com/feed` 由 Cloudflare 前挡，
   * 浏览器里能打开（执行了挑战脚本），服务端直连稳定拿到
   * `403 + cf-mitigated: challenge + content-type: text/html`。
   */
  errorChallenge?: string
}

/**
 * 折叠空白并截断。
 *
 * 截断是必需的：`AggregateError` 摊开后可能带十几条 happy-eyeballs 的失败，
 * 整段塞进 CouchDB 文档既没意义（用户看不过来）也会让列表行被撑爆。
 * 上限 500 字：够放下最长的真实形态（代理 + 直连两条链路各带一组 errno），
 * 又不至于让一个订阅文档膨胀。
 */
const MAX_MESSAGE = 500

function compact(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > MAX_MESSAGE ? `${oneLine.slice(0, MAX_MESSAGE - 1)}…` : oneLine
}

/** 取 NodeJS 的 errno code（首层或 AggregateError 的任一子项） */
function errnoCode(err: unknown): string | undefined {
  const own = (err as NodeJS.ErrnoException | undefined)?.code
  if (typeof own === 'string' && own) return own
  if (err instanceof AggregateError && Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      const code = (inner as NodeJS.ErrnoException | undefined)?.code
      if (typeof code === 'string' && code) return code
    }
  }
  return undefined
}

/**
 * 把错误压成一行可读文本（`AggregateError` 摊开、带上 errno code）。
 *
 * 与 rss/parser.ts 内部的同名函数口径一致 —— 那边是私有实现，这里要跨模块复用。
 * 摊开 AggregateError 不是美化：happy-eyeballs 下「多个 IP 全失败」才会抛出它，
 * 只看 `err.message` 往往是一句空话。
 */
export function describeFetchError(err: unknown): string {
  const one = (e: unknown): string => {
    const code = (e as NodeJS.ErrnoException | undefined)?.code
    const msg = e instanceof Error ? e.message : String(e)
    const text = msg || '未知错误'
    return code ? `${text} (${code})` : text
  }
  if (err instanceof AggregateError && err.errors?.length) {
    const detail = err.errors.filter((e): e is Error => e instanceof Error).map(one).join('; ')
    if (detail) return compact(detail)
  }
  return compact(one(err))
}

/**
 * 提取失败事实。**不做分类** —— 分类是展示层的事（见文件头）。
 *
 * 这里唯一带判断的是「哪些信息值得单独拎出来」：HTTP 状态码与 errno code 都是
 * 结构化的、比文本稳定的判别依据，所以从异常对象上取下来单独存一份。
 */
export function toErrorFacts(err: unknown): FetchErrorFacts {
  const status = (err as { status?: unknown } | undefined)?.status
  const facts: FetchErrorFacts = {
    errorMessage: describeFetchError(err),
    ...(typeof status === 'number' && Number.isFinite(status) ? { errorStatus: status } : {}),
    ...(errnoCode(err) ? { errorCode: errnoCode(err)! } : {}),
    ...(err instanceof Error && err.name ? { errorName: err.name } : {}),
    ...challengeOf(err)
  }
  return facts
}

/**
 * 从响应头里取「这是人机验证页」这条事实。
 *
 * 只读 `cf-mitigated`（Cloudflare 挑战页的标准标记）：它是**源站自己声明的**，
 * 比按 HTML 内容猜（"含 Just a moment" 之类）稳定得多，也不会把普通错误页误判。
 * 没有这个头就当没有这件事 —— 宁可不提示，也不要给一句错的方向。
 */
function challengeOf(err: unknown): { errorChallenge?: string } {
  const headers = (err as { headers?: Record<string, unknown> } | undefined)?.headers
  const raw = headers?.['cf-mitigated']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value ? { errorChallenge: value } : {}
}

// ── 连续失败的历史 ───────────────────────────────────────────────────────────

/**
 * 一次失败的快照（历史里的一项）。
 *
 * 比 `FetchErrorFacts` 多几个记账字段：同一条错误可能连续出现几十次，
 * 用户需要知道「它第一次是什么时候开始的」以及「已经持续了多少次」——
 * 那是判断「是不是刚被墙了 / 刚坏掉」的关键。
 */
export interface FetchErrorHistoryItem extends FetchErrorFacts {
  /** 这一种错误**第一次**出现的时刻（ISO） */
  at: string
  /** 这一种错误**最近一次**出现的时刻（ISO） */
  lastAt: string
  /** 这一种错误连续出现了多少次（内容不变就累加，不新增条目） */
  count: number
}

/**
 * 历史最多保留几种不同的错误。
 *
 * 为什么不保留全部：一个坏源连续失败 60 次（实测库里真有一条 75 次的），
 * 全存下来既让 `_local/schedule` 这个单文档持续膨胀（它是**整库一个**文档，
 * 每个源的每个字段都摊在里面），又没有任何信息价值 —— 第 7 次和第 60 次的
 * `HTTP 502` 是同一件事（由 `count` 合并表达）。
 *
 * 为什么是 5 而不是 1：用户真正需要的信息是「错误**变过**没有」。
 * 实际形态：先是 502（源站挂），后变成 ETIMEDOUT（我们这边网络变了）——
 * 只看最后一条会以为一直是网络问题，于是去查代理，而问题其实在源站。
 * 5 种足够覆盖「最近分别在报什么」，超出就丢最老的。
 */
export const MAX_ERROR_HISTORY = 5

/**
 * 把这一次失败追加进历史。
 *
 * ## 去重规则
 *
 * **内容相同的连续失败合并成一条**（`count` 累加、刷新 `lastAt`），不新增条目。
 * 一个源连续 60 次 502 时历史里不该是 60 条一模一样的东西 —— 那正是要避免的膨胀；
 * 只有当错误**变了**才新增一项，这才是历史唯一的信息来源。
 *
 * 判重只看 `errorMessage`：`errorStatus` / `errorCode` / `errorName` 都是从同一个异常
 * 提取的，原文相同即为同一类错误。
 *
 * ## 合并时只认「紧邻的上一条」
 *
 * 错误 A → B → 又变回 A 时，末尾的 A 是**新的一项**而不是并进最早的 A。
 * 因为「它又变回来了」本身是信息（可能是两个问题交替出现），
 * 而且合并进中间那项会让时间线不可读。
 *
 * @param previous 既有历史（旧 → 新）
 * @param facts 本次失败的事实
 * @param at 本次失败时刻（ISO）
 * @returns 新历史（旧 → 新），长度不超过 `MAX_ERROR_HISTORY`
 */
export function appendErrorHistory(
  previous: readonly FetchErrorHistoryItem[] | null | undefined,
  facts: FetchErrorFacts,
  at: string,
): FetchErrorHistoryItem[] {
  // 先规范化既有条目：早期版本用裸键名（message/status/name）写进库，
  // 这里不认出来就会「同一条错误被判成新的」，历史里冒出重复项。
  //
  // 再折叠**相邻的**重复项：历史是只追加的，规范化只能管之后写入的数据，
  // 已经落库的「旧键名条目 + 新键名条目」会并排摆着显示成一模一样的两行
  // （实测见过 `HTTP 502 ×2` 紧跟 `HTTP 502 ×3`）。
  // 只折叠相邻而不按内容全局合并：A → B → 又变回 A 时末尾那个 A 是有效信息
  // （可能两个问题交替出现），不该并进最早的 A。
  const list = dedupeAdjacent((previous ?? []).map(normalizeHistoryItem))
  const last = list[list.length - 1]

  // 与紧邻的上一条是同一件事：合并，不新增
  if (last && last.errorMessage === facts.errorMessage) {
    list[list.length - 1] = { ...last, lastAt: at, count: last.count + 1 }
    return list
  }

  list.push({ ...facts, at, lastAt: at, count: 1 })
  // 只保留最近 N 种：多出来的从**头部**丢弃（保留最新的）
  return list.length > MAX_ERROR_HISTORY ? list.slice(-MAX_ERROR_HISTORY) : list
}

/** 折叠相邻的同一条错误：累计次数、把区间接上（起点取早的、终点取晚的） */
function dedupeAdjacent(list: FetchErrorHistoryItem[]): FetchErrorHistoryItem[] {
  const out: FetchErrorHistoryItem[] = []
  for (const item of list) {
    const prev = out[out.length - 1]
    if (prev && prev.errorMessage === item.errorMessage) {
      out[out.length - 1] = {
        ...prev,
        at: prev.at <= item.at ? prev.at : item.at,
        lastAt: prev.lastAt >= item.lastAt ? prev.lastAt : item.lastAt,
        count: prev.count + item.count
      }
      continue
    }
    out.push(item)
  }
  return out
}

/**
 * 把历史条目规范成 `FetchErrorFacts` 的键名。
 *
 * 历史条目一度用裸键名（`message` / `status` / `code` / `name`），后来统一成
 * `errorMessage` / …（与订阅列表接口和前端一致）。已经写进 CouchDB 的旧条目
 * 不会自己改过来，而读写两端都要能处理它们：
 *   - **写端**（这里）：不规范化就认不出「这是同一条错误」，历史里会出重复项；
 *   - **读端**（前端 describeErrorHistory）：不规范化就显示「没有留下原文」。
 */
function normalizeHistoryItem(item: FetchErrorHistoryItem): FetchErrorHistoryItem {
  const legacy = item as unknown as { message?: unknown, status?: unknown, code?: unknown, name?: unknown }
  const pickString = (next: string | undefined, prev: unknown): string | undefined =>
    next ?? (typeof prev === 'string' && prev ? prev : undefined)
  const pickNumber = (next: number | undefined, prev: unknown): number | undefined =>
    next ?? (typeof prev === 'number' ? prev : undefined)

  const errorMessage = pickString(item.errorMessage, legacy.message)
  const errorStatus = pickNumber(item.errorStatus, legacy.status)
  const errorCode = pickString(item.errorCode, legacy.code)
  const errorName = pickString(item.errorName, legacy.name)

  return {
    // 原文缺失时给空串（类型上必填，而「没有原文」由空串表达）
    errorMessage: errorMessage ?? '',
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(errorName !== undefined ? { errorName } : {}),
    at: item.at,
    lastAt: item.lastAt,
    count: item.count ?? 1
  }
}

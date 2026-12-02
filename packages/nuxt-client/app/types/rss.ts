import type { ListView } from '~/utils/listViews'

export interface RssFeed {
  id: string
  title: string
  siteUrl: string
  feedUrl: string
  description?: string
  image?: string
  errorMessage?: string
  category?: RssCategory
  lastFetchedAt: string
}

export interface RssEntry {
  id: string
  feedId: string
  title: string
  url: string
  content?: string
  description?: string
  author?: string
  publishedAt: string
  insertedAt: string
  categories?: string[]
  feed: RssFeed
  starred: boolean
  read: boolean
  /**
   * 已读时间（ISO）：来自 entry-state 文档，历史页按它分组与展示。
   * 未读、以及没有 readAt 的老状态文档都为 undefined。
   */
  readAt?: string
  readingTime: number
  enclosures?: RssEnclosure[]
  /** 已缓存为本地附件的正文图片（AVIF），渲染时替换 <img src> */
  images?: RssCachedImage[]
  /** 封面图 blob URL（images 中 cover 标记的一张，列表缩略图用；无则 undefined） */
  coverUrl?: string
}

/** 缓存到 entry 附件的正文图片（AVIF） */
export interface RssCachedImage {
  /** 原始图片 URL（解析为绝对地址，用于匹配 <img src>） */
  url: string
  /** PouchDB attachment 名（如 img-0.avif） */
  attachment: string
  /** 压缩后尺寸 */
  width?: number
  height?: number
  /**
   * 占位图 BlurHash（服务端抓取时算好，见 hono-server 的 images/blurhash.ts）。
   *
   * 正文注入 DOM **之前**先用它当占位：那时附件字节还没读出来（异步），手里只有这个字符串。
   * 缺字段（老条目 / 编码失败）时退化为 1×1 透明占位。
   */
  blurhash?: string
  /** 是否为封面图（正文中面积最大的一张） */
  cover?: boolean
}

export interface RssEnclosure {
  url: string
  mimeType: string
  size: number
}

export interface RssCategory {
  id: string
  title: string
}

/** 订阅抓取状态：全部由注册表真实字段判定（status / errorMessage） */
export type FeedStatus = 'active' | 'paused' | 'error'

/** 连续失败期间报过的一种错误（同内容会被服务端合并成一条） */
export interface FetchErrorHistoryItem extends FetchErrorFacts {
  /** 这一种错误**第一次**出现的时刻（ISO） */
  at: string
  /** 这一种错误**最近一次**出现的时刻（ISO） */
  lastAt: string
  /** 这一种错误连续出现了多少次 */
  count: number
}

/**
 * 抓取失败信息的形状。
 *
 * 服务端只下发**事实**（原始错误 + 几个结构化字段），分类与「该怎么办」都在前端
 * （见 utils/fetchErrorHint.ts）。这样任何没被覆盖的错误，原文仍能一字不改地摆给用户。
 */
export interface FetchErrorFacts {
  /** 抓取时捕获的**原始**异常文本，服务端未翻译 */
  errorMessage?: string
  /** HTTP 状态码（源站答复过才有） */
  errorStatus?: number
  /** errno code（`ETIMEDOUT` / `ENOTFOUND` / `ESSRFBLOCKED` …） */
  errorCode?: string
  /** 异常类名（`FeedParseError` / `HttpStatusError` / `Error`） */
  errorName?: string
  /**
   * 源站返回的是**人机验证/挑战页**（值来自响应头 `cf-mitigated`，通常是 `challenge`）。
   *
   * 有它意味着「403 是因为对方要一个能跑 JS 的浏览器」，与普通 403（被拉黑、要登录）
   * 的处置完全相反：后者还能换地址、调代理，前者服务端再怎么重试都拿不到正文。
   */
  errorChallenge?: string
  /**
   * 被系统**自动停止抓取**的原因（服务端结论，如「连续 3 次无法解析成订阅源」）。
   *
   * 注意它与 `errorMessage` 语义不同：后者是「这一次抓取得了什么错」，
   * 这个是「我们为什么决定不再试」。有它意味着不会再自动重试了。
   */
  errorStoppedReason?: string
  /** 连续失败次数：区分「偶发一次」与「已经连续 60 次」 */
  errorStreak?: number
  /** 最近一次失败的时刻（ISO） */
  lastErrorAt?: string
  /**
   * 连续失败期间报过的**不同错误**（旧 → 新，最多 5 种）。
   *
   * `errorMessage` 只描述最后一次；历史回答的是「这段时间错误变过没有」。
   * 一个源先 502 后 ETIMEDOUT 时，只看最后一条会掩盖前一个问题。
   */
  errorHistory?: FetchErrorHistoryItem[]
}

/** 订阅管理列表项：订阅信息 + 该用户自己的抓取状态（来自 _local/schedule） */
export interface FeedSubscriptionItem extends FetchErrorFacts {
  feedId: string
  title: string
  siteUrl?: string
  image?: string
  description?: string
  category?: string
  createdAt: string
  status: FeedStatus
  lastFetchedAt?: string
  /** 最后抓到新条目的时间：前端据此只同步「上次同步后有过新内容」的源 */
  lastNewEntryAt?: string
  /** 该订阅源配置的默认列表视图（未配置 = 跟随分组 / 全局） */
  view?: ListView
  /** 抓取地址（RSS/Atom）；bot 订阅没有 RSS 地址，用 preferredUsername 拼联邦地址展示 */
  feedUrl?: string
  /** 订阅类型：feed 的地址可改（抓取目标），bot 的地址是联邦身份、只读 */
  kind?: 'feed' | 'bot'
  /** bot 订阅的联邦用户名：前端据此拼 `@用户名@域名`（见 utils/botHandle） */
  preferredUsername?: string
}

/**
 * 本地订阅项（用户状态库里的 subscription 文档）。
 * 与 FeedSubscriptionItem 的区别：id 用统一的业务 id（bot 订阅为 `bot:<botId>`），
 * 且不含注册表的抓取状态 —— 导航/时间线只需要「有哪些订阅」。
 */
export interface SubscriptionItem {
  id: string // feedId（bot 订阅为 `bot:{botId}`）
  title: string
  siteUrl?: string
  description?: string
  image?: string
  category?: string
  createdAt: string
  /** 订阅类型：feed 订阅源 / bot 产出（默认 feed） */
  kind?: 'feed' | 'bot'
  /** 该订阅源配置的默认列表视图（未配置 = 跟随分组 / 全局） */
  view?: ListView
}

import crypto from "node:crypto"
import type { DocumentScope } from "nano"
import { createCouchDb, ensureBotDatabase, ensureTimelineDatabase } from "../couchdb/client"
import { feedDocId } from "../couchdb/doc-ids"
import {
  DEFAULT_SOURCE_RETENTION_ENTRIES,
  trimOwnerFeedToLatestN,
} from "../couchdb/retention"
import type { EntryDoc } from "../db"
import { parseFeedContent, type ParsedItem } from "../rss/parser"
import { parseFeedTtl } from "../workers/fetch-schedule"
import { getFeedContent } from "../rss/fetch-cache"
import { cacheEntryImages, cacheSingleImage, FEED_ICON_CACHE_VERSION, type EntryImageOptions } from "../rss/entry-images"
import { selectNewestItems } from "../workers/entry-selection"
import { buildFeedDoc, feedDocDisplayChanged, mergeFeedDocDisplay, shouldCacheFeedIcon, shouldWriteFeedDoc } from "../workers/feed-doc"

/**
 * 按 **owner** 抓取一个源并直接写进 owner 自己的库。
 *
 * ## 「owner」是什么
 *
 * 一个用户（库 `user-timeline_*`）或一个 Bot（库 `bot_*`）。两者互不相干、各抓各的：
 * 同一个源被 3 个用户订阅就是 3 个 job、3 次写库，但**只会有 1 次网络请求**
 * （靠 `rss/fetch-cache.ts` 的 URL 级缓存与进程内单飞）。
 *
 * ## 为什么不再有 feed 库
 *
 * 旧模型是「写进共享的 `feed_*` 库 → 再按需复制进各用户库」，好处是同源只抓一次、附件字节
 * 全局一致；代价是 707 个库 + 一整套扇出机器（复制器、水位、脏源判定、两侧各裁一遍）。
 * 实测那套机器服务的共享倍率只有 1.03×（707 源 / 133 订阅关系），
 * 所以这里的取舍是：**用 N 倍的写放大换掉整个扇出层**。
 *
 * ## 写库顺序（每一步都在失败时留下可自愈的状态）
 *
 * 1. 抓正文（缓存优先）→ 解析；
 * 2. 写 FeedDoc（只在展示字段真的变化时写 —— 它每多一版，每个浏览器都要收一次变更）；
 * 3. 批量判存在 → 只写真正新增的条目（含 AVIF 附件，一次性 multipart 写）；
 * 4. 裁掉超出保留条数的旧条目（`_purge`，不留墓碑）；
 * 5. 更新 `_local/schedule`（调度状态 + 本轮的 N）。
 *
 * 任一步抛错都由调用方记进 schedule 的 `errorStreak`，下一轮重试。**条目写入是幂等的**：
 * doc id 由 guid 哈希确定性派生，重跑只会命中"已存在"分支。
 */

export type OwnerRef =
  | { kind: "user", id: string }
  | { kind: "bot", id: string }

export interface FetchOwnerFeedInput {
  owner: OwnerRef
  /** 抓取地址（不可信输入，内部会过 SSRF 闸门） */
  url: string
  /**
   * 源 id（**不透明标识**，只用来拼 `feed:` / `entry:{feedId}:` 文档 id）。
   *
   * 它不再由 url 推导，所以这里没有「必须等于 url 的哈希」这种校验了 —— 形状合法性
   * 在 `parseSubscription` 里已经把过关（调度只会把过了 `parseSubscription` 的源交进来）。
   */
  feedId: string
  /** 展示名兜底（订阅文档里的 title；FeedDoc 用解析结果覆盖） */
  title?: string
  /** 用户暂停了这条订阅：不抓，直接返回 */
  paused?: boolean
  /** 该源在这个库里保留多少条（自适应算出；未算出时用全局默认） */
  retentionEntries?: number | null
  /** 图片策略（当前只有全局默认，留参数是为了 Bot 库将来能单独调） */
  imageOptions?: EntryImageOptions
}

export interface FetchOwnerFeedResult {
  owner: OwnerRef
  feedId: string
  /** 跳过（暂停），不写库不抓网 */
  skipped?: "paused"
  /** 内容没变（304 或缓存命中且 ETag 相同），没写任何条目 */
  notModified?: boolean
  /** 本次真正写入的新条目数 */
  newEntries: number
  /** 本次裁掉的条目数 */
  trimmed: number
  /**
   * 本次发现「已存在条目在源站被修订了」的条数（**只检测、不写回**）。
   *
   * 用途是给出「该不该实现条目更新」的证据，而不是功能本身。
   * 行为见下面的 revisionSkipped 说明。
   */
  revisedEntries: number
  /** 本次是否真的发了网络请求（false = 命中缓存） */
  networkFetch: boolean
  /**
   * 这次响应里源站声明的节奏（毫秒）：HTTP 头（`Cache-Control: max-age` / `Expires`）
   * 与 RSS `<ttl>` 取最大。没有声明、或命中缓存时为 undefined。
   *
   * 由调用方（抓取 worker）折成 `nextCheckAt` —— 本模块只做数据面，不碰调度状态。
   */
  serverPacingMs?: number
  elapsedMs: number
}

/** 一次 `_all_docs` keys 查询的条数（CouchDB 对 POST body 有上限） */
const EXISTENCE_CHECK_CHUNK = 500

interface OwnerStore {
  dbName: string
  scope: DocumentScope<unknown>
}

async function resolveOwnerStore(owner: OwnerRef): Promise<OwnerStore> {
  const dbName = owner.kind === "user"
    ? await ensureTimelineDatabase(owner.id)
    : await ensureBotDatabase(owner.id)
  return { dbName, scope: createCouchDb(dbName) }
}

/** 候选条目（guid 已解析成确定性 doc id） */
interface EntryCandidate {
  item: ParsedItem
  guid: string
  entryId: string
}

/**
 * 批量判断候选条目在库里的状态：已存在（含活文档）→ 跳过；墓碑 → 跳过；从未出现 → 待写入。
 *
 * 逐条 `get` 在「一次列出上千条的源」上很贵（实测 1982 条 = 1982 次往返 6.2s），
 * 而 POST `_all_docs` 的 keys 查询一次能拿 500 条（0.22s）。
 *
 * 墓碑必须与「已存在」一样跳过：源里通常还列着被保留策略裁掉的老条目，写回去就是复活。
 */
async function partitionByExistence(scope: DocumentScope<unknown>, candidates: EntryCandidate[]) {
  const present = new Set<string>()
  const tombstoned = new Set<string>()
  for (let i = 0; i < candidates.length; i += EXISTENCE_CHECK_CHUNK) {
    const chunk = candidates.slice(i, i + EXISTENCE_CHECK_CHUNK)
    const res = await scope.fetch({ keys: chunk.map((c) => c.entryId) }) as {
      rows?: Array<{ key?: string, id?: string, error?: string, value?: { rev?: string, deleted?: boolean } }>
    }
    for (const row of res.rows ?? []) {
      const id = row.key ?? row.id
      if (!id) continue
      if (row.error === "not_found") continue // 从未出现：待写入
      if (row.value?.deleted) {
        tombstoned.add(id) // 已裁掉的旧条目
        continue
      }
      present.add(id)
    }
  }
  return { present, tombstoned }
}

/** 由 RSS item 构造 EntryDoc（`feedId` 前缀保持全局一致，与用户/Bot 无关） */
function buildEntry(feedId: string, item: ParsedItem, guid: string, entryId: string): EntryDoc {
  return {
    _id: entryId,
    type: "entry",
    feedId,
    url: item.link ?? "",
    title: item.title ?? "",
    content: item.content ?? item.contentSnippet,
    description: item.summary ?? item.contentSnippet,
    guid,
    author: item.creator,
    publishedAt: item.pubDate ?? item.isoDate ?? new Date().toISOString(),
    insertedAt: new Date().toISOString(),
    categories: item.categories,
  }
}

/**
 * 读 owner 库里的 FeedDoc（可能不存在）；只在 200 分支调用，用来合并展示字段。
 *
 * 读失败当作"没有旧文档"：最坏情况是把展示字段重写一遍，比整轮抓取失败好。
 */
async function readFeedDoc(scope: DocumentScope<unknown>, feedId: string): Promise<Record<string, unknown> | null> {
  try {
    return await scope.get(feedDocId(feedId)) as unknown as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 更新（或首次创建）FeedDoc，返回展示字段是否真的变了。
 *
 * 只写**展示字段**与图标缓存；抓取簿记一律在 `_local/schedule`。
 * 展示字段没变时**不写** —— 每多一版修订，这个库的每个浏览器都要收一次变更。
 */
async function updateFeedDoc(
  store: OwnerStore,
  feedId: string,
  url: string,
  parsed: ReturnType<typeof parseFeedContent>,
  existing: Record<string, unknown> | null,
): Promise<{ iconCached: boolean, displayChanged: boolean }> {
  const docId = feedDocId(feedId)
  const display = mergeFeedDocDisplay(existing, parsed, url)
  const doc = buildFeedDoc(existing, display, docId, new Date().toISOString())
  const displayChanged = feedDocDisplayChanged(existing, display)

  const imageUrl = display.image
  if (shouldCacheFeedIcon(existing, imageUrl, FEED_ICON_CACHE_VERSION) && imageUrl) {
    const cached = await cacheSingleImage(imageUrl)
    if (cached) {
      await store.scope.multipart.insert({ ...doc, imageCached: cached.image } as never,
        [{ name: cached.image.attachment, data: cached.data, content_type: "image/avif" }],
        { docName: docId, ...((existing as { _rev?: string })?._rev ? { rev: (existing as { _rev?: string })._rev } : {}) })
      return { iconCached: true, displayChanged: true }
    }
  }

  if (!shouldWriteFeedDoc(existing, display)) return { iconCached: false, displayChanged: false }
  await store.scope.insert(doc as never)
  return { iconCached: false, displayChanged }
}


/**
 * 数一数「已存在的条目里有几条在源站被改过」。
 *
 * ## 为什么用长度 + 哈希而不是直接比字符串
 *
 * 正文可能几十 KB，`content` 与 `summary` 各比一次就是几百 KB 的内存驻留；
 * 而这里只需要回答「变没变」。同一份内容长度与 sha1 同时相同即视为未变，
 * 代价是每个条目算一次哈希（毫秒级），换来不必把整份正文留着。
 *
 * ## 为什么必须 include_docs 全取
 *
 * CouchDB 的 `POST /_all_docs` **不支持 `fields` 投影**（那是 `_view` 的能力），
 * 所以要比内容就只能把整份文档取回来。这也是为什么这里把 chunk 控制在 500：
 * 一次 500 份带正文的文档进内存，在 2G 的机器上仍可接受；再大就要考虑
 * 分批或改用 `_view` 只取需要的字段（但那要额外的设计文档，当前不值得）。
 *
 * ## 为什么不写回
 *
 * 见调用点的说明：先拿数据，再决定要不要开这个功能。
 *
 * @param present 已确认存在的 entryId 集合（来自 partitionByExistence）
 */
async function countRevisedEntries(
  scope: DocumentScope<unknown>,
  candidates: EntryCandidate[],
  present: Set<string>,
): Promise<number> {
  const targets = candidates.filter((c) => present.has(c.entryId))
  if (targets.length === 0) return 0

  let revised = 0
  for (let i = 0; i < targets.length; i += EXISTENCE_CHECK_CHUNK) {
    const chunk = targets.slice(i, i + EXISTENCE_CHECK_CHUNK)
    const res = await scope.fetch({
      keys: chunk.map((c) => c.entryId),
      include_docs: true,
    } as never) as { rows?: Array<{ key?: string, id?: string, doc?: { content?: string, description?: string } }> }

    const stored = new Map<string, { content?: string, description?: string }>()
    for (const row of res.rows ?? []) {
      const id = row.key ?? row.id
      if (id && row.doc) stored.set(id, row.doc)
    }

    for (const c of chunk) {
      const old = stored.get(c.entryId)
      if (!old) continue
      // 与 buildEntry 的取值口径保持一致：content 回退 contentSnippet，description 回退 summary/contentSnippet
      const nextContent = c.item.content ?? c.item.contentSnippet ?? ""
      const nextDescription = c.item.summary ?? c.item.contentSnippet ?? ""
      if (fingerprint(old.content) !== fingerprint(nextContent)
        || fingerprint(old.description) !== fingerprint(nextDescription)) {
        revised += 1
      }
    }
  }
  return revised
}

/**
 * 内容指纹：指纹相同即视为未变（见 countRevisedEntries 的说明）。
 *
 * 导出是为了直接测：它是「判断条目有没有被修订」的唯一判据，错在这里会让统计
 * 全部失真 —— 而统计正是这一版唯一的目的。
 */
export function fingerprint(text: string | undefined | null): string {
  const value = text ?? ""
  return `${value.length}:${crypto.createHash("sha1").update(value).digest("hex")}`
}

/**
 * 抓取并写入一个 owner 的一个源。
 *
 * 调用方（抓取 worker）负责把结果记进 `_local/schedule`；本函数只做数据面的工作，
 * 这样它可以被单测直接驱动，不必起 Redis。
 */
export async function fetchOwnerFeed(input: FetchOwnerFeedInput): Promise<FetchOwnerFeedResult> {
  const startedAt = Date.now()
  const { owner, url, feedId } = input

  if (input.paused) {
    return { owner, feedId, skipped: "paused", newEntries: 0, trimmed: 0, revisedEntries: 0, networkFetch: false, elapsedMs: 0 }
  }

  const store = await resolveOwnerStore(owner)

  // ① 抓正文（缓存优先，内部过 SSRF 闸门与重定向逐跳校验）
  // 缓存命中与网络命中都解析：解析是毫秒级，而"这轮有没有新条目"必须靠解析结果判断
  const fetched = await getFeedContent(url)
  const parsed = parseFeedContent(fetched.content)

  // ② FeedDoc：只在展示字段变化时写
  const existingDoc = await readFeedDoc(store.scope, feedId)
  const { iconCached, displayChanged } = await updateFeedDoc(store, feedId, url, parsed, existingDoc)

  // ③ 只处理保留窗口内的最新 N 条：超出 N 的条目下一刻就会被裁掉，先写再删纯属写放大
  const retention = normalizeRetention(input.retentionEntries)
  const candidates: EntryCandidate[] = []
  const deduped = new Set<string>()
  for (const item of selectNewestItems(parsed.items ?? [], retention)) {
    const guid = item.guid ?? item.link ?? item.title ?? ""
    const entryId = `entry:${feedId}:${crypto.createHash("sha256").update(guid).digest("hex").slice(0, 12)}`
    // 同一批里 guid 重复的条目只保留第一条：批量判存在后它们都会被当成新条目，写第二次会 409
    if (deduped.has(entryId)) continue
    deduped.add(entryId)
    candidates.push({ item, guid, entryId })
  }
  const { present, tombstoned } = await partitionByExistence(store.scope, candidates)

  // ③' 已存在条目是否被源站修订过（**只统计，不写回**）。
  //
  // 为什么只统计：Miniflux 默认会更新已存在条目（`IgnoreEntryUpdates` 可关），
  // 而这里写一次即定稿 —— 于是「先发摘要、几分钟后补全文」的源永远停在摘要。
  // 但反过来「每轮全量 diff 所有条目」是真金白银的写放大（每个源每轮要多读 N 份
  // 文档 + 可能重写），而收益取决于修订到底有多常见 —— 那是个**经验问题**，
  // 不该靠推测决定。所以先只把数字报出来（worker 打日志），等有真实数据再决定
  // 要不要开启写回，以及是否只对「发布时间在 N 小时内」的条目开启。
  //
  // 实现上按 entryId 取最小字段集比对，避免把整份 content 拉进内存比较两次：
  // 只比 content/summary 的**长度与哈希**（同一份内容长度与哈希同时相同才算没变）。
  const revisedEntries = present.size > 0
    ? await countRevisedEntries(store.scope, candidates, present)
    : 0

  const newEntries: EntryDoc[] = []
  for (const { item, guid, entryId } of candidates) {
    if (present.has(entryId) || tombstoned.has(entryId)) continue
    const entry = buildEntry(feedId, item, guid, entryId)
    // 图片缓存失败不阻塞抓取，回退为无图条目（前端保留原 URL 直链）
    try {
      const { attachments, images } = await cacheEntryImages(entry.content, entry.url, item.coverUrl, input.imageOptions)
      if (images.length > 0) {
        // nano 的 multipart.insert 需在 params 中显式传入 docName
        await store.scope.multipart.insert({ ...entry, images } as never, attachments, { docName: entryId })
        newEntries.push(entry)
        continue
      }
    } catch (err) {
      console.warn(`[EntryImages] 图片缓存失败，回退原始条目 ${entryId}:`, err)
    }
    await store.scope.insert(entry as never)
    newEntries.push(entry)
  }

  // ④ 裁剪到最新 N 条（只裁这一个源；`_purge` 不留墓碑）
  const trimmed = await trimOwnerFeedToLatestN(store.dbName, feedId, retention)

  // 源站节奏 = HTTP 头声明 与 RSS <ttl> 取最大（对齐 Miniflux 的 max(ttl, maxAge, expires)）。
  // <ttl> 只出现在正文里，所以必须在这里合并 —— 解析结果已经拿到了。
  const ttlMs = parseFeedTtl(parsed.ttl)
  const paced = Math.max(fetched.serverPacingMs ?? 0, ttlMs ?? 0)
  const serverPacingMs = paced > 0 ? paced : undefined

  const notModified = newEntries.length === 0 && !iconCached && !displayChanged
  return {
    owner,
    feedId,
    ...(notModified ? { notModified: true } : {}),
    newEntries: newEntries.length,
    trimmed,
    revisedEntries,
    networkFetch: !fetched.fromCache,
    ...(serverPacingMs !== undefined ? { serverPacingMs } : {}),
    elapsedMs: Date.now() - startedAt,
  }
}

/** 保留条数的合法化：缺省/非法值回退全局默认 */
export function normalizeRetention(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return DEFAULT_SOURCE_RETENTION_ENTRIES
  return Math.floor(value)
}


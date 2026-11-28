import type { DocumentScope } from "nano"
import { eq } from "drizzle-orm"
import { db, userTimelineSettings, type NewUserTimelineSettings } from "../db"
import { createCouchDb, ensureTimelineDatabase } from "../couchdb/client"
import { buildPurgeBody, countPurged, purgeRequest } from "../couchdb/retention"
import { dropSourceSchedule } from "./owner-schedule"

/**
 * 用户时间线的服务层：设置、退订清理、等同步。
 *
 * ## 与旧版本的根本差别
 *
 * 旧版本这里是**聚合引擎**（1046 行）：维护「用户库 = 他所订阅源当前内容的集合」这份拓扑，
 * 靠 CouchDB 复制器按需搬运、用 PG 水位判断脏源、两侧各自执行保留策略。
 *
 * 新模型里**没有可聚合的东西** —— 抓取本身就按 owner 直接写进用户库，条目到达即到端。
 * 所以这里只剩三件事：
 *
 *   1. 每用户设置（AI 摘要开关等）；
 *   2. **退订清理**：把某源的订阅文档、条目、FeedDoc 副本、调度状态一起清掉；
 *   3. **等同步**：`wait=1` 的手动刷新用它判断"这一轮到底进来了几条"。
 *
 * 换库（抢救档案损坏的用户）不在这一层：唯一入口是 `scripts/reset-user-timelines.ts`，
 * 它调 `couchdb/client.ts` 的 `createTimelineDatabase` 直接换空库（不搬用户状态）。
 *
 * ## 一条必须成立的性质
 *
 * 用户库里的 `entry:{feedId}:{hash}` 的 `feedId` 前缀是**退订清理的唯一依据**：
 * 按前缀范围 `_purge` 就能精确删掉某个源的全部条目，不必扫描全库。
 * 前缀就是那条订阅文档上的 `feedId`（随机、不透明），这条性质与「id 怎么来的」无关 ——
 * 它只要求同一个源的条目共用一个稳定的前缀。
 */

// ── 每用户设置 ──

/** 用户可调的设置。**保留策略不在这里** —— 它按 (用户 × 源) 自适应，存在 `_local/schedule`。 */
export interface TimelineSettings {
  /** 是否生成 AI 摘要（本轮只落存储位与文档字段，生成链路后续接入） */
  aiSummaryEnabled: boolean
}

/** 缺省值 */
export const DEFAULT_TIMELINE_SETTINGS: TimelineSettings = {
  aiSummaryEnabled: false,
}

/** PG 行（或缺失）→ 有效设置 */
export function normalizeTimelineSettings(row: Partial<Record<keyof TimelineSettings, unknown>> | null | undefined): TimelineSettings {
  return { aiSummaryEnabled: row?.aiSummaryEnabled === true }
}

/** 校验客户端提交的设置补丁（纯函数，供路由与单测复用） */
export function parseTimelineSettingsPatch(raw: unknown): { patch: Partial<TimelineSettings>, errors: string[] } {
  if (raw === null || typeof raw !== "object") return { patch: {}, errors: ["请求体必须是对象"] }
  const input = raw as Record<string, unknown>
  if (!("aiSummaryEnabled" in input)) return { patch: {}, errors: [] }
  if (typeof input.aiSummaryEnabled !== "boolean") return { patch: {}, errors: ["aiSummaryEnabled 需为布尔值"] }
  return { patch: { aiSummaryEnabled: input.aiSummaryEnabled }, errors: [] }
}

export async function getTimelineSettings(userId: string): Promise<TimelineSettings> {
  const [row] = await db.select().from(userTimelineSettings)
    .where(eq(userTimelineSettings.userId, userId)).limit(1)
  return normalizeTimelineSettings(row ?? null)
}

/** 写入用户设置（UPSERT），返回生效后的设置 */
export async function updateTimelineSettings(
  userId: string,
  patch: Partial<TimelineSettings>,
): Promise<{ settings: TimelineSettings }> {
  const values: NewUserTimelineSettings = { userId }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    Object.assign(values, { [key]: value })
  }
  await db.insert(userTimelineSettings)
    .values(values)
    .onConflictDoUpdate({
      target: userTimelineSettings.userId,
      set: { ...values, updatedAt: new Date() },
    })
  return { settings: await getTimelineSettings(userId) }
}

// ── 退订清理 ──

/** 源 id 对应的条目 `_id` 前缀（退订时按它做范围删除） */
export function entryIdPrefix(sourceId: string): string {
  return sourceId.startsWith("bot:")
    ? `entry:bot:${sourceId.slice("bot:".length)}:`
    : `entry:${sourceId}:`
}

/** 按 id 前缀范围 `_purge` 一批文档（返回清掉的条数） */
async function purgeByPrefix(
  dbName: string,
  scope: DocumentScope<unknown>,
  startkey: string,
  endkey: string,
): Promise<number> {
  let deleted = 0
  // 每轮最多 200 批 × 500 条：一个源在用户库里最多 N 条（N ≤ 50），这个上限只是防御
  for (let page = 0; page < 200; page++) {
    let rows: Array<{ id: string, value: { rev: string } }>
    try {
      const res = await scope.list({ startkey, endkey, limit: 500, include_docs: false })
      rows = res.rows as Array<{ id: string, value: { rev: string } }>
    } catch {
      break
    }
    if (rows.length === 0) break
    const body = buildPurgeBody(rows.map((row) => ({ _id: row.id, _rev: row.value?.rev })).filter((doc) => Boolean(doc._rev)))
    if (Object.keys(body).length === 0) break
    const purged = await purgeRequest(dbName, body)
    const removed = countPurged(purged, body)
    deleted += removed
    // 一条都没清掉 = 撞上并发（文档刚被改过），停手让下一轮再来
    if (removed === 0) break
  }
  return deleted
}

/** 删文档（不存在不算错） */
async function deleteDocIfExists(scope: DocumentScope<unknown>, id: string): Promise<boolean> {
  try {
    const doc = await scope.get(id) as { _rev: string }
    await scope.destroy(id, doc._rev)
    return true
  } catch {
    return false
  }
}

export interface UnsubscribeCleanupResult {
  /** 清掉的条目数 */
  removedEntries: number
  /** 是否删掉了 FeedDoc 副本 */
  removedFeedDoc: boolean
  /** 是否删掉了订阅文档（调用方可能已经删过了） */
  removedSubscription: boolean
}

/**
 * 退订清理：把一个源在该用户库里的**全部痕迹**清掉。
 *
 * 顺序是刻意的：
 *   1. 先删**订阅文档** —— 它是"退订"的权威信号，后续即使有并发抓取也会先读它跳过；
 *   2. 再按前缀 purge 条目（`_purge` 不留墓碑，标准 delete 会留）；
 *   3. 删 FeedDoc 副本（否则侧边栏还会显示这个源的标题/图标）；
 *   4. 最后清 `_local/schedule` 里的状态（重新订阅时不会继承旧的 lastFetchedAt）。
 *
 * 任何一步失败都不影响其余步骤：重试的代价只是多扫一次范围。
 */
export async function purgeSubscriptionContent(
  userId: string,
  feedId: string,
): Promise<UnsubscribeCleanupResult> {
  const dbName = await ensureTimelineDatabase(userId)
  const scope = createCouchDb(dbName)
  const result: UnsubscribeCleanupResult = {
    removedEntries: 0,
    removedFeedDoc: false,
    removedSubscription: false,
  }

  // ① 订阅文档
  result.removedSubscription = await deleteDocIfExists(scope, `subscription:${feedId}`).catch(() => false)

  // ② 条目（按 `entry:{feedId}:` 前缀范围）
  const prefix = entryIdPrefix(feedId)
  result.removedEntries = await purgeByPrefix(dbName, scope, prefix, `${prefix}\uffff`)

  // ③ FeedDoc 副本（id 规则见 couchdb/doc-ids.ts：下划线开头的 feedId 加了 `feed` 前缀）
  const { feedDocId } = await import("../couchdb/doc-ids")
  result.removedFeedDoc = await deleteDocIfExists(scope, feedDocId(feedId)).catch(() => false)

  // ④ 调度状态
  await dropSourceSchedule(dbName, feedId)

  return result
}

export async function readTimelineUpdateSeq(userId: string): Promise<string | number> {
  const dbName = await ensureTimelineDatabase(userId)
  const scope = createCouchDb(dbName)
  return (await scope.info() as { update_seq?: string | number }).update_seq ?? 0
}

/**
 * 等本地库在 `sinceSeq` 之后"安静下来"，返回新增了多少条**条目**。
 *
 * 新模型里条目是由抓取 job **直接写进用户库**的（没有复制器），所以判据从"复制任务跑完没"
 * 变成"库里多久没有新的 `entry:` 写入了"。`quietRounds` 次轮询都没新条目即认为追平。
 *
 * 超时不算失败：抓取仍在后台继续，条目会在之后陆续到端（客户端靠 live 通道接收）。
 */
export async function waitForSync(
  userId: string,
  timeoutMs: number,
  options: {
    quietRounds?: number
    pollIntervalMs?: number
    minWaitMs?: number
    sinceSeq?: string | number
  } = {},
): Promise<{ completed: boolean, added: number }> {
  const quietRounds = options.quietRounds ?? 5
  const pollIntervalMs = options.pollIntervalMs ?? 400
  const minWaitMs = options.minWaitMs ?? 4000
  const dbName = await ensureTimelineDatabase(userId)
  const scope = createCouchDb(dbName)

  let since: string | number = options.sinceSeq
    ?? (await scope.info() as { update_seq?: string | number }).update_seq
    ?? 0
  let added = 0
  let quiet = 0
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
    let rows: Array<{ id: string, seq: string | number, deleted?: boolean }> = []
    let lastSeq: string | number = since
    try {
      const res = await scope.changes({ since, include_docs: false, limit: 500 }) as never as {
        results?: Array<{ id: string, seq: string | number, deleted?: boolean }>
        last_seq: string | number
      }
      rows = res.results ?? []
      lastSeq = res.last_seq
    } catch {
      // 读 `_changes` 失败（库正忙/重启）：按"这一轮没有新东西"处理，由超时兜底
      continue
    }
    // `entry-state:` 等客户端状态文档也在这条流里，只数条目
    const entries = rows.filter(row => !row.deleted && row.id.startsWith("entry:")).length
    added += entries
    since = lastSeq
    if (rows.length === 0) {
      quiet += 1
      // 「安静」+ 「已经等够最短时间」才敢说追平了（否则任务可能还没开始写）
      if (quiet >= quietRounds && Date.now() - startedAt >= minWaitMs) return { completed: true, added }
    } else {
      quiet = 0
    }
  }
  return { completed: false, added }
}


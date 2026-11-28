import "dotenv/config"
import { db, user } from "../src/db"
import { createCouchDb, ensureTimelineDatabase } from "../src/couchdb/client"
import { parseSubscription, subscriptionDocId } from "../src/couchdb/subscription-doc"
import { feedDocId } from "../src/couchdb/doc-ids"

/**
 * 一次性迁移：给**重构前写入**的订阅文档补上 `url`。
 *
 * ## 为什么需要
 *
 * 旧模型的订阅文档只存 `feedId`，真实地址在 PostgreSQL 的 `feeds` 表里。新模型按 owner
 * 抓取，调度读到订阅文档就必须能拿到地址 —— 而 `db:push` 之后 `feeds` 表已经删了，
 * **订阅文档没有 url 就等于这个源再也不会被抓**。
 *
 * ## 地址从哪来
 *
 * 用户库里存着该源的 **FeedDoc 副本**（`feed:{feedId}` 或裸 feedId），里面带着 `url`。
 * 那是旧模型从源库复制进用户库的展示字段，`db:push` 不会碰 CouchDB，所以还在。
 *
 * ## 只补 url，不再「重算 feedId」
 *
 * 早先 feedId 是 `sha256(url)` 的截断，所以旧代码里"管理员改过 feeds.url、feedId 没跟着变"
 * 的那批订阅必须连 id 一起换（否则 `parseSubscription` 判 `url-feed-id-mismatch` 跳过）。
 * 现在 feedId 是**随机的不透明标识**，与 url 无关：id 对不上 hash 是完全正常的状态，
 * 直接写 url 即可，条目、已读、调度状态全部原地不动 —— 这条迁移因此简单了很多。
 *
 * ## 用法
 *
 * ```bash
 * npx tsx scripts/backfill-subscription-urls.ts --dry-run   # 只看会做什么
 * npx tsx scripts/backfill-subscription-urls.ts --yes       # 真写
 * ```
 */

interface Plan {
  userId: string
  dbName: string
  feedId: string
  url: string
  title: string
  entryCount: number
}

function flag(name: string): boolean {
  return process.argv.includes(name)
}

/** 读该用户的 FeedDoc（可能不存在） */
async function readFeedDoc(scope: ReturnType<typeof createCouchDb>, feedId: string): Promise<Record<string, unknown> | null> {
  try {
    return await scope.get(feedDocId(feedId)) as unknown as Record<string, unknown>
  } catch {
    // 兼容早期没有 feedDocId 前缀的库存文档
    try {
      return await scope.get(feedId) as unknown as Record<string, unknown>
    } catch {
      return null
    }
  }
}

/** 数某前缀下的条目 */
async function countEntries(scope: ReturnType<typeof createCouchDb>, feedId: string): Promise<number> {
  const prefix = `entry:${feedId}:`
  try {
    const res = await scope.list({ startkey: prefix, endkey: `${prefix}\uffff`, include_docs: false, limit: 1000 })
    return res.rows.length
  } catch {
    return 0
  }
}

async function main() {
  const dryRun = !flag("--yes")
  if (!flag("--dry-run") && !flag("--yes")) {
    console.error("拒绝执行：必须显式传 --dry-run（只看）或 --yes（真写）")
    process.exit(1)
  }
  console.log(dryRun ? "== DRY RUN：不写任何东西 ==" : "== 开始写入 ==")

  const users = await db.select({ id: user.id, dbName: user.timelineDbName }).from(user)
  const plans: Plan[] = []
  let skippedBot = 0
  let alreadyOk = 0
  let noUrl = 0

  for (const row of users) {
    if (!row.dbName) continue
    const dbName = await ensureTimelineDatabase(row.id)
    const scope = createCouchDb(dbName)
    let docs: Array<Record<string, unknown>>
    try {
      const res = await scope.list({ startkey: "subscription:", endkey: "subscription:\uffff", include_docs: true })
      docs = res.rows.map((r) => r.doc as unknown as Record<string, unknown>).filter(Boolean)
    } catch (err) {
      console.warn(`  读 ${dbName} 失败：${(err as Error)?.message ?? err}`)
      continue
    }

    for (const doc of docs) {
      // Bot 订阅没有 url，也不是 RSS 源
      if (doc.kind === "bot") { skippedBot += 1; continue }
      const feedId = typeof doc.feedId === "string" ? doc.feedId : ""
      if (!feedId) continue
      // 已经有 url 且能通过校验 = 不用动
      if (parseSubscription(doc).ok) { alreadyOk += 1; continue }

      const feedDoc = await readFeedDoc(scope, feedId)
      const url = typeof feedDoc?.url === "string" ? feedDoc.url.trim() : ""
      if (!url) { noUrl += 1; continue }

      const title = (typeof doc.title === "string" && doc.title) || (typeof feedDoc?.title === "string" ? feedDoc.title : url)
      plans.push({ userId: row.id, dbName, feedId, url, title, entryCount: await countEntries(scope, feedId) })
    }
  }

  console.log(`\n扫描结果：`)
  console.log(`  已是新格式（有 url 且能校验）: ${alreadyOk}`)
  console.log(`  需要补 url                    : ${plans.length}`)
  console.log(`  找不到 url（无 FeedDoc）      : ${noUrl}`)
  console.log(`  Bot 订阅（不需要 url）        : ${skippedBot}`)
  for (const p of plans) {
    console.log(`    fill ${p.feedId}  (${p.entryCount} 条目)  ${p.url}`)
  }

  if (dryRun) {
    console.log("\n（dry run 到此为止。确认无误后加 --yes 执行）")
    return
  }

  // ── 执行 ──
  let filled = 0
  for (const p of plans) {
    const scope = createCouchDb(p.dbName)
    try {
      // 读改写：订阅文档是客户端也会写的，必须带 _rev
      const doc = await scope.get(subscriptionDocId(p.feedId)) as unknown as Record<string, unknown>
      await scope.insert({ ...doc, url: p.url } as never)
      filled += 1
    } catch (err) {
      console.warn(`  fill 失败 ${p.feedId}：${(err as Error)?.message ?? err}`)
    }
  }

  console.log(`\n补 url: ${filled}`)
  console.log("\n== 完成 ==")
  console.log("下一步：重启后端；这些源会在下一轮调度里按现有订阅开始抓。")
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err)
  process.exit(1)
})

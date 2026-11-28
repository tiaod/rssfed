import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import PouchDB from 'pouchdb'
import { usePouchDb } from '~/composables/usePouchDb'

/**
 * 订阅写入的**按 url 去重**。
 *
 * `feedId` 现在是随机的不透明 id（不再由 url 派生），所以「同一个源别订成两条」这件事
 * 不能再指望 `_id` 冲突。客户端尤其要自己查一遍：它本地可能有一条**还没同步上去**的订阅
 * （离线加的），服务端看不到它，`/discover` 就会给一个新 id —— 照写就会变成两个源。
 *
 * 这里用真实 PouchDB 跑 addSubscription：
 *   1. 新地址 → 写一条；
 *   2. 同地址（含带空白）→ 幂等返回，仍是 1 条；
 *   3. 不同地址 → 各自的 id 互不相同；
 *   4. bot 订阅不参与 url 去重。
 */

const H = vi.hoisted(() => {
  const uid = 'subdedupe-test'
  return {
    uid,
    dbPath: `/tmp/rssfed-test-${uid}`,
    timelineRefresh: async () => ({ accepted: true, completed: true, added: 0 })
  }
})

vi.mock('~/utils/localDbName', () => ({
  localDbName: (uid: string | null) => `/tmp/rssfed-test-${uid ?? 'guest'}`,
  syncedFeedsKey: (uid: string | null) => `rssfed-test-synced-${uid ?? 'guest'}`,
  lastTimelineCompactKey: (uid: string | null) => `rssfed-test-compacted-${uid ?? 'guest'}`,
  LEGACY_LOCAL_DB_NAMES: [],
  LEGACY_LOCAL_DB_PREFIXES: []
}))

vi.mock('~/composables/useCouchTargets', () => ({
  TIMELINE_ID: '__timeline__',
  useCouchTargets: () => ({
    remoteUrlForId: vi.fn(async () => { throw new Error('测试环境无远端') }),
    invalidate: vi.fn()
  })
}))

vi.mock('~/composables/useApi', () => ({
  useApi: () => ({ feeds: { subscriptions: vi.fn(async () => []) }, timeline: { refresh: () => H.timelineRefresh() } })
}))

vi.mock('~/stores/user', () => ({
  useUserStore: () => ({ user: { id: H.uid } })
}))

const testGlobals = globalThis as unknown as Record<string, unknown>
testGlobals.useNuxtApp = () => ({})

async function destroyDbs() {
  await new PouchDB(H.dbPath).destroy().catch(() => {})
}

let pouch: ReturnType<typeof usePouchDb>

/** 本地库里所有 feed 订阅（不含 bot） */
async function feedSubscriptions() {
  const db = await pouch.getUserDb()
  const res = await db.allDocs({ include_docs: true, startkey: 'subscription:', endkey: 'subscription:\uffff' })
  return res.rows
    .map((r) => r.doc as unknown as Record<string, unknown>)
    .filter((d) => d?.type === 'subscription' && d.kind !== 'bot')
}

beforeAll(async () => {
  await destroyDbs()
  pouch = usePouchDb()
})

afterAll(async () => {
  await (await pouch.getUserDb()).close().catch(() => {})
  await destroyDbs()
})

beforeEach(async () => {
  // 每个用例从空库开始
  const db = await pouch.getUserDb()
  const res = await db.allDocs({ startkey: 'subscription:', endkey: 'subscription:\uffff' })
  if (res.rows.length) {
    await db.bulkDocs(res.rows.map((r) => ({ _id: r.id, _rev: r.value.rev, _deleted: true })))
  }
})

describe('addSubscription 按 url 去重', () => {
  it('新地址：写入一条，url 被规范化', async () => {
    await pouch.addSubscription('id00000000000001', { url: '  https://new.example/rss  ', title: '新源' })

    const subs = await feedSubscriptions()
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({ feedId: 'id00000000000001', url: 'https://new.example/rss', title: '新源' })
  })

  it('同地址再订一次（服务端可能给了新 id）：幂等返回，仍是 1 条、id 不变', async () => {
    await pouch.addSubscription('id00000000000001', { url: 'https://dup.example/rss', title: '源' })
    // 模拟「本地有一条还没同步上去的订阅」→ 服务端认为是新源、回了另一个随机 id
    await pouch.addSubscription('id00000000000002', { url: 'https://dup.example/rss', title: '源（改名）' })

    const subs = await feedSubscriptions()
    expect(subs).toHaveLength(1)
    expect(subs[0]!.feedId).toBe('id00000000000001')
  })

  it('同址但带空白：也算同一个源', async () => {
    await pouch.addSubscription('id00000000000003', { url: 'https://pad.example/rss', title: '源' })
    await pouch.addSubscription('id00000000000004', { url: '   https://pad.example/rss   ', title: '源' })

    expect(await feedSubscriptions()).toHaveLength(1)
  })

  it('不同地址：两条各自独立（不会因为 id 随机就撞成一条）', async () => {
    await pouch.addSubscription('id00000000000005', { url: 'https://a.example/rss', title: 'A' })
    await pouch.addSubscription('id00000000000006', { url: 'https://b.example/rss', title: 'B' })

    const subs = await feedSubscriptions()
    expect(subs).toHaveLength(2)
    expect(subs.map((s) => s.feedId).sort()).toEqual(['id00000000000005', 'id00000000000006'])
  })

  it('bot 订阅有 url 也不参与 RSS 源的去重', async () => {
    await pouch.addBotSubscription('b1', { title: '机器人' })
    // bot 文档本身不带 url；这里断言它没被当成同址的 feed 订阅
    await pouch.addSubscription('id00000000000007', { url: 'https://bot.example/rss', title: '源' })

    expect(await feedSubscriptions()).toHaveLength(1)
  })
})

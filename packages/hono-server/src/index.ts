import 'dotenv/config'
import { serve } from "@hono/node-server"
import { randomUUID } from "node:crypto"
import { app } from "./app"
import {
  couchUrl,
  couchUser,
  couchPass,
  setProxySecret,
  ensureSystemDatabases,
} from "./couchdb/client"
import { verifyProxyAuthReady } from "./couchdb/proxy-auth"
import { shutdownFetchWorker } from "./workers"
import { shutdownTimelineMaintenance, startTimelineMaintenance } from "./workers/maintenance"
import { shutdownBots, ensureFedifySchema } from "./bots"
import { bootstrapAdminFromEnv } from "./bootstrap-admin"
import { startImageCacheGc } from "./images/cache-gc"
import { loadProxyHosts } from "./services/proxy-hosts"

const port = parseInt(process.env.PORT ?? "3001")

// ── 启动时配置 CouchDB Proxy Authentication ──

async function configureProxyAuth() {
  const base = couchUrl.replace(/\/+$/, "")
  const secret = process.env.COUCHDB_PROXY_SECRET || randomUUID()

  // 写入共享变量，供代理路由使用
  setProxySecret(secret)

  // CouchDB 配置 API 需要管理员凭证
  const basic = Buffer.from(`${couchUser}:${couchPass}`).toString("base64")

  const configs: Record<string, string> = {
    "chttpd_auth/proxy_use_secret": "true",
    "chttpd_auth/secret": secret,
    // 启用 proxy 认证 handler；term 格式：逗号分隔、不带方括号
    "chttpd/authentication_handlers": "{chttpd_auth, cookie_authentication_handler}, {chttpd_auth, proxy_authentication_handler}, {chttpd_auth, default_authentication_handler}",
    // 放宽附件大小上限（默认 1MB），容纳压缩后的 AVIF 正文图片
    "couchdb/max_attachment_size": "8388608",
  }

  for (const [key, value] of Object.entries(configs)) {
    await setCouchConfig(base, basic, key, value)
  }

  // CouchDB 只在启动时读取 chttpd/authentication_handlers（chttpd:set_auth_handlers/0
  // 把解析结果固化进 application env），刚写入的配置对运行中的进程无效，
  // 且 CouchDB 3.5 已没有 POST /_restart 可用。所以这里只做探测：
  // 没挂载就立刻把原因与修复动作写进日志，避免又表现成「前端空白」。
  await verifyProxyAuthReady({ base, authorization: `Basic ${basic}` })

  // 确保 _users 系统库存在（消除监听器报错噪音）
  await ensureSystemDatabases()
  console.log("[CouchDB Config] proxy auth configured")
}

/** 设置单条 CouchDB 配置：优先节点级 API，失败时回退到全局 API */
async function setCouchConfig(base: string, basic: string, key: string, value: string) {
  const nodeEndpoint = `${base}/_node/_local/_config/${key}`
  if (await putCouchConfig(nodeEndpoint, basic, value)) return

  const fallbackEndpoint = `${base}/_config/${key}`
  if (!(await putCouchConfig(fallbackEndpoint, basic, value))) {
    console.warn(`[CouchDB Config] Failed to set ${key}`)
  }
}

/** PUT 配置值到 CouchDB；HTTP 状态码非 2xx 或网络异常时返回 false */
async function putCouchConfig(endpoint: string, basic: string, value: string): Promise<boolean> {
  try {
    const res = await fetch(endpoint, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${basic}`,
      },
      body: JSON.stringify(value),
    })
    if (!res.ok) {
      console.warn(`[CouchDB Config] PUT ${endpoint} -> ${res.status} ${res.statusText}`)
      return false
    }
    return true
  } catch (err) {
    console.warn(`[CouchDB Config] PUT ${endpoint} failed:`, err)
    return false
  }
}

// ── 启动 ──

const server = serve({ fetch: app.fetch, port })

configureProxyAuth().then(() => {
  console.log("CouchDB proxy auth ready")
}).catch((err) => {
  console.error("Failed to configure CouchDB proxy auth:", err)
})

// 环境变量引导创建管理员（幂等：已存在则跳过），失败不影响服务启动
bootstrapAdminFromEnv().catch((err) => {
  console.error("Failed to bootstrap admin:", err)
})

// Fedify 专用 schema 必须先于它首次建表而存在（Fedify 只建表、不建 schema）。
// 失败不阻塞启动：真正用到 KV 时会再次报错，这里先把原因打出来。
ensureFedifySchema().then(() => {
  console.log("[Fedify] schema ready")
}).catch((err) => {
  console.error("Failed to ensure Fedify schema:", err)
})

// 抓取代理域名名单：管理员在后台改过就以数据库为准，否则用环境变量兜底。
// 失败不阻塞启动（读库异常时保持 env 那份，与未接数据库前行为一致）。
loadProxyHosts().then((hosts) => {
  console.log(`[ProxyHosts] 生效名单：${hosts.length ? hosts.join(", ") : "（不限制，配了代理则全局走）"}`)
}).catch((err) => {
  console.error("Failed to load proxy hosts:", err)
})

// 图片缓存（抓取去重的中间产物）按 IMAGE_CACHE_TTL_DAYS 定期清理：异步跑，不阻塞启动
startImageCacheGc()

// 定时维护：休眠用户暂停抓取 + 每 (owner × 源) 的自适应保留条数（见 workers/maintenance.ts）
startTimelineMaintenance()

console.log(`Server running on http://localhost:${port}`)

async function shutdown() {
  console.log("Shutting down gracefully...")
  server.close()
  shutdownTimelineMaintenance()
  await Promise.allSettled([shutdownFetchWorker(), shutdownBots()])
  process.exit(0)
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

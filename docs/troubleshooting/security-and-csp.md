# CSP 与安全

[← 排障索引](README.md)

CSP 下发（Caddy/nuxt-security/nonce）、`unsafe-eval` 让列表变空、链接与地址校验。

## 加 CSP 时两个 Caddy 头互相覆盖，策略静默失效

- **现象**：`deploy/Caddyfile` 里明明写了完整的 Content-Security-Policy，但浏览器
  DevTools 里只有 `frame-ancestors 'none'` 那一条 —— 脚本/连接等指令**根本没发出去**。
  更糟的是页面看起来一切正常（因为那一条本来就无害）。
- **原因**：Caddy 的 `header` 指令对**同一个响应头**是覆盖语义，不是追加。
  实测：全局 `header { ... }` 里写一条 CSP、再用 `header @matcher` 写另一条，
  带 matcher 的那条会被全局那条盖掉 —— 顺序与具体路径无关，全局块里的值永远最后生效。
- **为什么难发现**：`caddy validate` 只检查语法，**不会**告诉你两条 header 在打架；
  而浏览器只会执行最后收到的那一条（多条同名 CSP 头其实会被取交集，但这里压根没发出来）。
- **解法**：用**互补 matcher** 分发，两个 `header` 各管一段，互不重叠（清单收敛见 [Caddyfile 的路径清单被写三遍](#caddyfile-的路径清单被写三遍已经漂移过)）：
  ```caddyfile
  @not_pages path /api/* /mcp ... /admin/* /favicon.ico
  @nuxt_pages not path /api/* /mcp ... /admin/* /favicon.ico
  header @nuxt_pages  Content-Security-Policy "<完整策略，含 frame-ancestors>"
  header @not_pages   Content-Security-Policy "frame-ancestors 'none'"
  ```
  两份 matcher 必须**严格互补**，否则会出现既不匹配页面、也不匹配接口的路径（谁都拿不到 CSP）。
  这份后端路径清单与 `@backend` 保持一致 —— 改一处要同步三处。
- **怎么验证的**：把真实 Caddyfile 跑成容器、反代到真实 Nuxt，逐个路径 `curl -I`
  看实际下发的是哪一条；再用无头 Chrome 打开页面确认内联脚本仍然执行
  （`window.__NUXT__` 存在、`class="light"` 被内联脚本加上）。
  只跑 `caddy validate` 会漏掉这类问题。

## 为什么 Caddyfile 的 CSP 里还留着 'unsafe-inline'

> 现状：Nuxt 侧已用 nuxt-security 注入 nonce（见下面[「用 nuxt-security 补 nonce」](#用-nuxt-security-补-nonce替代-unsafe-inline)），
> Caddy 这条**只是兜底**，不再是唯一防线。两者叠加时浏览器取交集，实测更严者生效。

- **不是偷懒**：Nuxt SSR 的每个页面都输出 **6 个内联可执行脚本**（不是 JSON-LD）：
  1. `rssfed-site-settings` 的 localStorage 预读（首屏防白闪）
  2. `__NUXT_DEVTOOLS_TIME_METRIC__`
  3. nuxt-color-mode 的同步执行（防深浅色闪烁）
  4. `window.__NUXT__` 的 config 赋值
  5. / 6. 两个 `application/json` payload
- **实测**：用无头 Chrome 验证，`script-src 'self'`（不带 unsafe-inline）会让 1~4
  全部不执行 —— 页面还能渲染，但色彩模式不生效、`__NUXT__` 缺失、首屏白闪回来。
- **要收掉它只能上 nonce**：nonce 必须在**生成 HTML 的那一刻**注入，而 Caddy 是流式反代、
  拿不到 Nuxt 的渲染上下文。可行路线是引入 nuxt-security 之类在 Nitro 层改写，
  那是另一个量级的改动。
- **所以收益放在其它指令上**：`object-src 'none'`、`base-uri 'self'`、
  `form-action 'self'`、`frame-ancestors 'none'`、`connect-src 'self'`。
  其中 `base-uri` 对 XSS 是实打实的加成（防 `<base>` 劫持页面内所有相对地址）。
- **connect-src 'self' 的前提**：生产 compose 把 `NUXT_PUBLIC_API_BASE_URL` /
  `NUXT_PUBLIC_AUTH_BASE_URL` 都设成 `${PUBLIC_URL}`（同域）。dev 是 3000/3001 分端口，
  这条会拦掉登录态查询 —— 但 `deploy/Caddyfile` 只在生产反代里生效，dev 不经 Caddy。
  实测时在 dev 栈上确实看到 `connect-src 'self'` 拦掉 `localhost:3001/api/auth/get-session`，
  属预期，不是缺陷。
- **frame-src 没有枚举那 24 个播放器白名单**：白名单由管理员在后台维护、会变，
  写死在 Caddyfile 里会与运行时配置漂移。实际拦截已在前端 `resolveIframeSrc`
  完成（见 `utils/iframePolicy.ts`），所以这里放宽到 `https:`。

## Caddyfile 的路径清单被写三遍，已经漂移过

- **现象**：没有报错。但联邦兜底路径 `/users/*`、`/inbox`、`/inbox/*` 被当成"页面"
  套上了完整 CSP（而它们本该走非页面分支）；或者更糟 —— 某条路径既不匹配页面、
  也不匹配接口，于是**谁都拿不到 CSP**。
- **原因**：这份后端路径清单在文件里要被用三次：决定反代给谁（`@backend`）、
  决定谁拿完整 CSP（`@nuxt_pages`）、以及它的补集（`@not_pages`）。
  三处各写一遍必然漂移 —— 实际就已经漂了一处：`@backend` 比另外两处多出
  `/users/* /inbox /inbox/*`。
- **解法**：收敛成一个 `(backend_routes)` snippet，站点块里 `import` 一次展开，
  三个 matcher 由它同时给出。
- **Caddy 的三个限制**（都实测过，决定了只能这么写）：
  1. **matcher 不能定义在全局作用域** —— 会报
     `request matchers may not be defined globally, they must be in a site block`。
     所以 snippet 要定义在全局（snippet 本身合法），由站点块里的 `import` 展开；
  2. snippet **必须先定义后引用**，否则报 `File to import not found`；
  3. `{args[0]}` 这类占位符**不会**展开成一个路径列表 —— 整串会被当成单个字面量
     （实测 adapt 出来的 JSON 里就是一个带空格的字符串）。所以没法用"传参"复用清单。
- **为什么不用独立文件**：`docker-compose.prod.yml` 只挂载了 `./deploy/Caddyfile`
  这一个文件。新增 fragment 文件就要同步改 compose 挂载，而这正是之前
  「宿主机缺文件 → CouchDB 反复崩溃 → 整站 502」那类事故的诱因
  （见 [deployment.md](deployment.md) 的「整站 502」）。**内联 snippet 不引入新的挂载面**，是这里的关键考量。
- **怎么验证的**：`caddy validate` 只保证语法；行为要靠真的跑起来 ——
  起 Caddy 容器反代真实 Nuxt，逐路径 `curl -I` 看拿到的是哪一条 CSP，
  并确认 `/api/health` 返回 Hono 的 JSON、`/welcome` 含 `__NUXT_DATA__`。

## 用 nuxt-security 补 nonce（替代 'unsafe-inline'）

- **为什么需要**：Caddy 是流式反代、拿不到 Nuxt 的渲染上下文，没法给 SSR 输出的
  6 个内联脚本打 nonce，只能放行 `'unsafe-inline'` —— 那等于脚本防护基本没生效。
- **解法**：`nuxt-security` 的 `40-cspSsrNonce` 插件挂在 Nitro 的 `render:html` 上，
  在 HTML 生成时给每个 `<script>` / `<style>` / `<link>` 打 nonce，并把同一个值写进
  CSP 头。这正好是 Caddy 做不到的那一步。
- **关键原理**：按 CSP3，`script-src` 里只要出现 `'nonce-xxx'`，同一策略内的
  `'unsafe-inline'` 就被忽略。所以 `nuxt.config.ts` 里**不写** unsafe-inline。
- **两条 CSP 同时存在会怎样**（实测，别凭直觉）：浏览器对**多个** CSP 头取**交集**：
  | 场景 | 内联脚本 |
  | --- | --- |
  | 只发 Caddy 的 `'unsafe-inline'` | 可执行 |
  | 只发 Nuxt 的 nonce 策略 | 被拦 |
  | 两条同时发（顺序无关） | **被拦** |
  → 所以 Caddy 那条的 `'unsafe-inline'` **不会架空** nonce 策略，它只是 Nuxt 渲染失败
  （没有 nonce 头）时的兜底。不要为"看起来干净"删掉它。
- **踩过的两个坑**：
  1. **`upgrade-insecure-requests` 会继承默认值**。传的 `contentSecurityPolicy` 对象是
     **浅合并**进默认 config 的，默认里它是 `true`，不显式写 `false` 就会带上 ——
     本地 http 试跑时浏览器把同源资源全升级成 https，整站打不开。
     第一次验证时确实在 CSP 头里看到它，漏了这条。
  2. **选项名要照 `ModuleOptions` 写**。SRI 那个叫 `sri` 而不是 `subresourceIntegrity`，
     写错 `nuxt typecheck` 会报 TS2353。
- **dev 的 connect-src**：前后端分端口，登录态查询走 `localhost:3001`。不额外放行会
  **登录不上**（better-auth 的 `/api/auth/get-session` 被拒，按钮点了没反应）。
  所以 `connect-src` 在 isDev 时追加 `backendOrigin`；生产产物里只有 `'self'`
  （已 grep 构建产物确认，dev 的 origin 不会漏进去）。
- **只开非ce 相关能力**：nuxt-security 默认还开 rateLimiter / requestSizeLimiter /
  xssValidator / csrf / sri / corsHandler / allowedMethodsRestricter，全部显式关掉。
  理由：限流在反代层考虑（在 Nuxt 层加内存 LRU 限流，多副本时失真且影响 PouchDB
  的大量小请求）；上传/表单走 Hono，到不了 Nuxt；SRI 会与 SW 预缓存清单的版本机制打架。
- **验证方式**：`curl -I` 看 CSP 头里有 nonce 且无 upgrade-insecure-requests；
  数页面里 `nonce="..."` 的个数；再用无头 Chrome 确认 `window.__NUXT__` 存在、
  `class="light"` 被内联脚本设置、CSP 违规数为 0。生产产物另外起
  `node .output/server/index.mjs` 验一遍（dev 能跑不代表 build 产物对）。
- **构建内存**：`npx nuxt build` 在本机默认 heap 下会 OOM（7.9G 机器、Node 默认约 2G），
  加 `NODE_OPTIONS=--max-old-space-size=6144` 可过。CI 的 runner 内存更大；
  但本地要构建映像时得记得这条。

## 条目链接是 `javascript:` 时能成为同源 XSS 的一次点击

- **现象**：没有报错。恶意源的 `<link>javascript:alert(document.domain)</link>`
  原样落库，客户端把它当 `<a href>` 用。
- **原因**：条目 `link` 在 `parser.ts` 里是 `link: item.link` 原样透传。客户端
  `EntryDetail.vue` 的标题链接、`EntryToolbar` 的「阅读原文」、`useEntryShortcuts` 的
  `window.open` 都直接吃 `entry.url`，**不经过 DOMPurify** —— 净化只作用于 `content`
  那段 HTML，`url` 是独立字段。点中即是登录态，能直接打 `/api/couchdb/proxy/*`。
- **同类入口：`feed.image`**。`parsed.image?.url` 原样进 FeedDoc（`feed-doc.ts`），再被客户端
  三处 `<UAvatar :src>` 消费。危害比 link 低（`<img src="javascript:">` 现代浏览器不执行脚本），
  但它是同一个根因、同一个入口，也已经一并过 `safeLink`。
- **解法**：服务端 `safeLink()` 统一只放行 http/https（Atom 在 `findAtomLink` 出口过滤，
  因为调用点用的是 `findAtomLink(a) ?? findAtomLink(b)` 回退写法，只在调用点包容易写错）。
  在服务端置空比在每个渲染点补白名单可靠：新增渲染点不会重新引入问题。
  客户端 `EntrySocialItem.vue` 补了 `v-if="entry.url"`（`:to=""` 会被解析成当前页，
  点一下等于重新加载列表 —— 与 `EntryToolbar` 同一口径）。

## 编辑订阅源时能存进非法地址 / `javascript:` 链接

- **现象**：把 `url` 改成 `abc`、把 `siteUrl` 改成 `javascript:alert(1)` 能存进去；
  之后抓取一直失败，或点「访问网站」执行了脚本。
- **现状**：**这个入口已经没了** —— `url` / `siteUrl` / `image` 不再接受用户修改。
  `PATCH /api/feeds/subscriptions/:feedId` 只收 `title` / `category`
  （见 `services/feeds.ts` 的 `updateUserSubscription`）；抓取地址与展示字段由抓取路径从
  订阅文档和解析结果维护。
- **但校验仍然必须存在，而且理由更强了**：订阅文档里的 `url` 是**客户端可写**的
  （PouchDB 双向同步），用户能绕过所有接口直接改本地库再同步上来。所以：
  - 写入路径（`POST /api/feeds/discover` / `subscriptions`）过一遍 `assertFetchableUrl`；
  - **抓取路径每次再验一遍**（`rss/parser.ts` 的 `fetchFeed` 第一句，含重定向逐跳校验），
    这是真正兜底的那道 —— 不能因为"写入时校验过"就跳过。
  校验规则见 `rss/ssrf-guard.ts`（内网/环回/链路本地/云元数据地址全拦）。

## 时间线/单源页列表空着，但同步计数在涨、右栏显示本地有几千条

- **现象**：时间线（以及单源 / 分组 / 「只看未读」）显示「暂无条目，先订阅一些 RSS 源吧」，而同一页面上「已同步 N 条」在涨、右栏「本站缓存」几百 MB；订阅列表正常、文章详情也能打开。**加 CSP 之后才出现**。
- **原因**：本地条目列表**只**走 PouchDB 的 map view（见 [utils/localViews.ts](../../packages/nuxt-client/app/utils/localViews.ts)），而 map 函数在设计文档里存的是**字符串**，复制到浏览器后要用 `new Function` 现场编译（pouchdb 的 `scopeEval`）。CSP 的 `script-src` 里没有 `'unsafe-eval'` 时这一步抛 `EvalError`，`queryViewFrom` 的 catch 把它吞成空数组 —— 于是「库里几千条」和「列表空态」在界面上完全一样。
- **定位**：看 IndexedDB。主库 `_pouch_rssfed-timeline-*` 有文档，但 `-mrview-*` 索引库里 `document-store` 是 **0 行**，即索引从来没建成功过。这个对比是决定性的（同步正常也会建 mrview 库，但行数会是条目数量级）。
- **注意两处 CSP 都要改**：浏览器对多个 `Content-Security-Policy` 头取**交集**，Nuxt（`nuxt.config.ts` 的 `security.headers.contentSecurityPolicy`）与 Caddy（`deploy/Caddyfile` 的 `@nuxt_pages`）各发一条，只改一处等于没改。改完 `script-src` 里要能看到 `'unsafe-eval'`：
  ```bash
  curl -sI http://localhost:3000/ | grep -i content-security-policy
  ```
- **防复发**：[cspEval.test.ts](../../packages/nuxt-client/app/__tests__/utils/cspEval.test.ts) 对两处配置都做字面量断言，删掉 `'unsafe-eval'` 会直接让 CI 红。

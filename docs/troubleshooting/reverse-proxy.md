# 反向代理与路由

[← 排障索引](README.md)

路径分流、联邦端点 404、图标接口被 `/api/*` 抢走、图标名校验脚本。

## https 页面上附件地址是 `http://`，图片被浏览器拦截

- **现象**：头像上传成功，`avatarUrl` 返回 `http://<域名>/api/files/...`。
- **原因**：`avatar.ts` 用 `new URL(c.req.url).origin` 拼 URL，反代之后 Node 适配器拿到的协议仍是 http。
- **解法**：优先取配置的对外地址（`BOTS_BASE_URL` / `BETTER_AUTH_URL`），都没配才回退到请求 origin。

## 只转 `/api/*` 会让联邦功能整体 404

- **原因**：Hono 除 `/api/*` 外，还用 `app.all("*")` 兜底承载 ActivityPub 端点。
- **解法**：反代必须同时转发 `/mcp`、`/mcp/*`、`/.well-known/*`、`/nodeinfo/*`、`/ap/*`、`/@*`（规则见 [deploy/Caddyfile](../../deploy/Caddyfile)）。`/users/*`、`/inbox` 是 Fedify 默认路由与共享 inbox，当前未启用、实测 404，留着只为将来启用时不至于又漏。`/mcp` 不能做 301/307，否则 MCP 客户端跟随跳转会丢掉 `Authorization` 头。

## webfinger 正常但 actor 取不到：反代漏放行 `/ap/*`

- **现象**：Mastodon 里能搜到 bot 账号，但账号加载不出来、无法关注、收不到投递；站点首页与 `/api/*` 一切正常，极易误判成联邦代码有问题。
- **原因**：BotKit 的 actor 真实路径是 **`/ap/actor/{username}`**，而反代 matcher 放行的是**后端并不存在的 `/users/*`**（实测 404）。webfinger 走已放行的 `/.well-known/*`，照常返回 200 并给出 `/ap/actor/...` 链接，外部实例回来取时才落到 Nuxt 上 404。
- **解法**：反代 matcher 必须包含 `/ap/*`（以及 profile 页的 `/@*`），改完 `caddy reload`，用这条确认：
  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' -H 'Accept: application/activity+json' \
    https://<域名>/ap/actor/<bot名>     # 必须 200；返回形如 {"statusCode":404,...} 的 JSON 就是漏了
  ```
- **记录**：上线验收实测踩到，详见 [cloud-deployment-todo.md](../cloud-deployment-todo.md)。

## 页面文字正常但图标整片空白：`/api/*` 抢走了 Nuxt 的图标接口

- **现象**：页面文字都在，但所有 lucide 图标空白；控制台里 `/api/_nuxt_icon/lucide.json?icons=...` 返回 404 `404 Not Found`（`content-type: text/plain`、带 `access-control-allow-credentials`，是 Hono 的 404 而不是 Nuxt 的）。
- **原因**：`@nuxt/icon` 的图标 API 挂在 Nitro 上（**`/api/_nuxt_icon/:collection`**，本项目唯一一条 `/api` 前缀的 Nitro 路由），反代的 `path /api/*` 把它一并甩给 Hono → 后端没有该路由返回 404；SSR 只输出 `<span class="iconify i-lucide:xxx">`，图标数据由客户端另取，取不到就整片空白。
- **解法**：在 `@backend` 那条 `reverse_proxy` **之前**放行（顺序不能反，Caddy 同指令按书写顺序匹配）：
  ```
  @nuxt_icon path /api/_nuxt_icon /api/_nuxt_icon/*
  reverse_proxy @nuxt_icon web:3000
  ```
  改完 `caddy reload`，用 `curl -s -o /dev/null -w '%{http_code}\n' 'https://<域名>/api/_nuxt_icon/lucide.json?icons=refresh-cw'` 验证：返回 200 且是 `application/json` 才算修好；只改前端重新构建没用。
- **另**：前端已开 `icon.clientBundle`（`nuxt.config.ts`），图标数据编译期内联进 bundle，客户端不再请求这个接口；上面的放行规则仍建议保留，将来有没进 bundle 的图标名时还会回退到它。

## 大部分图标显示、个别不显示：图标名写在 `.ts` 里，没进 client bundle

- **现象**：线上「切换视图」菜单只有「博客文章」一项有图标，其余五项空白；同一个菜单里其余 UI 图标都正常。
- **原因**：`clientBundle.scan: true` 的默认 glob 是 `**/*.{vue,jsx,tsx,md,mdc,mdx,yml,yaml}`，**不含 `.ts`**。六个版式图标的定义在 [listViews.ts](../../packages/nuxt-client/app/utils/listViews.ts)（.ts 文件），扫描不到；只有 `i-lucide-newspaper` 恰好也写在 .vue 里才进了 bundle。线上客户端再回退请求 `/api/_nuxt_icon/lucide.json`，被反代分流给后端 404，于是只有这一项有图标。
- **解法**：`scan` 改成显式 glob，补上 ts/mts/js/mjs（见 [nuxt.config.ts](../../packages/nuxt-client/nuxt.config.ts)）。`nuxi prepare` 后确认 `.nuxt/nuxt-icon-client-bundle.mjs` 里有这些名字即可，无需起浏览器。

## 两个「创建机器人」按钮的图标一直不显示：图标名在 lucide 里不存在

- **现象**：[bots/index.vue](../../packages/nuxt-client/app/pages/bots/index.vue)、[bots/explore.vue](../../packages/nuxt-client/app/pages/bots/explore.vue) 的按钮图标空白，与网络、反代、离线状态都无关。
- **原因**：写的是 `i-lucide-bot-plus`，而 lucide 里只有 `bot` / `bot-message-square` / `bot-off`，**没有 `bot-plus`**。开了 `clientBundle` 后这类错误会让构建直接失败，反而更容易发现。
- **解法**：换成集合里存在的图标（本次改为 `i-lucide-plus`）；全量校验脚本见[下一条](#图标名全量校验改了图标或升级图标集后跑一次)。

## 图标名全量校验（改了图标或升级图标集后跑一次）

```bash
node - <<'JS'
const fs=require('fs'),path=require('path')
const cols=fs.readdirSync('node_modules/@iconify-json')
const data=Object.fromEntries(cols.map(c=>[c,JSON.parse(fs.readFileSync(`node_modules/@iconify-json/${c}/icons.json`,'utf8'))]))
const RE=new RegExp(`i-(${cols.join('|')})-([a-z0-9-]+)`,'g')
const walk=(d,acc=[])=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);e.isDirectory()?walk(p,acc):/\.(vue|ts|js|mjs)$/.test(e.name)&&acc.push(p)}return acc}
for(const f of walk('packages/nuxt-client/app'))
  for(const m of fs.readFileSync(f,'utf8').matchAll(RE))
    if(!(m[2] in data[m[1]].icons)&&!(m[2] in (data[m[1]].aliases||{})))console.log(`无效图标 ${m[0]} → ${f}`)
JS
```

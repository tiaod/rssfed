# 离线、Service Worker 与 PWA

[← 排障索引](README.md)

断网打不开、新版本不生效、离线数据为空、装到手机与图标。

## 断网后页面完全打不开（连壳都没有）

- **现象**：断网后访问站点是浏览器的「无法访问此网站」，不是应用内的离线提示。
- **原因**：`public/sw.js` 没注册或注册失败。**开发环境故意不注册**（`import.meta.dev` 短路，否则缓存优先会挡住 HMR），要看离线效果必须跑生产构建：`pnpm --filter @rssfed/nuxt-client build && node packages/nuxt-client/.output/server/index.mjs`。
- **排查**：DevTools → Application → Service Workers，应看到 `/sw.js` 处于 activated；Cache Storage 里应有 `rssfed-<构建号>` 且条目数 ≈ 60。另确认 `/sw.js` 与 `/sw-manifest.json` 能直接打开（反代别拦这两条路径）。
- **注意**：SW 只在安全上下文生效（HTTPS 或 localhost）。**前面若套了 CDN，要给 `/sw.js` 禁用缓存**，否则更新永远下不来。

## 部署了新版本，页面还是旧的

- **原因与解法**：SW 更新后不会立刻接管，页面弹「有新版本可用」，点刷新才切换 —— 刻意不自动 `skipWaiting`，否则新版一激活就清旧缓存、让还在用旧页面的标签页白屏（见 [offline-and-pwa.md](../offline-and-pwa.md)）。
- 提示一直不出现，多半是 `/sw.js` 被中间层缓存了（见[上一条](#部署了新版本页面还是旧的)）。

## 离线打开某个页面，看到的是「当前处于离线状态」

- **说明**：该路径之前没访问过，SW 没有同路径 HTML，回退到预渲染的离线外壳 `/offline`（回退链见 [offline-and-pwa.md](../offline-and-pwa.md)）；客户端接管后一般会按地址栏 URL 渲染真实页面，数据还没同步到本机就停在外壳上。
- 想让某个入口离线必达，在线时至少访问一次即可（HTML 会被缓存）。

## 离线时数据是空的

- **数据不在 Service Worker 里**：条目、订阅、已读/收藏都在浏览器 PouchDB（IndexedDB）。新设备/新浏览器首次必须联网同步一次，之后才有离线内容；SW 只负责让页面能打开。
- 清过浏览器站点数据、或换过浏览器配置，都会丢掉本地库，需要重新联网同步。

## 手机上「添加到主屏幕」后图标是网页截图、打开还带地址栏

- **现象**：iOS 加完主屏幕后图标是页面缩略图，点开仍是带 Safari 地址栏的普通网页。
- **原因**：`<link rel="manifest">` 没被读到（404 或路径跨域），iOS 退化成「页面截图当图标 + 普通浏览器窗口打开」（为什么必须静态同源见 [offline-and-pwa.md](../offline-and-pwa.md)）。
- **排查**（**必须用站点自身的同源地址**）：

  ```bash
  curl -sI https://你的域名/api/site-settings/manifest.webmanifest   # 期望 200 application/manifest+json
  curl -s  https://你的域名/api/site-settings/manifest.webmanifest   # 看 name / icons 是否来自站点配置
  curl -sI https://你的域名/api/site-settings/icon/512.png           # 期望 200 image/png
  ```

- **反代**：三条路径都在 `/api/site-settings` 下，落在既有 `/api/*` 规则内；若把 manifest 改挂到域名根下（`/manifest.webmanifest`），必须同步加转发，否则会落到 Nuxt 上 404。
- **开发环境**：前后端分端口（3000 / 3001），靠 `nuxt.config.ts` 的 `nitro.routeRules` 把 `/api/site-settings/**` 代理到后端。⚠️ 规则**必须保持精确前缀**：写成 `/api/**` 会连带抢走 `/api/_nuxt_icon/*`，导致图标整片空白（见 [reverse-proxy.md](reverse-proxy.md) 的「页面文字正常但图标整片空白」）。

## 图标装上后显示异常，或干脆装不上

- **尺寸不符是最常见原因**：manifest 声明 `512x512` 而实际输出别的像素时，Chrome **静默丢弃**该图标，表现为「manifest 看着完全正确，但安装入口不出现」。核对实际像素：

  ```bash
  curl -s https://你的域名/api/site-settings/icon/512.png -o /tmp/i.png && file /tmp/i.png
  ```

- **Android 图标边缘被裁**：maskable 不能拿普通方图顶替 —— 用 `/api/site-settings/icon/maskable-512.png`。
- **iOS 图标发黑**：iOS 把透明区域填黑，apple-touch 图标必须不透明 —— 用 `/api/site-settings/icon/apple-touch-180.png`。
- **改了配置但手机上还是旧图标**：已安装的 PWA 会缓存图标，需要先移除再重新「添加到主屏幕」。

## 改了站点设置，manifest 没更新

- manifest 响应是 `Cache-Control: no-cache` + ETag，浏览器每次带 `If-None-Match` 验证，正常应立即生效。
- 图标 URL 带 `?v=<配置版本>`，配置一变 URL 就变、绕开长缓存；不带 `v` 的手工访问只短缓存 5 分钟（机制见 [offline-and-pwa.md](../offline-and-pwa.md)）。
- 若中间层 CDN 强行缓存了 `/api/site-settings/*`，需要为该路径放行或缩短 TTL。

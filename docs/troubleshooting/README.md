# 踩坑记录

按现象组织，便于搜索。每条记录**现象 → 原因 → 解法**。机制与设计取舍见 [ARCHITECTURE.md](../../ARCHITECTURE.md)、[offline-and-pwa.md](../offline-and-pwa.md)。

正文按领域拆在本目录下的单份文件里，本页是索引。**不要通读**：不确定归哪一份时直接搜现象里的那串字，
标题就是现象本身。

```bash
rg -n 'Database does not exist' docs/troubleshooting/   # 搜现象
rg -n '^## ' docs/troubleshooting/                      # 只看标题
```

| 文件 | 收录什么 |
| --- | --- |
| [`build-and-env.md`](build-and-env.md) | 构建产物、容器内跑脚本、`.env` 何时生效、lint 的覆盖范围、本地开发环境的坑。 |
| [`couchdb.md`](couchdb.md) | 代理认证、库名与库寻址、PouchDB 同步的 404 / 400 / 401、换账号串数据。 |
| [`fetching.md`](fetching.md) | 调度与防重入、限流与退避、SSRF 防护、解析失败与放弃、重定向与 Set-Cookie、403 与人机验证页、编码、图片与出网流量。 |
| [`security-and-csp.md`](security-and-csp.md) | CSP 下发（Caddy / nuxt-security / nonce）、`unsafe-eval` 让列表变空、链接与地址校验。 |
| [`reverse-proxy.md`](reverse-proxy.md) | 路径分流、联邦端点 404、图标接口被 `/api/*` 抢走、图标名校验脚本。 |
| [`frontend.md`](frontend.md) | 阅读弹窗（选中 / 关闭 / 翻页浮钮位置）、iframe 排版、同步进度条的形态与闪烁、顶部与左下角状态不一致、同步提示条的残留与卡顿。 |
| [`pwa-and-offline.md`](pwa-and-offline.md) | 断网打不开、新版本不生效、离线数据为空、装到手机与图标。 |
| [`database-and-storage.md`](database-and-storage.md) | `drizzle-kit push` 的破坏性行为、表结构没生效、S3 桶。 |
| [`deployment.md`](deployment.md) | 服务器网络与内存、migrate 退出码 0 但没生效、整站 502 的事故链。 |
| [`removed-mechanisms.md`](removed-mechanisms.md) | 旧模型（共享源库 / 复制扇出 / 水位 / 孤儿源 / 双库）留下的现象、残留数据与处置脚本。**这些机制已不存在，只在遇到存量数据时才有用。** |

## 目录

### [构建、启动与环境变量](build-and-env.md)

构建产物、容器内跑脚本、`.env` 何时生效、lint 的覆盖范围、本地开发环境的坑。

- [`node dist/index.js` 报 `ERR_MODULE_NOT_FOUND`](build-and-env.md#node-distindexjs-报-err_module_not_found)
- [容器里跑临时脚本报 `ERR_MODULE_NOT_FOUND`](build-and-env.md#容器里跑临时脚本报-err_module_not_found)
- [改了 `.env.production` 却不生效](build-and-env.md#改了-envproduction-却不生效)
- [未知的 `STORAGE_DRIVER` 静默走了别的后端](build-and-env.md#未知的-storage_driver-静默走了别的后端)
- [示例配置与真实环境脱节](build-and-env.md#示例配置与真实环境脱节)
- [`pnpm lint` 一直存在却没人执行，债务静默累积](build-and-env.md#pnpm-lint-一直存在却没人执行债务静默累积)
- [单测本地过、CI 超时：测试悄悄连了本机的 Redis](build-and-env.md#单测本地过ci-超时测试悄悄连了本机的-redis)
- [跑 e2e 报 `Executable doesn't exist at ~/.cache/ms-playwright/...`（README 却说自动接好了）](build-and-env.md#跑-e2e-报-executable-doesnt-exist-at-cachems-playwrightreadme-却说自动接好了)
- [`git push` 报 `Bad owner or permissions on /etc/ssh/ssh_config.d/...`](build-and-env.md#git-push-报-bad-owner-or-permissions-on-etcsshssh_configd)
- [dev compose 的服务绑在 `0.0.0.0`，局域网可直连](build-and-env.md#dev-compose-的服务绑在-0000局域网可直连)

### [CouchDB 与用户库](couchdb.md)

代理认证、库名与库寻址、PouchDB 同步的 404 / 400 / 401、换账号串数据。

- [server 报 `You are not a server admin`，CouchDB 代理认证配置失败](couchdb.md#server-报-you-are-not-a-server-admincouchdb-代理认证配置失败)
- [登录后看不到任何订阅内容，`/api/couchdb/proxy/*` 全部 401](couchdb.md#登录后看不到任何订阅内容apicouchdbproxy-全部-401)
- [控制台刷 `GET /api/couchdb/proxy/` 404（数量≈订阅数+1）](couchdb.md#控制台刷-get-apicouchdbproxy-404数量订阅数1)
- [同步时 `.../proxy/<库名>/_local/<id>` 返回 404](couchdb.md#同步时-proxy库名_localid-返回-404)
- [同步成片 `400 invalid_database`：前端还是旧版本](couchdb.md#同步成片-400-invalid_database前端还是旧版本)
- [同步全报 `Database does not exist`：库名还登记着，库却没了](couchdb.md#同步全报-database-does-not-exist库名还登记着库却没了)
- [约 1/64 的源「订阅在、队列在跑、这个源永远抓不动」：feedId 以下划线开头](couchdb.md#约-164-的源订阅在队列在跑这个源永远抓不动feedid-以下划线开头)
- [某个订阅源的页面永远是「暂无条目」，但源站明明有文章](couchdb.md#某个订阅源的页面永远是暂无条目但源站明明有文章)
- [同步弹层里「本站缓存」比「云端库」大很多（有时接近一倍）](couchdb.md#同步弹层里本站缓存比云端库大很多有时接近一倍)
- [同一浏览器换账号后，看到（并写进了）上一个账号的数据](couchdb.md#同一浏览器换账号后看到并写进了上一个账号的数据)

### [抓取链路](fetching.md)

调度与防重入、限流与退避、SSRF 防护、解析失败与放弃、编码、图片与出网流量。

- [条目没有配图：抓取时图片压缩失败](fetching.md#条目没有配图抓取时图片压缩失败)
- [订阅源/正文图片指向内网地址：SSRF 防护](fetching.md#订阅源正文图片指向内网地址ssrf-防护)
- [抓取直连没走受保护的 agent（SSRF 防护整体失效）](fetching.md#抓取直连没走受保护的-agentssrf-防护整体失效)
- [调度重叠：上一轮没跑完，`setInterval` 又进来一轮](fetching.md#调度重叠上一轮没跑完setinterval-又进来一轮)
- [被源站限流后仍按自己的节奏敲门（`Retry-After` / `<ttl>` 被忽略）](fetching.md#被源站限流后仍按自己的节奏敲门retry-after--ttl-被忽略)
- [坏源永久重试：解析失败从不放弃](fetching.md#坏源永久重试解析失败从不放弃)
- [同一个站被同时打：`FETCH_CONCURRENCY` 不限「打谁」](fetching.md#同一个站被同时打fetch_concurrency-不限打谁)
- [「已存在条目不更新」：先统计了一轮，再按数据决定写回](fetching.md#已存在条目不更新先统计了一轮再按数据决定写回)
- [调度成为瓶颈：owner 数增长时一轮跑不完](fetching.md#调度成为瓶颈owner-数增长时一轮跑不完)
- [中文源抓进来全是乱码（`body.toString("utf-8")`）](fetching.md#中文源抓进来全是乱码bodytostringutf-8)
- [代理流量异常高：几百个源每 15 分钟全量重下，且能直连的源也走代理](fetching.md#代理流量异常高几百个源每-15-分钟全量重下且能直连的源也走代理)
- [抓取走了哪条链路取决于「上次哪条走通过」—— 配置说不清、故障被掩盖](fetching.md#抓取走了哪条链路取决于上次哪条走通过-配置说不清故障被掩盖)
- [会跳转的 feed 稳定报 403：跳转链上把 `Set-Cookie` 丢了](fetching.md#会跳转的-feed-稳定报-403跳转链上把-set-cookie-丢了)
- [源站返回人机验证页，却只报一句「HTTP 403」](fetching.md#源站返回人机验证页却只报一句http-403)

### [CSP 与安全](security-and-csp.md)

CSP 下发（Caddy / nuxt-security / nonce）、`unsafe-eval` 让列表变空、链接与地址校验。

- [加 CSP 时两个 Caddy 头互相覆盖，策略静默失效](security-and-csp.md#加-csp-时两个-caddy-头互相覆盖策略静默失效)
- [为什么 Caddyfile 的 CSP 里还留着 'unsafe-inline'](security-and-csp.md#为什么-caddyfile-的-csp-里还留着-unsafe-inline)
- [Caddyfile 的路径清单被写三遍，已经漂移过](security-and-csp.md#caddyfile-的路径清单被写三遍已经漂移过)
- [用 nuxt-security 补 nonce（替代 'unsafe-inline'）](security-and-csp.md#用-nuxt-security-补-nonce替代-unsafe-inline)
- [条目链接是 `javascript:` 时能成为同源 XSS 的一次点击](security-and-csp.md#条目链接是-javascript-时能成为同源-xss-的一次点击)
- [编辑订阅源时能存进非法地址 / `javascript:` 链接](security-and-csp.md#编辑订阅源时能存进非法地址--javascript-链接)
- [时间线/单源页列表空着，但同步计数在涨、右栏显示本地有几千条](security-and-csp.md#时间线单源页列表空着但同步计数在涨右栏显示本地有几千条)

### [反向代理与路由](reverse-proxy.md)

路径分流、联邦端点 404、图标接口被 `/api/*` 抢走、图标名校验脚本。

- [https 页面上附件地址是 `http://`，图片被浏览器拦截](reverse-proxy.md#https-页面上附件地址是-http图片被浏览器拦截)
- [只转 `/api/*` 会让联邦功能整体 404](reverse-proxy.md#只转-api-会让联邦功能整体-404)
- [webfinger 正常但 actor 取不到：反代漏放行 `/ap/*`](reverse-proxy.md#webfinger-正常但-actor-取不到反代漏放行-ap)
- [页面文字正常但图标整片空白：`/api/*` 抢走了 Nuxt 的图标接口](reverse-proxy.md#页面文字正常但图标整片空白api-抢走了-nuxt-的图标接口)
- [大部分图标显示、个别不显示：图标名写在 `.ts` 里，没进 client bundle](reverse-proxy.md#大部分图标显示个别不显示图标名写在-ts-里没进-client-bundle)
- [两个「创建机器人」按钮的图标一直不显示：图标名在 lucide 里不存在](reverse-proxy.md#两个创建机器人按钮的图标一直不显示图标名在-lucide-里不存在)
- [图标名全量校验（改了图标或升级图标集后跑一次）](reverse-proxy.md#图标名全量校验改了图标或升级图标集后跑一次)

### [前端交互](frontend.md)

阅读弹窗（选中 / 关闭）、iframe 排版、同步提示条的残留与卡顿。

- [关掉详情后列表「和用户抢滚动」：一直往刚才那篇拽，来回拉扯几个回合](frontend.md#关掉详情后列表和用户抢滚动一直往刚才那篇拽来回拉扯几个回合)
- [条目弹窗里的正文无法用鼠标选中](frontend.md#条目弹窗里的正文无法用鼠标选中)
- [阅读视频类订阅源时，嵌入的视频比屏幕还宽（整页横向滚动）](frontend.md#阅读视频类订阅源时嵌入的视频比屏幕还宽整页横向滚动)
- [视频播放器在正文里只有一条缝（高度 150px）或缩在左边一小块](frontend.md#视频播放器在正文里只有一条缝高度-150px或缩在左边一小块)
- [电脑端条目弹窗的「上一篇」浮钮横在正文中间（右侧那个看着正常）](frontend.md#电脑端条目弹窗的上一篇浮钮横在正文中间右侧那个看着正常)
- [弹窗里点过正文之后，点遮罩（弹窗外）要关两次](frontend.md#弹窗里点过正文之后点遮罩弹窗外要关两次)
- [同步成功后，同步弹层里还挂着几行「已同步 0%」](frontend.md#同步成功后同步弹层里还挂着几行已同步-0)
- [同步了几百条之后，点提示条的「查看」要卡几秒](frontend.md#同步了几百条之后点提示条的查看要卡几秒)

### [离线、Service Worker 与 PWA](pwa-and-offline.md)

断网打不开、新版本不生效、离线数据为空、装到手机与图标。

- [断网后页面完全打不开（连壳都没有）](pwa-and-offline.md#断网后页面完全打不开连壳都没有)
- [部署了新版本，页面还是旧的](pwa-and-offline.md#部署了新版本页面还是旧的)
- [离线打开某个页面，看到的是「当前处于离线状态」](pwa-and-offline.md#离线打开某个页面看到的是当前处于离线状态)
- [离线时数据是空的](pwa-and-offline.md#离线时数据是空的)
- [手机上「添加到主屏幕」后图标是网页截图、打开还带地址栏](pwa-and-offline.md#手机上添加到主屏幕后图标是网页截图打开还带地址栏)
- [图标装上后显示异常，或干脆装不上](pwa-and-offline.md#图标装上后显示异常或干脆装不上)
- [改了站点设置，manifest 没更新](pwa-and-offline.md#改了站点设置manifest-没更新)

### [数据库迁移与对象存储](database-and-storage.md)

`drizzle-kit push` 的破坏性行为、表结构没生效、S3 桶。

- [`drizzle-kit push` 曾要 DROP `fedify_kv_v2`、删掉 Bot 私钥（已解决）](database-and-storage.md#drizzle-kit-push-曾要-drop-fedify_kv_v2删掉-bot-私钥已解决)
- [`push` 会静默补删「数据库里有、代码里已没有」的历史残留列](database-and-storage.md#push-会静默补删数据库里有代码里已没有的历史残留列)
- [加唯一约束时 `push` 会问「是否 truncate 表」](database-and-storage.md#加唯一约束时-push-会问是否-truncate-表)
- [`pnpm db:push` 没跑，登录接口直接 500](database-and-storage.md#pnpm-dbpush-没跑登录接口直接-500)
- [上传报 `NoSuchBucket`](database-and-storage.md#上传报-nosuchbucket)
- [用未签名请求探测 SeaweedFS 的 S3 端口返回 403](database-and-storage.md#用未签名请求探测-seaweedfs-的-s3-端口返回-403)

### [部署环境](deployment.md)

服务器网络与内存、migrate 退出码 0 但没生效、整站 502 的事故链。

- [服务器无法 `git clone` 或拉取 Docker Hub 镜像](deployment.md#服务器无法-git-clone-或拉取-docker-hub-镜像)
- [服务器内存不足，构建 Nuxt 会 OOM](deployment.md#服务器内存不足构建-nuxt-会-oom)
- [migrate 容器退出码 0，但表/列根本没建出来（登录 500、`42703`）](deployment.md#migrate-容器退出码-0但表列根本没建出来登录-50042703)
- [整站 502：CouchDB 反复重启，日志报 `{error,eisdir}`](deployment.md#整站-502couchdb-反复重启日志报-erroreisdir)

### [已删除的机制（历史现象）](removed-mechanisms.md)

旧模型（共享源库 / 复制扇出 / 水位 / 孤儿源 / 双库）留下的现象、残留数据与处置脚本。**这些机制已不存在，只在遇到存量数据时才有用。**

- [服务器被打满、站点 502：几百条**常驻**复制一起追赶（**该形态已整体删除**）](removed-mechanisms.md#服务器被打满站点-502几百条常驻复制一起追赶该形态已整体删除)
- [重建 / 新订阅时一次写入几千到几万条：墓碑重放（**机制上已不可能**）](removed-mechanisms.md#重建--新订阅时一次写入几千到几万条墓碑重放机制上已不可能)
- [「重建」之后内容回来了，但浏览器里看不见（**该现象已不存在**）](removed-mechanisms.md#重建之后内容回来了但浏览器里看不见该现象已不存在)
- [升级后每个账号都"重建"了一次：v1 → v2 换库重搬（**代码已删除**）](removed-mechanisms.md#升级后每个账号都重建了一次v1--v2-换库重搬代码已删除)
- [某个订阅源一直不搬东西（水位 / 脏源 —— **该机制已删除**）](removed-mechanisms.md#某个订阅源一直不搬东西水位--脏源--该机制已删除)
- [管理后台「编辑订阅源」改 Feed URL 报 500 `Internal Server Error`（**该入口已删除**）](removed-mechanisms.md#管理后台编辑订阅源改-feed-url-报-500-internal-server-error该入口已删除)
- [删除订阅源后，用户那边「列表里还在、点进去空白」（**该场景已不存在**）](removed-mechanisms.md#删除订阅源后用户那边列表里还在点进去空白该场景已不存在)
- [抓取配额被没人订阅的源占满：孤儿源清理（**该问题已不存在**）](removed-mechanisms.md#抓取配额被没人订阅的源占满孤儿源清理该问题已不存在)
- [升级到单库方案后，旧的 user-state 库怎么处理](removed-mechanisms.md#升级到单库方案后旧的-user-state-库怎么处理)
- [合并单库后订阅/已读收藏"消失"了：老 `user-state_` 库没搬](removed-mechanisms.md#合并单库后订阅已读收藏消失了老-user-state_-库没搬)

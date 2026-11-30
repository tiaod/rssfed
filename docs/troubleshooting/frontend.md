# 前端交互

[← 排障索引](README.md)

阅读弹窗（选中/关闭）、iframe 排版、同步提示条的残留与卡顿。

## 条目弹窗里的正文无法用鼠标选中

- **现象**：弹窗里用鼠标拖过正文没有任何选区（`document.getSelection()` 一直是空），标题/按钮照常能点。
- **原因**：**拖选是从 `mousedown` 开始的**，而这条链路上有两处第三方默认行为在 `pointerdown` 上 `preventDefault()` —— 一旦被取消，浏览器就不再补发 `mousedown`：
  1. `scrollable` 的 `UModal`（居中弹窗，以及全屏但不固定顶/底栏）把内容**嵌在遮罩层里面**，reka-ui 给遮罩层挂了 `pointerdown` + `.left.prevent`，事件从正文冒泡上去照样被取消；
  2. 全屏档的 Swiper 默认 `simulateTouch`，把鼠标拖动也当划卡手势，同样在 `pointerdown` 上取消默认行为。
- **排查手法**：弹窗里执行 `document.addEventListener('pointerdown', e => console.log(e.defaultPrevented, e.target))`，打印 `true` 即命中本条。
- **解法**：见 `EntryDetailModal.vue` 的 `neutralizeOverlayPreventDefault`（保留冒泡、只把遮罩层那一次 `preventDefault` 置空）与 Swiper 的 `:simulate-touch="false"`（桌面翻页走浮钮与 ←/→ 键，触屏滑动不受影响）。
- **别改回 `stopPropagation`**：在正文层掐断冒泡会让 reka-ui 的外部点击状态机漏收一次 `pointerdown`，症状变成[「弹窗里点过正文之后，点遮罩要关两次」](#弹窗里点过正文之后点遮罩弹窗外要关两次)。

## 阅读视频类订阅源时，嵌入的视频比屏幕还宽（整页横向滚动）

- **现象**：打开一篇正文里嵌了播放器（B 站 / YouTube / 源站自建）的文章，iframe 按源站声明的 `width="800"` 铺开，在手机上把正文容器顶出视口，整页可以左右拖；同一篇里的图片却是正常的。
- **原因**：`main.css` 里「绝不超出容器」的规则只写了 `img, video`。iframe 是**替换元素**且**没有内在宽高比**，`overflow-wrap` 管不到它，`width`/`height` 属性就是它的 CSS 尺寸 —— 于是源站写多宽就渲染多宽。
- **为什么补一条 CSS 不够**：`max-width: 100%` 只能把宽度压到容器宽，`height` 仍停在源站声明的 500px，播放器被拉成竖条；而给 iframe 写 `height: auto`（img/video 那条规则）又没有比例可依，会塌成浏览器默认的 150px 横条。实测（375 视口、正文可用宽 343）三种写法分别是 `343×500`、`343×150`、`343×214`，只有第三种是对的。
- **解法**：净化阶段（`useSafeHtml` 的 `afterSanitizeAttributes`）按源站声明的宽高补 `aspect-ratio`，宽度改成 `min(声明值, 100%)`，见 [utils/iframeSizing.ts](../../packages/nuxt-client/app/utils/iframeSizing.ts)；`main.css` 另补一条只兜宽度的 `iframe` 规则。内联一律带 `!important`：源站也常写 `width: 800px !important`，不带优先级会输给它。
- **不要**把 `iframe` 并进 `img, video` 那条 `height: auto` 规则（原因见上）。
- **验证**：`app/__tests__/utils/iframeSizing.test.ts`（换算规则 + 与净化管线的串联）；真实排版在 Chromium 里量过：修复前 320 视口下 `documentElement.scrollWidth` 是 1100，修复后等于视口宽。

## 视频播放器在正文里只有一条缝（高度 150px）或缩在左边一小块

- **现象**：打开一篇视频条目（B 站 / IT 之家 / B 站每周必看 / Coding Horror），播放器要么是「宽度铺满、高度只有 150px」的一条横缝，视频被压扁；要么是一个 640×360 的小方块挤在正文左边，右边一大片空白。
- **原因**：[上一条](#阅读视频类订阅源时嵌入的视频比屏幕还宽整页横向滚动)只按「源站声明的宽高」缩放，而播放器的声明往往不可用：
  1. **只说宽度不说高度**：`<iframe width="100%" allowfullscreen>`（B 站 / IT 之家的导出）。宽度铺满了，高度没有比例可依，停在浏览器默认的 150px —— 1104 宽的阅读栏里就是一条 1104×150 的缝。
  2. **写的是源站自己窄栏里的尺寸**：B 站每周必看 / 旧版 YouTube 的默认嵌入是 `640×360`。照抄等于把一个 640 宽的小播放器摆在 1104 宽的正文中间偏左。
- **解法**：`isVideoEmbed` 认出播放器（`allowfullscreen`、`allow` 里的 fullscreen、class/title/id 里的 video/player/embed、地址路径里的 player/embed/video），**横向**播放器（宽 ≥ 高，或没给比例）一律 `width: 100%` + 源站比例（没给就 16:9）。
- **什么样的不铺满**：一是**竖版视频**（宽 < 高），拉成 100% 宽会变成一屏高的竖条；二是**定高嵌入**（`width="100%" height="152"` 的音频条，Spotify / SoundCloud / 腾讯视频都这么写）——高度是它自己算好的，按 16:9 撑开会变成一条 621px 高的空条，所以这条分支必须排在视频判断**前面**。
- **为什么不给所有 iframe 都铺满**：认不出来的嵌入可能是投票、地图、评论区，猜一个比例只会制造一整屏空白。所以「铺满」只给认出是播放器的，且只给横向的。
- **另一处顺带的坑**：Ghost 导出的 iframe 带 `position: absolute; top: 0; left: 0`，高度靠源站脚本写到外层 `figure` 上。那套脚本在阅读器里不存在，`figure` 高度塌成 0，一部里嵌三四个视频时全叠在正文同一位置。`applyResponsiveIframeSizing` 强制 `position: static !important` 把它按回行内。
- **验证**：`app/__tests__/utils/iframeSizing.test.ts` 的「播放器没有声明高度时补 16:9」一组（无高度补 16:9、640×360 铺满、竖版不铺满、定高音频条不动、绝对定位被清掉）。真实浏览器里量过（1264 视口、正文可用宽 1104）：IT 之家那篇从 `1104×150` 变成 `1104×621`；Coding Horror 那篇四个嵌入从叠在 `y=120` 变成依次排开、各 `1104×621`；390 视口下 `documentElement.scrollWidth` 仍等于视口宽。

## 弹窗里点过正文之后，点遮罩（弹窗外）要关两次

- **现象**：打开条目弹窗、先在正文里点一下，再点弹窗外侧**不会关闭**；再点一次才关。没点过正文时行为正常。
- **原因**：reka-ui 的 `DismissableLayer`（`DismissableLayer/utils.ts` 的 `usePointerDownOutside`）用一个内部标记 `isPointerInsideDOMTree` 区分「这次按下发生在层内还是层外」：层内按下时由 content 的 capture 阶段置 `true`，同一个 `pointerdown` 冒泡到 `document` 时再清回 `false`。正文区早先为修[上一条](#条目弹窗里的正文无法用鼠标选中)挂了 `pointerdown` + `stopPropagation`，事件到不了 `document`，标记就一直停在 `true`；下一次点遮罩被误判成「这次也点在层内」，既不关也顺手清了标记，于是第二下才生效。
- **排查**：DevTools 里在 `EntryDetailModal` 的正文节点上确认没有 `pointerdown` 的 `stopPropagation`；或直接按「点一下正文 → 点遮罩」复现。
- **解法**：同见 `neutralizeOverlayPreventDefault` —— 不阻断冒泡，只抵消遮罩层的 `preventDefault`。回归用例：`EntryDetailModal.test.ts` 的「正文区的 pointerdown」两条；真实浏览器回归见 `report/verify-modal-outside.mjs`（未纳入版本控制）。

## 同步成功后，同步弹层里还挂着几行「已同步 0%」

- **现象**：左下角同步指示器的悬停弹层里，标题已经是「同步成功」，明细里却还留着一串上一轮的「已同步 0%」；长同步里会越攒越多（每撞一次 key 多留一行），刷新页面才干净。
- **原因**：[SyncStatusIndicator.vue](../../packages/nuxt-client/app/components/SyncStatusIndicator.vue) 的明细行 `v-for` 原先拿**行文本**当 `:key`，而文本会重复 —— 并发上限是 2，两个源都还没报进度时两行都是「已同步 0%」。重复 key 会让 Vue 的 keyed diff 把两个旧节点解析到同一个新节点上，先被解析的那个节点从此没人引用，留在 DOM 里再也不会被清理（开发模式只在控制台打一条 `Duplicate keys found during update`）。
- **解法**：明细行按位置取 key（`v-for="(line, i) in details"` + `:key="i"`）—— 这些行都是纯文本、没有身份。回归用例：`app/__tests__/components/SyncStatusIndicator.test.ts` 的「明细行会重复时：重渲染不留孤儿节点」。

## 同步了几百条之后，点提示条的「查看」要卡几秒

- **现象**：长时间没开页面、同步攒下几百条新条目后，点「已同步 N 条」上的「查看」，界面要僵住几秒才换成新列表；条数越多越久，第二次点又很快。同步本身是后台跑的，同步期间并不卡。
- **原因**：PouchDB 的 map view 索引是**懒**的。`db.query` 不带 `stale` 时会先跑 `updateView()`，把 `view.seq` 之后的所有变更按 50 条一批补进索引（`pouchdb-abstract-mapreduce@9.0.0` 的 `lib/index.js`，`CHANGES_BATCH_SIZE = 50`）。同步写了几百上千条，这份积压就全压在用户点「查看」的那一次查询上。实测（`report/`，未纳入版本控制）：落后 600 条 179ms、1500 条 561ms、2000 条 880ms；索引热了之后 3–9ms。
- **不是这个原因**：`view_update_changes_batch_size` 改批大小只是把同样的活切成不同块，实测 50→737ms / 200→779ms / 500→692ms / 1200→707ms（1200 条积压），没有区别；把 `VALUE_EXPR` 投影裁小同样量不出来（142ms vs 154ms）。`stale: 'ok'` / `'update_after'` 能跳过这次补索引，但代价是**刚同步下来的条目查不出来**——提示条刚说完「已同步 N 条」，点进去却看不到，不能用。
- **解法**：既然总工作量固定，就把它从用户的点击里挪走 —— 空闲维护（`usePouchDb` 的 `runIdleIndexCatchup`）在同步静下来 30s、用户 8s 没操作时把 `timeline` 与 `by_feed` 各查一次（`limit: 1`）逼索引追上，十分钟最多一次；同时 `useSyncedEntryList` 置 `applying`，让「查看」立刻变成转圈 + 禁用（`NewEntriesBanner` 的 `loading`），加载期间提示条保持展开。
- **排查手法**：Performance 面板里点「查看」，会看到一串 `updateView` 触发的长任务；或在控制台 `db.query('local_entries_v1/timeline', { limit: 1 })` 手动计时，第一次慢、第二次快就是本条。
- **注意**：不要为了「同步时就追索引」在复制的 `change` 回调里加查询 —— 那等于把这段开销摊进同步本身，且每批都查一次反而更慢。追平只在空闲维护里做。

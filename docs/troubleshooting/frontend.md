# 前端交互

[← 排障索引](README.md)

阅读弹窗（选中/关闭）、iframe 排版、同步提示条的残留与卡顿。

## 关掉详情后列表「和用户抢滚动」：一直往刚才那篇拽，来回拉扯几个回合

- **现象**：在详情里连翻几篇「上一篇 / 下一篇」，关掉详情后列表会自动滑回刚才读的那一篇。如果这段时间用户顺手滚了列表（往下翻想看新的，或者往回找），滚动位置就来回跳：用户滚下去一点，列表被拽回来一点，双方轮流赢好几个回合。
- **原因**：`EntryList.vue` 的 `revealEntry` → `glideScroll` 是**自己逐帧直接写 `scrollTop`** 的（不走 `scrollToIndex({behavior:'smooth'})`，原因见那个函数的注释）。它每帧读一次实时位置、朝目标走一步，并不知道那个位置是谁改的 —— 用户正滚着，下一帧照样按「朝目标」推回去，于是两边抢同一个值。更糟的是滑完还有最多两轮「没到位就再滑一轮」的纠正，每一轮都会再抢一次。
- **解法**：定位动画运行期间监听用户自己的滚动输入 —— 滚动容器上的 `wheel` / `touchstart` / `touchmove`（capture、passive，只读不拦），以及 `window` 上的滚动键（`ArrowUp/Down`、`PageUp/Down`、`Home`、`End`、空格，且排除输入框 / 按钮 / contentEditable，免得敲空格被当成「要接手」）。命中就**当场**停掉 rAF 并返回 `canceled`：不再纠正、**也不再闪** —— 用户接手了，列表就停在他自己滚到的位置，此刻把「刚才那条」闪在别处只是再抢一次注意力。
  - 必须是**当场停**而不是等下一帧发现位置被改：下一帧再写一次 `scrollTop` 就已经抢了一帧，来回拉扯就是这么攒出来的。
  - 拖滚动条只会补一串 `scroll` 事件、没有自己的输入事件，认不出来 —— 属少数情况，不专门处理。
  - 键盘挂在 `window` 而不是滚动容器上：详情刚关掉时焦点常在条目或 body 上，按键不一定经过容器。
- **回归用例**：`EntryList.test.ts` 的「用户在定位过程中自己滚（滚轮 / 触屏 / 翻页键）：定位当场让位，不再往回拉，也不闪」「触屏拖动与键盘翻页同样让位」「输入框里敲空格（或普通字母）不算『用户在滚列表』，定位照常走完」。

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

## 电脑端条目弹窗的「上一篇」浮钮横在正文中间（右侧那个看着正常）

- **现象**：桌面打开条目弹窗，右边缘的「下一篇」浮钮好好地贴在卡片外侧 12px，左边缘那个却跑到了正文中央，压着第一张配图；两个按钮本身都点得动（左钮位置错了但没坏）。窗口越宽偏得越多。
- **原因**：两个独立问题叠在一起，都出在「居中弹窗是怎么居中的」这一件事上。
  1. **定位基准错了**。左侧浮钮在窗口左半边 `x=636`、卡片实际左缘是 `56`，差的是半个卡宽 —— 正是 `translate: -50%` 的量。非 `scrollable` 的居中弹窗由主题用 `top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2` 居中，而 **Tailwind v4 把这两个类编译成 CSS 的 `translate` 属性**（不是 `transform`）。`translate` 和 `transform` 一样会让元素成为其内 `position: fixed` 后代的包含块 —— 浮钮正是卡片里的 `fixed` 元素，于是从「相对视口」变成「相对卡片」：`right: 12px` 相对卡片右缘恰好落在正确位置（所以右边看不出来），`left` 那一侧就全错了。
  2. **测量方式也跟着失效**。落点用的是 `offsetLeft`，这是布局位置、**不含** `translate` 的位移（量到 632，真实视觉左边 56）。即便定位基准是对的，量出来的落点也会偏半个卡宽。
- **排查手法**：`getComputedStyle(content).translate` 读到 `-50% -50%`、而 `getBoundingClientRect().x` 与 `offsetLeft` 差半个卡宽，即命中本条。再量浮钮：`[aria-label="上一篇"]` 的 `x` 与卡片 `getBoundingClientRect().left` 相差约半个卡宽。
- **解法**：居中档改成不产生 `translate` 的居中方式 —— `.entry-detail-modal-content.entry-modal-centered { inset: 0; margin: auto; height: fit-content; translate: none }`（规则在 `EntryDetailModal.vue` 末尾的非 scoped `<style>` 里，标记类由 `modalUi` 的 `CENTERED_CONTENT_CLASS` 加到内容上），落点改用 `getBoundingClientRect`。
  - **`height: fit-content` 不能省**：只写 `inset-0` 会让卡片撑满视口，短文章变成一整屏。垂直居中由 `margin: auto` 负责，长文短文都居中。
  - **不能只加 `translate-none` 工具类**：工具类之间谁赢只取决于 Tailwind 的排序，与 class 属性书写顺序无关 —— 实测 `translate-none` 盖不掉 `-translate-x-1/2`。所以用「两个类」的规则（特异性 0,2,0）压过主题的单类（0,1,0）。
  - **浮钮不能挪到卡片外再靠 `overflow-hidden` 兜**：卡片本身带 `overflow: hidden`（长文在内滚），浮钮搬到卡片外侧会被裁掉、`elementFromPoint` 也打不中。
- **验证**：`EntryDetailModal.test.ts` 的「居中弹窗给内容加居中标记类」与「全屏档不再加居中标记类」两条（去掉标记类会红）。真实浏览器实测（Chromium）——1264 视口两边各 44px（按钮 40 + 间距 12 / 4 的兜底），1600 视口两边各 52px，1100 / 1024 / 900 视口退化为贴屏幕 12px 且两边对称；卡片水平与垂直都居中，短卡片（`max-height: 240px`）同样居中；全屏档仍铺满视口、按钮贴两侧 12px（没被这次改动影响）。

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

## 顶部同步进度条：丑 / 挡视野 / 闪 / 满了看不出在动

这块东西前后改了四轮，结论都在这儿，**别退回去重试前几版**。

### 形态：为什么最后是「零文字的一条线」

- **第 1 版「居中大胶囊」**：横跨视口的线 + 视口正中的胶囊，写着
  `正在同步（39%）· 云端 451MB · 本站 515MB`。问题：胶囊漂在导航栏标题与动作区之间，
  既挡视野，也说不清它属于谁（不像页面 chrome，也不像内容）。
- **第 2 版「右上角小字」**：胶囊去掉、文字挪到右上角。看着轻了，实则**压在导航栏的动作按钮上** ——
  实测文字占 x=428~488，而「全部标记已读」「更多」两个按钮占 x=354~484。这不是样式问题，
  是**位置冲突**：标题右缘到第一个按钮之间只有 171px 空白，任何文字都会被按钮踩到。
- **第 3 版（现行）「只有一条线」**：屏幕上**零文字**。进度由线的长度（`scaleX`）表达，
  位置由前端光点表达；精确百分比、云端体积、剩余时间全在左下角指示器的弹层里。
  这条线独占视口最上沿 2px，谁也碰不到它。`SyncProgressBar.test.ts` 里有一条断言
  「可见文本为空」，就是为了把这条路堵死。

### 配色：跟主题色走，但要提亮

一度把这条线固定成语义绿（`--ui-success`），理由是「站点主题色在深色背景上看不见」。
**那个判断是错的**：本站在 dark 下 `--ui-primary` 派生成一档灰蓝，实测 sRGB
`(73, 78, 97)`，对页面底色 `(15, 23, 43)` 的对比度是 **2.16** —— 偏弱，但远不是看不见。
后果是全站主色是蓝、唯独进度条是绿，与主题割裂，一眼就能看出来。

现在的做法是「**认主题色，但提到 2px 细线看得清的程度**」：

```css
color-mix(in oklab, var(--ui-primary) 72%, white)
```

提亮后 `(119, 124, 139)`，对比度 **4.28**（约 2 倍），色相仍是主题色那一支。
用 `color-mix` 而不是写死色值：管理员换主题色时这条线自动跟着变。
失败 / 熔断仍用语义色（`--ui-warning` / `--ui-error`），那两种状态的含义不该被主题色覆盖。

顺带：Tailwind 的 `text-primary` 类**不会**生成 `color: var(--ui-primary)`，写上去会静默
落到当前文字色（实测整条线变灰）。

**判断「能不能看清」要用实测对比度，不要靠肉眼印象**：把 `--ui-primary` 画到 canvas 上读像素、
按 WCAG 相对亮度算比值，是本项目验证配色的通用手法（`color-mix` / `oklch` 无法用
`getComputedStyle().color` 直接拿到 sRGB 数值，必须经 canvas 或置入元素再解析）。

### 光点别用 `left: 100%` + `translateX(-50%)`

它宽 40px，一半会探出视口右侧（实测 overflow 到 520px / 视口 500px）。改成
`left: <进度>%` + `translateX(-100%)`，向左展开、垫在已走过的线上，永远不会出界。

### 闪：收尾窗口必须比实测的批次空隙宽

服务端**按源分批**抓取，写完一批就 `paused`、下一批落库前一直空着。同步状态于是在
`syncing` / `idle` 之间反复翻，`remaining` 每批都会短暂归零。真机量到一轮里两次「恢复」
之间的空隙是 **4.2s** —— 任何短于它的收尾窗口都只是把几十毫秒的快闪换成几秒一次的慢闪。
现在收尾窗口取 **5s**（[useSyncProgressVisibility](../../packages/nuxt-client/app/composables/useSyncProgressVisibility.ts)
的 `SYNC_PROGRESS_SETTLE_MS`），并有单测钉住「必须 > 4200」。

**批次间隙里进度还会算成 100%**（此刻没有库在跑），直接渲染就是「30% → 100% → 30%」来回抽。
所以只采纳「还有库在排队 / 进行中」时的值（组件里的 `activeProgress`）。

### 满了看不出在动：叠一道扫光

`progress` 到 100% 时线铺满整宽之后就彻底**静止**了，与「卡死」长得一模一样
（最后一批 + checkpoint 还在路上时正是这一段）。满格且未收尾时叠一道**扫过的光带**
（`.sync-progress-sheen`，transform 动画，走合成器线程）。收尾之后扫光必须消失 ——
静止的满格才叫「做完了」。

### 别用「旋转」表达进度

曾经把进度做成左下角图标里的一圈弧，弧的旋转挂在收尾窗口上 —— 结果同步已经结束、弧还在转，
而且弧铺满整圈后旋转与静止**完全像素一致**，「在动」根本看不出来。那条路子已放弃并回退：
进度只由顶部这条线表达，左下角图标回到纯状态图标（云朵 / 暂停 / 警告 / 失败）。
**满圈旋转的信息量为零**，别再用。

### 旁路

用户点「暂停同步」→ 立刻收起且不报完成（暂停不是做完了）；本地存储故障 → 常驻 error 色、
不走出现延迟（此时唯一有效动作是重置本地缓存，入口在弹层里）。

## 别再给顶部进度条用 `<Transition>` / `v-if` 增删节点

- **现象**：进度条到了该消失的时候，元素留在 DOM 里、`opacity` 已经 0 却不移除；有时干脆卡在半透明的 leave 态。
- **原因**：Vue 的离场靠**过渡结束事件**摘节点，内核是 `requestAnimationFrame`。窗口失焦、后台标签页、浏览器降频时 rAF 不派发，事件永远不来，元素就一直挂在 `*-leave-from`。
- **实测**：出问题的那个窗口 10s 才一帧 rAF（`requestAnimationFrame` 用 1s 窗口只跑到 1 帧），症状稳定复现。
- **解法**：节点常驻、只切 class（`.sync-progress--visible`），透明度与位移全走 CSS，不依赖任何动画帧；隐藏时补 `aria-hidden="true"`。

## 顶部进度条与左下角指示器「不同步」

- **现象**：同一时刻顶部那条线还亮着，左下角却已经报「同步成功」；侧边栏一收起，左下角那颗整个消失，只剩顶部在说话。两处明明看的是同一件事。
- **原因一（各推一遍）**：两处都调 `summarizeSyncStatuses`，但**各自加了自己的时间逻辑** —— 顶部有出现延迟 / 收尾窗口 / 进度记忆，指示器直接读瞬时值。状态表在批次间隙里会翻成 `success`（这批写完了，下一批还没到），于是同一时刻两个结论：顶部按 5s 窗口仍认为「这一轮没结束」，指示器已经报完成。
- **原因二（两个 watch 各写一半）**：即使让指示器也读共享状态，若 `phase` 与 `state` 由**两个独立 watch** 分别写入，它们在同一个 tick 里先后触发，中间存在一帧「phase 已变、state 还没」。线上采样到的矛盾帧就落在这里。
- **原因三（延迟不对称）**：顶部刻意晚 300ms 才出现（防闪），这段里状态表已是 `syncing` —— 指示器若照实说「正在同步」，就成了「下面说在同步、上面什么都没有」。
- **解法**：[useSyncRound](../../packages/nuxt-client/app/composables/useSyncRound.ts) 作为**唯一状态源**，由 `SyncProgressBar` 驱动（它挂在 app.vue 根部，每会话恰好一个），指示器只读不写。要点：
  - `phase` / `state` / `progress` / `roundFailed` 用**一个 computed + 一次写齐**，消费者看不到中间态；
  - `settledStateFor` 双向对齐：`phase=syncing` 时不许报 `success`，`phase=idle`（含出现延迟）时不许报 `syncing`；失败 / 暂停 / 熔断始终如实透传；
  - 进度带记忆：间隙里沿用上一批，不跳到 100% 也不掉回 0。
- **侧边栏收起**：指示器不能再被 `v-if="!collapsed"` 摘掉 —— 收起后 footer 只剩头像，所以叠成右上角的小角标（`SyncStatusIndicator` 的 `collapsed`）。
- **实测验收**：一轮同步全程 525 次采样（60ms 间隔），**矛盾 0 次**。转场是
  `都不亮 → 顶部在同步 + 底部「正在同步」→ 一起完成 → 顶部收起`。
- **回归用例**：`useSyncRound.test.ts`（含原子性与「任何帧组合都合法」）、`SyncStatusIndicator.test.ts` 的「与顶部进度条的一致性」两组。
- **注意**：`syncRound` 是**模块级单例**。HMR 重编译该模块时，新旧实例会短暂并存（顶部拿新的、底部拿旧的），表现为「改完代码后一致性反而没了」—— 硬刷新一次即可，不是逻辑 bug。

## 顶部进度条「没有显示进度」、加载完也没有一条满线

- **现象**：同步中顶部几乎看不到任何东西，加载完也看不到一条满的进度线。
- **原因一（最要命，`opacity` 会作用到整棵子树）**：轨道为了画淡用了 `opacity: 0.18`，而线沿被套在轨道的**子元素**里 —— 于是线沿被一起压到 18%，在深色背景上几乎等于不存在。**只用 `getComputedStyle(fill).backgroundColor` 验证会漏掉它**（颜色是对的、`opacity` 也是 1），必须乘上父链的 opacity 才算得出真实可见度。
- **原因二（进度未知被画成 0）**：同步刚启动、服务端还没回 `pending` 时，加权进度算出来是 0。那表示「**不知道**」而不是「已经 0%」，但两者都画成 0 —— 屏幕上只剩一根空轨道，用户看到的就是「没有进度」（实测这段有 1.2s）。
- **原因三（满格时光点不动）**：进度到 100% 后前端光点停在最右端，看着像卡住；此时该由扫光表达「还在动」。
- **解法**：
  - 轨道与线沿改为**同级**（绝对定位叠在一个 `relative` 容器里），轨道的透明度不再波及线沿；
  - 进度未知或极小时给一个**起手长度**（8%），并用扫光表达「在拉」；
  - 满格 / 进度未知时**收起光点**，只留扫光。
- **验收**：真实页面一轮同步 388 次采样，「线可见但宽度为 0」从大量降到 **0 次**；线长的有效不透明度恒为 1；能长满到 100%。
- **回归用例**：`SyncProgressBar.test.ts` 的「轨道与线沿是同级元素：轨道的 opacity 不会把线沿一起压暗」「进度未知时画一小截起手长度」「满格未收尾时收起光点」。
- **教训**：验证「看得见」不能只看颜色/`opacity` 属性本身，要**把父链的 opacity 乘起来**；用 `opacity` 做淡化的父元素里，不要放需要保持不透明的东西。

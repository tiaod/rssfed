# 构建、启动与环境变量

[← 排障索引](README.md)

构建产物、容器内跑脚本、`.env` 何时生效、lint 的覆盖范围、本地开发环境的坑。

## `node dist/index.js` 报 `ERR_MODULE_NOT_FOUND`

- **现象**：tsc 构建成功，node 跑产物时找不到 `./app` 等相对模块。
- **原因**：`moduleResolution: bundler` 下相对导入不带扩展名，tsc 原样输出，Node ESM 却要求显式扩展名。
- **解法**：改用 esbuild 打包（`build:bundle`）内联本地源码、第三方依赖保持 external；镜像与 CI 都走这条。

## 容器里跑临时脚本报 `ERR_MODULE_NOT_FOUND`

- **现象**：`docker compose exec server node /tmp/check.mjs` 找不到 `@aws-sdk/client-s3` 等依赖。
- **原因**：ESM 从**脚本所在位置**向上找 `node_modules`，`/tmp` 不在 `/app` 之下。
- **解法**：把脚本放进应用目录，如 `docker compose cp check.mjs server:/app/packages/hono-server/`；或用 `exec -w /app/packages/hono-server`。

## 改了 `.env.production` 却不生效

- **原因**：`env_file` 的变量在**容器创建时**注入，`docker compose restart` 不会重新读取。
- **解法**：用 `up -d --no-build <service>` 重建容器。

## 未知的 `STORAGE_DRIVER` 静默走了别的后端

- **现象**：驱动名拼错，服务照常启动但头像上传失败。
- **原因**：分派逻辑只判断已知值，其余落到默认分支。
- **解法**：`createStorageFromEnv()` 现在对未知取值**直接抛错**，配置错误在启动时暴露。

## 示例配置与真实环境脱节

- **现象**：`.env.example` 写的是 Garage（`localhost:3900` / `region=garage`），实际 dev 用的是 SeaweedFS（`8333` / `us-east-1`），照示例配连不上。
- **教训**：示例文件是文档，改环境时容易忘记同步；已把示例对齐到实际在用的服务。

## 单测本地过、CI 超时：测试悄悄连了本机的 Redis

- **现象**：`schedule-concurrency.test.ts` 本机 0.7s 过，GitHub Runner 上稳定
  `Test timed out in 30000ms`，日志里成片 `connect ECONNREFUSED 127.0.0.1:6379`。
  更贵的是它挡在 `build-images` 的 `test` 门禁上 —— 连续几次 push 都没构建成功，
  `deploy/release.env` 的指针停在旧 sha，**线上看起来"没有自动部署"**，而 doco-cd
  每 3 分钟都正常轮询、正常判成"无变更"。
- **原因**：调度里那一步会 `enqueueFetchJobFor(fetchQueue, …)`，而 `fetchQueue` 是
  `workers/index.ts` 顶层的 `new Queue("rss-fetch", { connection })`，连的是真实 Redis。
  测试 mock 了 `collectScheduleTargets` / `readSchedule` / CouchDB 客户端，**唯独没换掉队列**；
  `maxRetriesPerRequest: null` 又让它无限重连，于是 `queue.add()` 一直挂着直到 vitest 超时。
  本机 6379 上正好跑着 dev compose 的 Redis，这个耦合才一直被掩盖。
- **排查手法**：不要只在 CI 复现，把端口指到空处就够 ——
  `REDIS_PORT=6399 npx vitest run src/__tests__/schedule-concurrency.test.ts`。
  同理，判断"某条单测是否偷偷依赖外部服务"最快的办法就是把这个服务的端口改到没人监听的地方。
- **解法**：在用例里 `vi.doMock("bullmq", …)`，给出只记账的假 `Queue`（`getJob` 返回 null、
  `add` 记下 jobId）与占位 `Worker`，并断言入队确实被调到 N 次 —— 否则把入队整个 mock 掉后，
  用例会在一条根本没走通的路径上"通过"。不要改成"给 CI 起一个 Redis service"：
  `AGENTS.md` 约定 `pnpm test` 不依赖任何外部服务，加了 service 只是把耦合藏进 workflow。
- **验证**：无 Redis（`REDIS_PORT=6399`）下 55 个文件 / 586 条全绿；把
  `SCHEDULE_OWNER_CONCURRENCY=1` 设成串行，这条用例仍然失败 —— 说明它没有退化成恒真。

## `pnpm lint` 一直存在却没人执行，债务静默累积

- **现象**：本地跑 `pnpm lint` 报错，报的还是**早就合并的**文件 —— 实测有 4 处
  `@stylistic/arrow-parens` 错误跟着某个 PR 进了 master 并存活了很久。
- **原因**：CI 只跑 `typecheck` + `test`。`AGENTS.md` 里那句「别指望 lint 挡住问题」
  说的是实情，但根因不是工具不行，而是**没人执行**。
- **另一个更隐蔽的缺口**：根 `pnpm lint` 是 `pnpm -r run lint`，而只有 `nuxt-client`
  定义了 lint 脚本。**`hono-server` 会被静默跳过**（输出是 `Scope: 2 of 3`），
  后端的质量门禁实际上只有 `typecheck`。这不是 bug，但要知道覆盖范围 ——
  否则会以为"CI 有 lint，所以都覆盖了"。
- **解法**：`lint` 进两个 workflow：
  1. `ci.yml` —— 快速反馈；
  2. **`build-images.yml`** —— 这条才是关键的。两个 workflow 由同一次 push **并行**
     触发、彼此没有依赖（见 build-images.yml 里 test job 的注释），只加在 ci.yml
     的话 lint 挂了镜像照样会被推上 ghcr，等于把红灯代码送上生产。
- **验证**：`eslint` 在有错时退出码 1、干净时 0，所以 `run: pnpm run lint` 会真的挡住
  （用一条故意违规的临时文件实测过）。workflow 的 YAML 用 `yaml.safe_load` 解析并断言
  `Lint` 步骤在 `Test` 之前 —— 光看 diff 容易漏掉步骤顺序问题。

## 跑 e2e 报 `Executable doesn't exist at ~/.cache/ms-playwright/...`（README 却说自动接好了）

- **现象**：`pnpm --filter @rssfed/nuxt-client test:e2e` 四个用例全挂在 `launchPersistentContext`，报缺 `chromium_headless_shell-1243`；但 `node_modules/.playwright-browsers` 里明明有这套浏览器，`e2e/README.md` 也写着环境会自动接好。
- **原因**：`playwright-env.mjs` 判断「默认缓存已装」用的是 `fs.existsSync(defaultBrowserCache())`，只是**目录存在**。而 Playwright 会往缓存目录里写一个 `.links/`（登记用），于是 `~/.cache/ms-playwright` 里哪怕只有一个 `.links`、一个浏览器都没有，这个判据也是真 —— 于是跳过了项目内备用目录，直接用那份空缓存去找可执行文件。
- **排查手法**：`ls ~/.cache/ms-playwright/`，只有 `.links` 就是命中本条；再对比 `ls node_modules/.playwright-browsers/` 有 `chromium-*`。
- **解法**：判据改成「目录里真有 chromium」（`hasChromiumIn`：`chromium` 或 `chromium_headless_shell` 开头的目录），默认缓存与项目内备用目录共用同一判据 —— 原先两处各写一份，备用目录那份还漏了 headless shell。
- **验证**：不带任何环境变量跑 `pnpm exec playwright test e2e/entry-reveal.spec.ts` 能直接启动；`PLAYWRIGHT_BROWSERS_PATH=/custom/path` 时显式值仍被保留（优先级不变）。

## `git push` 报 `Bad owner or permissions on /etc/ssh/ssh_config.d/...`

- **现象**：SSH 到 GitHub 直接失败，提示该文件属主/权限不对（WSL 里该符号链接属主成了 `nobody:nogroup`）。
- **解法**（二选一）：
  - 修正系统文件：`sudo chown -R root:root /etc/ssh/ssh_config.d /usr/lib/systemd/ssh_config.d`
  - 或让 git 绕过所有 ssh 配置：`git config --global core.sshCommand "ssh -F /dev/null -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes"`

## dev compose 的服务绑在 `0.0.0.0`，局域网可直连

- **风险**：PostgreSQL / CouchDB / Redis 都是弱口令（`rssfed` / `admin` / 无密码），而端口映射是 `5432:5432` 这类全网卡绑定，同网段设备可直接连上开发数据库。
- **解法**：全部改成 `127.0.0.1:5432:5432`，只绑宿主回环。手机调试用不到这些端口（只用到前端 3000 与后端 3001）。

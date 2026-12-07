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

# 部署环境

[← 排障索引](README.md)

服务器网络与内存、migrate 退出码 0 但没生效、整站 502 的事故链。

## 服务器无法 `git clone` 或拉取 Docker Hub 镜像

- **现象**：`github.com` 的 HTTPS 与 `registry-1.docker.io` 均超时；但 **GitHub SSH(22) 可用**、`ghcr.io` 可用、云厂商内网镜像加速源可用。
- **影响**：代码同步走 SSH；基础镜像走加速源；自有镜像走 ghcr。

## 服务器内存不足，构建 Nuxt 会 OOM

- **现象**：容器内 `nuxt build` 被 OOM killer 干掉（机器约 2G 内存）。
- **解法**：镜像一律在 CI（或本地）构建后推送/传输，服务器只 `pull` 与运行。见 [docker-deployment.md](../docker-deployment.md) 第 10 节。

## migrate 容器退出码 0，但表/列根本没建出来（登录 500、`42703`）

- **现象**：部署"成功"、容器全绿，但登录报 500，日志里是
  `PostgresError: column "timeline_db_name" does not exist`（`code: '42703'`）；
  或者某个功能报字段不存在。`docker ps -a` 里 `migrate` 是 `Exited (0)`。
- **原因**：`drizzle-kit push` 遇到"这是重命名吗"这类**需要确认**的差异时走交互提示，而容器里没有 TTY：
  ```
  Error: Interactive prompts require a TTY terminal ... at promptColumnsConflicts
  ```
  它**打印了错误却仍然以 0 退出**。compose 的 `depends_on: migrate: service_completed_successfully`
  只看退出码，于是判定迁移成功、`server` 照常启动，而库结构停在上一个版本。
  真实事故（2026-10-11）：`user` 表要从 `couch_db_name` 改名成 `timeline_db_name`，
  这个提示从 10-09 起就把**所有**待应用的变更一起卡住 —— 连新增的
  `user_timeline_settings` 表也没建出来，而 `user.timeline_db_name` 的缺失让
  聚合链路（用户库解析）根本跑不起来，表现为"用户库里一条条目都没有"。
- **排查**：
  ```bash
  docker logs $(docker ps -aq -f name=rssfed-prod-migrate) | tail -20   # 看有没有 promptColumnsConflicts
  docker exec rssfed-prod-postgres-1 psql -U rssfed -d rssfed -c '\d "user"'   # 与 src/db/*.ts 对照
  # 或直接让下面的校验脚本点名：
  docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate \
    pnpm exec tsx scripts/verify-schema.ts
  ```
- **解法**：把结构手工对齐到代码声明的样子（先在本地 `drizzle-kit push --verbose` 看清它想做什么），
  然后确认 `push` 能干净跑完：
  ```sql
  -- 例：把遗留列换成代码要的列（值需要另作迁移，见 [removed-mechanisms.md](removed-mechanisms.md) 的「合并单库后订阅/已读收藏“消失”了」）
  BEGIN;
  ALTER TABLE "user" DROP CONSTRAINT IF EXISTS "user_couch_db_name_unique";
  ALTER TABLE "user" RENAME COLUMN couch_db_name TO timeline_db_name;
  UPDATE "user" SET timeline_db_name = NULL;
  COMMIT;
  ```
- **防复发**：migrate 镜像的 CMD 现在是
  `drizzle-kit push --force && tsx scripts/verify-schema.ts`。后者直接对着数据库断言
  「代码声明的表/列都在」，缺任何一项就**非 0 退出**，`server` 因此不会被启动 ——
  这个哨兵覆盖的不只是 TTY 提示，而是"push 没真正生效"的整类问题。

## 整站 502：CouchDB 反复重启，日志报 `{error,eisdir}`

- **现象**：反代返回 502（Caddy 没有上游）。`docker ps -a` 里 `couchdb` 是 `Restarting`，而 `server` / `web` 停在 `Created`（**从未启动过**）；doco-cd 每轮都是 `dependency failed to start: container rssfed-prod-couchdb-1 is unhealthy`，重试永远失败。
- **原因**：CouchDB 启动时遍历 `local.d/` 读配置，撞上一个**目录** —— `config:read_ini_file` 返回 `{error,eisdir}`，Erlang 直接 `application_start_failure` 崩掉。
  这个目录是 Docker 建的：bind 挂载源缺失时，短语法 `源:目标` 会**自动把源创建成一个空目录**。而 compose 里的源是宿主机路径 `${RSSFED_DEPLOY_DIR}/couchdb-replicator.ini`，那份拷贝在 doco-cd 的 clone 目录之外、**靠手工维护**，没人同步就缺文件。
  链路是：源缺失 → Docker 建出空目录 → CouchDB crash loop → 永远不 healthy → `depends_on: service_healthy` 的 server/web 不启动 → 整站 502。
  **2026-10-11 的线上事故**就是这条：仓库新增 `deploy/couchdb-replicator.ini` 后，宿主机 `/home/ubuntu/rssfed/deploy/` 里没有这个文件，被建成了空目录。**11:55:16** 第一次报 `couchdb-1 is unhealthy`，此后 doco-cd 每 3 分钟重试、失败 200+ 次，整站 502 一直到 **18:39** 恢复 —— 共 6 小时 44 分。
- **排查**：
  ```bash
  docker ps -a --filter name=rssfed-prod        # couchdb Restarting、server/web Created
  docker logs --tail 40 rssfed-prod-couchdb-1   # case_clause,{error,eisdir} + config:read_ini_file
  ls -ld /home/ubuntu/rssfed/deploy/*.ini       # 看哪一项是 drwx 而不是 -rw
  ```
- **解法**：把宿主机上的那个目录换成仓库里的真实文件，然后重建 couchdb。**不用手工介入重建**：doco-cd 下一轮（≤3 分钟）会重试上一次失败的部署，文件补齐后自然成功。
  ```bash
  # 在服务器上
  ls -ld /home/ubuntu/rssfed/deploy/couchdb-replicator.ini   # drwx 即中招
  sudo rmdir /home/ubuntu/rssfed/deploy/couchdb-replicator.ini
  # 文件从本地仓库传（scp deploy/couchdb-replicator.ini ubuntu@<服务器>:/tmp/）之后：
  sudo cp /tmp/couchdb-replicator.ini /home/ubuntu/rssfed/deploy/
  md5sum /home/ubuntu/rssfed/deploy/couchdb-replicator.ini   # 与仓库里的对齐
  ```
  手工兜底重建：`docker compose --env-file .env.production -f docker-compose.prod.yml up -d`。
- **防复发**：compose 里这两条 bind 已改用**长语法 + `create_host_path: false`**，源缺失时部署直接**硬失败**（`invalid mount config ... bind source path does not exist`），既不会悄悄建目录，也不会把一个健康的 stack 换成崩溃的 stack。代价是宿主机那份 `RSSFED_DEPLOY_DIR` 必须与 `deploy/` 同步 —— 改动 `deploy/*.ini` 后要先传再部署，见 [docker-deployment.md](../docker-deployment.md) 第 10 节。
- **排查完顺手确认配置真生效**（挂上了不等于读到了）：
  ```bash
  docker exec <couchdb 容器> cat /opt/couchdb/etc/local.d/01-replicator.ini
  # 变量要在容器内展开，所以套一层 sh -c（直接写在 exec 后面会被宿主 shell 展开成空）
  docker exec <couchdb 容器> sh -c 'curl -s -u "$COUCHDB_USER:$COUCHDB_PASSWORD" \
    http://localhost:5984/_node/_local/_config/replicator'   # 期望 max_jobs=1000、max_churn=100
  ```

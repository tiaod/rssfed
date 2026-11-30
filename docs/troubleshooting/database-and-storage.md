# 数据库迁移与对象存储

[← 排障索引](README.md)

`drizzle-kit push` 的破坏性行为、表结构没生效、S3 桶。

## `drizzle-kit push` 要 DROP `fedify_kv_v2`，会删掉 Bot 私钥

- **现象**：本地 `pnpm db:push` 提示 `You're about to delete fedify_kv_v2 table with N items`；线上 migrate 跑的是 `push --force`，会**自动批准**这条 DROP。⚠️ 更隐蔽的是：**表为空时连提示都不出现**，drizzle 静默 DROP。
- **原因**：`fedify_kv_v2` / `fedify_message_v2` 由 `@fedify/postgres` 自建自管、不在本仓库 Drizzle schema 里，push 把它们当成「多余的副本」；而 `fedify_kv_v2` 存着 Bot 的 ActivityPub **密钥对**（键形如 `["_botkit","bots",{username},"keyPairs"]`），删掉即永久丢失联邦身份。
- **解法**：把这两张表移出 `public` —— Fedify 的表统一建在独立 schema `fedify` 下（独立连接设 `search_path`，启动时 `ensureFedifySchema()` 幂等建 schema），drizzle 默认只管理 `public`，结构上够不着；`drizzle.config.ts` 另留 `tablesFilter: ["*", "!fedify_*"]` 作第二道防线。
- **注意**：`fedify` schema 必须先于 Fedify 建表存在（Fedify 只建表不建 schema，缺失时建表会失败）。移库后 `public` 里的旧 `fedify_*` 空表可手工 DROP。

## 加唯一约束时 `push` 会问「是否 truncate 表」

- **现象**：给已有数据的表加 `.unique()` 后，`drizzle-kit push` 会问 `Do you want to truncate <table> table?`，而 `--force` 会走 truncate 分支（清空该表）。
- **解法**：别用 `--force` 硬跑。先用等价 SQL 手工加约束 —— 数据无重复时必然成功且保留数据，之后 `push` 会认为结构已对齐：
  ```sql
  ALTER TABLE bots ADD CONSTRAINT bots_preferred_username_unique UNIQUE (preferred_username);
  ```
- **同坑的非交互表现**：CI / 管道里没有 TTY 时 drizzle 直接报 `Interactive prompts require a TTY terminal` 退出，什么都没改；想加约束就走上面的手工 SQL（旧值全是 NULL 时 NULL 之间不冲突，加约束不会因重复失败）。
- **推论**：**新加的可空列别顺手加 `.unique()`** —— 唯一性是装饰性的，代价却是一次可能清空整表的迁移（`user.timeline_db_name` 就是这么处理的，见 [auth-schema.ts](../../packages/hono-server/src/db/auth-schema.ts) 的注释）。

## `pnpm db:push` 没跑，登录接口直接 500

- **现象**：`POST /api/auth/sign-in/email` 返回 500 且**响应体为空**，所有需要登录的接口都 401（看起来像认证坏了）；只有 `psql` 里能看到 `column "timeline_db_name" does not exist`。
- **原因**：Better Auth 查询 `user` 表用的是 Drizzle schema 里的完整列集合，**代码先于结构上线**（新增 `user.timeline_db_name` / `user_timeline_settings` 但没 `db:push`）时，任何读用户行的查询都报 SQL 错误。错误没有回显到 HTTP 响应里，很容易误判成 cookie / 代理认证问题。
- **解法**：`pnpm db:push`（生产由 compose 里的 migrate 服务跑 `push --force`）。排查时先看服务端日志里的 Postgres 报错，别急着怀疑认证链路。

## 上传报 `NoSuchBucket`

- **原因**：应用只做 PutObject，**不会自动建桶**。
- **解法**：首次部署后手动建一次（命令见 [docker-deployment.md](../docker-deployment.md) 第 9 节）。

## 用未签名请求探测 SeaweedFS 的 S3 端口返回 403

- **说明**：这是 `AccessDenied` 的正常响应，说明服务在监听，**不是故障**。

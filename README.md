# Mastodon → X · Cloudflare Workers + D1

通过 Buffer 将指定 Mastodon 账号的公开原创帖同步到 X。同步由 Mastodon 的 `status.created` Webhook 触发，无需轮询或 Cron。

```text
Mastodon Webhook → Worker 验签、筛选 → D1 入库 → Queue → Buffer → X
```

Queue 用于快速接收 Webhook、后台完成多图和串帖，以及失败重试。D1 保存同步记录。

默认只同步指定账号的公开原创帖，忽略回复、转嘟、编辑及非公开帖子。支持图片、图片描述和 CW。超长正文按 X 字符权重拆成串帖，图片放在第一条。正文原有的链接会保留。视频、音频、投票会记录为失败，留待人工处理。

每帖最多支持 4 张图片，媒体上传需要 Buffer API Key 的 `assets:read` 和 `assets:write` 权限。带 `sensitive` 标记的来源帖需手动发布以保留标记。串帖受 Buffer 套餐限制。Buffer 接收后在 D1 写入 `buffer_post_id` 和 `buffer_status`，确认 `sent` 后才记为成功。若查询次数用完，可用 `/admin/retry/帖子ID` 继续检查状态。

## 部署

需要 Node.js 24、Cloudflare 账号、能够配置 Webhooks 的 Mastodon 实例及连接了 X 的 Buffer 账号。

首次部署时，复制 `wrangler.example.jsonc` 为 `wrangler.jsonc`。如果已有本地配置，请保留原文件。Git 会忽略 `wrangler.jsonc` 和 `.dev.vars`。

在项目目录执行以下命令，安装依赖并创建 D1 数据库和队列。

```sh
npm ci
npx wrangler login
npx wrangler d1 create mastodon-x-worker
npx wrangler queues create mastodon-x-worker
```

在 `wrangler.jsonc` 中，用 D1 创建命令返回的 `database_id` 替换全零占位值。如果有多个 Cloudflare 账号，可在配置顶层指定 `account_id`。按下表填写 `vars`。

| 配置 | 示例与用途 |
| --- | --- |
| `MASTODON_ORIGIN` | 你的 Mastodon 实例根地址，如 `https://social.example.com` |
| `MASTODON_ACCOUNT_ID` | 该实例上的账号数字 ID，必须作为字符串填写 |
| `LONG_POST_MODE` | `thread` 自动拆串帖；`hold` 遇到长文暂停该条同步 |
| `BUFFER_CHANNEL_ID` | Buffer 内已连接的 X 渠道 ID |
| `BUFFER_ORGANIZATION_ID` | Buffer 组织 ID，供图片上传使用 |

账号 ID 可从实例的 `GET /api/v1/accounts/lookup?acct=你的用户名` 响应读取。

初始化数据库，添加密钥，再部署：

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put MASTODON_WEBHOOK_SECRET
npx wrangler secret put BUFFER_API_KEY
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

`ADMIN_TOKEN` 自行生成一个足够长的随机值，用于管理接口。`MASTODON_WEBHOOK_SECRET` 必须与 Mastodon 管理页面显示的签名密钥相同。密钥不要写入 `wrangler.jsonc` 或提交到版本库。

## 配置 Mastodon Webhook

在实例「管理 → Webhooks」添加：

```text
URL: https://worker.example.com/webhook
事件: status.created
模板: 留空，使用默认 JSON
```

将 `worker.example.com` 替换为部署后得到的 Worker 域名。使用支持 `status.created` 的 Mastodon 版本，并确保拥有 Webhooks 管理及对应事件权限。把该 Webhook 的 Secret 同步到 Worker 的 `MASTODON_WEBHOOK_SECRET` 后再启用。

Worker 对原始请求体验证 `X-Hub-Signature: sha256=...`。入库及入队成功后返回 202，不必等待 X 发帖。重复入队由 D1 的原子状态更新拦截。

## 查询和重试

管理接口均要求请求头：

```text
Authorization: Bearer 你的ADMIN_TOKEN
```

| 接口 | 用途 |
| --- | --- |
| `GET /health` | 公开的 Worker 存活检查 |
| `GET /admin/jobs` | 最近 50 条同步记录及错误 |
| `POST /admin/retry/帖子ID` | 重新入队失败、待处理的任务，或查询 Buffer 待确认的任务 |

Queue 对确定未提交的失败按退避延迟重试，配置最多 5 次重试。Buffer 返回目标帖链接时，D1 也记录其中的 X 帖子 ID。

| D1 状态 | 含义 |
| --- | --- |
| `queued` | 已接收，等待入队或消费 |
| `processing` | 消费者已原子领取 |
| `sent` | 所有帖子已确认发送并记录 |
| `failed` | 没有未确认的发帖请求，可以安全重试未完成部分 |
| `uncertain` | 某次发帖可能成功，需要核查 |

网络超时、5xx 或发帖成功后的记录保存异常可能留下 `uncertain` 或 `processing` 记录。先在 Buffer 和 X 核实发布结果。确认未发布后才将状态改为 `failed` 并调用重试接口。旧记录若已包含部分串帖的 X 帖子 ID，需要手动处理。

D1 的唯一键是 `(instance, status_id)`。它能防止并发重复领取，但不能让 X 发帖与数据库写入成为同一个事务，因此不承诺跨服务绝对不重不漏。

## 本地验证

安装依赖后，可直接用示例配置检查打包结果，无需连接真实服务。

```sh
npm test
npx wrangler deploy --dry-run --config wrangler.example.jsonc
```

测试使用 Node 内置 SQLite 和模拟 Buffer 接口，覆盖并发去重、模糊结果、签名和图片同步。

本地运行时，复制 `wrangler.example.jsonc` 为 `wrangler.jsonc`，复制 `.dev.vars.example` 为 `.dev.vars`。填写测试配置及凭据后执行以下命令。

```sh
npm run db:local
npm run dev
```

## 费用和边界

Cloudflare Workers、D1、Queues 和 Buffer 分别受各自套餐配额约束。

[Mastodon Webhooks](https://docs.joinmastodon.org/admin/webhooks/) · [Cloudflare D1](https://developers.cloudflare.com/d1/) · [Queues](https://developers.cloudflare.com/queues/) · [Buffer API](https://developers.buffer.com/)

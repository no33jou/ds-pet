# ds-pet · 大肥鱼

一个独立运行的 Node 服务：用一个普通 Sunny 账号接入群聊，由 DeepSeek 驱动，既陪聊，也当私人秘书，把群里的 bug / 需求记到飞书多维表格。

不改 Sunny 客户端，不依赖后端新接口。

## 准备

- Node ≥ 24（用原生 TypeScript 类型擦除直接运行，无构建步骤；`node:sqlite` 会打印 ExperimentalWarning，可忽略）
- 一个 IM MCP server，见下面「IM 接入」
- 本机 `lark-cli auth login` 过
- 一个专用的 Sunny 账号给大肥鱼，以及一个测试群

## 跑起来

```bash
npm install
```

```bash
cp config/ds-pet.example.json config/ds-pet.json
```

DeepSeek key 放钥匙串（或设环境变量 `DEEPSEEK_API_KEY`）：

```bash
security add-generic-password -s ds-pet-deepseek -a ds-pet -w
```

pet 不自己连 IM，它是一个 MCP client：用 `config/ds-pet.json` 里的 `im.command` 拉起一个 IM MCP server（stdio），收发都经过它。约定见下面「IM 接入」。

表情包库归 pet 管：`node ops/import-stickers.ts <PNG 目录>` 经 IM server 的 `create_sticker` 上传注册，写进 `~/.ds-pet/stickers.json`；发送时 pet 把选中的那条交给 `send_sticker`。如果 IM server 一个账号只允许一个客户端，导入要先停 bot，导完再启动。动图表情是 MP4（按 `.mp4` 播放，无透明通道，白底）：`python3 ops/stickers/animate.py <原图目录> <输出目录>` 把静态原图做成逐帧动作，`swift -suppress-warnings ops/stickers/encode.swift <帧目录> <名字.mp4>` 编码；把 `名字.mp4` 和同名的 `名字.png`（封面帧）放进一个目录，同样用 `import-stickers.ts` 导入。

仓库里有两套表情包：`assets/stickers` 是九张静态表情（加油、困了、好耶、委屈、忙碌中、收到、生气、谢谢、贴贴，`node ops/import-stickers.ts assets/stickers` 导入）；`assets/stickers-animated` 是九张动态表情：冲鸭、呜呜、打哈欠、气鼓鼓、赶工、蹦起来、蹭蹭、遵命和鞠躬。停止 bot 后执行 `node ops/import-stickers.ts assets/stickers-animated`，再启动 bot 即可使用；这些名字与原来的静态表情不同，会一起保留。导入前可在命令末尾加 `--dry-run` 检查文件，重复导入会跳过已注册的名字。

`owner.sunnyUserId` / `sunny.groups` 手动填。

启动：

```bash
npm start
```

大肥鱼写工单的口径在 `skills/sunny-base/SKILL.md`，由 `secretary.skill` 加载，内容是团队怎么写 Bug 和需求、字段选项、优先级含义；表结构变了要同步改它。

## IM 接入

pet 和 IM 之间只隔一个 MCP server，换 IM 就是换 `im.command`。启动时 pet 会检查下面 7 个工具都在，缺了直接报错退出。

**入站**：server 声明 `claude/channel` 能力，每条消息推一个 `notifications/claude/channel`（和 [Claude Code channels](https://code.claude.com/docs/en/channels-reference) 同一个通知）。`content` 是正文（语音给转写），`meta` 的值都是字符串：

| 键 | 说明 |
|---|---|
| `chat_id` | `group:<数字 id>` 或 `dm:<对方数字 id>` |
| `message_id`、`user_id`、`ts` | 消息 id、发送者数字 id、毫秒时间戳 |
| `kind` | `text` / `voice` / `image` / `video` / `file` / `sticker`，其他类型 pet 不读 |
| `mentions`、`mentions_all` | 被 @ 的用户 id（逗号分隔）、是否 @所有人 |
| `reply_to`、`reply_to_user_id`、`reply_to_text` | 引用的消息 |
| `attachments` | JSON 数组：`[{kind, url, name?, size?, content_type?}]`，表情包是 `kind: "sticker"` |
| `encrypted` | `"true"` 时 pet 不读 |

**出站工具**（参数 → 返回）：

| 工具 | 参数 | 返回 |
|---|---|---|
| `get_me` | — | `{id}` 机器人自己的 id |
| `get_users` | `{user_ids}` | `{users: [{id, name, username}]}` |
| `send_message` | `{chat_id, text, reply_to?, mention_user_ids?}` | `{message_id}` |
| `send_sticker` | `{chat_id, sticker, reply_to?}`（`sticker` 是 `create_sticker` 返回的对象） | `{message_id}` |
| `send_voice` | `{chat_id, text}`，server 自己合成 | `{message_id}` |
| `react` | `{chat_id, message_id, reaction}`（赞 / 爱心 / 笑 / 哭 / 庆祝 / 加油 / 疑问 / 惊讶） | — |
| `create_sticker` | `{name, image_base64, width, height, thumbnail_base64}` | `{sticker}` |

工具失败用 MCP 的 `isError` 返回一句话，pet 会读出来。

**用别家的 IM**：现成的 IM MCP server 都还得写一层适配才能接上，因为工具名和 id 格式各家都不一样。可以参考的起点：

- [Claude Code channels](https://code.claude.com/docs/en/channels) 的官方 Telegram / Discord / iMessage 插件：入站用的就是同一个 `notifications/claude/channel`，回消息的工具叫 `reply` / `react`，id 也不是纯数字。改它最省事：把工具名改成上表的，`chat_id` 映射成 `group:` / `dm:`，补齐 `get_me` / `get_users`。平台不支持的工具也要注册（启动检查只看名字），调用时返回 `isError`：`send_voice` 失败 pet 会改发文字，`react` 失败就当没点；不导入表情包，pet 就不会调 `send_sticker` / `create_sticker`。
- 社区的 Telegram、Slack、WhatsApp MCP server（[mcpservers.org](https://mcpservers.org) 上能搜到）大多只提供「发消息 / 查消息」，没有推送。要在外面包一层，把新消息转成上面的通知。

## 安全开关

| 配置 | 默认 | 说明 |
|---|---|---|
| `secretary.dryRun` | `true` | 写飞书只带 `--dry-run` 打印请求；群里回执会注明「演练模式」 |
| `proactive.enabled` | `false` | 非工作群主动发言总开关（示例默认关闭，本机已开启） |
| `sunny.groups` | 测试群 | 白名单之外的群一律不响应 |

## 用法

群里：

- `@大肥鱼 …` 聊天；开启 `proactive.enabled` 后，非工作群也可不经 @ 接话。`tone: "工作群"` 禁止主动发言，未配置 tone 按闲聊群处理。每群间隔至少 120 分钟、每天最多 3 次，22:00–09:00 安静；主动发言和定时发言共用限额，直接 @ / 回复不受限。
- `@大肥鱼 记个 bug …` / `记个需求` / 回复某条消息并 `@大肥鱼 记一下`
- 被动识别到的 bug / 需求只私信 owner，不在群里说

私聊（owner）：

- 一张单只装能一起做的端：iOS 和 Mac 可以同一张，Android / Web / 后端各记各的；报告跨了端会拆成几张预览分别确认。查重对着表里所有没关的记录（含等验收的）：同一组端的提示「合并」，别的端的只标出关联
- 群里和主人私聊可以直接问表：「安卓还有哪些 P0 没修」「语音相关的需求有哪些」，鱼用 `lark_query` 只读查询
- 候选卡：回 `1` 记录 / `2` 换类型记录 / `3` 忽略 / `4` 合并；多张卡时用 `7 1`
- `今天记了什么`、`本周新 bug`、`SPB-0123 怎么样了`、`候选`
- 每天 `secretary.digestAt` 收日报

- `看板` / `项目进度`：两张表进行中 + 待验收的条目；配了 `secretary.weeklyAt` 每周私信周报
- `拆 SPT-12` → 预览 → `拆分通过` / `拆分取消`
- `绑定 <uid> <飞书名字或邮箱>` / `解绑 <uid>` / `谁是谁`：Sunny ↔ 飞书人员映射，平时按名字自动匹配，需要 `lark-cli auth login --scope "contact:user:search"`

群里任何人：`SPT-12 开始做了 / 做完了`、`SPB-3 修好了 / 验收通过 / 打回` 推状态（只有 owner 和记录上的人生效）；鱼追问需求缺的信息时，回复那条问题即可补进记录。截图、录屏、日志文件和一句话一起发（或者回复它们说「记个 bug」）时，鱼按需下载：截图只在要识别时才下（`vision` 配置，最多 3 张），日志、录屏等文件只在真正写入飞书（记录、合并）时才下。写入时日志的报错行进记录正文，所有文件上传到飞书附件；候选卡被忽略就什么都不下。

任何人：`别记这个`（删掉最近 30 分钟从该会话提炼的记忆）；私聊 `你记得我什么`。

owner 私聊：`记忆` / `记忆 <群名|关键词>` / `忘掉 #12`（看和纠正记忆）；`进化清单` / `进化 3 完成`（群友对鱼本身提的要求）。群的语气在 `sunny.groups[].tone` 配（人设里的 `## 语气：工作群` 等小节）。

群里 owner @鱼：`/init [群名]`（开启当前群）/ `/closeGroup`（关闭并移出）/ `/setTone 工作群` / `/freeChat on|off`（自由聊天：每条消息都看、无冷却、无安静时段、模型自己决定接不接，一天上限 1000 句），鱼在这个群上下班、换语气，直接写回配置不用重启；私聊 `群列表` 查看。

**Work**（需 `work.enabled = true`，只有 owner 能用；）：

- 群里 `@大肥鱼 work 看下 SPB-0123 …` 或私聊 `work 看下 #7` → 秒回「P5 开工」，后台只读跑 coding CLI 出 plan；plan 全文私聊 owner，群里只发一句结论
- 私聊回 `通过` / `改 <意见>` / `算了`（可带编号 `P5 通过`）；通过后原群广播，由人照 plan 动手
- `work 状态`、`work 开` / `work 关`、`work 用 agy`、`work android 用 codex`：直接改 `config/ds-pet.json`，不用重启
- 配了 `work.github`：PR 打开 / 合并回群一句，带上关联 SPB/SPT 的当前状态；合并时 @ 并私信验收人（需求的 PM/设计、Bug 的提交人、`secretary.qa` 按平台配的测试）。先 `node ops/probe-github.ts --since 1d` 看看会发什么、会叫谁

**Thread**：已经记过的问题，后续消息只要「回复那条报告」或写明 `SPB-0123`，就自动归到那条 Thread 上。被 @ 或问「怎么样了」才回话，否则只记账、进日报，不再走一遍闲聊判断。

## 开发

```bash
npm test
```

```bash
npm run typecheck
```

运行时数据在 `~/.ds-pet/`（`memory.db`、计划、日志；IM 凭证归 IM server 管），可用 `DS_PET_HOME` 改位置。

想看图里那一轮到底给了哪些工具、工具回了什么：

```bash
node ops/probe-tools.ts              # 最近 20 次工具调用
node ops/probe-tools.ts dm:10001 50 # 只看主人私聊，最近 50 次
```

只读，bot 在跑也能看（WAL）。每次模型调用的 token / 缓存命中 / 耗时在 `bot.log` 的 `[model] model turn` 行，按 `tag` 区分聊天、记忆提炼、记录识别。日志每天一个文件：`~/.ds-pet/logs/ds-pet-YYYY-MM-DD.log`（IM server 的 stderr 也在里面，保留 14 天，`ops/pet.sh log` 跟当天的）；`bot.log` 只剩崩溃堆栈。

后台跑（nohup，不装 launchd；崩了不会自动拉起）：`ops/pet.sh start|stop|restart|status|log|clean`（本机专属的设置写在不提交的 `ops/pet.local.sh`：`clean_dirs` 是 start 时超过 5G 就删的构建缓存，`im_pattern` 是 stop 时要等它退出的 IM server 进程）；`ln -s $PWD/ops/pet.sh ~/.local/bin/pet` 后可在任意目录 `pet restart`。

常驻（pet 会自己拉起 IM server，任一退出 launchd 一起重启，日志在 `~/.ds-pet/logs/`）：

```bash
sed -e "s#__REPO__#$PWD#; s#__HOME__#$HOME#g" ops/com.dspet.agent.plist > ~/Library/LaunchAgents/com.dspet.agent.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.dspet.agent.plist
```


**看图、读文件、语音**：

- 配了 `vision` 后，鱼能用 `view_image` 看本会话 30 分钟内的图片和表情包，自己判断要不要看，不看不花钱，同一张只识别一次（动图表情看不了）；它还能用 `read_file` 调 DeepSeek 的 OCR 接口，逐字读本会话 30 分钟内的图片和 PDF / Word / PPT（按页计费）。没人问到的图不下载、不识别。
- `voice.replyWithVoice` 打开后，别人发语音就用语音回，打字说「发个语音」也行；超过 `voice.maxChars` 的回答照旧发文字。语音由 IM server 的 `send_voice` 合成（pet 只给文字；`npm run tts:setup` 可以装一个 edge-tts 给 IM server 用），音色和语速在 IM server 那边配；本配置里的 `voice.engine / timbre / rate` 已无效。
- `node ops/probe-web.ts [--ocr 文件]` 用真实 key 各打一次搜索、抓取（和 OCR），确认接口通。

**对话查询**（`query` 配置，修改后重启）：

```json
"query": {
  "web": true,
  "roots": [{ "name": "my-ios-app", "path": "~/Desktop/my-ios-app" }]
}
```

- 主人私聊「查一下 my-ios-app 的登录逻辑」：DeepSeek 直接列文件、搜索源码、按行读文件，回答引用文件和行号。
- 普通私聊或白名单群聊「搜索 Swift 官方并发文档」或「读一下 https://…」：搜索公开网络或读取 HTTPS 网页，回答附来源。
- 公网查询面向普通对话；本地代码查询只在主人私聊开放，群里即使是主人也拿不到本地工具。普通「查一下 / 看下」不再触发 Worker；主人需要开发方案时说「work 任务描述」，群里还需 @ 鱼。
- 本地查询只读配置的目录，跳过隐藏文件、常见凭证文件、符号链接和构建目录；单文件上限 1 MB。搜索用 ripgrep（遵循仓库 .gitignore，本机没有 rg 时退回原来的逐文件扫描），最多返回 100 条，大仓库里不再被扫描上限截断。读取的源码片段会发送给 DeepSeek。
- 网络搜索和网页读取使用 [DeepSeek 官方 Search / Fetch API](https://api-docs.deepseek.com/guides/search/)，复用现有 API key，按服务定价计费。网页由 DeepSeek 服务端读取，无需本机直连目标网站；只接受公开 HTTPS URL，不支持登录页。单次回复最多 6 轮查询，每轮最多 4 个调用。没人 @ 时鱼自己接话的那一轮不带任何工具。

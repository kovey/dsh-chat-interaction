# 给其他插件用的交互 API

本包除了自己接 IM，还可以作为**其他插件的 IM 交互层**：任何插件都可以通过
`ctx.get('chatInteraction').api` 发消息、问问题、发带按钮的通知、注册 `/命令`，
不必再实现渠道连接、去重、卡片、等待回复、令牌防重放这些基础设施。

> 契约版本：`apiVersion = 1`（见文末「版本策略」）。类型定义随包导出，可直接 import。

## 快速开始

```ts
import type { ChatInteractionApi } from 'dsh-chat-interaction'

export const name = 'my-plugin'
export const inject = ['chatInteraction']

export function apply(ctx: any) {
    const layer = ctx.get('chatInteraction') as { api?: ChatInteractionApi } | undefined
    const chat = layer?.api
    if (!chat || chat.apiVersion < 1) return   // 宿主没装 / 版本太旧：安静降级

    // 发一条消息（渠道/会话可省略，省略时用该渠道记录的 active chat）
    void chat.sendText({ channel: 'feishu' }, '我的插件已启动')

    // 问一个问题（阻塞等回答；超时返回错误而不是抛异常）
    void chat.ask({
        channel: 'feishu',
        title: '要继续吗？',
        options: [
            { value: 'yes', label: '继续', type: 'primary' },
            { value: 'no', label: '停止', type: 'danger' },
        ],
        timeoutMs: 60_000,
    }).then((ans) => {
        if (ans.ok && ans.value.value === 'yes') { /* … */ }
    })
}
```

## 设计原则（为什么它能放心依赖）

1. **不抛异常**：所有可预期的失败（没会话、渠道不支持、超时、被取消）都返回
   `{ ok: false, code, message }`；`code` 是稳定字符串，可分支处理。
2. **一次性令牌**：本 API 发出的每个按钮都带 `ask:<nonce>:<value>` /
   `act:<nonce>:<value>`。转发来的旧卡、上一轮的卡、别人请求的卡点了也**不会**
   误命中当前等待（会继续等真正的回答）。
3. **能力协商**：支持卡片就发卡片；不支持就把按钮渲染成 `1) 2)` 编号文本；
   连文件都不支持时 `sendFile` 明确返回 `channel-unsupported`，不会静默丢内容。
4. **可释放**：每个注册（命令 / 观察者）都返回 `{ dispose() }`；插件卸载或 HMR
   重载时全部自动释放（`api.dispose()` 也会清空）。
5. **不抢 agent 的活**：问答/按钮等待只消费**匹配的**消息（`hub.waitFor` 过滤谓词），
   普通聊天照常交给 agent。

## 目标（target）解析

所有发送/问答方法都接受同一种 `ChatTarget`：

| 写法 | 含义 |
|---|---|
| `{ channel: 'feishu', chatId: 'oc_x' }` | 明确指定（最可控） |
| `{ agent: { id } }` | 该 agent 绑定的会话（多 agent 部署） |
| `{ channel: 'feishu' }` | 该渠道记录的 active chat |
| `{}` | 任一渠道的 active chat |

解析失败返回 `{ ok: false, code: 'no-target' }`。

> `api.authorization()` 是唯一允许**省略 target** 的方法：省略时只解析"当前 agent 回合的会话"
> （见「授权」一节），**不会**回退到上表的 active chat。

> **`p2pChat` 的语义**：每个项目/渠道的 `<项目>/.dsh/chat-interaction/<channel>-last-p2p-chat.txt` 记录的是
> **最后一个私聊者**（最近一次 P2P 入站消息的会话 id），**不是"当前审批人"也不是通用目标**。
> 把它当作审批目标是一个坑：它可能已经换成别人。发问前若要断言"这确实是私聊"，用
> `api.resolveChat(target)` / `api.chatKind(target)` 查询，而不是只信配置。

## API 参考

### 元信息

| 方法 | 返回 |
|---|---|
| `api.info()` | `{ apiVersion, pluginVersion, channels }` |
| `api.channels()` | `Array<{ name, label, connected, capabilities }>` |
| `api.capabilities(channel)` | `ApiResult<{ cards, richText, images, files?, inbound }>` |
| `api.status(channel)` / `api.connect(channel)` / `api.disconnect(channel)` | 监听器状态与连接控制（受渠道租约约束） |
| `api.authState(channel)` | 权限模式 / allowlist / active chat / 待确认问题 |
| `api.authorization(target?)` | `ApiResult<{ authorized, restricted }>` —— 该会话**能否授权**（`target` 可省略 = 当前 agent 回合的会话，见下节） |

### 授权（谁能审批）

部署方可以用 `authorization.chats` / `<渠道>-authorized-chats.txt` 把**授权能力**限定到指定会话。
下游插件只需要读一个**布尔**，不需要知道名单内容（API 也从不返回名单）：

```ts
const auth = chat.authorization({ channel: 'feishu', chatId: 'oc_x' }) // 显式指定会话
const here = chat.authorization()                                      // 当前 agent 回合的会话
if (auth.ok) {
    auth.value.authorized   // 该会话能否授权/审批
    auth.value.restricted   // 是否配置了授权限制；false = 未配置，人人可授权（向后兼容）
}
if (!here.ok && here.code === 'no-target') {
    // 回合外调用（或该 agent 不是被渠道消息唤醒的）：请显式传 { channel, chatId }
}
```

`authorization(target?)` 的解析顺序：

1. **显式 `target`** → 与其它方法完全相同的解析（见「目标解析」）；行为与旧版本一致。
2. **省略 `target`** → `ctx.get('agents').currentInitiator()` 取当前回合的 agent，用其 id 查本插件
   记录的渠道来源（`origin`：最近一次把渠道消息转交给该 agent 的 channel + chatId）。
   命中时返回结构与显式传参**完全一致**（同样的 `authorized` / `restricted`）。
3. **两者都拿不到**（回合外、宿主无 `agents` 服务、或该 agent 从未被渠道消息唤醒）→
   `{ ok: false, code: 'no-target' }`。**不猜"最后活跃会话"**，也不读 active chat 文件——
   拿不到上下文时宁可拒绝，也不把一个可能已经换人的会话当成当前会话。

> **回合外调用请显式传参**：`currentInitiator()` 只在 agent 回合内（含其发起的异步调用链）有值。
> 定时任务、宿主启动钩子、其它插件的后台循环等回合外代码请传 `{ channel, chatId }`
> （或 `{ agent }` / `{ channel }`）。

- 同一结论也会写在每条入站消息上：`api.onInbound` 收到的 `msg.authorized`
  （`false` = 该会话未授权；未配置授权时恒为 `true`，便于下游统一读取）。
- **强制点在本插件**：未授权会话的 `ask` / `confirm` 直接返回
  `{ ok:false, code:'unauthorized-chat' }` 且**不发卡片**；审批卡（含 harness 审批桥）
  也不会发给未授权会话；插件不执行该会话的 `/命令`、不发权限模式卡。
- **工具执行是硬边界**：未授权会话的**所有**工具调用都在 `tools/pre-execute` 最前面被拒绝
  （`{ kind:'deny' }`）——包括 manual 模式 allowlist 里的命令、非 bash 工具（write/edit 等）
  以及 auto 模式；**不弹审批卡**，审批账本记一行 `decision:'unauthorized-chat'`
  （`toolName` 为被拒工具）。它连白名单命令也执行不了，只能闲聊/只读。
  本地（非渠道来源）turn 不受影响。
- **通知不受限**：`notify` / `sendX` 照常可用 —— 通知不构成授权。
- **授权只影响本插件的审批/命令/问答，不影响消息转发**：未授权会话的消息**仍然**进入
  `onInbound`（`authorized:false`）并仍然转交 agent（闲聊/只读，提示词带未授权安全约束）。
  下游插件据此自行决策自己要不要拒绝。

> 名单本身不通过 API 暴露（只有布尔）；`restricted` 只回答"是否配置了限制"。
> 未配置授权列表时行为与旧版本完全一致（`restricted:false`、`authorized:true`）。

### 发送

```ts
await chat.sendText(target, '纯文本')
await chat.sendRichText(target, '标题', '正文')          // 渠道不支持富文本时自动转纯文本
await chat.sendCard(target, { title, body, buttons })  // 不支持卡片时渲染成编号文本
await chat.sendFile({
    ...target,
    path: 'reports/out.md',   // 相对 root 或绝对路径
    root: '/path/to/project', // 默认 process.cwd()
    name: '报告.md',
})
```

`sendFile` 只允许**项目工作区内**的文件（realpath 包含校验，拒绝 `../` 逃逸与指向外部的
符号链接）——避免被诱导把 `~/.dsh/feishu-app.json` 这类文件发进聊天。

所有发送返回 `ApiResult<{ channel, chatId, messageId? }>`。

### 问答（阻塞）

```ts
const ans = await chat.ask({
    ...target,
    title: '部署到哪个环境？',
    options: [
        { value: 'staging', label: '预发' },
        { value: 'prod', label: '生产', type: 'danger' },
    ],
    timeoutMs: 120_000,
    from: ['ou_xxx'],            // 可选：只接受这些人的回答
    defaultOption: 'staging',    // 可选：超时返回该值而不是 timeout 错误
})
if (ans.ok) {
    ans.value.value    // 'staging' | 'prod'（或自由文本）
    ans.value.via      // 'click' | 'text'
    ans.value.by       // 回答者平台 id
    ans.value.messageId
}
```

返回的 `AskAnswer` 带**出处**：`chatId`（答案来自哪个会话）、`chatKind`（`p2p` / `group`，
平台报告时才存在）、`by`（谁答的）、`messageId`（哪条消息）——审批台账可以因此写清
"谁、从哪个会话、哪条消息"。

> **`by` 的取值**：飞书里优先是 `open_id`（回调中始终存在），缺失时回退 `user_id`。
> 白名单（`from` / 审批人名单）按**任一可用标识**匹配：写 `open_id` 或 `user_id` 都能命中；
> 两个标识都拿不到时按未授权处理（fail closed）。`open_id` 更稳定，推荐用它。

- 答案可以是：按钮点击、选项 `value`、选项 `label`、**1 起始的序号**。
- 无 `options` 时，下一条（匹配 `from` 的）消息就是答案。
- 等待期间无关消息不会打断，也不会被吞掉（它们继续按正常路由处理）。
- **未授权会话**（见「授权（谁能审批）」）直接返回
  `{ ok:false, code:'unauthorized-chat' }`，不会发卡片、也不会等待回答；`confirm()` 同理。

**被忽略的回答是可观测的**（"有人试图代答"不能只表现为超时）：

```ts
const sub = chat.onAnswerIgnored((e) => {
    // e: { channel, chatId, by?, text, messageId, reason: 'sender-not-allowed' | 'option-mismatch', at }
    audit.write(e)               // 谁在哪个会话、用哪条消息试图回答
})
const stats = chat.stats()       // { askedQuestions, ignoredAnswers, ignoredBySender, ignoredByOptions }
sub.dispose()
```

忽略只影响那一条消息：`ask()` 会继续等待，后续合法回答仍然生效（不会吞掉问题）。

**会话类型查询**（发问前断言"这确实是私聊"）：

```ts
const kind = chat.chatKind({ channel: 'feishu', chatId: 'oc_x' })   // ok: 'p2p' | 'group'；未知 → unknown-chat
const chatInfo = chat.resolveChat({ channel: 'feishu', chatId: 'oc_x' }) // { channel, chatId, kind? }
```

类型来自**已观测到的入站消息**（平台报告的 `chatType`）或项目 p2p 标记；两者都没有时明确返回
`unknown-chat`，而不是猜。

`confirm()` 是问答的语法糖，**超时按拒绝处理**（fail-closed）：

```ts
const r = await chat.confirm(target, { body: '现在发布吗？' }, { timeoutMs: 60_000 })
if (r.ok && r.value.confirmed) { /* … */ }
```

### 通知 + 异步按钮

```ts
const n = await chat.notify({
    ...target,
    level: 'warn',                       // info | warn | error | success
    title: '构建失败',
    body: '第 3 步超时',
    actions: [{ value: 'retry', label: '重试' }, { value: 'skip', label: '跳过' }],
})
if (n.ok && n.value.actionToken) {
    const action = await chat.waitForAction({ ...target, token: n.value.actionToken, timeoutMs: 300_000 })
    if (action.ok) console.log('用户选择', action.value.value)
}
```

`waitForAction` 只消费**该 token** 的按钮点击；普通消息与别的卡片的点击都放行。
返回的 `ActionAnswer` 同样带出处：`chatId` / `chatKind` / `by` / `messageId`。

### Slash 命令

```ts
const sub = chat.registerCommand({
    name: 'deploy',                      // 用户输入 /deploy prod
    description: '部署到指定环境',
    usage: '/deploy <env>',
    async handler(ctx) {
        // ctx: { channel, chatId, args, text, message, reply, log }
        if (!ctx.args[0]) return { text: '用法: /deploy <env>' }
        await ctx.reply.text('开始部署…')
        return { text: `已部署到 ${ctx.args[0]}` }
    },
})
// sub.dispose() 取消注册
```

命令**优先于**待确认问题与任务模式（`/deploy` 是明确意图，不会被当成卡片答案或任务补充），
执行后不再唤醒 agent。命令名只允许 `[a-z0-9][a-z0-9_-]{0,31}`，重复注册会抛错。

### 观察入站消息

```ts
const sub = chat.onInbound((msg) => {
    // 每条去重后的入站消息（只读观察；想回复请用 sendX / ask）
})
sub.dispose()
```

观察者**不能消费**消息（消息仍会走正常路由/唤醒），抛错会被记录而不影响管线。

**授权标记**：每条消息都带 `authorized: boolean`（`msg.authorized`）——

| 值 | 含义 |
|---|---|
| `true` | 该会话可以授权/审批（**未配置授权列表时恒为 `true`**，向后兼容） |
| `false` | 该会话未授权：本插件不会为它发审批卡、不执行 `/命令`，但消息**照常投递**给观察者与 agent（闲聊/只读） |

观察者拿到的是与 agent、router **同一个对象**（授权结论在去重后、路由前就写好了），
所以下游插件可以据此自行决定"这条消息能不能当授权用"；本插件只提供事实与自己的边界。

```ts
const sub = chat.onInbound((msg) => {
    if (msg.authorized === false) {
        audit.write(`${msg.channel}/${msg.chatId} 未授权，忽略其审批类请求`)
        return
    }
    // …按授权会话处理
})
```

**附件契约（图片与文件）**：观察者拿到的是与 agent 相同的 `InboundMessage`，附件已经落地成本地文件：

| 字段 | 含义 |
|---|---|
| `imagePaths?: string[]` | 已下载图片的**本地绝对路径**（用 `read_image` 读） |
| `imageErrors?: string[]` | 单张图片下载失败的原因（消息仍会投递） |
| `files?: InboundFile[]` | 非图片附件（PDF / 文档 / 压缩包 / 语音…），每项 `{ path, name?, mime?, size?, kind? }` |
| `fileErrors?: string[]` | 文件下载失败原因；失败**不会**让消息丢失 |

```ts
const sub = chat.onInbound((msg) => {
    for (const p of msg.imagePaths ?? []) console.log('图片', p)
    for (const f of msg.files ?? []) console.log('文件', f.name, f.path, f.size)
})
```

> 路径都指向 `<项目>/.dsh/chat-interaction/<channel>-media/`（保留期见 `mediaRetentionDays`）。
> 同一份路径也会出现在 agent 的提示词里（`图片文件:` / `文件:` 行），所以两个消费方看到的是**同一批文件**。

**富文本结构（`rich`）**：飞书 `post`（富文本）消息额外带 `rich`，观察者不必再解析平台私有 JSON。
`text` 仍是原来的扁平文本（向后兼容）；`text` / `image` 等非 post 消息不带 `rich`。

| 字段 | 含义 |
|---|---|
| `rich.title?: string` | 富文本标题（飞书 post 的 `title`） |
| `rich.blocks: RichSpan[][]` | 按**原段落**分组的 span 列表，顺序与消息一致；一行一个 block |

`RichSpan.type`（每个由平台 seg 生成的 span 都带 `raw?: unknown`——该 seg 的**原始内容**；结构随平台变化，
只作补充，稳定字段请用下表的规范化字段）：

| type | 含义 | 相关字段 |
|---|---|---|
| `text` | 普通文本 | `text` |
| `bold` / `italic` / `strike` / `underline` | 带样式的文本（飞书 `style` 映射；一个 span 只取一种样式） | `text` |
| `link` | 超链接 | `text`、`href` |
| `mention` | @某人 | `mentionId`（飞书 `user_id`）、`mentionName`、`text` |
| `image` | 图片 | `imageKey`；图片已下载时带本地 `path` |
| `code_block` | 代码块 | `language?`、`text` |
| `emotion` | 表情 | `text`（`emoji_type` 或 key） |
| `hr` | 分割线 | — |

> **`raw` 的稳定性边界**：`raw` 是平台原始 seg 的**浅拷贝快照**（飞书侧即 `{ tag, text, style, href,
> user_id, user_name, image_key, language, ... }`，字段原样保留；未知 tag 降级出的 `text` span 同样带 `raw`）。
> 它**不是稳定契约**：字段集合与含义由平台决定、可能随平台版本增减；需要跨渠道/跨版本稳定的数据，
> 请使用上表的规范化字段。消费方修改 `raw` 不会改写解析结果。

```ts
const sub = chat.onInbound((msg) => {
    for (const span of msg.rich?.blocks.flat() ?? []) {
        const seg = span.raw as { style?: string[]; emoji_type?: string } | undefined
        // 规范化字段只保留一种样式；需要完整 style 列表等平台细节时读 raw
        if (span.type === 'text' && seg?.style?.length) console.log('styles:', seg.style)
        if (span.type === 'emotion') console.log('emoji_type:', seg?.emoji_type ?? span.text)
    }
})
```

```ts
import type { RichContent } from 'dsh-chat-interaction'

const sub = chat.onInbound((msg) => {
    const rich: RichContent | undefined = msg.rich
    if (!rich) return                        // text / image 等消息没有 rich；msg.text 仍是扁平文本
    console.log('标题:', rich.title ?? '')
    for (const block of rich.blocks) {       // 每个 block 是一段
        const line = block.map((s) => {
            if (s.type === 'link') return `${s.text ?? ''} <${s.href ?? ''}>`
            if (s.type === 'mention') return `@${s.mentionName ?? s.mentionId}`
            if (s.type === 'image') return `[图片 ${s.imageKey ?? ''}${s.path ? ' → ' + s.path : ''}]`
            if (s.type === 'hr') return '---'
            return s.text ?? ''
        }).join('')
        console.log(line)
    }
})
```

> 图片按 `img` 在 post 中出现的顺序下载；下载成功的那张图片的 `path` 即对应 `msg.imagePaths` 里的本地文件。
> **未下载/下载失败的图片只带 `imageKey`，不会虚构路径**（失败原因仍进 `imageErrors`）。
>
> 类型从**包根**导入：`import type { RichContent, RichSpan, RichSpanType } from 'dsh-chat-interaction'`
> （`InboundMessage['rich']` 的等价写法仍可用）。三者定义在 `src/types.ts`，构建后为 `dist/types.d.ts`。

## 错误码

| code | 含义 | 常见处理 |
|---|---|---|
| `invalid-argument` | 参数不合法（如文件越界、命令名非法） | 修正调用 |
| `no-target` | 无法解析会话 | 显式传 `channel + chatId` |
| `channel-not-found` | 渠道不存在或未装配 | 用 `api.channels()` 检查 |
| `channel-unsupported` | 渠道不具备该能力（如文件） | 降级为文本 |
| `send-failed` | 平台发送失败（附平台错误） | 重试或换渠道 |
| `timeout` | 等待超时 | 用 `defaultOption` 或提示用户 |
| `aborted` | 调用方通过 `signal` 取消 | 正常终止 |
| `unknown-chat` | 该会话从未被观测到、也没有 p2p 标记 | 先发一条消息或显式传 channel+chatId，再用 resolveChat 确认 |
| `unauthorized-chat` | 该会话未授权（`authorization.chats` / `<channel>-authorized-chats.txt` 名单外，或 `authorization.required=true`） | 换授权会话；用 `api.authorization(target?)` 先查 |
| `internal` | API 已释放或未预期错误 | 记录日志 |

## 生命周期与 HMR

- `layer.api.dispose()` 会清空**所有**命令与观察者；插件 teardown 时自动调用。
- 每次 `registerCommand` / `onInbound` 返回的 `dispose()` 可单独取消。
- 与 DSH 0.2.x 的 `dsh-hmr` 兼容：热重载 = 卸载旧实例 + 重新 apply，注册表随之重建。

## 版本策略

- `api.apiVersion` 是**契约版本**，与本包 semver 独立。
- **新增**方法或可选字段 → `apiVersion` 不变（向后兼容）。例如 `chatId` / `chatKind` /
  `onAnswerIgnored` / `stats` / `resolveChat` / `authorization` 都是本类新增（`AskAnswer.chatId` 属于**必填**字段，
  但只影响读取方对返回值的类型断言，不改变调用方式）。
- **错误码**可以新增（如 `unauthorized-chat`）：调用方应按"未知 code 也不崩溃"的方式处理
  `ApiResult`，而不是假设 code 集合固定。
- **删除/改变语义/修改必填参数** → `apiVersion` +1，并在 CHANGELOG 的「破坏性变更」中说明。
- 插件应以 `if (chat.apiVersion >= N)` 做能力判断，而不是比较包版本号。

## 完整示例

```ts
import type { ChatInteractionApi } from 'dsh-chat-interaction'

export const name = 'nightly-report'
export const inject = ['chatInteraction']

export function apply(ctx: any) {
    const chat = (ctx.get('chatInteraction') as { api?: ChatInteractionApi } | undefined)?.api
    if (!chat) return

    // 用户可在 IM 里手动触发 /report
    chat.registerCommand({
        name: 'report',
        description: '立即生成夜间报告',
        async handler(c) {
            await c.reply.text('正在生成…')
            return { text: '报告已生成并发送' }
        },
    })

    // 每天一次主动推送；失败时降级为普通文本
    setInterval(async () => {
        const sent = await chat.sendFile({ channel: 'feishu', path: 'reports/nightly.md', name: 'nightly.md' })
        if (!sent.ok) await chat.sendText({ channel: 'feishu' }, `夜间报告: ${sent.message}`)
    }, 24 * 3600 * 1000)
}
```

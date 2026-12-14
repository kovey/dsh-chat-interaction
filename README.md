# dsh-chat-interaction

一个**抽象的交互层**：一边接入 DSH (DeepSeek Harness)，一边接入飞书、企业微信这类 IM 平台。它把 `dsh-feishu` 插件里经过验证的交互模式（去重、即时回执、wait-reply 阻塞问答、followup 唤醒、重试守卫、审批门）**平台无关化**：接飞书、接企业微信、接任何新平台，都只是"实现一个适配器 + 一段配置"，不再是为每个 IM 重写一遍插件。

> 变更历史见 [CHANGELOG.md](CHANGELOG.md)；升级步骤与宿主注意事项见 [UPGRADE.md](UPGRADE.md)。
>
> **依赖基线：DSH v0.3.0-rc.1**（npm dist-tag `next` 指向它；`latest` 仍停在更早的 0.0.x/0.1.x 线，
> 别用 `latest` 判断这条线的最新版）。
> devDependencies 精确锁定 `@deepseek-ai/{dsh-agent,dsh-llm,dsh-tools,dsh-user-approval}@0.3.0-rc.1`
> + `cordis@4.2.0`；peerDependencies 声明 **`^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.3.0-rc.1`** —— 覆盖
> 0.2.0 / 0.2.1 / 0.2.2 / 0.3.0 四条线（0.2.1-rc.2、**0.2.2-rc.2 / rc.3 / rc.4** 与 **0.3.0-rc.1** 均已核实）。需要 0.1.x 宿主请用 v0.1.8 及更早版本。

```
┌─────────────────────────────┐          ┌──────────────────────────────────┐
│  DSH (harness)              │          │  IM 平台                          │
│  agent.followup()           │          │  飞书 (WS 长连接)                 │
│  ctx.tools.register()       │          │  企业微信 (回调服务器 / feed())   │
│  ctx.systemPrompt.section() │          │  钉钉 / Telegram / ... (自定义)   │
└──────────────┬──────────────┘          └───────────────┬──────────────────┘
               │                                         │
   harness.ts (DshBridge) + harnessFromCordis()   adapters/ (ChannelAdapter)
   model-selection.ts (打分模型切换)                     │
               │                                         │
               └────────────►  hub.ts  ◄─────────────────┘
                去重 · spool · 状态 · wait_reply · 即时回执
                router.ts 插件自治 · scoring.ts 消息打分
                followup · 重试 · tools.ts(按渠道生成) · approval.ts(审批门)
```

## 设计原则

1. **DSH 侧用官方接口，核心侧保持平台无关**。本包就是 dsh 插件，凡是触碰 agent runtime 的地方都直接静态引入官方包——`createUserMessage`(@deepseek-ai/dsh-llm)、`defineTool`(@deepseek-ai/dsh-tools)、`installModelSelection`(@deepseek-ai/dsh-agent)，与 dsh-feishu 的做法一致。面向平台的是 `ChannelAdapter` 接口；hub 管线（去重/spool/waiters/打分/回执/重投）不触碰 runtime，保持在主入口（`dsh-chat-interaction`）无依赖可用。
2. **一个 hub 管所有渠道**。入站管线对所有渠道共用；工具按渠道命名空间自动生成：`feishu_send_message`、`wecom_send_card`、`ding_wait_reply`…… agent 在每个渠道上体验到完全一致的交互语义。
3. **默认不连接（opt-in）**。与 dsh-feishu 一致：插件绝不自行建立连接，仅当用户明确要求（agent 调 `<渠道>_listener action=start`）或部署方显式配置 `role: 'listener'` 才连接。
4. **绝不炸掉宿主**。adapter 的 send 只通过 `SendResult` 报错、connect 只通过 `ListenerStatus` 报错；teardown 释放所有 socket/定时器/waiters，保证 Node 事件循环可退出。
5. **"能发消息" ≠ "能授权"**。`authorization` 把审批/命令/问答能力限定到授权会话；未授权会话的消息照常转发（`onInbound` + agent），但永远拿不到审批卡、也不产生放行，且**执行不了任何工具（含 manual 模式白名单命令、含 auto 模式）**。不配置时行为与旧版本完全一致。

## 使用

### 1. 安装（挂进 DSH）

前置：Node ≥ 18、pnpm、DSH 宿主 **≥ 0.2.0-rc.1**（0.2.0 / 0.2.1 / 0.2.2 / 0.3.0 四条 rc 线，基线 0.3.0-rc.1）；飞书/企业微信应用凭证（按需）。

**依赖对齐**：本包 `peerDependencies` 是 `@deepseek-ai/{dsh-agent,dsh-llm,dsh-tools}@^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.3.0-rc.1`
+ `cordis@^4.0.2` —— 覆盖 0.2.0-rc.x、0.2.1-rc.x、0.2.2-rc.x、0.3.0-rc.x 与稳定版 0.2.x/0.3.x；
宿主装哪条线都满足，pnpm 直接复用、不会装第二份（`dsh --version` 可确认宿主版本）。
0.3.0 线要求 `cordis ~4.2.0`，本包基线也因此锁到 `cordis@4.2.0`（peer `^4.0.2` 同时覆盖 4.0.x ~ 4.x）。

**平台 SDK 会自动安装**：飞书 `@larksuiteoapi/node-sdk` 与企微 `@wecom/crypto` 声明在
`optionalDependencies`（不是 optional peer）—— 上面那条 `dsh plugin add` 会把它们一起装上，
**不需要再手动补依赖**。若你的环境跳过了可选依赖（离线/裁剪安装），按报错提示补装：
`dsh plugin --profile <profile> add @larksuiteoapi/node-sdk`。

```sh
# ① 从 GitHub 安装（推荐；构建产物已入库，装完即用，无需本地构建）
dsh plugin --profile tui add github:kovey/dsh-chat-interaction

#    需要可复现的固定版本时，pin 到 tag（当前最新 v0.4.2）：
#    dsh plugin --profile tui add github:kovey/dsh-chat-interaction#v0.4.2
```

② 启用 bundle —— 编辑 `~/.dsh/profiles/tui/package.json`，把包名加进 `dsh.profile.bundles`：

```jsonc
"dsh": {
  "profile": {
    "bundles": [
      "@deepseek-ai/dsh-base",
      "dsh-nvim-tui",                // 原有 bundle 保留
      "dsh-chat-interaction"         // ← 新增本插件
    ]
  }
}
```

③ 重启 TUI 会话。加载后插件自带 `cordis.patch.yml` 会 insert 一行
`id: chatInteraction / name: dsh-chat-interaction/plugin`，即完成挂载。

确认装上了（重启后应能看到这些日志）：

```sh
grep -E "chat-interaction (applying|ready)|channel registered|_\* tools registered" ~/.dsh/chat-interaction.log | tail
```

> `dsh plugin --profile <name> ...` 就是在该 profile 目录内执行 pnpm；
> `bundles` 列表决定 loader 是否加载该包。**只 add 不加 bundles = 装了但不加载。**

<details>
<summary>开发模式：用本地源码（改动即时生效，需自行构建）</summary>

```sh
cd /path/to/dsh-chat-interaction
pnpm install && pnpm build            # 改完 TS 必须重新 build（profile 加载的是 dist/）
ln -sfn "$PWD" ~/.dsh/plugins/dsh-chat-interaction
dsh plugin --profile tui add link:$HOME/.dsh/plugins/dsh-chat-interaction
```

link 安装同样要在 profile 的 `bundles` 里加 `dsh-chat-interaction`，然后重启会话。
开发期改代码 → `pnpm build` → 重启（或重新 install）即可看到效果。
</details>

**卸载**：`dsh plugin --profile tui remove dsh-chat-interaction` → 从 `bundles` 删掉该行
→（若是 link 安装）`rm ~/.dsh/plugins/dsh-chat-interaction` → 重启。

> 为什么是 `/plugin` 子路径：包根 `dsh-chat-interaction` 是 harness-free 的核心
> （hub/渠道/打分/路由），不导出 `apply`；`/plugin` 入口才带 DSH 运行时绑定
> （官方 `createUserMessage` / `defineTool` / `installModelSelection`）。
> `apply()` 同时接受**真实 cordis ctx**（`ctx.agents.roots()` / `ctx.tools.register()`
> / `ctx.systemPrompt.section()` / `ctx.effect()`，自动经 `harnessFromCordis()` 适配）
> 与已扁平化的 `HarnessContext`（测试/自定义宿主）。

### 2. 配置

**a) 插件配置**（profile 覆盖，注意是 **id 覆盖**而非 insert —— bundle 层已经 insert 过，
重复 insert 同 id 会抛 `duplicate loader entry id`）：

```yaml
# ~/.dsh/profiles/tui/cordis.patch.yml
- id: chatInteraction
  config:
    channels:
      feishu:
        role: off                # 默认不连；用户说「连接飞书」才连
      wecom:
        corpId: 'ww********'
        corpSecret: '********'
        agentId: '1000002'
        token: '回调Token'        # 内置回调服务器需要
        aesKey: '43位EncodingAESKey'
        callback: { port: 8787, path: '/wecom' }
    scoring:
      evaluator: auto            # auto | rule | model
      # 模型 id 必须是 provider 目录里声明过的（见 ~/.dsh/settings.yaml 的
      # llm-* → models 列表；本机为 v4 系列）。配错会被守卫丢弃并回退默认模型。
      models: { low: 'deepseek-v4-flash', high: 'deepseek-v4-pro' }
    router:
      evaluator: auto            # 命令/确认/闲聊自治；rule = 不花模型调用
    authorization:               # 谁能授权/审批（不配 = 不限制，现有部署行为不变）
      chats: ['oc_xxxxxxxx']     # 允许授权的会话；写 'feishu:oc_x' 只对该渠道生效
      required: false            # true = 即使 chats 为空也拒绝一切授权（fail closed）
```

**授权会话（可选，强烈建议 24×7 部署配置）**：`authorization.chats` 与项目文件
`<项目>/.dsh/chat-interaction/<渠道>-authorized-chats.txt`（一行一个，`#` 注释，条目写
`chatId` 或 `channel:chatId`）是**并集**。名单外的会话：不能审批（不发审批卡、`ask/confirm`
返回 `unauthorized-chat`）、不执行 `/命令`、不发权限模式卡，但**消息照常转交 agent**
（仅闲聊/只读，提示词带「授权: 否」安全约束）。详见
[授权会话（谁能审批）](#授权会话谁能审批)。**不配置时行为与旧版本完全一致**。

```txt
# <项目>/.dsh/chat-interaction/feishu-authorized-chats.txt
oc_老板的私聊
oc_运维群
# 条目也可带渠道前缀（只在该渠道生效；共享 authorization.file 时更有用）
# feishu:oc_另一个会话
```

**b) 渠道凭证（飞书 App ID/Secret、企微 CorpID/Secret/Token/AESKey）**

两个渠道都是**同一条解析链**（逐字段、前者优先）：

```
① 插件 config  →  ② credsFile  →  ③ <项目>/.dsh/chat-interaction/<渠道>-app.json
               →  ④ ~/.dsh/<渠道>-app.json  →  ⑤ 环境变量
```

仓库里给了模板：`examples/feishu-app.json.example`、`examples/wecom-app.json.example`
（`.gitignore` 已挡住真实的 `*-app.json`）。

**飞书**（`feishu-app.json`）

```jsonc
// <项目>/.dsh/chat-interaction/feishu-app.json   或   ~/.dsh/feishu-app.json
{ "app_id": "cli_xxxxxxxx", "app_secret": "xxxxxxxx" }
```

怎么拿：
1. [飞书开放平台](https://open.feishu.cn) → 开发者后台 → **创建企业自建应用**；
2. 「凭证与基础信息」→ 复制 **App ID**（`cli_` 开头）与 **App Secret**；
3. 「权限管理」至少开：`im:message`（读取消息）、`im:message:send_as_bot`（以应用身份发消息）、
   `im:resource`（下载图片/文件）；卡片按钮回调需要卡片交互权限；
4. 「事件与回调」→ **订阅方式选「使用长连接接收事件」**（本适配器走 WSClient，
   **不需要公网 IP**）→ 订阅 `接收消息 v1.0 (im.message.receive_v1)` 与卡片回调 `card.action.trigger`；
5. 「机器人」→ 启用机器人能力；发布版本并由管理员通过后，把机器人拉进群或直接私聊。

**企业微信**（`wecom-app.json`）

```jsonc
// <项目>/.dsh/chat-interaction/wecom-app.json   或   ~/.dsh/wecom-app.json
{
  "corp_id":     "wwxxxxxxxx",      // 我的企业 → 企业ID
  "corp_secret": "xxxxxxxx",        // 应用管理 → 自建应用 → Secret
  "agent_id":    "1000002",         // 同上，应用 AgentId（可选，发送消息带上更稳）
  "token":       "回调Token",        // 接收消息 → API 接收 → Token
  "aes_key":     "43位EncodingAESKey" // 同上 → EncodingAESKey
}
```

怎么拿：
1. [企业微信管理后台](https://work.weixin.qq.com) → 「我的企业」→ 复制**企业ID**；
2. 「应用管理」→ 自建 → 创建应用 → 复制 **Secret** 与 **AgentId**；
3. 该应用 → **接收消息** → 设置 API 接收：生成 **Token** 与 **EncodingAESKey**，
   URL 填 `http://<公网可达地址>:8787/wecom`（对应 `callback: { port: 8787, path: '/wecom' }`）；
4. 「企业可信 IP」里加上服务器出口 IP（否则发送消息报 `60020 not allow to access from your ip`）。

> 只想**发**不想收（不要回调）：`token`/`aes_key` 可以完全不配，
> `wecom_listener` 会返回「未配置回调服务；通过 feed() 接入外部中间件」；
> 用自己的网关解密后调 `WeComChannel.feed(xml)` 即可。

**企业微信智能机器人**（`wecom-bot.json`，免公网回调）

```jsonc
// <项目>/.dsh/chat-interaction/wecom-bot.json   或   ~/.dsh/wecom-bot.json
{ "bot_id": "your-bot-id", "bot_secret": "your-bot-secret" }
```

怎么拿：企业微信管理后台 → **智能机器人**（AI 机器人）→ 创建/进入机器人 → 复制
**机器人 ID** 与 **Secret**。长连接默认 `wss://openws.work.weixin.qq.com`
（私有部署的使用管理端给出的地址，配 `wsUrl`）——**不需要回调 URL、不需要公网 IP**，
也不需要企业可信 IP。

**环境变量方式**（不落盘密钥，适合 CI / 多机）：

| 渠道 | 变量 |
|---|---|
| 飞书 | `FEISHU_APP_ID`、`FEISHU_APP_SECRET` |
| 企业微信（自建应用） | `WECOM_CORP_ID`、`WECOM_CORP_SECRET`、`WECOM_AGENT_ID`、`WECOM_TOKEN`、`WECOM_AES_KEY` |
| 企业微信（智能机器人） | `WECOM_BOT_ID`、`WECOM_BOT_SECRET` |

profile 的 patch 支持 `!!js` 表达式，也可以从环境变量注入而不写明文：

```yaml
- id: chatInteraction
  config:
    channels:
      feishu:
        appId: !!js process.env.FEISHU_APP_ID
        appSecret: !!js process.env.FEISHU_APP_SECRET
      wecom:
        corpId: !!js process.env.WECOM_CORP_ID
        corpSecret: !!js process.env.WECOM_CORP_SECRET
```

**安全**：凭证文件 `chmod 600`；不要提交（`.gitignore` 已含 `*-app.json`）；
项目级文件适合"该应用只服务这个项目"，`~/.dsh/` 级适合多项目共用。

**验证配好了**：

```sh
# 飞书：连接后应看到 bot open_id discovered / feishu ws listener started
# 企微：应看到 wecom access token refreshed / callback server listening
grep -E "bot open_id discovered|ws listener started|access token refreshed|callback server listening" ~/.dsh/chat-interaction.log | tail
```
让 agent 跑一次 `<渠道>_listener(action=start)` 与 `<渠道>_auth_state()` 也能立刻看到连接与凭证状态。

**常见凭证错误**：

| 报错 | 原因 |
|---|---|
| `no Feishu credentials found (feishu-app.json chain / env ...)` | 四个来源都没有 `app_id`+`app_secret` |
| `app_id or app_secret invalid` / WS 连不上 | Secret 复制错、应用未发布、或权限未通过审核 |
| `40013 invalid corpid` | 企微 `corp_id` 不对（注意不是 AgentId） |
| `60020 not allow to access from your ip` | 企微未配置企业可信 IP |
| 回调 `signature mismatch` | `token` / `aes_key` 与后台不一致，或 URL 路径与 `callback.path` 不一致 |
| `feishu: 缺少可选依赖 @larksuiteoapi/node-sdk ...` | 可选依赖被跳过：按提示 `dsh plugin --profile <p> add @larksuiteoapi/node-sdk`，或重装插件（新版本会带上） |
| 智能机器人 `missing bot credentials (...)` | `botId`/`secret` 四类来源都没配（注意它不是 corpId/corpSecret） |
| 智能机器人连不上 / 反复重连 | 机器人 ID 或 Secret 错、机器人未启用；日志里有 `[aibot]` 前缀的重连记录 |

**c) 模型 key**（打分/路由分类/闲聊直答要用模型时）：

```sh
export DEEPSEEK_API_KEY=sk-...        # 或 OPENAI_API_KEY
export DEEPSEEK_BASE_URL=https://...  # 或兼容 OpenAI 的 baseURL；不配则回落纯规则
```

### 3. 首次使用

1. 重启 TUI 会话（插件加载，但**默认不建立任何连接**）。
2. 在会话里对 agent 说 **「连接飞书」**（agent 调 `feishu_listener` 的 `action=start`）；
   企业微信同理（启动回调服务）。也可让 agent 用 `feishu_auth_state` 查看当前状态。
3. 在飞书里给机器人发一条消息：
   - 会先收到**即时回执**（"收到，正在处理～"）；
   - 然后 agent 用 `feishu_send_message` 回复结果；
   - 需要确认时 agent 会发 `feishu_send_card` 卡片，你点按钮后它会收到
     `[飞书卡片点击]` 继续处理。
4. 企业微信还需在**管理后台 → 应用 → 接收消息**里把回调 URL 填成
   `http://<公网可达地址>:8787/wecom`（URL 校验、签名、AES 解密都由适配器完成）；
   也可以用你自己的中间件解密后调 `WeComChannel.feed(xml)`。

### 4. 日常使用

**工具**（每个渠道自动生成一套，前缀 = 渠道名）：

| 工具 | 用途 |
|---|---|
| `feishu_send_message` / `wecom_send_message` | 回文本；带 `title` 时发富文本 |
| `feishu_send_card` / `wecom_send_card` | 交互卡片（按钮值 A/B/yes/…），点击以 `[渠道卡片点击]` 回来 |
| `feishu_wait_reply` / `wecom_wait_reply` | 阻塞等该 chat 的下一条消息（**被本次调用消费**，不产生新回合） |
| `feishu_listener` / `wecom_listener` | `start` / `stop` / `status`，连接控制 |
| `feishu_auth_state` / `wecom_auth_state` | 权限模式、allowlist、active chat、待确认问题 |

**你可以直接对它说的话**：「连接飞书」「断开飞书」「git status」（插件直接执行并回结果）、
「最近提交」「新增一个活动功能」（转交 agent 开发）、「今天天气不错」（闲聊直答）、
卡片上的 A/B/C/D 点击（确认类）。

**权限与审批**（`manual` 模式）：

```sh
echo manual > <项目>/.dsh/feishu-permission-mode.txt   # 或让 agent 发权限模式卡切换
```
之后来自渠道的任务执行 `bash` 时，会先给飞书/企微推「同意 / 拒绝 / 始终同意」卡片；
超时按 fail-closed 拒绝；「始终同意」把该命令追加到 `<项目>/.dsh/chat-interaction/<渠道>-permission-allowlist.txt`。

**审批卡片的按钮值带一次性令牌**（`approve:<nonce>` / `reject:<nonce>` / `always:<nonce>`）：转发的卡、上一轮遗留的旧卡、
手打的 `yes` 都不能复用。`parseAnswer()` 同时接受旧的字面量（`yes`/`no`/`always`/中文）与令牌形态，两个通道都一样；
router 也把令牌形态识别为"回答确认"而不是新任务。

**只认按钮点击（可选，更严）**：`permission.requireTokenClick: true` 时，**只有带正确一次性 token 的卡片点击**才算决策；
手打的 `yes`/`同意` 会被回一句提示并记为 `text-rejected`（默认 false = 文本回答仍可用，保持老习惯）。
与 `requireApproverList` 可叠加：点击既要 token 正确、也要在名单内。

**审批材料只从项目工作区内投递**：卡片 `approval-context` 里列的 `artifacts` 会被解析成绝对路径并做
realpath 包含校验 —— 绝对路径、`../` 逃逸、指向项目外的符号链接一律拒绝（记 warn，不发送），
避免材料清单被诱导成"读取任意本地文件"。超过 5 份时只发前 5 份。

**严格审批人名单（可选）**：`permission.requireApproverList: true` 时，只有
`<项目>/.dsh/chat-interaction/<渠道>-approvers.txt` 里列出的用户能决定，名单外的人点击**不生效**（会被回一句"无权限"，且不消费这张卡）。
文件里写平台上报的**同一种 id**：飞书是卡片点击事件里的 `operator.user_id`（与普通消息的 `senderId` 同一套），
企业微信是它自己的 userid。留空 + `requireApproverList: false`（默认）= 该会话里的任何人都可以决定（保持旧行为）。

**每个决定都会记账**：`<项目>/.dsh/chat-interaction/<渠道>-approvals.jsonl` 追加一行
`{at, chatId, userId, decision, toolName, nonce, messageId, missionId?}`——包括"超时/发送失败/无权限/旧卡"这些非放行结果。
审批材料的文件投递走 `ChannelAdapter.sendFile`（飞书已实现：上传后发文件消息），通道不支持时退化为卡片正文。

**任务连续性 + 收尾卡**：需求/修复类任务开始时，插件**自动**写
`<项目>/.dsh/chat-interaction/<渠道>-task-active/<chat_id>.json`（含任务名 + started_at/updated_at）并进入任务模式：

- 任务期间该 chat 的**每一条**消息都作为**本轮任务的补充或回答**转交 agent（补充细节、
  回答 agent 的提问、提供日志…），不会被命令自治 / 闲聊直答 / 消歧卡截走；
- 每条消息都会**自动续期**标记（长任务不会中途掉出任务模式）；
- agent 用 `wait_reply` 提问时，用户的**普通文本回复优先喂给该等待调用**（即使插件自己也
  有卡片问题悬着）；卡片点击则优先解决插件的卡片问题；
- 退出任务模式：agent 收尾时删除标记（提示词已要求），或空闲超 `taskActiveTtlMs`（默认 8h）、
  或超过绝对上限 `maxTaskMs`（默认 12h）自动失效；
- 任务收尾按提示词策略发「收尾提交方式」四按钮卡
  （A 提交+推送+部署 / B 提交并推送 / C 仅本地提交 / D 暂不提交）。

**打分与模型路由**：每条转交 agent 的消息会先打分，回合里能看到
`消息评分: 0.90 (high) → 执行模型: deepseek-v4-pro`；覆盖只作用于该回合，
回合结束自动恢复会话默认模型。关闭：`scoring: { enabled: false }`。

### 5. 验证与排障

```sh
tail -f ~/.dsh/chat-interaction.log              # 插件日志（TUI 内绝不写 stdout）
tail -f ~/.dsh/chat-interaction-spool.jsonl      # 每条入站消息的 JSONL
```

| 症状 | 排查 |
|---|---|
| agent 没有 `feishu_*` 工具 | `bundles` 未加包名；会话未重启；（本地 link 安装时）忘了 `pnpm build` |
| 安装时报 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` | 装的是带构建脚本的 fork/旧版本：按提示把该包加进 profile 的 `pnpm-workspace.yaml` → `onlyBuiltDependencies`，或改用 link 安装 |
| **宿主启动崩溃，报 `cannot get property "xxx" without inject`** | v0.1.0 的缺陷已修：cordis 的 ctx 只允许访问 `inject` 声明过的服务，旧版探测未知属性会抛错并带走整个 plugin tree。升级到 **≥ v0.1.1**（当前最新 v0.4.2）：`dsh plugin --profile <p> add github:kovey/dsh-chat-interaction#v0.4.2` |
| 插件装好了但什么都不做 | 日志里的 `channels: (none)`：还没配渠道。按上面「配置」一节给 `channels` 加 feishu / wecom / wecom_bot |
| 说「连接飞书」后仍收不到消息 | 凭证缺失（`feishu_auth_state` 看 `listener_connected`）；日志里的 WS 报错；机器人未被拉进群 |
| 企业微信回调校验失败 | `token`/`aesKey` 与后台不一致；URL 路径与 `callback.path` 不一致；签名报错在日志里 |
| 插件"没反应" | 这是预期：**默认不连接**。要么明确让 agent 连接，要么把 config 里 `role` 设为 `listener`（部署决策） |
| 命令没被执行 | 命中 router 安全层（如 `git push`）→ 已转交 agent 走审批；日志有 `安全层未直接执行` |
| 打分/闲聊没有模型参与 | 未配置 `DEEPSEEK_API_KEY`/`BASE_URL` → 自动回落纯规则（功能不受影响） |
| 宿主报 `incompatible-version`（插件被跳过） | 宿主与本版 peer 不匹配：升 dsh 到 ≥ 0.2.0-rc.1，或改用对应插件版本（旧宿主用 v0.1.8）；确需混搭见 [UPGRADE.md](UPGRADE.md) 的豁免流程 |
| 想确认插件配置项是否注册 | `dsh --profile <p> --dump-config-schema \| grep -A 30 chatInteraction`（不挂载插件即可看 schema） |
| 日志出现 `model routing: ignoring override — model "xxx" is not in ...` | 配置里的模型 id 不存在：按提示的 available 列表改成真实 id（或用 `dsh` 的 /model 查看目录） |

### 6. 本地自检（排查挂载问题）

不改任何 profile，直接在插件目录里验证「模块可加载 + apply 在真实 ctx 形状下不抛」：

```sh
cd ~/.dsh/profiles/<profile>/node_modules/dsh-chat-interaction
node scripts/selfcheck.mjs        # ✓ 真实 cordis ctx / 敌意 ctx 两条路径都不应抛
```

它会打印每一步的结果与自检日志（含 `apply` 走到了哪一行），是排查
「宿主启动崩溃」「插件没反应」最快的手段。仓库源码目录下同样可用。

### 7. 独立使用核心（不依赖 cordis / 不触 agent runtime）

```ts
import { InteractionHub, createFeishuChannel, createWeComChannel } from 'dsh-chat-interaction'

const hub = new InteractionHub({
  spoolFile: '~/.dsh/chat-spool.jsonl',
  onFollowup: (msg, ctx) => myAgent.followup(msg),   // 你自己接 agent
})

hub.addChannel(createFeishuChannel({ appId: 'cli_...', appSecret: '...' }))
hub.addChannel(createWeComChannel({ corpId: 'ww...', corpSecret: '...' }))

await hub.connect('feishu')                        // 开始收飞书消息
await hub.sendText('feishu', chatId, '你好')
const answer = await hub.waitReply('feishu', chatId, 120_000)
```

## 交互契约（与 dsh-feishu 一一对应）

| dsh-feishu 里的能力 | 本层的对应物 | 说明 |
|---|---|---|
| WS 入站 `im.message.receive_v1` | `FeishuChannel.connect()` | 卡片点击重建卡片并合成 `[飞书卡片点击]` 消息 |
| 企微智能机器人长连接 | `WeComBotChannel.connect()` | 官方 `@wecom/aibot-node-sdk`；免公网回调 |
| `agent.followup(createUserMessage(...))` | `DshBridge.followup()` — 官方 `createUserMessage` | 用户回合同款格式，`[渠道消息] chat_id: ...` |
| `feishu_send_message / _send_card / _wait_reply / _listener / _auth_state` | `buildChannelTools()` 按渠道前缀生成，经官方 `defineTool` 编译注册 | 工具 schema/render/超时与原版一致；`wait_reply` 消费消息、不产生新回合 |
| 消息去重 + spool tee + active-chat 状态 | `InteractionHub.dispatch()` 管线 | 按渠道+message_id 去重；状态文件按项目且按渠道隔离（`feishu-*` / `wecom-*`） |
| 即时回执 ack | hub `ack` 配置 | 唤醒 agent 前先秒回一行，避免用户干等 |
| 命令自治 / 确认解析 / 闲聊直答 / 任务连续性 | `router.ts`（内置，默认开启） | 见「插件自治路由」一节 |
| 模型失败重试守卫 | `RetryGuard` | 回合以可重试错误结束时按指数退避重投；agent 任何发送=成功证据清零 |
| 消息打分 → 模型路由 | `scoring.ts` + 官方 `installModelSelection` | 见下节 |
| manual 模式审批门 (`tools/pre-execute`) | `setupAuthorization()` | 飞书/企微同款 yes/no/always 卡片，超时 fail-closed；`always` 写按渠道允许列表 |
| harness 审批桥 (`approval/request`) | 同左，`permission.bridgeHarnessApproval` | headless 24×7 场景 |
| `ctx.effect(() => teardown)` | `bridge.onDispose()` | 释放 WS/回调服务器/waiters/重试定时器，事件循环可排空 |
| `ctx.provide('feishu', core)` | `ctx.provide('chatInteraction', layer)` | 调试/桥接模式入口 |

## 渠道适配器

### 飞书（`adapters/feishu.ts`，移植自 dsh-feishu 的已验证代码）

- **入站**：Lark WSClient 长连接；`im.message.receive_v1` + `card.action.trigger`；卡片点击重建卡片并合成消息事件。
- **图片**：下载到 `<项目>/.dsh/feishu-media/`，路径随消息交给 agent（`read_image` 直接读）；失败只记 `image_errors`，不阻断消息。
- **出站**：text / post（富文本）/ interactive 卡片；卡片按 message_id 存档供点击重建。
- 凭证链（逐字段）：config → `credsFile` → `<项目>/.dsh/chat-interaction/feishu-app.json` → `~/.dsh/feishu-app.json` → `FEISHU_APP_ID`/`FEISHU_APP_SECRET`。详见「使用 → 渠道凭证」。
- **依赖**：`@larksuiteoapi/node-sdk >= 1.60.0` 随插件自动安装（optionalDependencies）；
  若被跳过，`feishu_listener start` 会给出补装命令，也可用 `config.sdk` 注入自定义客户端。

### 企业微信：两条接入路径

企业微信有**两种**机器人形态，本层两条都支持（对应两个渠道名）：

| | `wecom` — 自建应用 | `wecom_bot` — 智能机器人（WS 长连接） |
|---|---|---|
| 凭证 | `corpId` + `corpSecret`（+ `agentId`） | `botId` + `secret` |
| 入站 | **HTTP 回调**（平台 POST 加密 XML）或 `feed()` | **WebSocket 长连接** `wss://openws.work.weixin.qq.com`，SDK 自带认证/心跳/重连 |
| 需要公网 IP | 是（回调 URL 必须公网可达） | **否** |
| 出站 | `message/send`（text / markdown / template_card，2048 字节分片） | `sendMessage`（text / markdown / template_card，支持流式回复） |
| 卡片点击 | `template_card_event`（无 ChatId，靠 `task_id` 映射回查） | `event.template_card_event`（帧内自带 chatid/userid，无需映射） |
| 图片 | `media/get` 下载 | 帧内 URL + 每消息独立 `aeskey`（SDK `downloadFile` 解密） |
| 官方 SDK | 无（HTTP + 内置算法） | `@wecom/aibot-node-sdk`（可选 peer，惰性加载） |

> 之前版本 README 写的「企业微信没有 WS 推送」只对**自建应用**成立；
> 智能机器人（AI 机器人）自 2026 年起提供官方长连接通道，
> 见 [智能机器人长连接文档](https://developer.work.weixin.qq.com/document/path/101463)。

#### `wecom` — 自建应用（回调 / feed）

适配器提供两种入站传输，归一化成同一种 `InboundMessage`：

1. **内置 node:http 回调服务器**（配 `callback.port` + `token` + `aesKey`）——自带 URL 校验、签名校验、AES 解密；
2. **`feed(payload)` 推入接口**——把解密后的事件 XML（或已解析对象）喂进来即可，方便挂 Express/Nest/网关中间件。

- **出站**：text（自动按 2048 字节上限分片）、markdown 富文本（不支持时优雅降级为 text）、`template_card` button_interaction 卡片。
- **卡片点击**：企业微信点击事件**不带 ChatId**，只有 TaskId+EventKey——适配器发送卡片时持久化 `task_id → {chatId, buttons}` 映射，点击时还原出正确的 chat 和按钮值。
- 解密优先用官方 `@wecom/crypto`（若已安装），否则用内置的文档算法实现（AES-256-CBC + PKCS7 + 16 字节随机前缀 + 4 字节长度），零依赖可用。
- 凭证链（与飞书一致，逐字段）：config → `credsFile` → `<项目>/.dsh/chat-interaction/wecom-app.json` → `~/.dsh/wecom-app.json` → `WECOM_CORP_ID`/`WECOM_CORP_SECRET`/`WECOM_AGENT_ID`/`WECOM_TOKEN`/`WECOM_AES_KEY`。只发不收时可省 `token`/`aes_key`。

#### `wecom_bot` — 智能机器人（WS 长连接，免公网）

- **入站**：官方长连接通道，帧结构 `{ headers: { req_id }, body: { msgid, chattype, chatid?, from.userid, msgtype, ... } }`；
  群聊取 `chatid`、单聊取 `from.userid` 作为会话 id（正好也是回复用的 `chatid`）。
- **事件**：`message.text/image/mixed/voice/file/video` 归一化成消息；`event.template_card_event` 归一化成卡片点击
  （`text = event_key`）；`event.enter_chat` / `event.feedback_event` 不作为回合。
- **图片**：帧内 URL + 每消息独立 `aeskey`，由 SDK `downloadFile()` 解密后落到 `<项目>/.dsh/chat-interaction/wecom_bot-media/`。
- **出站**：`sendMessage(chatid, body)`；`sendText` 先试 `text` 帧、失败自动回落 `markdown`；卡片用 `template_card.button_interaction`。
- **凭证链**：config(`botId`/`secret`) → `credsFile` → `<项目>/.dsh/chat-interaction/wecom-bot.json` → `~/.dsh/wecom-bot.json`
  → `<项目>/.dsh/chat-interaction/wecom-app.json` → `~/.dsh/wecom-app.json` → `WECOM_BOT_ID`/`WECOM_BOT_SECRET`
  （文件键 `bot_id`/`bot_secret`，兼容 `aibot_id`）。
- **依赖**：`pnpm add @wecom/aibot-node-sdk`（可选 peer；未装时只有该渠道不可用，其余功能不受影响）。

### 自定义渠道（钉钉 / Telegram / Slack / ...）

实现 `ChannelAdapter` 接口（约 40 行），然后：

```ts
import { BaseChannel } from 'dsh-chat-interaction'

class DingChannel extends BaseChannel {
  readonly name = 'ding'
  readonly label = '钉钉'
  override readonly capabilities = { cards: false, richText: false, images: false, inbound: true }
  async connect() { /* 建轮询/长连接 */ this.setConnected(true); return { ok: true, connected: true } }
  async disconnect() { this.setConnected(false); return { ok: true, connected: false } }
  async sendText(chatId: string, text: string) { /* 调钉钉 API */ return { ok: true } }
}

// apply 配置里挂上:
// channelFactories: { ding: (cfg) => new DingChannel() }
```

工具族（`ding_send_message` / `ding_wait_reply` / `ding_listener` / `ding_auth_state`）、系统提示词段落、审批门全部自动生成；`capabilities.cards: false` 的平台不会生成 `send_card` 工具。

## 消息打分与模型路由 (scoring)

每条要交给 agent 的入站消息都会**先被打分（复杂度 0-1）**，分数经阈值映射到档位（low / medium / high），档位再映射到**执行模型**——低复杂度（卡片点击、`git status` 这类只读查询）走便宜模型，报错排查 / 需求开发走最强模型。

```
入站消息 → 去重 → 路由 → 即时回执 → 打分 ─┬─ low    → deepseek-v4-flash
                                         ├─ medium → (配置或会话默认)
                                         └─ high   → deepseek-v4-pro
                                         打分结果随回合标注:
                                         「消息评分: 0.90 (high) → 执行模型: deepseek-v4-pro」
```

- **两个打分器，自动降级**：`ModelScorer`（LLM 评估，沿用飞书插件路由的 evaluateWithModel 模式，JSON 输出）失败/未配置时回落到 `RuleScorer`（确定性启发式：代码堆栈、报错关键词、需求关键词、文档链接、紧急度、消息长度……），打分器抛错**绝不阻断消息投递**（未打分照常唤醒 agent）。
- **模型切换 = 官方 `installModelSelection`**：在 agent 的 cordis `Context` 上安装官方选择引用（`@deepseek-ai/dsh-agent` 的公开 API，宿主自己的入口点也用它），通过 `system-prompt/assemble` 快照 + `agent/request` 注入完成切换；0.1.5-rc.1 新增的 `agent/pre-step` 模型切换提示由官方实现自动获得——没有自造轮子。
- **临时覆盖，自动恢复**：模型覆盖只作用于被打分的那一个回合；回合结束（`turn/end` 事件）后自动恢复会话默认模型，本地后续回合不受影响（也有闲置安全兜底恢复）。
- **重投复用评分**：模型失败重投同一消息时不重复打分，复用缓存结论。
- 关闭：`scoring: { enabled: false }`。

### 模型目录守卫（不把回合路由到不存在的模型）

配置里的模型 id 写错（例如 `models.high: deepseek-reasoner` 而宿主并没有这个模型）时，回合会被路由到
一个**不存在**的模型上，之后每次请求都失败、还被重投守卫整轮重投 —— 一个配置笔误烧掉整个重试预算。
`model-catalog.ts` 因此给所有模型覆盖加了一道**可用性判定**，顺序是：

1. **宿主服务裁决优先**：`apply()` 时若 `ctx.get('llm')?.isModelInCatalog` 是函数，就在**后台**
   （fire-and-forget，绝阻塞启动）对配置中会用到的 provider+model 逐个调用
   `await llm.isModelInCatalog(provider, model)`，结论缓存在进程内（key = `provider|model`）。
   校验范围：`scoring.models`/`providers`（low/medium/high）、`scoring.model`（评估模型）、
   `router.model`、宿主 `agent-default-model`；**provider 缺失的模型跳过**（服务需要 provider+model）。
   服务异常/未返回 → 只记日志，不产生结论。
2. **未裁决时回退 `~/.dsh/settings.yaml`**：解析宿主声明的模型清单与默认模型（60s 缓存）。
   `settings.yaml` 不认识的 model → 丢弃覆盖（连同 provider/effort）；文件缺失/不可解析 → **无意见**，
   一切照旧（这是历史行为）。
3. 服务裁决为 `false` → 视为不可用（**即使 settings.yaml 里有**）；为 `true` → 直接可用
   （**即使 settings.yaml 里没有**）；effort 只接受 `off | low | high | max`。

所有判定都是"尽力而为"：读文件/问服务失败只会退化到"无意见"，绝不阻断模型路由或消息投递。

## 插件自治路由 (router)

`router.ts` 把 dsh-feishu 的"插件自治"行为内置进来（默认开启，可用 `router: { enabled: false }` 关闭）：不是每条消息都惊动 agent。

| 分类 | 处理 | 说明 |
|---|---|---|
| `task` | 转交 agent（任务补充/回答） | 该会话有进行中的任务 → **所有**消息都作为本轮任务的补充或回答交给 agent（不被命令自治/闲聊/消歧截走），并**自动续期**任务标记；任务名会写进回合上下文 |
| `confirmation` | 插件内闭环 | 有 pending 问题时解析答案（选项字母 / 是/否/同意 / 全自动/需审批 / 取消）；权限模式选择写入 `<项目>/.dsh/chat-interaction/<渠道>-permission-mode.txt`（并重置 allowlist）后**继续推进任务**；**看起来像新指令**的消息绝不吞掉——保持问题打开并转交 agent |
| `command` | 插件内执行 | 安全层：白名单前缀 + 禁止规则；危险命令（`git push`、`rm -rf`、`cat .env`、`deploy`…）**不执行**，转交 agent 走审批流程；输出截断后回执 |
| `requirement` / `bugfix` | 转交 agent **+ 自动发权限模式卡** | 插件发「[需要确认] 权限模式」卡（A 全自动 / B 需审批）+「[收到] 需求已接收」回执，记为 pending；agent 同时开始分析（收到卡片前不重复询问权限模式） |
| `chat` | 插件内直答 / 消歧 | 有模型 key 时用每 chat 会话记忆直答；**无 key 时发「[消歧] 未识别消息」卡**（1 新指令 / 2 闲聊忽略 / 3 其它）——选 1 会把**原文**重放给 agent（不是按钮值），选 2 直接忽略 |

- **分类器**：`evaluator: 'auto'`（默认）= 有 key 用模型评估、失败回落规则；`'rule'` = 永不花模型调用；`'model'` = 只用模型。
- **自动发起**：`autoPermissionCard`（默认 true，任务类消息发权限模式卡）、`autoDisambiguation`（默认 true，无法分类且无模型时发消歧卡）；都可用 `false` 关闭。
- 关闭自动发起后行为回落到"全部转交 agent"，管线依然完整。
- **命令安全层**：`securityCheck()` 是纯函数，白名单 + 禁止规则双重校验；shell 元字符只放行自己生成的固定管线（如 `ps aux | head -20`）。
- **每 chat 记忆**：`chatDir`（默认 `<项目>/.dsh/chat-interaction/chat-history/<渠道>/<chat_id>.json`），保留 `chatHistoryTurns` 轮。
- 没有模型 key、没有命令、甚至 router 整个关掉：管线仍然完整（全部转交 agent）。

## 授权会话（谁能审批）

**问题**：机器人通常同时被私聊、群聊、甚至陌生人消息触达。消息可以照常转交，但
**"能读到这条消息"不等于"有权批准一次部署/一次交付/一个新依赖"**。

`authorization` 把**授权能力**限定到指定会话（默认不配置 = 不限制，行为与旧版本一致）：

```yaml
authorization:
  chats: ['oc_xxxxxxxx', 'feishu:oc_yyyy']   # 名单：chatId 或 channel:chatId
  required: false                            # true = 即使名单为空也拒绝一切授权
  file: ''                                   # 额外文件；默认 <项目>/.dsh/chat-interaction/<渠道>-authorized-chats.txt
```

| 情形 | `authorized` | `restricted`（API 报告） |
|---|---|---|
| 未配置名单（`chats` 空、文件不存在、`required:false`） | `true` | `false` |
| 会话在名单内 | `true` | `true` |
| 会话不在名单内 | `false` | `true` |
| `required:true` 且名单为空 | `false`（一律） | `true` |

**未授权会话会发生什么**（边界在本插件，不是"提示词自觉"）：

- **工具执行（硬边界，最前面）**：未授权会话**不能执行任何工具**——包括 manual 模式命令白名单
  （allowlist）里的命令、非 bash 工具（write/edit 等）以及 auto 模式；一律在 `tools/pre-execute`
  最前面被拒绝（`{ kind:'deny' }`），**不弹审批卡**，审批账本记一行 `decision:'unauthorized-chat'`
  （`toolName` 为被拒工具）。它只能闲聊/只读。
- **审批**：`api.ask/confirm` 直接返回 `{ ok:false, code:'unauthorized-chat' }`，**不发卡片**；
  手动模式审批卡、harness 审批桥（`bridgeHarnessApproval`）也不会发给未授权会话——
  主机的四词应答里没有"未授权"，此时返回 `rejected`（**不可能是放行**）；
  项目审批账本记一行 `decision:'unauthorized-chat'`（含"没有记录到会话"的 fail-closed 情形）。
- **命令/卡片**：router 不执行该会话的 `/命令`，不发权限模式卡，也不替它解析待确认问题。
- **消息不丢**：仍然进入 `api.onInbound`（`authorized:false`）并仍然转交 agent；
  提示词带一行 `授权: 否（本会话未授权，只能闲聊/只读；禁止读取敏感信息）`
  与系统提示词里的授权边界约束，agent 只做闲聊/只读。
- **通知不受限**：`notify` / `send*` 照常可用 —— 通知不构成授权。
- **本地 TUI 不受影响**：授权硬边界只作用于**渠道来源**的 turn（`isOriginated=true`）；
  TUI 里直接发起的工具调用没有来源会话，完全不受 `authorization` 约束。

下游插件用 `api.authorization(target)` 或每条入站消息的 `msg.authorized` 得到同一事实
（**只暴露布尔，不暴露名单**），自己决定还要不要再收紧。完整契约见 [API.md](API.md#授权谁能审批)。

> **升级**：不配置 `authorization` 时一切照旧（`restricted:false` / `authorized:true`），
> 既有部署无需改动；要收紧时先加 `chats`，确认审批链路仍通，再考虑 `required:true`。
> 名单文件每次调用时重读（与审批人名单一致），加/减会话不必重启宿主。

## 24×7 与心跳接管（lease）

同一层可以同时部署在**两个地方**：launchd/systemd 常驻的 headless 服务，和你在用的 TUI 会话。
两个进程都连同一个机器人会**双投递/分流**消息，所以连接由**租约**仲裁 —— 租约放在**项目内**：

```
<项目>/.dsh/chat-interaction-lease-<channel>-<accountKey>.json
accountKey = sha256(appId | corpId | botId).slice(0, 12)
```

- **项目之间天然隔离**：两个项目各连自己的机器人（哪怕同一个渠道名）互不阻塞
- **同一项目内**按「渠道 + 机器人」互斥：同一个 bot 只能有一个监听器（双 WS 会分流丢消息）
- 凭据/状态/对话记忆都在 `<项目>/.dsh/`（`globalActiveChat` 这类全局回退已删除）
- 若凭据来自 `~/.dsh/feishu-app.json` 的**全局回退**（多个项目共享同一 bot），启动时会打一条
  warn 提示：同一机器人不要同时从两个项目连接

```
~/.dsh/chat-interaction-lease-<渠道>.json
{ owner, role: 'service' | 'interactive', pid, host, heartbeatAt, acquiredAt }
```

| 角色 | 谁 | 行为 |
|---|---|---|
| `service` | 配了 `channels.<渠道>.role: 'listener'` 的实例（launchd 常驻） | 只在租约空闲时获取；被抢占后**让位并持续等待**，对方离开后**自动重连** |
| `interactive` | 交互式 TUI 会话（默认） | **抢占** service 持有者（人在键盘前优先）；对其它 interactive 实例则是先到先得 |

- **心跳**：持有者每 `heartbeatMs`（默认 30s）续约，同时每 ≤2s 检查一次归属——被抢占后约 2s 内让位，不会长时间双投递。
- **过期接管**：心跳超过 `ttlMs`（默认 90s）视为死进程，任何实例都可以接管（进程崩溃也能自愈）。
- **请求被拒时的提示**：另一个实例正在服务该渠道时会返回明确错误（含持有者角色与心跳时间）。
- **逃生阀**：`lease: { enabled: false }` 完全关闭仲裁（回到旧行为，两个实例都会连）。

```yaml
- id: chatInteraction
  config:
    lease:
      enabled: true          # 默认 true
      role: service          # 不配则按 channels.*.role 推断: 有 listener = service, 否则 interactive
      ttlMs: 90000           # 心跳过期阈值
      heartbeatMs: 30000     # 续约间隔（检查间隔上限 2s）
      dir: ~/.dsh            # 租约文件目录
```

**launchd 部署示例**（headless profile）：

```xml
<!-- ~/Library/LaunchAgents/com.example.dsh-chat.plist -->
<key>ProgramArguments</key>
<array>
  <string>/opt/homebrew/bin/dsh</string>
  <string>--profile</string><string>headless</string>
</array>
<key>KeepAlive</key><true/>
```
headless profile 的 `channels.<渠道>.role` 设为 `listener`（启动即连、角色=service），
你的 TUI 会话用默认 `interactive`——打开 TUI 说「连接飞书」即接管，关掉 TUI 服务自动收回。

## DSH 版本兼容性

### 支持基线：DSH 0.2.x + 0.3.0 线（0.2.0-rc.x、0.2.1-rc.x、0.2.2-rc.1 / rc.2 / rc.3 / rc.4、**0.3.0-rc.1** 均已核实）

**破坏性说明**：v0.2.0 起，本插件不再支持 0.1.x；当前 peer 声明为
`^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.3.0-rc.1` —— 在 0.1.5-rc.x / 0.1.7-rc.x 宿主上
会因 peer 不满足而被插件版本闸门拒绝（`incompatible-version`）。需要旧宿主请继续用 **v0.1.8**。

**逐项核实结论**（对照 0.1.7-rc.2 与 0.2.0-rc.1 的包内类型定义 + 真机启动）：

| 集成点 | 0.1.7-rc.2 → 0.2.0-rc.1 | 本层处理 |
|---|---|---|
| 顶层导出（dsh-agent / dsh-llm / dsh-tools / dsh-user-approval） | **零增删** | 无需改动 |
| `createUserMessage` / `defineTool` / `validateJsonSchemaValue` / `installModelSelection` / `ModelSelectionRef` | 签名完全一致 | 无需改动 |
| 会话事件表面（`snapshotEvents` / `eventAt` / `ownEvents` / `firstLiveSeq`）与事件清单 | 完全一致 | `session-events.ts` 适配层继续生效 |
| `approval/request` 应答契约（`ApprovalOutcome` 字符串）与 `approval/asked`+`approval/decided` 审计对 | 完全一致 | 契约测试跑**真实** 0.2.0-rc.1 服务，194/194 通过 |
| 插件 manifest 字段（`dsh.runtime` / `dsh.bundle`） | 未变（`dsh-plugin-manager` 仍只读这些） | 无需改动 |
| `cordis` | 4.0.4 → **4.0.5** → **4.1.0** | 导出零增删；真实 Context 集成测试全绿 |
| 唯一新增 API | `dsh-session` 的 `ToolCallRecovery`（宿主内部的工具调用恢复） | 不构成插件扩展点 |

**0.2.1-rc.2 → 0.2.2-rc.1（已核实，跨 0.2.1-rc.3/rc.4/rc.5 与 0.2.2-alpha.2/alpha.3）**：

- 0.2.1-rc.2 → rc.5 **无依赖变化**（纯版本滚动）；0.2.2-alpha.2 起新增
  `dsh-official-bundles`、`dsh-experimental-forge-bundle`、`dsh-experimental-liveshare`、
  `dsh-personalized-recommendations`（`dsh-cua-bundle` 在 alpha.3 移除），并升级
  `cordis` → **4.1.0**、`schemastery` → 3.19.0
- **cordis 4.1.0**：公开导出零变化（`Context`/`provide`/`inject`/`effect`/`waterfall` 签名一致），
  只有内部字段变化
- **模型选择接缝变了**（本插件已改造）：`ModelSelectionRef` 移除；改为 **agent 自持**
  `agent.model.current()` / `agent.model.select({provider, model, reasoningEffort})`；
  `installModelSelection(agentCtx)` 现在只安装 pre-step 切换通知监听（不再接收 ref）
- `dsh-tools` 拆出 `contracts`（`ToolDefinition` 等从 `./contracts.ts` 导出），新增 `projectToolSchema`；
  `dsh-llm` 新增 `llm/models-updated` 事件与 `LlmModelBadge`；`dsh-user-approval` 改为
  `inject = ['sessionProjections']`（服务初始化时注册投影）—— 审批契约测试已相应补桩
- 本插件改造：`src/model-selection.ts` 全面改用 agent 自持接缝（选择需完整 provider+model，
  缺省部分取 agent options / 当前选择；回合结束用 agent options 恢复默认）；228/228 通过

**0.2.2-rc.1 → 0.2.2-rc.2（已核实）**：

- 四个包顶层导出**零增删**；`cordis` 仍为 **4.1.0**（无变化），依赖树仅 zod 4.4.3 → 4.6.6
- **`AgentRegistry.roots()` 被移除，改为 `list()`**（全部 live agent，按注册顺序；另有 `get(id)`）——
  这是本插件真正依赖的 API：`harnessFromCordis` 现在优先 `list()`、回退旧的 `roots()`，
  否则 rc.2 宿主上会找不到 agent、无法唤醒（已加回归测试）
- `dsh-agent` 移除子会话所有权参数（`parentAgent`、`enter(agent, owner)`）—— 本插件不创建子会话，不受影响
- `dsh-llm`：`HarnessError` 改为从 `@deepseek-ai/dsh-error` 再导出；`LlmError` 构造参数收窄为
  `BuiltinLlmFailureCode` 并新增 `LlmError.fromFailure()`；失败结构 `LlmFailure` 带
  `status` / `providerRetryAfterMs`（本插件不构造 LlmError，重投守卫已按 `error.code` 分类）
- `dsh-tools`：`ToolGuard` 可返回 `ToolGuardDenial`（字符串仍合法）、`checkGuards` 返回对象、
  新增 `ToolContextUnavailableError` 与 `APPROVAL_*` 错误码 —— 本插件只注册 guard（返回字符串），兼容
- `dsh-user-approval`：仅版本与 peer 提升（无类型变化），审批契约测试照常通过

**0.2.2-rc.2 → 0.2.2-rc.4（已核实；经 rc.3，逐包解包 tarball 对比）**：

- 四个包 `package.json` 的差异**只有版本号自增**（自身版本 + 内部 DSH peer/devDeps 全部跟到 rc.4）：
  非 DSH 依赖**零变化**，`cordis` 仍为 **4.1.0**（registry 上 4.1.0 已是最新，无需升级）
- **顶层导出零增删**（四个包 `lib/types/index.d.ts` 的 `export`/`declare` 行逐行一致）；
  除 `dsh-llm` 的 `error` 模块外，**其余 `.d.ts` 逐文件字节一致**（rc.2 / rc.3 / rc.4 逐包 sha256 比对，忽略 `.map`）
- **唯一功能变化**：`dsh-llm` 新增错误码 **`LLM_FAILURE_CODES.CONTENT_REFUSED`**（内容被拒）。
  它没有 `retryChoice` 标记（不在 `RETRY_CODE_CHOICES` 中），本插件的默认重试集
  （`SERVER` / `TIMEOUT` / `TRANSPORT` / `RATE_LIMIT` / `EMPTY_RESPONSE`）不含它；插件也从不枚举
  code（按宿主配置的 `error.code` 字符串分类）—— 故 **不接入、零源码改动**。
  若手动把 `CONTENT_REFUSED` 写进 `retryableCodes`，只会白白重试一个不会自愈的内容拒绝，不建议
- 本插件真正使用的 API 面在 rc.3 / rc.4 上**零变化**：`ctx.agents` 的 `list()` / `get()` / `register()` /
  `enter()` / `announce()`、`installModelSelection()`、`agent.model.current()` / `select()`、`ctx.waterfall`、
  `ctx.tools.register()`、`defineTool()`、`validateJsonSchemaValue()`、`createUserMessage()`、
  `readSessionEvents` 相关的会话事件类型，以及 `ctx.approval` 的 `approval/request` 契约（`ApprovalOutcome`）
  —— 这些符号所在的 `.d.ts` 文件在 rc.2 → rc.4 之间**逐字节未变**
- 实测：**254/254 测试通过**（`pnpm test`，含 dist 构建 + src/test 两套 strict typecheck；
  其中新增 1 条「peer 范围在语义上覆盖基线」守卫）；rc.4 上**未改任何源码**，
  只更新依赖、基线守卫与文档

**0.2.2-rc.4 → 0.3.0-rc.1（已核实；逐包解包 tarball 做 `lib/types/*.d.ts` 全量对比 + 真机编译/测试）**：

- **0.3.0 线上的全部版本**：`0.3.0-alpha.1`、`0.3.0-rc.1`（四个 dsh 包与 `dsh-tool-registry-native` 同步锁步；
  npm dist-tag `next` 指向 rc.1）。上游还有 `0.2.2-rc.5`、`0.2.3-alpha.1 ~ alpha.4` 等中间版本，
  本插件直接从 rc.4 跳到 rc.1，**不需要逐级升级**
- **四包锁步 0.3.0-rc.1**，内部 DSH peer 全部钉到同一版本；`cordis` 要求 **`~4.1.0` → `~4.2.0`**
  （本包基线随之锁到 `cordis@4.2.0`），`schemastery` `~3.19.0` → `~3.20.0`。
  依赖图变化：`dsh-agent` 新增 `dsh-session-data` peer；`dsh-tools` 新增 `dsh-error` peer、
  去掉 `dsh-brand` 直接依赖；`dsh-user-approval` 把 `dsh-brand` 从 peer 移到 dependencies
- **顶层导出面向后兼容**（四个包 `lib/types/index.d.ts` 的 `export`/`declare` 行逐行对比）：
  - `dsh-agent`：仅**新增** `CreateAgentFromDataOptions`（纯增量）；`origin` / `createFromData` 仍在
  - `dsh-llm`：**移除** `./brand` 与 `./api-key` 两条子路径导出及 `assertUsableApiKey()`；
    `message` 模块的构造器改为显式值导出（`createUserMessage()` 仍在，签名未变）
  - `dsh-tools`：`ToolsService implements ToolRegistry`；`./executor` 子路径换成 `./registry`；
    新增 `ToolStep` / `AgentToolRegistry` / `NativeToolRegistry`；**`ctx.tools.register()` 的第二参
    `ToolRegistrationOptions` 被移除**（本插件本来就只传一个参数，无需改动）；
    `defineTool()` / `validateJsonSchemaValue()` 不变
  - `dsh-user-approval`：`lib/types/index.d.ts` **逐字节未变**（只有 `types.d.ts` 把 `ToolCallId` 的
    import 从 `dsh-llm/brand` 改为 `dsh-llm/types`——上游跟随 brand 子路径删除做的自洽修改）
  - 本插件真正 import 的符号：`createUserMessage`（dsh-llm）、`defineTool`（dsh-tools）、
    `installModelSelection` / `Model` / `ModelSelection`（dsh-agent）、`Context`（cordis）——
    **全部仍在且签名未变**
- **cordis 4.2.0**：顶层导出零增删，但内部符号改名（`Service.config` → `Service.metadata`、
  `resolveConfig` → `mergeIntercept` / `resolveIntercept`、`Context.root` 改为 symbol 键）。
  本插件只用 `Context` 的公开接缝（`on` / `get` / `effect` / `provide` / `inject` / `Context.is`），
  不碰这些静态符号 → **无需改动**；真实 Context 集成测试在 4.2.0 上全绿
- **无破坏性影响、产品代码 0 改动**：两套 strict typecheck 通过、`pnpm test` 全绿（291/291），
  只改依赖、基线守卫与文档
- **⚠️ 宿主侧新增前提：必须挂载根工具注册表**。0.3.0 的 `dsh-tools` 引入可组合注册表
  （`ToolRegistry` / `NativeToolRegistry`），`ctx.tools.execute()` **只运行被选中根注册表里的条目**。
  宿主升级到 0.3.0 时，profile 的 bundles 必须包含 **`@deepseek-ai/dsh-tool-registry-native`**
  （官方组合包里默认已含）；缺了它，插件照常 `ready`、但 agent **看不到任何 `feishu_*` / `wecom_*` 工具**。
  这是**宿主组合问题**，不是插件代码问题 —— 本插件仍用 `ctx.tools.register(tool)` 单参注册。
  自检：`dsh --profile <profile> --dump-config-schema | grep -A5 tool-registry-native`，
  或看日志里有没有 `tool registry root` 相关条目
- **会话事件读取**：`snapshotEvents()` 在 0.3.0 被标 `@deprecated`（"Existing logic may remain
  unmigrated for now, but new calls are prohibited"），替代品是**异步** `readEvents()`。
  **已迁移**（见 CHANGELOG `[0.4.2]`）：`session-events.ts` 的 `readSessionEventsAsync()` 优先
  `await session.readEvents()`，重投守卫的 outcome probe 与打分回合的结束恢复都走它；
  旧宿主回退 `snapshotEvents()` / 旧 `events` 数组（`readEvents` 抛错也回退、绝不抛）。
  轮询器（RetryGuard / ModelSelectionManager）改为 async 且带 in-flight 防重入。
  只有一处仍**同步**读：arm 时固定 baseline（只记录 `lastSeq`，必须早于第一次轮询；
  仅 `readEvents`-only 宿主改为首次异步读时固定 baseline，已存在事件永不被当成本轮结果）
- 实测命令：`npx tsc -p tsconfig.json --noEmit` / `npx tsc -p tsconfig.test.json --noEmit` 均 exit 0，
  `pnpm test` 291/291（0.3.0-rc.1 验收时；异步迁移后的用例数见 CHANGELOG `[0.4.2]`）

**0.2.0-rc.2 → 0.2.1-rc.2（已核实）**：cordis 4.0.4 → **4.0.5**（导出零增删）；依赖树新增 10 个包、
移除 6 个（`dsh-hooks-claude-code` / `dsh-hooks-codex` / `dsh-webhook` / `dsh-webhook-github` /
`dsh-tool-ralph` / `dsh-experimental-schedule-bundle`，与本插件无关）；`dsh-tools` 新增的
`PtcDispatchEventData.meta`（PTC 嵌套调用的呈现元数据）**不适用于普通工具**，本插件不接入；
四个包顶层导出零增删、关键类型文件逐文件一致；200/200 测试通过。

**0.2.0-rc.1 → rc.2（已核实，纯版本滚动）**：依赖树零增删（82 → 82）、非 dsh 依赖无变化；
四个包**顶层导出零增删**；关键类型文件（`model-selection` / `runtime-types` / `tools types`+`schema` /
`user-approval types` / `session types`+`known-event-types`+`repair`+`surface`）**逐文件一致**；
200/200 测试通过，真机在 rc.2 宿主上装配到 `ready`。

### 0.2.0-rc.1 的新能力（本插件如何配合）

**1. HMR 正式化（`dsh-hmr`）—— TUI / web profile 默认启用**

官方文档：启动器提供 `profileContext` 时 base 组合包以 `root: []` 启用 HMR（监听 profile manifest、
profile 与 home 级 patch 文件）；**headless / sdk / acp 组合包默认禁用**，可用 profile patch 重新启用。
这意味着 TUI 会话里的插件会被**热重载**（卸载后重新 apply），插件必须可重入、teardown 无泄漏。

本插件已是 HMR-ready：`teardown` 会停止心跳定时器、释放渠道租约、排空 hub 的 waiter 与定时器、
恢复模型覆盖、并**摘除本次 apply 注册的 SIGINT/SIGTERM 处理器**；测试覆盖"连续 3 次 apply/teardown
后处理器计数回到基线"。HMR 只提供 `hmr/change`、`hmr/reload`（重载**后**通知），没有重载前钩子 ——
因此本插件不依赖任何 HMR 专有接缝，在启用/禁用 HMR 的 profile 上行为一致。

**2. 插件版本兼容与豁免（`dsh-plugin-manager`）**

安装与 profile 启动都会按插件声明的 DSH peer 范围检查运行时版本；不兼容时拒绝加载（错误码
`incompatible-version`，含未满足的 `peers`）。本插件用**范围** peer，天然覆盖 0.2.0 线，无需豁免。
确需加载不兼容插件时（例如把老插件跑在新宿主上），官方提供精确版本豁免，详见 [UPGRADE.md](UPGRADE.md)。

**3. `dsh --dump-config-schema`** —— 打印组合树中插件声明的 config JSON Schema（不挂载插件），
可用来确认本插件的配置项已正确注册：

```sh
dsh --profile <profile> --dump-config-schema | grep -A 30 chatInteraction
```

## 给其他插件用：交互 API

本包也能作为**其他插件的 IM 交互层**：`ctx.get('chatInteraction').api` 暴露一个稳定的
`apiVersion` 契约（发消息 / 阻塞问答 / 通知+按钮 / `/命令` / 入站观察），其他插件不必再实现
渠道连接、去重、卡片、等待回复与令牌防重放。

```ts
const chat = ctx.get('chatInteraction')?.api
if (chat?.apiVersion >= 1) {
    const ans = await chat.ask({
        channel: 'feishu',
        title: '要继续吗？',
        options: [{ value: 'yes', label: '继续', type: 'primary' }, { value: 'no', label: '停止', type: 'danger' }],
        timeoutMs: 60_000,
    })
    if (ans.ok && ans.value.value === 'yes') { /* … */ }
}
```

- **一次性 token**（`ask:` / `act:`）：旧卡、转发卡、别的请求的卡都不会误命中
- **能力降级**：无卡片 → 编号文本；无文件能力 → 明确的 `channel-unsupported`
- **文件仅限工作区**：`sendFile` 做 realpath 包含校验（拒绝 `../` 逃逸与外部符号链接）
- **答案出处**：`ask()` / `waitForAction()` 返回 `chatId` + `chatKind`（`p2p`/`group`）+ `by` + `messageId`，
  审批台账可写清"谁、从哪个会话、哪条消息"；`onAnswerIgnored` + `stats()` 让"非白名单代答"可见
- **会话类型查询**：`chatKind()` / `resolveChat()`（未知会话明确 `unknown-chat`，不猜）
- **授权查询**：`authorization(target)` → `{ authorized, restricted }`，以及每条入站消息上的
  `msg.authorized`（boolean，只暴露结论、不暴露名单）。未授权会话不发审批卡/不执行 `/命令`，
  但消息**照常转发**给 `onInbound` 与 agent —— 下游插件据此自行决策
- **入站附件**：`onInbound` 拿到与 agent 相同的消息——图片在 `imagePaths`，非图片文件在
  `files`（`{ path, name?, mime?, size?, kind? }`，已落地到 `chat-interaction/<channel>-media/`），
  下载失败进 `imageErrors` / `fileErrors`，不影响消息投递
- **入站富文本**：飞书 `post` 消息带 `rich`（`title` + 按段落分组的 span：bold/italic/strike/underline/
  link/mention/image/code_block/emotion/hr），第三方插件不必解析平台私有 JSON；`text` 仍是原来的扁平文本
- **生命周期**：`registerCommand` / `onInbound` 都返回 `dispose()`，teardown 与 HMR 安全

完整参考（错误码、目标解析、版本策略、示例插件）见 **[API.md](API.md)**。

## 完整配置（apply / cordis.patch.yml 的 config）

```ts
{
  enabled: true,                       // 总开关
  logFile: '~/.dsh/chat-interaction.log',
  spoolFile: '~/.dsh/chat-interaction-spool.jsonl', // 每条入站消息 JSONL tee
  pendingDir: '<项目>/.dsh/chat-interaction/pending',   // 插件待确认问题存储（按渠道分目录）
  retry: {                             // 模型失败重投守卫; false 关闭
    maxAttempts: 10, baseDelayMs: 30_000, capDelayMs: 600_000, pollMs: 5_000,
  },
  scoring: { /* 见「消息打分与模型路由」一节 */ },
  lease: {                             // 渠道租约（24×7 服务 ⇄ TUI 心跳接管）
    enabled: true,
    role: 'interactive',               // interactive | service (默认按 channels.*.role 推断)
    ttlMs: 90_000,                     // 心跳过期阈值
    heartbeatMs: 30_000,               // 续约间隔（检查间隔上限 2s）
    dir: '~/.dsh',                     // 租约文件目录
  },
  router: {                            // 插件自治（命令/确认/闲聊/任务连续性）
    enabled: true,
    evaluator: 'auto',                 // auto | rule | model
    autoPermissionCard: true,          // 任务类消息自动发权限模式卡
    autoDisambiguation: true,          // 无法分类且无模型时自动发消歧卡
    autoTaskMarker: true,              // 任务开始时自动进入任务模式（写 task-active 标记）
    taskActiveTtlMs: 28_800_000,       // 任务模式空闲 TTL（8h，期间每条消息自动续期）
    maxTaskMs: 43_200_000,             // 任务模式绝对上限（12h，0=不限）
    model: 'deepseek-v4-flash',        // 分类与闲聊用的模型
    autoReply: true,                   // 闲聊是否插件内直答
    chatHistoryTurns: 10,
    chatDir: '~/.dsh/chat-history',
    commandTimeoutMs: 30_000,
    commandMaxOutputChars: 2000,
    taskActiveTtlMs: 28_800_000,       // 任务标记 8h
  },
  permission: {
    mode: 'auto',                      // 权限模式文件缺省值 (auto/manual)
    activeWindowMs: 600_000,           // followup 后 bash 视为渠道来源的窗口
    answerTimeoutMs: 300_000,          // 审批卡超时 → fail closed
    bridgeHarnessApproval: false,      // L3: 把所有 harness 审批转渠道卡片 (headless)
  },
  authorization: {                     // 谁能授权/审批；不配 = 不限制（向后兼容）
    chats: [],                         // ['oc_x'] 或 ['feishu:oc_x']；与下面的文件取并集
    required: false,                   // true = 名单为空时也拒绝一切授权（fail closed）
    file: '',                          // 额外文件；默认 <项目>/.dsh/chat-interaction/<渠道>-authorized-chats.txt（相对路径按项目根解析）
  },
  channels: {
    feishu: {
      enabled: true,
      role: 'off',                     // 'listener' = 启动即连 (部署决策)
      appId: '', appSecret: '',        // 留空走 feishu-app.json 凭证链 / FEISHU_* 环境变量
      credsFile: '',                   // 可选: 显式凭证文件路径
      mediaRetentionDays: 7,
    },
    wecom: {
      enabled: true,
      role: 'off',
      corpId: '', corpSecret: '',       // 留空走 wecom-app.json 链 / WECOM_* 环境变量
      agentId: '',                      // 可选
      token: '', aesKey: '',            // 只用内置回调服务器时需要; 否则可留空 (feed() 模式)
      credsFile: '',                    // 可选: 显式凭证文件路径
      callback: { host: '0.0.0.0', port: 8787, path: '/wecom' },
      mediaRetentionDays: 7,
    },
    // 智能机器人（WS 长连接，与上面的自建应用二选一或并存）
    wecom_bot: {
      enabled: true,
      role: 'off',
      botId: '', secret: '',            // 留空走 wecom-bot.json 链 / WECOM_BOT_* 环境变量
      wsUrl: '',                        // 私有部署的长连接地址（默认官方 wss://openws.work.weixin.qq.com）
      credsFile: '',
      mediaRetentionDays: 7,
    },
  },
  channelFactories: { /* 自定义渠道: { ding: (cfg) => new DingChannel(cfg) } */ },
}
```

## 目录结构

```
src/
  types.ts            规范契约: InboundMessage / CardSpec / SendResult / ...
  channel.ts          ChannelAdapter 接口 + BaseChannel 基类（平台侧的一半）
  hub.ts              InteractionHub: 去重/spool/状态/waiter/回执/打分/followup/重试
  router.ts           插件自治: 命令执行/确认解析/闲聊直答/任务连续性 + 自动发卡 + 安全层
  lease.ts            渠道租约: 心跳接管（service ⇄ interactive 抢占/让位/自动重连）
  scoring.ts          消息打分: RuleScorer + ModelScorer + 档位→模型映射
  model-catalog.ts    模型目录守卫: 宿主 isModelInCatalog 服务裁决缓存 + settings.yaml 回退
  session-events.ts   会话事件适配: 0.3+ 异步 readEvents() / 0.1.5+ snapshotEvents() / 旧 events 数组
  retry.ts            模型失败重投守卫（指数退避 + 成功证据清零）
  approval.ts         审批门: evaluateGate/parseAnswer + tools/pre-execute 瀑布
  pending.ts          插件待确认问题存储（TTL，按渠道分目录）
  tools.ts            按渠道生成工具族（defineTool 输入形态）
  prompt.ts           系统提示词段落 + 入站消息格式化（按渠道参数化）
  state.ts            项目状态解析（git-common-dir 锚定，按渠道隔离）
  log.ts              文件日志（宿主 TUI 内绝不写 stdout）
  adapters/
    feishu.ts         飞书适配器（WS + API + 卡片重建 + 图片落地）
    wecom.ts          企业微信适配器（回调服务器/feed + API + 任务卡映射）

  # —— DSH 绑定半边（dsh-chat-interaction/plugin, 官方运行时 API @0.1.7-rc.1）——
  plugin.ts           apply() 插件入口：把以上全部组装起来
  plugin-entry.ts     /plugin 入口 (re-export apply/DshBridge/ModelSelectionManager)
  harness.ts          DshBridge: 官方 createUserMessage/defineTool + agent.followup
  model-selection.ts  打分回合的临时模型覆盖：官方 installModelSelection + 回合结束恢复
```

### 项目内运行时目录

插件的**所有**状态、运行时与凭据文件都放在插件自己的子目录里（不再和工程套件的台账混在 `.dsh/` 根下）：

```
<repo>/.dsh/chat-interaction/
  <channel>-active-chat.txt           最近活跃会话
  <channel>-last-p2p-chat.txt         最后一个私聊者（P2P 标记）
  <channel>-permission-mode.txt       权限模式（auto / manual）
  <channel>-permission-allowlist.txt  命令白名单
  <channel>-approvers.txt             审批人名单（open_id 或 user_id 均可）
  <channel>-authorized-chats.txt      允许授权的会话（chatId 或 channel:chatId，# 注释；不配 = 不限制）
  <channel>-approvals.jsonl           审批账本（append-only）
  <channel>-cards/                    卡片存档（点击后重建）
  <channel>-media/                    入站图片/文件
  <channel>-task-active/              任务连续性标记
  feishu-app.json / wecom-app.json / wecom-bot.json   项目级凭据（可选）
  pending/                            待答问题
  chat-history/                       每 chat 对话记忆
  chat-interaction-lease-<channel>-<account>.json     渠道租约
```

- 升级时会在首次运行**自动迁移**旧 `<repo>/.dsh/*` 下的小型状态（active/p2p/权限/审批人/账本/凭据 + `pending/`、`chat-history/`）：
  **只复制、不删除**，旧文件保留作备份，确认无误后可手动清理。
- 卡片、媒体、任务标记与租约**不迁移**：它们是可重建或进程内的（复制一个活租约等于伪造持有者）。
- 凭据解析顺序：`chat-interaction/<渠道>-app.json` → 旧 `<repo>/.dsh/<渠道>-app.json` → `~/.dsh/<渠道>-app.json` → 环境变量。

## 开发

```sh
pnpm install      # 与 DSH 宿主同款包管理器; dsh 0.1.7-rc.1 官方包为 devDeps(编译+真实测试), 平台 SDK 为 optionalDependencies
pnpm test         # build + 190 项测试（脚本直接调 tsc/node，不经过 npm） (hub 管线 / 路由自治与安全层 / 打分与官方模型切换 / 0.1.5 会话事件适配 / cordis 宿主集成 / 审批门 / 飞书解析 / 企微加解密与解析 / 整层集成)
npm run build     # 产物在 dist/
```

测试离线运行：模型切换测试直接用**真实的** `installModelSelection` + 真实 cordis `Context` 驱动瀑布；飞书 SDK 用 mock 注入，不触网。

## Roadmap

- 钉钉适配器；
- 企微智能机器人的**流式回复**（`replyStream`：把 agent 的中间输出实时推到 IM，需要 hub 侧暴露"回合中间输出"接缝）；
- 多实例共享一条渠道的**负载分担**（当前租约是独占语义，不做分片）。

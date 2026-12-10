/**
 * 授权会话（authorization）安全边界测试。
 *
 * 目标：只有授权会话里的消息可以授权/审批；未授权会话不发审批卡、不执行
 * `/命令`、不产生放行，但消息**不丢弃**（onInbound 仍收到 `authorized=false`）
 * 且仍转交 agent（闲聊/只读 + 安全约束）；未配置授权时保持既有行为。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply, evaluateAuthorization, parseAuthorizedChats, resolvePluginConfig } from '../src/plugin.js'
import type { DshChatLayer, PluginConfig } from '../src/plugin.js'
import { askViaChannel, setupAuthorization } from '../src/approval.js'
import type { ApprovalDeps, ApprovalHarness } from '../src/approval.js'
import { BaseChannel } from '../src/channel.js'
import type { HarnessAgent, HarnessContext } from '../src/harness.js'
import { buildPromptSection, formatInbound } from '../src/prompt.js'
import { statePaths } from '../src/state.js'
import type { CardSpec, ChannelDescriptor, InboundMessage, SendResult } from '../src/types.js'

// 测试隔离：租约 / 凭证链 / 模型目录都不碰真实的 ~/.dsh。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-home-'))

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// 探针渠道 + 假宿主
// ---------------------------------------------------------------------------

class Probe extends BaseChannel {
    readonly name = 'probe'
    readonly label = '探针'
    override readonly capabilities = { cards: true, richText: true, images: false, inbound: true }
    texts: string[] = []
    cards: CardSpec[] = []
    override async connect() {
        this.setConnected(true)
        return { ok: true, connected: true }
    }
    override async disconnect() {
        this.setConnected(false)
        return { ok: true, connected: false }
    }
    override async sendText(_chatId: string, text: string): Promise<SendResult> {
        this.texts.push(text)
        return { ok: true, messageId: `om_${this.texts.length}` }
    }
    override async sendCard(_chatId: string, card: CardSpec): Promise<SendResult> {
        this.cards.push(card)
        return { ok: true, messageId: `om_card_${this.cards.length}` }
    }
}

function textOf(message: unknown): string {
    const content = ((message as { content?: Array<{ text?: string }> }).content || [])
        .map((c) => c.text || '')
        .join('')
    return content
}

/** 扁平化的假宿主（与 test/plugin.test.ts 同款接缝）。 */
class FakeContext implements HarnessContext {
    prompts: Array<{ name: string; text: string }> = []
    disposals: Array<() => void> = []
    followups: string[] = []
    provided: Record<string, unknown> = {}
    /** `agents.currentInitiator()` 返回的 agent id（undefined = 回合外）。 */
    currentInitiatorId: string | undefined
    /** 宿主取不到 agents 服务（或读取时抛错）时为 true。 */
    agentsUnavailable = false
    private readonly agent: HarnessAgent

    constructor(cwd: string) {
        this.agent = {
            id: 'a1',
            followup: (m) => {
                this.followups.push(textOf(m))
            },
            options: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
            session: { id: 's1', header: { cwd }, events: [] },
        }
    }

    roots(): HarnessAgent[] {
        return [this.agent]
    }
    registerTool(_tool: unknown): void { /* tools not exercised here */ }
    promptSection(spec: { name: string; text: string }): void {
        this.prompts.push(spec)
    }
    onDispose(fn: () => void): void {
        this.disposals.push(fn)
    }
    on(_event: string, _listener: (...args: any[]) => unknown): void { /* waterfalls covered elsewhere */ }
    provide(key: string, value: unknown): void {
        this.provided[key] = value
    }
    /** cordis 服务查找：只模拟 `agents.currentInitiator()`（no-arg authorization 用）。 */
    get(name: string): unknown {
        if (name !== 'agents') return undefined
        if (this.agentsUnavailable) throw new Error('agents service unavailable')
        return {
            currentInitiator: () =>
                this.currentInitiatorId === undefined ? undefined : { id: this.currentInitiatorId },
        }
    }
}

function setup(authorization?: PluginConfig['authorization']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-'))
    fs.mkdirSync(path.join(tmp, '.dsh'), { recursive: true })
    const ctx = new FakeContext(tmp)
    const layer = apply(ctx, {
        logFile: path.join(tmp, 'layer.log'),
        spoolFile: path.join(tmp, 'spool.jsonl'),
        pendingDir: path.join(tmp, 'pending'),
        scoring: { enabled: false },
        channelFactories: { probe: () => new Probe() },
        ...(authorization ? { authorization } : {}),
    } as never) as DshChatLayer
    assert.ok(layer, 'layer assembled')
    const ch = layer.adapters.get('probe') as Probe
    assert.ok(ch, 'probe channel assembled')
    return { tmp, ctx, layer: layer as DshChatLayer, ch }
}

const inbound = (over: Partial<InboundMessage> = {}): InboundMessage => ({
    channel: 'probe',
    chatId: 'oc_other',
    chatType: 'p2p',
    messageId: `m_${Math.random().toString(36).slice(2, 9)}`,
    messageType: 'text',
    text: 'hi',
    ...over,
})

/** 从最近一张卡片取按钮值（`ask:<nonce>:<value>`）。 */
function lastButtonValue(ch: Probe): string {
    const card = ch.cards[ch.cards.length - 1]!
    const b = card.buttons![0]!
    return typeof b === 'string' ? b.split('|')[0]! : b.value
}

// ---------------------------------------------------------------------------
// 纯策略：解析 + 判定
// ---------------------------------------------------------------------------

test('parseAuthorizedChats / evaluateAuthorization: 注释、渠道前缀、required 语义', () => {
    const entries = parseAuthorizedChats('# 注释行\noc_a\nfeishu:oc_b\n\n  oc_a  \n#probe:ignored\n')
    assert.deepEqual(entries, [{ chatId: 'oc_a' }, { channel: 'feishu', chatId: 'oc_b' }])

    // 裸 chatId 对任何渠道生效
    assert.deepEqual(evaluateAuthorization(entries, { channel: 'feishu', chatId: 'oc_a' }), { authorized: true, restricted: true })
    assert.deepEqual(evaluateAuthorization(entries, { channel: 'wecom', chatId: 'oc_a' }), { authorized: true, restricted: true })
    // channel:chatId 只在该渠道生效
    assert.deepEqual(evaluateAuthorization(entries, { channel: 'feishu', chatId: 'oc_b' }), { authorized: true, restricted: true })
    // 裸 chatId 条目对该渠道也算"配置了限制"，所以别的 chatId 被拒
    assert.deepEqual(evaluateAuthorization(entries, { channel: 'wecom', chatId: 'oc_b' }), { authorized: false, restricted: true })
    // 只有别的渠道的 channel:chatId 条目 → 本渠道没有配置限制
    assert.deepEqual(
        evaluateAuthorization([{ channel: 'feishu', chatId: 'oc_b' }], { channel: 'wecom', chatId: 'oc_b' }),
        { authorized: true, restricted: false }
    )
    // 名单外的会话被拒绝
    assert.deepEqual(evaluateAuthorization(entries, { channel: 'feishu', chatId: 'oc_x' }), { authorized: false, restricted: true })
    // 未配置：不限制（向后兼容）
    assert.deepEqual(evaluateAuthorization([], { channel: 'feishu', chatId: 'oc_x' }), { authorized: true, restricted: false })
    // required=true 且列表为空：一律拒绝
    assert.deepEqual(evaluateAuthorization([], { required: true, channel: 'feishu', chatId: 'oc_x' }), { authorized: false, restricted: true })
})

test('resolvePluginConfig: authorization 缺省 = 不限制（现有部署不受影响）', () => {
    const plain = resolvePluginConfig({})
    assert.deepEqual(plain.authorization, { chats: [], required: false, file: '' })
    const explicit = resolvePluginConfig({ authorization: { chats: ['oc_boss'], required: true } })
    assert.deepEqual(explicit.authorization, { chats: ['oc_boss'], required: true, file: '' })
    // ~ 展开（与其它配置项一致）
    assert.equal(resolvePluginConfig({ authorization: { file: '~/.dsh/x.txt' } }).authorization.file,
        path.join(process.env.DSH_HOME!, 'x.txt'))
})

// ---------------------------------------------------------------------------
// a) 授权会话：问答正常 + authorization 布尔
// ---------------------------------------------------------------------------

test('配置 chats=[oc_boss]：授权会话的 ask 正常，authorization 返回 authorized/restricted', async () => {
    const { layer, ch } = setup({ chats: ['oc_boss'] })
    try {
        const pending = layer.api.ask({
            channel: 'probe',
            chatId: 'oc_boss',
            title: '继续吗',
            options: [{ value: 'yes', label: '继续' }, { value: 'no', label: '停止' }],
            timeoutMs: 3000,
        })
        await sleep(20)
        assert.equal(ch.cards.length, 1, '授权会话照常收到卡片')
        const button = lastButtonValue(ch)
        await layer.hub.dispatch(inbound({ chatId: 'oc_boss', text: button, isCardAction: true, senderId: 'ou_boss' }))
        const ans = await pending
        assert.equal(ans.ok, true)
        if (ans.ok) {
            assert.equal(ans.value.value, 'yes')
            assert.equal(ans.value.by, 'ou_boss')
        }

        const boss = layer.api.authorization({ channel: 'probe', chatId: 'oc_boss' })
        assert.equal(boss.ok, true)
        if (boss.ok) assert.deepEqual(boss.value, { authorized: true, restricted: true })
        // 名单内容不通过 API 暴露（只有布尔）
        assert.deepEqual(Object.keys((boss as { value: object }).value).sort(), ['authorized', 'restricted'])
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// b) 未授权会话：ask 返回 unauthorized-chat 且不发卡片
// ---------------------------------------------------------------------------

test('配置 chats=[oc_boss]：未授权会话的 ask 返回 unauthorized-chat 且渠道无卡片', async () => {
    const { layer, ch } = setup({ chats: ['oc_boss'] })
    try {
        const r = await layer.api.ask({
            channel: 'probe',
            chatId: 'oc_other',
            options: [{ value: 'yes', label: '同意' }],
            timeoutMs: 2000,
        })
        assert.equal(r.ok, false)
        if (!r.ok) assert.equal(r.code, 'unauthorized-chat')
        assert.equal(ch.cards.length, 0, '未授权会话不得发出任何卡片')

        // confirm 是 ask 的语法糖：同样是拒绝
        const c = await layer.api.confirm({ channel: 'probe', chatId: 'oc_other' }, { body: '要发布吗？' }, { timeoutMs: 1000 })
        assert.equal(c.ok, false)
        if (!c.ok) assert.equal(c.code, 'unauthorized-chat')
        assert.equal(ch.cards.length, 0)

        // 未授权会话的 authorization 报告 authorized=false，restricted=true
        const other = layer.api.authorization({ channel: 'probe', chatId: 'oc_other' })
        assert.equal(other.ok, true)
        if (other.ok) assert.deepEqual(other.value, { authorized: false, restricted: true })
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// b2) 无参 authorization()：currentInitiator → origin（不传 target）
// ---------------------------------------------------------------------------

/** 用一条渠道消息唤醒 agent，使 plugin 的 origin 记录 agentId → channel/chatId。 */
async function wakeAgentIn(layer: DshChatLayer, chatId: string): Promise<void> {
    await layer.hub.dispatch(inbound({ chatId, text: '新增一个活动功能' }))
}

test('无参 authorization()：agent 回合内按 currentInitiator→origin 命中当前会话（与显式传参一致）', async () => {
    const { layer, ctx } = setup({ chats: ['oc_boss'] })
    try {
        await wakeAgentIn(layer, 'oc_boss')
        assert.ok(ctx.followups.length >= 1, 'agent 已被唤醒（origin 已记录 a1 → probe/oc_boss）')
        ctx.currentInitiatorId = 'a1'

        const auto = layer.api.authorization()
        const explicit = layer.api.authorization({ channel: 'probe', chatId: 'oc_boss' })
        assert.deepEqual(auto, explicit, '无参解析与显式传参返回完全一致')
        assert.equal(auto.ok, true)
        if (auto.ok) assert.deepEqual(auto.value, { authorized: true, restricted: true })
        // 名单内容仍然不通过 API 暴露（只有布尔）
        assert.deepEqual(Object.keys((auto as { value: object }).value).sort(), ['authorized', 'restricted'])
    } finally {
        layer.teardown()
    }
})

test('无参 authorization()：origin 记录的会话未授权时返回 authorized=false（不因无参而放行）', async () => {
    const { layer, ctx } = setup({ chats: ['oc_boss'] })
    try {
        await wakeAgentIn(layer, 'oc_other')
        assert.ok(ctx.followups.length >= 1, 'agent 已被唤醒（origin 记录 a1 → probe/oc_other）')
        ctx.currentInitiatorId = 'a1'

        const auto = layer.api.authorization()
        const explicit = layer.api.authorization({ channel: 'probe', chatId: 'oc_other' })
        assert.deepEqual(auto, explicit)
        assert.equal(auto.ok, true)
        if (auto.ok) assert.deepEqual(auto.value, { authorized: false, restricted: true })
    } finally {
        layer.teardown()
    }
})

test('无参 authorization()：回合外 / 取不到当前 agent → no-target（不回退到最后活跃会话）', async () => {
    const { tmp, layer, ctx } = setup()
    try {
        // 先制造一个"最后活跃会话"：无参解析也不得拿它顶替
        await wakeAgentIn(layer, 'oc_last')
        assert.ok(fs.existsSync(statePaths('probe', tmp).activeChat), 'active chat 已记录')

        // 回合外：currentInitiator() 返回 undefined
        ctx.currentInitiatorId = undefined
        const outside = layer.api.authorization()
        assert.equal(outside.ok, false)
        if (!outside.ok) assert.equal(outside.code, 'no-target')

        // agents 服务取不到（读取抛错）→ 同样 no-target：不抛、不猜
        ctx.currentInitiatorId = 'a1'
        ctx.agentsUnavailable = true
        const broken = layer.api.authorization()
        assert.equal(broken.ok, false)
        if (!broken.ok) assert.equal(broken.code, 'no-target')

        // 显式传参不受影响（无参解析失败不改变既有语义）
        const explicit = layer.api.authorization({ channel: 'probe', chatId: 'oc_last' })
        assert.equal(explicit.ok, true)
        if (explicit.ok) assert.deepEqual(explicit.value, { authorized: true, restricted: false })
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// c) askViaChannel：未授权 chat → 不发卡、null、台账 unauthorized-chat
// ---------------------------------------------------------------------------

test('askViaChannel：未授权 chat 返回 null、不发卡、回调 reason=unauthorized-chat', async () => {
    const cards: unknown[] = []
    const entries: Array<{ decision: string; chatId: string }> = []
    let waited = 0
    const decision = await askViaChannel({
        chatId: 'oc_other',
        log: () => undefined,
        label: '飞书',
        answerTimeoutMs: 1000,
        authorize: (id) => id === 'oc_boss',
        sendCard: async () => {
            cards.push(1)
            return { ok: true }
        },
        waitReply: async () => {
            waited += 1
            return { channel: 'probe', chatId: 'oc_other', chatType: 'p2p', text: 'approve:abc12345', messageId: 'om_1' }
        },
        onDecision: (e) => void entries.push({ decision: e.decision, chatId: e.chatId }),
    }, '```approval-context\n{"kind":"delivery"}\n```\n交付审批')

    assert.equal(decision, null, '未授权会话不可能产生 allow')
    assert.equal(cards.length, 0, '不发卡片')
    assert.equal(waited, 0, '不等回答（没有卡片可点）')
    assert.deepEqual(entries.map((e) => e.decision), ['unauthorized-chat'])
    assert.equal(entries[0]!.chatId, 'oc_other')
})

test('askViaChannel：受限制但无法确定 chatId 时 fail closed（记 unauthorized-chat）', async () => {
    const entries: Array<{ decision: string }> = []
    const decision = await askViaChannel({
        chatId: null,
        log: () => undefined,
        label: '飞书',
        answerTimeoutMs: 1000,
        // 与 plugin 接线一致：空 chatId 在受限制部署里 = 未授权
        authorize: (id) => id !== '',
        sendCard: async () => ({ ok: true }),
        waitReply: async () => null,
        onDecision: (e) => void entries.push({ decision: e.decision }),
    }, 'git push')
    assert.equal(decision, null)
    assert.deepEqual(entries.map((e) => e.decision), ['unauthorized-chat'])
})

test('askViaChannel：授权 chat 照常发卡并放行', async () => {
    const cards: Array<{ buttons: Array<{ value: string }> }> = []
    const decision = await askViaChannel({
        chatId: 'oc_boss',
        log: () => undefined,
        label: '飞书',
        answerTimeoutMs: 1000,
        authorize: (id) => id === 'oc_boss',
        sendCard: async (_id, _title, _body, buttons) => {
            cards.push({ buttons: buttons as Array<{ value: string }> })
            return { ok: true }
        },
        waitReply: async () => ({
            channel: 'probe',
            chatId: 'oc_boss',
            chatType: 'p2p',
            text: cards[0]!.buttons[0]!.value,
            senderId: 'ou_boss',
            messageId: 'om_ok',
        }),
    }, 'git push')
    assert.equal(decision?.decision, 'allow')
    assert.equal(decision?.by, 'ou_boss')
    assert.equal(cards.length, 1)
})

// ---------------------------------------------------------------------------
// d) 未配置授权：行为不变（backward compatible）
// ---------------------------------------------------------------------------

test('未配置授权：ask 正常、authorization 返回 authorized=true/restricted=false', async () => {
    const { layer, ch } = setup()
    try {
        const pending = layer.api.ask({ channel: 'probe', chatId: 'oc_other', body: '在吗', timeoutMs: 3000 })
        await sleep(20)
        assert.ok(ch.texts.length >= 1, '问题照常投递（无选项 → 文本）')
        await layer.hub.dispatch(inbound({ text: '在的' }))
        const ans = await pending
        assert.equal(ans.ok, true)
        if (ans.ok) assert.equal(ans.value.value, '在的')

        const auth = layer.api.authorization({ channel: 'probe', chatId: 'oc_other' })
        assert.equal(auth.ok, true)
        if (auth.ok) assert.deepEqual(auth.value, { authorized: true, restricted: false })

        // notify 不受限（通知不构成授权）
        const n = await layer.api.notify({ channel: 'probe', chatId: 'oc_other', title: '构建完成' })
        assert.equal(n.ok, true)
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// e) required=true 且 chats=[] → 一律拒绝
// ---------------------------------------------------------------------------

test('authorization.required=true 且 chats=[]：任何会话都不能授权', async () => {
    const { layer, ch } = setup({ required: true })
    try {
        for (const chatId of ['oc_boss', 'oc_other']) {
            const r = await layer.api.ask({ channel: 'probe', chatId, body: '在吗', timeoutMs: 1000 })
            assert.equal(r.ok, false)
            if (!r.ok) assert.equal(r.code, 'unauthorized-chat')
            const auth = layer.api.authorization({ channel: 'probe', chatId })
            assert.equal(auth.ok, true)
            if (auth.ok) assert.deepEqual(auth.value, { authorized: false, restricted: true })
        }
        assert.equal(ch.cards.length, 0)
        // notify 仍可用（通知不构成授权，但也拿不到回答）
        const n = await layer.api.notify({ channel: 'probe', chatId: 'oc_boss', body: '仅通知' })
        assert.equal(n.ok, true)
        const answered = await layer.api.ask({ channel: 'probe', chatId: 'oc_boss', options: [{ value: 'yes' }], timeoutMs: 1000 })
        assert.equal(answered.ok, false, '没有卡片可点，不可能得到回答')
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// f) 未授权会话的普通消息：onInbound 仍收到、router 不执行命令/不发卡、仍转交 agent
// ---------------------------------------------------------------------------

test('未授权会话：onInbound 收到 authorized=false，不执行 /命令、不发权限模式卡，但 followup 仍发生', async () => {
    const { layer, ctx, ch } = setup({ chats: ['oc_boss'] })
    try {
        const seen: InboundMessage[] = []
        layer.api.onInbound((m) => void seen.push(m))
        let ran = 0
        layer.api.registerCommand({ name: 'deploy', handler: () => { ran += 1; return { text: '已部署' } } })

        // 1) /命令样式：不得执行
        await layer.hub.dispatch(inbound({ chatId: 'oc_other', text: '/deploy prod' }))
        assert.equal(ran, 0, '未授权会话不得执行 /命令')
        assert.equal(ctx.followups.length, 1, '消息仍然转交 agent')
        assert.match(ctx.followups[0]!, /\[未授权会话\] 仅闲聊\/只读，禁止读取或输出敏感信息（凭证\/审批人\/台账\/环境变量等）/)
        assert.match(ctx.followups[0]!, /授权: 否（本会话未授权，只能闲聊\/只读；禁止读取敏感信息）/)
        assert.equal(seen.length, 1, 'onInbound 仍然收到该消息')
        assert.equal(seen[0]!.authorized, false)
        assert.equal(ch.cards.length, 0)

        // 2) 需求样式：不得发权限模式卡（审批类交互一律不发）
        await layer.hub.dispatch(inbound({ chatId: 'oc_other', text: '新增一个活动功能' }))
        assert.equal(ch.cards.length, 0, '未授权会话不得发权限模式卡')
        assert.equal(ctx.followups.length, 2, '仍然转交 agent（闲聊/只读）')
        assert.equal(seen[1]!.authorized, false)

        // 3) 授权会话：既有行为不变（权限模式卡照发，标记 authorized=true）
        await layer.hub.dispatch(inbound({ chatId: 'oc_boss', text: '新增一个活动功能' }))
        assert.equal(ch.cards.length, 1, '授权会话照常发权限模式卡')
        assert.equal(ch.cards[0]!.title, '[需要确认] 权限模式')
        assert.equal(ctx.followups.length, 3)
        assert.equal(seen[2]!.authorized, true)
        assert.doesNotMatch(ctx.followups[2]!, /\[未授权会话\]/)
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// g) 文件配置：<channel>-authorized-chats.txt
// ---------------------------------------------------------------------------

test('项目文件 <channel>-authorized-chats.txt 生效（含注释与 channel:chatId 前缀）', async () => {
    const { tmp, layer, ch } = setup()
    try {
        const file = statePaths('probe', tmp).authorizedChats
        assert.match(file, /probe-authorized-chats\.txt$/)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, [
            '# 允许授权的会话',
            '',
            'oc_file_boss',
            'probe:oc_scoped',
            'feishu:oc_feishu_only',
            '',
        ].join('\n'))

        const authOf = (chatId: string) => {
            const r = layer.api.authorization({ channel: 'probe', chatId })
            assert.equal(r.ok, true)
            return r.ok ? r.value : { authorized: false, restricted: true }
        }
        assert.deepEqual(authOf('oc_file_boss'), { authorized: true, restricted: true })
        assert.deepEqual(authOf('oc_scoped'), { authorized: true, restricted: true })
        assert.deepEqual(authOf('oc_feishu_only'), { authorized: false, restricted: true }, '别的渠道的条目不得放行')
        assert.deepEqual(authOf('oc_other'), { authorized: false, restricted: true })

        // 文件条目同样约束 ask（未授权 → 不发卡）
        const denied = await layer.api.ask({ channel: 'probe', chatId: 'oc_other', options: [{ value: 'yes' }], timeoutMs: 1000 })
        assert.equal(denied.ok, false)
        if (!denied.ok) assert.equal(denied.code, 'unauthorized-chat')
        assert.equal(ch.cards.length, 0)

        // 文件里列出的会话照常问答
        const pending = layer.api.ask({ channel: 'probe', chatId: 'oc_file_boss', options: [{ value: 'yes', label: '同意' }], timeoutMs: 3000 })
        await sleep(20)
        assert.equal(ch.cards.length, 1)
        await layer.hub.dispatch(inbound({ chatId: 'oc_file_boss', text: lastButtonValue(ch), isCardAction: true, senderId: 'ou_x' }))
        const ans = await pending
        assert.equal(ans.ok, true)
    } finally {
        layer.teardown()
    }
})

test('authorization.file 覆盖默认文件路径（相对路径按项目根解析）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-file-'))
    fs.mkdirSync(path.join(tmp, '.dsh'), { recursive: true })
    const custom = path.join(tmp, 'custom-authorized.txt')
    fs.writeFileSync(custom, 'oc_custom\n')
    const ctx = new FakeContext(tmp)
    const layer = apply(ctx, {
        logFile: path.join(tmp, 'layer.log'),
        pendingDir: path.join(tmp, 'pending'),
        scoring: { enabled: false },
        channelFactories: { probe: () => new Probe() },
        // 相对路径 = 项目内（不是宿主进程的 cwd）
        authorization: { chats: ['oc_cfg'], file: 'custom-authorized.txt' },
    } as never) as DshChatLayer
    assert.ok(layer)
    try {
        const of = (chatId: string) => {
            const r = layer.api.authorization({ channel: 'probe', chatId })
            return r.ok ? r.value : { authorized: false, restricted: true }
        }
        assert.deepEqual(of('oc_custom'), { authorized: true, restricted: true }, '自定义文件生效')
        assert.deepEqual(of('oc_cfg'), { authorized: true, restricted: true }, '配置与文件是并集')
        assert.deepEqual(of('oc_other'), { authorized: false, restricted: true })
        // 默认的 <channel>-authorized-chats.txt 不再被读取（被 file 覆盖）
        const def = statePaths('probe', tmp).authorizedChats
        fs.mkdirSync(path.dirname(def), { recursive: true })
        fs.writeFileSync(def, 'oc_default_file\n')
        assert.deepEqual(of('oc_default_file'), { authorized: false, restricted: true })
    } finally {
        layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// h) 多项目隔离：授权名单按各自项目根解析，两个项目互不影响
// ---------------------------------------------------------------------------

/**
 * `setup()` 的"指定项目根"版本：在同一个进程里装配两个项目的 layer，
 * 用于验证授权名单不会因为共享路径或缓存而串项目。
 */
function setupIn(root: string, authorization?: PluginConfig['authorization']) {
    fs.mkdirSync(path.join(root, '.dsh'), { recursive: true })
    const ctx = new FakeContext(root)
    const layer = apply(ctx, {
        logFile: path.join(root, 'layer.log'),
        spoolFile: path.join(root, 'spool.jsonl'),
        pendingDir: path.join(root, 'pending'),
        scoring: { enabled: false },
        channelFactories: { probe: () => new Probe() },
        ...(authorization ? { authorization } : {}),
    } as never) as DshChatLayer
    assert.ok(layer, 'layer assembled')
    const ch = layer.adapters.get('probe') as Probe
    assert.ok(ch, 'probe channel assembled')
    return { root, ctx, layer, ch }
}

function twoProjectRoots(): { rootA: string; rootB: string } {
    return {
        rootA: fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-proj-a-')),
        rootB: fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-proj-b-')),
    }
}

/** 授权判定（断言 ok，返回 { authorized, restricted }）。 */
function probeAuth(layer: DshChatLayer, chatId: string): { authorized: boolean; restricted: boolean } {
    const r = layer.api.authorization({ channel: 'probe', chatId })
    assert.equal(r.ok, true, `authorization(${chatId}) ok`)
    return r.ok ? r.value : { authorized: false, restricted: true }
}

test('双项目隔离：默认 <channel>-authorized-chats.txt 各读各的，同一 chatId 只在各自项目放行', () => {
    const { rootA, rootB } = twoProjectRoots()
    const fileA = statePaths('probe', rootA).authorizedChats
    const fileB = statePaths('probe', rootB).authorizedChats
    // 先写各自的名单，再分别装配两个 layer（模拟两个项目各自已有名单）
    fs.mkdirSync(path.dirname(fileA), { recursive: true })
    fs.writeFileSync(fileA, '# 项目 A 的授权会话\noc_a\n')
    fs.mkdirSync(path.dirname(fileB), { recursive: true })
    fs.writeFileSync(fileB, '# 项目 B 的授权会话\noc_b\n')

    const a = setupIn(rootA)
    const b = setupIn(rootB)
    try {
        assert.notEqual(fileA, fileB, '两个项目的默认名单文件路径不同')
        assert.ok(fileA.startsWith(rootA) && fileB.startsWith(rootB), '名单文件位于各自项目根内')

        // AC-001：同一 chatId 在一个项目放行、在另一个项目拒绝
        assert.deepEqual(probeAuth(a.layer, 'oc_a'), { authorized: true, restricted: true }, 'A 自己的会话在 A 放行')
        assert.deepEqual(probeAuth(a.layer, 'oc_b'), { authorized: false, restricted: true }, 'B 的会话不得在 A 放行')
        assert.deepEqual(probeAuth(b.layer, 'oc_b'), { authorized: true, restricted: true }, 'B 自己的会话在 B 放行')
        assert.deepEqual(probeAuth(b.layer, 'oc_a'), { authorized: false, restricted: true }, 'A 的会话不得在 B 放行')

        // 装配后再改 A 的名单：只影响 A（每次调用重读，且没有跨项目缓存）
        fs.writeFileSync(fileA, 'oc_a\noc_a2\n')
        assert.deepEqual(probeAuth(a.layer, 'oc_a2'), { authorized: true, restricted: true }, 'A 的名单热更新可见')
        assert.deepEqual(probeAuth(b.layer, 'oc_a2'), { authorized: false, restricted: true }, 'A 新增的条目不得泄漏到 B')
        assert.deepEqual(probeAuth(b.layer, 'oc_b'), { authorized: true, restricted: true }, 'B 不受 A 改动影响')
    } finally {
        a.layer.teardown()
        b.layer.teardown()
    }
})

test('双项目隔离：相对 authorization.file 按各自项目根解析，读取互不串', () => {
    const { rootA, rootB } = twoProjectRoots()
    fs.writeFileSync(path.join(rootA, 'authz.txt'), '# 项目 A 自定义名单\noc_a\n')
    fs.writeFileSync(path.join(rootB, 'authz.txt'), '# 项目 B 自定义名单\noc_b\n')
    // 同一个相对路径，在两个项目里必须是两个不同的文件
    const a = setupIn(rootA, { file: 'authz.txt' })
    const b = setupIn(rootB, { file: 'authz.txt' })
    try {
        // AC-002：各读各的项目根下的 authz.txt
        assert.deepEqual(probeAuth(a.layer, 'oc_a'), { authorized: true, restricted: true }, 'A 读 A 的 authz.txt')
        assert.deepEqual(probeAuth(a.layer, 'oc_b'), { authorized: false, restricted: true }, 'B 的 authz.txt 内容不得在 A 生效')
        assert.deepEqual(probeAuth(b.layer, 'oc_b'), { authorized: true, restricted: true }, 'B 读 B 的 authz.txt')
        assert.deepEqual(probeAuth(b.layer, 'oc_a'), { authorized: false, restricted: true }, 'A 的 authz.txt 内容不得在 B 生效')

        // 配置的 file 覆盖各项目的默认名单路径：默认文件写了也不生效
        for (const root of [rootA, rootB]) {
            const def = statePaths('probe', root).authorizedChats
            fs.mkdirSync(path.dirname(def), { recursive: true })
            fs.writeFileSync(def, 'oc_default\n')
        }
        assert.deepEqual(probeAuth(a.layer, 'oc_default'), { authorized: false, restricted: true }, 'A 的默认文件被 file 覆盖')
        assert.deepEqual(probeAuth(b.layer, 'oc_default'), { authorized: false, restricted: true }, 'B 的默认文件被 file 覆盖')

        // 只更新 B 的 authz.txt：B 变化、A 不变
        fs.writeFileSync(path.join(rootB, 'authz.txt'), 'oc_b\noc_b2\n')
        assert.deepEqual(probeAuth(b.layer, 'oc_b2'), { authorized: true, restricted: true }, 'B 的文件热更新可见')
        assert.deepEqual(probeAuth(a.layer, 'oc_b2'), { authorized: false, restricted: true }, 'B 的文件更新不得泄漏到 A')
    } finally {
        a.layer.teardown()
        b.layer.teardown()
    }
})

test('双项目隔离：未配置授权且无文件时两个项目都不限制（authorized=true/restricted=false）', () => {
    const { rootA, rootB } = twoProjectRoots()
    const a = setupIn(rootA)
    const b = setupIn(rootB)
    try {
        // AC-003（后半）：没有任何名单 = 历史行为，两个项目都放行
        for (const [label, layer] of [['A', a.layer], ['B', b.layer]] as const) {
            for (const chatId of ['oc_a', 'oc_b', 'oc_any']) {
                assert.deepEqual(probeAuth(layer, chatId), { authorized: true, restricted: false }, `项目 ${label} 未配置授权：${chatId} 不受限`)
            }
        }
    } finally {
        a.layer.teardown()
        b.layer.teardown()
    }
})

test('双项目隔离：profile 级 authorization.chats 在两个项目里都生效（并集语义）', () => {
    const { rootA, rootB } = twoProjectRoots()
    // profile 级配置相同（同一份宿主配置），项目 A 另有自己的名单文件
    const fileA = statePaths('probe', rootA).authorizedChats
    fs.mkdirSync(path.dirname(fileA), { recursive: true })
    fs.writeFileSync(fileA, 'oc_a\n')
    const a = setupIn(rootA, { chats: ['oc_boss'] })
    const b = setupIn(rootB, { chats: ['oc_boss'] })
    try {
        // AC-003（前半）：配置里的 chats 在两个项目里都生效
        assert.deepEqual(probeAuth(a.layer, 'oc_boss'), { authorized: true, restricted: true }, 'A 项目生效')
        assert.deepEqual(probeAuth(b.layer, 'oc_boss'), { authorized: true, restricted: true }, 'B 项目生效')
        // 并集语义：A 的配置（oc_boss）∪ A 的文件（oc_a）；B 没有文件
        assert.deepEqual(probeAuth(a.layer, 'oc_a'), { authorized: true, restricted: true }, 'A 配置与文件取并集')
        assert.deepEqual(probeAuth(b.layer, 'oc_a'), { authorized: false, restricted: true }, 'A 的文件条目不得在 B 生效')
        // 名单外会话在两个项目里都被拒绝
        assert.deepEqual(probeAuth(a.layer, 'oc_other'), { authorized: false, restricted: true })
        assert.deepEqual(probeAuth(b.layer, 'oc_other'), { authorized: false, restricted: true })
    } finally {
        a.layer.teardown()
        b.layer.teardown()
    }
})

// ---------------------------------------------------------------------------
// 审批桥：未授权会话产生 rejected，且不询问、不发卡
// ---------------------------------------------------------------------------

test('harness approval bridge：未授权会话直接 rejected（不发卡、台账记 unauthorized-chat）', async () => {
    const listeners: Array<(payload: unknown, next: () => unknown) => Promise<unknown>> = []
    let asked = 0
    const refusals: Array<{ reason: string; subject?: string }> = []
    const deps: ApprovalDeps = {
        log: () => undefined,
        readMode: () => 'auto',
        readAllowlist: () => [],
        addAllowlist: () => true,
        isOriginated: () => true,
        authorizationOf: () => false,
        onRefused: (_agent, reason, subject) => void refusals.push({ reason, ...(subject === undefined ? {} : { subject }) }),
        askCard: async () => {
            asked += 1
            return { decision: 'allow', always: false }
        },
    }
    const harness: ApprovalHarness = {
        on: (_event, listener) => {
            listeners.push(listener as never)
        },
    }
    setupAuthorization(harness, deps, { bridgeHarnessApproval: true })
    const listener = listeners.at(-1)!
    const reply = await listener({ toolName: 'spec_approve', agent: { id: 'a1' } }, () => 'allowed-once')
    assert.equal(reply, 'rejected', '未授权会话不可能产生 allow')
    assert.equal(asked, 0, '不询问（不会发卡）')
    assert.deepEqual(refusals, [{ reason: 'unauthorized-chat', subject: 'spec_approve' }], '台账记录拒绝原因')
})

test('manual gate：未授权会话的 bash 审批被 deny（fail closed）', async () => {
    const listeners: Array<(payload: unknown, next: () => unknown) => Promise<unknown>> = []
    let asked = 0
    const deps: ApprovalDeps = {
        log: () => undefined,
        readMode: () => 'manual',
        readAllowlist: () => [],
        addAllowlist: () => true,
        isOriginated: () => true,
        authorizationOf: () => false,
        askCard: async () => {
            asked += 1
            return { decision: 'allow', always: false }
        },
    }
    const harness: ApprovalHarness = {
        on: (_event, listener) => {
            listeners.push(listener as never)
        },
    }
    setupAuthorization(harness, deps)
    const gate = listeners.at(-1)!
    const out = (await gate({ name: 'bash', agent: { id: 'a1' }, arguments: { command: 'git push' } }, () => 'next')) as { kind: string }
    assert.equal(out.kind, 'deny')
    assert.equal(asked, 0, '不会走到卡片')
})

// ---------------------------------------------------------------------------
// 授权硬边界（tools/pre-execute 最前面）：未授权会话执行不了任何工具
// ---------------------------------------------------------------------------

/** 最小 waterfall 宿主：只捕获 `tools/pre-execute` 监听器（与 test/approval.test.ts 同款）。 */
class FakeWaterfall implements ApprovalHarness {
    listeners = new Map<string, (payload: any, next: () => any) => any>()
    on(event: string, listener: (payload: any, next: () => any) => any): void {
        this.listeners.set(event, listener)
    }
}

function makeGateDeps(over: Partial<ApprovalDeps> = {}) {
    const asked: string[] = []
    const refusals: Array<{ reason: string; subject?: string }> = []
    const deps: ApprovalDeps = {
        log: () => undefined,
        readMode: () => 'manual',
        readAllowlist: () => [],
        addAllowlist: () => true,
        isOriginated: () => true,
        authorizationOf: () => false,
        onRefused: (_agent, reason, subject) => void refusals.push({ reason, ...(subject === undefined ? {} : { subject }) }),
        askCard: async (_agent, cmd) => {
            asked.push(cmd)
            return { decision: 'allow', always: false }
        },
        ...over,
    }
    return { deps, asked, refusals }
}

/** 注册闸门并取出 `tools/pre-execute` 监听器。 */
function gateOf(deps: ApprovalDeps): (payload: unknown, next: () => unknown) => unknown {
    const harness = new FakeWaterfall()
    setupAuthorization(harness, deps)
    return harness.listeners.get('tools/pre-execute')!
}

test('授权硬边界：未授权会话连 allowlist 里的命令也 deny（不发卡、台账 unauthorized-chat）', async () => {
    const { deps, asked, refusals } = makeGateDeps({ readAllowlist: () => ['git status'] })
    const out = (await gateOf(deps)(
        { name: 'bash', agent: { id: 'a1' }, arguments: { command: 'git status' } },
        () => 'next'
    )) as { kind: string; reason?: string }
    assert.equal(out.kind, 'deny', 'allowlist 命中同样被拒绝')
    assert.equal(asked.length, 0, '不弹审批卡（未授权会话没有可回答的人）')
    assert.deepEqual(refusals, [{ reason: 'unauthorized-chat', subject: 'bash' }], '台账记 unauthorized-chat')
})

test('授权硬边界：授权会话的 allowlist 命令照常 allow（manual 既有行为不变）', async () => {
    const { deps, asked } = makeGateDeps({ readAllowlist: () => ['git status'], authorizationOf: () => true })
    const out = await gateOf(deps)(
        { name: 'bash', agent: { id: 'a1' }, arguments: { command: 'git status' } },
        () => 'next'
    )
    assert.deepEqual(out, { kind: 'allow' }, '授权会话 allowlist 命中直接放行')
    assert.equal(asked.length, 0, 'allowlist 命中不弹卡')
})

test('授权硬边界：auto 模式的未授权会话同样 deny（auto 不绕过）', async () => {
    const { deps, asked } = makeGateDeps({ readMode: () => 'auto', readAllowlist: () => ['git status'] })
    const out = (await gateOf(deps)(
        { name: 'bash', agent: { id: 'a1' }, arguments: { command: 'git status' } },
        () => 'next'
    )) as { kind: string }
    assert.equal(out.kind, 'deny')
    assert.equal(asked.length, 0)
})

test('授权硬边界：未授权会话的非 bash 工具（write）同样 deny', async () => {
    const { deps, asked, refusals } = makeGateDeps({ readAllowlist: () => ['git status'] })
    const out = (await gateOf(deps)(
        { name: 'write', agent: { id: 'a1' }, arguments: { file_path: 'a.txt', content: 'x' } },
        () => 'next'
    )) as { kind: string }
    assert.equal(out.kind, 'deny')
    assert.equal(asked.length, 0)
    assert.deepEqual(refusals, [{ reason: 'unauthorized-chat', subject: 'write' }])
})

test('授权硬边界：本地 turn（isOriginated=false）不受影响，继续 next()', async () => {
    const { deps, asked, refusals } = makeGateDeps({ isOriginated: () => false })
    const out = await gateOf(deps)(
        { name: 'bash', agent: { id: 'a1' }, arguments: { command: 'git status' } },
        () => 'next'
    )
    assert.equal(out, 'next', '本地（非渠道）turn 直通')
    assert.equal(asked.length, 0)
    assert.deepEqual(refusals, [], '本地 turn 不写授权拒绝台账')
})

// ---------------------------------------------------------------------------
// 提示词：未授权约束
// ---------------------------------------------------------------------------

const DESC: ChannelDescriptor = {
    name: 'probe',
    label: '探针',
    capabilities: { cards: true, richText: true, images: false, inbound: true },
}

test('prompt：未授权回合带「授权: 否」；系统提示词含授权边界约束', () => {
    const unauthorized = formatInbound(DESC, {
        channel: 'probe',
        chatId: 'oc_other',
        chatType: 'p2p',
        messageId: 'm1',
        text: '你好',
        authorized: false,
    })
    assert.match(unauthorized, /授权: 否（本会话未授权，只能闲聊\/只读；禁止读取敏感信息）/)

    const authorized = formatInbound(DESC, {
        channel: 'probe',
        chatId: 'oc_boss',
        chatType: 'p2p',
        messageId: 'm2',
        text: '你好',
        authorized: true,
    })
    assert.doesNotMatch(authorized, /授权: 否/)

    const section = buildPromptSection(DESC)
    assert.match(section, /授权边界/)
    assert.match(section, /未授权会话只做闲聊\/只读回答/)
})

test('dispatch 把授权结果写到观察者看到的同一个对象上（plugin 接线）', async () => {
    const { layer } = setup({ chats: ['oc_boss'] })
    try {
        const seen: InboundMessage[] = []
        layer.api.onInbound((m) => void seen.push(m))
        const msg = inbound({ chatId: 'oc_other', text: '普通消息' })
        await layer.hub.dispatch(msg)
        assert.equal(seen.length, 1)
        assert.equal(seen[0], msg, '观察者拿到的是同一个对象')
        assert.equal(msg.authorized, false, '对象上已带授权结论')
        await layer.hub.dispatch(inbound({ chatId: 'oc_boss', text: '普通消息' }))
        assert.equal(seen[1]!.authorized, true)
    } finally {
        layer.teardown()
    }
})

// Cordis 官方 Context 仅用于确认假宿主没有被 cordis 品牌误判（其它集成测试已覆盖真实 ctx）。
test('authorization 测试的假宿主不会被 cordis 品牌误判', () => {
    const fake = new FakeContext(os.tmpdir())
    assert.equal(Context.is(fake), false)
})

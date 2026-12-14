/**
 * The cordis/dsh plugin entry — wires the whole layer together, mirroring
 * dsh-feishu's `apply()`:
 *
 *   config → adapters → hub → harness bridge → tools + prompt + approval
 *           → opt-in connection policy → teardown → service export
 *
 * Default policy, identical to dsh-feishu: NO connection is ever made on
 * startup (`role: 'off'`). The agent connects a channel only when the user
 * explicitly asks (`<name>_listener action=start`); a deployment may set
 * `channels.<name>.role: 'listener'` for 24×7 headless services.
 *
 * A broken plugin must never break the host session: every step is
 * defensive, and the top-level try/catch disables the layer on failure.
 * @module dsh-chat-interaction/plugin
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { InteractionHub } from './hub.js'
import type { AckTextFn, HubOptions } from './hub.js'
import { DshBridge, harnessFromCordis, isHarnessContext } from './harness.js'
import type { CordisContextLike, HarnessContext } from './harness.js'
import { buildChannelTools } from './tools.js'
import type { ChannelToolDeps } from './tools.js'
import { buildPromptSection } from './prompt.js'
import { descriptorOf } from './channel.js'
import type { ChannelAdapter } from './channel.js'
import { PendingStore } from './pending.js'
import { askViaChannel, resolveContainedPath, setupAuthorization } from './approval.js'
import { commandRegistryOf, createChatApi } from './api.js'
import { clearModelCatalogCache, clearServiceVerdicts } from './model-catalog.js'
import type { ChatInteractionApi, ResolvedTarget } from './api.js'
import { applyScoreConfig, createScorer, resolveScoringConfig } from './scoring.js'
import { readModelCatalog, reportDropped, sanitizeModelOverride, verifyModelsWithService } from './model-catalog.js'
import type { ModelCatalog, ModelCatalogService, ModelCheckTarget } from './model-catalog.js'
import type { ResolvedScoringConfig, ScoringConfig } from './scoring.js'
import { createRouter, resolveRouterConfig } from './router.js'
import type { RouterConfig } from './router.js'
import { createFeishuChannel } from './adapters/feishu.js'
import { resolveFeishuCreds } from './adapters/feishu.js'
import type { FeishuChannelConfig } from './adapters/feishu.js'
import { createWeComChannel, resolveWeComCreds } from './adapters/wecom.js'
import type { WeComChannelConfig } from './adapters/wecom.js'
import { createWeComBotChannel, resolveWeComBotCreds } from './adapters/wecom-bot.js'
import type { WeComBotChannelConfig } from './adapters/wecom-bot.js'
import { ChannelLease } from './lease.js'
import type { InstanceRole } from './lease.js'
import { chatStateDir, dshHome, expandHome, migrateLegacyState, projStateDir, readFileSafe, statePaths, writeActiveChat, writeFileSafe } from './state.js'
import { getLogFile, log, setLogFile } from './log.js'
import type { LogFn } from './log.js'
import type { RetryOptions } from './retry.js'
import type { AuthState, FollowupContext, InboundMessage, ListenerStatus } from './types.js'

export const name = 'dsh-chat-interaction'
export const inject = ['tools', 'agents', 'systemPrompt']

/**
 * The package version, for logs and support ("which version are you on?").
 * Walks up from the compiled module so it works both from `dist/` and from
 * the test build; never throws.
 */
const PACKAGE_VERSION: string = (() => {
    try {
        let dir = path.dirname(fileURLToPath(import.meta.url))
        for (let i = 0; i < 4; i++) {
            const candidate = path.join(dir, 'package.json')
            if (fs.existsSync(candidate)) {
                const j = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: string; version?: string }
                if (j && j.name === name && typeof j.version === 'string') return j.version
            }
            dir = path.dirname(dir)
        }
    } catch { /* fall through */ }
    return 'unknown'
})()

/** Per-channel entry config shared by every adapter. */
export interface ChannelEntryConfig {
    /** Master switch for this channel (default true when listed). */
    enabled?: boolean
    /** `listener` = connect on startup (deployment decision); `off` = opt-in via the listener tool (default). */
    role?: 'listener' | 'off'
    /** Extra guidance lines for this channel's system-prompt section. */
    promptExtraLines?: string[]
    /** Include task-active / closing-card policy lines (default true). */
    promptTaskPolicy?: boolean
}

export type ChannelFactory = (cfg: Record<string, unknown>) => ChannelAdapter

export interface PluginConfig {
    /** Master switch; false = the layer does nothing at all. */
    enabled?: boolean
    logFile?: string
    /** JSONL tee of every inbound message. */
    spoolFile?: string
    /** Plugin pending Q&A store root (per-channel subdirs). */
    pendingDir?: string
    /** Instant receipt before agent wakeup (default on). */
    ack?: boolean | AckTextFn
    /** Model-failure redelivery guard (default on). */
    retry?: RetryOptions | false
    /** Message scoring → model routing (see scoring.ts). */
    scoring?: ScoringConfig
    /**
     * Built-in plugin autonomy: command execution / confirmation handling /
     * casual-chat replies / task continuity (see router.ts).
     * Default ON; every part degrades gracefully (no API key → rules only).
     */
    router?: RouterConfig
    permission?: {
        /** Default permission mode when no mode file exists. */
        mode?: 'auto' | 'manual'
        /** A bash call counts as channel-originated within this window after a followup. */
        activeWindowMs?: number
        /** Approval card answer timeout (fail closed). */
        answerTimeoutMs?: number
        /** L3: route ALL harness approval asks to channel cards (headless 24×7); default off. */
        bridgeHarnessApproval?: boolean
        /**
         * Require the clicker to be on the project's approver list
         * (`<project>/.dsh/<channel>-approvers.txt`, one platform user id per line).
         * Default false = anyone in the bound chat may decide, which is the
         * historical behaviour; a 24×7 service should turn this on.
         */
        requireApproverList?: boolean
        /** Deliver the artifacts an approval card names (default true when the channel supports files). */
        sendApprovalArtifacts?: boolean
        /**
         * Accept ONLY nonce-bound card clicks as approval answers (default false).
         * With it on, a typed `yes`/`同意` is answered and recorded as
         * `text-rejected` but never decides — turn it on when the replay story
         * must be literally true.
         */
        requireTokenClick?: boolean
    }
    channels?: {
        feishu?: FeishuChannelConfig & ChannelEntryConfig
        /** 自建应用：HTTP 回调（加密 XML）或 feed() 推送。 */
        wecom?: WeComChannelConfig & ChannelEntryConfig
        /**
         * 智能机器人：WebSocket 长连接（wss://openws.work.weixin.qq.com），
         * 免公网回调；凭证是 botId + secret（不是 corpId/corpSecret）。
         */
        wecom_bot?: WeComBotChannelConfig & ChannelEntryConfig
    }
    /** Adapters for platforms beyond the built-ins, e.g. { dingtalk: (cfg) => ... }. */
    channelFactories?: Record<string, ChannelFactory>
    /**
     * Channel lease: only one instance owns a **bot's** connection at a time.
     * The lease is keyed by channel + an account fingerprint derived from the
     * resolved credentials (per project first), so two projects with different
     * bots never block each other while the same bot stays exclusive.
     * An `interactive` (TUI) instance preempts a `service` (24×7 headless)
     * holder; the service takes the channel back once the TUI releases or its
     * heartbeat expires — the launchd-service ⇄ TUI heartbeat takeover.
     */
    lease?: {
        enabled?: boolean
        /** Lease directory; default the DSH home (~/.dsh). */
        dir?: string
        /** A heartbeat older than this counts as a dead owner (default 90s). */
        ttlMs?: number
        /** Renewal interval (default 30s). */
        heartbeatMs?: number
        /**
         * This process's role. Default: `service` when any channel is
         * configured with `role: 'listener'` (a 24×7 deployment), else
         * `interactive`.
         */
        role?: InstanceRole
    }
    /**
     * Who may AUTHORISE (approve / answer questions) through this layer.
     * A chat outside the list can still chat with the agent and still reaches
     * `api.onInbound` (`authorized: false`), but it can never approve anything,
     * never gets an approval card and never runs a plugin slash command.
     *
     * Omitted entirely = no restriction (the historical behaviour).
     */
    authorization?: {
        /**
         * Allowed chats: `'oc_x'` (any channel) or `'feishu:oc_x'`
         * (that channel only). Empty + `required: false` = unrestricted.
         */
        chats?: string[]
        /**
         * `true` = refuse every authorisation even when `chats` is empty
         * (fail closed; default `false`).
         */
        required?: boolean
        /**
         * Extra list file, one entry per line (`#` starts a comment). Default
         * `<project>/.dsh/chat-interaction/<channel>-authorized-chats.txt`.
         * When set, it replaces that per-channel default (entries may carry a
         * `channel:` prefix to scope themselves).
         */
        file?: string
    }
    /** Custom logger override. */
    log?: LogFn
}

export interface ResolvedPluginConfig {
    enabled: boolean
    logFile: string
    spoolFile: string
    pendingDir: string
    permission: {
        mode: 'auto' | 'manual'
        activeWindowMs: number
        answerTimeoutMs: number
        bridgeHarnessApproval: boolean
        requireApproverList: boolean
        sendApprovalArtifacts: boolean
        requireTokenClick: boolean
    }
    authorization: {
        /** Raw configured entries (`chatId` or `channel:chatId`), parsed later. */
        chats: string[]
        required: boolean
        /** Extra file (already `~`-expanded); empty = the per-channel project file. */
        file: string
    }
}

const CONFIG_DEFAULTS: ResolvedPluginConfig = {
    enabled: true,
    logFile: '~/.dsh/chat-interaction.log',
    spoolFile: '~/.dsh/chat-interaction-spool.jsonl',
    pendingDir: '~/.dsh/chat-pending',
    permission: {
        mode: 'auto',
        activeWindowMs: 600_000,
        answerTimeoutMs: 300_000,
        bridgeHarnessApproval: false,
        requireApproverList: false,
        sendApprovalArtifacts: true,
        requireTokenClick: false,
    },
    authorization: {
        chats: [],
        required: false,
        file: '',
    },
}

export function resolvePluginConfig(raw: PluginConfig = {}): ResolvedPluginConfig {
    return {
        enabled: raw.enabled !== false,
        logFile: raw.logFile || CONFIG_DEFAULTS.logFile,
        spoolFile: raw.spoolFile || CONFIG_DEFAULTS.spoolFile,
        pendingDir: raw.pendingDir || CONFIG_DEFAULTS.pendingDir,
        permission: { ...CONFIG_DEFAULTS.permission, ...(raw.permission || {}) },
        authorization: {
            chats: (raw.authorization?.chats ?? []).map((c) => String(c)),
            required: raw.authorization?.required === true,
            file: expandHome(raw.authorization?.file || ''),
        },
    }
}

// ---------------------------------------------------------------------------
// authorization policy (who may authorise)
// ---------------------------------------------------------------------------

/** One authorization entry: a bare chat id (any channel) or `channel:chatId`. */
export interface AuthorizedChatEntry {
    /** Channel this entry is scoped to; absent = every channel. */
    channel?: string
    chatId: string
}

/**
 * Parse authorization entries: one per line, `#` starts a comment, blanks are
 * ignored. An entry is `chatId` (applies to every channel) or `channel:chatId`
 * (that channel only). Duplicates are dropped.
 *
 * The parsed entries are policy input only — they are never returned by any
 * public API (callers see booleans, never the list itself).
 */
export function parseAuthorizedChats(text: string | null | undefined): AuthorizedChatEntry[] {
    const out: AuthorizedChatEntry[] = []
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim()
        if (!line) continue
        const colon = line.indexOf(':')
        const channel = colon > 0 ? line.slice(0, colon).trim() : ''
        const chatId = (colon > 0 ? line.slice(colon + 1) : line).trim()
        if (!chatId) continue
        const entry: AuthorizedChatEntry = channel ? { channel, chatId } : { chatId }
        if (!out.some((e) => e.chatId === entry.chatId && e.channel === entry.channel)) out.push(entry)
    }
    return out
}

/**
 * Decide whether ONE chat may authorise.
 *
 * Rules (the same for config and file entries):
 *  - `required: true` → only listed chats may, even when nothing is listed;
 *  - a non-empty list relevant to this channel → only listed chats may;
 *  - nothing listed and `required !== true` → every chat may
 *    (`restricted: false` — the historical behaviour).
 *
 * `restricted` reports whether a restriction is configured for THIS channel
 * (that is what `api.authorization()` exposes; the list itself never is).
 */
export function evaluateAuthorization(
    entries: AuthorizedChatEntry[],
    opts: { required?: boolean; channel: string; chatId: string },
): { authorized: boolean; restricted: boolean } {
    const relevant = entries.filter((e) => e.channel === undefined || e.channel === opts.channel)
    const restricted = opts.required === true || relevant.length > 0
    if (!restricted) return { authorized: true, restricted: false }
    return { authorized: relevant.some((e) => e.chatId === opts.chatId), restricted: true }
}

/** The assembled layer, returned by apply() and exported as a service. */
export interface DshChatLayer {
    name: string
    /**
     * Stable, versioned API for OTHER plugins (send / ask / notify / commands).
     * See `API.md`. `api.apiVersion` gates breaking changes.
     */
    api: ChatInteractionApi
    hub: InteractionHub
    bridge: DshBridge
    adapters: Map<string, ChannelAdapter>
    /** Per-channel leases (heartbeat takeover); empty when disabled. */
    leases: Map<string, ChannelLease>
    config: ResolvedPluginConfig
    scoring: ResolvedScoringConfig
    connect(channel: string): Promise<ListenerStatus>
    disconnect(channel: string): Promise<ListenerStatus>
    status(channel: string): ListenerStatus
    authState(channel: string): AuthState
    teardown(): void
}

const RETRYABLE_CODES = ['SERVER', 'TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'EMPTY_RESPONSE'] as const

/**
 * Apply the layer to a harness context (cordis plugin entry point).
 *
 * `ctx` is either a REAL cordis context (services hang off it:
 * `ctx.agents.roots()`, `ctx.tools.register()`, `ctx.systemPrompt.section()`,
 * `ctx.effect()`, ...) or an already-flat `HarnessContext` (tests / custom
 * hosts). A real context is adapted automatically with `harnessFromCordis()`.
 *
 * Returns the assembled layer; never throws.
 */
/** Resources created during startup, so a crash can clean them up. */
interface ApplyArtifacts {
    hub?: InteractionHub
    bridge?: DshBridge
    leases?: Map<string, ChannelLease>
}

/**
 * Structural slice of dsh-agent's `agents` service used to resolve the chat of
 * the current agent turn (`ctx.get('agents').currentInitiator()`).
 * `currentInitiator()` is undefined outside an initiator boundary (i.e. outside
 * an agent turn) — see dsh-agent's `types/index.d.ts` (0.2.2-rc.4+).
 */
interface CurrentInitiatorService {
    currentInitiator?: () => { id?: string } | undefined
}

/**
 * Apply the layer to a harness context (cordis plugin entry point).
 *
 * HARD RULE: this function NEVER throws. A plugin bug must not take the host
 * session down — any startup failure is logged with its stack (our own log
 * file) and the layer is disabled for that session.
 */
export function apply(ctx: HarnessContext | CordisContextLike, config: PluginConfig = {}): DshChatLayer | null {
    const artifacts: ApplyArtifacts = {}
    try {
        return applyInner(ctx, config, artifacts)
    } catch (e) {
        const err = e as Error
        // A crash may happen BEFORE the configured log file was applied
        // (e.g. a hostile config object) — fall back to the default log so the
        // stack is always recoverable. `log()` also mirrors errors to stderr,
        // which is what the host prints.
        try {
            if (!getLogFile()) setLogFile(expandHome('~/.dsh/chat-interaction.log'))
        } catch { /* best effort */ }
        try {
            log('error', `${name} startup CRASHED — plugin disabled, host continues. Stack:`, (err && err.stack) || String(err))
        } catch { /* logging must never throw */ }
        try { artifacts.hub?.teardown() } catch { /* best effort */ }
        try { artifacts.bridge?.dispose() } catch { /* best effort */ }
        try { for (const l of artifacts.leases?.values() ?? []) l.dispose() } catch { /* best effort */ }
        return null
    }
}

/**
 * The host's own model-catalog service (`ctx.get('llm').isModelInCatalog`).
 * Every access is guarded: a context without `get`, an inject-scoped context
 * that refuses unknown reads, and an `llm` service without the method all
 * degrade to `undefined` (→ settings.yaml keeps deciding).
 */
function modelCatalogServiceOf(ctx: HarnessContext | CordisContextLike): ModelCatalogService | undefined {
    try {
        const get = (ctx as CordisContextLike).get
        if (typeof get !== 'function') return undefined
        const llm = get.call(ctx, 'llm') as { isModelInCatalog?: unknown } | undefined
        if (!llm || typeof llm.isModelInCatalog !== 'function') return undefined
        return llm as unknown as ModelCatalogService
    } catch {
        return undefined
    }
}

/**
 * provider+model pairs worth asking the host service about — the models this
 * plugin's configuration would actually route a turn to.
 *
 * Level models pair with their configured provider; the evaluator/router/
 * agent-default models carry no provider in config, so they are paired with the
 * host's default provider (the one an agent turn uses). A pair missing either
 * side is skipped: the service cannot verify a provider-less model.
 */
function modelCheckTargets(
    scoring: Pick<ResolvedScoringConfig, 'enabled' | 'model' | 'models' | 'providers'>,
    router: { enabled: boolean; model: string } | undefined,
    catalog: ModelCatalog | null
): ModelCheckTarget[] {
    const targets: ModelCheckTarget[] = []
    const seen = new Set<string>()
    const add = (provider: string | undefined, model: string | undefined): void => {
        const p = String(provider || '').trim()
        const m = String(model || '').trim()
        if (!p || !m) return
        const key = `${p}|${m}`
        if (seen.has(key)) return
        seen.add(key)
        targets.push({ provider: p, model: m })
    }
    const fallbackProvider = catalog?.provider
    if (scoring.enabled) {
        for (const level of ['low', 'medium', 'high'] as const) {
            add(scoring.providers[level] || fallbackProvider, scoring.models[level])
        }
        add(fallbackProvider, scoring.model) // evaluation model
    }
    if (router && router.enabled) add(fallbackProvider, router.model)
    add(catalog?.provider, catalog?.defaultModel) // the host's agent-default model
    return targets
}

function applyInner(
    ctx: HarnessContext | CordisContextLike,
    config: PluginConfig,
    artifacts: ApplyArtifacts
): DshChatLayer | null {
    const cfg = resolvePluginConfig(config)
    if (!cfg.enabled) return null
    setLogFile(expandHome(cfg.logFile))
    log('info', `${name} v${PACKAGE_VERSION} applying; channels: ${Object.keys(config.channels || {}).join(', ') || '(none)'}`)

    // Real cordis ctx → flat harness surface (the layer itself only knows the
    // flat contract; this is the single integration seam with the host).
    const harness: HarnessContext = isHarnessContext(ctx) ? ctx : harnessFromCordis(ctx)
    if (!isHarnessContext(ctx)) {
        log('info', 'cordis context detected; adapted via harnessFromCordis()')
    }

    const scoring = resolveScoringConfig(config.scoring)
    log('info', `scoring: ${scoring.enabled ? scoring.evaluator : 'disabled'}` +
        (scoring.enabled && scoring.evaluator !== 'rule' ? ` (eval model=${scoring.model})` : ''))

    const bridge = new DshBridge(harness, {
        log: config.log,
        annotateScore: scoring.annotateTurn,
        modelSelection: { restoreOnTurnEnd: scoring.restoreOnTurnEnd },
    })
    artifacts.bridge = bridge
    // One-time, idempotent: bring the old flat `.dsh/*` state into the plugin's own
    // root (`.dsh/chat-interaction/`). Copy only — the old files stay as a backup.
    try {
        migrateLegacyState(bridge.cwdOf(), (level, ...msg) => log(level as never, ...msg))
    } catch (e) {
        log('warn', 'legacy state migration skipped:', (e as Error).message)
    }
    const pendingStore = new PendingStore({
        // Project-scoped: open questions belong to the project that asked them.
        dir: cfg.pendingDir ? expandHome(cfg.pendingDir) : path.join(chatStateDir(bridge.cwdOf()), 'pending'),
    })

    // Channel-origin tracking: agentId → { at, channel, chatId } (approval gate).
    // The chatId is what lets the approval bridge tell WHICH chat a request came
    // from — the authorization boundary must judge the chat, not just the channel.
    const origin = new Map<string, { at: number; channel: string; chatId?: string }>()

    // ---- authorization policy: who may approve / answer --------------------
    const authCfg = cfg.authorization
    const authEntries = parseAuthorizedChats(authCfg.chats.join('\n'))
    /**
     * The list file for one channel: the configured one (a relative path means
     * "inside the project", never the host's process cwd — that would read a
     * different file depending on how dsh was started), else the project's
     * per-channel default.
     */
    const authorizationFileOf = (channel: string): string => {
        if (!authCfg.file) return statePaths(channel, bridge.cwdOf()).authorizedChats
        return path.isAbsolute(authCfg.file) ? authCfg.file : path.resolve(bridge.cwdOf(), authCfg.file)
    }
    /**
     * Effective authorization for one chat = config entries ∪ that channel's
     * list file. The file is re-read per call (like the approver list), so an
     * operator can add/remove an allowed chat without restarting the host.
     */
    const authorizationFor = (channel: string, chatId: string): { authorized: boolean; restricted: boolean } => {
        let entries = authEntries
        try {
            const extra = parseAuthorizedChats(readFileSafe(authorizationFileOf(channel)))
            if (extra.length) entries = [...authEntries, ...extra]
        } catch { /* unreadable file = no extra entries (never grant on doubt) */ }
        return evaluateAuthorization(entries, { required: authCfg.required, channel, chatId })
    }
    if (authCfg.required || authEntries.length) {
        // Never log the list itself (chat ids are not secrets, but the policy
        // stays opaque from the outside); only that a restriction exists.
        log('info', `authorization: restricted (required=${authCfg.required}, config entries=${authEntries.length})`)
    } else {
        log('info', 'authorization: unrestricted (no list configured) — historical behaviour')
    }

    // ---- adapters ----------------------------------------------------------
    const adapters = new Map<string, ChannelAdapter>()
    const buildAdapter = (name: string, channelCfg: ChannelEntryConfig & Record<string, unknown>): ChannelAdapter => {
        if (name === 'feishu') {
            return createFeishuChannel({
                ...(channelCfg as FeishuChannelConfig),
                cwdOf: () => bridge.cwdOf(),
            })
        }
        if (name === 'wecom') return createWeComChannel(channelCfg as WeComChannelConfig)
        if (name === 'wecom_bot') return createWeComBotChannel(channelCfg as WeComBotChannelConfig)
        const factory = config.channelFactories?.[name]
        if (!factory) throw new Error(`no adapter for channel "${name}" (built-ins: feishu, wecom, wecom_bot; or pass channelFactories)`)
        return factory(channelCfg)
    }

    for (const [chName, chCfg] of Object.entries(config.channels || {})) {
        if (chCfg && chCfg.enabled === false) continue
        try {
            const entry = (chCfg || {}) as ChannelEntryConfig & Record<string, unknown>
            // Project-anchored media dir (agent session cwd → <repo>/.dsh/<channel>-media)
            if (entry.mediaDir === undefined) {
                entry.mediaDir = () => statePaths(chName, bridge.cwdOf()).mediaDir
            }
            adapters.set(chName, buildAdapter(chName, entry))
        } catch (e) {
            log('error', `channel ${chName} setup failed:`, (e as Error).message)
        }
    }
    // A registered factory alone enables the channel with default config.
    for (const [chName, factory] of Object.entries(config.channelFactories || {})) {
        if (adapters.has(chName) || !factory) continue
        try {
            adapters.set(chName, buildAdapter(chName, {}))
        } catch (e) {
            log('error', `channel ${chName} setup failed:`, (e as Error).message)
        }
    }
    if (adapters.size === 0) {
        log('error', `${name}: no channels enabled; layer disabled`)
        return null
    }

    // ---- hub ---------------------------------------------------------------
    const scorer = createScorer(scoring, config.log)
    const hubOpts: HubOptions = {
        log: config.log,
        spoolFile: expandHome(cfg.spoolFile),
        ack: config.ack,
        hasPendingQuestion: (channel, chatId) => pendingStore.has(channel, chatId),
        recordState: (msg: InboundMessage) => {
            // Authorization is decided ONCE per inbound message and written onto
            // the SAME object every downstream consumer sees: the hub calls this
            // after dedupe and before onInbound observers and the router, so
            // both get a stable boolean (`true` when nothing is configured).
            msg.authorized = authorizationFor(msg.channel, msg.chatId).authorized
            const paths = statePaths(msg.channel, bridge.cwdOf())
            writeActiveChat(paths, msg.chatId, bridge.cwdOf())
            if (msg.chatType === 'p2p' && msg.chatId) {
                writeFileSafe(paths.p2pChat, msg.chatId + '\n')
            }
        },
        score: scoring.enabled ? (msg) => scorer.score(msg) : undefined,
        onFollowup: (msg: InboundMessage, followup?: FollowupContext) => {
            const adapter = adapters.get(msg.channel)
            if (!adapter) return false
            // Level → execution model mapping (fills score.model/provider/...),
            // then guarded by the provider's declared catalog so a typo can
            // never point the scored turn at a non-existent model.
            let score = followup && followup.score
                ? applyScoreConfig(scoring, followup.score)
                : undefined
            if (score && (score.model || score.reasoningEffort)) {
                const { applied, dropped } = sanitizeModelOverride(readModelCatalog(), {
                    model: score.model,
                    provider: score.provider,
                    reasoningEffort: score.reasoningEffort,
                })
                if (dropped.length) reportDropped(dropped, config.log || log)
                score = { ...score, ...applied }
            }
            const ok = bridge.followup(descriptorOf(adapter), msg, {
                note: followup && followup.note,
                score,
            })
            if (ok) {
                const agent = bridge.pickRootAgent()
                if (agent) origin.set(agent.id, { at: Date.now(), channel: msg.channel, chatId: msg.chatId })
            }
            return ok
        },
    }
    if (config.retry !== false) {
        const instrumentation = bridge.createOutcomeProbe(config.retry?.retryableCodes ?? RETRYABLE_CODES)
        hubOpts.retry = {
            ...(config.retry || {}),
            probe: instrumentation.probe,
            establishBaseline: instrumentation.baseline,
        }
    }
    const hub = new InteractionHub(hubOpts)
    artifacts.hub = hub
    for (const adapter of adapters.values()) hub.addChannel(adapter)
    log('info', `channels ready: ${Array.from(adapters.keys()).join(', ')}`)

    // ---- public API for other plugins --------------------------------------
    // Target resolution: explicit {channel, chatId} > {agent} > the active chat
    // recorded for the channel. Commands/asks are token-bound (see api.ts).
    const resolveActiveTarget = (channel?: string): ResolvedTarget | null => {
        const channels = channel ? [channel] : Array.from(adapters.keys())
        for (const ch of channels) {
            try {
                const paths = statePaths(ch, bridge.cwdOf())
                const chatId = (readFileSafe(paths.activeChat) || readFileSafe(paths.p2pChat)).trim()
                if (chatId) return { channel: ch, chatId }
            } catch { /* try the next channel */ }
        }
        return null
    }
    const resolveAgentTarget = (agent: { id: string }): ResolvedTarget | null => {
        try {
            const ch = channelOfAgent(agent as AgentLike)
            const paths = statePaths(ch, cwdOfAgent(agent as AgentLike))
            const chatId = (readFileSafe(paths.p2pChat) || readFileSafe(paths.activeChat)).trim()
            return chatId ? { channel: ch, chatId } : null
        } catch {
            return null
        }
    }
    const resolveChatKind = (channel: string, chatId: string): 'p2p' | 'group' | undefined => {
        const observed = hub.kindOf(channel, chatId)
        if (observed) return observed
        try {
            // The project's p2p marker is "the last private chat partner" — a
            // strong hint that this id is a p2p chat even before we see traffic.
            if (readFileSafe(statePaths(channel, bridge.cwdOf()).p2pChat).trim() === chatId) return 'p2p'
        } catch { /* unknown */ }
        return undefined
    }
    /**
     * The chat of the CURRENT agent turn, used by the no-argument
     * `api.authorization()`. One hop only:
     *
     *   ctx.get('agents').currentInitiator() → agent.id → origin (channel+chatId)
     *
     * Outside a turn `currentInitiator()` is undefined; when the agent was
     * never woken by a channel message, `origin` has no row. Both return
     * undefined — the API answers `no-target` instead of guessing "the last
     * active chat". Every host access is guarded: this must never throw.
     */
    const currentChatOf = (): { channel: string; chatId: string } | undefined => {
        try {
            const agents = (ctx as CordisContextLike).get?.('agents') as CurrentInitiatorService | undefined
            const agent = agents?.currentInitiator?.()
            const id = agent && typeof agent.id === 'string' ? agent.id : ''
            if (!id) return undefined
            const hit = origin.get(id)
            if (!hit || !hit.chatId) return undefined
            return { channel: hit.channel, chatId: hit.chatId }
        } catch {
            return undefined
        }
    }
    const api = createChatApi({
        pluginVersion: PACKAGE_VERSION,
        hub,
        log: config.log || log,
        adapters,
        resolveActive: resolveActiveTarget,
        resolveForAgent: resolveAgentTarget,
        currentChat: () => currentChatOf(),
        resolveChatKind,
        authorize: (channel, chatId) => authorizationFor(channel, chatId),
        connect: (channel) => connectChannel(channel),
        disconnect: (channel) => disconnectChannel(channel),
        status: (channel) => hub.status(channel),
        authState: (channel) => authState(channel),
    })

    // ---- plugin autonomy router (commands / confirmations / casual chat) ----
    const routerCfg = resolveRouterConfig(config.router)
    if (routerCfg.enabled) {
        // hub holds the options object by reference, so assigning after
        // construction is picked up by the next dispatch.
        hubOpts.router = createRouter({
            hub,
            pendingStore,
            config: { ...routerCfg, cwdOf: () => bridge.cwdOf() },
            log: config.log,
            commands: commandRegistryOf(api),
        })
        log('info', `router enabled (model=${routerCfg.model}, autoReply=${routerCfg.autoReply})`)
    }

    // ---- host model-catalog service (background, never blocks apply) -------
    // dsh exposes `ctx.get('llm').isModelInCatalog(provider, model)` (async) —
    // the authoritative catalog. The routing guards are synchronous, so the
    // verdicts are cached here (model-catalog.ts) and consulted by
    // sanitizeModelOverride()/isModelAvailable(); settings.yaml stays the
    // fallback whenever no verdict exists.
    const catalogService = modelCatalogServiceOf(ctx)
    /**
     * Ask the host service for the configured models and cache the verdicts.
     * Fire-and-forget by design: a slow, missing or throwing service only means
     * "no verdict", never a delayed/failed startup.
     */
    const refreshServiceVerdicts = (): void => {
        if (!catalogService) return
        const targets = modelCheckTargets(scoring, routerCfg, readModelCatalog())
        if (targets.length === 0) return
        void (async () => {
            try {
                const result = await verifyModelsWithService(catalogService, targets, config.log || log)
                log(
                    'info',
                    `model catalog: host service verified ${result.checked}/${targets.length} model(s)` +
                    (result.failed ? `, ${result.failed} failed` : '') +
                    (result.skipped ? `, ${result.skipped} without verdict` : '')
                )
            } catch (e) {
                try {
                    log('warn', 'model catalog: host service verification skipped:', (e as Error)?.message || String(e))
                } catch { /* logging must never throw */ }
            }
        })()
    }
    refreshServiceVerdicts()

    // ---- channel lease (heartbeat takeover between service and TUI) --------
    const channelEntriesCfg = (config.channels || {}) as Record<string, ChannelEntryConfig | undefined>
    const serviceMode = Object.values(channelEntriesCfg).some((c) => c?.role === 'listener')
    const instanceRole: InstanceRole = (config.lease && config.lease.role) || (serviceMode ? 'service' : 'interactive')
    const leaseEnabled = config.lease?.enabled !== false
    const leases = new Map<string, ChannelLease>()

    /** Channels this instance is supposed to be serving (survives a takeover). */
    const desired = new Set<string>()

    /**
     * Lease identity = the BOT, not the channel name. Credentials resolve
     * per project first (`<project>/.dsh/<channel>-app.json` → `~/.dsh/...` → env),
     * so two projects with different bots must not block each other; the same bot
     * across projects still must (double WS = split events).
     */
    const accountKeyOf = (channel: string): string | undefined => {
        try {
            const cwd = bridge.cwdOf()
            let identity = ''
            let sharedCred = false
            // The plugin's own root first, then the legacy flat `.dsh` location.
            const projHas = (name: string) =>
                fs.existsSync(path.join(chatStateDir(cwd), name)) || fs.existsSync(path.join(projStateDir(cwd), name))
            const homeHas = (name: string) => fs.existsSync(path.join(dshHome(), name))
            if (channel === 'feishu') {
                const c = config.channels?.feishu as FeishuChannelConfig | undefined
                identity = resolveFeishuCreds(cwd, (c ?? {}) as FeishuChannelConfig).appId
                sharedCred = !c?.appId && !c?.credsFile && !projHas('feishu-app.json') && homeHas('feishu-app.json')
            } else if (channel === 'wecom') {
                const c = config.channels?.wecom as WeComChannelConfig | undefined
                identity = resolveWeComCreds(cwd, (c ?? {}) as WeComChannelConfig).corpId
                sharedCred = !c?.corpId && !c?.credsFile && !projHas('wecom-app.json') && homeHas('wecom-app.json')
            } else if (channel === 'wecom_bot') {
                const c = config.channels?.wecom_bot as WeComBotChannelConfig | undefined
                identity = resolveWeComBotCreds(cwd, (c ?? {}) as WeComBotChannelConfig).botId
                sharedCred = !c?.botId && !c?.secret && !projHas('wecom-bot.json') && homeHas('wecom-bot.json')
            }
            if (!identity) return undefined // no credential yet: lease stays channel-scoped (same project only)
            if (sharedCred) {
                // No global state is created for this: it is a read-only hint. The
                // hazard is real though — two projects sharing one bot split events.
                log('warn', `channel ${channel}: credentials resolved from ~/.dsh (shared); ` +
                    'the same bot must not be connected from two projects at once (double WS splits events)')
            }
            return createHash('sha256').update(String(identity)).digest('hex').slice(0, 12)
        } catch {
            return undefined
        }
    }

    const connectChannel = async (channel: string): Promise<ListenerStatus & { ok: boolean }> => {
        const lease = leases.get(channel)
        if (lease) {
            const r = lease.acquire()
            if (!r.ok) {
                log('warn', `connect(${channel}) refused: ${r.reason}`)
                return {
                    ok: false,
                    connected: false,
                    error: `${r.reason} — 另一个实例正在服务该渠道（可用 lease.enabled:false 关闭租约接管）`,
                }
            }
            lease.start() // renew + watch for preemption
        }
        const st = await hub.connect(channel)
        if (!st.ok && lease) lease.release() // never hold a lease for a dead connection
        if (st.ok) desired.add(channel)
        return st
    }

    const disconnectChannel = async (channel: string): Promise<ListenerStatus & { ok: boolean }> => {
        desired.delete(channel)
        const st = await hub.disconnect(channel)
        leases.get(channel)?.release()
        return st
    }

    // ---- per-channel: tools + prompt + listener control --------------------
    const listenerControl = (channel: string, action: string): Promise<ListenerStatus & { ok: boolean }> => {
        if (action === 'start') return connectChannel(channel)
        if (action === 'stop') return disconnectChannel(channel)
        if (action === 'status') return Promise.resolve({ ...hub.status(channel), ok: true })
        return Promise.resolve({ ok: false, connected: false, error: `unknown action: ${action} (可选 start|stop|status)` })
    }

    const authState = (channel: string): AuthState => {
        try {
            const paths = statePaths(channel, bridge.cwdOf())
            const mode = readFileSafe(paths.modeFile)
            const channelEntries = (config.channels || {}) as Record<string, ChannelEntryConfig | undefined>
            return {
                ok: true,
                mode: mode === 'auto' || mode === 'manual' ? mode : cfg.permission.mode,
                allowlist: readFileSafe(paths.allowlist).split('\n').filter(Boolean),
                activeChat: readFileSafe(paths.activeChat),
                p2pChat: readFileSafe(paths.p2pChat),
                listenerRole: channelEntries[channel]?.role || 'off',
                listenerConnected: hub.status(channel).connected,
                pendingQuestions: pendingStore.listAll().filter((s) => s.startsWith(channel + ':')),
            }
        } catch (e) {
            return { ok: false, mode: 'auto', allowlist: [], activeChat: '', p2pChat: '', listenerRole: 'off', listenerConnected: false, pendingQuestions: [], error: (e as Error).message }
        }
    }

    for (const [chName, adapter] of adapters.entries()) {
        const desc = descriptorOf(adapter)
        const deps: ChannelToolDeps = {
            sendText: (chatId, text) => hub.sendText(chName, chatId, text),
            sendRichText: (chatId, title, body) => hub.sendRichText(chName, chatId, title, body),
            sendCard: (chatId, title, body, buttons) => hub.sendCard(chName, chatId, { title, body, buttons }),
            waitReply: (chatId, t, signal) => hub.waitReply(chName, chatId, t, signal),
            listenerControl: (action) => listenerControl(chName, action),
            authState: () => authState(chName),
        }
        try {
            for (const spec of buildChannelTools(desc, deps)) bridge.registerTool(spec)
            log('info', `${chName}_* tools registered`)
        } catch (e) {
            log('error', `${chName} tool registration failed:`, (e as Error).message)
        }

        try {
            const channelEntries = (config.channels || {}) as Record<string, ChannelEntryConfig | undefined>
            const entryCfg = channelEntries[chName] || {}
            bridge.promptSection(`${chName}-channel`,
                buildPromptSection(desc, {
                    extraLines: entryCfg.promptExtraLines,
                    taskPolicy: entryCfg.promptTaskPolicy,
                    scoring: scoring.enabled,
                }))
        } catch (e) {
            log('error', `${chName} prompt section failed:`, (e as Error).message)
        }
    }

    // ---- authorization (manual-mode gate + optional harness bridge) ---------
    type AgentLike = { id?: string; session?: { header?: { cwd?: string } } } | null | undefined
    const cwdOfAgent = (agent: AgentLike): string => {
        try {
            const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
            if (cwd) return cwd
        } catch { /* best effort */ }
        return bridge.cwdOf()
    }
    const channelOfAgent = (agent: AgentLike): string =>
        (agent && agent.id ? origin.get(agent.id)?.channel : undefined) || adapters.keys().next().value || 'feishu'

    /**
     * The chat an agent is currently serving: the channel-originated message
     * that woke it first (exact), then the project's p2p / active chat markers.
     * Empty when nothing is known — callers must fail closed on that.
     */
    const approvalChatIdOf = (agent: AgentLike): string => {
        const channel = channelOfAgent(agent)
        const fromOrigin = agent && agent.id ? origin.get(agent.id)?.chatId : undefined
        if (fromOrigin) return fromOrigin
        try {
            const paths = statePaths(channel, cwdOfAgent(agent))
            return (readFileSafe(paths.p2pChat) || readFileSafe(paths.activeChat)).trim()
        } catch {
            return ''
        }
    }

    // dsh 0.2.2: the host announces model-catalog reloads; drop our guard cache so a
    // model added/removed in settings.yaml takes effect without waiting for the TTL.
    // Service verdicts are dropped too: a verdict cached against the PREVIOUS
    // catalog must not override the refreshed one (they are re-verified below).
    harness.on?.('llm/models-updated', () => {
        clearModelCatalogCache()
        clearServiceVerdicts()
        refreshServiceVerdicts()
        log('info', 'model catalog cache cleared (llm/models-updated)')
    })

    setupAuthorization(bridge, {
        log: config.log || log,
        readMode: (agent) => {
            const t = readFileSafe(statePaths(channelOfAgent(agent), cwdOfAgent(agent)).modeFile)
            return t === 'auto' || t === 'manual' ? t : cfg.permission.mode
        },
        readAllowlist: (agent) =>
            readFileSafe(statePaths(channelOfAgent(agent), cwdOfAgent(agent)).allowlist)
                .split('\n').map((s) => s.trim()).filter(Boolean),
        addAllowlist: (agent, cmd) => {
            const f = statePaths(channelOfAgent(agent), cwdOfAgent(agent)).allowlist
            try {
                fs.appendFileSync(f, cmd + '\n')
                return true
            } catch {
                return false
            }
        },
        isOriginated: (agent) => {
            if (!agent || !agent.id) return false
            const m = origin.get(agent.id)
            return !!m && Date.now() - m.at < cfg.permission.activeWindowMs
        },
        /**
         * Can the agent's originating chat authorise at all? This is the
         * fail-closed gate of the approval bridge: a configured restriction plus
         * an unknown chat, or a chat outside the list, never reaches a card.
         */
        authorizationOf: (agent) => {
            const channel = channelOfAgent(agent)
            const chatId = approvalChatIdOf(agent)
            const auth = authorizationFor(channel, chatId)
            if (!auth.authorized) {
                (config.log || log)(
                    'warn',
                    `authorization: approval refused — chat is not authorized (${channel}${chatId ? `/${chatId}` : ', no chat recorded'})`
                )
            }
            return auth.authorized
        },
        onRefused: (agent, reason, subject) => {
            // The bridge refuses BEFORE any card, so no askViaChannel ledger row
            // exists; write one here to keep the IM audit trail complete.
            const channel = channelOfAgent(agent)
            try {
                const paths = statePaths(channel, cwdOfAgent(agent))
                fs.appendFileSync(paths.approvalLedger, JSON.stringify({
                    at: Date.now(),
                    chatId: approvalChatIdOf(agent),
                    decision: reason,
                    ...(subject === undefined ? {} : { toolName: subject }),
                    nonce: '',
                }) + '\n')
            } catch (e) {
                (config.log || log)('error', 'approval ledger write failed:', (e as Error).message)
            }
        },
        askCard: async (agent, cmd, signal, subject) => {
            const channel = channelOfAgent(agent)
            const adapter = adapters.get(channel)
            if (!adapter) return null
            const paths = statePaths(channel, cwdOfAgent(agent))
            const chatId = approvalChatIdOf(agent)
            // The approver list is PROJECT-local (no global fallback): a decision
            // that lands in the wrong chat is a decision about the wrong project.
            const approvers = cfg.permission.requireApproverList
                ? readFileSafe(paths.approvers)
                      .split('\n')
                      .map((s) => s.trim())
                      .filter(Boolean)
                : []
            return askViaChannel({
                chatId,
                log: config.log || log,
                label: adapter.label,
                ...(subject === undefined ? {} : { subject }),
                answerTimeoutMs: cfg.permission.answerTimeoutMs,
                approvers,
                requireTokenClick: cfg.permission.requireTokenClick,
                /**
                 * Authorization boundary, checked BEFORE any card: a chat
                 * outside the configured list (or an unknown chat while a
                 * restriction is active) gets a ledger row instead of a card.
                 * An empty id is only authorized when nothing is restricted.
                 */
                authorize: (id) => authorizationFor(channel, id).authorized,
                respond: async (text) => {
                    if (chatId) await hub.sendText(channel, chatId, text)
                },
                onDecision: (entry) => {
                    // Every decision (and every refusal) is a row: the IM half of
                    // the audit trail. A failure here must not change the decision.
                    try {
                        fs.appendFileSync(paths.approvalLedger, JSON.stringify(entry) + '\n')
                    } catch (e) {
                        (config.log || log)('error', 'approval ledger write failed:', (e as Error).message)
                    }
                },
                ...(adapter.sendFile
                    ? {
                          sendFile: async (file: { path: string }) => {
                              // Artifacts are workspace-relative in the suite's
                              // context block, but the block is payload data (a
                              // model can influence it): resolve it and prove it
                              // stays inside the project before shipping the file.
                              const contained = resolveContainedPath(cwdOfAgent(agent), file.path)
                              if (!contained) {
                                  (config.log || log)(
                                      'warn',
                                      `approval artifact outside the project rejected: ${file.path}`
                                  )
                                  return { ok: false, error: 'artifact outside the project workspace' }
                              }
                              return hub.sendFile(channel, chatId ?? '', { path: contained })
                          },
                          sendArtifacts: cfg.permission.sendApprovalArtifacts,
                      }
                    : {}),
                sendCard: (id, title, body, buttons) => hub.sendCard(channel, id, { title, body, buttons }),
                waitReply: async (id, t, sig) => {
                    const r = await hub.waitReply(channel, id, t, sig)
                    if (!r.ok || r.timedOut) return null
                    return {
                        channel,
                        chatId: id,
                        chatType: r.chatType ?? 'unknown',
                        text: r.text,
                        isCardAction: r.isCardAction,
                        senderId: r.senderId,
                        ...(r.senderOpenId === undefined ? {} : { senderOpenId: r.senderOpenId }),
                        ...(r.senderUserId === undefined ? {} : { senderUserId: r.senderUserId }),
                        messageId: r.messageId,
                    }
                },
            }, cmd, signal)
        },
    }, { bridgeHarnessApproval: cfg.permission.bridgeHarnessApproval })

    // ---- teardown -----------------------------------------------------------
    let tornDown = false
    /**
     * Signal handlers registered by THIS apply, so teardown can remove them.
     * dsh 0.1.7 ships `dsh-hmr`: a plugin may be unloaded and re-applied in the
     * same process. Without removal every reload would leak a pair of handlers
     * (Node's max-listener warning) that keep an orphaned hub/lease alive and
     * fire a second teardown on Ctrl-C.
     */
    const signalHandlers: Array<[NodeJS.Signals, () => void]> = []
    const teardown = () => {
        if (tornDown) return
        tornDown = true
        for (const [sig, handler] of signalHandlers) {
            try { process.removeListener(sig, handler) } catch { /* best effort */ }
        }
        signalHandlers.length = 0
        api.dispose()
        hub.teardown()
        for (const lease of leases.values()) lease.dispose() // stop heartbeats + release
        bridge.dispose() // restore any transient model overrides + stop pollers
        log('info', `${name} torn down`)
    }
    bridge.onDispose(teardown)
    if (typeof process !== 'undefined' && typeof process.on === 'function') {
        for (const sig of ['SIGINT', 'SIGTERM'] as const) {
            const handler = () => teardown()
            try {
                process.once(sig, handler)
                signalHandlers.push([sig, handler])
            } catch { /* best effort */ }
        }
    }

    // ---- leases: created for every channel, engaged on connect -------------
    if (leaseEnabled) {
        for (const chName of adapters.keys()) {
            const lease = new ChannelLease({
                channel: chName,
                accountKey: accountKeyOf(chName),
                role: instanceRole,
                // Leases live WITH the project (credentials and state are project-level):
                // two projects must never block each other; same-project windows still do.
                dir: config.lease?.dir ? expandHome(config.lease.dir) : chatStateDir(bridge.cwdOf()),
                ttlMs: config.lease?.ttlMs,
                heartbeatMs: config.lease?.heartbeatMs,
                log: config.log,
            })
            lease.onLost(() => {
                // another instance took the channel over: stop serving it here,
                // keep wanting it (desired) so we take it back when they go away
                log('warn', `lease lost on ${chName}; disconnecting this instance's listener`)
                void hub.disconnect(chName).catch(() => { /* best effort */ })
            })
            lease.onAcquired(() => {
                // the other instance released (or went stale): take the channel back
                if (!desired.has(chName)) return
                log('info', `lease re-acquired on ${chName}; reconnecting this instance's listener`)
                void connectChannel(chName).catch(() => { /* best effort */ })
            })
            leases.set(chName, lease)
        }
        artifacts.leases = leases
        log('info', `channel lease enabled (role=${instanceRole}, takeover=${instanceRole === 'interactive' ? 'preempts service' : 'waits for free'})`)
    }

    // ---- connection policy: opt-in by default ------------------------------
    for (const [chName, chCfg] of Object.entries(config.channels || {})) {
        if (chCfg?.role === 'listener') {
            log('info', `role=listener: connecting channel ${chName} at startup (deployment decision)`)
            void connectChannel(chName).then((s) => {
                if (!s.ok) log('error', `${chName} startup connect failed:`, s.error || '')
            })
        } else {
            log('info', `${chName} role=${chCfg?.role || 'off'}: 默认不连; 仅当用户明确要求时才连接 (${chName}_listener start)`)
        }
    }

    // ---- service export -----------------------------------------------------
    const layer: DshChatLayer = {
        name,
        api,
        hub,
        bridge,
        adapters,
        leases,
        config: cfg,
        scoring,
        connect: (channel) => connectChannel(channel),
        disconnect: (channel) => disconnectChannel(channel),
        status: (channel) => hub.status(channel),
        authState,
        teardown,
    }
    log('info', 'registering service export (chatInteraction)…')
    if (typeof harness.provide === 'function') {
        harness.provide('chatInteraction', layer) // no third arg: it is cordis' check predicate
    } else {
        try { (ctx as unknown as Record<string, unknown>).chatInteraction = layer } catch { /* best effort */ }
    }

    log('info', `${name} ready`)
    return layer
}

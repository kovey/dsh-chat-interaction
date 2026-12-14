/**
 * The harness bridge — the DSH-facing half of the interaction layer.
 *
 * This package IS a dsh plugin, so the bridge uses the official runtime APIs
 * directly, exactly like dsh-feishu does:
 *
 *  - `createUserMessage` from @deepseek-ai/dsh-llm   (message with id/role,
 *    frozen before publication)
 *  - `defineTool` from @deepseek-ai/dsh-tools        (schema-spec → compiled
 *    registry-ready definition)
 *  - `installModelSelection` via model-selection.ts   (official scored-turn
 *    model switching seam)
 *  - `agent.followup(UserMessage)`                   (dsh-agent runtime types)
 *  - `ctx.tools.register / ctx.systemPrompt.section / ctx.provide / ctx.on`
 *    (cordis v4 extension points, wrapped by the structural `HarnessContext`
 *    below)
 *
 * The plugin entry re-exports this module (`dsh-chat-interaction/plugin`).
 * @module dsh-chat-interaction/harness
 */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Model } from '@deepseek-ai/dsh-agent'
import * as cordisRuntime from '@deepseek-ai/cordis'
import { dshHome } from './state.js'
import { log as defaultLog } from './log.js'
import type { LogFn } from './log.js'
import { ModelSelectionManager } from './model-selection.js'
import type { ModelSelectionManagerOptions, ModelOverride } from './model-selection.js'
import { hasSyncSessionEvents, readSessionEvents, readSessionEventsAsync } from './session-events.js'
import type { SessionEventsSource } from './session-events.js'
import type { FollowupContext, InboundMessage } from './types.js'
import { formatInbound } from './prompt.js'
import type { ChannelDescriptor } from './types.js'
import type { ToolSpec } from './tools.js'

/**
 * The cordis `Context` class, used only for its brand check (`Context.is`).
 * Guarded so a missing/odd cordis build cannot break module load.
 */
const ContextRef: { is?: (v: unknown) => boolean } = (() => {
    try {
        const mod = cordisRuntime as unknown as { Context?: { is?: (v: unknown) => boolean } }
        return (mod && mod.Context) || {}
    } catch {
        return {}
    }
})()

// ---------------------------------------------------------------------------
// structural harness surface (the slice of the real ctx / Agent we use)
// ---------------------------------------------------------------------------

/**
 * The agent slice the bridge uses. Structurally matches the real
 * `Agent` from @deepseek-ai/dsh-agent (runtime-types.d.ts): `ctx` is the
 * REAL cordis Context — the official installModelSelection seam needs it.
 * `session` carries the official 0.1.5+ event accessors (snapshotEvents /
 * eventAt) with the legacy `events` array kept for older hosts.
 */
export interface HarnessAgent {
    id: string
    followup(message: unknown): unknown
    /** Agent-scoped context (official model-selection notice install target). */
    ctx?: Context
    session?: SessionEventsSource
    /** Agent-owned model seam (dsh 0.2.2+): `current()` / `select()`. */
    model?: Model
    /** Live route options — the fallback/default when the model seam is absent. */
    options?: { provider?: string; model?: string; reasoningEffort?: string }
}

/**
 * The context slice the bridge needs — the verified cordis v4 extension
 * points of a real harness ctx (ctx.agents.roots(), ctx.tools.register(),
 * ctx.systemPrompt.section(), ctx.effect(), ctx.on(), ctx.provide()).
 *
 * A REAL cordis context does not have this shape (its services hang off the
 * context: `ctx.agents.roots()`, `ctx.tools.register()`, ...). `apply()`
 * accepts either form and adapts a real context with `harnessFromCordis()`.
 */
export interface HarnessContext {
    /** List root agents. */
    roots(): HarnessAgent[]
    /** Register one compiled tool. */
    registerTool(tool: unknown): void
    /** Add a system-prompt section. */
    promptSection(spec: { name: string; order?: number; text: string }): void
    /** Register a teardown cleanup. */
    onDispose(cleanup: () => void): void
    /** Optional waterfall events (tools/pre-execute, approval/request). */
    on?(event: string, listener: (...args: any[]) => unknown): void
    /** Optional service export. */
    provide?(key: string, value: unknown): void
}

/**
 * True when the value already implements the flat HarnessContext contract
 * (tests / custom hosts). CORDIS contexts answer false *without* being probed
 * for flat members: a host context is a proxy whose unknown-property access
 * may throw (scope/trace interceptors), so probing `ctx.roots` on it is not
 * safe. `Context.is()` uses a global-symbol brand and never triggers a get.
 *
 * Every access below is additionally guarded, because an exotic context
 * implementation must never take the host process down.
 */
export function isHarnessContext(ctx: unknown): ctx is HarnessContext {
    if (!ctx || typeof ctx !== 'object') return false
    try {
        if (typeof ContextRef.is === 'function' && ContextRef.is(ctx)) {
            return false // real cordis context → adapt instead
        }
    } catch { /* fall through to structural probing */ }
    try {
        const c = ctx as HarnessContext
        return typeof c.roots === 'function' && typeof c.registerTool === 'function'
    } catch {
        return false
    }
}

/**
 * Structural slice of a real cordis context (its host services). Member
 * signatures are intentionally loose: a real `Context` uses generic overloads
 * (`on<K extends keyof Events>`) that would not satisfy a stricter shape, and
 * hosts call `apply()` from plain JS anyway.
 */
export interface CordisContextLike {
    /**
     * cordis service lookup (`ctx.get(name)`). Used for services whose
     * optional members are not part of the flat slice above — currently the
     * `agents` service's `currentInitiator()` (the agent of the current turn).
     * Optional: tests / custom hosts may not provide it.
     */
    get?: (name: string) => unknown
    /**
     * dsh-agent's agent registry. dsh 0.2.2-rc.2 renamed `roots()` to `list()`
     * (all live agents, registration order); both shapes are accepted so the
     * plugin keeps working across the rc.1 → rc.2 boundary.
     */
    agents?: { list?: (...args: any[]) => any; roots?: (...args: any[]) => any }
    tools?: { register?: (...args: any[]) => any }
    systemPrompt?: { section?: (...args: any[]) => any }
    /** cordis v4 fiber teardown. */
    effect?: (...args: any[]) => any
    /** Event bus (waterfall listeners). */
    on?: (...args: any[]) => any
    /** Service export. */
    provide?: (...args: any[]) => any
}

/**
 * Adapt a REAL cordis context (as handed to a plugin's `apply`) into the flat
 * `HarnessContext` the bridge uses:
 *
 *   ctx.agents.roots()        → roots()
 *   ctx.tools.register()      → registerTool()
 *   ctx.systemPrompt.section()→ promptSection()
 *   ctx.effect(() => ...)     → onDispose()   (cordis v4; `ctx.on('dispose')`
 *                                              is the v3 API and never fires)
 *   ctx.on / ctx.provide      → on / provide
 *
 * Every accessor is optional-guarded: a partially available host degrades to a
 * no-op for that surface instead of throwing during plugin startup.
 */
export function harnessFromCordis(ctx: CordisContextLike | null | undefined): HarnessContext {
    // Every host-service access is individually guarded: a host context with
    // exotic interceptors degrades to a no-op surface instead of throwing
    // during plugin startup (a plugin must never break the session).
    const safely = <T>(fn: () => T, fallback: T): T => {
        try {
            return fn()
        } catch {
            return fallback
        }
    }
    return {
        roots: () => safely(() => {
            const agents = ctx?.agents
            // dsh 0.2.2-rc.2: `roots()` was replaced by `list()` (all live agents
            // in registration order — the startup agent is first). Older hosts
            // still expose `roots()`, so both are accepted.
            const listed = typeof agents?.list === 'function' ? agents.list() : undefined
            const roots = Array.isArray(listed) ? listed : agents?.roots?.()
            return Array.isArray(roots) ? (roots as HarnessAgent[]) : []
        }, [] as HarnessAgent[]),
        registerTool: (tool: unknown) => {
            safely(() => ctx?.tools?.register?.(tool), undefined)
        },
        promptSection: (spec) => {
            safely(() => ctx?.systemPrompt?.section?.(spec), undefined)
        },
        onDispose: (cleanup: () => void) => {
            safely(() => {
                if (typeof ctx?.effect === 'function') {
                    ctx.effect(() => cleanup, 'dsh-chat-interaction teardown')
                    return
                }
                // cordis v3 fallback / plain-object test contexts.
                if (typeof ctx?.on === 'function') ctx.on('dispose', cleanup)
            }, undefined)
        },
        on: (event: string, listener: (...args: any[]) => unknown) => {
            safely(() => ctx?.on?.(event, listener), undefined)
        },
        /**
         * Export a service. cordis signature: provide(name, value, check?) — the
         * third argument is an availability PREDICATE, not an override flag.
         * Passing a boolean there makes _checkImpl throw internally, the service
         * is deleted from every consumer's store, and `ctx.inject([name], cb)`
         * never fires (while `ctx.get(name)` still works — a get() probe cannot
         * see it). Therefore: never pass a third argument, and do not swallow the
         * failure — dependents would wait forever.
         */
        provide: (key: string, value: unknown) => {
            let target: ((k: string, v: unknown) => void) | undefined
            try {
                target = (ctx as { provide?: (k: string, v: unknown) => void } | null | undefined)?.provide
            } catch {
                return // hostile interceptor: even reading the property throws
            }
            if (typeof target !== 'function') return // older host without provide: keep going
            try {
                target.call(ctx, key, value)
            } catch (e) {
                // Loud but contained: dependents wait forever, yet throwing here
                // would fail the whole apply (no channel at all). Crash-proof wins.
                defaultLog('error', `provide("${key}") failed:`, (e as Error).message)
            }
        },
    }
}

export interface DshBridgeOptions {
    log?: LogFn
    /** State file of the active session (e.g. dsh-nvim-tui-state.json). */
    activeSessionFile?: string
    /** Annotate scored turns with 消息评分 lines (default true). */
    annotateScore?: boolean
    /** Model-override manager options (scored-turn routing). */
    modelSelection?: ModelSelectionManagerOptions
}

// ---------------------------------------------------------------------------
// the bridge
// ---------------------------------------------------------------------------

export class DshBridge {
    readonly ctx: HarnessContext
    readonly log: LogFn
    /** Transient model overrides for scored turns (official seam inside). */
    readonly models: ModelSelectionManager
    private readonly activeSessionFile: string
    private readonly annotateScore: boolean

    constructor(ctx: HarnessContext, opts: DshBridgeOptions = {}) {
        this.ctx = ctx
        this.log = opts.log || defaultLog
        this.activeSessionFile = opts.activeSessionFile
            ? path.resolve(opts.activeSessionFile)
            : path.join(dshHome(), 'dsh-nvim-tui-state.json')
        this.annotateScore = opts.annotateScore !== false
        this.models = new ModelSelectionManager({
            log: this.log,
            ...(opts.modelSelection || {}),
        })
    }

    roots(): HarnessAgent[] {
        try { return this.ctx.roots() } catch { return [] }
    }

    /**
     * The currently-active session (dsh-nvim-tui writes its state file on
     * every switch): used to route remote wakeups to the session the user is
     * looking at, instead of blindly taking roots()[0] (the oldest restored
     * session — which used to steal background tasks).
     */
    activeSessionIdOf(): string | undefined {
        try {
            const raw = fs.readFileSync(this.activeSessionFile, 'utf8')
            const j = JSON.parse(raw) as { sessionId?: string }
            if (j && typeof j.sessionId === 'string' && j.sessionId) return j.sessionId
        } catch { /* file absent */ }
        return undefined
    }

    pickRootAgent(): HarnessAgent | undefined {
        const roots = this.roots()
        if (roots.length === 0) return undefined
        const activeId = this.activeSessionIdOf()
        if (activeId !== undefined) {
            const hit = roots.find((a) => a.session && a.session.id === activeId)
            if (hit) return hit
        }
        // fallback: newest registered root (registration order, last = newest)
        return roots[roots.length - 1] ?? roots[0]
    }

    /** Project cwd of the active root agent's session, else process.cwd(). */
    cwdOf(): string {
        try {
            const agent = this.pickRootAgent()
            const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
            if (cwd) return cwd
        } catch { /* best effort */ }
        return process.cwd()
    }

    /** Official user-message construction (id + frozen, dsh-llm). */
    buildUserMessage(text: string): unknown {
        return createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
        })
    }

    /** Official tool compilation (schema-spec → registry-ready, dsh-tools). */
    registerTool(spec: ToolSpec): void {
        // ToolSpec is our loose schema-spec dialect (emitted by the tool
        // factory); defineTool compiles and validates it into the official
        // registry-ready definition.
        const compile = defineTool as (options: unknown) => unknown
        this.ctx.registerTool(compile(spec))
    }

    promptSection(name: string, text: string, order = 900): void {
        try { this.ctx.promptSection({ name, order, text }) } catch (e) {
            this.log('error', 'promptSection failed:', (e as Error).message)
        }
    }

    onDispose(cleanup: () => void): void {
        try { this.ctx.onDispose(cleanup) } catch (e) {
            this.log('warn', 'onDispose registration failed:', (e as Error).message)
        }
    }

    on(event: string, listener: (...args: any[]) => unknown): void {
        if (typeof this.ctx.on === 'function') {
            try { this.ctx.on(event, listener) } catch (e) {
                this.log('warn', `on(${event}) failed:`, (e as Error).message)
            }
        }
    }

    provide(key: string, value: unknown): void {
        let target: ((k: string, v: unknown) => void) | undefined
        try {
            target = (this.ctx as { provide?: (k: string, v: unknown) => void } | null | undefined)?.provide
        } catch {
            return // hostile interceptor: even reading the property throws
        }
        if (typeof target !== 'function') return
        try {
            // See the object-literal implementation above: never pass the third
            // (check) argument — a boolean there silently breaks ctx.inject.
            ;(this.ctx as { provide: (k: string, v: unknown) => void }).provide(key, value)
        } catch (e) {
            this.log('error', `provide("${key}") failed:`, (e as Error).message)
        }
    }

    /**
     * Deliver one inbound message to the agent as an ordinary user turn.
     * When `ctx.score` carries a model, a transient model override is applied
     * through the official installModelSelection seam (restored when the turn
     * ends). Returns whether the followup was delivered (retry arm signal).
     */
    followup(desc: ChannelDescriptor, msg: InboundMessage, ctx?: FollowupContext): boolean {
        let agent: HarnessAgent | undefined
        try {
            agent = this.pickRootAgent()
        } catch {
            agent = undefined
        }
        if (!agent) {
            this.log('warn', 'no root agent to wake; message parked in spool:', msg.messageId || '')
            return false
        }
        try {
            // Scored-turn model routing: apply (or clear) the transient override.
            // The official runtime injects provider/effort only when defined,
            // so a model-only override keeps the agent's default route.
            const score = ctx && ctx.score
            const selection: ModelOverride | null = score && score.model
                ? {
                    ...(score.provider !== undefined ? { provider: score.provider } : {}),
                    model: score.model,
                    ...(score.reasoningEffort !== undefined ? { reasoningEffort: score.reasoningEffort } : {}),
                }
                : null
            try {
                this.models.override(agent, selection)
                if (selection) {
                    this.log('info', `model override for ${agent.id}: ${selection.provider ? selection.provider + '/' : ''}${selection.model} (score=${score!.score.toFixed(2)})`)
                }
            } catch (e) {
                this.log('warn', 'model override failed; continuing with host model:', (e as Error).message)
            }

            const userMsg = this.buildUserMessage(formatInbound(
                desc,
                msg,
                ctx && ctx.note,
                this.annotateScore ? score : undefined
            ))
            agent.followup(userMsg)
            this.log('info', 'followup delivered:', msg.messageId || '', 'agent=' + agent.id)
            return true
        } catch (e) {
            this.log('error', 'followup failed:', (e as Error).message)
            return false
        }
    }

    /** Release transient model overrides, their pollers, and the installed refs. */
    dispose(): void {
        try { this.models.dispose() } catch (e) {
            this.log('warn', 'model selection dispose failed:', (e as Error).message)
        }
    }

    /**
     * Retry-guard outcome instrumentation, split into two idempotent parts:
     *
     *  - `baseline()`: fix the scan baseline to the current end of the
     *    session log. Called at arm time (and only then) — events already
     *    present are never classified, and concurrent cycles cannot steal
     *    each other's outcomes.
     *  - `probe()`: classify the newest turn/end appended AFTER the baseline.
     *    Self-establishes the baseline on first use (direct callers). ASYNC:
     *    dsh 0.3 reads the session log through the async `readEvents()`
     *    accessor (`snapshotEvents()` is deprecated).
     *
     * The arm-time baseline stays SYNCHRONOUS on purpose: it must be fixed
     * before any probe can classify. On a host that only offers the async
     * accessor the baseline is fixed on the first probe read instead (that
     * first snapshot is pre-existing and therefore never classified).
     *
     * The `turn/end` envelope and the `reason.kind === 'error'` +
     * `reason.error.code` shape are unchanged in 0.3.0-rc.1, so the
     * retryable-code classification carries over.
     */
    createOutcomeProbe(retryableCodes: readonly string[]): {
        probe: () => Promise<import('./retry.js').RetryObservation | null>
        baseline: () => void
    } {
        let lastSeq = -1
        let established = false
        /** Only-async hosts: the baseline is fixed by the first async read. */
        let pendingBaseline = false
        const sessionOf = (): HarnessAgent['session'] => {
            try {
                return this.pickRootAgent()?.session
            } catch {
                return undefined
            }
        }
        const baseline = (): void => {
            if (established) return
            established = true
            const session = sessionOf()
            if (!hasSyncSessionEvents(session)) {
                // dsh 0.3+ hosts may expose only readEvents(); the first async
                // read provides the baseline snapshot.
                pendingBaseline = typeof session?.readEvents === 'function'
                return
            }
            const events = readSessionEvents(session)
            if (events.length) lastSeq = events[events.length - 1].seq ?? 0
        }
        const probe = async (): Promise<import('./retry.js').RetryObservation | null> => {
            if (!established) baseline()
            const events = await readSessionEventsAsync(sessionOf())
            if (pendingBaseline) {
                // Whatever already existed when the cycle was armed is the
                // baseline — never classified as this cycle's outcome.
                pendingBaseline = false
                if (events.length) lastSeq = events[events.length - 1].seq ?? 0
                return null
            }
            if (events.length === 0) return null
            let outcome: import('./retry.js').RetryObservation | null = null
            for (let i = events.length - 1; i >= 0; i--) {
                const ev = events[i]
                if (typeof ev.seq !== 'number' || ev.seq <= lastSeq) break
                if (ev.type === 'turn/end') {
                    const reason = ((ev.data as { reason?: { kind?: string; error?: { code?: string } } }) || {}).reason || {}
                    if (reason.kind === 'error') {
                        const code = (reason.error && reason.error.code) || ''
                        // dsh 0.2.2-rc.2: LlmFailure.providerRetryAfterMs — the
                        // provider's own wait before the next attempt (rate limits).
                        const after = (reason.error as { providerRetryAfterMs?: unknown } | undefined)?.providerRetryAfterMs
                        const retryAfterMs = typeof after === 'number' && Number.isFinite(after) && after > 0 ? after : undefined
                        outcome = retryableCodes.includes(code)
                            ? { kind: 'retryable-error', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
                            : { kind: 'settled' }
                    } else {
                        outcome = { kind: 'settled' }
                    }
                    break
                }
            }
            const latest = events[events.length - 1].seq
            if (typeof latest === 'number') lastSeq = latest
            return outcome
        }
        return { probe, baseline }
    }
}

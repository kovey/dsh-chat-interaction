/**
 * Scored-turn model routing — built on the OFFICIAL harness seam.
 *
 * dsh 0.2.2 moved the selection from a caller-owned `ModelSelectionRef` to the
 * agent itself: `agent.model` implements `Model` (`current()` / `select()`), and
 * `installModelSelection(agentCtx)` only installs the pre-step switch-notice
 * listener. So this module:
 *
 *  - resolves the agent-owned handle (`agent.model`) and installs the official
 *    notice listener once per agent context;
 *  - applies an override by `model.select({ provider, model, reasoningEffort })`
 *    (the selection must be COMPLETE — provider+model; missing pieces come from
 *    the agent's live options / current selection);
 *  - restores the agent's default route (its live options) when the scored turn
 *    ends, with an idle safety timer;
 *  - keeps every decision local: agents without the seam (old hosts) only log.
 *
 * What this module adds on top of the official API is the *policy* (which model
 * for which scored message, and when to restore), not the mechanism.
 * @module dsh-chat-interaction/model-selection
 */
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Model, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { HarnessAgent } from './harness.js'
import { hasSessionEvents, hasSyncSessionEvents, readSessionEvents, readSessionEventsAsync } from './session-events.js'
import type { LogFn } from './log.js'
import { log as defaultLog } from './log.js'

export type { Model, ModelSelection }

/**
 * Our convenience override shape: provider/reasoningEffort stay optional so a
 * model-only override keeps the agent's current route and effort.
 */
export interface ModelOverride {
    provider?: string
    model?: string
    reasoningEffort?: string
}

/** The efforts the official model catalog accepts. */
const EFFORTS = new Set(['off', 'low', 'high', 'max'])

export interface ModelSelectionManagerOptions {
    log?: LogFn
    /** Poll interval watching for turn end (override restore). */
    restorePollMs?: number
    /** Stop watching after this many polls without new events (safety). */
    maxIdlePolls?: number
    /** Disable the turn-end restore entirely (deployment choice). */
    restoreOnTurnEnd?: boolean
}

export class ModelSelectionManager {
    readonly log: LogFn
    private readonly restorePollMs: number
    private readonly maxIdlePolls: number
    private readonly restoreOnTurnEnd: boolean

    /** Agent-owned model seam, resolved per agent id. */
    private readonly models = new Map<string, Model>()
    /** The agent objects, kept so `restoreAll()` can read their default route. */
    private readonly agents = new Map<string, HarnessAgent>()
    /** Agents whose next step currently carries our override. */
    private readonly armed = new Set<string>()
    /** Official pre-step switch-notice listeners (one per agent context). */
    private readonly disposers = new Map<string, () => void>()
    private readonly pollers = new Map<string, NodeJS.Timeout>()
    private readonly lastSeq = new Map<string, number>()
    private readonly idlePolls = new Map<string, number>()
    /** True once the restore poller knows which events pre-date the override. */
    private readonly baselineReady = new Map<string, boolean>()
    /** Agents with an async poll tick in flight (re-entrancy guard). */
    private readonly polling = new Set<string>()
    /** True while the poller waits for the scored turn to actually START. */
    private readonly awaitingTurnStart = new Map<string, boolean>()
    /** Warn once per agent about a host without the model seam. */
    private readonly warned = new Set<string>()

    constructor(opts: ModelSelectionManagerOptions = {}) {
        this.log = opts.log || defaultLog
        this.restorePollMs = opts.restorePollMs ?? 2000
        this.maxIdlePolls = opts.maxIdlePolls ?? 60
        this.restoreOnTurnEnd = opts.restoreOnTurnEnd !== false
    }

    /** The agent's own default route (its live options), or null. */
    private defaultOf(agent: HarnessAgent): ModelSelection | null {
        const opts = agent.options
        if (!opts?.provider || !opts?.model) return null
        const effort = typeof opts.reasoningEffort === 'string' && EFFORTS.has(opts.reasoningEffort)
            ? (opts.reasoningEffort as ModelSelection['reasoningEffort'])
            : undefined
        return { provider: opts.provider, model: opts.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    }

    /**
     * Resolve the agent-owned model seam (idempotent per agent). Also installs
     * the official pre-step switch-notice listener on the agent context.
     * @returns the handle, or undefined when the host predates dsh 0.2.2.
     */
    private handle(agent: HarnessAgent): Model | undefined {
        this.agents.set(agent.id, agent)
        const model = agent.model
        if (!model || typeof model.select !== 'function') {
            if (!this.warned.has(agent.id)) {
                this.warned.add(agent.id)
                this.log('warn', `agent ${agent.id} has no model seam (host < dsh 0.2.2?); scored routing stays policy-only`)
            }
            return undefined
        }
        this.models.set(agent.id, model)

        const ctx = agent.ctx as Context | undefined
        if (ctx && !this.disposers.has(agent.id)) {
            try {
                const disposer = installModelSelection(ctx)
                this.disposers.set(agent.id, disposer)
                this.log('info', `model-selection notice installed for agent ${agent.id} (official installModelSelection)`)
            } catch (e) {
                this.log('warn', 'installModelSelection failed:', (e as Error).message)
            }
        }
        return model
    }

    /** Select a complete route (`null` = restore the agent's own default). */
    private select(agent: HarnessAgent, selection: ModelSelection | null): boolean {
        const model = this.handle(agent)
        if (!model) return false
        const target = selection ?? this.defaultOf(agent)
        if (!target) {
            this.log('warn', `cannot restore the default model for agent ${agent.id}: its options name no provider/model`)
            return false
        }
        try {
            model.select(target)
            return true
        } catch (e) {
            this.log('warn', `model.select failed for agent ${agent.id}:`, (e as Error).message)
            return false
        }
    }

    /**
     * Apply an override for the agent's next step, or null to restore the default.
     * When `restoreOnTurnEnd`, a poller watches the session log: it first waits
     * for the scored turn to START (`turn/start`), then restores the default when
     * that turn ENDS (`turn/end`). Waiting for the start matters when the scored
     * followup is queued behind another running turn.
     */
    override(agent: HarnessAgent, selection: ModelOverride | null): void {
        this.stopPoller(agent.id)
        if (selection === null) {
            this.armed.delete(agent.id)
            this.select(agent, null)
            return
        }

        const model = this.handle(agent)
        if (!model) return
        const current = model.current()
        const provider = selection.provider ?? current?.provider ?? agent.options?.provider
        const modelId = selection.model ?? current?.model ?? agent.options?.model
        if (!provider || !modelId) {
            this.log('warn', `override for agent ${agent.id} names no provider/model; ignored`)
            return
        }
        const effort = typeof selection.reasoningEffort === 'string' && EFFORTS.has(selection.reasoningEffort)
            ? (selection.reasoningEffort as ModelSelection['reasoningEffort'])
            : undefined
        if (!this.select(agent, { provider, model: modelId, ...(effort === undefined ? {} : { reasoningEffort: effort }) })) return

        this.armed.add(agent.id)
        if (!this.restoreOnTurnEnd || !hasSessionEvents(agent.session)) return
        // dsh 0.3+: the session log is read through the ASYNC readEvents()
        // accessor (`snapshotEvents()` is deprecated); legacy hosts keep the
        // synchronous snapshotEvents/events read — see session-events.ts.
        const session = agent.session
        this.idlePolls.set(agent.id, 0)
        this.awaitingTurnStart.set(agent.id, true)
        if (hasSyncSessionEvents(session)) {
            const events = readSessionEvents(session)
            this.lastSeq.set(agent.id, events.length ? events[events.length - 1].seq ?? 0 : -1)
            this.baselineReady.set(agent.id, true)
        } else {
            // Only the async accessor exists: fix the baseline on the first
            // async read (immediately below, not one poll interval later).
            this.lastSeq.set(agent.id, -1)
            this.baselineReady.set(agent.id, false)
            void this.baselineAsync(agent)
        }
        const timer = setInterval(() => {
            // Async now (readEvents); `pollTurnEnd` guards against overlap.
            void this.pollTurnEnd(agent)
        }, this.restorePollMs)
        if (typeof timer.unref === 'function') timer.unref()
        this.pollers.set(agent.id, timer)
    }

    /**
     * Establish the baseline from the async accessor. Whatever is already in
     * the log when the override is applied is never classified as "the scored
     * turn ended" (same contract as the synchronous arm-time baseline).
     */
    private async baselineAsync(agent: HarnessAgent): Promise<void> {
        try {
            const events = await readSessionEventsAsync(agent.session)
            if (!this.armed.has(agent.id) || this.baselineReady.get(agent.id)) return
            this.baselineReady.set(agent.id, true)
            this.lastSeq.set(agent.id, events.length ? events[events.length - 1].seq ?? -1 : -1)
        } catch { /* best effort */ }
    }

    /**
     * One restore-poll tick. Async because dsh 0.3 reads the session log
     * through `readEvents()`; `polling` keeps a slow read from overlapping the
     * next tick (which would double-count idle polls and restore twice).
     */
    private async pollTurnEnd(agent: HarnessAgent): Promise<void> {
        if (this.polling.has(agent.id)) return
        this.polling.add(agent.id)
        try {
            if (!this.armed.has(agent.id)) {
                this.stopPoller(agent.id)
                return
            }
            const evs = await readSessionEventsAsync(agent.session)
            if (!this.armed.has(agent.id)) return // disarmed while reading
            if (!this.baselineReady.get(agent.id)) {
                // First readable snapshot IS the baseline: pre-existing events
                // are never classified (the scored turn starts AFTER it).
                this.baselineReady.set(agent.id, true)
                this.lastSeq.set(agent.id, evs.length ? evs[evs.length - 1].seq ?? -1 : -1)
                return
            }
            let sawEnd = false
            let waitingStart = this.awaitingTurnStart.get(agent.id) !== false
            if (evs.length) {
                const last = this.lastSeq.get(agent.id) ?? -1
                for (const ev of evs) {
                    if (typeof ev.seq !== 'number' || ev.seq <= last) continue
                    if (waitingStart && ev.type === 'turn/start') {
                        waitingStart = false
                        this.awaitingTurnStart.set(agent.id, false)
                    } else if (!waitingStart && ev.type === 'turn/end') {
                        sawEnd = true
                        break
                    }
                }
                this.lastSeq.set(agent.id, evs[evs.length - 1].seq ?? last)
            }
            if (sawEnd) {
                this.log('info', 'scored turn ended; restoring host model for agent ' + agent.id)
                this.restore(agent.id)
                this.stopPoller(agent.id)
                return
            }
            const idle = (this.idlePolls.get(agent.id) || 0) + 1
            this.idlePolls.set(agent.id, idle)
            if (idle >= this.maxIdlePolls) {
                this.log('warn', 'no scored turn start/end observed for agent ' + agent.id + '; restoring host model (safety)')
                this.restore(agent.id)
                this.stopPoller(agent.id)
            }
        } finally {
            this.polling.delete(agent.id)
        }
    }

    /** Disarm one agent and restore its default route. */
    private restore(agentId: string): void {
        this.armed.delete(agentId)
        const agent = this.agents.get(agentId)
        if (agent) this.select(agent, null)
    }

    private stopPoller(agentId: string): void {
        const t = this.pollers.get(agentId)
        if (t) {
            clearInterval(t)
            this.pollers.delete(agentId)
        }
    }

    /** Clear every override immediately (restoring each agent's default route). */
    restoreAll(): void {
        for (const id of Array.from(this.armed)) this.restore(id)
        for (const id of Array.from(this.pollers.keys())) this.stopPoller(id)
    }

    /** True when an override is currently armed for the agent. */
    hasOverride(agentId: string): boolean {
        return this.armed.has(agentId)
    }

    dispose(): void {
        this.restoreAll()
        for (const [id, dispose] of this.disposers.entries()) {
            try { dispose() } catch (e) {
                this.log('warn', `model-selection dispose failed for ${id}:`, (e as Error).message)
            }
        }
        this.disposers.clear()
        this.models.clear()
        this.agents.clear()
        this.armed.clear()
        this.warned.clear()
        this.lastSeq.clear()
        this.idlePolls.clear()
        this.baselineReady.clear()
        this.polling.clear()
        this.awaitingTurnStart.clear()
    }
}

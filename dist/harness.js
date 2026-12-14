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
import fs from 'node:fs';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import * as cordisRuntime from '@deepseek-ai/cordis';
import { dshHome } from './state.js';
import { log as defaultLog } from './log.js';
import { ModelSelectionManager } from './model-selection.js';
import { hasSyncSessionEvents, readSessionEvents, readSessionEventsAsync } from './session-events.js';
import { formatInbound } from './prompt.js';
/**
 * The cordis `Context` class, used only for its brand check (`Context.is`).
 * Guarded so a missing/odd cordis build cannot break module load.
 */
const ContextRef = (() => {
    try {
        const mod = cordisRuntime;
        return (mod && mod.Context) || {};
    }
    catch {
        return {};
    }
})();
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
export function isHarnessContext(ctx) {
    if (!ctx || typeof ctx !== 'object')
        return false;
    try {
        if (typeof ContextRef.is === 'function' && ContextRef.is(ctx)) {
            return false; // real cordis context → adapt instead
        }
    }
    catch { /* fall through to structural probing */ }
    try {
        const c = ctx;
        return typeof c.roots === 'function' && typeof c.registerTool === 'function';
    }
    catch {
        return false;
    }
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
export function harnessFromCordis(ctx) {
    // Every host-service access is individually guarded: a host context with
    // exotic interceptors degrades to a no-op surface instead of throwing
    // during plugin startup (a plugin must never break the session).
    const safely = (fn, fallback) => {
        try {
            return fn();
        }
        catch {
            return fallback;
        }
    };
    return {
        roots: () => safely(() => {
            const agents = ctx?.agents;
            // dsh 0.2.2-rc.2: `roots()` was replaced by `list()` (all live agents
            // in registration order — the startup agent is first). Older hosts
            // still expose `roots()`, so both are accepted.
            const listed = typeof agents?.list === 'function' ? agents.list() : undefined;
            const roots = Array.isArray(listed) ? listed : agents?.roots?.();
            return Array.isArray(roots) ? roots : [];
        }, []),
        registerTool: (tool) => {
            safely(() => ctx?.tools?.register?.(tool), undefined);
        },
        promptSection: (spec) => {
            safely(() => ctx?.systemPrompt?.section?.(spec), undefined);
        },
        onDispose: (cleanup) => {
            safely(() => {
                if (typeof ctx?.effect === 'function') {
                    ctx.effect(() => cleanup, 'dsh-chat-interaction teardown');
                    return;
                }
                // cordis v3 fallback / plain-object test contexts.
                if (typeof ctx?.on === 'function')
                    ctx.on('dispose', cleanup);
            }, undefined);
        },
        on: (event, listener) => {
            safely(() => ctx?.on?.(event, listener), undefined);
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
        provide: (key, value) => {
            let target;
            try {
                target = ctx?.provide;
            }
            catch {
                return; // hostile interceptor: even reading the property throws
            }
            if (typeof target !== 'function')
                return; // older host without provide: keep going
            try {
                target.call(ctx, key, value);
            }
            catch (e) {
                // Loud but contained: dependents wait forever, yet throwing here
                // would fail the whole apply (no channel at all). Crash-proof wins.
                defaultLog('error', `provide("${key}") failed:`, e.message);
            }
        },
    };
}
// ---------------------------------------------------------------------------
// the bridge
// ---------------------------------------------------------------------------
export class DshBridge {
    ctx;
    log;
    /** Transient model overrides for scored turns (official seam inside). */
    models;
    activeSessionFile;
    annotateScore;
    constructor(ctx, opts = {}) {
        this.ctx = ctx;
        this.log = opts.log || defaultLog;
        this.activeSessionFile = opts.activeSessionFile
            ? path.resolve(opts.activeSessionFile)
            : path.join(dshHome(), 'dsh-nvim-tui-state.json');
        this.annotateScore = opts.annotateScore !== false;
        this.models = new ModelSelectionManager({
            log: this.log,
            ...(opts.modelSelection || {}),
        });
    }
    roots() {
        try {
            return this.ctx.roots();
        }
        catch {
            return [];
        }
    }
    /**
     * The currently-active session (dsh-nvim-tui writes its state file on
     * every switch): used to route remote wakeups to the session the user is
     * looking at, instead of blindly taking roots()[0] (the oldest restored
     * session — which used to steal background tasks).
     */
    activeSessionIdOf() {
        try {
            const raw = fs.readFileSync(this.activeSessionFile, 'utf8');
            const j = JSON.parse(raw);
            if (j && typeof j.sessionId === 'string' && j.sessionId)
                return j.sessionId;
        }
        catch { /* file absent */ }
        return undefined;
    }
    pickRootAgent() {
        const roots = this.roots();
        if (roots.length === 0)
            return undefined;
        const activeId = this.activeSessionIdOf();
        if (activeId !== undefined) {
            const hit = roots.find((a) => a.session && a.session.id === activeId);
            if (hit)
                return hit;
        }
        // fallback: newest registered root (registration order, last = newest)
        return roots[roots.length - 1] ?? roots[0];
    }
    /** Project cwd of the active root agent's session, else process.cwd(). */
    cwdOf() {
        try {
            const agent = this.pickRootAgent();
            const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd;
            if (cwd)
                return cwd;
        }
        catch { /* best effort */ }
        return process.cwd();
    }
    /** Official user-message construction (id + frozen, dsh-llm). */
    buildUserMessage(text) {
        return createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
        });
    }
    /** Official tool compilation (schema-spec → registry-ready, dsh-tools). */
    registerTool(spec) {
        // ToolSpec is our loose schema-spec dialect (emitted by the tool
        // factory); defineTool compiles and validates it into the official
        // registry-ready definition.
        const compile = defineTool;
        this.ctx.registerTool(compile(spec));
    }
    promptSection(name, text, order = 900) {
        try {
            this.ctx.promptSection({ name, order, text });
        }
        catch (e) {
            this.log('error', 'promptSection failed:', e.message);
        }
    }
    onDispose(cleanup) {
        try {
            this.ctx.onDispose(cleanup);
        }
        catch (e) {
            this.log('warn', 'onDispose registration failed:', e.message);
        }
    }
    on(event, listener) {
        if (typeof this.ctx.on === 'function') {
            try {
                this.ctx.on(event, listener);
            }
            catch (e) {
                this.log('warn', `on(${event}) failed:`, e.message);
            }
        }
    }
    provide(key, value) {
        let target;
        try {
            target = this.ctx?.provide;
        }
        catch {
            return; // hostile interceptor: even reading the property throws
        }
        if (typeof target !== 'function')
            return;
        try {
            // See the object-literal implementation above: never pass the third
            // (check) argument — a boolean there silently breaks ctx.inject.
            ;
            this.ctx.provide(key, value);
        }
        catch (e) {
            this.log('error', `provide("${key}") failed:`, e.message);
        }
    }
    /**
     * Deliver one inbound message to the agent as an ordinary user turn.
     * When `ctx.score` carries a model, a transient model override is applied
     * through the official installModelSelection seam (restored when the turn
     * ends). Returns whether the followup was delivered (retry arm signal).
     */
    followup(desc, msg, ctx) {
        let agent;
        try {
            agent = this.pickRootAgent();
        }
        catch {
            agent = undefined;
        }
        if (!agent) {
            this.log('warn', 'no root agent to wake; message parked in spool:', msg.messageId || '');
            return false;
        }
        try {
            // Scored-turn model routing: apply (or clear) the transient override.
            // The official runtime injects provider/effort only when defined,
            // so a model-only override keeps the agent's default route.
            const score = ctx && ctx.score;
            const selection = score && score.model
                ? {
                    ...(score.provider !== undefined ? { provider: score.provider } : {}),
                    model: score.model,
                    ...(score.reasoningEffort !== undefined ? { reasoningEffort: score.reasoningEffort } : {}),
                }
                : null;
            try {
                this.models.override(agent, selection);
                if (selection) {
                    this.log('info', `model override for ${agent.id}: ${selection.provider ? selection.provider + '/' : ''}${selection.model} (score=${score.score.toFixed(2)})`);
                }
            }
            catch (e) {
                this.log('warn', 'model override failed; continuing with host model:', e.message);
            }
            const userMsg = this.buildUserMessage(formatInbound(desc, msg, ctx && ctx.note, this.annotateScore ? score : undefined));
            agent.followup(userMsg);
            this.log('info', 'followup delivered:', msg.messageId || '', 'agent=' + agent.id);
            return true;
        }
        catch (e) {
            this.log('error', 'followup failed:', e.message);
            return false;
        }
    }
    /** Release transient model overrides, their pollers, and the installed refs. */
    dispose() {
        try {
            this.models.dispose();
        }
        catch (e) {
            this.log('warn', 'model selection dispose failed:', e.message);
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
    createOutcomeProbe(retryableCodes) {
        let lastSeq = -1;
        let established = false;
        /** Only-async hosts: the baseline is fixed by the first async read. */
        let pendingBaseline = false;
        const sessionOf = () => {
            try {
                return this.pickRootAgent()?.session;
            }
            catch {
                return undefined;
            }
        };
        const baseline = () => {
            if (established)
                return;
            established = true;
            const session = sessionOf();
            if (!hasSyncSessionEvents(session)) {
                // dsh 0.3+ hosts may expose only readEvents(); the first async
                // read provides the baseline snapshot.
                pendingBaseline = typeof session?.readEvents === 'function';
                return;
            }
            const events = readSessionEvents(session);
            if (events.length)
                lastSeq = events[events.length - 1].seq ?? 0;
        };
        const probe = async () => {
            if (!established)
                baseline();
            const events = await readSessionEventsAsync(sessionOf());
            if (pendingBaseline) {
                // Whatever already existed when the cycle was armed is the
                // baseline — never classified as this cycle's outcome.
                pendingBaseline = false;
                if (events.length)
                    lastSeq = events[events.length - 1].seq ?? 0;
                return null;
            }
            if (events.length === 0)
                return null;
            let outcome = null;
            for (let i = events.length - 1; i >= 0; i--) {
                const ev = events[i];
                if (typeof ev.seq !== 'number' || ev.seq <= lastSeq)
                    break;
                if (ev.type === 'turn/end') {
                    const reason = (ev.data || {}).reason || {};
                    if (reason.kind === 'error') {
                        const code = (reason.error && reason.error.code) || '';
                        // dsh 0.2.2-rc.2: LlmFailure.providerRetryAfterMs — the
                        // provider's own wait before the next attempt (rate limits).
                        const after = reason.error?.providerRetryAfterMs;
                        const retryAfterMs = typeof after === 'number' && Number.isFinite(after) && after > 0 ? after : undefined;
                        outcome = retryableCodes.includes(code)
                            ? { kind: 'retryable-error', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
                            : { kind: 'settled' };
                    }
                    else {
                        outcome = { kind: 'settled' };
                    }
                    break;
                }
            }
            const latest = events[events.length - 1].seq;
            if (typeof latest === 'number')
                lastSeq = latest;
            return outcome;
        };
        return { probe, baseline };
    }
}

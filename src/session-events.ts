/**
 * Session-event access adapter for dsh 0.1.5+ / 0.3+.
 *
 * Breaking change in @deepseek-ai/dsh-session 0.1.5-rc.1: the Session object
 * no longer exposes a plain `events` array (which dsh-feishu and earlier
 * versions of this layer read directly). The official accessors became
 *  - `snapshotEvents(fromSeq?, toSeqExclusive?)` — frozen immutable snapshot
 *  - `eventAt(seq)` — single event by sequence number
 *  - `ownEvents()` — events appended after the fork-inherited prefix
 *
 * dsh 0.3.0 deprecated `snapshotEvents()` ("new calls are prohibited") in
 * favour of the ASYNCHRONOUS `readEvents(fromSeq?, toSeqExclusive?)`. This
 * adapter therefore offers two readers:
 *
 *  - `readSessionEventsAsync()` — the one NEW code must use. Prefers
 *    `session.readEvents()` (async), falls back to the synchronous snapshot /
 *    legacy array read for older hosts, and never throws.
 *  - `readSessionEvents()` — the historical synchronous reader, kept for
 *    arm-time baselines and for callers that cannot await. It reads
 *    `snapshotEvents()` / the legacy `events` array only.
 *
 * Consumers only need a monotonically-sequenced event list:
 * `{ seq, type, data }`.
 * @module dsh-chat-interaction/session-events
 */

/** The envelope both API generations share. */
export interface SessionEventLike {
    seq?: number
    type?: string
    data?: unknown
    time?: number
}

/** Structural slice of the Session object that carries events. */
export interface SessionEventsSource {
    /** Legacy (≤0.1.2) direct array access. */
    events?: SessionEventLike[]
    /**
     * Official async accessor (dsh 0.3+). Preferred by
     * `readSessionEventsAsync()`; the only accessor a future host may keep.
     */
    readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SessionEventLike[]>
    /** Official 0.1.5+ snapshot accessor (`@deprecated` in 0.3+). */
    snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly SessionEventLike[]
    eventAt?(seq: number): SessionEventLike | undefined
    /** Session identity / project context (header.cwd). */
    id?: string
    header?: { cwd?: string }
}

/**
 * Materialize the current event log of a session, synchronously.
 *
 * Prefers `snapshotEvents()`; falls back to the legacy `events` array; returns
 * [] when neither is available. Never throws.
 *
 * @deprecated for new call sites — dsh 0.3 deprecated `snapshotEvents()`. Use
 * `readSessionEventsAsync()` (async `readEvents()` first); this reader remains
 * for arm-time baselines, which must be fixed before the first poll, and for
 * hosts/callers that cannot await.
 */
export function readSessionEvents(session: SessionEventsSource | null | undefined): SessionEventLike[] {
    if (!session) return []
    if (typeof session.snapshotEvents === 'function') {
        try {
            return Array.from(session.snapshotEvents() || [])
        } catch {
            return []
        }
    }
    return Array.isArray(session.events) ? session.events : []
}

/**
 * Materialize the current event log of a session, preferring the official
 * asynchronous accessor.
 *
 *  - `session.readEvents` present → `await session.readEvents()` (the 0.3+
 *    accessor; `snapshotEvents` is never touched in that case);
 *  - a throwing `readEvents` degrades to the synchronous read (snapshot /
 *    legacy array) and only then to [] — this function NEVER throws;
 *  - older hosts without `readEvents` behave exactly like `readSessionEvents()`.
 */
export async function readSessionEventsAsync(
    session: SessionEventsSource | null | undefined
): Promise<SessionEventLike[]> {
    if (!session) return []
    if (typeof session.readEvents === 'function') {
        try {
            return Array.from((await session.readEvents()) || [])
        } catch {
            // A broken async accessor must not take the caller down: fall back
            // to the synchronous snapshot/legacy read (which is itself guarded).
            return readSessionEvents(session)
        }
    }
    return readSessionEvents(session)
}

/** Whether the session exposes an event log at all (any API generation). */
export function hasSessionEvents(session: SessionEventsSource | null | undefined): boolean {
    return !!(session && (
        typeof session.readEvents === 'function' ||
        typeof session.snapshotEvents === 'function' ||
        Array.isArray(session.events)
    ))
}

/**
 * Whether the event log can be read SYNCHRONOUSLY (`snapshotEvents()` or the
 * legacy `events` array). Callers that must fix a baseline before their first
 * asynchronous read (retry guard, scored-turn restore) use this to decide
 * whether the baseline can be taken immediately or has to wait for the first
 * async read.
 */
export function hasSyncSessionEvents(session: SessionEventsSource | null | undefined): boolean {
    return !!(session && (typeof session.snapshotEvents === 'function' || Array.isArray(session.events)))
}

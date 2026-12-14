/**
 * Session-event adapter + retry probe tests against
 *  - the dsh 0.3+ ASYNC accessor `readEvents()`,
 *  - the 0.1.5+ `snapshotEvents()` accessor (deprecated, fallback only),
 *  - the legacy `events` array.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasSessionEvents, hasSyncSessionEvents, readSessionEvents, readSessionEventsAsync } from '../src/session-events.js'
import type { SessionEventsSource } from '../src/session-events.js'
import { DshBridge } from '../src/harness.js'
import type { HarnessAgent, HarnessContext } from '../src/harness.js'

test('readSessionEvents: legacy events array', () => {
    const s = { events: [{ seq: 1, type: 'turn/start' }] }
    assert.equal(readSessionEvents(s).length, 1)
    assert.equal(hasSessionEvents(s), true)
})

test('readSessionEvents: official snapshotEvents (0.1.5+)', () => {
    const backing = [{ seq: 1, type: 'turn/start' }]
    const s = { snapshotEvents: () => backing }
    assert.deepEqual(readSessionEvents(s), backing)
    assert.equal(hasSessionEvents(s), true)
})

test('readSessionEvents: missing / broken sources degrade to []', () => {
    assert.deepEqual(readSessionEvents(undefined), [])
    assert.deepEqual(readSessionEvents({}), [])
    assert.deepEqual(readSessionEvents({ snapshotEvents: () => { throw new Error('boom') } }), [])
    assert.equal(hasSessionEvents({}), false)
})

// ---------------------------------------------------------------------------
// async migration (AC-001 / AC-002)
// ---------------------------------------------------------------------------

test('readSessionEventsAsync: readEvents() wins over the deprecated snapshotEvents (snapshot never called)', async () => {
    const events = [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'turn/end' }]
    let snapshots = 0
    const s = {
        readEvents: async (fromSeq?: number, toSeqExclusive?: number) => {
            assert.equal(fromSeq, undefined)
            assert.equal(toSeqExclusive, undefined)
            return events
        },
        snapshotEvents: () => { snapshots += 1; return events },
    }
    assert.deepEqual(await readSessionEventsAsync(s), events)
    assert.equal(snapshots, 0, 'the deprecated synchronous accessor is not touched')
    assert.equal(hasSessionEvents(s), true)
})

test('readSessionEventsAsync: snapshotEvents-only host keeps the sync fallback behaviour', async () => {
    const backing = [{ seq: 1, type: 'turn/start' }]
    assert.deepEqual(await readSessionEventsAsync({ snapshotEvents: () => backing }), backing)
    assert.deepEqual(await readSessionEventsAsync({ events: backing }), backing)
    assert.deepEqual(await readSessionEventsAsync({}), [])
    assert.deepEqual(await readSessionEventsAsync(undefined), [])
})

test('readSessionEventsAsync: a throwing readEvents falls back (never throws)', async () => {
    const backing = [{ seq: 7, type: 'turn/end' }]
    const s = {
        readEvents: async () => { throw new Error('boom') },
        snapshotEvents: () => backing,
    }
    await assert.doesNotReject(async () => { await readSessionEventsAsync(s) })
    assert.deepEqual(await readSessionEventsAsync(s), backing)

    const broken = { readEvents: async () => { throw new Error('boom') } }
    assert.deepEqual(await readSessionEventsAsync(broken), [], 'no snapshot/events → [] instead of a rejection')
})

test('hasSessionEvents counts readEvents; hasSyncSessionEvents only the synchronous readers', () => {
    const asyncOnly = { readEvents: async () => [] }
    assert.equal(hasSessionEvents(asyncOnly), true)
    assert.equal(hasSyncSessionEvents(asyncOnly), false)

    const syncSnapshot = { readEvents: async () => [], snapshotEvents: () => [] }
    assert.equal(hasSyncSessionEvents(syncSnapshot), true)

    const legacy = { events: [] }
    assert.equal(hasSyncSessionEvents(legacy), true)
    assert.equal(hasSyncSessionEvents({}), false)
    assert.equal(hasSyncSessionEvents(undefined), false)
})

function makeCtx(
    events: Array<{ seq: number; type: string; data?: unknown }>,
    opts: { useSnapshot?: boolean; useAsync?: boolean } = {}
) {
    const session: SessionEventsSource = { id: 's1' }
    if (opts.useAsync) session.readEvents = async () => events
    else if (opts.useSnapshot) session.snapshotEvents = () => events
    else session.events = events
    const agent: HarnessAgent = {
        id: 'a1',
        followup: () => undefined,
        session,
    }
    const ctx: HarnessContext = {
        roots: () => [agent],
        registerTool: () => undefined,
        promptSection: () => undefined,
        onDispose: () => undefined,
    }
    return ctx
}

const RETRYABLE = ['SERVER', 'TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'EMPTY_RESPONSE']

test('retry probe classifies 0.1.5 snapshotEvents turn/end as retryable or settled', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = [
        { seq: 1, type: 'turn/start' },
    ]
    const bridge = new DshBridge(makeCtx(events, { useSnapshot: true }))
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline() // arm-time baseline: pre-existing events are never classified

    events.push(
        { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER', message: 'x' } } } }
    )
    assert.equal((await probe())?.kind, 'retryable-error')

    events.push({ seq: 3, type: 'turn/start' })
    events.push({ seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal((await probe())?.kind, 'settled')
})

test('retry probe works with legacy events arrays too', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = []
    const bridge = new DshBridge(makeCtx(events))
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline() // empty baseline: the very first appended event IS scanned
    events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'TIMEOUT' } } } })
    assert.equal((await probe())?.kind, 'retryable-error')
})

test('retry probe: baseline is idempotent (concurrent arms cannot steal outcomes)', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = [
        { seq: 1, type: 'turn/start' },
    ]
    const bridge = new DshBridge(makeCtx(events, { useSnapshot: true }))
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline()
    events.push({ seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
    baseline() // second arm: MUST NOT consume the pending outcome
    assert.equal((await probe())?.kind, 'retryable-error', 'outcome survives a second baseline call')
})

test('retry probe: no events yet → null (keep waiting)', async () => {
    const bridge = new DshBridge(makeCtx([]))
    const { probe } = bridge.createOutcomeProbe(RETRYABLE)
    assert.equal(await probe(), null)
})

test('retry probe: dsh 0.2.2-rc.2 providerRetryAfterMs is carried on the observation', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = []
    const bridge = new DshBridge(makeCtx(events))
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline()
    events.push({
        seq: 1,
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', providerRetryAfterMs: 1500 } } },
    })
    assert.deepEqual(await probe(), { kind: 'retryable-error', retryAfterMs: 1500 })
})

test('retry probe polls the 0.3+ async accessor (readEvents), not snapshotEvents', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = [{ seq: 1, type: 'turn/start' }]
    let reads = 0
    let snapshots = 0
    const agent: HarnessAgent = {
        id: 'a-async',
        followup: () => undefined,
        session: {
            id: 's-async',
            readEvents: async () => { reads += 1; return events },
            snapshotEvents: () => { snapshots += 1; return events },
        },
    }
    const bridge = new DshBridge({
        roots: () => [agent],
        registerTool: () => undefined,
        promptSection: () => undefined,
        onDispose: () => undefined,
    })
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline() // the arm-time baseline stays synchronous (at most one snapshot read)
    assert.equal(snapshots, 1, 'arm-time baseline is the only synchronous read')
    events.push({ seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
    assert.equal((await probe())?.kind, 'retryable-error')
    assert.ok(reads >= 1, 'the probe read through readEvents()')
    assert.equal(snapshots, 1, 'polling never touches the deprecated snapshotEvents()')
})

test('retry probe: an async-only host never classifies events that pre-date the arm', async () => {
    const events: Array<{ seq: number; type: string; data?: unknown }> = [
        { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    ]
    const bridge = new DshBridge(makeCtx(events, { useAsync: true }))
    const { probe, baseline } = bridge.createOutcomeProbe(RETRYABLE)
    baseline() // no synchronous accessor → the baseline is fixed by the first async read
    assert.equal(await probe(), null, 'the pre-existing turn/end is the baseline, not an outcome')
    events.push({ seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal((await probe())?.kind, 'settled')
})

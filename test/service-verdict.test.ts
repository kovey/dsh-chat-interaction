/**
 * Host model-catalog service verdicts — `ctx.get('llm').isModelInCatalog()`
 * (dsh 0.3+) is the authority, settings.yaml is the fallback.
 *
 * The plugin fills the process-wide verdict cache in the background at apply
 * time (the routing guards themselves are synchronous); these tests drive the
 * cache directly AND through a real `apply()` with a fake host context.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
    clearModelCatalogCache,
    clearModelWarnings,
    clearServiceVerdicts,
    isModelAvailable,
    parseSettingsCatalog,
    readModelCatalog,
    sanitizeModelOverride,
    serviceVerdict,
    serviceVerdictAnyProvider,
    setServiceVerdict,
    verifyModelsWithService,
} from '../src/model-catalog.js'
import { BaseChannel } from '../src/channel.js'
import { apply } from '../src/plugin.js'
import type { DshChatLayer } from '../src/plugin.js'
import type { SendResult } from '../src/types.js'

// Test isolation: model-catalog reads live under DSH_HOME (and channel leases /
// credentials must never touch the real ~/.dsh from a test run).
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verdict-home-'))
process.env.DSH_HOME = DSH_HOME
fs.writeFileSync(path.join(DSH_HOME, 'settings.yaml'), [
    'agent-default-model:',
    '  provider: deepseek-official',
    '  model: deepseek-v4-flash',
    'llm-deepseek:',
    '  models:',
    '    - id: deepseek-v4-flash',
    '    - id: deepseek-v4-pro',
    '    - id: ghost-model',
    '',
].join('\n'))

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const SETTINGS = `agent-default-model:
  provider: deepseek-official
  model: deepseek-v4-flash
llm-deepseek:
  models:
    - id: deepseek-v4-flash
    - id: deepseek-v4-pro
`

test('service verdict false wins over settings.yaml (sanitize drops the model)', () => {
    clearServiceVerdicts()
    try {
        const catalog = parseSettingsCatalog(SETTINGS)!
        assert.ok(catalog.models.includes('deepseek-v4-pro'), 'the file lists the model')
        setServiceVerdict('deepseek-official', 'deepseek-v4-pro', false)
        assert.equal(serviceVerdict('deepseek-official', 'deepseek-v4-pro'), false)

        const r = sanitizeModelOverride(catalog, {
            provider: 'deepseek-official',
            model: 'deepseek-v4-pro',
            reasoningEffort: 'high',
        })
        assert.equal(r.applied.model, undefined, 'the service verdict overrides the file')
        assert.equal(r.applied.provider, undefined)
        assert.equal(r.applied.reasoningEffort, undefined)
        assert.match(r.dropped[0], /rejected by the host model catalog service/)
        assert.equal(isModelAvailable(catalog, 'deepseek-v4-pro'), false)
        assert.equal(isModelAvailable(catalog, 'deepseek-v4-pro', 'deepseek-official'), false)
    } finally {
        clearServiceVerdicts()
    }
})

test('service verdict true allows a model settings.yaml does not list (and vice versa)', () => {
    clearServiceVerdicts()
    try {
        const catalog = parseSettingsCatalog(SETTINGS)!
        assert.equal(isModelAvailable(catalog, 'ghost-model'), false, 'unknown to the file')
        setServiceVerdict('deepseek-official', 'ghost-model', true)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), true)

        const r = sanitizeModelOverride(catalog, {
            provider: 'deepseek-official',
            model: 'ghost-model',
            reasoningEffort: 'low',
        })
        assert.equal(r.applied.model, 'ghost-model', 'the service verdict overrides the file')
        assert.equal(r.applied.reasoningEffort, 'low')
        assert.deepEqual(r.dropped, [])
        assert.equal(isModelAvailable(catalog, 'ghost-model'), true)
        assert.equal(isModelAvailable(catalog, 'ghost-model', 'deepseek-official'), true)

        // A verdict is per provider: another provider has no opinion.
        assert.equal(serviceVerdict('other-provider', 'ghost-model'), undefined)
        assert.equal(isModelAvailable(catalog, 'ghost-model', 'other-provider'), false, 'settings.yaml decides')
    } finally {
        clearServiceVerdicts()
    }
})

test('no service verdict → behaviour is exactly the settings.yaml one (TC-005)', () => {
    clearServiceVerdicts()
    try {
        const catalog = parseSettingsCatalog(SETTINGS)!
        const known = sanitizeModelOverride(catalog, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
        assert.equal(known.applied.model, 'deepseek-v4-pro')
        assert.deepEqual(known.dropped, [])

        const unknown = sanitizeModelOverride(catalog, { model: 'deepseek-reasoner' })
        assert.equal(unknown.applied.model, undefined)
        assert.match(unknown.dropped[0], /is not in settings\.yaml/)

        // no catalog, no verdict → no opinion either way
        const noCatalog = sanitizeModelOverride(null, { model: 'anything' })
        assert.equal(noCatalog.applied.model, 'anything')
        assert.deepEqual(noCatalog.dropped, [])
        assert.equal(isModelAvailable(null, 'anything'), true)

        // provider-less verdict lookups never invent a provider
        assert.equal(serviceVerdict(undefined, 'x'), undefined)
        assert.equal(serviceVerdict('p', undefined), undefined)
        assert.equal(serviceVerdictAnyProvider(''), undefined)
        setServiceVerdict('', 'x', false) // ignored: the service needs provider+model
        setServiceVerdict('p', '', false)
        assert.equal(serviceVerdict('p', 'x'), undefined)
    } finally {
        clearServiceVerdicts()
    }
})

test('verifyModelsWithService records boolean answers, skips non-answers, logs a throwing service once', async () => {
    clearServiceVerdicts()
    try {
        const lines: string[] = []
        const sink = (_lvl: string, ...msg: unknown[]) => { lines.push(msg.join(' ')) }
        const answers = new Map<string, boolean | string>([
            ['p|ok-model', true],
            ['p|bad-model', false],
            ['p|mute-model', 'not-a-boolean'],
        ])
        const service = {
            isModelInCatalog: async (provider: string, model: string) => {
                const v = answers.get(`${provider}|${model}`)
                if (v === 'throw') throw new Error('service down')
                return v as boolean
            },
        }
        const targets = [
            { provider: 'p', model: 'ok-model' },
            { provider: 'p', model: 'bad-model' },
            { provider: 'p', model: 'mute-model' },
        ]
        const result = await verifyModelsWithService(service, targets, sink as never)
        assert.deepEqual(result, { checked: 2, failed: 0, skipped: 1 })
        assert.equal(serviceVerdict('p', 'ok-model'), true)
        assert.equal(serviceVerdict('p', 'bad-model'), false)
        assert.equal(serviceVerdict('p', 'mute-model'), undefined, 'a non-boolean answer is NOT "unavailable"')

        // A throwing service leaves no verdict at all and is logged (once).
        const failing = {
            isModelInCatalog: async () => { throw new Error('boom') },
        }
        const failed = await verifyModelsWithService(failing, targets, sink as never)
        assert.deepEqual(failed, { checked: 0, failed: 3, skipped: 0 })
        assert.equal(lines.filter((l) => l.includes('host service check failed')).length, 1)
        assert.equal(serviceVerdict('p', 'ok-model'), true, 'previous verdicts survive a failing service')

        const absent = await verifyModelsWithService(undefined, targets, sink as never)
        assert.deepEqual(absent, { checked: 0, failed: 0, skipped: 3 })
    } finally {
        clearServiceVerdicts()
    }
})

// ---------------------------------------------------------------------------
// plugin wiring: apply() asks the host service in the background
// ---------------------------------------------------------------------------

class ProbeChannel extends BaseChannel {
    readonly name = 'probe'
    readonly label = '探测'
    override readonly capabilities = { cards: false, richText: false, images: false, inbound: true }
    override async connect() {
        this.setConnected(true)
        return { ok: true, connected: true }
    }
    override async disconnect() {
        this.setConnected(false)
        return { ok: true, connected: false }
    }
    override async sendText(): Promise<SendResult> {
        return { ok: true }
    }
}

interface FakeLlm {
    isModelInCatalog(provider: string, model: string): Promise<boolean>
}

function makeCtx(llm?: FakeLlm, extra: Record<string, unknown> = {}) {
    return {
        roots: () => [],
        registerTool: () => undefined,
        promptSection: () => undefined,
        onDispose: () => undefined,
        ...(llm
            ? { get: (name: string) => (name === 'llm' ? llm : undefined) }
            : {}),
        ...extra,
    }
}

function applyWith(ctx: unknown, dir: string, over: Record<string, unknown> = {}): DshChatLayer | null {
    return apply(ctx as never, {
        logFile: path.join(dir, 'layer.log'),
        scoring: {
            enabled: true,
            evaluator: 'rule',
            model: 'deepseek-v4-flash',
            models: { low: 'deepseek-v4-flash', high: 'ghost-model' },
            providers: { low: 'deepseek-official', high: 'deepseek-official' },
        },
        router: { enabled: true, evaluator: 'rule', model: 'deepseek-v4-flash' },
        lease: { enabled: false },
        channels: { probe: {} },
        channelFactories: { probe: () => new ProbeChannel() },
        ...over,
    } as never)
}

test('apply(): host llm.isModelInCatalog is consulted in the background; apply itself never waits', async () => {
    clearServiceVerdicts()
    clearModelCatalogCache()
    clearModelWarnings()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verdict-apply-'))
    const calls: Array<[string, string]> = []
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const llm: FakeLlm = {
        isModelInCatalog: async (provider, model) => {
            calls.push([provider, model])
            await gate
            return model !== 'ghost-model'
        },
    }
    let layer: DshChatLayer | null = null
    try {
        layer = applyWith(makeCtx(llm), dir)
        assert.ok(layer, 'layer assembled')
        assert.equal(calls.length, 1, 'the FIRST check started synchronously (fire-and-forget), apply did not await it')
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), undefined, 'no verdict while the service is pending')

        release()
        await sleep(20)
        // 2 unique pairs: (deepseek-official, deepseek-v4-flash) and (…, ghost-model)
        assert.deepEqual(
            calls.map((c) => c.join('|')).sort(),
            ['deepseek-official|deepseek-v4-flash', 'deepseek-official|ghost-model']
        )
        assert.equal(serviceVerdict('deepseek-official', 'deepseek-v4-flash'), true)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), false)

        // The cached verdict now beats settings.yaml, where ghost-model IS listed.
        const catalog = readModelCatalog()
        assert.ok(catalog && catalog.models.includes('ghost-model'), 'the file lists ghost-model')
        const r = sanitizeModelOverride(catalog, { provider: 'deepseek-official', model: 'ghost-model' })
        assert.equal(r.applied.model, undefined, 'service verdict overrides the file')
        assert.match(r.dropped[0], /rejected by the host model catalog service/)
    } finally {
        layer?.teardown()
        clearServiceVerdicts()
        clearModelCatalogCache()
        clearModelWarnings()
    }
})

test('apply(): no llm service → no verdicts, settings.yaml behaviour unchanged (TC-005)', async () => {
    clearServiceVerdicts()
    clearModelCatalogCache()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verdict-none-'))
    let layer: DshChatLayer | null = null
    try {
        let threw: unknown = null
        try {
            layer = applyWith(makeCtx(undefined), dir)
        } catch (e) {
            threw = e
        }
        assert.equal(threw, null, 'a host without the llm service must not break apply')
        assert.ok(layer, 'layer assembled')
        await sleep(10)
        assert.equal(serviceVerdict('deepseek-official', 'deepseek-v4-flash'), undefined)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), undefined)
        const catalog = readModelCatalog()
        assert.equal(isModelAvailable(catalog, 'ghost-model'), true, 'still the settings.yaml verdict')
    } finally {
        layer?.teardown()
        clearServiceVerdicts()
        clearModelCatalogCache()
    }
})

test('apply(): a host catalog reload drops stale verdicts and re-verifies', async () => {
    clearServiceVerdicts()
    clearModelCatalogCache()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verdict-reload-'))
    const listeners = new Map<string, () => void>()
    const calls: string[] = []
    let ghostExists = false
    const llm: FakeLlm = {
        isModelInCatalog: async (provider, model) => {
            calls.push(`${provider}|${model}`)
            return model === 'ghost-model' ? ghostExists : true
        },
    }
    let layer: DshChatLayer | null = null
    try {
        layer = applyWith(makeCtx(llm, {
            on: (event: string, listener: () => void) => { listeners.set(event, listener) },
        }), dir)
        assert.ok(layer)
        await sleep(20)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), false, 'rejected by the current catalog')

        // The host's catalog changed (the model was added) → reload announcement.
        ghostExists = true
        const before = calls.length
        listeners.get('llm/models-updated')?.()
        assert.ok(calls.length > before, 'the reload re-verifies the configured models')
        await sleep(20)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), true, 'the stale false verdict was dropped')
    } finally {
        layer?.teardown()
        clearServiceVerdicts()
        clearModelCatalogCache()
    }
})

test('apply(): a throwing model service only logs (startup unaffected)', async () => {
    clearServiceVerdicts()
    clearModelCatalogCache()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verdict-throw-'))
    let layer: DshChatLayer | null = null
    try {
        layer = applyWith(makeCtx({ isModelInCatalog: async () => { throw new Error('llm service down') } }), dir)
        assert.ok(layer)
        await sleep(20)
        assert.equal(serviceVerdict('deepseek-official', 'ghost-model'), undefined, 'no verdict from a broken service')
        const logged = fs.readFileSync(path.join(dir, 'layer.log'), 'utf8')
        assert.match(logged, /model catalog: host service check failed: llm service down/)
        assert.doesNotMatch(logged, /CRASHED/)
    } finally {
        layer?.teardown()
        clearServiceVerdicts()
        clearModelCatalogCache()
    }
})

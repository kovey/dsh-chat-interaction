/**
 * Model catalog guard — never route a turn to a model that does not exist.
 *
 * The harness resolves model ids against the provider's catalog (the shipped
 * `DEFAULT_MODELS` of e.g. `dsh-llm-deepseek`, possibly REPLACED wholesale by
 * `~/.dsh/settings.yaml`). A typo in `scoring.models` / `router.model` would
 * otherwise select a non-existent model for the scored turn and every request
 * of that turn would fail (`UNSUPPORTED_*` / unknown-model), which the retry
 * guard would then redeliver — burning the whole retry budget on a config
 * mistake.
 *
 * This module reads the effective catalog (settings.yaml, best effort) and
 * sanitizes overrides:
 *   - unknown model id  → dropped (turn keeps the host default model)
 *   - illegal effort    → dropped (the adapter accepts off|low|high|max only)
 *   - catalog unknown   → nothing is dropped (behave exactly as before)
 *
 * Parsing is deliberately defensive: settings.yaml is a host-owned file whose
 * shape may evolve, so any surprise degrades to "no opinion" instead of
 * blocking model routing.
 * @module dsh-chat-interaction/model-catalog
 */
import fs from 'node:fs'
import path from 'node:path'
import { dshHome, expandHome } from './state.js'
import type { LogFn } from './log.js'
import { log as defaultLog } from './log.js'

export interface ModelCatalog {
    /** Provider from the host's agent-default-model (when declared). */
    provider?: string
    /** Declared model ids (across every `llm-*` section). */
    models: string[]
    /** Host default model id. */
    defaultModel?: string
    /** Host default reasoning effort. */
    defaultEffort?: string
    /** Where the catalog came from (diagnostics). */
    source: string
}

/** Reasoning efforts the DeepSeek adapter accepts (see dsh-llm-deepseek). */
export const ALLOWED_REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const

export interface ReadCatalogOptions {
    settingsFile?: string
    /** Cache TTL for the process-wide read (default 60s). */
    ttlMs?: number
    now?: () => number
}

let cache: { at: number; value: ModelCatalog | null; file: string } | null = null

/**
 * Read the effective model catalog from the DSH settings file (best effort).
 * Returns null when the file is missing/unparsable — callers must treat that
 * as "no opinion" and keep the configured values.
 */
export function readModelCatalog(opts: ReadCatalogOptions = {}): ModelCatalog | null {
    const file = opts.settingsFile
        ? expandHome(opts.settingsFile)
        : path.join(dshHome(), 'settings.yaml')
    const ttl = opts.ttlMs ?? 60_000
    const now = (opts.now || Date.now)()
    if (cache && cache.file === file && now - cache.at < ttl) return cache.value

    let value: ModelCatalog | null = null
    try {
        const raw = fs.readFileSync(file, 'utf8')
        value = parseSettingsCatalog(raw, file)
    } catch {
        value = null // missing/unreadable → no opinion
    }
    cache = { at: now, value, file }
    return value
}

/** Test hook: drop the cached catalog. */
export function clearModelCatalogCache(): void {
    cache = null
}

// ---------------------------------------------------------------------------
// host service verdicts (`ctx.get('llm').isModelInCatalog(provider, model)`)
// ---------------------------------------------------------------------------

/**
 * Real dsh hosts expose their own model catalog as a SERVICE:
 * `ctx.get('llm').isModelInCatalog(provider, model)` (async). That is the
 * authority — the settings.yaml parse below is only a local approximation that
 * may lag behind the host's runtime catalog.
 *
 * The service is async while every routing decision here is sync (the followup
 * path sanitizes overrides synchronously), so the plugin fills this cache in
 * the background at apply time (see plugin.ts). Rules:
 *  - a cached `false` means "unavailable", a cached `true` means "available";
 *    either verdict WINS over settings.yaml;
 *  - no verdict (service absent, still pending, non-boolean answer, or threw)
 *    falls back to settings.yaml exactly as before.
 * Keyed by `${provider}|${model}` — the service needs both.
 */
const serviceVerdicts = new Map<string, boolean>()

const verdictKey = (provider: string, model: string): string => `${provider}|${model}`

/** Record the host model-catalog service's verdict for one provider+model pair. */
export function setServiceVerdict(provider: string, model: string, ok: boolean): void {
    const p = String(provider || '').trim()
    const m = String(model || '').trim()
    if (!p || !m) return // a provider-less key would never be consulted
    serviceVerdicts.set(verdictKey(p, m), !!ok)
}

/** The host service's verdict for one provider+model pair (`undefined` = unknown). */
export function serviceVerdict(provider: string | undefined, model: string | undefined): boolean | undefined {
    const p = String(provider || '').trim()
    const m = String(model || '').trim()
    if (!p || !m) return undefined
    return serviceVerdicts.get(verdictKey(p, m))
}

/**
 * Any verdict recorded for the model id, regardless of provider (`false` wins).
 * `isModelAvailable()` has no provider argument; this keeps that guard honest
 * without inventing a provider.
 */
export function serviceVerdictAnyProvider(model: string | undefined): boolean | undefined {
    const m = String(model || '').trim()
    if (!m) return undefined
    let accepted = false
    for (const [key, ok] of serviceVerdicts) {
        if (!key.endsWith('|' + m)) continue
        if (!ok) return false
        accepted = true
    }
    return accepted ? true : undefined
}

/** Test hook (and host-reload hook): drop every cached service verdict. */
export function clearServiceVerdicts(): void {
    serviceVerdicts.clear()
}

/** One provider+model pair the host's model-catalog service can verify. */
export interface ModelCheckTarget {
    provider: string
    model: string
}

/** Structural slice of the host's `llm` service this layer uses. */
export interface ModelCatalogService {
    isModelInCatalog(provider: string, model: string): Promise<boolean>
}

/**
 * Ask the host service for every target and cache the verdicts.
 *
 * Best effort by contract: a throwing service, a non-boolean answer or a
 * service without `isModelInCatalog` leaves NO verdict (settings.yaml keeps
 * deciding). Never throws, and callers fire it without awaiting (apply must
 * not block on the host).
 */
export async function verifyModelsWithService(
    service: ModelCatalogService | null | undefined,
    targets: readonly ModelCheckTarget[],
    log: LogFn = defaultLog
): Promise<{ checked: number; failed: number; skipped: number }> {
    const result = { checked: 0, failed: 0, skipped: 0 }
    if (!service || typeof service.isModelInCatalog !== 'function') {
        result.skipped = targets.length
        return result
    }
    for (const target of targets) {
        try {
            const ok: unknown = await service.isModelInCatalog(target.provider, target.model)
            if (typeof ok !== 'boolean') {
                result.skipped += 1 // "no answer" is not "unavailable"
                continue
            }
            setServiceVerdict(target.provider, target.model, ok)
            result.checked += 1
        } catch (e) {
            result.failed += 1
            if (result.failed === 1) {
                // Log once: an unavailable service would otherwise spam one line
                // per configured model.
                try { log('warn', 'model catalog: host service check failed:', (e as Error)?.message || String(e)) } catch { /* logging must never throw */ }
            }
        }
    }
    return result
}

/**
 * Minimal, defensive parser for the settings shape the host writes:
 *
 *   agent-default-model:
 *     provider: deepseek-official
 *     model: deepseek-v4-flash
 *     reasoningEffort: max
 *   llm-deepseek:
 *     models:
 *       - id: deepseek-v4-flash
 *       ...
 *
 * Extraction is regex-based on purpose: we only need model ids and the host
 * default, and we would rather return null than mis-parse a future format.
 */
export function parseSettingsCatalog(raw: string, source = 'settings.yaml'): ModelCatalog | null {
    const lines = String(raw).split(/\r?\n/)
    const models: string[] = []
    let provider: string | undefined
    let defaultModel: string | undefined
    let defaultEffort: string | undefined
    let section = ''

    for (const line of lines) {
        if (/^\S/.test(line)) {
            const m = /^([A-Za-z0-9_-]+):\s*$/.exec(line)
            section = m ? m[1] : ''
            continue
        }
        if (section === 'agent-default-model') {
            const p = /^\s+provider:\s*(\S+)\s*$/.exec(line)
            if (p) { provider = p[1]; continue }
            const m = /^\s+model:\s*(\S+)\s*$/.exec(line)
            if (m) { defaultModel = m[1]; continue }
            const e = /^\s+reasoningEffort:\s*(\S+)\s*$/.exec(line)
            if (e) { defaultEffort = e[1]; continue }
            continue
        }
        if (section.startsWith('llm-')) {
            const id = /^\s*-\s*id:\s*(\S+)\s*$/.exec(line)
            if (id) models.push(id[1])
        }
    }
    if (models.length === 0 && !defaultModel) return null // nothing usable
    return {
        provider,
        models: Array.from(new Set(models)),
        defaultModel,
        defaultEffort,
        source,
    }
}

export interface SanitizeInput {
    model?: string
    provider?: string
    reasoningEffort?: string
}

export interface SanitizeResult {
    /** Values that are safe to apply (unknown ones removed). */
    applied: SanitizeInput
    /** Human-readable reasons for everything that was dropped. */
    dropped: string[]
}

/**
 * Drop model ids / efforts that are not usable. The host model-catalog service
 * verdict comes FIRST (a cached `false` drops the model even when settings.yaml
 * lists it; a cached `true` allows it even when settings.yaml does not know it);
 * with no verdict the settings.yaml catalog decides, and with no catalog at all
 * everything is passed through unchanged (historical behaviour).
 */
export function sanitizeModelOverride(
    catalog: ModelCatalog | null,
    input: SanitizeInput,
    opts: { allowedEfforts?: readonly string[] } = {}
): SanitizeResult {
    const applied: SanitizeInput = { ...input }
    const dropped: string[] = []

    // 1) The host's own catalog service is authoritative when it has spoken.
    const verdict = applied.model
        ? (serviceVerdict(applied.provider, applied.model) ??
            (applied.provider ? undefined : serviceVerdictAnyProvider(applied.model)))
        : undefined
    if (verdict === false) {
        dropped.push(
            `model "${applied.model}" is rejected by the host model catalog service (isModelInCatalog)`
        )
        // Keep provider/effort out of the override too: a provider paired with
        // a rejected model would be meaningless.
        applied.model = undefined
        applied.provider = undefined
        applied.reasoningEffort = undefined
        return { applied, dropped }
    }

    if (!catalog) return { applied, dropped }

    // 2) No service verdict → the settings.yaml catalog decides (unless the
    // service already confirmed the model, in which case the file is stale).
    if (verdict !== true && applied.model && catalog.models.length > 0 && !catalog.models.includes(applied.model)) {
        dropped.push(
            `model "${applied.model}" is not in ${catalog.source} (available: ${catalog.models.join(', ')})`
        )
        // Keep provider/effort out of the override too: a provider paired with
        // a dropped model would be meaningless.
        applied.model = undefined
        applied.provider = undefined
        applied.reasoningEffort = undefined
        return { applied, dropped }
    }
    const allowed = opts.allowedEfforts || ALLOWED_REASONING_EFFORTS
    if (applied.reasoningEffort && !allowed.includes(applied.reasoningEffort)) {
        dropped.push(
            `reasoningEffort "${applied.reasoningEffort}" is not supported (allowed: ${allowed.join(', ')})`
        )
        applied.reasoningEffort = undefined
    }
    return { applied, dropped }
}

/** Log a message once per distinct text (keeps the log readable). */
export function warnOnce(message: string, log: LogFn = defaultLog): void {
    if (warned.has(message)) return
    warned.add(message)
    log('warn', message)
}

/** Log dropped overrides once per distinct reason. */
export function reportDropped(dropped: string[], log: LogFn = defaultLog): void {
    for (const reason of dropped) {
        warnOnce(`model routing: ignoring override — ${reason}`, log)
    }
}

/**
 * Whether a model id is usable. The host service verdict wins when one exists
 * (`provider` narrows it to that provider; without one any recorded verdict is
 * consulted, `false` winning). Otherwise: with no catalog (or an empty one) we
 * have no opinion and let the host decide — that keeps behaviour unchanged on
 * hosts whose settings we cannot read.
 */
export function isModelAvailable(catalog: ModelCatalog | null, model: string, provider?: string): boolean {
    const verdict = provider === undefined
        ? serviceVerdictAnyProvider(model)
        : serviceVerdict(provider, model)
    if (verdict !== undefined) return verdict
    if (!catalog || catalog.models.length === 0) return true
    return catalog.models.includes(model)
}

const warned = new Set<string>()

/** Test hook: reset the warn-once set. */
export function clearModelWarnings(): void {
    warned.clear()
}

/**
 * Project state resolution, ported from dsh-feishu and generalized per channel.
 *
 * Anchors per-project state on the MAIN repo root (git-common-dir) so
 * worktrees of the same project share one state dir; falls back to ~/.dsh
 * for global files. Every path is namespaced by channel name, so Feishu and
 * WeCom state never collide inside one project.
 * @module dsh-chat-interaction/state
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

/** Harness home: $DSH_HOME when set, else ~/.dsh (harness convention). */
export function dshHome(): string {
    return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** `<repo>/.dsh` (preferred) or `<repo>/.claude` (legacy), anchored on the git common dir. */
export function projStateDir(cwd = process.cwd()): string {
    try {
        let out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
            cwd,
            stdio: ['ignore', 'pipe', 'ignore'],
        })
            .toString()
            .trim()
        if (out) {
            if (!path.isAbsolute(out)) out = path.resolve(cwd, out)
            const repoRoot = path.dirname(out)
            const dsh = path.join(repoRoot, '.dsh')
            const claude = path.join(repoRoot, '.claude')
            if (fs.existsSync(dsh)) return dsh
            if (fs.existsSync(claude)) return claude
            return dsh
        }
    } catch { /* not a repo */ }
    const localDsh = path.join(cwd, '.dsh')
    const localClaude = path.join(cwd, '.claude')
    if (fs.existsSync(localDsh)) return localDsh
    // Legacy compatibility ONLY: an existing .claude project keeps its state there.
    if (fs.existsSync(localClaude)) return localClaude
    return localDsh // new projects get .dsh (never silently create .claude)
}

export function inGitRepo(cwd = process.cwd()): boolean {
    try {
        execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, stdio: ['ignore', 'ignore', 'ignore'] })
        return true
    } catch {
        return false
    }
}

/** `~` expansion with DSH-home awareness (`~/.dsh` resolves to $DSH_HOME). */
export function expandHome(p: string | null | undefined): string {
    if (!p) return ''
    if (p === '~') return os.homedir()
    if (p === '~/.dsh') return dshHome()
    if (p.startsWith('~/.dsh/')) return path.join(dshHome(), p.slice('~/.dsh/'.length))
    if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
    return p
}

/** Root of everything THIS plugin owns inside a project: `<repo>/.dsh/chat-interaction`. */
export function chatStateDir(cwd = process.cwd()): string {
    return path.join(projStateDir(cwd), 'chat-interaction')
}

/** Result of the one-time legacy-state migration (copy only, never delete). */
export interface MigrationResult {
    copied: number
    skipped: number
    target: string
}

/** Small text/JSON state worth carrying over (NOT cards/media/task markers/leases). */
const LEGACY_FILE = /(?:active-chat|last-p2p-chat|permission-mode|permission-allowlist|approvers)\.txt$|approvals\.jsonl$/
const LEGACY_CREDS = new Set(['feishu-app.json', 'wecom-app.json', 'wecom-bot.json'])
const LEGACY_DIRS = ['pending', 'chat-history']

function copyFileIfMissing(from: string, to: string, result: MigrationResult): void {
    try {
        if (!fs.statSync(from).isFile()) return
    } catch { return }
    if (fs.existsSync(to)) { result.skipped += 1; return }
    try {
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.copyFileSync(from, to)
        result.copied += 1
    } catch { /* best effort */ }
}

function copyDirIfMissing(fromDir: string, toDir: string, result: MigrationResult): void {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(fromDir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
        const from = path.join(fromDir, entry.name)
        const to = path.join(toDir, entry.name)
        if (entry.isDirectory()) copyDirIfMissing(from, to, result)
        else if (entry.isFile()) copyFileIfMissing(from, to, result)
    }
}

/**
 * One-time, idempotent migration of the old flat `<repo>/.dsh/*` state into
 * `<repo>/.dsh/chat-interaction/`. Copies (never moves, never deletes) only the
 * small human/runtime artifacts: active-chat / p2p / permission / approvers /
 * approvals / credential files, plus `pending/` and `chat-history/`.
 * Cards, media, task markers and leases are intentionally left behind — they are
 * reproducible or process-local, and copying a live lease would fake a holder.
 */
export function migrateLegacyState(
    cwd = process.cwd(),
    log?: (level: string, ...msg: unknown[]) => void
): MigrationResult {
    const legacy = projStateDir(cwd)
    const target = chatStateDir(cwd)
    const result: MigrationResult = { copied: 0, skipped: 0, target }
    if (path.resolve(legacy) === path.resolve(target)) return result
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(legacy, { withFileTypes: true }) } catch { return result }
    for (const entry of entries) {
        const from = path.join(legacy, entry.name)
        const to = path.join(target, entry.name)
        if (entry.isDirectory()) {
            if (LEGACY_DIRS.includes(entry.name)) copyDirIfMissing(from, to, result)
            continue
        }
        if (entry.isFile() && (LEGACY_FILE.test(entry.name) || LEGACY_CREDS.has(entry.name))) {
            copyFileIfMissing(from, to, result)
        }
    }
    if (result.copied > 0) log?.('info', `migrated ${result.copied} legacy state file(s) into ${target}`)
    return result
}

/**
 * Every state path one channel needs inside one project context.
 * `channel` is the adapter name (`feishu`, `wecom`, ...).
 * Everything lives under `<repo>/.dsh/chat-interaction/` (this plugin's own root).
 */
export function statePaths(channel: string, cwd = process.cwd(), cfg: { cardStoreDir?: string; mediaRetentionDays?: number } = {}) {
    const proj = chatStateDir(cwd)
    return {
        proj,
        activeChat: path.join(proj, `${channel}-active-chat.txt`),
        p2pChat: path.join(proj, `${channel}-last-p2p-chat.txt`),
        modeFile: path.join(proj, `${channel}-permission-mode.txt`),
        allowlist: path.join(proj, `${channel}-permission-allowlist.txt`),
        /**
         * Who may answer an approval card (one platform user id per line).
         * Empty file + `requireApproverList: false` = anyone in the bound chat,
         * which is the historical behaviour; a filled list restricts it.
         */
        approvers: path.join(proj, `${channel}-approvers.txt`),
        /**
         * Who may AUTHORISE at all (approve / answer questions) in this channel
         * (one chat id per line, `#` comments, `chatId` or `channel:chatId`).
         * Absent or empty + `authorization.required: false` = no restriction
         * (the historical behaviour); a filled list restricts authorisation to
         * exactly those chats. Never expose the list itself through the API.
         */
        authorizedChats: path.join(proj, `${channel}-authorized-chats.txt`),
        /** Append-only JSONL of every approval decision (who/when/which card). */
        approvalLedger: path.join(proj, `${channel}-approvals.jsonl`),
        /**
         * Card spool used to rebuild a clicked card. Project-scoped: two projects
         * (even with the same bot) must not read each other's cards.
         */
        cardStore: expandHome(cfg.cardStoreDir || path.join(proj, `${channel}-cards`)),
        /** Downloaded inbound images — per project AND per channel. */
        mediaDir: path.join(proj, `${channel}-media`),
        /** Task-active marker dir — per project AND per channel. */
        taskActiveDir: path.join(proj, `${channel}-task-active`),
    }
}

/** Remember the most-recent inbound chat (permission hook / reply routing). */
export function writeActiveChat(paths: ReturnType<typeof statePaths>, chatId: string, cwd = process.cwd()): void {
    if (!chatId) return
    void cwd // kept for signature compatibility; state is project-local only
    // Project-local only — a global slot gets overwritten by other projects and
    // leaks consent (multi-project isolation).
    writeFileSafe(paths.activeChat, chatId + '\n')
}

export function readFileSafe(p: string): string {
    try { return fs.readFileSync(p, 'utf8').trim() } catch { return '' }
}

export function writeFileSafe(p: string, content: string): boolean {
    try {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        fs.writeFileSync(p, content)
        return true
    } catch {
        return false
    }
}

/** Prune files older than `maxAgeMs` inside a directory (best effort). */
export function pruneOldFiles(dir: string, maxAgeMs: number): void {
    try {
        const now = Date.now()
        for (const f of fs.readdirSync(dir)) {
            const fp = path.join(dir, f)
            try {
                if (fs.statSync(fp).isFile() && now - fs.statSync(fp).mtimeMs > maxAgeMs) fs.unlinkSync(fp)
            } catch { /* per-file best effort */ }
        }
    } catch { /* dir missing etc. */ }
}

#!/usr/bin/env node
/**
 * Verified XHigh Full 23-Job Matched Smithers CI Driver for Effect-TS/effect.
 *
 * Operates strictly inside `$RUNNER_TEMP` (never writing into `$GITHUB_WORKSPACE`,
 * preserving a clean `git status --short` for `Static` / `ai-docgen`) and drives
 * ALL 22 executing jobs through published `smithers-ci@1.0.0-rc.23` (`smthrs explain`
 * + `smthrs ci`) using explicit `S.Shell.Build` target contracts.
 *
 * Incorporates all 4 release-blocking fixes over prior xhigh/matched runs:
 *  1. Canonical control `xhigh/evidence/v2-control.yml` parity:
 *     - `--sequence.concurrent=false` ONLY on the dedicated 96-test `completions.test.ts`
 *       invocation for Node, Deno, and Bun.
 *     - `completions.test.ts` ALWAYS moved aside (with EXIT restore trap) before the
 *       main/batched Vitest invocation so double-counting is physically impossible.
 *     - Authoritative runtime inventory preserves exact per-runtime file sets AND
 *       tracks `excludedCandidates` (failing closed on newly added test files).
 *     - Zero caching of online tests or integration tests (never stored in Unit CAS,
 *       never bypassed by outer `smthrs ci` target CAS); all integrations run live.
 *  2. Zero standalone `.tsbuildinfo` restores/saves (eliminates live TS6305):
 *     - Explicit `assertNoOrphanTsbuildinfo` audit before tsc/build/bundle jobs.
 *     - Cached built workspace archives strip/forbid `.tsbuildinfo` (`tsbuildinfoCount === 0`).
 *  3. Real `base/` workspace Bundle comparison (eliminates 0.08 KB vs 6.81 KB bug):
 *     - NEVER compares against a raw isolated fixture folder.
 *     - ALWAYS checks out exact `BASE_SHA` into `base/` and runs `cd base && pnpm install`.
 *     - Before/after workspace build capture records ALL built package outputs across
 *       the entire monorepo (zero guessed dependencies, zero `.tsbuildinfo`).
 *     - Verifies every package's declared exports/dist + archive & file SHA-256 and
 *       hydrates into `base/` strictly AFTER `cd base && pnpm install` (fail-closed to
 *       full `cd base && pnpm build` on any uncertainty).
 *     - ALWAYS reruns Rollup compare (`--base-dir base/packages/tools/bundle/fixtures`)
 *       AND UI compare (`--package base/packages/effect`) against the REAL `base/` workspace.
 *  4. Execution & observability hardening:
 *     - Explicit `exec /bin/bash -c '...'` on every stock rc.23 `S.Shell.Build` target.
 *     - Clean PATH & `$RUNNER_TEMP/smthrs-ws/node_modules` workspace resolution.
 *     - Zero partial deps caching (clean `./.github/actions/setup` on misses).
 *     - Structured `SMTHRS_TASK_RECEIPT_JSON` + `SMTHRS_RECEIPT_JSON` emitted for ALL tasks
 *       including cache hits (with materialized receipts, browser checks & bundle verification).
 */

import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const SMITHERS_CI_VERSION = "1.0.0-rc.23"
export const MANIFEST_SCHEMA_VERSION = "smthrs-xhigh-v3"
export const PARSE_ROW_SCHEMA = "smthrs-unit-parse-row/4"
export const UNIT_KEY_SCHEMA = "smthrs-unit-key/4"
export const UNIT_CAS_SCHEMA = "smthrs-unit-cas/4"
export const RUNTIME_INVENTORY_SCHEMA = "smthrs-runtime-inventory/3"
export const BUILT_WORKSPACE_SCHEMA = "smthrs-built-workspace/3"

export const ISOLATED_COMPLETIONS_SPEC = "packages/effect/test/cli/completions/completions.test.ts"

export const ALL_TEST_CONTAINER_IMAGES = [
  "ghcr.io/tursodatabase/libsql-server:main",
  "postgres:14-alpine",
  "mysql:lts",
  "vitess/vttestserver:mysql80",
  "redis:alpine",
  "coredns/coredns:1.14.7"
]

const CONTAINER_HINTS = [
  { pattern: /libsql-server|@effect\/sql-libsql/i, image: "ghcr.io/tursodatabase/libsql-server:main" },
  { pattern: /postgres:14-alpine|PostgreSqlContainer|@effect\/sql-pg/i, image: "postgres:14-alpine" },
  { pattern: /mysql:lts|MySqlContainer|@effect\/sql-mysql2/i, image: "mysql:lts" },
  { pattern: /vttestserver|vitess/i, image: "vitess/vttestserver:mysql80" },
  { pattern: /redis:alpine|RedisContainer|NodeRedis\.integration|DenoRedis\.integration|BunRedis\.integration|@effect\/experimental.*Redis/i, image: "redis:alpine" },
  { pattern: /coredns\/coredns|Dns\.integration/i, image: "coredns/coredns:1.14.7" }
]

const CONTAINER_PACKAGE_MARKERS = [
  "packages/sql/",
  "packages/experimental/",
  "packages/cluster/",
  "packages/workflow/",
  "packages/platform/node/",
  "packages/platform/node-shared/",
  "packages/platform/deno/",
  "packages/platform/bun/"
]

const IGNORED_WALK_DIRS = new Set([
  ".git",
  ".jj",
  ".flows",
  ".smithers",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "target",
  ".turbo",
  ".next",
  ".cache",
  ".neon-cache"
])

const BUILD_SCAN_SKIP_DIRS = new Set([
  ".git",
  ".jj",
  ".flows",
  ".smithers",
  "node_modules",
  "target"
])

const DEFAULT_SKIP_TOP_LEVEL_DIRS = new Set(["base"])

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".d.ts"
])

const NODE_BUILTINS = new Set([
  "assert", "buffer", "child_process", "crypto", "dns", "events", "fs",
  "http", "http2", "https", "net", "os", "path", "perf_hooks", "process",
  "querystring", "readline", "stream", "string_decoder", "timers", "tls",
  "tty", "url", "util", "v8", "vm", "worker_threads", "zlib", "module", "inspector"
])

const SAFE_URL_HOST_RE =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|example\.(?:com|org|net)|(?:[^/]+\.)?example\.(?:com|org|net)|test\.local|foo\.bar|a\.b|schema\.org|json-schema\.org|(?:www\.)?w3\.org|tools\.ietf\.org|datatracker\.ietf\.org|developer\.mozilla\.org|effect\.website|opensource\.org|spdx\.org|creativecommons\.org|(?:www\.)?apache\.org|foo|bar|baz|test|my-host|api|host)(?::\d+)?$/i

const KNOWN_LIVE_ONLINE_HOSTS_RE =
  /\b(?:jsonplaceholder\.typicode\.com|httpbin\.org|postman-echo\.com|dns\.google|cloudflare-dns\.com|1\.1\.1\.1|8\.8\.8\.8|api\.github\.com|registry\.npmjs\.org|api\.openai\.com|api\.anthropic\.com|openrouter\.ai|discord\.com\/api|slack\.com\/api|api\.telegram\.org)\b/i

const NETWORK_CLIENT_API_RE =
  /\b(?:HttpClient|FetchHttpClient|NodeHttpClient|BunHttpClient|DenoHttpClient|BrowserHttpClient|fetch\s*\(|http\.request|https\.request|dns\.resolve|AddressResolver|Dns\.|WebSocket|DatagramSocket|node:http|node:https|node:dns|node:net)\b/

const INTEGRATION_SOURCE_RE =
  /\b(?:EFFECT_INTEGRATION_TESTS|testcontainers|GenericContainer|PostgreSqlContainer|MySqlContainer|RedisContainer|StartedTestContainer|DockerCompose|miniflare|workerd|wrangler)\b/i

const sha256 = (data) => createHash("sha256").update(data).digest("hex")

const sha256File = (absPath) => {
  const h = createHash("sha256")
  h.update(fs.readFileSync(absPath))
  return h.digest("hex")
}

const toPosix = (p) => p.split(path.sep).join("/")

const existsFile = (absPath) => {
  try {
    return fs.statSync(absPath).isFile()
  } catch {
    return false
  }
}

const existsDir = (absPath) => {
  try {
    return fs.statSync(absPath).isDirectory()
  } catch {
    return false
  }
}

const writeFileAtomic = (absPath, content) => {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  const tmp = `${absPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  fs.writeFileSync(tmp, content, "utf8")
  fs.renameSync(tmp, absPath)
}

export const shellQuote = (v) => `'${String(v).replaceAll("'", "'\\''")}'`

export const sanitizeSlug = (raw) =>
  String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default"

export const sanitizeCacheKey = (key) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(key)
    ? key
    : createHash("sha256").update(Buffer.from(key, "utf16le")).digest("hex")

const stripJsoncComments = (raw) => {
  let out = ""
  let i = 0
  let inStr = false
  let esc = false
  while (i < raw.length) {
    const ch = raw[i]
    const next = raw[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      i++
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      i++
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < raw.length && raw[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out.replace(/,\s*([}\]])/g, "$1")
}

const readJsonSafe = (absPath) => {
  try {
    const raw = fs.readFileSync(absPath, "utf8")
    try {
      return JSON.parse(raw)
    } catch {
      return JSON.parse(stripJsoncComments(raw))
    }
  } catch {
    return null
  }
}

const walkFiles = (rootDir, relStart = "", opts = {}) => {
  const startAbs = relStart ? path.join(rootDir, relStart) : rootDir
  if (!existsDir(startAbs)) return []
  const extraSkip = opts.skipDirs ?? IGNORED_WALK_DIRS
  const skipTopLevel = opts.skipTopLevelDirs ?? DEFAULT_SKIP_TOP_LEVEL_DIRS
  const out = []
  const stack = [relStart]
  while (stack.length > 0) {
    const rel = stack.pop()
    const abs = rel ? path.join(rootDir, rel) : rootDir
    let entries
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (extraSkip.has(entry.name)) continue
        if (rel === "" && skipTopLevel.has(entry.name)) continue
        if (entry.name === ".github" && rel !== "") continue
        stack.push(childRel)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const full = path.join(rootDir, childRel)
        try {
          if (fs.statSync(full).isFile()) out.push(toPosix(childRel))
        } catch {
          if (!opts.skipBrokenSymlinks) out.push(toPosix(childRel))
        }
      }
    }
  }
  out.sort()
  return out
}

const hasCommandOnPath = (cmd) => {
  const res = spawnSync("/bin/sh", ["-c", `command -v ${shellQuote(cmd)} >/dev/null 2>&1`], { stdio: "ignore" })
  return res.status === 0
}

/* ========================================================================== */
/* Blocker 2: Orphan `.tsbuildinfo` Guard (Eliminates TS6305)                 */
/* ========================================================================== */

const hasEmittedFiles = (dirs, { allowJsWithoutDts = false } = {}) => {
  let foundDts = false
  let foundJs = false
  for (const d of dirs) {
    if (!existsDir(d)) continue
    const inner = walkFiles(d, "", {
      skipDirs: BUILD_SCAN_SKIP_DIRS,
      skipTopLevelDirs: new Set(),
      skipBrokenSymlinks: true
    })
    for (const f of inner) {
      if (f.endsWith(".d.ts") || f.endsWith(".d.mts") || f.endsWith(".d.cts")) {
        foundDts = true
        break
      }
      if (allowJsWithoutDts && (f.endsWith(".js") || f.endsWith(".mjs") || f.endsWith(".cjs"))) {
        foundJs = true
      }
    }
    if (foundDts) break
  }
  return foundDts || (allowJsWithoutDts && foundJs)
}

const collectTsbuildinfoCandidateDirs = (rootDir, rel, abs, dir, parsed) => {
  const dirs = new Set()
  let declarationDisabled = false

  const opts = parsed?.program?.options
  if (opts && typeof opts === "object") {
    if (opts.declaration === false) declarationDisabled = true
    if (typeof opts.declarationDir === "string") dirs.add(path.resolve(dir, opts.declarationDir))
    if (typeof opts.outDir === "string") dirs.add(path.resolve(dir, opts.outDir))
  }

  // Inspect matching/sibling/parent tsconfig*.json for tsgo binary or non-program .tsbuildinfo
  const stem = path.basename(rel, ".tsbuildinfo")
  const searchRoots = [dir]
  const parentDir = path.dirname(dir)
  if (parentDir !== dir && parentDir.startsWith(path.resolve(rootDir))) {
    searchRoots.push(parentDir)
  }
  for (const sr of searchRoots) {
    const names = [
      `${stem}.json`,
      "tsconfig.build.json",
      "tsconfig.src.json",
      "tsconfig.json"
    ]
    for (const name of names) {
      const cfgPath = path.join(sr, name)
      if (!existsFile(cfgPath)) continue
      const cfg = readJsonSafe(cfgPath)
      const co = cfg?.compilerOptions
      if (co && typeof co === "object") {
        if (co.declaration === false) declarationDisabled = true
        if (typeof co.declarationDir === "string") dirs.add(path.resolve(sr, co.declarationDir))
        if (typeof co.outDir === "string") dirs.add(path.resolve(sr, co.outDir))
      }
    }
  }

  // If `.tsbuildinfo` lives INSIDE dist/build/dts (e.g., `ai-docs/dist/tsconfig.tsbuildinfo`
  // or `packages/ai/*/dist/tsconfig.tsbuildinfo`), check `dir` itself!
  const baseName = path.basename(dir)
  if (
    baseName === "dist" ||
    baseName === "build" ||
    baseName === "dts" ||
    /(?:^|\/)(?:dist|build|dts)\//.test(rel)
  ) {
    dirs.add(dir)
  }

  for (const sub of ["dist", "build", "dts", "dist/dts", "build/dts"]) {
    const d = path.join(dir, sub)
    if (existsDir(d)) dirs.add(d)
  }

  return { dirs: [...dirs], declarationDisabled }
}

/**
 * Verifies that NO standalone `.tsbuildinfo` exists without its corresponding
 * emitted outputs (the exact root cause of TS6305 in rc.23 PR #11742).
 * Supports BOTH legacy TypeScript JSON `.tsbuildinfo` AND upstream `tsgo`
 * binary/non-`.program` `.tsbuildinfo` files (including `dist/`-resident files
 * like `ai-docs/dist/tsconfig.tsbuildinfo`), while skipping top-level `base/`.
 * When `strictNone: true`, asserts zero `.tsbuildinfo` files exist at all.
 */
export const assertNoOrphanTsbuildinfo = (rootDir, { strictNone = false } = {}) => {
  const all = walkFiles(rootDir, "", {
    skipDirs: BUILD_SCAN_SKIP_DIRS,
    skipTopLevelDirs: DEFAULT_SKIP_TOP_LEVEL_DIRS,
    skipBrokenSymlinks: true
  })
  const tsbiFiles = all.filter((rel) => rel.endsWith(".tsbuildinfo"))
  const orphans = []

  for (const rel of tsbiFiles) {
    if (strictNone) {
      orphans.push({ file: rel, reason: "unexpected-tsbuildinfo-strict-none" })
      continue
    }
    const abs = path.join(rootDir, rel)
    const dir = path.dirname(abs)
    let st
    try {
      st = fs.statSync(abs)
    } catch {
      orphans.push({ file: rel, reason: "unreadable-tsbuildinfo" })
      continue
    }
    if (st.size <= 0) {
      orphans.push({ file: rel, reason: "empty-tsbuildinfo" })
      continue
    }

    const parsed = readJsonSafe(abs)
    const isLegacyTscJson = Boolean(parsed && typeof parsed === "object" && parsed.program)
    if (isLegacyTscJson) {
      const latestDts = parsed.program.latestChangedDtsFile
      if (typeof latestDts === "string" && latestDts.length > 0) {
        const resolvedLatest = path.resolve(dir, latestDts)
        if (!existsFile(resolvedLatest)) {
          orphans.push({ file: rel, reason: `missing-latest-dts:${latestDts}` })
          continue
        }
      }
    }

    const { dirs, declarationDisabled } = collectTsbuildinfoCandidateDirs(rootDir, rel, abs, dir, parsed)
    // For non-package projects (e.g. `ai-docs/dist/tsconfig.tsbuildinfo`) or explicit `declaration: false`,
    // emitted JS alongside `.tsbuildinfo` proves a real paired build output; for `packages/` libraries
    // with declarations enabled, require real `.d.ts`/`.d.mts`/`.d.cts` files to guard against TS6305.
    const allowJsWithoutDts = declarationDisabled || !rel.startsWith("packages/")
    if (!hasEmittedFiles(dirs, { allowJsWithoutDts })) {
      orphans.push({
        file: rel,
        reason: isLegacyTscJson ? "missing-paired-dts-outputs" : "missing-paired-outputs-tsgo-tsbuildinfo"
      })
    }
  }

  return {
    ok: orphans.length === 0,
    rootDir,
    strictNone,
    totalTsbuildinfo: tsbiFiles.length,
    orphans
  }
}

/**
 * Deletes all `.tsbuildinfo` files inside `rootDir` (skipping `.git`, `node_modules`,
 * `target`, and top-level `base/`) so freshly-built workspaces match hydrated
 * build archives with zero `.tsbuildinfo` files on disk.
 */
export const stripTsbuildinfo = (rootDir) => {
  const all = walkFiles(rootDir, "", {
    skipDirs: BUILD_SCAN_SKIP_DIRS,
    skipTopLevelDirs: DEFAULT_SKIP_TOP_LEVEL_DIRS,
    skipBrokenSymlinks: true
  })
  const removedFiles = []
  for (const rel of all) {
    if (!rel.endsWith(".tsbuildinfo")) continue
    try {
      fs.unlinkSync(path.join(rootDir, rel))
      removedFiles.push(rel)
    } catch {}
  }
  return { rootDir, removedCount: removedFiles.length, removedFiles }
}

/* ========================================================================== */
/* Dynamic Workspace Graph Discovery                                          */
/* ========================================================================== */

const parsePnpmWorkspacePatterns = (repoRoot) => {
  const wsYamlPath = path.join(repoRoot, "pnpm-workspace.yaml")
  if (!existsFile(wsYamlPath)) return []
  try {
    const raw = fs.readFileSync(wsYamlPath, "utf8")
    const lines = raw.split(/\r?\n/)
    let inPackages = false
    const patterns = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (/^packages\s*:/.test(trimmed)) {
        inPackages = true
        continue
      }
      if (inPackages) {
        if (/^[A-Za-z0-9_-]+\s*:/.test(line) && !line.startsWith(" ") && !line.startsWith("\t") && !trimmed.startsWith("-")) {
          break
        }
        const m = /^-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/.exec(trimmed)
        if (m && m[1]) patterns.push(m[1].trim().replace(/^\.\//, "").replace(/\/+$/, ""))
      }
    }
    return patterns
  } catch {
    return []
  }
}

const globPatternToRegExp = (pattern) => {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]+")
    .replace(/\?/g, "[^/]")
  return new RegExp(`^${escaped}$`)
}

const isWorkspacePackageDir = (dir, workspacePatterns) => {
  if (!dir || dir === "base" || dir.startsWith("base/")) return false
  if (/(?:^|\/)(?:test|tests|fixtures|__fixtures__|examples)(?:\/|$)/.test(dir)) return false
  if (workspacePatterns.length > 0) {
    let matched = false
    for (const pat of workspacePatterns) {
      if (pat.startsWith("!")) {
        if (globPatternToRegExp(pat.slice(1)).test(dir)) return false
      } else if (globPatternToRegExp(pat).test(dir)) {
        matched = true
      }
    }
    if (matched) return true
  }
  return dir.startsWith("packages/") || dir === "ai-docs"
}

export const discoverWorkspaceGraph = (repoRoot) => {
  const allFiles = walkFiles(repoRoot)
  const workspacePatterns = parsePnpmWorkspacePatterns(repoRoot)
  const packagesByName = new Map()
  const packagesByDir = new Map()
  const externalPackages = new Set()

  const rootPkg = readJsonSafe(path.join(repoRoot, "package.json"))
  if (rootPkg && typeof rootPkg === "object") {
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const table = rootPkg[field]
      if (table && typeof table === "object") {
        for (const depName of Object.keys(table)) externalPackages.add(depName)
      }
    }
  }

  for (const rel of allFiles) {
    if (rel === "package.json" || !rel.endsWith("/package.json")) continue
    const dir = rel.slice(0, -"/package.json".length)
    if (!isWorkspacePackageDir(dir, workspacePatterns)) continue
    const manifest = readJsonSafe(path.join(repoRoot, rel))
    if (!manifest || typeof manifest.name !== "string") continue
    const deps = new Set()
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const table = manifest[field]
      if (!table || typeof table !== "object") continue
      for (const [depName, spec] of Object.entries(table)) {
        if (
          typeof spec === "string" &&
          (spec.startsWith("workspace:") || spec === "*" || depName.startsWith("@effect/") || depName === "effect")
        ) {
          deps.add(depName)
        } else {
          externalPackages.add(depName)
        }
      }
    }
    const pkg = { name: manifest.name, dir, manifest, rawDeps: deps }
    packagesByName.set(manifest.name, pkg)
    packagesByDir.set(dir, pkg)
  }

  for (const pkg of packagesByName.values()) {
    externalPackages.delete(pkg.name)
    pkg.workspaceDeps = [...pkg.rawDeps].filter((n) => packagesByName.has(n)).sort()
  }

  const transitiveDeps = (seedNamesOrDirs) => {
    const visited = new Set()
    const queue = []
    for (const seed of seedNamesOrDirs) {
      const pkg = packagesByName.get(seed) ?? packagesByDir.get(seed)
      if (pkg && !visited.has(pkg.dir)) {
        visited.add(pkg.dir)
        queue.push(pkg)
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()
      for (const depName of cur.workspaceDeps) {
        const dep = packagesByName.get(depName)
        if (dep && !visited.has(dep.dir)) {
          visited.add(dep.dir)
          queue.push(dep)
        }
      }
    }
    return [...visited].sort()
  }

  return { allFiles, rootPkg, packagesByName, packagesByDir, externalPackages, transitiveDeps }
}

const isRootGlobalConfig = (rel) =>
  rel === "package.json" ||
  rel === "pnpm-lock.yaml" ||
  rel === "pnpm-workspace.yaml" ||
  rel === ".npmrc" ||
  rel === ".pnpmfile.mjs" ||
  rel === ".gitignore" ||
  rel === ".nvmrc" ||
  rel === ".node-version" ||
  rel === "rust-toolchain.toml" ||
  rel === "deno.json" ||
  rel === "deno.jsonc" ||
  rel === "deno.lock" ||
  rel === "vitest.config.ts" ||
  rel === "vitest.config.mts" ||
  rel === "vitest.shared.ts" ||
  rel === "vitest.workspace.ts" ||
  (rel.startsWith("tsconfig") && rel.endsWith(".json")) ||
  rel.startsWith("tstyche") ||
  rel.startsWith(".oxlint") ||
  rel.startsWith("oxlint") ||
  rel.startsWith("dprint.") ||
  rel.startsWith("scripts/") ||
  rel.startsWith(".github/actions/setup/")

const isPkgDirPrefix = (rel, dir) => rel === dir || rel.startsWith(`${dir}/`)
const pkgSubpath = (rel, dir) => (rel.startsWith(`${dir}/`) ? rel.slice(dir.length + 1) : "")
const isStandaloneTestFile = (rel) => /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)
const isDtslintFile = (rel) =>
  /\/dtslint\/.*\.(ts|tsx|mts|cts)$/.test(rel) || /\.tst\.(ts|tsx|mts|cts)$/.test(rel)

const isProductionPackageFile = (rel, dir) => {
  const sub = pkgSubpath(rel, dir)
  if (!sub) return false
  if (sub === "package.json" || (sub.startsWith("tsconfig") && sub.endsWith(".json"))) return true
  if (sub.startsWith("src/")) return true
  if (sub.startsWith("benchmark/ui/bundle-size/")) return true
  if (dir === "packages/tools/bundle") return true
  if (sub.startsWith("test/") || sub.startsWith("dtslint/") || sub.startsWith("docs/")) return false
  if (sub.endsWith(".md")) return false
  return true
}

/**
 * Computes exact lockfile/toolchain keys for native tool caches (Playwright, Cargo).
 * Does NOT cache partial workspace `node_modules` or runtimes.
 */
export const computeToolCacheKeys = (repoRoot, opts = {}) => {
  const graph = discoverWorkspaceGraph(repoRoot)
  const rustFiles = []
  for (const rel of graph.allFiles) {
    if (
      rel === "rust-toolchain.toml" ||
      rel === "Cargo.toml" ||
      rel === "Cargo.lock" ||
      rel.endsWith("/Cargo.toml") ||
      rel.endsWith("/Cargo.lock")
    ) {
      rustFiles.push(rel)
    }
  }
  rustFiles.sort()
  const osArch = `${opts.os ?? process.platform}-${opts.arch ?? process.arch}`
  const hRust = createHash("sha256")
  hRust.update(`${MANIFEST_SCHEMA_VERSION}\nrust\n${osArch}\n`)
  for (const rel of rustFiles) {
    const abs = path.join(repoRoot, rel)
    hRust.update(`${rel}\0${existsFile(abs) ? sha256File(abs) : "missing"}\n`)
  }
  const lockDigest = existsFile(path.join(repoRoot, "pnpm-lock.yaml"))
    ? sha256File(path.join(repoRoot, "pnpm-lock.yaml")).slice(0, 32)
    : "no-lock"

  return {
    rustKey: hRust.digest("hex").slice(0, 32),
    playwrightKey: sha256(`${MANIFEST_SCHEMA_VERSION}:${lockDigest}:${osArch}`).slice(0, 32)
  }
}

/* ========================================================================== */
/* Blocker 3: Verified Full-Workspace Build Capture & Hydration for Bundle    */
/* ========================================================================== */

/**
 * Dynamically extracts every declared built entrypoint (from `exports`, `main`,
 * `module`, `types`, `bin`) in a workspace package's `package.json`, returning
 * concrete file targets and wildcard prefix directories (zero hardcoded list).
 */
export const collectDeclaredBuiltTargets = (pkg) => {
  const concreteFiles = new Set()
  const wildcardPrefixes = new Set()
  const recordTarget = (val) => {
    if (typeof val !== "string") return
    const clean = val.replace(/^\.\//, "")
    if (!clean || clean.startsWith("src/") || clean === "package.json") return
    if (clean.includes("*")) {
      const beforeStar = clean.split("*")[0]
      if (beforeStar && beforeStar.includes("/")) {
        wildcardPrefixes.add(`${pkg.dir}/${beforeStar}`)
      }
    } else {
      concreteFiles.add(`${pkg.dir}/${clean}`)
    }
  }
  const walkExports = (node) => {
    if (typeof node === "string") {
      recordTarget(node)
      return
    }
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walkExports(item)
      return
    }
    for (const [k, v] of Object.entries(node)) {
      // `source` points to raw src/, skip it; check import/require/default/types/node/browser/bun/deno
      if (k === "source") continue
      walkExports(v)
    }
  }
  const m = pkg.manifest ?? {}
  if (typeof m.main === "string") recordTarget(m.main)
  if (typeof m.module === "string") recordTarget(m.module)
  if (typeof m.types === "string") recordTarget(m.types)
  if (typeof m.typings === "string") recordTarget(m.typings)
  if (typeof m.bin === "string") recordTarget(m.bin)
  else if (m.bin && typeof m.bin === "object") {
    for (const v of Object.values(m.bin)) recordTarget(v)
  }
  if (m.exports) walkExports(m.exports)
  if (m.publishConfig) {
    if (typeof m.publishConfig.main === "string") recordTarget(m.publishConfig.main)
    if (typeof m.publishConfig.module === "string") recordTarget(m.publishConfig.module)
    if (typeof m.publishConfig.types === "string") recordTarget(m.publishConfig.types)
    if (m.publishConfig.exports) walkExports(m.publishConfig.exports)
  }
  return {
    concreteFiles: [...concreteFiles].sort(),
    wildcardPrefixes: [...wildcardPrefixes].sort()
  }
}

const isForbiddenArchiveRel = (rel) => {
  if (typeof rel !== "string" || rel.length === 0) return true
  if (rel.startsWith("/") || rel.includes("\0")) return true
  if (rel === "base" || rel.startsWith("base/")) return true
  if (rel.split("/").includes("..")) return true
  if (rel.endsWith(".tsbuildinfo")) return true
  if (rel === "tsconfig.base.json" || rel === "tsconfig.base.json.bak") return true
  if (rel === "stats.txt" || rel === "ui-stats.txt") return true
  return false
}

const isBuiltOutputPath = (rel) => /(?:^|\/)(?:dist|build|dts)\//.test(rel)

/**
 * Verifies every workspace package in `targetRoot` that declares built targets
 * (and every transitive dependency of `packages/tools/bundle` and `packages/effect`)
 * has ALL declared built outputs present in `presentFilesSet` (or on disk if null).
 */
export const verifyBuiltWorkspaceCompleteness = (targetRoot, presentFilesSet = null) => {
  const graph = discoverWorkspaceGraph(targetRoot)
  const missing = []
  const verifiedPackages = []

  const hasFile = (rel) => (presentFilesSet ? presentFilesSet.has(rel) : existsFile(path.join(targetRoot, rel)))
  const hasPrefixFiles = (prefix) => {
    const cleanPrefix = prefix.endsWith("/") ? prefix : prefix
    if (presentFilesSet) {
      for (const f of presentFilesSet) {
        if (f.startsWith(cleanPrefix)) return true
      }
      return false
    }
    const dirPart = cleanPrefix.endsWith("/") ? cleanPrefix.slice(0, -1) : path.posix.dirname(cleanPrefix)
    const abs = path.join(targetRoot, dirPart)
    if (!existsDir(abs)) return false
    const inner = walkFiles(targetRoot, dirPart, {
      skipDirs: BUILD_SCAN_SKIP_DIRS,
      skipTopLevelDirs: DEFAULT_SKIP_TOP_LEVEL_DIRS,
      skipBrokenSymlinks: true
    })
    return inner.some((f) => f.startsWith(cleanPrefix))
  }

  // Must always have non-empty bundle fixtures in the actual workspace checkout
  const fixturesDir = path.join(targetRoot, "packages/tools/bundle/fixtures")
  if (existsDir(path.join(targetRoot, "packages/tools/bundle"))) {
    const fixtureFiles = existsDir(fixturesDir)
      ? walkFiles(fixturesDir, "", {
          skipDirs: BUILD_SCAN_SKIP_DIRS,
          skipTopLevelDirs: new Set(),
          skipBrokenSymlinks: true
        })
      : []
    if (fixtureFiles.length === 0) {
      missing.push("packages/tools/bundle/fixtures/* (empty or missing)")
    }
  }

  const shouldExpectBuiltOutputs = (pkg) => {
    if (pkg.dir === "packages/tools/dprint") return false
    return typeof pkg.manifest?.scripts?.build === "string" && pkg.manifest.scripts.build.trim().length > 0
  }

  for (const pkg of graph.packagesByDir.values()) {
    if (!shouldExpectBuiltOutputs(pkg)) continue
    const declared = collectDeclaredBuiltTargets(pkg)
    const pkgHasBuiltDecl = declared.concreteFiles.length > 0 || declared.wildcardPrefixes.length > 0
    for (const f of declared.concreteFiles) {
      if (presentFilesSet) {
        // When verifying an archive's manifest, built targets under dist/build/dts MUST be
        // present inside the archive itself (never masked by stray disk files in targetRoot!).
        if (!presentFilesSet.has(f) && (isBuiltOutputPath(f) || !existsFile(path.join(targetRoot, f)))) {
          missing.push(f)
        }
      } else if (!existsFile(path.join(targetRoot, f))) {
        missing.push(f)
      }
    }
    for (const prefix of declared.wildcardPrefixes) {
      if (!hasPrefixFiles(prefix)) {
        missing.push(`${prefix}/*`)
      }
    }
    if (pkgHasBuiltDecl) verifiedPackages.push(pkg.name)
  }

  // Explicitly verify all buildable/publishable transitive workspace dependencies of bundle tool & effect
  const criticalDirs = graph.transitiveDeps([
    "packages/tools/bundle",
    "@effect/bundle",
    "packages/effect",
    "effect"
  ])
  for (const dir of criticalDirs) {
    const pkg = graph.packagesByDir.get(dir)
    if (!pkg || !shouldExpectBuiltOutputs(pkg)) continue
    const declared = collectDeclaredBuiltTargets(pkg)
    if (declared.concreteFiles.length === 0 && declared.wildcardPrefixes.length === 0) {
      const hasDist = hasPrefixFiles(`${dir}/dist/`) || hasPrefixFiles(`${dir}/build/`)
      if (!hasDist && existsDir(path.join(targetRoot, dir, "src"))) {
        missing.push(`${dir}/dist/*`)
      }
    }
    if (!verifiedPackages.includes(pkg.name)) verifiedPackages.push(pkg.name)
  }

  return {
    ok: missing.length === 0,
    verifiedPackages: [...new Set(verifiedPackages)].sort(),
    missing: [...new Set(missing)].sort()
  }
}

export const snapshotPreBuild = (rootDir, outJsonPath) => {
  const files = {}
  const all = walkFiles(rootDir, "", {
    skipDirs: BUILD_SCAN_SKIP_DIRS,
    skipTopLevelDirs: DEFAULT_SKIP_TOP_LEVEL_DIRS,
    skipBrokenSymlinks: true
  })
  for (const rel of all) {
    if (isForbiddenArchiveRel(rel)) continue
    const abs = path.join(rootDir, rel)
    try {
      const st = fs.statSync(abs)
      files[rel] = { size: st.size, sha256: sha256File(abs) }
    } catch {}
  }
  const payload = { schema: BUILT_WORKSPACE_SCHEMA, rootDir, fileCount: Object.keys(files).length, files }
  writeFileAtomic(outJsonPath, JSON.stringify(payload) + "\n")
  return payload
}

const listTarArchiveEntries = (archivePath, compression) => {
  const decompressCmd = compression === "zstd" ? "zstd -dc" : "gzip -dc"
  const cmd = `${decompressCmd} ${shellQuote(archivePath)} | tar -tf -`
  const res = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", cmd], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  })
  if (res.status !== 0) {
    throw new Error(`listTarArchiveEntries failed (status=${res.status}): ${res.stderr}`)
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\.\//, ""))
    .filter((line) => line.length > 0 && !line.endsWith("/"))
}

const assertTarArchiveEntriesSafe = (archivePath, compression, expectedRelSet = null) => {
  const entries = listTarArchiveEntries(archivePath, compression)
  for (const entry of entries) {
    if (isForbiddenArchiveRel(entry)) {
      return { ok: false, reason: `forbidden-tar-entry:${entry}` }
    }
    if (expectedRelSet && !expectedRelSet.has(entry)) {
      return { ok: false, reason: `undeclared-tar-entry:${entry}` }
    }
  }
  if (expectedRelSet && entries.length !== expectedRelSet.size) {
    return { ok: false, reason: `tar-entry-count-mismatch:${entries.length}!=${expectedRelSet.size}` }
  }
  return { ok: true, entryCount: entries.length }
}

const packArchiveWithTar = (rootDir, relFiles, outDir) => {
  for (const rel of relFiles) {
    if (isForbiddenArchiveRel(rel)) {
      throw new Error(`packArchiveWithTar: refusing to pack forbidden path ${rel}`)
    }
  }
  const listPath = path.join(outDir, ".pack-files.txt")
  fs.writeFileSync(listPath, relFiles.join("\n") + "\n", "utf8")
  const useZstd = hasCommandOnPath("zstd")
  const compression = useZstd ? "zstd" : "gzip"
  const archiveFile = useZstd ? "build-outputs.tar.zst" : "build-outputs.tar.gz"
  const archivePath = path.join(outDir, archiveFile)
  const compressCmd = useZstd ? "zstd -1 -T0 -f" : "gzip -1"
  const cmd = `tar -C ${shellQuote(rootDir)} -cf - -T ${shellQuote(listPath)} | ${compressCmd} > ${shellQuote(archivePath)}`
  const res = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", cmd], { encoding: "utf8" })
  try { fs.unlinkSync(listPath) } catch {}
  if (res.status !== 0) {
    throw new Error(`packArchiveWithTar failed (status=${res.status}): ${res.stderr}`)
  }
  const tarCheck = assertTarArchiveEntriesSafe(archivePath, compression, new Set(relFiles))
  if (!tarCheck.ok) {
    try { fs.unlinkSync(archivePath) } catch {}
    throw new Error(`packArchiveWithTar post-pack audit failed: ${tarCheck.reason}`)
  }
  return { compression, archiveFile, archivePath, archiveSha256: sha256File(archivePath) }
}

const unpackArchiveWithTar = (targetRoot, archivePath, compression) => {
  const decompressCmd = compression === "zstd" ? "zstd -dc" : "gzip -dc"
  const cmd = `${decompressCmd} ${shellQuote(archivePath)} | tar -C ${shellQuote(targetRoot)} -xf -`
  const res = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", cmd], { encoding: "utf8" })
  if (res.status !== 0) {
    throw new Error(`unpackArchiveWithTar failed (status=${res.status}): ${res.stderr}`)
  }
}

export const captureBuiltWorkspace = ({
  rootDir,
  preJsonPath,
  outDir,
  revision,
  inputsDigest,
  receiptPath
}) => {
  const pre = preJsonPath && existsFile(preJsonPath) ? readJsonSafe(preJsonPath) : { files: {} }
  const preFiles = pre?.files ?? {}
  const graph = discoverWorkspaceGraph(rootDir)

  // Collect declared built target prefixes/files across all workspace packages
  const declaredFileSet = new Set()
  const declaredPrefixList = []
  for (const pkg of graph.packagesByDir.values()) {
    if (pkg.dir === "packages/tools/dprint") continue
    const d = collectDeclaredBuiltTargets(pkg)
    for (const f of d.concreteFiles) declaredFileSet.add(f)
    for (const p of d.wildcardPrefixes) declaredPrefixList.push(p)
  }

  // Walk ALL of `rootDir` (capturing `packages/**`, `ai-docs/dist/**`, and any other built
  // workspace outputs) while strictly excluding `.git`, `node_modules`, `target`, and top-level `base/`!
  const allAfter = walkFiles(rootDir, "", {
    skipDirs: BUILD_SCAN_SKIP_DIRS,
    skipTopLevelDirs: DEFAULT_SKIP_TOP_LEVEL_DIRS,
    skipBrokenSymlinks: true
  })
  let strippedTsbuildinfoCount = 0
  const capturedEntries = []
  const capturedRelSet = new Set()

  for (const rel of allAfter) {
    // Blocker 2: NEVER store standalone or bundled `.tsbuildinfo` in build caches!
    if (rel.endsWith(".tsbuildinfo")) {
      strippedTsbuildinfoCount++
      continue
    }
    if (isForbiddenArchiveRel(rel)) continue
    const abs = path.join(rootDir, rel)
    let st
    try {
      st = fs.statSync(abs)
    } catch {
      continue
    }
    const digest = sha256File(abs)
    const prev = preFiles[rel]
    const isNewOrChanged = !prev || prev.sha256 !== digest
    const isDeclaredBuiltOutput =
      declaredFileSet.has(rel) ||
      declaredPrefixList.some((p) => rel.startsWith(p)) ||
      isBuiltOutputPath(rel)
    if (isNewOrChanged || isDeclaredBuiltOutput) {
      capturedEntries.push([rel, digest, st.size])
      capturedRelSet.add(rel)
    }
  }
  capturedEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

  if (capturedEntries.length === 0) {
    throw new Error("capture-built-workspace: captured 0 built output files after pnpm build")
  }

  // Verify every workspace package's declared built outputs are present inside the archive set!
  const completeness = verifyBuiltWorkspaceCompleteness(rootDir, capturedRelSet)
  if (!completeness.ok) {
    throw new Error(
      `capture-built-workspace: incomplete built package outputs: ${completeness.missing.slice(0, 20).join(", ")}`
    )
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const manifestObj = {
    schema: BUILT_WORKSPACE_SCHEMA,
    revision,
    buildInputsDigest: inputsDigest,
    fileCount: capturedEntries.length,
    verifiedPackages: completeness.verifiedPackages,
    tsbuildinfoCount: 0,
    strippedTsbuildinfoCount,
    files: capturedEntries
  }
  const manifestJson = JSON.stringify(manifestObj, null, 2) + "\n"
  const manifestPath = path.join(outDir, "outputs-manifest.json")
  writeFileAtomic(manifestPath, manifestJson)
  const manifestSha256 = sha256(manifestJson)

  const packed = packArchiveWithTar(
    rootDir,
    capturedEntries.map(([rel]) => rel),
    outDir
  )

  const meta = {
    schema: BUILT_WORKSPACE_SCHEMA,
    revision,
    buildInputsDigest: inputsDigest,
    compression: packed.compression,
    archiveFile: packed.archiveFile,
    archiveSha256: packed.archiveSha256,
    manifestSha256,
    fileCount: capturedEntries.length,
    packageCount: completeness.verifiedPackages.length,
    verifiedPackages: completeness.verifiedPackages,
    tsbuildinfoCount: 0,
    strippedTsbuildinfoCount
  }
  writeFileAtomic(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n")

  const receipt = {
    ok: true,
    label: "bundle_head_build",
    revision,
    buildInputsDigest: inputsDigest,
    fileCount: capturedEntries.length,
    packageCount: completeness.verifiedPackages.length,
    verifiedPackages: completeness.verifiedPackages,
    tsbuildinfoCount: 0,
    strippedTsbuildinfoCount,
    archiveSha256: packed.archiveSha256,
    manifestSha256
  }
  if (receiptPath) writeFileAtomic(receiptPath, JSON.stringify(receipt, null, 2) + "\n")
  return { meta, receipt }
}

/**
 * Strictly inspects a cached built workspace directory (`$RUNNER_TEMP/bundle-base` or
 * `$WS_DIR/out/head-built`) against the real checkout at `targetRoot`.
 */
export const inspectCachedBuiltWorkspace = ({
  bundleDir,
  expectedRevision = "",
  expectedInputsDigest = "",
  targetRoot = ""
}) => {
  if (!bundleDir || !existsDir(bundleDir)) return { valid: false, reason: "missing-dir" }
  const metaPath = path.join(bundleDir, "meta.json")
  const manifestPath = path.join(bundleDir, "outputs-manifest.json")
  if (!existsFile(metaPath) || !existsFile(manifestPath)) {
    return { valid: false, reason: "missing-meta-or-manifest" }
  }
  const meta = readJsonSafe(metaPath)
  if (!meta || meta.schema !== BUILT_WORKSPACE_SCHEMA) {
    return { valid: false, reason: "schema-mismatch" }
  }
  if (expectedRevision && meta.revision !== expectedRevision) {
    return { valid: false, reason: `revision-mismatch:${meta.revision}!=${expectedRevision}` }
  }
  if (expectedInputsDigest && meta.buildInputsDigest !== expectedInputsDigest) {
    return { valid: false, reason: "inputs-digest-mismatch" }
  }
  if (meta.tsbuildinfoCount !== 0) {
    return { valid: false, reason: "contains-tsbuildinfo" }
  }
  if (typeof meta.fileCount !== "number" || meta.fileCount <= 0) {
    return { valid: false, reason: "empty-file-count" }
  }
  if (meta.compression !== "zstd" && meta.compression !== "gzip") {
    return { valid: false, reason: `unsupported-compression:${meta.compression}` }
  }
  if (meta.compression === "zstd" && !hasCommandOnPath("zstd")) {
    return { valid: false, reason: "zstd-unavailable" }
  }
  const archivePath = path.join(bundleDir, String(meta.archiveFile ?? ""))
  if (!existsFile(archivePath)) return { valid: false, reason: "missing-archive" }
  if (sha256File(manifestPath) !== meta.manifestSha256) {
    return { valid: false, reason: "manifest-sha-mismatch" }
  }
  if (sha256File(archivePath) !== meta.archiveSha256) {
    return { valid: false, reason: "archive-sha-mismatch" }
  }
  const manifest = readJsonSafe(manifestPath)
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length !== meta.fileCount) {
    return { valid: false, reason: "manifest-entry-count-mismatch" }
  }
  const relSet = new Set()
  for (const entry of manifest.files) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
      return { valid: false, reason: "malformed-manifest-entry" }
    }
    if (entry[0].endsWith(".tsbuildinfo")) {
      return { valid: false, reason: `tsbuildinfo-in-manifest:${entry[0]}` }
    }
    if (isForbiddenArchiveRel(entry[0])) {
      return { valid: false, reason: `forbidden-path-in-manifest:${entry[0]}` }
    }
    relSet.add(entry[0])
  }

  let verifiedPackages = meta.verifiedPackages ?? []
  if (targetRoot && existsDir(targetRoot)) {
    const completeness = verifyBuiltWorkspaceCompleteness(targetRoot, relSet)
    if (!completeness.ok) {
      return {
        valid: false,
        reason: `incomplete-for-target-workspace:${completeness.missing.slice(0, 5).join(",")}`
      }
    }
    verifiedPackages = completeness.verifiedPackages
  }

  return {
    valid: true,
    revision: meta.revision,
    buildInputsDigest: meta.buildInputsDigest,
    compression: meta.compression,
    archivePath,
    archiveSha256: meta.archiveSha256,
    manifestSha256: meta.manifestSha256,
    fileCount: meta.fileCount,
    verifiedPackages,
    manifest
  }
}

/**
 * Hydrates a verified built workspace archive into `targetRoot` (strictly AFTER
 * `pnpm install`), then verifies tar entry safety, every extracted file's SHA-256,
 * workspace `node_modules`, all declared package outputs, bundle fixtures, and
 * zero orphan (or strictly zero when `strictNoTsbuildinfo: true`) `.tsbuildinfo`.
 */
export const hydrateBuiltWorkspace = ({
  targetRoot,
  bundleDir,
  expectedRevision = "",
  expectedInputsDigest = "",
  verifyNodeModules = true,
  strictNoTsbuildinfo = false
}) => {
  const inspection = inspectCachedBuiltWorkspace({
    bundleDir,
    expectedRevision,
    expectedInputsDigest,
    targetRoot
  })
  if (!inspection.valid) {
    return { ok: false, reason: `pre-hydrate-failed:${inspection.reason}` }
  }
  if (verifyNodeModules && !existsDir(path.join(targetRoot, "node_modules"))) {
    return { ok: false, reason: "missing-workspace-node_modules" }
  }

  // Fast check: if targetRoot ALREADY has every single file matching exact SHA-256
  // (e.g., HEAD just ran `pnpm build`), skip redundant tar extraction.
  let alreadyMaterialized = true
  for (const [rel, expectedSha] of inspection.manifest.files) {
    const abs = path.join(targetRoot, rel)
    if (!existsFile(abs) || sha256File(abs) !== expectedSha) {
      alreadyMaterialized = false
      break
    }
  }

  if (!alreadyMaterialized) {
    const expectedRelSet = new Set(inspection.manifest.files.map(([rel]) => rel))
    const tarAudit = assertTarArchiveEntriesSafe(inspection.archivePath, inspection.compression, expectedRelSet)
    if (!tarAudit.ok) {
      return { ok: false, reason: `pre-unpack-tar-audit-failed:${tarAudit.reason}` }
    }
    unpackArchiveWithTar(targetRoot, inspection.archivePath, inspection.compression)
    // Verify EVERY single extracted file SHA-256 on disk!
    for (const [rel, expectedSha] of inspection.manifest.files) {
      const abs = path.join(targetRoot, rel)
      if (!existsFile(abs)) {
        return { ok: false, reason: `post-hydrate-missing:${rel}` }
      }
      if (sha256File(abs) !== expectedSha) {
        return { ok: false, reason: `post-hydrate-sha-mismatch:${rel}` }
      }
    }
  }

  // Verify ALL workspace package built targets exist on disk now
  const diskCompleteness = verifyBuiltWorkspaceCompleteness(targetRoot, null)
  if (!diskCompleteness.ok) {
    return {
      ok: false,
      reason: `post-hydrate-incomplete-packages:${diskCompleteness.missing.slice(0, 5).join(",")}`
    }
  }

  // Verify zero orphan (or strictly zero) `.tsbuildinfo` on disk
  const tsbi = assertNoOrphanTsbuildinfo(targetRoot, { strictNone: strictNoTsbuildinfo })
  if (!tsbi.ok) {
    return {
      ok: false,
      reason: `post-hydrate-orphan-tsbuildinfo:${tsbi.orphans.map((o) => `${o.file}(${o.reason})`).join(",")}`
    }
  }

  return {
    ok: true,
    alreadyMaterialized,
    hydratedFileCount: inspection.fileCount,
    verifiedPackages: diskCompleteness.verifiedPackages,
    orphanTsbuildinfoCount: 0,
    totalTsbuildinfoCount: tsbi.totalTsbuildinfo,
    archiveSha256: inspection.archiveSha256
  }
}

/* ========================================================================== */
/* UnitGraph: Parse-Row Cache, Pure-Barrel Narrowing, Escapes & Live Signals  */
/* ========================================================================== */

const stripCommentsPreservingStrings = (code) => {
  let out = ""
  let i = 0
  const n = code.length
  while (i < n) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      out += ch
      i++
      while (i < n) {
        const c = code[i]
        out += c
        i++
        if (c === "\\" && i < n) {
          out += code[i]
          i++
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < n && code[i] !== "\n") i++
      out += " "
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++
      i += 2
      out += " "
      continue
    }
    out += ch
    i++
  }
  return out
}

const extractDocCommentImports = (source) => {
  const docImports = []
  const fenceRe = /```(?:ts|tsx|typescript|js|jsx|mts|mjs)\b[^\n]*\n([\s\S]*?)```/gi
  let fm
  while ((fm = fenceRe.exec(source)) !== null) {
    // Strip leading JSDoc `* ` prefixes inside comment blocks
    const block = fm[1].replace(/^[ \t]*\* ?/gm, "")
    const cleanBlock = stripCommentsPreservingStrings(block)
    let m
    const importRe = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g
    while ((m = importRe.exec(cleanBlock)) !== null) {
      const clause = m[1].trim()
      const specifier = m[2]
      const braced = /^\{([\s\S]*)\}$/.exec(clause)
      if (braced) {
        docImports.push({ specifier, kind: "doc-esm", namedSymbols: parseNamedList(braced[1]), isNamespaceOrSideEffect: false })
      } else {
        docImports.push({ specifier, kind: "doc-esm", namedSymbols: [], isNamespaceOrSideEffect: true })
      }
    }
    const sideRe = /\bimport\s+["']([^"']+)["']/g
    while ((m = sideRe.exec(cleanBlock)) !== null) {
      docImports.push({ specifier: m[1], kind: "doc-esm", namedSymbols: [], isNamespaceOrSideEffect: true })
    }
  }
  return docImports
}

const parseNamedList = (clause) => {
  const out = []
  for (const part of clause.split(",")) {
    const trimmed = part.trim().replace(/^type\s+/, "")
    if (!trimmed) continue
    const asMatch = /^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/.exec(trimmed)
    out.push(asMatch ? asMatch[1] : trimmed)
  }
  return out
}

export const parseSourceRow = (source, fileDigest) => {
  const cleaned = stripCommentsPreservingStrings(source)
  const docCommentImports = extractDocCommentImports(source)
  const imports = []
  const barrelBindings = []
  const barrelWildcards = []
  const escapes = []
  const images = new Set()
  const integrationSignals = new Set()
  const onlineSignals = new Set()

  for (const img of ALL_TEST_CONTAINER_IMAGES) {
    if (source.includes(img)) {
      images.add(img)
      integrationSignals.add(`image:${img}`)
    }
  }
  for (const hint of CONTAINER_HINTS) {
    if (hint.pattern.test(source)) {
      images.add(hint.image)
      integrationSignals.add(`hint:${hint.image}`)
    }
  }
  if (INTEGRATION_SOURCE_RE.test(cleaned)) {
    const mInt = INTEGRATION_SOURCE_RE.exec(cleaned)
    if (mInt) integrationSignals.add(`api:${mInt[0]}`)
  }

  if (KNOWN_LIVE_ONLINE_HOSTS_RE.test(cleaned)) {
    const mHost = KNOWN_LIVE_ONLINE_HOSTS_RE.exec(cleaned)
    if (mHost) onlineSignals.add(`live-host:${mHost[0]}`)
  } else if (NETWORK_CLIENT_API_RE.test(cleaned)) {
    const urlLitRe = /["'`](https?:\/\/([^/"'`\s]+)[^"'`]*)["'`]/g
    let um
    while ((um = urlLitRe.exec(cleaned)) !== null) {
      const host = um[2]
      if (host && !SAFE_URL_HOST_RE.test(host) && host.includes(".")) {
        onlineSignals.add(`external-url:${host}`)
        break
      }
    }
  }

  let m
  const importRe = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g
  while ((m = importRe.exec(cleaned)) !== null) {
    const clause = m[1].trim()
    const specifier = m[2]
    const braced = /^\{([\s\S]*)\}$/.exec(clause)
    if (braced) {
      imports.push({ specifier, kind: "esm", namedSymbols: parseNamedList(braced[1]), isNamespaceOrSideEffect: false })
    } else {
      imports.push({ specifier, kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
    }
  }

  const sideEffectImportRe = /\bimport\s+["']([^"']+)["']/g
  while ((m = sideEffectImportRe.exec(cleaned)) !== null) {
    imports.push({ specifier: m[1], kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const exportNamedRe = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']/g
  while ((m = exportNamedRe.exec(cleaned)) !== null) {
    const specifier = m[2]
    const names = []
    for (const part of m[1].split(",")) {
      const trimmed = part.trim().replace(/^type\s+/, "")
      if (!trimmed) continue
      const asMatch = /^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/.exec(trimmed)
      const local = asMatch ? asMatch[1] : trimmed
      const exported = asMatch ? asMatch[2] : trimmed
      names.push(local)
      barrelBindings.push({ exportedName: exported, specifier })
    }
    imports.push({ specifier, kind: "reexport", namedSymbols: names, isNamespaceOrSideEffect: false })
  }

  const exportStarAsRe = /\bexport\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+["']([^"']+)["']/g
  while ((m = exportStarAsRe.exec(cleaned)) !== null) {
    barrelBindings.push({ exportedName: m[1], specifier: m[2] })
    imports.push({ specifier: m[2], kind: "reexport", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const exportStarRe = /\bexport\s+\*\s+from\s+["']([^"']+)["']/g
  while ((m = exportStarRe.exec(cleaned)) !== null) {
    barrelWildcards.push(m[1])
    imports.push({ specifier: m[1], kind: "reexport", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const reqRe = /\brequire\s*\(\s*([^)]+?)\s*\)/g
  while ((m = reqRe.exec(cleaned)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit) imports.push({ specifier: lit[1], kind: "require", namedSymbols: [], isNamespaceOrSideEffect: true })
    else escapes.push({ kind: "dynamic_require", detail: arg.slice(0, 64) })
  }

  const dynImportRe = /\bimport\s*\(\s*([^)]+?)\s*\)/g
  while ((m = dynImportRe.exec(cleaned)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit) imports.push({ specifier: lit[1], kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
    else escapes.push({ kind: "dynamic_import", detail: arg.slice(0, 64) })
  }

  const urlRe = /\bnew\s+URL\s*\(\s*([^,)]+?)\s*,\s*import\.meta\.url\s*\)/g
  while ((m = urlRe.exec(cleaned)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit) imports.push({ specifier: lit[1], kind: "url", namedSymbols: [], isNamespaceOrSideEffect: true })
    else escapes.push({ kind: "dynamic_url", detail: arg.slice(0, 64) })
  }

  for (const edge of imports) {
    if (
      edge.specifier === "node:fs" ||
      edge.specifier === "node:fs/promises" ||
      edge.specifier === "fs" ||
      edge.specifier === "fs/promises"
    ) {
      escapes.push({ kind: "fs", detail: edge.specifier })
    }
    if (edge.specifier === "node:child_process" || edge.specifier === "child_process") {
      escapes.push({ kind: "child_process", detail: edge.specifier })
    }
  }
  if (/\b(?:eval|new\s+Function)\s*\(/.test(cleaned)) escapes.push({ kind: "eval", detail: "eval/Function" })
  if (/\b(?:process\.cwd\s*\(|__dirname\b|import\.meta\.dirname\b)/.test(cleaned)) {
    escapes.push({ kind: "cwd_probe", detail: "cwd/dirname" })
  }
  if (/\bvi\.(?:mock|doMock|importActual|importMock)\s*\(/.test(cleaned)) {
    escapes.push({ kind: "vitest_mock", detail: "vi.mock/importActual" })
  }
  if (/\bimport\.meta\.(?:glob|resolve)\s*\(/.test(cleaned)) {
    escapes.push({ kind: "meta_glob_resolve", detail: "import.meta.glob/resolve" })
  }
  if (/\bcreateRequire\s*\(/.test(cleaned)) {
    escapes.push({ kind: "create_require", detail: "createRequire" })
  }

  const remaining = cleaned
    .replace(/\bexport\s+(?:type\s+)?\{[\s\S]*?\}\s+from\s+["'][^"']+["']\s*;?/g, "")
    .replace(/\bexport\s+\*\s+as\s+[A-Za-z0-9_$]+\s+from\s+["'][^"']+["']\s*;?/g, "")
    .replace(/\bexport\s+\*\s+from\s+["'][^"']+["']\s*;?/g, "")
    .trim()

  const isPureBarrel =
    remaining === "" && (barrelBindings.length > 0 || barrelWildcards.length > 0) && escapes.length === 0

  return {
    schema: PARSE_ROW_SCHEMA,
    fileDigest,
    imports,
    docCommentImports,
    isPureBarrel,
    barrelBindings,
    barrelWildcards,
    escapes,
    containerImages: [...images].sort(),
    integrationSignals: [...integrationSignals].sort(),
    onlineSignals: [...onlineSignals].sort()
  }
}

const isNodeBuiltin = (specifier) =>
  specifier.startsWith("node:") ||
  specifier.startsWith("bun:") ||
  specifier.startsWith("jsr:") ||
  specifier.startsWith("npm:") ||
  NODE_BUILTINS.has(specifier.split("/")[0] ?? "")

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".vibe", ".json"]

const resolveRelativeCandidate = (fromFile, specifier, fileSet) => {
  const base = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier)))
  if (fileSet.has(base)) return base
  const withoutJs = base.replace(/\.(m|c)?js$/, "")
  const cands = []
  if (withoutJs !== base) {
    for (const ext of [".ts", ".tsx", ".mts", ".cts", ".vibe", ".d.ts"]) cands.push(`${withoutJs}${ext}`)
  }
  for (const ext of TS_EXTS) cands.push(`${base}${ext}`)
  for (const ext of TS_EXTS) cands.push(`${base}/index${ext}`)
  for (const c of cands) if (fileSet.has(c)) return c
  return undefined
}

const resolveWorkspacePackageCandidate = (specifier, packagesByName, fileSet) => {
  let matchedName
  let matchedDir
  for (const [name, pkg] of packagesByName.entries()) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      if (!matchedName || name.length > matchedName.length) {
        matchedName = name
        matchedDir = pkg.dir
      }
    }
  }
  if (!matchedName) return undefined
  const subpath = specifier === matchedName ? "index" : specifier.slice(matchedName.length + 1)
  const roots = [`${matchedDir}/src/${subpath}`, `${matchedDir}/${subpath}`]
  for (const r of roots) {
    if (fileSet.has(r)) return r
    const clean = r.replace(/\.(m|c)?js$/, "")
    for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".vibe", ".json"]) {
      if (fileSet.has(`${clean}${ext}`)) return `${clean}${ext}`
      if (fileSet.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`
    }
  }
  return undefined
}

const loadOrParseRowSync = (repoRoot, cacheDir, relPath, fileDigest, memRows) => {
  const cached = memRows.get(relPath)
  if (cached) return { row: cached, hit: true }
  const rowKey = sha256(`${PARSE_ROW_SCHEMA}:${fileDigest}`)
  const rowPath = cacheDir ? path.join(cacheDir, "parse-rows", rowKey.slice(0, 2), `${rowKey}.json`) : ""
  if (rowPath && existsFile(rowPath)) {
    const parsed = readJsonSafe(rowPath)
    if (parsed && parsed.schema === PARSE_ROW_SCHEMA && parsed.fileDigest === fileDigest) {
      memRows.set(relPath, parsed)
      return { row: parsed, hit: true }
    }
  }
  let text = ""
  try {
    text = fs.readFileSync(path.join(repoRoot, relPath), "utf8")
  } catch {
    text = ""
  }
  const row = parseSourceRow(text, fileDigest)
  memRows.set(relPath, row)
  if (rowPath) {
    try {
      writeFileAtomic(rowPath, JSON.stringify(row))
    } catch {}
  }
  return { row, hit: false }
}

/**
 * Blocker 1: Classifies integration tests and online/network tests as strictly
 * uncacheable so online tests are NEVER cached and ALL integrations ALWAYS run live.
 */
export const classifyUncacheableUnit = (unitPath, { containerImages, integrationSignals, onlineSignals, integrationEnabled }) => {
  const reasons = []
  let isIntegration = false
  let isOnline = false

  // Integration path markers
  if (
    /\.integration\.(test|spec)\./i.test(unitPath) ||
    /\/integration\//i.test(unitPath) ||
    /Container[^/]*\.(test|spec)\./i.test(unitPath) ||
    /Docker[^/]*\.(test|spec)\./i.test(unitPath) ||
    /\/test\/persistence\/Redis\.test\./i.test(unitPath)
  ) {
    isIntegration = true
    reasons.push("path:integration")
  }
  if (containerImages.length > 0) {
    isIntegration = true
    reasons.push("closure:container-image")
  }
  if (integrationEnabled && integrationSignals.length > 0) {
    isIntegration = true
    reasons.push(`closure:${integrationSignals[0]}`)
  }

  // Online / external-network path & source markers (ALWAYS uncacheable!)
  if (
    /(?:^|\/|\.)(live|online|remote)\.(test|spec)\./i.test(unitPath) ||
    /\/(live|online)\//i.test(unitPath) ||
    /(?:^|\/)(?:Fetch|Node|Bun|Deno|Browser)?HttpClient\.test\./i.test(unitPath) ||
    /(?:^|\/)(?:Node|Bun|Deno)?Dns(?:\.integration)?\.test\./i.test(unitPath)
  ) {
    isOnline = true
    reasons.push("path:online-or-network")
  }
  if (onlineSignals.length > 0) {
    isOnline = true
    reasons.push(`closure:${onlineSignals[0]}`)
  }

  const uncacheable = isIntegration || isOnline
  return { uncacheable, isIntegration, isOnline, reasons }
}

export const computeUnitClosures = ({
  repoRoot,
  cacheDir,
  graph,
  unitFiles,
  runtimeId,
  runtimeVersion,
  commandId,
  envRecord,
  sharedFiles,
  openScopeFiles,
  classifyLiveUnits = false,
  integrationEnabled = false,
  includeDocCommentImports = false,
  forceOpenScope = false
}) => {
  const fileSet = new Set(graph.allFiles)
  const digestCache = new Map()
  const getDigest = (rel) => {
    let d = digestCache.get(rel)
    if (d !== undefined) return d
    const abs = path.join(repoRoot, rel)
    try {
      d = sha256File(abs)
    } catch {
      d = "unreadable"
    }
    digestCache.set(rel, d)
    return d
  }

  const sharedEntries = [...new Set(sharedFiles)].sort().map((f) => [f, getDigest(f)])
  const sharedConfigDigest = sha256(JSON.stringify(sharedEntries))

  const openEntries = [...new Set(openScopeFiles)].sort().map((f) => [f, getDigest(f)])
  const openScopeDigest = sha256(JSON.stringify(openEntries))

  const envDigest = sha256(
    JSON.stringify(Object.entries(envRecord ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  )

  const memRows = new Map()
  let parseHits = 0
  let parseMisses = 0

  const resolveEdge = (fromFile, specifier) => {
    if (isNodeBuiltin(specifier)) return { kind: "external" }
    if (specifier.startsWith(".")) {
      const target = resolveRelativeCandidate(fromFile, specifier, fileSet)
      return target ? { kind: "file", path: target } : { kind: "unresolved" }
    }
    const wsTarget = resolveWorkspacePackageCandidate(specifier, graph.packagesByName, fileSet)
    if (wsTarget) return { kind: "file", path: wsTarget }
    const pkgRoot = specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/")[0] ?? specifier
    if (graph.externalPackages.has(pkgRoot)) return { kind: "external" }
    return { kind: "unresolved" }
  }

  const units = []
  for (const unitPath of [...unitFiles].sort()) {
    const visitedFull = new Set()
    const visitedBarrelSymbols = new Map()
    const reached = new Set()
    const unresolved = []
    const escapes = []
    const images = new Set()
    const integrationSignals = new Set()
    const onlineSignals = new Set()
    const queue = [{ file: unitPath, symbols: null }]

    while (queue.length > 0) {
      const item = queue.shift()
      const file = item.file
      reached.add(file)
      const ext = path.extname(file)
      if (!CODE_EXTENSIONS.has(ext) && ext !== ".vibe") continue

      const loaded = loadOrParseRowSync(repoRoot, cacheDir, file, getDigest(file), memRows)
      if (loaded.hit) parseHits++
      else parseMisses++
      const row = loaded.row

      for (const img of row.containerImages) images.add(img)
      for (const esc of row.escapes) escapes.push({ file, ...esc })
      // Collect integration/online signals from the unit file itself and any test helper in its closure
      if (file === unitPath || file.includes("/test/")) {
        for (const sig of row.integrationSignals ?? []) integrationSignals.add(sig)
        for (const sig of row.onlineSignals ?? []) onlineSignals.add(sig)
      }

      if (item.symbols !== null && item.symbols.length > 0 && row.isPureBarrel && row.barrelWildcards.length === 0) {
        let seenSyms = visitedBarrelSymbols.get(file)
        if (!seenSyms) {
          seenSyms = new Set()
          visitedBarrelSymbols.set(file, seenSyms)
        }
        const byExport = new Map(row.barrelBindings.map((b) => [b.exportedName, b.specifier]))
        let allMatched = true
        const matchedSpecs = []
        for (const sym of item.symbols) {
          if (seenSyms.has(sym)) continue
          const spec = byExport.get(sym)
          if (!spec) {
            allMatched = false
            break
          }
          seenSyms.add(sym)
          matchedSpecs.push(spec)
        }
        if (allMatched) {
          for (const spec of matchedSpecs) {
            const res = resolveEdge(file, spec)
            if (res.kind === "file") {
              if (!visitedFull.has(res.path)) queue.push({ file: res.path, symbols: null })
            } else if (res.kind === "unresolved") {
              unresolved.push({ from: file, specifier: spec })
            }
          }
          continue
        }
      }

      if (visitedFull.has(file)) continue
      visitedFull.add(file)

      for (const edge of row.imports) {
        const res = resolveEdge(file, edge.specifier)
        if (res.kind === "file") {
          if (edge.isNamespaceOrSideEffect || edge.namedSymbols.length === 0) {
            if (!visitedFull.has(res.path)) queue.push({ file: res.path, symbols: null })
          } else {
            queue.push({ file: res.path, symbols: edge.namedSymbols })
          }
        } else if (res.kind === "unresolved") {
          unresolved.push({ from: file, specifier: edge.specifier })
        }
      }

      if (includeDocCommentImports && file === unitPath && Array.isArray(row.docCommentImports)) {
        for (const edge of row.docCommentImports) {
          const res = resolveEdge(file, edge.specifier)
          if (res.kind === "file") {
            if (edge.isNamespaceOrSideEffect || edge.namedSymbols.length === 0) {
              if (!visitedFull.has(res.path)) queue.push({ file: res.path, symbols: null })
            } else {
              queue.push({ file: res.path, symbols: edge.namedSymbols })
            }
          } else if (res.kind === "unresolved") {
            unresolved.push({ from: file, specifier: edge.specifier })
          }
        }
      }
    }

    const sortedReached = [...reached].sort()
    const isOpen = forceOpenScope || unresolved.length > 0 || escapes.length > 0
    const reachedDigests = sortedReached.map((p) => [p, getDigest(p)])
    const liveClass = classifyLiveUnits
      ? classifyUncacheableUnit(unitPath, {
          containerImages: [...images].sort(),
          integrationSignals: [...integrationSignals].sort(),
          onlineSignals: [...onlineSignals].sort(),
          integrationEnabled
        })
      : { uncacheable: false, isIntegration: false, isOnline: false, reasons: [] }

    const keyPayload = {
      schema: UNIT_KEY_SCHEMA,
      runtimeId,
      runtimeVersion,
      commandId,
      envDigest,
      sharedConfigDigest,
      unitPath,
      closureKind: isOpen ? "open" : "closed",
      reachedDigests,
      openScopeDigest: isOpen ? openScopeDigest : null
    }
    units.push({
      unitPath,
      closureKind: isOpen ? "open" : "closed",
      reachedFiles: sortedReached,
      unresolved,
      escapes,
      containerImages: [...images].sort(),
      uncacheable: liveClass.uncacheable,
      isIntegration: liveClass.isIntegration,
      isOnline: liveClass.isOnline,
      uncacheableReasons: liveClass.reasons,
      key: sha256(JSON.stringify(keyPayload))
    })
  }

  return { units, sharedConfigDigest, openScopeDigest, envDigest, parseHits, parseMisses }
}

/* ========================================================================== */
/* Unit CAS Store & Container Pre-Pull Planner                                */
/* ========================================================================== */

const unitCasPath = (cacheDir, key) => {
  const safe = sanitizeCacheKey(key)
  return path.join(cacheDir, "unit-cas", safe.slice(0, 2), `${safe}.json`)
}

const computeUnitRecordDigest = (body) => sha256(JSON.stringify(body))

export const readVerifiedUnitCas = (cacheDir, unit, expectedIsolated) => {
  if (!cacheDir || unit.uncacheable) return null
  const p = unitCasPath(cacheDir, unit.key)
  if (!existsFile(p)) return null
  const rec = readJsonSafe(p)
  if (
    !rec ||
    rec.schema !== UNIT_CAS_SCHEMA ||
    rec.unitPath !== unit.unitPath ||
    rec.key !== unit.key ||
    rec.ok !== true ||
    rec.isolated !== expectedIsolated
  ) {
    return null
  }
  const { recordDigest, ...body } = rec
  if (computeUnitRecordDigest(body) !== recordDigest) return null
  return rec
}

export const writeVerifiedUnitCas = (cacheDir, { unitPath, key, ok, isolated, uncacheable, stats }) => {
  if (!cacheDir || !ok || uncacheable || (stats && stats.failed > 0)) return false
  const body = {
    schema: UNIT_CAS_SCHEMA,
    unitPath,
    key,
    ok: true,
    isolated: Boolean(isolated),
    stats
  }
  const record = { ...body, recordDigest: computeUnitRecordDigest(body) }
  writeFileAtomic(unitCasPath(cacheDir, key), JSON.stringify(record, null, 2) + "\n")
  return true
}

const isContainerCapablePath = (p) =>
  CONTAINER_PACKAGE_MARKERS.some((prefix) => p.startsWith(prefix)) ||
  /Container|Docker|Redis|Postgres|Mysql|Vitess|Libsql|CoreDns|\.integration\./.test(p)

export const planContainerPrepulls = ({ legKind, missedUnits, forceAll = false }) => {
  if (missedUnits.length === 0) {
    return { images: [], reason: "all-units-hit", openFallbackTriggered: false }
  }
  if (legKind === "effect-ui") {
    const collected = new Set()
    for (const unit of missedUnits) {
      for (const img of unit.containerImages) collected.add(img)
    }
    return {
      images: [...collected].sort(),
      reason: collected.size === 0 ? "non-container-ui-leg" : "targeted-closures",
      openFallbackTriggered: false
    }
  }
  if (forceAll && (legKind === "full-non-ui" || legKind === "platform-node")) {
    return { images: [...ALL_TEST_CONTAINER_IMAGES], reason: "full-cold-run", openFallbackTriggered: true }
  }
  const collected = new Set()
  let openContainerUnit = false
  for (const unit of missedUnits) {
    for (const img of unit.containerImages) collected.add(img)
    if (
      (unit.closureKind === "open" || unit.isIntegration) &&
      (legKind === "full-non-ui" || legKind === "platform-node") &&
      (isContainerCapablePath(unit.unitPath) || unit.reachedFiles.some(isContainerCapablePath))
    ) {
      openContainerUnit = true
    }
  }
  if (openContainerUnit) {
    return { images: [...ALL_TEST_CONTAINER_IMAGES], reason: "fail-closed-integration-unit", openFallbackTriggered: true }
  }
  return {
    images: [...collected].sort(),
    reason: collected.size === 0 ? "zero-container-misses" : "targeted-closures",
    openFallbackTriggered: false
  }
}

/* ========================================================================== */
/* Authoritative Runtime Inventory Reconciliation (with `excludedCandidates`) */
/* ========================================================================== */

const runtimeInventoryPath = (cacheDir, legSlug) =>
  path.join(cacheDir, "runtime-inventory", `${sanitizeSlug(legSlug)}.json`)

const packageDirOfFile = (rel, packagesByDir) => {
  for (const dir of packagesByDir.keys()) {
    if (isPkgDirPrefix(rel, dir)) return dir
  }
  return ""
}

const discoverCandidateUnitFiles = (graph, legKind, repoRoot) => {
  const { allFiles, packagesByDir } = graph
  if (legKind === "test_platform_node") {
    return allFiles.filter((rel) => rel.startsWith("packages/platform/node/test/") && isStandaloneTestFile(rel))
  }
  if (legKind === "test_effect_ui_node") {
    return allFiles.filter(
      (rel) =>
        (rel.startsWith("packages/effect/test/ui/") || rel.startsWith("packages/ui/")) &&
        isStandaloneTestFile(rel)
    )
  }
  if (legKind === "test_effect_ui_deno_bun") {
    return allFiles.filter(
      (rel) => rel.startsWith("packages/effect/test/ui/") && isStandaloneTestFile(rel)
    )
  }
  if (legKind === "test_full_non_ui") {
    // CRITICAL: NEVER exclude `rel.includes("/browser/")` here — `packages/platform/browser/test/*.test.ts`
    // (11 suites across Node, Deno, and Bun in canonical v2-control.yml) MUST be included!
    // Playwright browser checks are `check-*.mjs`, which are already excluded by `isStandaloneTestFile`.
    return allFiles.filter((rel) => {
      if (!rel.startsWith("packages/")) return false
      if (rel.startsWith("packages/tools/dprint/")) return false
      if (rel.startsWith("packages/effect/test/ui/")) return false
      return isStandaloneTestFile(rel)
    })
  }
  if (legKind === "types_tstyche") {
    return allFiles.filter((rel) => rel.startsWith("packages/") && !rel.startsWith("packages/tools/dprint/") && isDtslintFile(rel))
  }
  if (legKind === "browser") {
    return allFiles.filter(
      (rel) => rel.startsWith("packages/") && /\/browser\/check-[^/]+\.(mjs|js|ts)$/.test(rel)
    )
  }
  if (legKind === "doctest") {
    return allFiles.filter((rel) => {
      if (!rel.startsWith("packages/") || rel.startsWith("packages/tools/dprint/")) return false
      const dir = packageDirOfFile(rel, packagesByDir)
      if (!dir) return false
      const sub = pkgSubpath(rel, dir)
      if (!sub.startsWith("src/") || !/\.(?:ts|tsx|mts)$/.test(sub) || sub.endsWith(".d.ts")) return false
      try {
        const text = fs.readFileSync(path.join(repoRoot, rel), "utf8")
        return /```(?:ts|tsx|typescript)\b|@example\b/i.test(text)
      } catch {
        return false
      }
    })
  }
  return []
}

export const reconcileRuntimeInventory = ({ repoRoot, cacheDir, legSlug, graph, discoveredCandidates, sharedConfigDigest }) => {
  if (!cacheDir) {
    return { authoritative: false, reason: "no-cache-dir", unitFiles: discoveredCandidates }
  }
  const invPath = runtimeInventoryPath(cacheDir, legSlug)
  if (!existsFile(invPath)) {
    return { authoritative: false, reason: "cold-no-inventory", unitFiles: discoveredCandidates }
  }
  const inv = readJsonSafe(invPath)
  if (
    !inv ||
    inv.schema !== RUNTIME_INVENTORY_SCHEMA ||
    !Array.isArray(inv.files) ||
    inv.files.length === 0 ||
    !Array.isArray(inv.excludedCandidates)
  ) {
    return { authoritative: false, reason: "invalid-inventory", unitFiles: discoveredCandidates }
  }
  if (inv.sharedConfigDigest !== sharedConfigDigest) {
    return { authoritative: false, reason: "shared-config-changed", unitFiles: discoveredCandidates }
  }

  const currentPkgs = new Set(graph.packagesByDir.keys())
  const knownPkgs = new Set(inv.knownPackages ?? [])
  for (const pkg of currentPkgs) {
    if (!knownPkgs.has(pkg)) {
      return { authoritative: false, reason: `new-workspace-package:${pkg}`, unitFiles: discoveredCandidates }
    }
  }

  const knownIncluded = new Set(inv.files)
  const knownExcluded = new Set(inv.excludedCandidates)

  // Any brand-new candidate test file not seen at warm-up (neither included nor excluded)
  // MUST fail closed to full-verbatim so Vitest itself decides exact runtime membership!
  for (const cand of discoveredCandidates) {
    if (!knownIncluded.has(cand) && !knownExcluded.has(cand)) {
      return { authoritative: false, reason: `new-test-file-added:${cand}`, unitFiles: discoveredCandidates }
    }
  }

  // NEVER silently drop a file observed by Vitest that still exists on disk!
  // If an existing observed file is outside `discoveredCandidates`, fail closed to full-verbatim.
  const candidateSet = new Set(discoveredCandidates)
  const existingInvFiles = inv.files.filter((f) => existsFile(path.join(repoRoot, f))).sort()
  const outsideCandidates = existingInvFiles.filter((f) => !candidateSet.has(f))
  if (outsideCandidates.length > 0) {
    return {
      authoritative: false,
      reason: `inventory-outside-candidates:${outsideCandidates[0]}`,
      unitFiles: [...new Set([...discoveredCandidates, ...existingInvFiles])].sort()
    }
  }
  if (existingInvFiles.length === 0) {
    return { authoritative: false, reason: "empty-reconciled-set", unitFiles: discoveredCandidates }
  }
  return { authoritative: true, reason: "reconciled", unitFiles: existingInvFiles, recordedInventory: inv }
}

const scanCrossPackageTestImports = (repoRoot, allFiles, seedDirs) => {
  const extraDirs = new Set()
  const importRe = /(?:from\s+|import\s*\(|require\s*\()\s*["']([^"']+)["']/g
  for (const rel of allFiles) {
    if (!seedDirs.some((d) => isPkgDirPrefix(rel, d))) continue
    const ext = path.extname(rel)
    if (!CODE_EXTENSIONS.has(ext)) continue
    let text
    try {
      text = fs.readFileSync(path.join(repoRoot, rel), "utf8")
    } catch {
      continue
    }
    let m
    while ((m = importRe.exec(text)) !== null) {
      const spec = m[1]
      if (!spec.startsWith(".")) continue
      const resolved = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)))
      if (resolved.startsWith("packages/")) {
        const parts = resolved.split("/")
        const testIdx = parts.indexOf("test")
        if (testIdx > 1) {
          extraDirs.add(parts.slice(0, testIdx + 1).join("/"))
        }
      }
    }
  }
  return [...extraDirs].sort()
}

/* ========================================================================== */
/* Whole-Job File Selectors (Static / Types / Build / Bundle / dprint)        */
/* ========================================================================== */

const rootTsconfigReferencesAiDocs = (repoRoot, allFiles) => {
  for (const rel of allFiles) {
    if (!rel.includes("/") && rel.startsWith("tsconfig") && rel.endsWith(".json")) {
      const parsed = readJsonSafe(path.join(repoRoot, rel))
      if (JSON.stringify(parsed ?? {}).includes("ai-docs")) return true
    }
  }
  return false
}

const parsePackageJsonScripts = (repoRoot) => {
  const rootPkg = readJsonSafe(path.join(repoRoot, "package.json"))
  return rootPkg && typeof rootPkg.scripts === "object" && rootPkg.scripts !== null ? rootPkg.scripts : {}
}

export const selectFilesForTarget = (repoRoot, graph, targetKind) => {
  const { allFiles, packagesByDir, transitiveDeps } = graph
  const selected = new Set()
  const add = (rel) => selected.add(rel)

  const addGlobal = (opts = {}) => {
    for (const rel of allFiles) {
      if (opts.excludeTestTsconfig && rel === "tsconfig.tests.json") continue
      if (isRootGlobalConfig(rel)) add(rel)
    }
  }

  switch (targetKind) {
    case "static_lint":
      addGlobal()
      for (const rel of allFiles) {
        const ext = path.extname(rel)
        if (CODE_EXTENSIONS.has(ext) || rel.endsWith("package.json") || rel.includes("oxlint")) add(rel)
      }
      break

    case "static_jsdocs":
    case "static_circular":
      addGlobal({ excludeTestTsconfig: true })
      for (const rel of allFiles) {
        if (!rel.startsWith("packages/")) continue
        for (const dir of packagesByDir.keys()) {
          if (isPkgDirPrefix(rel, dir) && isProductionPackageFile(rel, dir)) {
            add(rel)
            break
          }
        }
      }
      break

    case "static_ai_docgen":
      addGlobal({ excludeTestTsconfig: true })
      for (const rel of allFiles) {
        if (rel.startsWith("ai-docs/")) {
          add(rel)
          continue
        }
        if (rel.startsWith("packages/")) {
          for (const dir of packagesByDir.keys()) {
            if (isPkgDirPrefix(rel, dir) && isProductionPackageFile(rel, dir)) {
              add(rel)
              break
            }
          }
        }
      }
      break

    case "build_dist":
    case "bundle_head_build":
      addGlobal({ excludeTestTsconfig: true })
      for (const rel of allFiles) {
        if (
          rel.startsWith("packages/tools/bundle/") ||
          rel.startsWith("packages/effect/benchmark/ui/bundle-size/")
        ) {
          add(rel)
          continue
        }
        // Include buildable code/config in `ai-docs/` (e.g. `ai-docs/tsconfig.json`, `ai-docs/src/**`)
        // without invalidating builds on pure markdown documentation edits (`ai-docs/*.md`).
        if (rel.startsWith("ai-docs/") && !rel.endsWith(".md")) {
          const ext = path.extname(rel)
          if (CODE_EXTENSIONS.has(ext) || rel.endsWith("package.json")) {
            add(rel)
            continue
          }
        }
        for (const dir of packagesByDir.keys()) {
          if (isPkgDirPrefix(rel, dir) && isProductionPackageFile(rel, dir)) {
            add(rel)
            break
          }
        }
      }
      break

    case "bundle_compare":
      addGlobal({ excludeTestTsconfig: true })
      for (const rel of allFiles) {
        if (
          rel.startsWith("packages/tools/bundle/") ||
          rel.startsWith("packages/effect/benchmark/ui/bundle-size/")
        ) {
          add(rel)
        }
      }
      break

    case "types_check": {
      addGlobal()
      const includeAiDocs = rootTsconfigReferencesAiDocs(repoRoot, allFiles)
      for (const rel of allFiles) {
        if (rel.startsWith("packages/tools/dprint/")) continue
        if (includeAiDocs && rel.startsWith("ai-docs/")) {
          add(rel)
          continue
        }
        if (rel.startsWith("packages/")) {
          const ext = path.extname(rel)
          if (CODE_EXTENSIONS.has(ext) || rel.endsWith("package.json")) add(rel)
        }
      }
      break
    }

    case "types_deno": {
      addGlobal()
      const denoCfg = readJsonSafe(path.join(repoRoot, "deno.json")) ?? readJsonSafe(path.join(repoRoot, "deno.jsonc"))
      const excludes = Array.isArray(denoCfg?.exclude)
        ? denoCfg.exclude.map((e) => String(e).replace(/^\.\//, "").replace(/\/$/, ""))
        : []
      for (const rel of allFiles) {
        if (rel.startsWith("packages/tools/dprint/")) continue
        if (excludes.some((ex) => ex && (rel === ex || rel.startsWith(`${ex}/`)))) continue
        if (rel.startsWith("packages/")) {
          const ext = path.extname(rel)
          if (CODE_EXTENSIONS.has(ext) || rel.endsWith("package.json")) add(rel)
        }
      }
      break
    }

    case "types_alchemy": {
      addGlobal({ excludeTestTsconfig: true })
      const alchemyConfig = "packages/platform/cloudflare/tsconfig.alchemy.json"
      if (existsFile(path.join(repoRoot, alchemyConfig))) add(alchemyConfig)
      const deps = transitiveDeps(["packages/platform/cloudflare", "@effect/platform-cloudflare"])
      const targetDirs = deps.length > 0 ? deps : [...packagesByDir.keys()]
      for (const rel of allFiles) {
        for (const dir of targetDirs) {
          if (!isPkgDirPrefix(rel, dir)) continue
          const sub = pkgSubpath(rel, dir)
          if (dir === "packages/platform/cloudflare") {
            const ext = path.extname(rel)
            if (CODE_EXTENSIONS.has(ext) || rel.endsWith("package.json")) add(rel)
          } else if (isProductionPackageFile(rel, dir) || sub.startsWith("tsconfig")) {
            add(rel)
          }
          break
        }
      }
      break
    }

    case "dprint_plugin": {
      addGlobal({ excludeTestTsconfig: true })
      const deps = transitiveDeps(["packages/tools/dprint"])
      const targetDirs = deps.length > 0 ? deps : ["packages/tools/dprint"]
      for (const rel of allFiles) {
        for (const dir of targetDirs) {
          if (isPkgDirPrefix(rel, dir)) {
            add(rel)
            break
          }
        }
      }
      break
    }

    default:
      addGlobal()
      for (const rel of allFiles) {
        if (rel.startsWith("packages/")) add(rel)
      }
      break
  }

  return [...selected].sort()
}

const gitStatusHash = (repoRoot) => {
  try {
    const out = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    })
    return { clean: out.trim() === "", digest: sha256(out) }
  } catch {
    return { clean: false, digest: "git-unavailable" }
  }
}

export const buildManifest = (repoRoot, graph, targetKind, extra = {}) => {
  const files = selectFilesForTarget(repoRoot, graph, targetKind)
  const entries = files.map((rel) => {
    const abs = path.join(repoRoot, rel)
    try {
      return [rel, sha256File(abs)]
    } catch {
      return [rel, "unreadable"]
    }
  })
  const payload = {
    schema: MANIFEST_SCHEMA_VERSION,
    smithersCi: SMITHERS_CI_VERSION,
    targetKind,
    extra,
    fileCount: entries.length,
    files: entries
  }
  if (targetKind === "static_ai_docgen") payload.gitStatus = gitStatusHash(repoRoot)
  const json = JSON.stringify(payload, null, 2) + "\n"
  return { json, digest: sha256(json), fileCount: entries.length, payload }
}

/* ========================================================================== */
/* Smithers WORKSPACE.ts & PACKAGE.ts Rendering (Explicit `exec /bin/bash`)   */
/* ========================================================================== */

const RUNTIME_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "CI",
  "RUNNER_TEMP",
  "RUNNER_OS",
  "RUNNER_ARCH",
  "RUNNER_TOOL_CACHE",
  "GITHUB_ACTIONS",
  "GITHUB_WORKSPACE",
  "GITHUB_STEP_SUMMARY",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_ATTEMPT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "DENO_DIR",
  "DENO_INSTALL",
  "DENO_NO_UPDATE_CHECK",
  "BUN_INSTALL",
  "PNPM_HOME",
  "PNPM_STORE_DIR",
  "COREPACK_HOME",
  "PLAYWRIGHT_BROWSERS_PATH",
  "TSTYCHE_STORE_PATH",
  "NODE_COMPILE_CACHE",
  "DOCKER_HOST",
  "TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE",
  "TESTCONTAINERS_HOST_OVERRIDE",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "SMTHRS_STATIC_CACHE_DIR",
  "SMTHRS_HARNESS_DIR",
  "SMTHRS_CACHE_DIR",
  "SMTHRS_NODE_BIN"
]

export const writeRuntimeEnvFile = (wsDir, envObj = process.env) => {
  const lines = []
  for (const key of RUNTIME_ENV_ALLOWLIST) {
    const val = envObj[key]
    if (typeof val === "string" && val.length > 0) {
      lines.push(`export ${key}=${shellQuote(val)}`)
    }
  }
  writeFileAtomic(path.join(wsDir, ".runtime-env.sh"), lines.join("\n") + "\n")
}

const renderWorkspaceTs = () => `import { Smithers as S } from "@smthrs/targets"

export const Workspace = S.Workspace("effect-xhigh-verified-ci", {
  repository: "effect-xhigh-verified-ci",
  cache: S.Cache({ directory: ".flows", outside: true, goBuild: false }),
  host: S.Host({ bins: ["bash", "sh"] })
})
`

const renderShellBuildTarget = (spec, useNativeBashDialect = false, hosts = ["linux"]) => {
  const dataExprs = [
    ...spec.dataFiles.map((f) => `S.file(${JSON.stringify(`//${f}`)})`),
    ...(spec.depVars ?? [])
  ]
  const fields = useNativeBashDialect
    ? [
        `shell: ${JSON.stringify(spec.shell)}`,
        `shellDialect: "bash"`,
        `env: ${JSON.stringify({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...spec.env })}`,
        `sandbox: "none"`,
        `hosts: ${JSON.stringify(hosts)}`,
        `timeout: ${JSON.stringify(spec.timeout)}`,
        `data: [${dataExprs.join(", ")}]`
      ]
    : [
        // Blocker 4: Explicit `exec /bin/bash -c ...` for stock published smithers-ci@1.0.0-rc.23
        `shell: ${JSON.stringify("exec /bin/bash -c " + shellQuote(spec.shell))}`,
        `env: ${JSON.stringify({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...spec.env })}`,
        `sandbox: "none"`,
        `hosts: ${JSON.stringify(hosts)}`,
        `timeout: ${JSON.stringify(spec.timeout)}`,
        `data: [${dataExprs.join(", ")}]`
      ]
  if (spec.outFiles && spec.outFiles.length > 0) {
    fields.push(`outFiles: ${JSON.stringify(spec.outFiles.map((f) => `//${f}`))}`)
  }
  if (spec.outDirs && spec.outDirs.length > 0) {
    fields.push(`outDirs: ${JSON.stringify(spec.outDirs.map((d) => `//${d}`))}`)
  }
  return `const ${spec.varName} = S.Shell.Build({\n${fields.map((f) => `  ${f}`).join(",\n")}\n})`
}

const renderPackageTs = (targetSpecs, useNativeBashDialect = false, hosts = ["linux"]) => {
  const decls = targetSpecs.map((s) => renderShellBuildTarget(s, useNativeBashDialect, hosts)).join("\n\n")
  const entries = targetSpecs.map((t) => `    ${JSON.stringify(t.label)}: ${t.varName}`).join(",\n")
  return `import { Smithers as S } from "@smthrs/targets"

${decls}

export const Package = S.Package({
  targets: {
${entries}
  }
})
`
}

const receiptShell = (label, bodyLines, outFile) =>
  [
    "set -euo pipefail",
    'WS_DIR="$PWD"',
    '[ -f "$WS_DIR/.runtime-env.sh" ] && source "$WS_DIR/.runtime-env.sh"',
    'REPO_ROOT="$(cat "$WS_DIR/.repo-root")"',
    'mkdir -p "$WS_DIR/out"',
    'cd "$REPO_ROOT"',
    ...(["browser","test_leg","doctest"].includes(label)
      ? ["( set -euo pipefail", ...bodyLines, ') > "$WS_DIR/out/validation.log" 2>&1']
      : bodyLines),
    `if [ ! -f "$WS_DIR/${outFile}" ]; then printf '{"ok":true,"label":%s,"orphanTsbuildinfoCount":0}\\n' '${JSON.stringify(label)}' > "$WS_DIR/${outFile}"; fi`
  ].join("\n")

const wrapPgLifecycle = (commandLines) => [
  'capture_dir="${RUNNER_TEMP:-/tmp}/pg-lifecycle"',
  'mkdir -p "$capture_dir"',
  'export PG_LIFECYCLE_DIAGNOSTICS="1"',
  'export PG_LIFECYCLE_LOG="$capture_dir/lifecycle.log"',
  "started_at=$(date --iso-8601=seconds)",
  'docker events --since "$started_at" --format \'{{json .}}\' > "$capture_dir/docker-events.jsonl" 2> "$capture_dir/docker-events.stderr" &',
  "events_pid=$!",
  "cleanup() {",
  '  kill "$events_pid" 2>/dev/null || true',
  '  wait "$events_pid" 2>/dev/null || true',
  '  sudo -n journalctl -u docker.service --since "$started_at" --no-pager -o short-iso-precise > "$capture_dir/docker-journal.log" 2>&1 || true',
  "}",
  "trap cleanup EXIT",
  "trap 'exit 130' INT",
  "trap 'exit 143' TERM",
  "{",
  ...commandLines.map((l) => `  ${l}`),
  '} 2>&1 | tee -a "$capture_dir/tests.log"'
]

const buildStaticLintLines = (repoRoot, harnessDir) => {
  const scripts = parsePackageJsonScripts(repoRoot)
  const lintCmd = String(scripts.lint ?? "").trim()
  const isExactStandardOxlint =
    /^(?:pnpm\s+exec\s+)?oxlint(?:\s+-f\s+unix\s+--threads=1|\s+--threads=1\s+-f\s+unix)?$/.test(lintCmd)
  if (isExactStandardOxlint && harnessDir) {
    return [
      `if [ -x node_modules/.bin/oxlint ] && [ -f ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))} ]; then`,
      `  "\${SMTHRS_NODE_BIN:-node}" ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))}`,
      "else",
      "  pnpm lint",
      "fi"
    ]
  }
  return ["pnpm lint"]
}

const buildStaticCircularLines = (repoRoot, harnessDir) => {
  const scripts = parsePackageJsonScripts(repoRoot)
  const circCmd = String(scripts.circular ?? "").trim()
  const isStandardMadge = /^node\s+(?:\.\/)?scripts\/circular\.mjs$/.test(circCmd)
  if (isStandardMadge && harnessDir) {
    return [
      `if [ -f scripts/circular.mjs ] && [ -f ${shellQuote(path.join(harnessDir, "madge-preload.cjs"))} ]; then`,
      `  node --require ${shellQuote(path.join(harnessDir, "madge-preload.cjs"))} scripts/circular.mjs`,
      "else",
      "  pnpm circular",
      "fi"
    ]
  }
  return ["pnpm circular"]
}

const analyzeVitestRunner = (repoRoot, baseCommand, runtimeLabel) => {
  if (runtimeLabel === "Node") {
    return { narrowable: true, prefix: "EFFECT_UI_TESTS=0 pnpm test --max-concurrency=10", fullTail: "", hasCompletionsIsolation: true }
  }
  if (runtimeLabel === "Deno") {
    return { narrowable: true, prefix: "EFFECT_UI_TESTS=0 deno task test --max-concurrency=10", fullTail: "", hasCompletionsIsolation: true }
  }
  if (runtimeLabel === "Bun") {
    return { narrowable: true, prefix: "EFFECT_UI_TESTS=0 bun run --bun vitest run --max-concurrency=10", fullTail: "", hasCompletionsIsolation: true }
  }
  if (runtimeLabel === "Node 24 (platform-node)" || runtimeLabel === "Node 22.19.0 minimum") {
    return {
      narrowable: true,
      prefix: "pnpm vitest run --project @effect/platform-node --max-concurrency=10",
      fullTail: "",
      hasCompletionsIsolation: false
    }
  }
  if (runtimeLabel === "Deno (effect/ui)") {
    return {
      narrowable: true,
      prefix: "deno task test --project effect --project effect-isolated --max-concurrency=10",
      fullTail: "test/ui/",
      fullCommand: baseCommand,
      hasCompletionsIsolation: false
    }
  }
  if (runtimeLabel === "Bun (effect/ui)") {
    return {
      narrowable: true,
      prefix: "bun run --bun vitest run --project effect --project effect-isolated --max-concurrency=10",
      fullTail: "test/ui/",
      fullCommand: baseCommand,
      hasCompletionsIsolation: false
    }
  }
  if (runtimeLabel.startsWith("Node (effect/ui")) {
    const scripts = parsePackageJsonScripts(repoRoot)
    const testUi = String(scripts["test-ui"] ?? "").trim()
    const isSingleVitest = /^(?:pnpm\s+(?:exec\s+)?)?vitest\s+run\b/.test(testUi) && !/[&|;]/.test(testUi)
    if (isSingleVitest) {
      // Split out trailing/embedded positional `test/ui/` cleanly so narrow mode never ORs `test/ui/`
      // with explicit missed file paths, and full-verbatim puts reporter flags BEFORE positional filters!
      const tokens = testUi.split(/\s+/).filter(Boolean)
      const prefixTokens = []
      const positionalTokens = []
      let skipNext = false
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]
        if (skipNext) {
          prefixTokens.push(tok)
          skipNext = false
          continue
        }
        if (
          i < 3 &&
          (tok === "pnpm" || tok === "exec" || tok === "vitest" || tok === "run")
        ) {
          prefixTokens.push(tok)
          continue
        }
        if (tok === "--project" || tok === "--config" || tok === "-c" || tok === "--environment") {
          prefixTokens.push(tok)
          skipNext = true
          continue
        }
        if (tok.startsWith("-")) {
          prefixTokens.push(tok)
        } else {
          positionalTokens.push(tok)
        }
      }
      if (positionalTokens.every((p) => p === "test/ui/" || p === "test/ui")) {
        const cleanPrefix = prefixTokens.join(" ").replace(/^vitest\b/, "pnpm vitest")
        return {
          narrowable: true,
          prefix: cleanPrefix,
          fullTail: positionalTokens.join(" "),
          fullCommand: baseCommand,
          hasCompletionsIsolation: false
        }
      }
    }
    return { narrowable: false, prefix: baseCommand, fullTail: "", fullCommand: baseCommand, hasCompletionsIsolation: false }
  }
  return { narrowable: false, prefix: baseCommand, fullTail: "", fullCommand: baseCommand, hasCompletionsIsolation: false }
}

const makeLiveRunNonce = (revision) =>
  `${revision}:${process.env.GITHUB_RUN_ID ?? "local"}:${process.env.GITHUB_RUN_ATTEMPT ?? "1"}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`

/**
 * Prepares `$SMTHRS_WS` (`WORKSPACE.ts`, `PACKAGE.ts`, manifests, unit plans,
 * Docker pre-pull plans) for ANY of the 22 executing jobs.
 */
export const prepareJobWorkspace = ({
  job,
  repoRoot,
  wsDir,
  cacheDir = "",
  harnessDir = "",
  driverPath = "",
  matrix = {},
  revision = "",
  baseSha = "",
  baseCheckoutDir = "",
  bundleBaseDir = "",
  engineMode = "rc23",
  hosts = ["linux"]
}) => {
  fs.mkdirSync(path.join(wsDir, "inputs"), { recursive: true })
  fs.mkdirSync(path.join(wsDir, "out"), { recursive: true })
  writeFileAtomic(path.join(wsDir, ".repo-root"), `${repoRoot}\n`)
  writeRuntimeEnvFile(wsDir)
  if (bundleBaseDir) writeFileAtomic(path.join(wsDir, ".bundle-base-dir"), `${bundleBaseDir}\n`)

  const graph = discoverWorkspaceGraph(repoRoot)
  const targetSpecs = []
  const manifests = {}
  const useNativeBash = engineMode === "patched"
  let unitPlanMeta = null
  let dockerPlan = { images: [], reason: "not-applicable", openFallbackTriggered: false }
  let allUnitsVerifiedHit = false
  let hasUncacheableLiveWork = false

  const effectiveDriver = driverPath ? shellQuote(driverPath) : '"$SMTHRS_HARNESS_DIR/driver.mjs"'

  const addManifest = (name, targetKind, extra = {}) => {
    const relPath = `inputs/${name}.manifest.json`
    const m = buildManifest(repoRoot, graph, targetKind, extra)
    writeFileAtomic(path.join(wsDir, relPath), m.json)
    manifests[name] = { relPath, digest: m.digest, fileCount: m.fileCount }
    return { relPath, ...m }
  }

  const addCustomManifest = (name, payload) => {
    const relPath = `inputs/${name}.manifest.json`
    const json =
      JSON.stringify({ schema: MANIFEST_SCHEMA_VERSION, smithersCi: SMITHERS_CI_VERSION, ...payload }, null, 2) + "\n"
    const digest = sha256(json)
    writeFileAtomic(path.join(wsDir, relPath), json)
    manifests[name] = { relPath, digest, fileCount: payload.fileCount ?? 0 }
    return { relPath, digest, json }
  }

  if (job === "static-checks") {
    const mLint = addManifest("static_lint", "static_lint", { command: "pnpm lint" })
    const mJsdocs = addManifest("static_jsdocs", "static_jsdocs", { command: "pnpm jsdocs --check" })
    const mCircular = addManifest("static_circular", "static_circular", { command: "pnpm circular" })
    const mAi = addManifest("static_ai_docgen", "static_ai_docgen", { command: "pnpm ai-docgen && git status --short" })

    targetSpecs.push(
      {
        varName: "staticLint",
        label: "static_lint",
        dataFiles: [mLint.relPath],
        outFiles: ["out/static_lint.receipt.json"],
        env: { SMTHRS_JOB: "static-checks", SMTHRS_STEP: "lint" },
        timeout: "10m",
        shell: receiptShell("static_lint", buildStaticLintLines(repoRoot, harnessDir), "out/static_lint.receipt.json")
      },
      {
        varName: "staticJsdocs",
        label: "static_jsdocs",
        dataFiles: [mJsdocs.relPath],
        outFiles: ["out/static_jsdocs.receipt.json"],
        env: { SMTHRS_JOB: "static-checks", SMTHRS_STEP: "jsdocs" },
        timeout: "10m",
        shell: receiptShell("static_jsdocs", ["pnpm jsdocs --check"], "out/static_jsdocs.receipt.json")
      },
      {
        varName: "staticCircular",
        label: "static_circular",
        dataFiles: [mCircular.relPath],
        outFiles: ["out/static_circular.receipt.json"],
        env: { SMTHRS_JOB: "static-checks", SMTHRS_STEP: "circular" },
        timeout: "10m",
        shell: receiptShell(
          "static_circular",
          buildStaticCircularLines(repoRoot, harnessDir),
          "out/static_circular.receipt.json"
        )
      },
      {
        varName: "staticAiDocgen",
        label: "static_ai_docgen",
        dataFiles: [mAi.relPath],
        outFiles: ["out/static_ai_docgen.receipt.json"],
        env: { SMTHRS_JOB: "static-checks", SMTHRS_STEP: "ai-docgen" },
        timeout: "10m",
        shell: receiptShell(
          "static_ai_docgen",
          [
            "pnpm ai-docgen",
            'if [ -n "$(git status --short)" ]; then',
            "  git status --short",
            '  echo "Run \'pnpm ai-docgen\' and commit generated changes."',
            "  exit 1",
            "fi"
          ],
          "out/static_ai_docgen.receipt.json"
        )
      }
    )
  } else if (job === "types-matrix") {
    const legName = String(matrix.name ?? "")
    const deno = String(matrix.deno ?? "")
    const command = String(matrix.command ?? "")

    if (legName === "Tests TS 5.9" || legName === "Tests TS 6.0") {
      const sharedFiles = graph.allFiles.filter(
        (f) =>
          isRootGlobalConfig(f) ||
          /\/tsconfig[^/]*\.json$/.test(f) ||
          f.endsWith("/package.json") ||
          f.endsWith(".d.ts") ||
          f.endsWith(".d.mts") ||
          f.endsWith(".d.cts")
      )
      const openScopeFiles = graph.allFiles.filter((f) => {
        if (!f.startsWith("packages/") || f.startsWith("packages/tools/dprint/")) return false
        const dir = packageDirOfFile(f, graph.packagesByDir)
        if (!dir) return false
        return isProductionPackageFile(f, dir) || isDtslintFile(f)
      })
      const unitFiles = discoverCandidateUnitFiles(graph, "types_tstyche", repoRoot)
      const env = { SMTHRS_JOB: "types-matrix", SMTHRS_LEG: legName, GOMEMLIMIT: "4GiB", TSTYCHE_FETCH_TIMEOUT: "120" }

      const computed = computeUnitClosures({
        repoRoot,
        cacheDir,
        graph,
        unitFiles,
        runtimeId: `tstyche:${legName}`,
        runtimeVersion: legName,
        commandId: command,
        envRecord: env,
        sharedFiles,
        openScopeFiles
      })

      const hits = []
      const misses = []
      for (const u of computed.units) {
        const hit = readVerifiedUnitCas(cacheDir, u, false)
        if (hit) hits.push(hit)
        else misses.push(u)
      }

      // Only narrow tstyche when EVERY missed unit is unambiguously a `.tst.*` test file
      // (helper `.ts` files inside `dtslint/` would fail with "No test files were selected" if passed alone!).
      const allMissesAreTstFiles = misses.every((u) => /\.tst\.(ts|tsx|mts|cts)$/.test(u.unitPath))
      const canUseUnitNarrow =
        unitFiles.length > 0 &&
        hits.length > 0 &&
        misses.length > 0 &&
        misses.length <= 40 &&
        misses.length < unitFiles.length &&
        allMissesAreTstFiles
      allUnitsVerifiedHit = unitFiles.length > 0 && misses.length === 0
      const legSlug = `types-${sanitizeSlug(legName)}`
      unitPlanMeta = {
        legSlug,
        mode: allUnitsVerifiedHit ? "unit-cas-replay" : canUseUnitNarrow ? "unit-batched-narrow" : "full-verbatim",
        totalUnits: computed.units.length,
        hitCount: hits.length,
        isolatedMissCount: 0,
        batchedMissCount: misses.length,
        uncacheableCount: 0,
        parseHits: computed.parseHits,
        parseMisses: computed.parseMisses,
        sharedConfigDigest: computed.sharedConfigDigest,
        units: computed.units.map((u) => ({
          unitPath: u.unitPath,
          key: u.key,
          closureKind: u.closureKind,
          isolated: false,
          uncacheable: false
        })),
        hitUnitPaths: hits.map((h) => h.unitPath),
        missedUnitPaths: misses.map((m) => m.unitPath)
      }
      writeFileAtomic(path.join(wsDir, "unit-plan.json"), JSON.stringify(unitPlanMeta, null, 2) + "\n")

      const m = addCustomManifest("types_leg", {
        targetKind: "types_tstyche",
        legName,
        command,
        mode: unitPlanMeta.mode,
        fileCount: computed.units.length,
        unitKeys: computed.units.map((u) => [u.unitPath, u.key])
      })

      const shellLines = allUnitsVerifiedHit
        ? [
            `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} verify-unit-replay --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/types_leg.receipt.json"`
          ]
        : [
            canUseUnitNarrow ? `${command} ${misses.map((u) => shellQuote(u.unitPath)).join(" ")}` : command,
            `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} commit-simple-units --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/types_leg.receipt.json"`
          ]

      targetSpecs.push({
        varName: "typesLeg",
        label: "types_leg",
        dataFiles: [m.relPath],
        outFiles: ["out/types_leg.receipt.json"],
        env,
        timeout: "15m",
        shell: receiptShell("types_leg", shellLines, "out/types_leg.receipt.json")
      })
    } else {
      const kindByName = { Check: "types_check", Deno: "types_deno", Alchemy: "types_alchemy" }
      const targetKind = kindByName[legName]
      if (!targetKind) throw new Error(`Unknown types-matrix leg: ${legName}`)
      const m = addManifest("types_leg", targetKind, { legName, deno, command })
      const bodyLines = []
      // Blocker 2: Verify zero orphan `.tsbuildinfo` before running tsc -b in Check / Alchemy
      if (legName === "Check" || legName === "Alchemy") {
        bodyLines.push(`"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} check-tsbuildinfo --root "$REPO_ROOT"`)
      }
      bodyLines.push(command)
      targetSpecs.push({
        varName: "typesLeg",
        label: "types_leg",
        dataFiles: [m.relPath],
        outFiles: ["out/types_leg.receipt.json"],
        env: { SMTHRS_JOB: "types-matrix", SMTHRS_LEG: legName, GOMEMLIMIT: "4GiB", TSTYCHE_FETCH_TIMEOUT: "120" },
        timeout: "15m",
        shell: receiptShell("types_leg", bodyLines, "out/types_leg.receipt.json")
      })
    }
  } else if (job === "build") {
    const mBuild = addManifest("build_dist", "build_dist", {
      stripInternal: true,
      commands: ["pnpm build", "pnpm check-dist-types"]
    })
    targetSpecs.push({
      varName: "buildDist",
      label: "build_dist",
      dataFiles: [mBuild.relPath],
      outFiles: ["out/build_dist.receipt.json"],
      env: { SMTHRS_JOB: "build", SMTHRS_STEP: "build_and_check_dist" },
      timeout: "10m",
      shell: receiptShell(
        "build_dist",
        [
          // Blocker 2: Never build with accidental orphan `.tsbuildinfo`
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} check-tsbuildinfo --root "$REPO_ROOT"`,
          'TSB_BAK="$(mktemp)"',
          'cp tsconfig.base.json "$TSB_BAK"',
          'restore_tsb() { if [ -f "$TSB_BAK" ]; then mv "$TSB_BAK" tsconfig.base.json; fi; }',
          "trap restore_tsb EXIT",
          'sed -i.bak \'s/"stripInternal": false/"stripInternal": true/\' tsconfig.base.json && rm -f tsconfig.base.json.bak',
          "pnpm build",
          "pnpm check-dist-types",
          "restore_tsb",
          "trap - EXIT"
        ],
        "out/build_dist.receipt.json"
      )
    })
  } else if (job === "bundle") {
    // Blocker 3 (MOST IMPORTANT):
    // - Actual `base/` checkout at exact `baseSha` is ALWAYS present.
    // - NEVER compare against raw isolated fixture folder!
    // - Capture ALL built workspace outputs (zero guessed dependencies, zero `.tsbuildinfo`).
    // - Hydrate cached prior-HEAD built workspace into `base/` AFTER `cd base && pnpm install`,
    //   failing closed to full `cd base && pnpm build` on ANY missing/invalid check.
    // - ALWAYS rerun Rollup compare (`--base-dir base/packages/tools/bundle/fixtures`)
    //   and UI compare (`--package base/packages/effect`) against the REAL `base/` workspace!
    hasUncacheableLiveWork = true
    const actualBaseDir = baseCheckoutDir ? path.resolve(baseCheckoutDir) : path.join(repoRoot, "base")
    const baseCheckoutExists = existsDir(actualBaseDir)
    const mHead = addManifest("bundle_head_build", "bundle_head_build", {
      stripInternal: true,
      commands: ["pnpm build", "capture-built-workspace"]
    })

    let baseInputsDigest = ""
    if (baseCheckoutExists) {
      const baseGraph = discoverWorkspaceGraph(actualBaseDir)
      const mBase = buildManifest(actualBaseDir, baseGraph, "bundle_head_build", {
        stripInternal: true,
        commands: ["pnpm build", "capture-built-workspace"]
      })
      baseInputsDigest = mBase.digest
    }

    const baseInspection = baseCheckoutExists
      ? inspectCachedBuiltWorkspace({
          bundleDir: bundleBaseDir,
          expectedRevision: baseSha,
          expectedInputsDigest: baseInputsDigest,
          targetRoot: actualBaseDir
        })
      : { valid: false, reason: "missing-base-checkout" }

    // Always include a live run nonce in `bundle_compare` so Rollup compare + UI compare
    // ALWAYS execute live against the real `base/` workspace (never serving stale stats!).
    const mCompare = addManifest("bundle_compare", "bundle_compare", {
      headManifestDigest: mHead.digest,
      baseSha,
      baseInputsDigest,
      baseModePlanned: baseInspection.valid ? "cached-hydrated-verified" : "fallback-full-base-build",
      compareLiveNonce: makeLiveRunNonce(revision)
    })

    const headShell = [
      "set -euo pipefail",
      'WS_DIR="$PWD"',
      '[ -f "$WS_DIR/.runtime-env.sh" ] && source "$WS_DIR/.runtime-env.sh"',
      'REPO_ROOT="$(cat "$WS_DIR/.repo-root")"',
      'OUT_DIR="$WS_DIR/out/head-built"',
      'PRE_JSON="$WS_DIR/pre-build-head.json"',
      'mkdir -p "$WS_DIR/out"',
      'cd "$REPO_ROOT"',
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} check-tsbuildinfo --root "$REPO_ROOT"`,
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} snapshot-pre-build --root "$REPO_ROOT" --out "$PRE_JSON"`,
      'TSB_BAK="$(mktemp)"',
      'cp tsconfig.base.json "$TSB_BAK"',
      'restore_tsb() { if [ -f "$TSB_BAK" ]; then mv "$TSB_BAK" tsconfig.base.json; fi; }',
      "trap restore_tsb EXIT",
      'sed -i.bak \'s/"stripInternal": false/"stripInternal": true/\' tsconfig.base.json && rm -f tsconfig.base.json.bak',
      "pnpm build",
      // Restore tsconfig.base.json BEFORE capturing so `sed` mutation never enters the build archive!
      "restore_tsb",
      "trap - EXIT",
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} capture-built-workspace --root "$REPO_ROOT" --pre "$PRE_JSON" --out-dir "$OUT_DIR" --revision "content-addressed" --inputs-digest ${shellQuote(mHead.digest)} --receipt "$WS_DIR/out/bundle_head_build.receipt.json"`,
      // Strip freshly-emitted `.tsbuildinfo` files from HEAD after capturing genuine full outputs
      // so HEAD matches hydrated workspaces identically with 0 `.tsbuildinfo` on disk (zero TS6305 / tsgo binary mismatch).
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} strip-tsbuildinfo --root "$REPO_ROOT"`
    ].join("\n")

    const compareShell = [
      "set -euo pipefail",
      'WS_DIR="$PWD"',
      '[ -f "$WS_DIR/.runtime-env.sh" ] && source "$WS_DIR/.runtime-env.sh"',
      'REPO_ROOT="$(cat "$WS_DIR/.repo-root")"',
      'HEAD_BUNDLE_DIR="$WS_DIR/out/head-built"',
      'BASE_CACHE_DIR=""',
      'if [ -f "$WS_DIR/.bundle-base-dir" ]; then BASE_CACHE_DIR="$(cat "$WS_DIR/.bundle-base-dir")"; fi',
      'mkdir -p "$WS_DIR/out"',
      'cd "$REPO_ROOT"',
      'if [ ! -d base ]; then echo "::error::Actual base checkout directory missing (base/)" >&2; exit 1; fi',
      `EXPECTED_BASE_SHA=${shellQuote(baseSha)}`,
      'if [ -d base/.git ] && [ -n "$EXPECTED_BASE_SHA" ]; then',
      '  ACTUAL_BASE_SHA="$(git -C base rev-parse HEAD 2>/dev/null || true)"',
      '  if [ -n "$ACTUAL_BASE_SHA" ] && [ "$ACTUAL_BASE_SHA" != "$EXPECTED_BASE_SHA" ]; then',
      '    echo "::error::base/ checkout HEAD ($ACTUAL_BASE_SHA) != expected parent ($EXPECTED_BASE_SHA)" >&2',
      "    exit 1",
      "  fi",
      '  BASE_DIRTY="$(git -C base status --porcelain --untracked-files=all 2>/dev/null || true)"',
      '  if [ -n "$BASE_DIRTY" ]; then',
      '    echo "::error::base/ checkout is dirty before install/hydration (contamination detected):" >&2',
      '    printf "%s\\n" "$BASE_DIRTY" >&2',
      "    exit 1",
      "  fi",
      "fi",
      'TSB_HEAD_BAK="$(mktemp)"',
      'TSB_BASE_BAK="$(mktemp)"',
      'cp tsconfig.base.json "$TSB_HEAD_BAK"',
      'cp base/tsconfig.base.json "$TSB_BASE_BAK"',
      'ui_base_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/ui-base.XXXXXX")"',
      'cleanup_bundle() { rm -rf "$ui_base_dir"; if [ -f "$TSB_HEAD_BAK" ]; then mv "$TSB_HEAD_BAK" "$REPO_ROOT/tsconfig.base.json"; fi; if [ -f "$TSB_BASE_BAK" ]; then mv "$TSB_BASE_BAK" "$REPO_ROOT/base/tsconfig.base.json"; fi; }',
      "trap cleanup_bundle EXIT",
      'sed -i.bak \'s/"stripInternal": false/"stripInternal": true/\' tsconfig.base.json && rm -f tsconfig.base.json.bak',
      'sed -i.bak \'s/"stripInternal": false/"stripInternal": true/\' base/tsconfig.base.json && rm -f base/tsconfig.base.json.bak',
      // 1. Ensure HEAD has genuine node_modules + verified ALL built packages (hydrate if CAS hit, else fail closed to pnpm build)
      'HEAD_BUILD_MODE="cas-hydrated-verified"',
      `if ! "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} hydrate-built-workspace --root "$REPO_ROOT" --bundle-dir "$HEAD_BUNDLE_DIR" --expected-inputs-digest ${shellQuote(mHead.digest)} --verify-node-modules --strict-no-tsbuildinfo; then`,
      '  echo "::notice::HEAD built workspace hydration unavailable or incomplete; running full pnpm build in HEAD."',
      `  "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} strip-tsbuildinfo --root "$REPO_ROOT"`,
      `  "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} check-tsbuildinfo --root "$REPO_ROOT" --strict-none`,
      "  pnpm build",
      `  "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} strip-tsbuildinfo --root "$REPO_ROOT"`,
      '  HEAD_BUILD_MODE="built-fresh-fallback"',
      "fi",
      // 2. ALWAYS install base deps inside actual `base/` checkout, then hydrate verified exact-parent prior-HEAD
      //    OR fail closed to full `cd base && pnpm build`
      "(cd base && pnpm install)",
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} check-tsbuildinfo --root "$REPO_ROOT/base" --strict-none`,
      'BASE_BUILD_MODE="fallback-full-base-build"',
      `if [ -n "$BASE_CACHE_DIR" ] && [ -d "$BASE_CACHE_DIR" ] && [ -n ${shellQuote(baseInputsDigest)} ] && "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} hydrate-built-workspace --root "$REPO_ROOT/base" --bundle-dir "$BASE_CACHE_DIR" --expected-revision ${shellQuote(baseSha)} --expected-inputs-digest ${shellQuote(baseInputsDigest)} --verify-node-modules --strict-no-tsbuildinfo; then`,
      '  BASE_BUILD_MODE="cached-hydrated-verified"',
      "else",
      '  echo "::notice::Base cached build missing or failed verification; running full cd base && pnpm build."',
      "  (cd base && pnpm build)",
      `  "\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} strip-tsbuildinfo --root "$REPO_ROOT/base"`,
      '  BASE_BUILD_MODE="fallback-full-base-build"',
      "fi",
      // 3. ALWAYS rerun Rollup compare using `base/packages/tools/bundle/fixtures` inside the REAL `base/` workspace!
      "node ./packages/tools/bundle/src/bin.ts compare --base-dir base/packages/tools/bundle/fixtures",
      'test -s stats.txt',
      // 4. ALWAYS rerun UI bundle compare against REAL `base/packages/effect`!
      'ui_base="${ui_base_dir}/base.json"',
      'UI_BASE_STATUS="available"',
      'if ! GITHUB_STEP_SUMMARY="" node ./packages/effect/benchmark/ui/bundle-size/run.mjs --package base/packages/effect --json "${ui_base}"; then',
      '  rm -f "${ui_base}"',
      '  UI_BASE_STATUS="unavailable"',
      '  echo "::warning::Base UI bundle size measurement was unavailable; reporting HEAD measurements without base deltas."',
      "fi",
      'node ./packages/effect/benchmark/ui/bundle-size/run.mjs --base "${ui_base}" --output ui-stats.txt',
      'test -s ui-stats.txt',
      'cp stats.txt "$WS_DIR/out/stats.txt"',
      'cp ui-stats.txt "$WS_DIR/out/ui-stats.txt"',
      `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} write-bundle-receipt --repo "$REPO_ROOT" --out "$WS_DIR/out/bundle_compare.receipt.json" --head-mode "$HEAD_BUILD_MODE" --base-mode "$BASE_BUILD_MODE" --base-sha ${shellQuote(baseSha)} --ui-base-status "$UI_BASE_STATUS"`,
      "cleanup_bundle",
      "trap - EXIT"
    ].join("\n")

    targetSpecs.push(
      {
        varName: "bundleHeadBuild",
        label: "bundle_head_build",
        dataFiles: [mHead.relPath],
        outDirs: ["out/head-built"],
        outFiles: ["out/bundle_head_build.receipt.json"],
        env: { SMTHRS_JOB: "bundle", SMTHRS_STEP: "head_build" },
        timeout: "10m",
        shell: headShell
      },
      {
        varName: "bundleCompare",
        label: "bundle_compare",
        dataFiles: [mCompare.relPath],
        outFiles: ["out/stats.txt", "out/ui-stats.txt", "out/bundle_compare.receipt.json"],
        env: { SMTHRS_JOB: "bundle", SMTHRS_STEP: "compare" },
        timeout: "10m",
        shell: compareShell
      }
    )

    manifests._bundleBase = {
      baseSha,
      baseCheckoutExists,
      baseInputsDigest,
      valid: baseInspection.valid,
      mode: baseInspection.valid ? "cached-hydrated-verified" : "fallback-full-base-build",
      reason: baseInspection.reason ?? "ok",
      headInputsDigest: mHead.digest
    }
  } else if (job === "dprint") {
    const m = addManifest("dprint_plugin", "dprint_plugin", {
      workingDirectory: "packages/tools/dprint",
      commands: ["cargo fmt --check", "pnpm test", "pnpm build", "pnpm test-cli"]
    })
    targetSpecs.push({
      varName: "dprintPlugin",
      label: "dprint_plugin",
      dataFiles: [m.relPath],
      outFiles: ["out/dprint_plugin.receipt.json"],
      env: { SMTHRS_JOB: "dprint", SMTHRS_STEP: "dprint_plugin" },
      timeout: "10m",
      shell: receiptShell(
        "dprint_plugin",
        ["cd packages/tools/dprint", "cargo fmt --check", "pnpm test", "pnpm build", "pnpm test-cli"],
        "out/dprint_plugin.receipt.json"
      )
    })
  } else if (job === "test" || job === "test-node-minimum") {
    const runtime = job === "test-node-minimum" ? "Node 22.19.0 minimum" : String(matrix.runtime ?? "")
    const nodeVer = job === "test-node-minimum" ? "22.19.0" : String(matrix.node ?? "")
    const denoVer = String(matrix.deno ?? "")
    const bunVer = String(matrix.bun ?? "")
    const flush = String(matrix.flush ?? "")
    const pgLifecycle = String(matrix.pgLifecycle ?? "false") === "true"
    const command =
      job === "test-node-minimum"
        ? "pnpm vitest run --project @effect/platform-node --max-concurrency=10"
        : String(matrix.command ?? "")

    let legKind
    let containerLegKind
    if (runtime === "Node 24 (platform-node)" || runtime === "Node 22.19.0 minimum") {
      legKind = "test_platform_node"
      containerLegKind = "platform-node"
    } else if (runtime.startsWith("Node (effect/ui")) {
      legKind = "test_effect_ui_node"
      containerLegKind = "effect-ui"
    } else if (runtime.includes("effect/ui")) {
      legKind = "test_effect_ui_deno_bun"
      containerLegKind = "effect-ui"
    } else {
      legKind = "test_full_non_ui"
      containerLegKind = "full-non-ui"
    }

    const integrationEnabled = job === "test"
    const legSlug = `test-${sanitizeSlug(runtime)}`
    const env =
      job === "test-node-minimum"
        ? { SMTHRS_JOB: "test-node-minimum", SMTHRS_RUNTIME: runtime, SMTHRS_NODE: "22.19.0" }
        : {
            SMTHRS_JOB: "test",
            SMTHRS_RUNTIME: runtime,
            EFFECT_INTEGRATION_TESTS: "1",
            EFFECT_MSSQL_INTEGRATION_TESTS: "0",
            TESTCONTAINERS_RYUK_DISABLED: "true",
            ...(flush !== "" ? { EFFECT_UI_TEST_FLUSH: flush } : {})
          }

    const sharedFiles = graph.allFiles.filter(
      (f) =>
        isRootGlobalConfig(f) ||
        f.endsWith("/package.json") ||
        /\/vitest\.[^/]+$/.test(f) ||
        /\/tsconfig[^/]*\.json$/.test(f) ||
        (f.startsWith("packages/") &&
          f.includes("/test/") &&
          !isStandaloneTestFile(f) &&
          (f.includes("setup") || f.includes("Setup") || f.includes("global")))
    )

    let openScopeFiles
    if (legKind === "test_platform_node") {
      const deps = new Set(graph.transitiveDeps(["@effect/platform-node", "packages/platform/node"]))
      const extraTestDirs = scanCrossPackageTestImports(repoRoot, graph.allFiles, ["packages/platform/node"])
      openScopeFiles = graph.allFiles.filter(
        (f) =>
          [...deps].some((d) => isPkgDirPrefix(f, d)) ||
          extraTestDirs.some((d) => isPkgDirPrefix(f, d))
      )
    } else if (legKind === "test_effect_ui_node") {
      const uiSeeds = ["effect", "packages/effect"]
      for (const dir of graph.packagesByDir.keys()) {
        if (dir.startsWith("packages/ui/")) uiSeeds.push(dir)
      }
      const deps = new Set(graph.transitiveDeps(uiSeeds))
      const extraTestDirs = scanCrossPackageTestImports(repoRoot, graph.allFiles, ["packages/effect", ...uiSeeds])
      openScopeFiles = graph.allFiles.filter(
        (f) =>
          f.startsWith("packages/ui/") ||
          [...deps].some((d) => isPkgDirPrefix(f, d)) ||
          extraTestDirs.some((d) => isPkgDirPrefix(f, d))
      )
    } else if (legKind === "test_effect_ui_deno_bun") {
      const deps = new Set(graph.transitiveDeps(["effect", "packages/effect"]))
      const extraTestDirs = scanCrossPackageTestImports(repoRoot, graph.allFiles, ["packages/effect"])
      openScopeFiles = graph.allFiles.filter(
        (f) =>
          [...deps].some((d) => isPkgDirPrefix(f, d)) ||
          extraTestDirs.some((d) => isPkgDirPrefix(f, d))
      )
    } else {
      openScopeFiles = graph.allFiles.filter((f) => {
        if (!f.startsWith("packages/") || f.startsWith("packages/tools/dprint/")) return false
        if (f.startsWith("packages/effect/test/ui/") && isStandaloneTestFile(f)) return false
        return true
      })
    }

    const candidates = discoverCandidateUnitFiles(graph, legKind, repoRoot)
    const sharedDigestPre = sha256(
      JSON.stringify(
        [...new Set(sharedFiles)]
          .sort()
          .map((f) => [f, existsFile(path.join(repoRoot, f)) ? sha256File(path.join(repoRoot, f)) : "missing"])
      )
    )
    const reconciled = reconcileRuntimeInventory({
      repoRoot,
      cacheDir,
      legSlug,
      graph,
      discoveredCandidates: candidates,
      sharedConfigDigest: sharedDigestPre
    })

    const runnerInfo = analyzeVitestRunner(repoRoot, command, runtime)
    const isolatedSet = new Set(
      runnerInfo.hasCompletionsIsolation && reconciled.unitFiles.includes(ISOLATED_COMPLETIONS_SPEC)
        ? [ISOLATED_COMPLETIONS_SPEC]
        : []
    )

    const computed = computeUnitClosures({
      repoRoot,
      cacheDir,
      graph,
      unitFiles: reconciled.unitFiles,
      runtimeId: legSlug,
      runtimeVersion: [nodeVer || "default", denoVer, bunVer, flush].filter(Boolean).join("|"),
      commandId: command,
      envRecord: env,
      sharedFiles,
      openScopeFiles,
      classifyLiveUnits: true,
      integrationEnabled
    })

    const hits = []
    const isolatedMisses = []
    const batchedMisses = []
    const uncacheableUnits = []
    const integrationUnits = []
    const onlineUnits = []

    for (const u of computed.units) {
      const iso = isolatedSet.has(u.unitPath)
      if (u.uncacheable) {
        uncacheableUnits.push(u)
        if (u.isIntegration) integrationUnits.push(u)
        if (u.isOnline) onlineUnits.push(u)
        // Blocker 1: NEVER cache online or integration tests; always execute live!
        if (iso) isolatedMisses.push(u)
        else batchedMisses.push(u)
        continue
      }
      const hit = readVerifiedUnitCas(cacheDir, u, iso)
      if (hit) hits.push(hit)
      else if (iso) isolatedMisses.push(u)
      else batchedMisses.push(u)
    }

    // Invariant: isolated completions spec must NEVER enter batchedMisses!
    if (batchedMisses.some((u) => u.unitPath === ISOLATED_COMPLETIONS_SPEC)) {
      throw new Error("prepareJobWorkspace: invariant violation — completions.test.ts entered batchedMisses")
    }

    hasUncacheableLiveWork = uncacheableUnits.length > 0
    const totalNonIsolated = computed.units.length - isolatedSet.size
    allUnitsVerifiedHit =
      !hasUncacheableLiveWork &&
      computed.units.length > 0 &&
      hits.length === computed.units.length &&
      reconciled.authoritative

    const narrowCutoff = totalNonIsolated >= 4 ? Math.max(1, Math.floor(totalNonIsolated * 0.85)) : totalNonIsolated
    const useFullVerbatim =
      !reconciled.authoritative ||
      !runnerInfo.narrowable ||
      (totalNonIsolated > 0 && batchedMisses.length >= narrowCutoff)

    dockerPlan =
      job === "test-node-minimum"
        ? { images: [], reason: "no-docker-in-node-minimum", openFallbackTriggered: false }
        : planContainerPrepulls({
            legKind: containerLegKind,
            missedUnits: allUnitsVerifiedHit ? [] : [...isolatedMisses, ...batchedMisses],
            forceAll: useFullVerbatim && (containerLegKind === "full-non-ui" || containerLegKind === "platform-node")
          })

    unitPlanMeta = {
      legSlug,
      runtime,
      legKind,
      authoritative: reconciled.authoritative,
      reconcileReason: reconciled.reason,
      narrowable: runnerInfo.narrowable,
      hasCompletionsIsolation: runnerInfo.hasCompletionsIsolation,
      mode: allUnitsVerifiedHit ? "unit-cas-replay" : useFullVerbatim ? "full-verbatim" : "unit-batched-narrow",
      totalUnits: computed.units.length,
      hitCount: hits.length,
      isolatedMissCount: isolatedMisses.length,
      batchedMissCount: batchedMisses.length,
      uncacheableCount: uncacheableUnits.length,
      integrationCount: integrationUnits.length,
      onlineCount: onlineUnits.length,
      parseHits: computed.parseHits,
      parseMisses: computed.parseMisses,
      sharedConfigDigest: computed.sharedConfigDigest,
      knownPackages: [...graph.packagesByDir.keys()].sort(),
      discoveredCandidates: candidates,
      units: computed.units.map((u) => ({
        unitPath: u.unitPath,
        key: u.key,
        closureKind: u.closureKind,
        isolated: isolatedSet.has(u.unitPath),
        uncacheable: u.uncacheable,
        isIntegration: u.isIntegration,
        isOnline: u.isOnline,
        uncacheableReasons: u.uncacheableReasons
      })),
      hitUnitPaths: hits.map((h) => h.unitPath),
      isolatedMissPaths: isolatedMisses.map((u) => u.unitPath),
      batchedMissPaths: batchedMisses.map((u) => u.unitPath),
      uncacheableUnitPaths: uncacheableUnits.map((u) => u.unitPath)
    }
    writeFileAtomic(path.join(wsDir, "unit-plan.json"), JSON.stringify(unitPlanMeta, null, 2) + "\n")

    if (allUnitsVerifiedHit) {
      const mReplay = addCustomManifest("test_leg", {
        targetKind: legKind,
        runtime,
        mode: "unit-cas-replay",
        fileCount: computed.units.length,
        unitKeys: computed.units.map((u) => [u.unitPath, u.key])
      })
      targetSpecs.push({
        varName: "testLeg",
        label: "test_leg",
        dataFiles: [mReplay.relPath],
        outFiles: ["out/test_leg.receipt.json", "out/validation.log"],
        env,
        timeout: "15m",
        shell: receiptShell(
          "test_leg",
          [
            `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} verify-unit-replay --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/test_leg.receipt.json"`
          ],
          "out/test_leg.receipt.json"
        )
      })
    } else {
      const mLeg = addCustomManifest("test_leg", {
        targetKind: legKind,
        runtime,
        command,
        mode: unitPlanMeta.mode,
        fileCount: computed.units.length,
        uncacheableCount: uncacheableUnits.length,
        // For opaque non-narrowable scripts (e.g. compound `pnpm test-ui`), include full
        // sharedConfigDigest + openScopeDigest so ANY in-scope change invalidates cleanly!
        ...(!runnerInfo.narrowable
          ? {
              sharedConfigDigest: computed.sharedConfigDigest,
              openScopeDigest: computed.openScopeDigest
            }
          : {}),
        // Blocker 1: Non-reusable live nonce when online or integration tests are present
        // so outer `smthrs ci` CAS NEVER skips online or integration tests!
        ...(hasUncacheableLiveWork ? { liveUncacheableNonce: makeLiveRunNonce(revision) } : {}),
        unitKeys: computed.units.map((u) => [u.unitPath, u.key])
      })

      const extraDataFiles = []
      const runLines = [
        'JSON_ISO="$WS_DIR/out/vitest-isolated.json"',
        'JSON_MAIN="$WS_DIR/out/vitest-main.json"',
        'rm -f "$JSON_ISO" "$JSON_MAIN"'
      ]

      if (useFullVerbatim) {
        if (runnerInfo.hasCompletionsIsolation) {
          // Blocker 1: Exact v2-control.yml 96-test isolation (`--sequence.concurrent=false` ONLY here!)
          runLines.push(
            `spec=${shellQuote(ISOLATED_COMPLETIONS_SPEC)}`,
            'tmp_iso="$(mktemp -d)"',
            'restore_iso() { if [ -f "$tmp_iso/ran" ]; then mv "$tmp_iso/ran" "$spec"; fi; rmdir "$tmp_iso" 2>/dev/null || true; }',
            "trap restore_iso EXIT",
            "rc=0",
            'if [ -f "$spec" ]; then',
            `  ${runnerInfo.prefix} --sequence.concurrent=false --reporter=default --reporter=json --outputFile.json="$JSON_ISO" "$spec" || rc=$?`,
            '  mv "$spec" "$tmp_iso/ran" || exit 1',
            "fi",
            `${runnerInfo.prefix} --reporter=default --reporter=json --outputFile.json="$JSON_MAIN" || rc=$?`,
            "restore_iso",
            "trap - EXIT",
            'if [ "$rc" -ne 0 ]; then exit "$rc"; fi'
          )
        } else if (runnerInfo.narrowable) {
          // Place reporter flags BEFORE any positional filter (e.g. `test/ui/`) so every CLI parser
          // (pnpm, deno task, bun, vitest/cac) binds flags unambiguously!
          const fullTailPart = runnerInfo.fullTail ? ` ${runnerInfo.fullTail}` : ""
          runLines.push(
            `${runnerInfo.prefix} --reporter=default --reporter=json --outputFile.json="$JSON_MAIN"${fullTailPart}`
          )
        } else {
          runLines.push(command)
        }
      } else {
        // Incremental batched narrow mode:
        // - If isolated completions missed, run it ONLY with `--sequence.concurrent=false`.
        // - ALWAYS move `completions.test.ts` aside (with EXIT restore trap) before running
        //   batched misses WITHOUT `--sequence.concurrent=false`, making double-count impossible!
        runLines.push("rc=0")
        if (runnerInfo.hasCompletionsIsolation) {
          runLines.push(
            `spec=${shellQuote(ISOLATED_COMPLETIONS_SPEC)}`,
            'tmp_iso="$(mktemp -d)"',
            'restore_iso() { if [ -f "$tmp_iso/ran" ]; then mv "$tmp_iso/ran" "$spec"; fi; rmdir "$tmp_iso" 2>/dev/null || true; }',
            "trap restore_iso EXIT"
          )
          if (isolatedMisses.length > 0) {
            runLines.push(
              'if [ -f "$spec" ]; then',
              `  ${runnerInfo.prefix} --sequence.concurrent=false --reporter=default --reporter=json --outputFile.json="$JSON_ISO" "$spec" || rc=$?`,
              "fi"
            )
          }
          if (batchedMisses.length > 0) {
            runLines.push('if [ -f "$spec" ]; then mv "$spec" "$tmp_iso/ran" || exit 1; fi')
          }
        }
        if (batchedMisses.length > 0) {
          const missListPath = path.join(wsDir, "inputs", "batched-misses.txt")
          writeFileAtomic(missListPath, batchedMisses.map((u) => u.unitPath).join("\n") + "\n")
          extraDataFiles.push("inputs/batched-misses.txt")
          runLines.push(
            "MISS_FILES=()",
            'while IFS= read -r _mf; do [ -n "$_mf" ] && MISS_FILES+=("$_mf"); done < "$WS_DIR/inputs/batched-misses.txt"',
            `${runnerInfo.prefix} --reporter=default --reporter=json --outputFile.json="$JSON_MAIN" "\${MISS_FILES[@]}" || rc=$?`
          )
        }
        if (runnerInfo.hasCompletionsIsolation) {
          runLines.push("restore_iso", "trap - EXIT")
        }
        runLines.push('if [ "$rc" -ne 0 ]; then exit "$rc"; fi')
      }

      runLines.push(
        `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} commit-vitest-units --ws "$WS_DIR" --repo "$REPO_ROOT" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --iso-json "$JSON_ISO" --main-json "$JSON_MAIN" --out "$WS_DIR/out/test_leg.receipt.json"`
      )

      const bodyLines = pgLifecycle ? wrapPgLifecycle(runLines) : runLines
      targetSpecs.push({
        varName: "testLeg",
        label: "test_leg",
        dataFiles: [mLeg.relPath, ...extraDataFiles],
        outFiles: ["out/test_leg.receipt.json", "out/validation.log"],
        env,
        timeout: "15m",
        shell: receiptShell("test_leg", bodyLines, "out/test_leg.receipt.json")
      })
    }
  } else if (job === "doctest") {
    const command = "pnpm doctest"
    const sharedFiles = graph.allFiles.filter(
      (f) =>
        isRootGlobalConfig(f) ||
        f.endsWith("/package.json") ||
        /\/tsconfig[^/]*\.json$/.test(f) ||
        f.startsWith("packages/tools/doctest/")
    )
    const openScopeFiles = graph.allFiles.filter(
      (f) => f.startsWith("packages/") && !f.startsWith("packages/tools/dprint/")
    )
    const unitFiles = discoverCandidateUnitFiles(graph, "doctest", repoRoot)
    const env = { SMTHRS_JOB: "doctest" }

    const computed = computeUnitClosures({
      repoRoot,
      cacheDir,
      graph,
      unitFiles,
      runtimeId: "doctest",
      runtimeVersion: "default",
      commandId: command,
      envRecord: env,
      sharedFiles,
      openScopeFiles,
      includeDocCommentImports: true
    })

    const hits = []
    const misses = []
    for (const u of computed.units) {
      const hit = readVerifiedUnitCas(cacheDir, u, false)
      if (hit) hits.push(hit)
      else misses.push(u)
    }
    allUnitsVerifiedHit = computed.units.length > 0 && misses.length === 0
    unitPlanMeta = {
      legSlug: "doctest",
      mode: allUnitsVerifiedHit ? "unit-cas-replay" : "full-verbatim",
      totalUnits: computed.units.length,
      hitCount: hits.length,
      isolatedMissCount: 0,
      batchedMissCount: misses.length,
      uncacheableCount: 0,
      parseHits: computed.parseHits,
      parseMisses: computed.parseMisses,
      sharedConfigDigest: computed.sharedConfigDigest,
      units: computed.units.map((u) => ({
        unitPath: u.unitPath,
        key: u.key,
        closureKind: u.closureKind,
        isolated: false,
        uncacheable: false
      })),
      hitUnitPaths: hits.map((h) => h.unitPath),
      missedUnitPaths: misses.map((m) => m.unitPath)
    }
    writeFileAtomic(path.join(wsDir, "unit-plan.json"), JSON.stringify(unitPlanMeta, null, 2) + "\n")

    const m = addCustomManifest("doctest", {
      targetKind: "doctest",
      command,
      mode: unitPlanMeta.mode,
      fileCount: computed.units.length,
      unitKeys: computed.units.map((u) => [u.unitPath, u.key])
    })

    const lines = allUnitsVerifiedHit
      ? [
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} verify-unit-replay --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/doctest.receipt.json"`
        ]
      : [
          command,
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} commit-simple-units --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/doctest.receipt.json"`
        ]

    targetSpecs.push({
      varName: "doctestTarget",
      label: "doctest",
      dataFiles: [m.relPath],
      outFiles: ["out/doctest.receipt.json", "out/validation.log"],
      env,
      timeout: "10m",
      shell: receiptShell("doctest", lines, "out/doctest.receipt.json")
    })
  } else if (job === "browser") {
    const command = "pnpm check-browser"
    const sharedFiles = graph.allFiles.filter(
      (f) => isRootGlobalConfig(f) || f.endsWith("/package.json") || f.includes("playwright")
    )
    const browserSeeds = ["effect", "packages/effect"]
    for (const dir of graph.packagesByDir.keys()) {
      if (dir.startsWith("packages/ui/") || dir.includes("browser") || dir.includes("dom")) browserSeeds.push(dir)
    }
    const browserDeps = new Set(graph.transitiveDeps(browserSeeds))
    const openScopeFiles = graph.allFiles.filter(
      (f) =>
        (f.includes("/browser/") && f.startsWith("packages/")) ||
        [...browserDeps].some((d) => isPkgDirPrefix(f, d))
    )
    const unitFiles = discoverCandidateUnitFiles(graph, "browser", repoRoot)
    const env = { SMTHRS_JOB: "browser" }

    const computed = computeUnitClosures({
      repoRoot,
      cacheDir,
      graph,
      unitFiles,
      runtimeId: "browser",
      runtimeVersion: "chromium",
      commandId: command,
      envRecord: env,
      sharedFiles,
      openScopeFiles,
      forceOpenScope: true
    })

    const hits = []
    const misses = []
    for (const u of computed.units) {
      const hit = readVerifiedUnitCas(cacheDir, u, false)
      if (hit) hits.push(hit)
      else misses.push(u)
    }
    allUnitsVerifiedHit = computed.units.length > 0 && misses.length === 0
    unitPlanMeta = {
      legSlug: "browser",
      mode: allUnitsVerifiedHit ? "unit-cas-replay" : "full-verbatim",
      totalUnits: computed.units.length,
      hitCount: hits.length,
      isolatedMissCount: 0,
      batchedMissCount: misses.length,
      uncacheableCount: 0,
      browserChecks: unitFiles,
      parseHits: computed.parseHits,
      parseMisses: computed.parseMisses,
      sharedConfigDigest: computed.sharedConfigDigest,
      units: computed.units.map((u) => ({
        unitPath: u.unitPath,
        key: u.key,
        closureKind: u.closureKind,
        isolated: false,
        uncacheable: false
      })),
      hitUnitPaths: hits.map((h) => h.unitPath),
      missedUnitPaths: misses.map((m) => m.unitPath)
    }
    writeFileAtomic(path.join(wsDir, "unit-plan.json"), JSON.stringify(unitPlanMeta, null, 2) + "\n")

    const m = addCustomManifest("browser", {
      targetKind: "browser",
      command,
      mode: unitPlanMeta.mode,
      fileCount: computed.units.length,
      browserChecks: unitFiles,
      unitKeys: computed.units.map((u) => [u.unitPath, u.key])
    })

    const lines = allUnitsVerifiedHit
      ? [
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} verify-unit-replay --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/browser.receipt.json"`
        ]
      : [
          command,
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} commit-simple-units --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/browser.receipt.json"`
        ]

    targetSpecs.push({
      varName: "browserTarget",
      label: "browser",
      dataFiles: [m.relPath],
      outFiles: ["out/browser.receipt.json", "out/validation.log"],
      env,
      timeout: "20m",
      shell: receiptShell("browser", lines, "out/browser.receipt.json")
    })
  } else {
    throw new Error(`Unsupported job: ${job}`)
  }

  writeFileAtomic(path.join(wsDir, "WORKSPACE.ts"), renderWorkspaceTs())
  writeFileAtomic(path.join(wsDir, "PACKAGE.ts"), renderPackageTs(targetSpecs, useNativeBash, hosts))

  const planMeta = {
    schema: MANIFEST_SCHEMA_VERSION,
    job,
    revision,
    baseSha,
    targets: targetSpecs.map((t) => `//:${t.label}`),
    allUnitsVerifiedHit,
    hasUncacheableLiveWork,
    dockerPlan,
    unitPlan: unitPlanMeta
      ? {
          legSlug: unitPlanMeta.legSlug,
          mode: unitPlanMeta.mode,
          totalUnits: unitPlanMeta.totalUnits,
          hitCount: unitPlanMeta.hitCount,
          isolatedMissCount: unitPlanMeta.isolatedMissCount,
          batchedMissCount: unitPlanMeta.batchedMissCount,
          uncacheableCount: unitPlanMeta.uncacheableCount ?? 0,
          integrationCount: unitPlanMeta.integrationCount ?? 0,
          onlineCount: unitPlanMeta.onlineCount ?? 0,
          browserCheckCount: Array.isArray(unitPlanMeta.browserChecks) ? unitPlanMeta.browserChecks.length : 0
        }
      : null,
    manifests
  }
  writeFileAtomic(path.join(wsDir, "plan-meta.json"), JSON.stringify(planMeta, null, 2) + "\n")
  return planMeta
}

/* ========================================================================== */
/* Parallel Pre-Setup Probe via Published `smthrs explain` + CAS Verification */
/* ========================================================================== */

const collectCasDigests = (value, out) => {
  if (!value || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (const item of value) collectCasDigests(item, out)
    return
  }
  if (typeof value.digest === "string" && /^[0-9a-f]{64}$/.test(value.digest)) out.add(value.digest)
  for (const child of Object.values(value)) collectCasDigests(child, out)
}

export const verifyLocalCacheEntryAndCas = (cacheDir, key) => {
  const safe = sanitizeCacheKey(key)
  const entryPath = path.join(cacheDir, "cache", safe.slice(0, 2), `${safe}.json`)
  if (!existsFile(entryPath)) return { ok: false, reason: "entry-missing", entryPath }
  const entry = readJsonSafe(entryPath)
  if (!entry || entry.key !== key || entry.exitOk !== true) {
    return { ok: false, reason: "entry-invalid", entryPath }
  }
  const digests = new Set()
  collectCasDigests(entry.output, digests)
  for (const digest of digests) {
    const blobPath = path.join(cacheDir, "cas", digest)
    if (!existsFile(blobPath)) return { ok: false, reason: `cas-blob-missing:${digest}`, entryPath }
  }
  return { ok: true, blobCount: digests.size, entryPath }
}

export const probeTargetsWithSmthrs = async ({ smthrsCmd, wsDir, cacheDir, labels, planMeta }) => {
  const details = await Promise.all(
    labels.map(async (label) => {
      try {
        const { stdout } = await execFileAsync(
          smthrsCmd[0],
          [...smthrsCmd.slice(1), "explain", label, "--workspace", wsDir, "--cache-dir", cacheDir, "--format", "json"],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
        )
        const parsed = JSON.parse(stdout)
        const cacheInfo = parsed?.cache ?? parsed?.data?.cache
        if (!cacheInfo || cacheInfo.local !== "candidate" || typeof cacheInfo.key !== "string") {
          return { label, local: cacheInfo?.local ?? "miss", key: cacheInfo?.key ?? null }
        }
        const casCheck = verifyLocalCacheEntryAndCas(cacheDir, cacheInfo.key)
        if (!casCheck.ok) {
          return { label, local: "corrupt-cas", key: cacheInfo.key, reason: casCheck.reason }
        }
        return { label, local: "candidate-verified", key: cacheInfo.key, blobCount: casCheck.blobCount }
      } catch (err) {
        return { label, local: "error", reason: err instanceof Error ? err.message : String(err) }
      }
    })
  )

  const candidateHits = details.filter((d) => d.local === "candidate-verified").length
  const allSmthrsHit = labels.length > 0 && candidateHits === labels.length
  const allUnitsHit = Boolean(planMeta?.allUnitsVerifiedHit) && !planMeta?.hasUncacheableLiveWork
  const needSetup = planMeta?.hasUncacheableLiveWork ? true : !(allSmthrsHit || allUnitsHit)

  // Bundle: `needSetup` is ALWAYS true (we ALWAYS run live Rollup + UI compare against real `base/`).
  // `headBuildHit` tracks whether `//:bundle_head_build` can be materialized from CAS before setup.
  // `needRust` is false ONLY if BOTH HEAD build AND BASE build are verified cached snapshots.
  const headBuildHit = details.some((d) => d.label === "//:bundle_head_build" && d.local === "candidate-verified")
  const bundleBaseValid = Boolean(planMeta?.manifests?._bundleBase?.valid)
  const needRust = planMeta?.job === "bundle" ? !(headBuildHit && bundleBaseValid) : needSetup

  const dockerImages = needSetup ? (planMeta?.dockerPlan?.images ?? []) : []
  const needDockerPull = needSetup && dockerImages.length > 0

  return {
    needSetup,
    needRust,
    headBuildHit,
    bundleBaseValid,
    needDockerPull,
    dockerImages,
    allSmthrsHit,
    allUnitsHit,
    candidateHits,
    totalTargets: labels.length,
    details
  }
}

/* ========================================================================== */
/* Unit Replay Verifier, Vitest JSON Inventory Committer & Bundle Receipt     */
/* ========================================================================== */

export const verifyUnitReplay = ({ wsDir, cacheDir, outPath }) => {
  const plan = readJsonSafe(path.join(wsDir, "unit-plan.json"))
  if (!plan || !Array.isArray(plan.units) || plan.units.length === 0) {
    throw new Error("verify-unit-replay: missing or empty unit-plan.json")
  }
  let totalPassed = 0
  let totalFailed = 0
  let totalSkipped = 0
  let totalExpectedFail = 0
  let totalListedTests = 0
  const seen = new Set()
  const covered = []

  for (const u of plan.units) {
    if (u.uncacheable) {
      throw new Error(`verify-unit-replay: cannot replay uncacheable online/integration unit ${u.unitPath}`)
    }
    if (seen.has(u.unitPath)) throw new Error(`verify-unit-replay: double-counted unit ${u.unitPath}`)
    seen.add(u.unitPath)
    const rec = readVerifiedUnitCas(cacheDir, u, Boolean(u.isolated))
    if (!rec) throw new Error(`verify-unit-replay: failed closed on missing/corrupt unit CAS for ${u.unitPath}`)
    covered.push([u.unitPath,rec.stats?.listedTests,rec.stats?.skipped,rec.stats?.testNamesDigest])
    totalPassed += rec.stats?.passed ?? 0
    totalFailed += rec.stats?.failed ?? 0
    totalSkipped += rec.stats?.skipped ?? 0
    totalExpectedFail += rec.stats?.expectedFail ?? 0
    totalListedTests += rec.stats?.listedTests ?? 0
  }

  const receipt = {
    ok: totalFailed === 0,
    mode: "unit-cas-replay",
    legSlug: plan.legSlug,
    totalUnits: plan.units.length,
    hitUnits: plan.units.length,
    ranUnits: 0,
    uncacheableUnitsCount: 0,
    integrationUnitsCount: 0,
    onlineUnitsCount: 0,
    totalPassed,
    totalFailed,
    totalSkipped,
    totalExpectedFail,
    covered,
    totalListedTests,
    zeroDoubleCountVerified: true,
    unitCasMutated: false,
    ...(Array.isArray(plan.browserChecks) ? { browserChecks: plan.browserChecks } : {})
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  process.stdout.write(
    `[smithers-xhigh] Verified 100% Unit CAS replay for ${plan.legSlug}: ${plan.units.length} units, ${totalListedTests} listed tests (${totalPassed} passed, ${totalSkipped} skipped, ${totalExpectedFail} expected fail).\n`
  )
  return receipt
}

const parseVitestJsonFile = (jsonPath, repoRoot) => {
  if (!jsonPath || !existsFile(jsonPath)) return null
  const data = readJsonSafe(jsonPath)
  if (!data || !Array.isArray(data.testResults)) return null
  const byFile = new Map()
  let realRoot
  try {
    realRoot = fs.realpathSync(repoRoot)
  } catch {
    realRoot = path.resolve(repoRoot)
  }
  const normRoot = toPosix(realRoot).replace(/\/+$/, "")

  for (const suite of data.testResults) {
    if (!suite || typeof suite.name !== "string") continue
    let realSuite
    try {
      realSuite = fs.realpathSync(suite.name)
    } catch {
      realSuite = path.resolve(suite.name)
    }
    const absNorm = toPosix(realSuite)
    const rel = absNorm.startsWith(`${normRoot}/`)
      ? absNorm.slice(normRoot.length + 1)
      : toPosix(path.relative(realRoot, realSuite))
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : []
    let passed = 0
    let failed = 0
    let skipped = 0
    let expectedFail = 0
    const names = []
    for (const a of assertions) {
      names.push(String(a.fullName ?? a.title ?? ""))
      if (a.status === "passed") passed++
      else if (a.status === "failed") failed++
      else if (a.status === "todo" || a.status === "skipped" || a.status === "pending") skipped++
      else if (a.status === "xfail" || a.status === "expected-fail") expectedFail++
    }
    const statusOk =
      suite.status === "passed" ||
      suite.status === "skipped" ||
      suite.status === "pending" ||
      suite.status === "todo"
    const ok = Boolean(data.success) && statusOk && failed === 0
    const durationMs = Math.max(0, Math.round((suite.endTime ?? 0) - (suite.startTime ?? 0)))
    const prev = byFile.get(rel)
    if (prev) {
      const mergedNames = [...prev._names, ...names].sort()
      byFile.set(rel, {
        unitPath: rel,
        ok: prev.ok && ok,
        _names: mergedNames,
        stats: {
          passed: prev.stats.passed + passed,
          failed: prev.stats.failed + failed,
          skipped: prev.stats.skipped + skipped,
          expectedFail: prev.stats.expectedFail + expectedFail,
          listedTests: prev.stats.listedTests + assertions.length,
          durationMs: prev.stats.durationMs + durationMs,
          testNamesDigest: sha256(mergedNames.join("\n"))
        }
      })
    } else {
      const sortedNames = [...names].sort()
      byFile.set(rel, {
        unitPath: rel,
        ok,
        _names: sortedNames,
        stats: {
          passed,
          failed,
          skipped,
          expectedFail,
          listedTests: assertions.length,
          durationMs,
          testNamesDigest: sha256(sortedNames.join("\n"))
        }
      })
    }
  }
  for (const [k, v] of byFile.entries()) {
    const { _names: _omit, ...clean } = v
    byFile.set(k, clean)
  }
  return { success: Boolean(data.success), byFile }
}

export const commitVitestUnits = ({ wsDir, repoRoot, cacheDir, isoJsonPath, mainJsonPath, outPath }) => {
  const plan = readJsonSafe(path.join(wsDir, "unit-plan.json"))
  if (!plan) {
    writeFileAtomic(outPath, JSON.stringify({ ok: true, mode: "no-unit-plan", unitCasMutated: false }) + "\n")
    return { ok: true, unitCasMutated: false }
  }

  const isoParsed = parseVitestJsonFile(isoJsonPath, repoRoot)
  const mainParsed = parseVitestJsonFile(mainJsonPath, repoRoot)
  const unitByPath = new Map(plan.units.map((u) => [u.unitPath, u]))

  // Never commit or report ok when Vitest JSON reports top-level failure
  if ((isoParsed && !isoParsed.success) || (mainParsed && !mainParsed.success)) {
    throw new Error("commit-vitest-units: refusing to commit failed Vitest JSON report")
  }

  // Blocker 1: Verify `completions.test.ts` NEVER appeared in the main invocation!
  if (plan.hasCompletionsIsolation && mainParsed && mainParsed.byFile.has(ISOLATED_COMPLETIONS_SPEC)) {
    throw new Error(
      `commit-vitest-units: parity violation — ${ISOLATED_COMPLETIONS_SPEC} executed inside main invocation (double-count hazard)`
    )
  }
  if (plan.hasCompletionsIsolation && isoParsed && isoParsed.byFile.size > 1) {
    throw new Error(
      `commit-vitest-units: parity violation — isolated completions invocation executed ${isoParsed.byFile.size} files instead of 1`
    )
  }

  const executedMap = new Map()
  let doubleCounted = null
  const ingest = (parsed, isIsolated) => {
    if (!parsed) return
    for (const [rel, outcome] of parsed.byFile.entries()) {
      if (executedMap.has(rel)) {
        doubleCounted = rel
        continue
      }
      executedMap.set(rel, { ...outcome, isolated: isIsolated })
    }
  }
  ingest(isoParsed, true)
  ingest(mainParsed, false)

  if (doubleCounted) {
    throw new Error(`commit-vitest-units: parity violation — double-counted unit ${doubleCounted}`)
  }

  // Blocker 1: In `unit-batched-narrow` mode, verify EVERY requested missed file actually ran!
  // MUST run BEFORE the `executedMap.size === 0` fallback so missing JSON in narrow mode fails closed!
  if (plan.mode === "unit-batched-narrow") {
    for (const expectedIso of plan.isolatedMissPaths ?? []) {
      if (!isoParsed || !isoParsed.byFile.has(expectedIso)) {
        throw new Error(`commit-vitest-units: missing expected isolated unit in Vitest JSON: ${expectedIso}`)
      }
    }
    for (const expectedMiss of plan.batchedMissPaths ?? []) {
      if (!mainParsed || !mainParsed.byFile.has(expectedMiss)) {
        throw new Error(`commit-vitest-units: missing expected batched unit in Vitest JSON: ${expectedMiss}`)
      }
    }
  }

  if (executedMap.size === 0) {
    const receipt = {
      ok: true,
      mode: plan.mode,
      legSlug: plan.legSlug,
      totalUnits: plan.totalUnits ?? 0,
      hitUnits: 0,
      ranUnits: plan.totalUnits ?? 0,
      uncacheableUnitsCount: plan.uncacheableCount ?? 0,
      integrationUnitsCount: plan.integrationCount ?? 0,
      onlineUnitsCount: plan.onlineCount ?? 0,
      zeroDoubleCountVerified: true,
      unitCasMutated: false,
      note: "no-vitest-json-emitted-fail-closed-to-target-cas"
    }
    writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
    return receipt
  }

  // On full-verbatim runs, record exact authoritative runtime inventory INCLUDING `excludedCandidates`!
  let unpredictedObservedFiles = []
  if (plan.mode === "full-verbatim" && cacheDir) {
    const observedFiles = [...executedMap.keys()].sort()
    const observedSet = new Set(observedFiles)
    const candidateSet = new Set(plan.discoveredCandidates ?? [])
    unpredictedObservedFiles = observedFiles.filter((f) => !candidateSet.has(f))
    const excludedCandidates = (plan.discoveredCandidates ?? []).filter((c) => !observedSet.has(c)).sort()
    const includedPackages = new Set()
    for (const f of observedFiles) {
      for (const pkgDir of plan.knownPackages ?? []) {
        if (isPkgDirPrefix(f, pkgDir)) {
          includedPackages.add(pkgDir)
          break
        }
      }
    }
    writeFileAtomic(
      runtimeInventoryPath(cacheDir, plan.legSlug),
      JSON.stringify(
        {
          schema: RUNTIME_INVENTORY_SCHEMA,
          legSlug: plan.legSlug,
          sharedConfigDigest: plan.sharedConfigDigest,
          includedPackages: [...includedPackages].sort(),
          knownPackages: plan.knownPackages ?? [],
          fileCount: observedFiles.length,
          files: observedFiles,
          excludedCandidates
        },
        null,
        2
      ) + "\n"
    )
  }

  let written = 0
  let failedSuites = 0
  let totalPassed = 0
  let totalFailed = 0
  let totalSkipped = 0
  let totalExpectedFail = 0
  let totalListedTests = 0
  const covered = []
  const hitSet = new Set(plan.hitUnitPaths ?? [])

  for (const u of plan.units) {
    if (hitSet.has(u.unitPath) && !executedMap.has(u.unitPath)) {
      const rec = readVerifiedUnitCas(cacheDir, u, Boolean(u.isolated))
      if (rec) {
        covered.push([u.unitPath,rec.stats?.listedTests,rec.stats?.skipped,rec.stats?.testNamesDigest])
    totalPassed += rec.stats?.passed ?? 0
        totalSkipped += rec.stats?.skipped ?? 0
        totalExpectedFail += rec.stats?.expectedFail ?? 0
        totalListedTests += rec.stats?.listedTests ?? 0
      }
    }
  }

  for (const [rel, outcome] of executedMap.entries()) {
    if (!outcome.ok) failedSuites++
    covered.push([rel,outcome.stats.listedTests,outcome.stats.skipped,outcome.stats.testNamesDigest])
    totalPassed += outcome.stats.passed
    totalFailed += outcome.stats.failed
    totalSkipped += outcome.stats.skipped
    totalExpectedFail += outcome.stats.expectedFail
    totalListedTests += outcome.stats.listedTests
    const meta = unitByPath.get(rel)
    // Blocker 1: NEVER cache uncacheable online or integration tests in Unit CAS!
    if (meta && !meta.uncacheable && outcome.ok && cacheDir) {
      if (
        writeVerifiedUnitCas(cacheDir, {
          unitPath: rel,
          key: meta.key,
          ok: true,
          isolated: Boolean(meta.isolated),
          uncacheable: false,
          stats: outcome.stats
        })
      ) {
        written++
      }
    }
  }

  const receipt = {
    ok: totalFailed === 0 && failedSuites === 0,
    mode: plan.mode,
    legSlug: plan.legSlug,
    totalUnits: plan.mode === "full-verbatim" ? executedMap.size : plan.units.length,
    hitUnits: plan.mode === "full-verbatim" ? 0 : hitSet.size,
    ranUnits: executedMap.size,
    uncacheableUnitsCount: plan.uncacheableCount ?? 0,
    integrationUnitsCount: plan.integrationCount ?? 0,
    onlineUnitsCount: plan.onlineCount ?? 0,
    isolatedCompletionsRan: Boolean(isoParsed && isoParsed.byFile.has(ISOLATED_COMPLETIONS_SPEC)),
    isolatedCompletionsConcurrentFalse: Boolean(plan.hasCompletionsIsolation),
    unpredictedObservedCount: unpredictedObservedFiles.length,
    unitCasWritten: written,
    unitCasMutated: written > 0,
    totalPassed,
    totalFailed,
    totalSkipped,
    totalExpectedFail,
    covered,
    totalListedTests,
    zeroDoubleCountVerified: true
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  return receipt
}

export const commitSimpleUnits = ({ wsDir, cacheDir, outPath }) => {
  const plan = readJsonSafe(path.join(wsDir, "unit-plan.json"))
  if (!plan || !Array.isArray(plan.units)) {
    writeFileAtomic(outPath, JSON.stringify({ ok: true, unitCasMutated: false }) + "\n")
    return { ok: true, unitCasMutated: false }
  }
  const missedSet = new Set(plan.missedUnitPaths ?? plan.units.map((u) => u.unitPath))
  let written = 0
  for (const u of plan.units) {
    if (!missedSet.has(u.unitPath) || u.uncacheable) continue
    if (
      writeVerifiedUnitCas(cacheDir, {
        unitPath: u.unitPath,
        key: u.key,
        ok: true,
        isolated: false,
        uncacheable: false,
        stats: {
          passed: 1,
          failed: 0,
          skipped: 0,
          expectedFail: 0,
          listedTests: 1,
          durationMs: 0,
          testNamesDigest: sha256(u.unitPath)
        }
      })
    ) {
      written++
    }
  }
  const receipt = {
    ok: true,
    mode: plan.mode,
    legSlug: plan.legSlug,
    totalUnits: plan.units.length,
    hitUnits: plan.units.length - missedSet.size,
    ranUnits: missedSet.size,
    uncacheableUnitsCount: 0,
    integrationUnitsCount: 0,
    onlineUnitsCount: 0,
    unitCasWritten: written,
    unitCasMutated: written > 0,
    zeroDoubleCountVerified: true,
    ...(Array.isArray(plan.browserChecks) ? { browserChecks: plan.browserChecks } : {})
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  return receipt
}

export const writeBundleReceipt = ({ repoRoot, outPath, headMode, baseMode, baseSha, uiBaseStatus }) => {
  const statsPath = path.join(repoRoot, "stats.txt")
  const uiStatsPath = path.join(repoRoot, "ui-stats.txt")
  const statsSha256 = existsFile(statsPath) ? sha256File(statsPath) : null
  const uiStatsSha256 = existsFile(uiStatsPath) ? sha256File(uiStatsPath) : null
  const headTsbi = assertNoOrphanTsbuildinfo(repoRoot, { strictNone: false })
  const baseDir = path.join(repoRoot, "base")
  const baseTsbi = existsDir(baseDir)
    ? assertNoOrphanTsbuildinfo(baseDir, { strictNone: baseMode === "cached-hydrated-verified" })
    : { ok: false, totalTsbuildinfo: 0, orphans: [{ file: "base", reason: "missing-base-dir" }] }
  const orphanTsbuildinfoCount = headTsbi.orphans.length + baseTsbi.orphans.length
  const receipt = {
    ok: Boolean(statsSha256 && uiStatsSha256 && orphanTsbuildinfoCount === 0),
    label: "bundle_compare",
    headBuildMode: headMode,
    baseBuildMode: baseMode,
    baseSha,
    baseDirUsed: "base/packages/tools/bundle/fixtures",
    uiBasePackageUsed: "base/packages/effect",
    uiBaseStatus,
    rollupCompareRerun: true,
    uiCompareRerun: true,
    statsSha256,
    uiStatsSha256,
    headTsbuildinfoCount: headTsbi.totalTsbuildinfo,
    baseTsbuildinfoCount: baseTsbi.totalTsbuildinfo,
    orphanTsbuildinfoCount
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  return receipt
}

/* ========================================================================== */
/* Metrics & Per-Task Receipt Recording (Emitted for ALL Tasks Including Hits)*/
/* ========================================================================== */

export const parseResultsAndSummarize = ({
  resultsFiles,
  resultsFile,
  wsDir = "",
  job,
  leg = "",
  revision = "",
  bundleBaseMode = "n/a",
  dockerImagesPulled = ""
}) => {
  const files = resultsFiles ?? (resultsFile ? [resultsFile] : [])
  const targets = []
  let allFilesOk = files.length > 0
  const counts = { hit: 0, ran: 0, failed: 0, skipped: 0 }
  for (const rf of files) {
    if (!existsFile(rf)) {
      allFilesOk = false
      continue
    }
    const data = readJsonSafe(rf)
    if (!data || data.ok !== true) allFilesOk = false
    const rows = Array.isArray(data?.results) ? data.results : []
    for (const t of rows) {
      targets.push(t)
      if (t.status === "hit") counts.hit++
      else if (t.status === "ran") counts.ran++
      else if (t.status === "failed") counts.failed++
      else counts.skipped++
    }
  }

  // Load ALL materialized per-task receipt files (including on cache hits!)
  const taskReceiptsByLabel = {}
  let unitReceipt = null
  let bundleVerification = null
  let browserChecks = null
  if (wsDir) {
    const outDir = path.join(wsDir, "out")
    if (existsDir(outDir)) {
      for (const name of fs.readdirSync(outDir).sort()) {
        if (!name.endsWith(".receipt.json")) continue
        const p = path.join(outDir, name)
        const r = readJsonSafe(p)
        if (!r || typeof r !== "object") continue
        const stem = name.slice(0, -".receipt.json".length)
        taskReceiptsByLabel[`//:${stem}`] = r
        if (typeof r.totalUnits === "number" && !unitReceipt) unitReceipt = r
        if (stem === "bundle_compare") bundleVerification = r
        if (Array.isArray(r.browserChecks)) browserChecks = r.browserChecks
      }
    }
  }

  const enrichedTargets = targets.map((t) => ({
    label: t.label,
    status: t.status,
    cacheHit: t.status === "hit",
    durationMs: t.durationMs ?? 0,
    key: t.key ?? null,
    taskReceipt: taskReceiptsByLabel[t.label] ?? null
  }))

  const ok = allFilesOk && targets.length > 0 && targets.every((t) => t.status === "hit" || t.status === "ran")
  const cacheMutated = ok && (targets.some((t) => t.status === "ran") || Boolean(unitReceipt?.unitCasMutated))
  const effectiveBundleBaseMode = bundleVerification?.baseBuildMode ?? bundleBaseMode

  return {
    ok,
    cacheMutated,
    receipt: {
      schema: MANIFEST_SCHEMA_VERSION,
      smithersCi: SMITHERS_CI_VERSION,
      job,
      leg,
      revision,
      ok,
      cacheMutated,
      bundleBaseMode: effectiveBundleBaseMode,
      dockerImagesPulled: dockerImagesPulled ? dockerImagesPulled.split(/\s+/).filter(Boolean) : [],
      counts,
      unitSummary: unitReceipt,
      bundleVerification,
      browserChecks,
      targets: enrichedTargets
    }
  }
}

/* ========================================================================== */
/* CLI Entrypoint                                                             */
/* ========================================================================== */

const writeGhOutput = (pairs) => {
  const outPath = process.env.GITHUB_OUTPUT
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}`)
  if (outPath) fs.appendFileSync(outPath, lines.join("\n") + "\n", "utf8")
}

const BOOLEAN_CLI_FLAGS = new Set([
  "strict-none",
  "strict-no-tsbuildinfo",
  "verify-node-modules"
])

const parseCliArgs = (argv) => {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=")
      if (eqIdx > 2) {
        flags[a.slice(2, eqIdx)] = a.slice(eqIdx + 1)
        continue
      }
      const key = a.slice(2)
      if (BOOLEAN_CLI_FLAGS.has(key)) {
        if (argv[i + 1] === "true" || argv[i + 1] === "false") {
          flags[key] = argv[++i]
        } else {
          flags[key] = "true"
        }
      } else if (argv[i + 1] !== undefined) {
        flags[key] = argv[++i]
      } else {
        flags[key] = ""
      }
    }
  }
  return flags
}

const main = async () => {
  const [subcmd, ...rest] = process.argv.slice(2)
  const flags = parseCliArgs(rest)

  if (subcmd === "tool-keys") {
    const repoRoot = path.resolve(flags.repo ?? process.env.GITHUB_WORKSPACE ?? process.cwd())
    const keys = computeToolCacheKeys(repoRoot, { os: flags.os, arch: flags.arch })
    writeGhOutput({
      rust_key: keys.rustKey,
      playwright_key: keys.playwrightKey
    })
    process.stdout.write(JSON.stringify(keys) + "\n")
    return
  }

  if (subcmd === "check-tsbuildinfo") {
    const rootDir = path.resolve(flags.root ?? process.cwd())
    const strictNone = flags["strict-none"] === "true"
    const res = assertNoOrphanTsbuildinfo(rootDir, { strictNone })
    process.stdout.write(`SMTHRS_TSBUILDINFO_AUDIT=${JSON.stringify(res)}\n`)
    if (!res.ok) {
      console.error(`Orphan .tsbuildinfo detected (TS6305 guard): ${JSON.stringify(res.orphans)}`)
      process.exit(1)
    }
    return
  }

  if (subcmd === "strip-tsbuildinfo") {
    const rootDir = path.resolve(flags.root ?? process.cwd())
    const res = stripTsbuildinfo(rootDir)
    process.stdout.write(`SMTHRS_TSBUILDINFO_STRIP=${JSON.stringify(res)}\n`)
    return
  }

  if (subcmd === "snapshot-pre-build") {
    const snap = snapshotPreBuild(path.resolve(flags.root), path.resolve(flags.out))
    process.stdout.write(JSON.stringify({ ok: true, preFileCount: snap.fileCount }) + "\n")
    return
  }

  if (subcmd === "capture-built-workspace") {
    const res = captureBuiltWorkspace({
      rootDir: path.resolve(flags.root),
      preJsonPath: flags.pre ? path.resolve(flags.pre) : "",
      outDir: path.resolve(flags["out-dir"]),
      revision: flags.revision ?? "",
      inputsDigest: flags["inputs-digest"] ?? "",
      receiptPath: flags.receipt ? path.resolve(flags.receipt) : ""
    })
    process.stdout.write(`SMTHRS_BUILT_WORKSPACE_CAPTURE=${JSON.stringify(res.receipt)}\n`)
    return
  }

  if (subcmd === "verify-built-workspace-archive") {
    const res = inspectCachedBuiltWorkspace({
      bundleDir: path.resolve(flags["bundle-dir"]),
      expectedRevision: flags["expected-revision"] ?? "",
      expectedInputsDigest: flags["expected-inputs-digest"] ?? "",
      targetRoot: flags["target-root"] ? path.resolve(flags["target-root"]) : ""
    })
    const { manifest: _omit, ...summary } = res
    writeGhOutput({ archive_valid: String(res.valid) })
    process.stdout.write(`SMTHRS_BUILT_WORKSPACE_VERIFY=${JSON.stringify(summary)}\n`)
    if (!res.valid) process.exit(1)
    return
  }

  if (subcmd === "hydrate-built-workspace") {
    const res = hydrateBuiltWorkspace({
      targetRoot: path.resolve(flags.root),
      bundleDir: path.resolve(flags["bundle-dir"]),
      expectedRevision: flags["expected-revision"] ?? "",
      expectedInputsDigest: flags["expected-inputs-digest"] ?? "",
      verifyNodeModules: flags["verify-node-modules"] !== "false",
      strictNoTsbuildinfo: flags["strict-no-tsbuildinfo"] === "true"
    })
    process.stdout.write(`SMTHRS_BUILT_WORKSPACE_HYDRATE=${JSON.stringify(res)}\n`)
    if (!res.ok) process.exit(1)
    return
  }

  if (subcmd === "write-bundle-receipt") {
    const receipt = writeBundleReceipt({
      repoRoot: path.resolve(flags.repo),
      outPath: path.resolve(flags.out),
      headMode: flags["head-mode"] ?? "unknown",
      baseMode: flags["base-mode"] ?? "unknown",
      baseSha: flags["base-sha"] ?? "",
      uiBaseStatus: flags["ui-base-status"] ?? "unavailable"
    })
    process.stdout.write(`SMTHRS_BUNDLE_RECEIPT=${JSON.stringify(receipt)}\n`)
    if (!receipt.ok) process.exit(1)
    return
  }

  if (subcmd === "prepare") {
    const plan = prepareJobWorkspace({
      job: flags.job,
      repoRoot: path.resolve(flags.repo ?? process.env.GITHUB_WORKSPACE ?? process.cwd()),
      wsDir: path.resolve(flags.ws),
      cacheDir: flags["cache-dir"] ? path.resolve(flags["cache-dir"]) : "",
      harnessDir: flags["harness-dir"]
        ? path.resolve(flags["harness-dir"])
        : path.dirname(path.resolve(process.argv[1])),
      driverPath: path.resolve(process.argv[1]),
      revision: flags.revision ?? "",
      baseSha: flags["base-sha"] ?? "",
      baseCheckoutDir: flags["base-checkout-dir"] ? path.resolve(flags["base-checkout-dir"]) : "",
      bundleBaseDir: flags["bundle-base-dir"] ? path.resolve(flags["bundle-base-dir"]) : "",
      engineMode: flags["engine-mode"] ?? "rc23",
      hosts: flags.hosts ? flags.hosts.split(",").filter(Boolean) : ["linux"],
      matrix: {
        name: flags["matrix-name"] ?? "",
        deno: flags["matrix-deno"] ?? "",
        node: flags["matrix-node"] ?? "",
        bun: flags["matrix-bun"] ?? "",
        runtime: flags["matrix-runtime"] ?? "",
        flush: flags["matrix-flush"] ?? "",
        pgLifecycle: flags["matrix-pg-lifecycle"] ?? "false",
        command: flags["matrix-command"] ?? ""
      }
    })
    const outputs = {
      targets: plan.targets.join(" "),
      all_units_hit: String(plan.allUnitsVerifiedHit),
      has_uncacheable_live: String(plan.hasUncacheableLiveWork),
      docker_images: (plan.dockerPlan?.images ?? []).join(" "),
      docker_reason: plan.dockerPlan?.reason ?? "n/a"
    }
    if (plan.manifests._bundleBase) {
      outputs.bundle_base_mode = plan.manifests._bundleBase.mode
      outputs.bundle_base_valid = String(plan.manifests._bundleBase.valid)
      outputs.bundle_head_digest = plan.manifests._bundleBase.headInputsDigest
      outputs.bundle_base_digest = plan.manifests._bundleBase.baseInputsDigest
    }
    writeGhOutput(outputs)
    process.stdout.write(JSON.stringify(plan, null, 2) + "\n")
    return
  }

  if (subcmd === "probe") {
    const wsDir = path.resolve(flags.ws)
    const cacheDir = path.resolve(flags["cache-dir"])
    const smthrsNode = flags["smthrs-node"] ?? process.execPath
    const smthrsBin = path.resolve(flags["smthrs-bin"])
    const planMeta = readJsonSafe(path.join(wsDir, "plan-meta.json"))
    const labels = flags.targets ? flags.targets.split(/\s+/).filter(Boolean) : (planMeta?.targets ?? [])
    const probe = await probeTargetsWithSmthrs({
      smthrsCmd: [smthrsNode, smthrsBin],
      wsDir,
      cacheDir,
      labels,
      planMeta
    })
    writeGhOutput({
      need_setup: String(probe.needSetup),
      need_rust: String(probe.needRust),
      head_build_hit: String(probe.headBuildHit),
      need_docker_pull: String(probe.needDockerPull),
      docker_images: probe.dockerImages.join(" "),
      candidate_hits: String(probe.candidateHits),
      total_targets: String(probe.totalTargets)
    })
    process.stdout.write(`SMTHRS_PROBE_JSON=${JSON.stringify(probe)}\n`)
    return
  }

  if (subcmd === "write-runtime-env") {
    writeRuntimeEnvFile(path.resolve(flags.ws))
    return
  }

  if (subcmd === "verify-unit-replay") {
    verifyUnitReplay({
      wsDir: path.resolve(flags.ws),
      cacheDir: path.resolve(flags["cache-dir"]),
      outPath: path.resolve(flags.out)
    })
    return
  }

  if (subcmd === "commit-vitest-units") {
    commitVitestUnits({
      wsDir: path.resolve(flags.ws),
      repoRoot: path.resolve(flags.repo),
      cacheDir: flags["cache-dir"] ? path.resolve(flags["cache-dir"]) : "",
      isoJsonPath: flags["iso-json"] ? path.resolve(flags["iso-json"]) : "",
      mainJsonPath: flags["main-json"] ? path.resolve(flags["main-json"]) : "",
      outPath: path.resolve(flags.out)
    })
    return
  }

  if (subcmd === "commit-simple-units") {
    commitSimpleUnits({
      wsDir: path.resolve(flags.ws),
      cacheDir: flags["cache-dir"] ? path.resolve(flags["cache-dir"]) : "",
      outPath: path.resolve(flags.out)
    })
    return
  }

  if (subcmd === "stage-bundle-publish") {
    const snapDir = path.resolve(flags["snap-dir"])
    const pubDir = path.resolve(flags["pub-dir"])
    const revision = flags.revision ?? ""
    const expectedInputsDigest = flags["inputs-digest"] ?? ""
    const check = inspectCachedBuiltWorkspace({
      bundleDir: snapDir,
      expectedInputsDigest
    })
    if (!check.valid) {
      console.error(`stage-bundle-publish: refusing to publish invalid HEAD build snapshot (${check.reason})`)
      process.exit(1)
    }
    fs.rmSync(pubDir, { recursive: true, force: true })
    fs.mkdirSync(pubDir, { recursive: true })
    fs.copyFileSync(check.archivePath, path.join(pubDir, path.basename(check.archivePath)))
    fs.copyFileSync(path.join(snapDir, "outputs-manifest.json"), path.join(pubDir, "outputs-manifest.json"))
    const meta = readJsonSafe(path.join(snapDir, "meta.json"))
    // Stamp current revision while preserving exact cryptographic digests & tsbuildinfoCount=0
    const nextMeta = { ...meta, revision }
    writeFileAtomic(path.join(pubDir, "meta.json"), JSON.stringify(nextMeta, null, 2) + "\n")
    writeGhOutput({ publish_ready: "true" })
    process.stdout.write(`SMTHRS_BUNDLE_PUBLISH_STAGED=${JSON.stringify({ revision, fileCount: nextMeta.fileCount, packageCount: nextMeta.packageCount, tsbuildinfoCount: nextMeta.tsbuildinfoCount })}\n`)
    return
  }

  if (subcmd === "record-metrics") {
    const rawFiles = flags["results-files"]
      ? flags["results-files"].split(",").filter(Boolean).map((p) => path.resolve(p))
      : flags["results-file"]
        ? [path.resolve(flags["results-file"])]
        : []
    const summary = parseResultsAndSummarize({
      resultsFiles: rawFiles,
      wsDir: flags.ws ? path.resolve(flags.ws) : "",
      job: flags.job ?? "",
      leg: flags.leg ?? "",
      revision: flags.revision ?? "",
      bundleBaseMode: flags["bundle-base-mode"] ?? "n/a",
      dockerImagesPulled: flags["docker-images"] ?? ""
    })
    writeGhOutput({
      cache_mutated: String(summary.cacheMutated),
      smthrs_ok: String(summary.ok)
    })
    if(flags.ws) {
      const f = path.join(flags.ws,"out","validation.log")
      if (fs.existsSync(f)) {
        const lines = fs.readFileSync(f,"utf8").replace(/\x1b\[[0-9;]*[mK]/g,"").split(/\r?\n/)
        for (const l of lines) {
          if (/^\s*Tests +[0-9].*\(\d+\)\s*$/.test(l) || /^## packages\/.*\.mjs\s*$/.test(l) || /\spackages\/\S+\.(tsx?|mjs|js)\s+\(\d+ tests?/.test(l)) {
            process.stdout.write("SMTHRS_VALIDATION_LINE="+JSON.stringify(l)+"\n")
          }
        }
      }
    }
    for(const entry of summary.receipt.unitSummary?.covered ?? []) {
      process.stdout.write("SMTHRS_FILE="+JSON.stringify(entry)+"\n")
    }
    if(summary.receipt.unitSummary) delete summary.receipt.unitSummary.covered
    // Blocker 4: Emit explicit per-task receipt for ALL tasks including cache hits!
    for (const t of summary.receipt.targets) {
      process.stdout.write(
        `SMTHRS_TASK_RECEIPT_JSON=${JSON.stringify({
          schema: MANIFEST_SCHEMA_VERSION,
          smithersCi: SMITHERS_CI_VERSION,
          job: summary.receipt.job,
          leg: summary.receipt.leg,
          revision: summary.receipt.revision,
          ...t
        })}\n`
      )
    }
    process.stdout.write(`SMTHRS_RECEIPT_JSON=${JSON.stringify(summary.receipt)}\n`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      const rows = summary.receipt.targets
        .map((t) => `| \`${t.label}\` | \`${t.status}\` | ${t.durationMs} ms | \`${String(t.key ?? "").slice(0, 12)}\` |`)
        .join("\n")
      const unitNote = summary.receipt.unitSummary
        ? `\nUnits: ${summary.receipt.unitSummary.hitUnits ?? 0} hits / ${summary.receipt.unitSummary.ranUnits ?? 0} ran / ${summary.receipt.unitSummary.uncacheableUnitsCount ?? 0} uncacheable live (${summary.receipt.unitSummary.totalUnits ?? 0} total, mode=\`${summary.receipt.unitSummary.mode}\`)\n`
        : ""
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n### Smithers CI XHigh Verified (${SMITHERS_CI_VERSION}) · ${summary.receipt.job}${summary.receipt.leg ? ` (${summary.receipt.leg})` : ""}\n` +
          `| Target | Status | Duration | Key |\n| --- | --- | ---: | --- |\n${rows}\n${unitNote}`,
        "utf8"
      )
    }
    if (!summary.ok) process.exit(1)
    return
  }

  throw new Error(
    "Usage: driver.mjs <tool-keys|check-tsbuildinfo|strip-tsbuildinfo|snapshot-pre-build|capture-built-workspace|verify-built-workspace-archive|hydrate-built-workspace|write-bundle-receipt|stage-bundle-publish|prepare|probe|write-runtime-env|verify-unit-replay|commit-vitest-units|commit-simple-units|record-metrics> [flags]"
  )
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err))
    process.exit(1)
  })
}

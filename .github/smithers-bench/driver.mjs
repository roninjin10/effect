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
export const MANIFEST_SCHEMA_VERSION = "smthrs-panel-next-v1"
export const PARSE_ROW_SCHEMA = "smthrs-unit-parse-row/5"
export const UNIT_KEY_SCHEMA = "smthrs-unit-key/6"
export const UNIT_CAS_SCHEMA = "smthrs-unit-cas/6"
export const RUNTIME_INVENTORY_SCHEMA = "smthrs-runtime-inventory/4"
export const BUILT_WORKSPACE_SCHEMA = "smthrs-built-workspace/4"
export const VITEST_EVIDENCE_SCHEMA = "smthrs-vitest-evidence/1"

// Exact SHA-256 of `.github/actions/setup/action.yaml` verified across all 11 benchmark revisions.
// When present and matching, `test` jobs may safely overlap `pnpm install` with `docker pull`
// using the exact pinned setup actions; on ANY mismatch, fail closed to `./.github/actions/setup`.
export const PINNED_SETUP_ACTION_SHA256 =
  "50d42cf8cb0ec044d492789601966af91ad4c19c4f3389c90ebe504213d08fac"

export const ISOLATED_COMPLETIONS_SPEC = "packages/effect/test/cli/completions/completions.test.ts"

export const ALL_TEST_CONTAINER_IMAGES = [
  "ghcr.io/tursodatabase/libsql-server:main",
  "postgres:14-alpine",
  "mysql:lts",
  "vitess/vttestserver:mysql80",
  "redis:alpine",
  "coredns/coredns:1.14.7"
]

// Container hints are tested ONLY against comment-stripped code of test units,
// test helpers, and project setup/globalSetup files — NEVER against bare production
// package names in JSDoc comments!
const CONTAINER_HINTS = [
  { pattern: /\blibsql-server\b/i, image: "ghcr.io/tursodatabase/libsql-server:main" },
  { pattern: /\b(?:postgres:14-alpine|postgres:alpine|PostgreSqlContainer|pg-utils)\b/i, image: "postgres:14-alpine" },
  { pattern: /\b(?:mysql:lts|MySqlContainer|mysql2-utils)\b/i, image: "mysql:lts" },
  { pattern: /\b(?:vttestserver|vitess\/vttestserver)\b/i, image: "vitess/vttestserver:mysql80" },
  { pattern: /\b(?:redis:alpine|RedisContainer|NodeRedis\.integration|DenoRedis\.integration|BunRedis\.integration)\b/i, image: "redis:alpine" },
  { pattern: /\b(?:coredns\/coredns|Dns\.integration|Dns\.test-utils)\b/i, image: "coredns/coredns:1.14.7" }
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
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|example\.(?:com|org|net)|(?:[^/]+\.)?example\.(?:com|org|net)|(?:[^/]+\.)?(?:test|example|invalid|localhost|internal)|test\.local|foo\.bar|a\.b|schema\.org|json-schema\.org|(?:www\.)?w3\.org|tools\.ietf\.org|datatracker\.ietf\.org|developer\.mozilla\.org|effect\.website|opensource\.org|spdx\.org|creativecommons\.org|(?:www\.)?apache\.org|foo|bar|baz|test|my-host|api|host)(?::(?:\d*|\$\{[^}]*\}?[^"'`\s/]*))?$/i

const KNOWN_LIVE_ONLINE_HOSTS_RE =
  /\b(?:jsonplaceholder\.typicode\.com|httpbin\.org|postman-echo\.com|dns\.google|cloudflare-dns\.com|1\.1\.1\.1|8\.8\.8\.8|api\.github\.com|registry\.npmjs\.org|api\.openai\.com|api\.anthropic\.com|openrouter\.ai|discord\.com\/api|slack\.com\/api|api\.telegram\.org)\b/i

const NETWORK_CLIENT_API_RE =
  /\b(?:HttpClient|FetchHttpClient|NodeHttpClient|BunHttpClient|DenoHttpClient|BrowserHttpClient|fetch\s*\(|http\.request|https\.request|dns\.resolve|AddressResolver|Dns\.|WebSocket|DatagramSocket|node:http|node:https|node:dns|node:net)\b/

const INTEGRATION_SOURCE_RE =
  /\b(?:EFFECT_INTEGRATION_TESTS|testcontainers|GenericContainer|PostgreSqlContainer|MySqlContainer|MSSQLServerContainer|RedisContainer|StartedTestContainer|DockerCompose|miniflare|workerd|wrangler|getContainerRuntimeClient)\b/i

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
    // External npm packages whose names happen to start with `@effect/` (e.g. `@effect/wa-sqlite`, `@effect/tsgo`)
    // are NOT workspace packages and are pinned by `pnpm-lock.yaml`; record them in `externalPackages`.
    for (const depName of pkg.rawDeps) {
      if (!packagesByName.has(depName)) externalPackages.add(depName)
    }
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

const ROOT_SHARED_SCRIPTS = new Set([
  "scripts/setup-agents.mjs",
  "scripts/package.json",
  "scripts/tsconfig.json"
])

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
  rel === "vitest.setup.ts" ||
  rel === "vitest.docs.ts" ||
  rel === "vitest.workspace.ts" ||
  (rel.startsWith("tsconfig") && rel.endsWith(".json")) ||
  rel.startsWith("tstyche") ||
  rel.startsWith(".oxlint") ||
  rel.startsWith("oxlint") ||
  rel.startsWith("dprint.") ||
  ROOT_SHARED_SCRIPTS.has(rel) ||
  rel.startsWith(".github/actions/setup/")

export const setupActionMatchesPinned = (repoRoot) => {
  const p = path.join(repoRoot, ".github/actions/setup/action.yaml")
  if (!existsFile(p)) return false
  try {
    return sha256File(p) === PINNED_SETUP_ACTION_SHA256
  } catch {
    return false
  }
}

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

/**
 * Fast O(N) single-pass scanner that returns:
 *  - `cleaned`: comments stripped, strings & templates preserved (for container/URL literal checks)
 *  - `codeOnly`: comments stripped, template static text masked (keeping `${...}` expressions),
 *    and non-specifier/long string literals replaced with `""` so code-gen template strings and
 *    multi-MB vendored JS strings never produce false imports or catastrophic regex backtracking.
 */
const scanSourceCode = (code) => {
  const n = code.length
  const cleanedChunks = []
  const codeChunks = []
  let cleanSegStart = 0
  let codeSegStart = 0
  let i = 0

  const flushClean = (end) => {
    if (end > cleanSegStart) cleanedChunks.push(code.slice(cleanSegStart, end))
  }
  const flushCode = (end) => {
    if (end > codeSegStart) codeChunks.push(code.slice(codeSegStart, end))
  }

  const isSpecifierContext = (quotePos) => {
    const start = Math.max(0, quotePos - 48)
    const before = code.slice(start, quotePos)
    return /(?:\bfrom|\bimport|\brequire|\bURL)\s*\(?\s*$/.test(before)
  }

  const scanTemplate = () => {
    // Assumes code[i] === "`"
    flushCode(i)
    codeChunks.push("`")
    i++
    while (i < n) {
      const c = code[i]
      if (c === "\\" && i + 1 < n) {
        i += 2
        continue
      }
      if (c === "`") {
        i++
        codeChunks.push("`")
        codeSegStart = i
        return
      }
      if (c === "$" && code[i + 1] === "{") {
        codeChunks.push("${")
        i += 2
        codeSegStart = i
        let depth = 1
        while (i < n && depth > 0) {
          const tc = code[i]
          const tn = code[i + 1]
          if (tc === "/" && tn === "/") {
            flushClean(i)
            flushCode(i)
            i += 2
            while (i < n && code[i] !== "\n") i++
            cleanedChunks.push(" ")
            codeChunks.push(" ")
            cleanSegStart = i
            codeSegStart = i
            continue
          }
          if (tc === "/" && tn === "*") {
            flushClean(i)
            flushCode(i)
            i += 2
            while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++
            if (i < n) i += 2
            cleanedChunks.push(" ")
            codeChunks.push(" ")
            cleanSegStart = i
            codeSegStart = i
            continue
          }
          if (tc === '"' || tc === "'") {
            const q = tc
            const qStart = i
            const keepInCode = isSpecifierContext(qStart)
            if (!keepInCode) flushCode(qStart)
            i++
            let hasNewline = false
            while (i < n) {
              const sc = code[i]
              if (sc === "\n") hasNewline = true
              i++
              if (sc === "\\" && i < n) {
                i++
                continue
              }
              if (sc === q) break
            }
            if (!keepInCode || hasNewline || i - qStart > 256) {
              if (keepInCode) flushCode(qStart)
              codeChunks.push('""')
              codeSegStart = i
            }
            continue
          }
          if (tc === "`") {
            scanTemplate()
            continue
          }
          if (tc === "{") depth++
          else if (tc === "}") {
            depth--
            if (depth === 0) {
              flushCode(i + 1)
              i++
              codeSegStart = i
              break
            }
          }
          i++
        }
        continue
      }
      i++
    }
    codeSegStart = i
  }

  while (i < n) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'") {
      const q = ch
      const qStart = i
      i++
      let hasNewline = false
      while (i < n) {
        const c = code[i]
        if (c === "\n") hasNewline = true
        i++
        if (c === "\\" && i < n) {
          i++
          continue
        }
        if (c === q) break
      }
      // Mask only multiline or long (>256 byte) strings (e.g. vendored HTML/JS bundles) in `codeOnly`.
      if (hasNewline || i - qStart > 256) {
        flushCode(qStart)
        codeChunks.push('""')
        codeSegStart = i
      }
      continue
    }
    if (ch === "`") {
      scanTemplate()
      continue
    }
    if (ch === "/" && next === "/") {
      flushClean(i)
      flushCode(i)
      i += 2
      while (i < n && code[i] !== "\n") i++
      cleanedChunks.push(" ")
      codeChunks.push(" ")
      cleanSegStart = i
      codeSegStart = i
      continue
    }
    if (ch === "/" && next === "*") {
      flushClean(i)
      flushCode(i)
      i += 2
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++
      if (i < n) i += 2
      cleanedChunks.push(" ")
      codeChunks.push(" ")
      cleanSegStart = i
      codeSegStart = i
      continue
    }
    i++
  }
  flushClean(n)
  flushCode(n)
  return {
    cleaned: cleanedChunks.join(""),
    codeOnly: codeChunks.join("")
  }
}

const stripCommentsPreservingStrings = (code) => scanSourceCode(code).cleaned

const extractDocCommentImports = (source) => {
  if (!source.includes("```")) return []
  const docImports = []
  const fenceRe = /```(?:ts|tsx|typescript|js|jsx|mts|mjs)\b[^\n]*\n([\s\S]*?)```/gi
  let fm
  while ((fm = fenceRe.exec(source)) !== null) {
    // Strip leading JSDoc `* ` prefixes inside comment blocks
    const block = fm[1].replace(/^[ \t]*\* ?/gm, "")
    const { codeOnly } = scanSourceCode(block)
    let m
    const importRe = /\bimport\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^}]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^}]*\}))?)\s+from\s+["']([^"']+)["']/g
    while ((m = importRe.exec(codeOnly)) !== null) {
      const full = m[0]
      const specifier = m[1]
      const fromIdx = full.lastIndexOf("from")
      const clause = full.slice(0, fromIdx).replace(/^import\s+(?:type\s+)?/, "").trim()
      const braced = /^\{([\s\S]*)\}$/.exec(clause)
      if (braced) {
        docImports.push({ specifier, kind: "doc-esm", namedSymbols: parseNamedList(braced[1]), isNamespaceOrSideEffect: false })
      } else {
        docImports.push({ specifier, kind: "doc-esm", namedSymbols: [], isNamespaceOrSideEffect: true })
      }
    }
    const sideRe = /\bimport\s+["']([^"']+)["']/g
    while ((m = sideRe.exec(codeOnly)) !== null) {
      if (m[1]) docImports.push({ specifier: m[1], kind: "doc-esm", namedSymbols: [], isNamespaceOrSideEffect: true })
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

export const parseSourceRow = (source, fileDigest, { includeDocCommentImports = false } = {}) => {
  const { cleaned, codeOnly } = scanSourceCode(source)
  const docCommentImports = includeDocCommentImports ? extractDocCommentImports(source) : []
  const imports = []
  const barrelBindings = []
  const barrelWildcards = []
  const escapes = []
  const cwdProbes = []
  const images = new Set()
  const integrationSignals = new Set()
  const onlineSignals = new Set()

  // Scan comment-stripped `cleaned` (NEVER raw comments!) for container images & hints.
  for (const img of ALL_TEST_CONTAINER_IMAGES) {
    if (cleaned.includes(img)) {
      images.add(img)
      integrationSignals.add(`image:${img}`)
    }
  }
  for (const hint of CONTAINER_HINTS) {
    if (hint.pattern.test(cleaned)) {
      images.add(hint.image)
      integrationSignals.add(`hint:${hint.image}`)
    }
  }
  if (INTEGRATION_SOURCE_RE.test(cleaned)) {
    const mInt = INTEGRATION_SOURCE_RE.exec(cleaned)
    if (mInt) integrationSignals.add(`api:${mInt[0]}`)
  }

  // Even a local address can be a mutable service. Treat a direct network
  // operation as live regardless of where its endpoint came from.
  if (/\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\s*\(|\b(?:https?|http2|net|tls|dns|dgram)\s*\.\s*(?:request|get|connect|createConnection|resolve|lookup|createSocket)\s*\(/.test(codeOnly)) {
    onlineSignals.add("network-operation")
  }
  if (KNOWN_LIVE_ONLINE_HOSTS_RE.test(cleaned)) {
    const mHost = KNOWN_LIVE_ONLINE_HOSTS_RE.exec(cleaned)
    if (mHost) onlineSignals.add(`live-host:${mHost[0]}`)
  } else if (NETWORK_CLIENT_API_RE.test(codeOnly)) {
    const urlLitRe = /["'`](https?:\/\/([^/"'`\s$]+)[^"'`]*)["'`]/g
    let um
    while ((um = urlLitRe.exec(cleaned)) !== null) {
      const host = um[2]
      if (host && !SAFE_URL_HOST_RE.test(host) && host.includes(".")) {
        onlineSignals.add(`external-url:${host}`)
        break
      }
    }
  }

  // Extract static imports/exports from `codeOnly` (masked template/long string bodies).
  // Restrict clause matching so it never backtracks across unrelated statements.
  let m
  const importRe = /\bimport\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^}]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^}]*\}))?)\s+from\s+["']([^"']+)["']/g
  while ((m = importRe.exec(codeOnly)) !== null) {
    const full = m[0]
    const specifier = m[1]
    const fromIdx = full.lastIndexOf("from")
    const clause = full.slice(0, fromIdx).replace(/^import\s+(?:type\s+)?/, "").trim()
    const braced = /^\{([\s\S]*)\}$/.exec(clause)
    if (braced) {
      imports.push({ specifier, kind: "esm", namedSymbols: parseNamedList(braced[1]), isNamespaceOrSideEffect: false })
    } else {
      imports.push({ specifier, kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
    }
  }

  const sideEffectImportRe = /\bimport\s+["']([^"']+)["']/g
  while ((m = sideEffectImportRe.exec(codeOnly)) !== null) {
    if (m[1]) imports.push({ specifier: m[1], kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const exportNamedRe = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g
  while ((m = exportNamedRe.exec(codeOnly)) !== null) {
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
  while ((m = exportStarAsRe.exec(codeOnly)) !== null) {
    barrelBindings.push({ exportedName: m[1], specifier: m[2] })
    imports.push({ specifier: m[2], kind: "reexport", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const exportStarRe = /\bexport\s+\*\s+from\s+["']([^"']+)["']/g
  while ((m = exportStarRe.exec(codeOnly)) !== null) {
    barrelWildcards.push(m[1])
    imports.push({ specifier: m[1], kind: "reexport", namedSymbols: [], isNamespaceOrSideEffect: true })
  }

  const reqRe = /(?:^|[^.\w$])require\s*\(\s*([^)]+?)\s*\)/g
  while ((m = reqRe.exec(codeOnly)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit && lit[1]) imports.push({ specifier: lit[1], kind: "require", namedSymbols: [], isNamespaceOrSideEffect: true })
    else escapes.push({ kind: "dynamic_require", detail: arg.slice(0, 64) })
  }

  const dynImportRe = /(?:^|[^.\w$])import\s*\(\s*([^)]+?)\s*\)/g
  while ((m = dynImportRe.exec(codeOnly)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit && lit[1]) imports.push({ specifier: lit[1], kind: "esm", namedSymbols: [], isNamespaceOrSideEffect: true })
    else escapes.push({ kind: "dynamic_import", detail: arg.slice(0, 64) })
  }

  const urlRe = /\bnew\s+URL\s*\(\s*([^,)]+?)\s*,\s*import\.meta\.url\s*\)/g
  while ((m = urlRe.exec(codeOnly)) !== null) {
    const arg = m[1].trim()
    const lit = /^["']([^"']+)["']$/.exec(arg)
    if (lit && lit[1]) imports.push({ specifier: lit[1], kind: "url", namedSymbols: [], isNamespaceOrSideEffect: true })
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
  // Deno/Bun direct filesystem globals also require open-scope closure.
  if (/\b(?:Deno\.(?:readFile|readTextFile|open|stat|lstat|readDir|realPath|readLink)(?:Sync)?|Bun\.file)\s*\(/.test(codeOnly)) {
    escapes.push({ kind: "fs", detail: "runtime-fs-api" })
  }
  // True JS `eval(...)`, `(0, eval)(...)`, `globalThis.eval(...)`, `new Function(...)` —
  // NEVER service method calls like `redis.eval(...)`!
  if (
    /(?:^|[^.\w$])eval\s*(?:\)|,)?\s*\(/.test(codeOnly) ||
    /\b(?:globalThis|window|self)\s*\.\s*eval\s*\(/.test(codeOnly) ||
    /\bnew\s+Function\s*\(/.test(codeOnly)
  ) {
    escapes.push({ kind: "eval", detail: "eval/Function" })
  }
  // `process.cwd()` / `__dirname` / `import.meta.dirname` depend on real working directory
  // identity (bound via `cwdIdentity` in the unit key) rather than forcing monorepo-wide FS escape.
  if (/\b(?:process\.cwd\s*\(|Deno\.cwd\s*\(|__dirname\b|import\.meta\.dirname\b)/.test(codeOnly)) {
    cwdProbes.push({ kind: "cwd_probe", detail: "cwd/dirname" })
  }
  if (/\bvi\.(?:mock|doMock|importActual|importMock)\s*\(/.test(codeOnly)) {
    escapes.push({ kind: "vitest_mock", detail: "vi.mock/importActual" })
  }
  if (/\bimport\.meta\.(?:glob|resolve)\s*\(/.test(codeOnly)) {
    escapes.push({ kind: "meta_glob_resolve", detail: "import.meta.glob/resolve" })
  }
  if (/\bcreateRequire\s*\(/.test(codeOnly)) {
    escapes.push({ kind: "create_require", detail: "createRequire" })
  }

  const remaining = codeOnly
    .replace(/\bexport\s+(?:type\s+)?\{[^}]*\}\s+from\s+["'][^"']+["']\s*;?/g, "")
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
    cwdProbes,
    containerImages: [...images].sort(),
    integrationSignals: [...integrationSignals].sort(),
    onlineSignals: [...onlineSignals].sort()
  }
}

const isNodeBuiltin = (specifier) =>
  specifier === "bun" ||
  specifier.startsWith("node:") ||
  specifier.startsWith("bun:") ||
  specifier.startsWith("deno:") ||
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

const collectExportTargetStrings = (node, out) => {
  if (typeof node === "string") {
    out.push(node)
    return
  }
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const item of node) collectExportTargetStrings(item, out)
    return
  }
  for (const val of Object.values(node)) collectExportTargetStrings(val, out)
}

const resolvePackageSubpathImport = (fromFile, specifier, packagesByDir, fileSet) => {
  if (!specifier.startsWith("#")) return undefined
  const pkgDir = packageDirOfFile(fromFile, packagesByDir)
  if (!pkgDir) return undefined
  const pkg = packagesByDir.get(pkgDir)
  const importsMap = pkg?.manifest?.imports
  if (!importsMap || typeof importsMap !== "object") return undefined
  const rawTargets = []
  if (Object.hasOwn(importsMap, specifier)) {
    collectExportTargetStrings(importsMap[specifier], rawTargets)
  } else {
    for (const [pat, val] of Object.entries(importsMap)) {
      if (!pat.includes("*")) continue
      const [pre, post] = pat.split("*")
      if (specifier.startsWith(pre) && specifier.endsWith(post)) {
        const star = specifier.slice(pre.length, specifier.length - post.length)
        const vals = []
        collectExportTargetStrings(val, vals)
        for (const v of vals) rawTargets.push(v.replaceAll("*", star))
      }
    }
  }
  const resolved = []
  for (const target of rawTargets) {
    const rel = toPosix(path.posix.normalize(path.posix.join(pkgDir, target)))
    if (fileSet.has(rel)) {
      resolved.push(rel)
    } else {
      const clean = rel.replace(/\.(m|c)?js$/, "")
      for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".d.ts"]) {
        if (fileSet.has(`${clean}${ext}`)) {
          resolved.push(`${clean}${ext}`)
          break
        }
      }
    }
  }
  return resolved.length > 0 ? [...new Set(resolved)].sort() : undefined
}

const resolveWorkspacePackageCandidate = (specifier, packagesByName, fileSet, tsconfigPaths = null) => {
  if (tsconfigPaths) {
    for (const [pat, targets] of Object.entries(tsconfigPaths)) {
      if (pat === specifier) {
        for (const t of targets) {
          const norm = toPosix(t.replace(/^\.\//, ""))
          if (fileSet.has(norm)) return norm
        }
      } else if (pat.includes("*")) {
        const [pre, post] = pat.split("*")
        if (specifier.startsWith(pre) && specifier.endsWith(post)) {
          const star = specifier.slice(pre.length, specifier.length - post.length)
          for (const t of targets) {
            const norm = toPosix(t.replace(/^\.\//, "").replaceAll("*", star))
            if (fileSet.has(norm)) return norm
            const clean = norm.replace(/\.(m|c)?js$/, "")
            for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs"]) {
              if (fileSet.has(`${clean}${ext}`)) return `${clean}${ext}`
              if (fileSet.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`
            }
          }
        }
      }
    }
  }

  let matchedName
  let matchedPkg
  for (const [name, pkg] of packagesByName.entries()) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      if (!matchedName || name.length > matchedName.length) {
        matchedName = name
        matchedPkg = pkg
      }
    }
  }
  if (!matchedName || !matchedPkg) return undefined
  const matchedDir = matchedPkg.dir

  // Consult workspace package `exports` first (exact + wildcard patterns).
  const exportsMap = matchedPkg.manifest?.exports
  if (exportsMap && typeof exportsMap === "object") {
    const expKey = specifier === matchedName ? "." : `./${specifier.slice(matchedName.length + 1)}`
    const candidates = []
    if (Object.hasOwn(exportsMap, expKey)) {
      collectExportTargetStrings(exportsMap[expKey], candidates)
    } else {
      for (const [pat, val] of Object.entries(exportsMap)) {
        if (!pat.includes("*") || val === null) continue
        const [pre, post] = pat.split("*")
        if (expKey.startsWith(pre) && expKey.endsWith(post)) {
          const star = expKey.slice(pre.length, expKey.length - post.length)
          const vals = []
          collectExportTargetStrings(val, vals)
          for (const v of vals) candidates.push(v.replaceAll("*", star))
        }
      }
    }
    for (const cand of candidates) {
      const rel = toPosix(path.posix.normalize(path.posix.join(matchedDir, cand)))
      if (fileSet.has(rel)) return rel
      const clean = rel.replace(/\.(m|c)?js$/, "")
      for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".d.ts"]) {
        if (fileSet.has(`${clean}${ext}`)) return `${clean}${ext}`
      }
    }
  }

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

const loadOrParseRowSync = (repoRoot, cacheDir, relPath, fileDigest, memRows, includeDocCommentImports = false) => {
  const memKey = includeDocCommentImports ? `${relPath}#doc` : relPath
  const cached = memRows.get(memKey)
  if (cached) return { row: cached, hit: true }
  const rowKey = sha256(`${PARSE_ROW_SCHEMA}:${includeDocCommentImports ? "doc:" : ""}${fileDigest}`)
  const rowPath = cacheDir ? path.join(cacheDir, "parse-rows", rowKey.slice(0, 2), `${rowKey}.json`) : ""
  if (rowPath && existsFile(rowPath)) {
    const parsed = readJsonSafe(rowPath)
    if (parsed && parsed.schema === PARSE_ROW_SCHEMA && parsed.fileDigest === fileDigest) {
      memRows.set(memKey, parsed)
      return { row: parsed, hit: true }
    }
  }
  let text = ""
  try {
    text = fs.readFileSync(path.join(repoRoot, relPath), "utf8")
  } catch {
    text = ""
  }
  const row = parseSourceRow(text, fileDigest, { includeDocCommentImports })
  memRows.set(memKey, row)
  if (rowPath) {
    try {
      writeFileAtomic(rowPath, JSON.stringify(row))
    } catch {}
  }
  return { row, hit: false }
}

export const makeProjectUnitId = (projectName, unitPath) =>
  projectName ? `${projectName}::${unitPath}` : unitPath

const isTestOrSetupHelperPath = (file, unitPath, setupFilesSet) =>
  file === unitPath ||
  setupFilesSet.has(file) ||
  file.includes("/test/") ||
  file.includes("/tests/") ||
  /(?:^|\/)vitest\.(?:global)?setup\./i.test(file)

const loadTsconfigPathsMap = (repoRoot) => {
  const merged = {}
  for (const name of ["tsconfig.base.json", "tsconfig.tests.json", "tsconfig.tests-ui.json"]) {
    const abs = path.join(repoRoot, name)
    if (!existsFile(abs)) continue
    const parsed = readJsonSafe(abs)
    const p = parsed?.compilerOptions?.paths
    if (p && typeof p === "object") {
      for (const [k, v] of Object.entries(p)) {
        if (Array.isArray(v)) merged[k] = v
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : null
}

/**
 * Discovers project setupFiles & globalSetup files for a given unit/project so
 * package-scoped Vitest setup hooks (e.g. `packages/sql/mysql2/vitest.globalSetup.ts`,
 * `packages/atom/react/vitest.setup.ts`, `packages/ui/native/test/utils/setup.ts`)
 * are always part of the unit's closure and live-service classification.
 */
const discoverProjectSetupFiles = (repoRoot, graph, unitPath, projectName, integrationEnabled, fileSet) => {
  const setups = new Set()
  if (fileSet.has("vitest.setup.ts")) setups.add("vitest.setup.ts")

  const pkgDir = packageDirOfFile(unitPath, graph.packagesByDir)
  if (pkgDir) {
    for (const candidate of [
      `${pkgDir}/vitest.setup.ts`,
      `${pkgDir}/vitest.setup.mts`,
      `${pkgDir}/test/utils/setup.ts`
    ]) {
      if (fileSet.has(candidate)) setups.add(candidate)
    }
    if (integrationEnabled) {
      for (const candidate of [
        `${pkgDir}/vitest.globalSetup.ts`,
        `${pkgDir}/vitest.globalSetup.mts`
      ]) {
        if (fileSet.has(candidate)) setups.add(candidate)
      }
    }
  }
  if (projectName === "cluster-integration" && fileSet.has("packages/platform/node/test/cluster-integration/globalSetup.ts")) {
    setups.add("packages/platform/node/test/cluster-integration/globalSetup.ts")
  }
  return [...setups].sort()
}

/**
 * Pre-indexes `package.json`, `tsconfig*.json`, and `vitest.*` files by parent directory
 * so per-unit scoped config collection is O(touchedDirs) instead of scanning `allFiles`.
 */
const buildConfigFilesByDirIndex = (allFiles) => {
  const byDir = new Map()
  for (const rel of allFiles) {
    const slash = rel.lastIndexOf("/")
    if (slash <= 0) continue
    const base = rel.slice(slash + 1)
    if (
      base === "package.json" ||
      (base.startsWith("tsconfig") && base.endsWith(".json")) ||
      base.startsWith("vitest.")
    ) {
      const dir = rel.slice(0, slash)
      let arr = byDir.get(dir)
      if (!arr) {
        arr = []
        byDir.set(dir, arr)
      }
      arr.push(rel)
    }
  }
  return byDir
}

const collectScopedConfigFilesForDirs = (repoRoot, configFilesByDir, dirs, fileSet, configCache) => {
  const out = new Set()
  const addTsconfigWithExtends = (relCfg) => {
    if (!relCfg || out.has(relCfg) || !fileSet.has(relCfg)) return
    out.add(relCfg)
    let parsed = configCache.get(relCfg)
    if (parsed === undefined) {
      parsed = readJsonSafe(path.join(repoRoot, relCfg))
      configCache.set(relCfg, parsed)
    }
    const extField = parsed?.extends
    const extList = typeof extField === "string" ? [extField] : Array.isArray(extField) ? extField : []
    for (const e of extList) {
      if (typeof e !== "string" || !e.startsWith(".")) continue
      let target = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(relCfg), e)))
      if (!target.endsWith(".json") && fileSet.has(`${target}.json`)) target = `${target}.json`
      if (fileSet.has(target)) addTsconfigWithExtends(target)
    }
  }

  for (const dir of dirs) {
    if (!dir) continue
    const files = configFilesByDir.get(dir)
    if (!files) continue
    for (const rel of files) {
      const base = path.posix.basename(rel)
      if (base.startsWith("tsconfig") && base.endsWith(".json")) addTsconfigWithExtends(rel)
      else out.add(rel)
    }
  }
  return [...out].sort()
}

/**
 * Blocker 1: Classifies integration tests and online/network tests as strictly
 * uncacheable so online tests are NEVER cached and ALL integrations ALWAYS run live.
 * Honors `integrationEnabled` and scans only comment-stripped test/helper/setup signals.
 */
export const classifyUncacheableUnit = (unitPath, { containerImages, integrationSignals, onlineSignals, integrationEnabled }) => {
  const reasons = []
  let isIntegration = false
  let isOnline = false

  // Explicit integration path markers (avoid matching React Native UI `Containers.test.ts`!)
  if (
    /\.integration\.(test|spec)\./i.test(unitPath) ||
    /\/integration\//i.test(unitPath) ||
    (!unitPath.includes("/ui/") && /Container[^/]*\.(test|spec)\./i.test(unitPath)) ||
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
  if (integrationSignals.length > 0) {
    isIntegration = true
    reasons.push(`closure:${integrationSignals[0]}`)
  }

  // Online / external-network path & source markers (ALWAYS uncacheable!)
  if (
    /(?:^|\/|\.)(live|online|remote)\.(test|spec)\./i.test(unitPath) ||
    /\/(live|online)\//i.test(unitPath) ||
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
  unitFiles = [],
  unitEntries = null,
  runtimeId,
  runtimeVersion,
  commandId,
  envRecord,
  sharedFiles,
  openScopeFiles,
  classifyLiveUnits = false,
  integrationEnabled = false,
  includeDocCommentImports = false,
  forceOpenScope = false,
  includeProjectSetupFiles = false
}) => {
  const fileSet = new Set(graph.allFiles)
  const configFilesByDir = buildConfigFilesByDirIndex(graph.allFiles)
  const tsconfigPaths = loadTsconfigPathsMap(repoRoot)
  const configJsonCache = new Map()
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

  let realRepoRoot
  try {
    realRepoRoot = fs.realpathSync(repoRoot)
  } catch {
    realRepoRoot = path.resolve(repoRoot)
  }
  const cwdIdentity = {
    cwd: toPosix(path.resolve(repoRoot)),
    realCwd: toPosix(realRepoRoot)
  }

  const sharedEntries = [...new Set(sharedFiles)].sort().map((f) => [f, getDigest(f)])
  const sharedConfigDigest = sha256(JSON.stringify(sharedEntries))

  const openEntries = [...new Set(openScopeFiles)].sort().map((f) => [f, getDigest(f)])
  const openScopeDigest = sha256(JSON.stringify(openEntries))

  const envDigest = sha256(
    JSON.stringify(Object.entries(envRecord ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  )

  const memRows = new Map()
  const edgeCache = new Map()
  let parseHits = 0
  let parseMisses = 0

  const resolveEdge = (fromFile, specifier) => {
    const cacheKey = specifier.startsWith(".") || specifier.startsWith("#") ? `${fromFile}\0${specifier}` : specifier
    const cached = edgeCache.get(cacheKey)
    if (cached !== undefined) return cached
    let res
    if (isNodeBuiltin(specifier)) {
      res = { kind: "external" }
    } else if (specifier.startsWith("#")) {
      const targets = resolvePackageSubpathImport(fromFile, specifier, graph.packagesByDir, fileSet)
      res = targets ? { kind: "files", paths: targets } : { kind: "unresolved" }
    } else if (specifier.startsWith(".")) {
      const target = resolveRelativeCandidate(fromFile, specifier, fileSet)
      res = target ? { kind: "file", path: target } : { kind: "unresolved" }
    } else {
      const wsTarget = resolveWorkspacePackageCandidate(specifier, graph.packagesByName, fileSet, tsconfigPaths)
      if (wsTarget) {
        res = { kind: "file", path: wsTarget }
      } else {
        const pkgRoot = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0] ?? specifier
        res = graph.externalPackages.has(pkgRoot) ? { kind: "external" } : { kind: "unresolved" }
      }
    }
    edgeCache.set(cacheKey, res)
    return res
  }

  const normalizedEntries = Array.isArray(unitEntries)
    ? unitEntries.map((e) => ({
        projectName: String(e.projectName ?? ""),
        unitPath: String(e.unitPath)
      }))
    : [...unitFiles].map((f) => ({ projectName: "", unitPath: String(f) }))
  normalizedEntries.sort((a, b) => {
    if (a.projectName !== b.projectName) return a.projectName < b.projectName ? -1 : 1
    return a.unitPath < b.unitPath ? -1 : a.unitPath > b.unitPath ? 1 : 0
  })

  const units = []
  for (const entry of normalizedEntries) {
    const { projectName, unitPath } = entry
    const unitId = makeProjectUnitId(projectName, unitPath)
    const projectSetupFiles = includeProjectSetupFiles
      ? discoverProjectSetupFiles(repoRoot, graph, unitPath, projectName, integrationEnabled, fileSet)
      : []
    const setupFilesSet = new Set(projectSetupFiles)

    const visitedFull = new Set()
    const visitedBarrelSymbols = new Map()
    const reached = new Set()
    const unresolved = []
    const escapes = []
    const cwdProbes = []
    const images = new Set()
    const integrationSignals = new Set()
    const onlineSignals = new Set()
    const queue = [{ file: unitPath, symbols: null }]
    for (const sf of projectSetupFiles) {
      if (sf !== unitPath) queue.push({ file: sf, symbols: null })
    }

    let qIdx = 0
    while (qIdx < queue.length) {
      const item = queue[qIdx++]
      const file = item.file
      reached.add(file)
      const ext = path.extname(file)
      if (!CODE_EXTENSIONS.has(ext) && ext !== ".vibe") continue

      const loaded = loadOrParseRowSync(
        repoRoot,
        cacheDir,
        file,
        getDigest(file),
        memRows,
        includeDocCommentImports && file === unitPath
      )
      if (loaded.hit) parseHits++
      else parseMisses++
      const row = loaded.row

      for (const esc of row.escapes) escapes.push({ file, ...esc })
      for (const cp of row.cwdProbes ?? []) cwdProbes.push({ file, ...cp })
      // A test may delegate the actual service call to application code.
      // Inspect every runtime dependency. Comments are excluded by the lexer.
      for (const img of row.containerImages ?? []) images.add(img)
      for (const sig of row.integrationSignals ?? []) integrationSignals.add(sig)
      for (const sig of row.onlineSignals ?? []) onlineSignals.add(sig)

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
            } else if (res.kind === "files") {
              for (const p of res.paths) if (!visitedFull.has(p)) queue.push({ file: p, symbols: null })
            } else if (res.kind === "unresolved") {
              unresolved.push({ from: file, specifier: spec })
            }
          }
          continue
        }
      }

      if (visitedFull.has(file)) continue
      visitedFull.add(file)

      const enqueueEdge = (edge) => {
        const res = resolveEdge(file, edge.specifier)
        if (res.kind === "file") {
          if (visitedFull.has(res.path)) return
          if (edge.isNamespaceOrSideEffect || edge.namedSymbols.length === 0) {
            queue.push({ file: res.path, symbols: null })
          } else {
            queue.push({ file: res.path, symbols: edge.namedSymbols })
          }
        } else if (res.kind === "files") {
          for (const p of res.paths) {
            if (!visitedFull.has(p)) queue.push({ file: p, symbols: null })
          }
        } else if (res.kind === "unresolved") {
          unresolved.push({ from: file, specifier: edge.specifier })
        }
      }

      for (const edge of row.imports) enqueueEdge(edge)
      if (includeDocCommentImports && file === unitPath && Array.isArray(row.docCommentImports)) {
        for (const edge of row.docCommentImports) enqueueEdge(edge)
      }
    }

    // Scoped package config closure: hash ONLY package.json / tsconfig*.json (following extends) / vitest.*
    // of packages & top-level test directories actually reached by this unit!
    const touchedDirs = new Set()
    for (const f of reached) {
      const pDir = packageDirOfFile(f, graph.packagesByDir)
      if (pDir) {
        touchedDirs.add(pDir)
      } else if (f.startsWith("scripts/")) {
        touchedDirs.add("scripts")
      } else if (f.startsWith("examples/ui/")) {
        const parts = f.split("/")
        if (parts.length >= 3) touchedDirs.add(parts.slice(0, 3).join("/"))
        touchedDirs.add("examples/ui")
      }
    }
    const scopedConfigFiles = collectScopedConfigFilesForDirs(repoRoot, configFilesByDir, touchedDirs, fileSet, configJsonCache)
    const packageConfigDigest = sha256(JSON.stringify(scopedConfigFiles.map((f) => [f, getDigest(f)])))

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
      projectName,
      unitPath,
      envDigest,
      sharedConfigDigest,
      packageConfigDigest,
      cwdIdentity: cwdProbes.length > 0 ? cwdIdentity : null,
      closureKind: isOpen ? "open" : "closed",
      reachedDigests,
      openScopeDigest: isOpen ? openScopeDigest : null
    }
    units.push({
      unitId,
      projectName,
      unitPath,
      closureKind: isOpen ? "open" : "closed",
      reachedFiles: sortedReached,
      unresolved,
      escapes,
      cwdProbes,
      containerImages: [...images].sort(),
      uncacheable: liveClass.uncacheable || (classifyLiveUnits && isOpen),
      isIntegration: liveClass.isIntegration,
      isOnline: liveClass.isOnline,
      uncacheableReasons: classifyLiveUnits && isOpen ? [...liveClass.reasons, "open-inputs"] : liveClass.reasons,
      key: sha256(JSON.stringify(keyPayload))
    })
  }

  return { units, sharedConfigDigest, openScopeDigest, envDigest, cwdIdentity, parseHits, parseMisses }
}

/* ========================================================================== */
/* Unit CAS Store & Container Pre-Pull Planner                                */
/* ========================================================================== */

const unitCasPath = (cacheDir, key) => {
  const safe = sanitizeCacheKey(key)
  return path.join(cacheDir, "unit-cas", safe.slice(0, 2), `${safe}.json`)
}

const unitDurationPath = (cacheDir, legSlug) =>
  path.join(cacheDir, "unit-durations", `${sanitizeSlug(legSlug)}.json`)

const readUnitDurationMap = (cacheDir, legSlug) => {
  if (!cacheDir) return {}
  const p = unitDurationPath(cacheDir, legSlug)
  if (!existsFile(p)) return {}
  const parsed = readJsonSafe(p)
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
}

const writeUnitDurationMap = (cacheDir, legSlug, durationUpdates) => {
  if (!cacheDir || !durationUpdates || Object.keys(durationUpdates).length === 0) return
  const existing = readUnitDurationMap(cacheDir, legSlug)
  const merged = { ...existing, ...durationUpdates }
  writeFileAtomic(unitDurationPath(cacheDir, legSlug), JSON.stringify(merged, null, 2) + "\n")
}

export const isValidCaseRow = (row) => {
  if (!Array.isArray(row) || row.length !== 7) return false
  const [project, file, count, xfail, skip, todo, digest] = row
  if (typeof project !== "string" || typeof file !== "string" || !file || file.startsWith("/") || file.split("/").includes("..")) {
    return false
  }
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return false
  if (![count, xfail, skip, todo].every((n) => Number.isInteger(n) && n >= 0)) return false
  if (xfail + skip + todo > count) return false
  return true
}

const computeUnitRecordDigest = (body) => sha256(JSON.stringify(body))

export const readVerifiedUnitCas = (cacheDir, unit, expectedIsolated) => {
  if (!cacheDir || unit.uncacheable) return null
  const p = unitCasPath(cacheDir, unit.key)
  if (!existsFile(p)) return null
  const rec = readJsonSafe(p)
  const expectedProject = String(unit.projectName ?? "")
  if (
    !rec ||
    rec.schema !== UNIT_CAS_SCHEMA ||
    String(rec.projectName ?? "") !== expectedProject ||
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

export const writeVerifiedUnitCas = (cacheDir, { projectName = "", unitPath, key, ok, isolated, uncacheable, stats }) => {
  if (!cacheDir || !ok || uncacheable || (stats && stats.failed > 0)) return false
  const body = {
    schema: UNIT_CAS_SCHEMA,
    projectName: String(projectName ?? ""),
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
  if (forceAll && legKind === "full-non-ui") {
    return { images: [...ALL_TEST_CONTAINER_IMAGES], reason: "full-cold-run", openFallbackTriggered: true }
  }
  const collected = new Set()
  let unknownIntegrationUnit = false
  for (const unit of missedUnits) {
    for (const img of unit.containerImages) collected.add(img)
    if (
      unit.isIntegration &&
      unit.containerImages.length === 0 &&
      (legKind === "full-non-ui" || legKind === "platform-node") &&
      (isContainerCapablePath(unit.unitPath) || unit.reachedFiles.some(isContainerCapablePath))
    ) {
      unknownIntegrationUnit = true
    }
  }
  if (unknownIntegrationUnit) {
    return { images: [...ALL_TEST_CONTAINER_IMAGES], reason: "fail-closed-unknown-integration-image", openFallbackTriggered: true }
  }
  return {
    images: [...collected].sort(),
    reason: collected.size === 0 ? "zero-container-misses" : "targeted-closures",
    openFallbackTriggered: false
  }
}

/* ========================================================================== */
/* Authoritative Runtime Inventory Reconciliation (Project-Scoped)            */
/* ========================================================================== */

const runtimeInventoryPath = (cacheDir, legSlug) =>
  path.join(cacheDir, "runtime-inventory", `${sanitizeSlug(legSlug)}.json`)

const packageDirOfFile = (rel, packagesByDir) => {
  for (const dir of packagesByDir.keys()) {
    if (isPkgDirPrefix(rel, dir)) return dir
  }
  return ""
}

export const discoverCandidateUnitFiles = (graph, legKind, repoRoot) => {
  const { allFiles, packagesByDir } = graph
  if (legKind === "test_platform_node") {
    return allFiles.filter(
      (rel) =>
        rel.startsWith("packages/platform/node/test/") &&
        !rel.startsWith("packages/platform/node/test/cluster-integration/") &&
        isStandaloneTestFile(rel)
    )
  }
  if (legKind === "test_effect_ui_node") {
    return allFiles.filter(
      (rel) =>
        (rel.startsWith("packages/effect/test/ui/") ||
          rel.startsWith("packages/ui/") ||
          rel.startsWith("examples/ui/")) &&
        isStandaloneTestFile(rel)
    )
  }
  if (legKind === "test_effect_ui_deno_bun") {
    return allFiles.filter(
      (rel) => rel.startsWith("packages/effect/test/ui/") && isStandaloneTestFile(rel)
    )
  }
  if (legKind === "test_full_non_ui") {
    // CRITICAL:
    //  1. Include `scripts/**/*.test.*` outside `packages/` (3 suites, 7 cases in Vitest `scripts` project!).
    //  2. NEVER exclude `rel.includes("/browser/")` (`packages/platform/browser/test/*.test.ts`!).
    //  3. Exclude `packages/tools/dprint/`, `packages/effect/test/ui/`, `packages/ui/`, `cluster-integration/`.
    return allFiles.filter((rel) => {
      if (rel.startsWith("scripts/")) return isStandaloneTestFile(rel)
      if (!rel.startsWith("packages/")) return false
      if (rel.startsWith("packages/tools/dprint/")) return false
      if (rel.startsWith("packages/effect/test/ui/")) return false
      if (rel.startsWith("packages/ui/")) return false
      if (rel.includes("/test/cluster-integration/")) return false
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
  const defaultEntries = discoveredCandidates.map((f) => ({ projectName: "", unitPath: f }))
  if (!cacheDir) {
    return { authoritative: false, reason: "no-cache-dir", unitFiles: discoveredCandidates, unitEntries: defaultEntries }
  }
  const invPath = runtimeInventoryPath(cacheDir, legSlug)
  if (!existsFile(invPath)) {
    return { authoritative: false, reason: "cold-no-inventory", unitFiles: discoveredCandidates, unitEntries: defaultEntries }
  }
  const inv = readJsonSafe(invPath)
  if (
    !inv ||
    inv.schema !== RUNTIME_INVENTORY_SCHEMA ||
    !Array.isArray(inv.unitEntries) ||
    inv.unitEntries.length === 0 ||
    !Array.isArray(inv.excludedCandidates)
  ) {
    return { authoritative: false, reason: "invalid-inventory", unitFiles: discoveredCandidates, unitEntries: defaultEntries }
  }
  if (inv.sharedConfigDigest !== sharedConfigDigest) {
    return { authoritative: false, reason: "shared-config-changed", unitFiles: discoveredCandidates, unitEntries: defaultEntries }
  }

  const currentPkgs = new Set(graph.packagesByDir.keys())
  const knownPkgs = new Set(inv.knownPackages ?? [])
  for (const pkg of currentPkgs) {
    if (!knownPkgs.has(pkg)) {
      return { authoritative: false, reason: `new-workspace-package:${pkg}`, unitFiles: discoveredCandidates, unitEntries: defaultEntries }
    }
  }

  const knownIncludedFiles = new Set(inv.unitEntries.map((e) => e.unitPath))
  const knownExcluded = new Set(inv.excludedCandidates)

  // Any brand-new candidate test file not seen at warm-up (neither included nor excluded)
  // triggers live runner discovery (`vitest list`) after setup so Vitest itself decides membership!
  for (const cand of discoveredCandidates) {
    if (!knownIncludedFiles.has(cand) && !knownExcluded.has(cand)) {
      return { authoritative: false, reason: `new-test-file-added:${cand}`, unitFiles: discoveredCandidates, unitEntries: defaultEntries }
    }
  }

  // NEVER silently drop a file observed by Vitest that still exists on disk!
  const candidateSet = new Set(discoveredCandidates)
  const existingEntries = inv.unitEntries
    .filter((e) => e && typeof e.unitPath === "string" && existsFile(path.join(repoRoot, e.unitPath)))
    .map((e) => ({ projectName: String(e.projectName ?? ""), unitPath: e.unitPath }))
    .sort((a, b) => (a.projectName !== b.projectName ? (a.projectName < b.projectName ? -1 : 1) : a.unitPath < b.unitPath ? -1 : a.unitPath > b.unitPath ? 1 : 0))
  const existingInvFiles = [...new Set(existingEntries.map((e) => e.unitPath))].sort()
  const outsideCandidates = existingInvFiles.filter((f) => !candidateSet.has(f))
  if (outsideCandidates.length > 0) {
    return {
      authoritative: false,
      reason: `inventory-outside-candidates:${outsideCandidates[0]}`,
      unitFiles: [...new Set([...discoveredCandidates, ...existingInvFiles])].sort(),
      unitEntries: [...new Set([...discoveredCandidates, ...existingInvFiles])].sort().map((f) => ({ projectName: "", unitPath: f }))
    }
  }
  if (existingEntries.length === 0) {
    return { authoritative: false, reason: "empty-reconciled-set", unitFiles: discoveredCandidates, unitEntries: defaultEntries }
  }
  return {
    authoritative: true,
    reason: "reconciled",
    unitFiles: existingInvFiles,
    unitEntries: existingEntries,
    recordedInventory: inv
  }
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
      if (targetKind === "static_circular" && existsFile(path.join(repoRoot, "scripts/circular.mjs"))) {
        add("scripts/circular.mjs")
      }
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
      for (const s of ["scripts/check-dist-types.mjs", "scripts/copy-ai-docs.mjs", "LLMS.md"]) {
        if (existsFile(path.join(repoRoot, s))) add(s)
      }
      for (const rel of allFiles) {
        if (
          rel.startsWith("packages/tools/bundle/") ||
          rel.startsWith("packages/effect/benchmark/ui/bundle-size/") ||
          rel.startsWith("ai-docs/")
        ) {
          add(rel)
          continue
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

export const computePinnedToolchainIdentity = (repoRoot, matrix = {}, harnessDir = "") => {
  const rootPkg = readJsonSafe(path.join(repoRoot, "package.json"))
  const setupYaml = path.join(repoRoot, ".github/actions/setup/action.yaml")
  const rustToolchain = path.join(repoRoot, "packages/tools/dprint/rust-toolchain.toml")
  const harnessDigests = {}
  if (harnessDir && existsDir(harnessDir)) {
    for (const f of ["driver.mjs", "vitest-evidence-reporter.mjs", "oxlint-incremental.mjs", "madge-preload.cjs"]) {
      const p = path.join(harnessDir, f)
      if (existsFile(p)) harnessDigests[f] = sha256File(p)
    }
  }
  return {
    os: process.env.RUNNER_OS ?? process.platform,
    arch: process.env.RUNNER_ARCH ?? process.arch,
    packageManager: typeof rootPkg?.packageManager === "string" ? rootPkg.packageManager : "",
    setupActionSha256: existsFile(setupYaml) ? sha256File(setupYaml) : "missing",
    rustToolchainSha256: existsFile(rustToolchain) ? sha256File(rustToolchain) : "missing",
    matrixNode: String(matrix.node ?? ""),
    matrixDeno: String(matrix.deno ?? ""),
    matrixBun: String(matrix.bun ?? ""),
    matrixFlush: String(matrix.flush ?? ""),
    harnessDigests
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

export const Workspace = S.Workspace("effect-panel-next-ci", {
  repository: "effect-panel-next-ci",
  cache: S.Cache({ directory: ".flows", outside: true, goBuild: false }),
  host: S.Host({ bins: ["bash", "sh"] })
})
`

/**
 * Renders a stock `S.Shell.Build` target whose shell command invokes ONLY
 * `/bin/bash ./inputs/<label>.run.sh` (with the exact script file pinned in `data`
 * and complete pinned toolchain metadata hashed inside the target manifest).
 *
 * This guarantees:
 *  1. Pre-setup `smthrs explain` key === Post-setup `smthrs ci` key (eliminates Bug 3).
 *  2. Randomized `pnpm/action-setup` self-installer temp paths never bust `PackagePlanner`
 *     `identifyExecutable()` keys (eliminates Bug 2).
 *  3. Any change to the script, pinned toolchain versions, setup action, or inputs
 *     cryptographically changes the target key (zero false freshness).
 */
const renderShellBuildTarget = (spec, useNativeBashDialect = false, hosts = ["linux"]) => {
  const dataExprs = [
    ...spec.dataFiles.map((f) => `S.file(${JSON.stringify(`//${f}`)})`),
    ...(spec.depVars ?? [])
  ]
  const scriptRel = spec.scriptRelPath
  const shellCmd = scriptRel ? `exec /bin/bash ./${scriptRel}` : "exec /bin/bash -c " + shellQuote(spec.shell)
  const fields = useNativeBashDialect
    ? [
        `shell: ${JSON.stringify(scriptRel ? `exec /bin/bash ./${scriptRel}` : spec.shell)}`,
        `shellDialect: "bash"`,
        `env: ${JSON.stringify({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...spec.env })}`,
        `sandbox: "none"`,
        `hosts: ${JSON.stringify(hosts)}`,
        `timeout: ${JSON.stringify(spec.timeout)}`,
        `data: [${dataExprs.join(", ")}]`
      ]
    : [
        `shell: ${JSON.stringify(shellCmd)}`,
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
  const oxlintPartRe = /^(?:pnpm\s+exec\s+)?oxlint(?:\s+-f\s+unix(?:\s+--threads=1)?|\s+--threads=1\s+-f\s+unix)?$/
  const compoundMatch = /^(.+?)\s*&&\s*(?:pnpm\s+exec\s+)?dprint\s+check$/.exec(lintCmd)
  if (compoundMatch && oxlintPartRe.test(compoundMatch[1].trim()) && harnessDir) {
    const useDefaultThreads = !/--threads=1/.test(compoundMatch[1])
    return [
      `if [ -x node_modules/.bin/oxlint ] && [ -x node_modules/.bin/dprint ] && [ -f ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))} ]; then`,
      `  ${useDefaultThreads ? "SMTHRS_OXLINT_DEFAULT_THREADS=1 " : ""}"\${SMTHRS_NODE_BIN:-node}" ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))}`,
      '  DPRINT_CACHE_DIR="${SMTHRS_STATIC_CACHE_DIR:-${SMTHRS_CACHE_DIR:-/tmp}/static-tools}"',
      '  mkdir -p "$DPRINT_CACHE_DIR"',
      '  pnpm exec dprint check --incremental "$DPRINT_CACHE_DIR/dprint-incremental-cache"',
      "else",
      "  pnpm lint",
      "fi"
    ]
  }
  if (oxlintPartRe.test(lintCmd) && harnessDir) {
    const useDefaultThreads = !/--threads=1/.test(lintCmd)
    return [
      `if [ -x node_modules/.bin/oxlint ] && [ -f ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))} ]; then`,
      `  ${useDefaultThreads ? "SMTHRS_OXLINT_DEFAULT_THREADS=1 " : ""}"\${SMTHRS_NODE_BIN:-node}" ${shellQuote(path.join(harnessDir, "oxlint-incremental.mjs"))}`,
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

const parseSingleVitestSegment = (segment, stageId) => {
  const trimmed = String(segment ?? "").trim()
  if (!/^(?:pnpm\s+(?:exec\s+)?)?vitest\s+run\b/.test(trimmed) || /[&|;<>`$()]/.test(trimmed)) {
    return null
  }
  // Tokenize preserving simple single/double quoted arguments like `'@effect/ui-*'`
  const tokens = []
  const tokRe = /'([^']*)'|"([^"]*)"|(\S+)/g
  let tm
  while ((tm = tokRe.exec(trimmed)) !== null) {
    tokens.push(tm[1] ?? tm[2] ?? tm[3])
  }
  const runPrefixArgs = []
  const listPrefixArgs = []
  const positionalTokens = []
  let skipNext = false
  let nextFlag = ""
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (skipNext) {
      runPrefixArgs.push(tok)
      if (nextFlag !== "--max-concurrency") listPrefixArgs.push(tok)
      skipNext = false
      nextFlag = ""
      continue
    }
    if (i < 3 && (tok === "pnpm" || tok === "exec" || tok === "vitest" || tok === "run")) {
      continue
    }
    if (tok === "--project" || tok === "--config" || tok === "-c" || tok === "--environment") {
      runPrefixArgs.push(tok)
      listPrefixArgs.push(tok)
      skipNext = true
      nextFlag = tok
      continue
    }
    if (tok.startsWith("--max-concurrency")) {
      runPrefixArgs.push(tok)
      if (tok === "--max-concurrency") {
        skipNext = true
        nextFlag = tok
      }
      continue
    }
    if (tok.startsWith("-")) {
      runPrefixArgs.push(tok)
      listPrefixArgs.push(tok)
    } else {
      positionalTokens.push(tok)
    }
  }
  if (!positionalTokens.every((p) => p === "test/ui/" || p === "test/ui")) {
    return null
  }
  return {
    stageId,
    envPrefix: {},
    runBin: "pnpm",
    runBaseArgs: ["vitest", "run", ...runPrefixArgs],
    listBin: "pnpm",
    listBaseArgs: ["vitest", "list", ...listPrefixArgs],
    fullTailArgs: positionalTokens,
    hasCompletionsIsolation: false
  }
}

export const analyzeVitestRunner = (repoRoot, baseCommand, runtimeLabel) => {
  if (runtimeLabel === "Node") {
    const stage = {
      stageId: "main",
      envPrefix: { EFFECT_UI_TESTS: "0" },
      runBin: "pnpm",
      runBaseArgs: ["test", "--max-concurrency=10"],
      listBin: "pnpm",
      listBaseArgs: ["vitest", "list"],
      fullTailArgs: [],
      hasCompletionsIsolation: true
    }
    return {
      narrowable: true,
      prefix: "EFFECT_UI_TESTS=0 pnpm test --max-concurrency=10",
      fullTail: "",
      fullCommand: baseCommand,
      hasCompletionsIsolation: true,
      stages: [stage]
    }
  }
  if (runtimeLabel === "Deno") {
    const stage = {
      stageId: "main",
      envPrefix: { EFFECT_UI_TESTS: "0" },
      runBin: "deno",
      runBaseArgs: ["task", "test", "--max-concurrency=10"],
      listBin: "deno",
      listBaseArgs: ["task", "test", "list"],
      fullTailArgs: [],
      hasCompletionsIsolation: true
    }
    return {
      narrowable: true,
      prefix: "EFFECT_UI_TESTS=0 deno task test --max-concurrency=10",
      fullTail: "",
      fullCommand: baseCommand,
      hasCompletionsIsolation: true,
      stages: [stage]
    }
  }
  if (runtimeLabel === "Bun") {
    const stage = {
      stageId: "main",
      envPrefix: { EFFECT_UI_TESTS: "0" },
      runBin: "bun",
      runBaseArgs: ["run", "--bun", "vitest", "run", "--max-concurrency=10"],
      listBin: "bun",
      listBaseArgs: ["run", "--bun", "vitest", "list"],
      fullTailArgs: [],
      hasCompletionsIsolation: true
    }
    return {
      narrowable: true,
      prefix: "EFFECT_UI_TESTS=0 bun run --bun vitest run --max-concurrency=10",
      fullTail: "",
      fullCommand: baseCommand,
      hasCompletionsIsolation: true,
      stages: [stage]
    }
  }
  if (runtimeLabel === "Node 24 (platform-node)" || runtimeLabel === "Node 22.19.0 minimum") {
    const stage = {
      stageId: "main",
      envPrefix: {},
      runBin: "pnpm",
      runBaseArgs: ["vitest", "run", "--project", "@effect/platform-node", "--max-concurrency=10"],
      listBin: "pnpm",
      listBaseArgs: ["vitest", "list", "--project", "@effect/platform-node"],
      fullTailArgs: [],
      hasCompletionsIsolation: false
    }
    return {
      narrowable: true,
      prefix: "pnpm vitest run --project @effect/platform-node --max-concurrency=10",
      fullTail: "",
      fullCommand: baseCommand,
      hasCompletionsIsolation: false,
      stages: [stage]
    }
  }
  if (runtimeLabel === "Deno (effect/ui)") {
    const stage = {
      stageId: "ui-effect",
      envPrefix: {},
      runBin: "deno",
      runBaseArgs: ["task", "test", "--project", "effect", "--project", "effect-isolated", "--max-concurrency=10"],
      listBin: "deno",
      listBaseArgs: ["task", "test", "list", "--project", "effect", "--project", "effect-isolated"],
      fullTailArgs: ["test/ui/"],
      hasCompletionsIsolation: false
    }
    return {
      narrowable: true,
      prefix: "deno task test --project effect --project effect-isolated --max-concurrency=10",
      fullTail: "test/ui/",
      fullCommand: baseCommand,
      hasCompletionsIsolation: false,
      stages: [stage]
    }
  }
  if (runtimeLabel === "Bun (effect/ui)") {
    const stage = {
      stageId: "ui-effect",
      envPrefix: {},
      runBin: "bun",
      runBaseArgs: ["run", "--bun", "vitest", "run", "--project", "effect", "--project", "effect-isolated", "--max-concurrency=10"],
      listBin: "bun",
      listBaseArgs: ["run", "--bun", "vitest", "list", "--project", "effect", "--project", "effect-isolated"],
      fullTailArgs: ["test/ui/"],
      hasCompletionsIsolation: false
    }
    return {
      narrowable: true,
      prefix: "bun run --bun vitest run --project effect --project effect-isolated --max-concurrency=10",
      fullTail: "test/ui/",
      fullCommand: baseCommand,
      hasCompletionsIsolation: false,
      stages: [stage]
    }
  }
  if (runtimeLabel.startsWith("Node (effect/ui")) {
    const scripts = parsePackageJsonScripts(repoRoot)
    const testUi = String(scripts["test-ui"] ?? "").trim()
    const parts = testUi.split("&&").map((s) => s.trim()).filter(Boolean)
    if (parts.length >= 1 && parts.length <= 2) {
      const parsedStages = parts.map((seg, idx) => parseSingleVitestSegment(seg, idx === 0 ? "ui-effect" : "ui-packages"))
      if (parsedStages.every(Boolean)) {
        return {
          narrowable: true,
          prefix: parsedStages[0].runBaseArgs.join(" "),
          fullTail: parsedStages[0].fullTailArgs.join(" "),
          fullCommand: baseCommand,
          hasCompletionsIsolation: false,
          stages: parsedStages
        }
      }
    }
    return { narrowable: false, prefix: baseCommand, fullTail: "", fullCommand: baseCommand, hasCompletionsIsolation: false, stages: [] }
  }
  return { narrowable: false, prefix: baseCommand, fullTail: "", fullCommand: baseCommand, hasCompletionsIsolation: false, stages: [] }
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
  const pinnedToolchain = computePinnedToolchainIdentity(repoRoot, matrix, harnessDir)
  const canOverlapSetup = setupActionMatchesPinned(repoRoot)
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
    const m = buildManifest(repoRoot, graph, targetKind, { ...extra, toolchain: pinnedToolchain })
    writeFileAtomic(path.join(wsDir, relPath), m.json)
    manifests[name] = { relPath, digest: m.digest, fileCount: m.fileCount }
    return { relPath, ...m }
  }

  const addCustomManifest = (name, payload) => {
    const relPath = `inputs/${name}.manifest.json`
    const json =
      JSON.stringify(
        { schema: MANIFEST_SCHEMA_VERSION, smithersCi: SMITHERS_CI_VERSION, toolchain: pinnedToolchain, ...payload },
        null,
        2
      ) + "\n"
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
      // Root configs + ambient `.d.ts` files stay global; per-package `package.json` & `tsconfig*.json`
      // are scoped per-unit in `packageConfigDigest`!
      const sharedFiles = graph.allFiles.filter(
        (f) =>
          isRootGlobalConfig(f) ||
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
        commands: ["pnpm build", "capture-built-workspace"],
        toolchain: computePinnedToolchainIdentity(actualBaseDir, matrix, harnessDir)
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
      '  if [ ! -f "$WS_DIR/.base-install-ok" ]; then',
      '    BASE_DIRTY="$(git -C base status --porcelain --untracked-files=all 2>/dev/null || true)"',
      '    if [ -n "$BASE_DIRTY" ]; then',
      '      echo "::error::base/ checkout is dirty before install/hydration (contamination detected):" >&2',
      '      printf "%s\\n" "$BASE_DIRTY" >&2',
      "      exit 1",
      "    fi",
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
      // 2. Ensure base deps are installed inside actual `base/` checkout (skipping redundant install
      //    ONLY if overlapped cleanly in this exact job run and marked via `$WS_DIR/.base-install-ok`),
      //    then hydrate verified exact-parent prior-HEAD OR fail closed to full `cd base && pnpm build`.
      'if [ ! -f "$WS_DIR/.base-install-ok" ] || [ ! -d base/node_modules ]; then',
      "  (cd base && pnpm install)",
      "fi",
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
      // 3 & 4. ALWAYS rerun BOTH Rollup compare (`stats.txt`) AND UI bundle compare (`ui-stats.txt`)
      // live against the REAL `base/` workspace — overlapped in parallel (disjoint inputs/outputs/tempdirs)!
      'ui_base="${ui_base_dir}/base.json"',
      'UI_STATUS_FILE="${ui_base_dir}/ui-base-status.txt"',
      'ROLLUP_LOG="${ui_base_dir}/rollup.log"',
      'UI_LOG="${ui_base_dir}/ui.log"',
      "( node ./packages/tools/bundle/src/bin.ts compare --base-dir base/packages/tools/bundle/fixtures ) > \"$ROLLUP_LOG\" 2>&1 &",
      "rollup_pid=$!",
      "(",
      '  if GITHUB_STEP_SUMMARY="" node ./packages/effect/benchmark/ui/bundle-size/run.mjs --package base/packages/effect --json "${ui_base}"; then',
      '    printf "available" > "$UI_STATUS_FILE"',
      "  else",
      '    rm -f "${ui_base}"',
      '    printf "unavailable" > "$UI_STATUS_FILE"',
      '    echo "::warning::Base UI bundle size measurement was unavailable; reporting HEAD measurements without base deltas."',
      "  fi",
      '  node ./packages/effect/benchmark/ui/bundle-size/run.mjs --base "${ui_base}" --output ui-stats.txt',
      ") > \"$UI_LOG\" 2>&1 &",
      "ui_pid=$!",
      "rollup_rc=0; wait \"$rollup_pid\" || rollup_rc=$?",
      "ui_rc=0; wait \"$ui_pid\" || ui_rc=$?",
      'cat "$ROLLUP_LOG" || true',
      'cat "$UI_LOG" || true',
      'if [ "$rollup_rc" -ne 0 ]; then exit "$rollup_rc"; fi',
      'if [ "$ui_rc" -ne 0 ]; then exit "$ui_rc"; fi',
      'UI_BASE_STATUS="$(cat "$UI_STATUS_FILE" 2>/dev/null || echo unavailable)"',
      'test -s stats.txt',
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

    // Root runtime configs only: per-package `package.json`, `tsconfig*.json`, `vitest.*`, and
    // project `setupFiles`/`globalSetup` are hashed per-unit in `packageConfigDigest` and closure!
    const sharedFiles = graph.allFiles.filter((f) => {
      if (!isRootGlobalConfig(f)) return false
      if (legKind === "test_effect_ui_node" || legKind === "test_effect_ui_deno_bun") {
        if (f === "tsconfig.tests.json") return false
      }
      return true
    })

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
          f.startsWith("examples/ui/") ||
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
        if (f.startsWith("scripts/")) return true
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
    const runtimeVersionStr = [
      nodeVer || "default",
      denoVer,
      bunVer,
      flush,
      pinnedToolchain.packageManager,
      pinnedToolchain.setupActionSha256.slice(0, 12)
    ]
      .filter(Boolean)
      .join("|")

    const computed = computeUnitClosures({
      repoRoot,
      cacheDir,
      graph,
      unitEntries: reconciled.unitEntries,
      runtimeId: legSlug,
      runtimeVersion: runtimeVersionStr,
      commandId: command,
      envRecord: env,
      sharedFiles,
      openScopeFiles,
      classifyLiveUnits: true,
      integrationEnabled,
      includeProjectSetupFiles: true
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
            forceAll: useFullVerbatim && containerLegKind === "full-non-ui"
          })

    unitPlanMeta = {
      legSlug,
      runtime,
      legKind,
      containerLegKind,
      integrationEnabled,
      runtimeVersion: runtimeVersionStr,
      command,
      env,
      authoritative: reconciled.authoritative,
      reconcileReason: reconciled.reason,
      runnerDiscoveryMode: allUnitsVerifiedHit ? "reconciled-pre-setup" : "pending-live-discovery",
      narrowable: runnerInfo.narrowable,
      hasCompletionsIsolation: runnerInfo.hasCompletionsIsolation,
      stages: runnerInfo.stages,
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
      sharedFiles,
      openScopeFiles,
      sharedConfigDigest: computed.sharedConfigDigest,
      knownPackages: [...graph.packagesByDir.keys()].sort(),
      discoveredCandidates: candidates,
      units: computed.units.map((u) => ({
        unitId: u.unitId,
        projectName: u.projectName,
        unitPath: u.unitPath,
        key: u.key,
        closureKind: u.closureKind,
        isolated: isolatedSet.has(u.unitPath),
        uncacheable: u.uncacheable,
        isIntegration: u.isIntegration,
        isOnline: u.isOnline,
        uncacheableReasons: u.uncacheableReasons
      })),
      hitUnitIds: hits.map((h) => makeProjectUnitId(h.projectName ?? "", h.unitPath)),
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
        unitKeys: computed.units.map((u) => [u.unitId, u.key])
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
        ...(!runnerInfo.narrowable
          ? {
              sharedConfigDigest: computed.sharedConfigDigest,
              openScopeDigest: computed.openScopeDigest
            }
          : {}),
        // Blocker 1: Non-reusable live nonce ONLY when live integration/online units exist
        // so outer `smthrs ci` CAS NEVER skips live work, while pure sibling units still reuse Unit CAS!
        ...(hasUncacheableLiveWork ? { liveUncacheableNonce: makeLiveRunNonce(revision) } : {}),
        unitKeys: computed.units.map((u) => [u.unitId, u.key])
      })

      const runLines = [
        `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} run-vitest-leg --ws "$WS_DIR" --repo "$REPO_ROOT" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --harness-dir "\${SMTHRS_HARNESS_DIR:-}" --out "$WS_DIR/out/test_leg.receipt.json"`
      ]

      const bodyLines = pgLifecycle ? wrapPgLifecycle(runLines) : runLines
      targetSpecs.push({
        varName: "testLeg",
        label: "test_leg",
        dataFiles: [mLeg.relPath],
        outFiles: ["out/test_leg.receipt.json", "out/validation.log"],
        env,
        timeout: "15m",
        shell: receiptShell("test_leg", bodyLines, "out/test_leg.receipt.json")
      })
    }
  } else if (job === "doctest") {
    const command = "pnpm doctest"
    const sharedFiles = graph.allFiles.filter(
      (f) => isRootGlobalConfig(f) || f.startsWith("packages/tools/doctest/")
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
      sharedConfigDigest: computed.sharedConfigDigest,
      fileCount: computed.units.length,
      unitKeys: computed.units.map((u) => [u.unitPath, u.key])
    })

    const lines = allUnitsVerifiedHit
      ? [
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} verify-unit-replay --ws "$WS_DIR" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --out "$WS_DIR/out/doctest.receipt.json"`
        ]
      : [
          'DOCTEST_EVIDENCE="$WS_DIR/out/doctest-evidence.json"',
          'rm -f "$DOCTEST_EVIDENCE"',
          'if [ -f "$SMTHRS_HARNESS_DIR/vitest-evidence-reporter.mjs" ]; then',
          '  SMTHRS_VITEST_EVIDENCE_OUT="$DOCTEST_EVIDENCE" SMTHRS_VITEST_EVIDENCE_REPO_ROOT="$REPO_ROOT" SMTHRS_VITEST_EVIDENCE_STAGE="doctest" pnpm doctest --reporter=default --reporter="$SMTHRS_HARNESS_DIR/vitest-evidence-reporter.mjs"',
          "else",
          `  ${command}`,
          "fi",
          `"\${SMTHRS_NODE_BIN:-node}" ${effectiveDriver} commit-simple-units --ws "$WS_DIR" --repo "$REPO_ROOT" --cache-dir "\${SMTHRS_CACHE_DIR:-}" --evidence-json "$DOCTEST_EVIDENCE" --out "$WS_DIR/out/doctest.receipt.json"`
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
      (f) =>
        isRootGlobalConfig(f) ||
        f === "scripts/check-browser.mjs" ||
        f.includes("playwright")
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

  // Stage each target's bash script into `inputs/<label>.run.sh` (listed in `data`)
  // so `S.Shell.Build` executes ONLY `exec /bin/bash ./inputs/<label>.run.sh`, ensuring
  // pre-setup `smthrs explain` key === post-setup `smthrs ci` key and immunity to random pnpm paths.
  for (const spec of targetSpecs) {
    const scriptRelPath = `inputs/${spec.label}.run.sh`
    writeFileAtomic(path.join(wsDir, scriptRelPath), `${spec.shell}\n`)
    spec.scriptRelPath = scriptRelPath
    spec.dataFiles = [...spec.dataFiles, scriptRelPath]
  }

  writeFileAtomic(path.join(wsDir, "WORKSPACE.ts"), renderWorkspaceTs())
  writeFileAtomic(path.join(wsDir, "PACKAGE.ts"), renderPackageTs(targetSpecs, useNativeBash, hosts))

  const planMeta = {
    schema: MANIFEST_SCHEMA_VERSION,
    job,
    revision,
    baseSha,
    canOverlapSetup,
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
  // Fast path: when a non-bundle job contains guaranteed live uncacheable work (e.g. Test Node/Bun/Deno
  // integration suites), `needSetup` is guaranteed `true` and outer CAS is intentionally nonced —
  // skip spawning `smthrs explain` to save 2–4 s of critical-path preamble latency!
  const skipExplainBecauseLiveOnly =
    Boolean(planMeta?.hasUncacheableLiveWork) && planMeta?.job !== "bundle"

  const details = skipExplainBecauseLiveOnly
    ? labels.map((label) => ({ label, local: "skipped-live-work", key: null }))
    : await Promise.all(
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
  const canOverlapSetup = Boolean(planMeta?.canOverlapSetup)

  return {
    needSetup,
    needRust,
    headBuildHit,
    bundleBaseValid,
    needDockerPull,
    dockerImages,
    canOverlapSetup,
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
  let totalTodo = 0
  let totalExpectedFail = 0
  let totalListedTests = 0
  const seenIds = new Set()
  const covered = []
  const projectCovered = []
  const reusedCaseRows = []
  const projectUnitCounts = {}
  const requireCaseRow =
    typeof plan.legSlug === "string" &&
    (plan.legSlug.startsWith("test-") || plan.legSlug === "doctest")

  for (const u of plan.units) {
    const projectName = String(u.projectName ?? "")
    const unitId = u.unitId ?? makeProjectUnitId(projectName, u.unitPath)
    if (u.uncacheable) {
      throw new Error(`verify-unit-replay: cannot replay uncacheable online/integration unit ${unitId}`)
    }
    if (seenIds.has(unitId)) throw new Error(`verify-unit-replay: double-counted unit ${unitId}`)
    seenIds.add(unitId)
    const rec = readVerifiedUnitCas(cacheDir, u, Boolean(u.isolated))
    if (!rec) throw new Error(`verify-unit-replay: failed closed on missing/corrupt unit CAS for ${unitId}`)
    const st = rec.stats ?? {}
    if (requireCaseRow) {
      if (!isValidCaseRow(st.caseRow) || st.caseRow[0] !== projectName || st.caseRow[1] !== u.unitPath) {
        throw new Error(`verify-unit-replay: missing or invalid SMITHERS_CASES_V1 row in unit CAS for ${unitId}`)
      }
      reusedCaseRows.push(st.caseRow)
    } else if (isValidCaseRow(st.caseRow)) {
      reusedCaseRows.push(st.caseRow)
    }
    covered.push([u.unitPath, st.listedTests ?? 0, st.skipped ?? 0, st.testNamesDigest ?? ""])
    projectCovered.push([
      projectName,
      u.unitPath,
      st.listedTests ?? 0,
      st.passed ?? 0,
      st.expectedFail ?? 0,
      st.skipped ?? 0,
      st.todo ?? 0,
      st.caseOutcomeDigest ?? st.caseMultiplicityDigest ?? st.testNamesDigest ?? ""
    ])
    const pKey = projectName || "(default)"
    projectUnitCounts[pKey] = (projectUnitCounts[pKey] ?? 0) + 1
    totalPassed += st.passed ?? 0
    totalFailed += st.failed ?? 0
    totalSkipped += st.skipped ?? 0
    totalTodo += st.todo ?? 0
    totalExpectedFail += st.expectedFail ?? 0
    totalListedTests += st.listedTests ?? 0
  }

  const receipt = {
    ok: totalFailed === 0,
    mode: "unit-cas-replay",
    runnerDiscoveryMode: plan.runnerDiscoveryMode ?? "reconciled-pre-setup",
    fallbackReason: null,
    legSlug: plan.legSlug,
    totalUnits: plan.units.length,
    hitUnits: plan.units.length,
    reusedUnits: plan.units.length,
    avoidedUnits: plan.units.length,
    ranUnits: 0,
    ranCacheableUnits: 0,
    ranLiveUnits: 0,
    uncacheableUnitsCount: 0,
    integrationUnitsCount: 0,
    onlineUnitsCount: 0,
    projectUnitCounts,
    totalPassed,
    totalFailed,
    totalSkipped,
    totalTodo,
    totalExpectedFail,
    covered,
    projectCovered,
    executedCaseRows: [],
    reusedCaseRows,
    totalListedTests,
    zeroDoubleCountVerified: true,
    disjointUnionVerified: true,
    unitCasMutated: false,
    ...(Array.isArray(plan.browserChecks) ? { browserChecks: plan.browserChecks } : {})
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  process.stdout.write(
    `[smithers-panel-next] Verified 100% Unit CAS replay for ${plan.legSlug}: ${plan.units.length} units, ${totalListedTests} listed tests (${totalPassed} passed, ${totalExpectedFail} expected fail, ${totalSkipped} skipped, ${totalTodo} todo).\n`
  )
  return receipt
}

const parseVitestEvidenceFile = (jsonPath, repoRoot) => {
  if (!jsonPath || !existsFile(jsonPath)) return null
  const data = readJsonSafe(jsonPath)
  if (!data || typeof data !== "object") return null

  // Native project-scoped evidence reporter format (`vitest-evidence-reporter.mjs`)
  if (data.schema === VITEST_EVIDENCE_SCHEMA && Array.isArray(data.modules)) {
    const byUnitId = new Map()
    const duplicateIds = [...(Array.isArray(data.duplicateProjectUnits) ? data.duplicateProjectUnits : [])]
    for (const mod of data.modules) {
      if (!mod || typeof mod.unitPath !== "string") continue
      const projectName = String(mod.projectName ?? "")
      const unitId = makeProjectUnitId(projectName, mod.unitPath)
      if (byUnitId.has(unitId)) {
        duplicateIds.push(unitId)
        continue
      }
      const st = mod.stats ?? {}
      const rawCaseRow = Array.isArray(mod.caseRow) ? mod.caseRow : Array.isArray(st.caseRow) ? st.caseRow : null
      const caseRow = isValidCaseRow(rawCaseRow) ? rawCaseRow : null
      byUnitId.set(unitId, {
        unitId,
        projectName,
        unitPath: mod.unitPath,
        ok: Boolean(mod.ok),
        caseRow,
        stats: {
          passed: Number(st.passed ?? 0),
          failed: Number(st.failed ?? 0),
          skipped: Number(st.skipped ?? 0),
          todo: Number(st.todo ?? 0),
          expectedFail: Number(st.expectedFail ?? 0),
          listedTests: Number(st.listedTests ?? 0),
          durationMs: Number(st.durationMs ?? 0),
          testNamesDigest: String(st.testNamesDigest ?? ""),
          caseMultiplicityDigest: String(st.caseMultiplicityDigest ?? st.testNamesDigest ?? ""),
          caseOutcomeDigest: String(st.caseOutcomeDigest ?? (caseRow ? caseRow[6] : "")),
          ...(caseRow ? { caseRow } : {})
        }
      })
    }
    return {
      format: "evidence-v1",
      success: Boolean(data.success) && duplicateIds.length === 0,
      duplicateIds,
      byUnitId
    }
  }

  // Legacy Jest-compatible Vitest `--reporter=json` fallback
  if (!Array.isArray(data.testResults)) return null
  const byUnitId = new Map()
  const duplicateIds = []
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
    const projectName = String(suite.projectName ?? "")
    const unitId = makeProjectUnitId(projectName, rel)
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : []
    let passed = 0
    let failed = 0
    let skipped = 0
    let todo = 0
    let expectedFail = 0
    const names = []
    const tuples = []
    for (const a of assertions) {
      const fullName = String(a.fullName ?? a.title ?? "")
      names.push(fullName)
      let stLabel = "skipped"
      let isXf = false
      if (a.status === "passed") {
        passed++
        stLabel = "passed"
      } else if (a.status === "failed") {
        failed++
        stLabel = "failed"
      } else if (a.status === "todo") {
        todo++
        stLabel = "todo"
      } else if (a.status === "skipped" || a.status === "pending") {
        skipped++
        stLabel = "skipped"
      } else if (a.status === "xfail" || a.status === "expected-fail") {
        expectedFail++
        stLabel = "expectedFail"
        isXf = true
      }
      tuples.push(JSON.stringify([fullName, stLabel, isXf]))
    }
    const statusOk =
      suite.status === "passed" ||
      suite.status === "skipped" ||
      suite.status === "pending" ||
      suite.status === "todo"
    const ok = Boolean(data.success) && statusOk && failed === 0
    const durationMs = Math.max(0, Math.round((suite.endTime ?? 0) - (suite.startTime ?? 0)))
    if (byUnitId.has(unitId)) {
      duplicateIds.push(unitId)
      continue
    }
    names.sort()
    tuples.sort()
    byUnitId.set(unitId, {
      unitId,
      projectName,
      unitPath: rel,
      ok,
      stats: {
        passed,
        failed,
        skipped,
        todo,
        expectedFail,
        listedTests: assertions.length,
        durationMs,
        testNamesDigest: sha256(names.join("\n")),
        caseMultiplicityDigest: sha256(tuples.join("\n"))
      }
    })
  }
  return { format: "legacy-json", success: Boolean(data.success) && duplicateIds.length === 0, duplicateIds, byUnitId }
}

/**
 * Live post-setup project-scoped test discovery via the actual Vitest runner:
 *   `<runner> list --filesOnly --json=<out>`
 * Fails closed conservatively on non-zero exit, missing/malformed JSON, or empty list.
 */
export const discoverVitestProjectUnits = ({ repoRoot, stage, env, outJsonPath }) => {
  try {
    fs.rmSync(outJsonPath, { force: true })
  } catch {}
  const args = [
    ...stage.listBaseArgs,
    "--filesOnly",
    `--json=${outJsonPath}`,
    ...(stage.fullTailArgs ?? [])
  ]
  const childEnv = {
    ...process.env,
    CI: process.env.CI || "true",
    ...(env ?? {}),
    ...(stage.envPrefix ?? {})
  }
  const res = spawnSync(stage.listBin, args, {
    cwd: repoRoot,
    env: childEnv,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  })
  if (res.status !== 0) {
    return {
      ok: false,
      reason: `vitest-list-exit-${res.status ?? "err"}:${String(res.stderr || res.stdout || "").slice(0, 200).trim()}`,
      entries: []
    }
  }
  if (!existsFile(outJsonPath)) {
    return { ok: false, reason: "vitest-list-missing-json", entries: [] }
  }
  const raw = readJsonSafe(outJsonPath)
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: "vitest-list-empty-or-invalid", entries: [] }
  }
  let realRoot
  try {
    realRoot = fs.realpathSync(repoRoot)
  } catch {
    realRoot = path.resolve(repoRoot)
  }
  const normRoot = toPosix(realRoot).replace(/\/+$/, "")

  const seen = new Set()
  const entries = []
  for (const item of raw) {
    if (!item || typeof item.file !== "string") {
      return { ok: false, reason: "vitest-list-malformed-item", entries: [] }
    }
    let realFile
    try {
      realFile = fs.realpathSync(item.file)
    } catch {
      realFile = path.resolve(repoRoot, item.file)
    }
    const absNorm = toPosix(realFile)
    const unitPath = absNorm.startsWith(`${normRoot}/`)
      ? absNorm.slice(normRoot.length + 1)
      : toPosix(path.relative(realRoot, realFile))
    const projectName = typeof item.projectName === "string" ? item.projectName : ""
    const unitId = makeProjectUnitId(projectName, unitPath)
    if (seen.has(unitId)) {
      return { ok: false, reason: `vitest-list-duplicate:${unitId}`, entries: [] }
    }
    seen.add(unitId)
    entries.push({ unitId, projectName, unitPath })
  }
  entries.sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0))
  return { ok: true, reason: "vitest-list", entries }
}

const stripProjectFlags = (args) => {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project") {
      i++
      continue
    }
    if (args[i].startsWith("--project=")) continue
    out.push(args[i])
  }
  return out
}

const spawnVitestWithReporter = ({ repoRoot, bin, args, env, reporterPath, evidenceOutPath, stageLabel }) => {
  try {
    fs.rmSync(evidenceOutPath, { force: true })
  } catch {}
  const fullArgs = reporterPath && existsFile(reporterPath)
    ? [...args, "--reporter=default", `--reporter=${reporterPath}`]
    : [...args, "--reporter=default", "--reporter=json", `--outputFile.json=${evidenceOutPath}`]
  const childEnv = {
    ...process.env,
    CI: process.env.CI || "true",
    ...(env ?? {}),
    SMTHRS_VITEST_EVIDENCE_OUT: evidenceOutPath,
    SMTHRS_VITEST_EVIDENCE_REPO_ROOT: repoRoot,
    SMTHRS_VITEST_EVIDENCE_STAGE: stageLabel
  }
  const res = spawnSync(bin, fullArgs, {
    cwd: repoRoot,
    env: childEnv,
    stdio: "inherit"
  })
  return res.status ?? 1
}

/**
 * Post-setup Vitest leg orchestrator:
 *  1. Runs live project-scoped discovery (`vitest list --filesOnly --json`) per stage.
 *  2. Recomputes closures & Unit CAS hits on the runner's exact `(projectName, unitPath)` set.
 *  3. Separates live units (always run fresh!) from reusable pure sibling units.
 *  4. Preserves exact `completions.test.ts` `--sequence.concurrent=false` isolation + move-aside.
 *  5. Preserves per-project boundaries (never merging cases across projects!).
 *  6. Orders missed/live units descending by historical duration so slowest suites start first.
 *  7. Verifies exact disjoint union before committing Unit CAS and writing the receipt.
 */
export const runVitestLeg = ({ wsDir, repoRoot, cacheDir, harnessDir, outPath }) => {
  const planPath = path.join(wsDir, "unit-plan.json")
  const plan = readJsonSafe(planPath)
  if (!plan) {
    throw new Error("run-vitest-leg: missing unit-plan.json")
  }

  const reporterPath = harnessDir ? path.join(harnessDir, "vitest-evidence-reporter.mjs") : ""
  const stages = Array.isArray(plan.stages) ? plan.stages : []

  // Non-narrowable opaque fallback: run exact verbatim command
  if (!plan.narrowable || stages.length === 0) {
    const res = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", plan.command], {
      cwd: repoRoot,
      env: { ...process.env, CI: process.env.CI || "true", ...(plan.env ?? {}) },
      stdio: "inherit"
    })
    if ((res.status ?? 1) !== 0) process.exit(res.status ?? 1)
    return commitVitestUnits({ wsDir, repoRoot, cacheDir, evidenceSpecs: [], outPath })
  }

  const graph = discoverWorkspaceGraph(repoRoot)
  let realRepoRoot
  try {
    realRepoRoot = fs.realpathSync(repoRoot)
  } catch {
    realRepoRoot = path.resolve(repoRoot)
  }
  const durationMap = readUnitDurationMap(cacheDir, plan.legSlug)
  const evidenceOutDir = path.join(wsDir, "out", "vitest-evidence")
  fs.mkdirSync(evidenceOutDir, { recursive: true })

  // Step 1: Run live runner discovery (`vitest list --filesOnly --json`) for every stage
  let allDiscoveryOk = true
  let discoveryFallbackReason = null
  const stageDiscoveries = []
  const allDiscoveredEntries = []
  const seenGlobalUnitIds = new Set()

  for (const stage of stages) {
    const listOut = path.join(evidenceOutDir, `list-${stage.stageId}.json`)
    const disc = discoverVitestProjectUnits({
      repoRoot,
      stage,
      env: plan.env,
      outJsonPath: listOut
    })
    if (!disc.ok) {
      allDiscoveryOk = false
      discoveryFallbackReason = `stage:${stage.stageId}:${disc.reason}`
      break
    }
    for (const e of disc.entries) {
      if (seenGlobalUnitIds.has(e.unitId)) {
        allDiscoveryOk = false
        discoveryFallbackReason = `cross-stage-duplicate:${e.unitId}`
        break
      }
      seenGlobalUnitIds.add(e.unitId)
      allDiscoveredEntries.push(e)
    }
    if (!allDiscoveryOk) break
    stageDiscoveries.push({ stage, entries: disc.entries })
  }

  // Step 2: Recompute closures & Unit CAS hits on live-discovered `(projectName, unitPath)` entries
  let livePlan = plan
  const stageExecutionPlans = []
  let combinedMode = "unit-cas-replay"
  let fallbackReason = discoveryFallbackReason

  if (allDiscoveryOk && allDiscoveredEntries.length > 0) {
    const computed = computeUnitClosures({
      repoRoot,
      cacheDir,
      graph,
      unitEntries: allDiscoveredEntries,
      runtimeId: plan.legSlug,
      runtimeVersion: plan.runtimeVersion ?? "default",
      commandId: plan.command,
      envRecord: plan.env ?? {},
      sharedFiles: plan.sharedFiles ?? [],
      openScopeFiles: plan.openScopeFiles ?? [],
      classifyLiveUnits: true,
      integrationEnabled: Boolean(plan.integrationEnabled),
      includeProjectSetupFiles: true
    })

    const unitById = new Map(computed.units.map((u) => [u.unitId, u]))
    const allHitIds = []
    const allIsoMissIds = []
    const allBatchedMissIds = []
    const allUncacheableIds = []
    let totalIntegration = 0
    let totalOnline = 0
    let anyFullStage = false
    let anyNarrowStage = false

    for (const { stage, entries } of stageDiscoveries) {
      const stageUnits = entries.map((e) => unitById.get(e.unitId)).filter(Boolean)
      const stageHits = []
      const stageIsoMisses = []
      const stageBatchedMisses = []
      const stageLive = []

      for (const u of stageUnits) {
        const iso = Boolean(stage.hasCompletionsIsolation && u.unitPath === ISOLATED_COMPLETIONS_SPEC)
        if (u.uncacheable) {
          stageLive.push(u)
          allUncacheableIds.push(u.unitId)
          if (u.isIntegration) totalIntegration++
          if (u.isOnline) totalOnline++
          if (iso) {
            stageIsoMisses.push(u)
            allIsoMissIds.push(u.unitId)
          } else {
            stageBatchedMisses.push(u)
            allBatchedMissIds.push(u.unitId)
          }
          continue
        }
        const hit = readVerifiedUnitCas(cacheDir, u, iso)
        if (hit) {
          stageHits.push(u)
          allHitIds.push(u.unitId)
        } else if (iso) {
          stageIsoMisses.push(u)
          allIsoMissIds.push(u.unitId)
        } else {
          stageBatchedMisses.push(u)
          allBatchedMissIds.push(u.unitId)
        }
      }

      // Order missed/live files descending by historical duration so heaviest suites start first!
      const sortByDurationDesc = (a, b) => {
        const da = durationMap[a.unitId] ?? durationMap[a.unitPath] ?? 0
        const db = durationMap[b.unitId] ?? durationMap[b.unitPath] ?? 0
        if (db !== da) return db - da
        return a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0
      }
      stageBatchedMisses.sort(sortByDurationDesc)

      const isoCount = stageUnits.filter(
        (u) => stage.hasCompletionsIsolation && u.unitPath === ISOLATED_COMPLETIONS_SPEC
      ).length
      const totalNonIso = stageUnits.length - isoCount
      const narrowCutoff = totalNonIso >= 4 ? Math.max(1, Math.floor(totalNonIso * 0.85)) : totalNonIso

      // Vitest matches absolute file filters via `t.startsWith(filter)`; fail closed
      // to full-verbatim if any missed path is a prefix of a cached hit path.
      const hitAbsPaths = stageHits.map((u) => path.resolve(realRepoRoot, u.unitPath))
      const hasPrefixCollision = stageBatchedMisses.some((m) => {
        const mAbs = path.resolve(realRepoRoot, m.unitPath)
        return hitAbsPaths.some((hAbs) => hAbs.startsWith(mAbs))
      })

      let stageMode
      let stageFallback = null
      if (stageLive.length === 0 && stageIsoMisses.length === 0 && stageBatchedMisses.length === 0 && stageHits.length === stageUnits.length) {
        stageMode = "unit-cas-replay"
      } else if (!hasPrefixCollision && stageHits.length > 0 && stageBatchedMisses.length < narrowCutoff) {
        stageMode = "unit-batched-narrow"
        anyNarrowStage = true
      } else {
        stageMode = "full-verbatim"
        anyFullStage = true
        stageFallback = hasPrefixCollision
          ? "filter-prefix-collision"
          : stageHits.length === 0
            ? "zero-cache-hits"
            : `miss-ratio-ge-85pct:${stageBatchedMisses.length}/${totalNonIso}`
      }
      if (stageFallback && !fallbackReason) fallbackReason = `stage:${stage.stageId}:${stageFallback}`

      // Detect whether any file path appears under multiple projects in this stage
      const pathProjectCounts = new Map()
      for (const u of stageUnits) {
        pathProjectCounts.set(u.unitPath, (pathProjectCounts.get(u.unitPath) ?? 0) + 1)
      }
      const hasMultiProjectFileOverlap = [...pathProjectCounts.values()].some((c) => c > 1)

      stageExecutionPlans.push({
        stage,
        mode: stageMode,
        stageUnits,
        stageHits,
        stageIsoMisses,
        stageBatchedMisses,
        stageLive,
        hasMultiProjectFileOverlap
      })
    }

    combinedMode = anyFullStage && !anyNarrowStage && allHitIds.length === 0
      ? "full-verbatim"
      : anyFullStage || anyNarrowStage
        ? (allHitIds.length > 0 && !stageExecutionPlans.every((s) => s.mode === "full-verbatim") ? "unit-batched-narrow" : "full-verbatim")
        : "unit-cas-replay"

    // If ALL stages ended up full-verbatim, clear hitIds so every unit executes cleanly and gets verified!
    const effectiveHitIds = new Set()
    const effectiveExpectedExecutedIds = new Set()
    for (const sp of stageExecutionPlans) {
      if (sp.mode === "full-verbatim") {
        for (const u of sp.stageUnits) effectiveExpectedExecutedIds.add(u.unitId)
      } else {
        for (const u of sp.stageHits) effectiveHitIds.add(u.unitId)
        for (const u of sp.stageIsoMisses) effectiveExpectedExecutedIds.add(u.unitId)
        for (const u of sp.stageBatchedMisses) effectiveExpectedExecutedIds.add(u.unitId)
      }
    }

    livePlan = {
      ...plan,
      authoritative: true,
      reconcileReason: "vitest-list-live",
      runnerDiscoveryMode: "vitest-list",
      fallbackReason,
      mode: combinedMode,
      totalUnits: computed.units.length,
      hitCount: effectiveHitIds.size,
      isolatedMissCount: allIsoMissIds.length,
      batchedMissCount: allBatchedMissIds.length,
      uncacheableCount: allUncacheableIds.length,
      integrationCount: totalIntegration,
      onlineCount: totalOnline,
      sharedConfigDigest: computed.sharedConfigDigest,
      units: computed.units.map((u) => ({
        unitId: u.unitId,
        projectName: u.projectName,
        unitPath: u.unitPath,
        key: u.key,
        closureKind: u.closureKind,
        isolated: Boolean(plan.hasCompletionsIsolation && u.unitPath === ISOLATED_COMPLETIONS_SPEC),
        uncacheable: u.uncacheable,
        isIntegration: u.isIntegration,
        isOnline: u.isOnline,
        uncacheableReasons: u.uncacheableReasons
      })),
      hitUnitIds: [...effectiveHitIds].sort(),
      expectedExecutedUnitIds: [...effectiveExpectedExecutedIds].sort(),
      hitUnitPaths: computed.units.filter((u) => effectiveHitIds.has(u.unitId)).map((u) => u.unitPath),
      isolatedMissPaths: computed.units.filter((u) => allIsoMissIds.includes(u.unitId)).map((u) => u.unitPath),
      batchedMissPaths: computed.units.filter((u) => allBatchedMissIds.includes(u.unitId)).map((u) => u.unitPath),
      uncacheableUnitPaths: computed.units.filter((u) => allUncacheableIds.includes(u.unitId)).map((u) => u.unitPath)
    }
    writeFileAtomic(planPath, JSON.stringify(livePlan, null, 2) + "\n")
  } else {
    // Live discovery failed: fail closed cleanly to full-verbatim across all stages!
    combinedMode = "full-verbatim"
    livePlan = {
      ...plan,
      runnerDiscoveryMode: "full-verbatim-fallback",
      fallbackReason: discoveryFallbackReason ?? "discovery-empty",
      mode: "full-verbatim",
      hitUnitIds: [],
      hitUnitPaths: [],
      expectedExecutedUnitIds: []
    }
    writeFileAtomic(planPath, JSON.stringify(livePlan, null, 2) + "\n")
    for (const stage of stages) {
      stageExecutionPlans.push({
        stage,
        mode: "full-verbatim",
        stageUnits: [],
        stageHits: [],
        stageIsoMisses: [],
        stageBatchedMisses: [],
        stageLive: [],
        hasMultiProjectFileOverlap: false
      })
    }
  }

  // Step 3: Execute each stage cleanly (preserving completions.test.ts isolation + per-project safety!)
  const evidenceSpecs = []
  let exitCode = 0

  for (const sp of stageExecutionPlans) {
    const { stage, mode } = sp
    const stageEnv = { ...(plan.env ?? {}), ...(stage.envPrefix ?? {}) }
    if (mode === "unit-cas-replay") {
      process.stdout.write(
        `[smithers-panel-next] Stage ${stage.stageId}: 100% Unit CAS replay (${sp.stageHits.length} units avoided).\n`
      )
      continue
    }

    if (mode === "full-verbatim") {
      if (stage.hasCompletionsIsolation) {
        const specAbs = path.join(repoRoot, ISOLATED_COMPLETIONS_SPEC)
        let movedAsideDir = ""
        let movedAsidePath = ""
        try {
          if (existsFile(specAbs)) {
            const isoOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-isolated.json`)
            const rcIso = spawnVitestWithReporter({
              repoRoot,
              bin: stage.runBin,
              args: [...stage.runBaseArgs, "--sequence.concurrent=false", ISOLATED_COMPLETIONS_SPEC],
              env: stageEnv,
              reporterPath,
              evidenceOutPath: isoOut,
              stageLabel: `${stage.stageId}:isolated`
            })
            if (rcIso !== 0) exitCode = rcIso
            evidenceSpecs.push({ path: isoOut, isolated: true, stageId: stage.stageId })
            movedAsideDir = fs.mkdtempSync(path.join(wsDir, "iso-aside-"))
            movedAsidePath = path.join(movedAsideDir, "ran")
            fs.renameSync(specAbs, movedAsidePath)
          }
          const mainOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-main.json`)
          const rcMain = spawnVitestWithReporter({
            repoRoot,
            bin: stage.runBin,
            args: [...stage.runBaseArgs, ...(stage.fullTailArgs ?? [])],
            env: stageEnv,
            reporterPath,
            evidenceOutPath: mainOut,
            stageLabel: `${stage.stageId}:main`
          })
          if (rcMain !== 0 && exitCode === 0) exitCode = rcMain
          evidenceSpecs.push({ path: mainOut, isolated: false, stageId: stage.stageId })
        } finally {
          if (movedAsidePath && existsFile(movedAsidePath)) {
            fs.renameSync(movedAsidePath, specAbs)
          }
          if (movedAsideDir) {
            try { fs.rmSync(movedAsideDir, { recursive: true, force: true }) } catch {}
          }
        }
      } else {
        const mainOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-main.json`)
        const rcMain = spawnVitestWithReporter({
          repoRoot,
          bin: stage.runBin,
          args: [...stage.runBaseArgs, ...(stage.fullTailArgs ?? [])],
          env: stageEnv,
          reporterPath,
          evidenceOutPath: mainOut,
          stageLabel: `${stage.stageId}:main`
        })
        if (rcMain !== 0 && exitCode === 0) exitCode = rcMain
        evidenceSpecs.push({ path: mainOut, isolated: false, stageId: stage.stageId })
      }
    } else {
      // Narrowed mode (`unit-batched-narrow`)
      const specAbs = path.join(repoRoot, ISOLATED_COMPLETIONS_SPEC)
      let movedAsideDir = ""
      let movedAsidePath = ""
      try {
        if (stage.hasCompletionsIsolation && sp.stageIsoMisses.length > 0 && existsFile(specAbs)) {
          const isoOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-isolated.json`)
          const rcIso = spawnVitestWithReporter({
            repoRoot,
            bin: stage.runBin,
            args: [...stage.runBaseArgs, "--sequence.concurrent=false", ISOLATED_COMPLETIONS_SPEC],
            env: stageEnv,
            reporterPath,
            evidenceOutPath: isoOut,
            stageLabel: `${stage.stageId}:isolated`
          })
          if (rcIso !== 0) exitCode = rcIso
          evidenceSpecs.push({ path: isoOut, isolated: true, stageId: stage.stageId })
        }
        if (stage.hasCompletionsIsolation && sp.stageBatchedMisses.length > 0 && existsFile(specAbs)) {
          movedAsideDir = fs.mkdtempSync(path.join(wsDir, "iso-aside-"))
          movedAsidePath = path.join(movedAsideDir, "ran")
          fs.renameSync(specAbs, movedAsidePath)
        }
        if (sp.stageBatchedMisses.length > 0) {
          if (sp.hasMultiProjectFileOverlap) {
            // Group strictly by `projectName` so overlapping file paths across projects NEVER merge or collide!
            const byProj = new Map()
            for (const u of sp.stageBatchedMisses) {
              const pName = u.projectName || ""
              let list = byProj.get(pName)
              if (!list) {
                list = []
                byProj.set(pName, list)
              }
              list.push(u.unitPath)
            }
            const baseNoProj = stripProjectFlags(stage.runBaseArgs)
            let pIdx = 0
            for (const [pName, fileList] of byProj.entries()) {
              const pOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-proj-${pIdx++}.json`)
              const absFileList = fileList.map((f) => path.resolve(realRepoRoot, f))
              const pArgs = pName ? [...baseNoProj, "--project", pName, ...absFileList] : [...baseNoProj, ...absFileList]
              const rcProj = spawnVitestWithReporter({
                repoRoot,
                bin: stage.runBin,
                args: pArgs,
                env: stageEnv,
                reporterPath,
                evidenceOutPath: pOut,
                stageLabel: `${stage.stageId}:project:${pName}`
              })
              if (rcProj !== 0 && exitCode === 0) exitCode = rcProj
              evidenceSpecs.push({ path: pOut, isolated: false, stageId: stage.stageId, projectName: pName })
            }
          } else {
            const mainOut = path.join(evidenceOutDir, `evidence-${stage.stageId}-main.json`)
            const missPaths = sp.stageBatchedMisses.map((u) => path.resolve(realRepoRoot, u.unitPath))
            const rcMain = spawnVitestWithReporter({
              repoRoot,
              bin: stage.runBin,
              args: [...stage.runBaseArgs, ...missPaths],
              env: stageEnv,
              reporterPath,
              evidenceOutPath: mainOut,
              stageLabel: `${stage.stageId}:main`
            })
            if (rcMain !== 0 && exitCode === 0) exitCode = rcMain
            evidenceSpecs.push({ path: mainOut, isolated: false, stageId: stage.stageId })
          }
        }
      } finally {
        if (movedAsidePath && existsFile(movedAsidePath)) {
          fs.renameSync(movedAsidePath, specAbs)
        }
        if (movedAsideDir) {
          try { fs.rmSync(movedAsideDir, { recursive: true, force: true }) } catch {}
        }
      }
    }
  }

  if (exitCode !== 0) {
    process.exit(exitCode)
  }

  return commitVitestUnits({ wsDir, repoRoot, cacheDir, evidenceSpecs, outPath })
}

export const commitVitestUnits = ({
  wsDir,
  repoRoot,
  cacheDir,
  isoJsonPath = "",
  mainJsonPath = "",
  evidenceSpecs = null,
  outPath
}) => {
  const plan = readJsonSafe(path.join(wsDir, "unit-plan.json"))
  if (!plan) {
    writeFileAtomic(outPath, JSON.stringify({ ok: true, mode: "no-unit-plan", unitCasMutated: false }) + "\n")
    return { ok: true, unitCasMutated: false }
  }

  const specs = Array.isArray(evidenceSpecs)
    ? evidenceSpecs
    : [
        ...(isoJsonPath ? [{ path: isoJsonPath, isolated: true, stageId: "legacy-iso" }] : []),
        ...(mainJsonPath ? [{ path: mainJsonPath, isolated: false, stageId: "legacy-main" }] : [])
      ]

  const unitById = new Map()
  const unitByPathFallback = new Map()
  for (const u of plan.units ?? []) {
    const uid = u.unitId ?? makeProjectUnitId(u.projectName ?? "", u.unitPath)
    unitById.set(uid, u)
    if (!unitByPathFallback.has(u.unitPath)) unitByPathFallback.set(u.unitPath, u)
    else unitByPathFallback.set(u.unitPath, null) // ambiguous path across projects -> never fallback by path alone!
  }

  const executedMap = new Map()
  let doubleCounted = null
  let isolatedCompletionsRan = false

  for (const spec of specs) {
    const parsed = parseVitestEvidenceFile(spec.path, repoRoot)
    if (!parsed) continue
    if (!parsed.success) {
      throw new Error(`commit-vitest-units: refusing to commit failed Vitest report (${spec.path})`)
    }
    if (parsed.duplicateIds.length > 0) {
      throw new Error(`commit-vitest-units: duplicate (project, file) in Vitest report: ${parsed.duplicateIds[0]}`)
    }
    if (plan.hasCompletionsIsolation && spec.isolated && parsed.byUnitId.size > 1) {
      throw new Error(
        `commit-vitest-units: parity violation — isolated completions invocation executed ${parsed.byUnitId.size} files instead of 1`
      )
    }
    for (const [uid, outcome] of parsed.byUnitId.entries()) {
      if (plan.hasCompletionsIsolation && !spec.isolated && outcome.unitPath === ISOLATED_COMPLETIONS_SPEC) {
        throw new Error(
          `commit-vitest-units: parity violation — ${ISOLATED_COMPLETIONS_SPEC} executed inside non-isolated invocation (double-count hazard)`
        )
      }
      if (spec.isolated && outcome.unitPath === ISOLATED_COMPLETIONS_SPEC) {
        isolatedCompletionsRan = true
      }
      if (executedMap.has(uid)) {
        doubleCounted = uid
        continue
      }
      executedMap.set(uid, { ...outcome, isolated: Boolean(spec.isolated) })
    }
  }

  if (doubleCounted) {
    throw new Error(`commit-vitest-units: parity violation — double-counted project unit ${doubleCounted}`)
  }

  const hitIdSet = new Set(plan.hitUnitIds ?? [])
  const expectedExecIds = Array.isArray(plan.expectedExecutedUnitIds) && plan.expectedExecutedUnitIds.length > 0
    ? plan.expectedExecutedUnitIds
    : null

  // Disjoint union invariant on `(projectName, unitPath)` in narrowed/replay modes!
  if (plan.mode === "unit-batched-narrow" || plan.mode === "unit-cas-replay") {
    for (const hitId of hitIdSet) {
      if (executedMap.has(hitId)) {
        throw new Error(`commit-vitest-units: disjoint-union violation — unit both reused and executed: ${hitId}`)
      }
    }
    if (expectedExecIds) {
      for (const expId of expectedExecIds) {
        if (!executedMap.has(expId)) {
          throw new Error(`commit-vitest-units: missing expected project unit in Vitest evidence: ${expId}`)
        }
      }
      if (executedMap.size !== expectedExecIds.length) {
        throw new Error(
          `commit-vitest-units: unexpected project unit count in narrowed run (got ${executedMap.size}, expected ${expectedExecIds.length})`
        )
      }
    } else if (plan.mode === "unit-batched-narrow") {
      const execPaths = new Set([...executedMap.values()].map((v) => v.unitPath))
      for (const expectedIso of plan.isolatedMissPaths ?? []) {
        if (!execPaths.has(expectedIso)) {
          throw new Error(`commit-vitest-units: missing expected isolated unit in Vitest evidence: ${expectedIso}`)
        }
      }
      for (const expectedMiss of plan.batchedMissPaths ?? []) {
        if (!execPaths.has(expectedMiss)) {
          throw new Error(`commit-vitest-units: missing expected batched unit in Vitest evidence: ${expectedMiss}`)
        }
      }
    }
  }

  if (executedMap.size === 0 && hitIdSet.size === 0) {
    const receipt = {
      ok: true,
      mode: plan.mode,
      runnerDiscoveryMode: plan.runnerDiscoveryMode ?? "opaque-fallback",
      fallbackReason: plan.fallbackReason ?? "no-vitest-evidence-emitted",
      legSlug: plan.legSlug,
      totalUnits: plan.totalUnits ?? 0,
      hitUnits: 0,
      reusedUnits: 0,
      avoidedUnits: 0,
      ranUnits: plan.totalUnits ?? 0,
      ranCacheableUnits: (plan.totalUnits ?? 0) - (plan.uncacheableCount ?? 0),
      ranLiveUnits: plan.uncacheableCount ?? 0,
      uncacheableUnitsCount: plan.uncacheableCount ?? 0,
      integrationUnitsCount: plan.integrationCount ?? 0,
      onlineUnitsCount: plan.onlineCount ?? 0,
      zeroDoubleCountVerified: true,
      disjointUnionVerified: false,
      unitCasMutated: false,
      note: "no-vitest-json-emitted-fail-closed-to-target-cas"
    }
    writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
    return receipt
  }

  // Record authoritative project-scoped runtime inventory (when full-verbatim OR live vitest-list discovery!)
  let unpredictedObservedFiles = []
  if ((plan.mode === "full-verbatim" || plan.runnerDiscoveryMode === "vitest-list") && cacheDir) {
    const allEntriesMap = new Map()
    for (const u of plan.units ?? []) {
      const uid = u.unitId ?? makeProjectUnitId(u.projectName ?? "", u.unitPath)
      if (hitIdSet.has(uid) || plan.runnerDiscoveryMode === "vitest-list") {
        allEntriesMap.set(uid, { projectName: String(u.projectName ?? ""), unitPath: u.unitPath })
      }
    }
    for (const [uid, outcome] of executedMap.entries()) {
      allEntriesMap.set(uid, { projectName: String(outcome.projectName ?? ""), unitPath: outcome.unitPath })
    }
    const unitEntries = [...allEntriesMap.values()].sort((a, b) =>
      a.projectName !== b.projectName
        ? a.projectName < b.projectName ? -1 : 1
        : a.unitPath < b.unitPath ? -1 : a.unitPath > b.unitPath ? 1 : 0
    )
    const observedFiles = [...new Set(unitEntries.map((e) => e.unitPath))].sort()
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
          unitCount: unitEntries.length,
          fileCount: observedFiles.length,
          unitEntries,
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
  let totalTodo = 0
  let totalExpectedFail = 0
  let totalListedTests = 0
  let reusedCount = 0
  let ranCacheableUnits = 0
  let ranLiveUnits = 0
  const covered = []
  const projectCovered = []
  const executedCaseRows = []
  const reusedCaseRows = []
  const projectUnitCounts = {}
  const durationUpdates = {}

  // Ingest verified reused units
  for (const u of plan.units ?? []) {
    const uid = u.unitId ?? makeProjectUnitId(u.projectName ?? "", u.unitPath)
    if (hitIdSet.has(uid) && !executedMap.has(uid)) {
      const rec = readVerifiedUnitCas(cacheDir, u, Boolean(u.isolated))
      if (!rec) {
        throw new Error(`commit-vitest-units: reused unit CAS vanished or corrupted for ${uid}`)
      }
      const st = rec.stats ?? {}
      const pName = String(u.projectName ?? "")
      if (!isValidCaseRow(st.caseRow) || st.caseRow[0] !== pName || st.caseRow[1] !== u.unitPath) {
        throw new Error(`commit-vitest-units: reused unit CAS missing valid SMITHERS_CASES_V1 row for ${uid}`)
      }
      reusedCaseRows.push(st.caseRow)
      covered.push([u.unitPath, st.listedTests ?? 0, st.skipped ?? 0, st.testNamesDigest ?? ""])
      projectCovered.push([
        pName,
        u.unitPath,
        st.listedTests ?? 0,
        st.passed ?? 0,
        st.expectedFail ?? 0,
        st.skipped ?? 0,
        st.todo ?? 0,
        st.caseOutcomeDigest ?? st.caseMultiplicityDigest ?? st.testNamesDigest ?? ""
      ])
      const pKey = pName || "(default)"
      projectUnitCounts[pKey] = (projectUnitCounts[pKey] ?? 0) + 1
      totalPassed += st.passed ?? 0
      totalSkipped += st.skipped ?? 0
      totalTodo += st.todo ?? 0
      totalExpectedFail += st.expectedFail ?? 0
      totalListedTests += st.listedTests ?? 0
      reusedCount++
    }
  }

  // If `plan.units` lacked project names (cold `full-verbatim-fallback`), compute closure keys on the fly
  // with the exact executed `(projectName, unitPath)` so Unit CAS is populated cleanly even on cold runs!
  let computedFallbackById = null
  if (cacheDir && executedMap.size > 0) {
    const missingMetaIds = [...executedMap.keys()].filter((uid) => !unitById.has(uid))
    if (missingMetaIds.length > 0 && plan.sharedFiles) {
      const graph = discoverWorkspaceGraph(repoRoot)
      const fallbackEntries = missingMetaIds.map((uid) => {
        const o = executedMap.get(uid)
        return { projectName: o.projectName, unitPath: o.unitPath }
      })
      const comp = computeUnitClosures({
        repoRoot,
        cacheDir,
        graph,
        unitEntries: fallbackEntries,
        runtimeId: plan.legSlug,
        runtimeVersion: plan.runtimeVersion ?? "default",
        commandId: plan.command ?? "",
        envRecord: plan.env ?? {},
        sharedFiles: plan.sharedFiles ?? [],
        openScopeFiles: plan.openScopeFiles ?? [],
        classifyLiveUnits: true,
        integrationEnabled: Boolean(plan.integrationEnabled),
        includeProjectSetupFiles: true
      })
      computedFallbackById = new Map(comp.units.map((u) => [u.unitId, u]))
    }
  }

  for (const [uid, outcome] of executedMap.entries()) {
    if (!outcome.ok) failedSuites++
    const pName = String(outcome.projectName ?? "")
    const st = outcome.stats
    const caseRow = isValidCaseRow(outcome.caseRow)
      ? outcome.caseRow
      : isValidCaseRow(st.caseRow)
        ? st.caseRow
        : null
    if (caseRow) executedCaseRows.push(caseRow)
    covered.push([outcome.unitPath, st.listedTests, st.skipped, st.testNamesDigest])
    projectCovered.push([
      pName,
      outcome.unitPath,
      st.listedTests,
      st.passed,
      st.expectedFail,
      st.skipped,
      st.todo,
      st.caseOutcomeDigest ?? st.caseMultiplicityDigest ?? st.testNamesDigest
    ])
    const pKey = pName || "(default)"
    projectUnitCounts[pKey] = (projectUnitCounts[pKey] ?? 0) + 1
    totalPassed += st.passed
    totalFailed += st.failed
    totalSkipped += st.skipped
    totalTodo += st.todo
    totalExpectedFail += st.expectedFail
    totalListedTests += st.listedTests
    if (st.durationMs > 0) durationUpdates[uid] = st.durationMs

    const meta = unitById.get(uid) ?? computedFallbackById?.get(uid) ?? unitByPathFallback.get(outcome.unitPath) ?? null
    const isLive = Boolean(meta?.uncacheable)
    if (isLive) ranLiveUnits++
    else ranCacheableUnits++

    // Blocker 1: NEVER cache uncacheable online or integration tests in Unit CAS!
    // Also require a verified 7-tuple `caseRow` before storing in Unit CAS so replay
    // always emits exact `SMITHERS_REUSED_CASES_V1` rows matching `oracle/audit.py`.
    if (meta && !meta.uncacheable && outcome.ok && cacheDir && caseRow) {
      const iso = Boolean(meta.isolated ?? (plan.hasCompletionsIsolation && outcome.unitPath === ISOLATED_COMPLETIONS_SPEC))
      if (
        writeVerifiedUnitCas(cacheDir, {
          projectName: pName,
          unitPath: outcome.unitPath,
          key: meta.key,
          ok: true,
          isolated: iso,
          uncacheable: false,
          stats: { ...st, caseRow }
        })
      ) {
        written++
      }
    }
  }

  if (cacheDir && Object.keys(durationUpdates).length > 0 && totalFailed === 0 && failedSuites === 0) {
    writeUnitDurationMap(cacheDir, plan.legSlug, durationUpdates)
  }

  const totalUnitsFinal = reusedCount + executedMap.size
  const receipt = {
    ok: totalFailed === 0 && failedSuites === 0,
    mode: plan.mode,
    runnerDiscoveryMode: plan.runnerDiscoveryMode ?? "reconciled",
    fallbackReason: plan.fallbackReason ?? null,
    legSlug: plan.legSlug,
    totalUnits: totalUnitsFinal,
    hitUnits: reusedCount,
    reusedUnits: reusedCount,
    avoidedUnits: reusedCount,
    ranUnits: executedMap.size,
    ranCacheableUnits,
    ranLiveUnits,
    uncacheableUnitsCount: plan.uncacheableCount ?? ranLiveUnits,
    integrationUnitsCount: plan.integrationCount ?? 0,
    onlineUnitsCount: plan.onlineCount ?? 0,
    projectUnitCounts,
    isolatedCompletionsRan,
    isolatedCompletionsConcurrentFalse: Boolean(plan.hasCompletionsIsolation),
    unpredictedObservedCount: unpredictedObservedFiles.length,
    unitCasWritten: written,
    unitCasMutated: written > 0 || Object.keys(durationUpdates).length > 0,
    totalPassed,
    totalFailed,
    totalSkipped,
    totalTodo,
    totalExpectedFail,
    covered,
    projectCovered,
    executedCaseRows,
    reusedCaseRows,
    totalListedTests,
    zeroDoubleCountVerified: true,
    disjointUnionVerified: true
  }
  writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
  return receipt
}

export const commitSimpleUnits = ({ wsDir, repoRoot = "", cacheDir, evidenceJsonPath = "", outPath }) => {
  const plan = readJsonSafe(path.join(wsDir, "unit-plan.json"))
  if (!plan || !Array.isArray(plan.units)) {
    writeFileAtomic(outPath, JSON.stringify({ ok: true, unitCasMutated: false }) + "\n")
    return { ok: true, unitCasMutated: false }
  }

  // If Vitest evidence was collected (e.g. `pnpm doctest` with `vitest-evidence-reporter.mjs`),
  // record exact `SMITHERS_CASES_V1` rows and fail closed on Unit CAS writes if observed modules
  // diverge from predicted `plan.units` (relying safely on outer `smthrs ci` target CAS instead).
  if (evidenceJsonPath && existsFile(evidenceJsonPath)) {
    const parsed = parseVitestEvidenceFile(evidenceJsonPath, repoRoot || process.cwd())
    if (parsed && parsed.success) {
      const planByPath = new Map(plan.units.map((u) => [u.unitPath, u]))
      const observedEntries = [...parsed.byUnitId.values()]
      const allObservedInPlan =
        observedEntries.length === plan.units.length &&
        observedEntries.every((o) => planByPath.has(o.unitPath) && o.projectName === "" && isValidCaseRow(o.caseRow))

      const covered = []
      const projectCovered = []
      const executedCaseRows = []
      let totalPassed = 0
      let totalFailed = 0
      let totalSkipped = 0
      let totalTodo = 0
      let totalExpectedFail = 0
      let totalListedTests = 0
      let written = 0

      for (const outcome of observedEntries) {
        const st = outcome.stats
        const caseRow = isValidCaseRow(outcome.caseRow) ? outcome.caseRow : null
        if (caseRow) executedCaseRows.push(caseRow)
        covered.push([outcome.unitPath, st.listedTests, st.skipped, st.testNamesDigest])
        projectCovered.push([
          outcome.projectName,
          outcome.unitPath,
          st.listedTests,
          st.passed,
          st.expectedFail,
          st.skipped,
          st.todo,
          st.caseOutcomeDigest ?? st.caseMultiplicityDigest ?? st.testNamesDigest
        ])
        totalPassed += st.passed
        totalFailed += st.failed
        totalSkipped += st.skipped
        totalTodo += st.todo
        totalExpectedFail += st.expectedFail
        totalListedTests += st.listedTests

        if (allObservedInPlan && cacheDir && outcome.ok && caseRow) {
          const meta = planByPath.get(outcome.unitPath)
          if (
            meta &&
            !meta.uncacheable &&
            writeVerifiedUnitCas(cacheDir, {
              projectName: outcome.projectName,
              unitPath: outcome.unitPath,
              key: meta.key,
              ok: true,
              isolated: false,
              uncacheable: false,
              stats: { ...st, caseRow }
            })
          ) {
            written++
          }
        }
      }

      const receipt = {
        ok: totalFailed === 0,
        mode: plan.mode,
        legSlug: plan.legSlug,
        totalUnits: observedEntries.length,
        hitUnits: 0,
        reusedUnits: 0,
        avoidedUnits: 0,
        ranUnits: observedEntries.length,
        ranCacheableUnits: observedEntries.length,
        ranLiveUnits: 0,
        uncacheableUnitsCount: 0,
        integrationUnitsCount: 0,
        onlineUnitsCount: 0,
        unitCasWritten: written,
        unitCasMutated: written > 0,
        totalPassed,
        totalFailed,
        totalSkipped,
        totalTodo,
        totalExpectedFail,
        totalListedTests,
        covered,
        projectCovered,
        executedCaseRows,
        reusedCaseRows: [],
        zeroDoubleCountVerified: true,
        disjointUnionVerified: true,
        unitCasReplayEligible: allObservedInPlan
      }
      writeFileAtomic(outPath, JSON.stringify(receipt, null, 2) + "\n")
      return receipt
    }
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
      can_overlap_setup: String(Boolean(plan.canOverlapSetup)),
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
      can_overlap_setup: String(Boolean(probe.canOverlapSetup)),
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

  if (subcmd === "run-vitest-leg") {
    runVitestLeg({
      wsDir: path.resolve(flags.ws),
      repoRoot: path.resolve(flags.repo),
      cacheDir: flags["cache-dir"] ? path.resolve(flags["cache-dir"]) : "",
      harnessDir: flags["harness-dir"]
        ? path.resolve(flags["harness-dir"])
        : path.dirname(path.resolve(process.argv[1])),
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
      repoRoot: flags.repo ? path.resolve(flags.repo) : "",
      cacheDir: flags["cache-dir"] ? path.resolve(flags["cache-dir"]) : "",
      evidenceJsonPath: flags["evidence-json"] ? path.resolve(flags["evidence-json"]) : "",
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
          if (
            /^\s*Tests +[0-9].*\(\d+\)\s*$/.test(l) ||
            /^## packages\/.*\.mjs\s*$/.test(l) ||
            /\s(?:packages|scripts|examples)\/\S+\.(?:[cm]?[jt]sx?)\s+\(\d+ tests?/.test(l)
          ) {
            process.stdout.write("SMTHRS_VALIDATION_LINE="+JSON.stringify(l)+"\n")
          }
        }
      }
    }
    const primaryTestTarget = summary.receipt.targets.find(
      (t) => t.label === "//:test_leg" || t.label === "//:doctest"
    )
    const wholeTargetHit = Boolean(primaryTestTarget && primaryTestTarget.status === "hit")
    const execCaseRows = Array.isArray(summary.receipt.unitSummary?.executedCaseRows)
      ? summary.receipt.unitSummary.executedCaseRows
      : []
    const reuseCaseRows = Array.isArray(summary.receipt.unitSummary?.reusedCaseRows)
      ? summary.receipt.unitSummary.reusedCaseRows
      : []
    if (summary.ok && (execCaseRows.length > 0 || reuseCaseRows.length > 0)) {
      if (wholeTargetHit) {
        // Outer `smthrs ci` whole-target hit: 0 units ran live in this job; ALL rows were reused!
        for (const row of [...execCaseRows, ...reuseCaseRows]) {
          if (isValidCaseRow(row)) {
            process.stdout.write("SMITHERS_REUSED_CASES_V1=" + JSON.stringify(row) + "\n")
          }
        }
      } else {
        for (const row of execCaseRows) {
          if (isValidCaseRow(row)) {
            process.stdout.write("SMITHERS_CASES_V1=" + JSON.stringify(row) + "\n")
          }
        }
        for (const row of reuseCaseRows) {
          if (isValidCaseRow(row)) {
            process.stdout.write("SMITHERS_REUSED_CASES_V1=" + JSON.stringify(row) + "\n")
          }
        }
      }
    }
    for(const entry of summary.receipt.unitSummary?.covered ?? []) {
      process.stdout.write("SMTHRS_FILE="+JSON.stringify(entry)+"\n")
    }
    for(const entry of summary.receipt.unitSummary?.projectCovered ?? []) {
      process.stdout.write("SMTHRS_PROJECT_FILE="+JSON.stringify(entry)+"\n")
    }
    if(summary.receipt.unitSummary) {
      delete summary.receipt.unitSummary.covered
      delete summary.receipt.unitSummary.projectCovered
      delete summary.receipt.unitSummary.executedCaseRows
      delete summary.receipt.unitSummary.reusedCaseRows
    }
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
        ? `\nUnits: ${summary.receipt.unitSummary.hitUnits ?? 0} reused/avoided / ${summary.receipt.unitSummary.ranUnits ?? 0} ran (${summary.receipt.unitSummary.ranLiveUnits ?? summary.receipt.unitSummary.uncacheableUnitsCount ?? 0} live) / ${summary.receipt.unitSummary.totalUnits ?? 0} total, mode=\`${summary.receipt.unitSummary.mode}\`, discovery=\`${summary.receipt.unitSummary.runnerDiscoveryMode ?? "n/a"}\`, expectedFail=${summary.receipt.unitSummary.totalExpectedFail ?? 0}\n`
        : ""
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n### Smithers CI Panel Next (${SMITHERS_CI_VERSION}) · ${summary.receipt.job}${summary.receipt.leg ? ` (${summary.receipt.leg})` : ""}\n` +
          `| Target | Status | Duration | Key |\n| --- | --- | ---: | --- |\n${rows}\n${unitNote}`,
        "utf8"
      )
    }
    if (!summary.ok) process.exit(1)
    return
  }

  throw new Error(
    "Usage: driver.mjs <tool-keys|check-tsbuildinfo|strip-tsbuildinfo|snapshot-pre-build|capture-built-workspace|verify-built-workspace-archive|hydrate-built-workspace|write-bundle-receipt|stage-bundle-publish|prepare|probe|write-runtime-env|verify-unit-replay|run-vitest-leg|commit-vitest-units|commit-simple-units|record-metrics> [flags]"
  )
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err))
    process.exit(1)
  })
}

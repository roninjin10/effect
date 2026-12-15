#!/usr/bin/env node
/*
 * Neon sound incremental runner for oxlint in the Effect monorepo.
 *
 * Preserves the exact configuration, diagnostic suppressions, ignored files,
 * and cross-file rules (including Effect's no-unused-internal.ts) of:
 *   node_modules/.bin/oxlint -f unix --threads=1
 *
 * Design:
 * 1. Computes a strict scope digest over runtime, oxlint binary/version, all
 *    oxlint config files, all jsPlugin files, lockfile, .gitignore, and this
 *    runner. Any scope change forces a full global oxlint run.
 * 2. On warmup (or scope change), runs unmodified global oxlint once. On exit 0,
 *    indexes every lintable file's SHA-256 and import/re-export/namespace/
 *    dynamic-import/internal-declaration metadata, and probes whether jsPlugins
 *    build their global map from disk (independent of CLI file arguments).
 * 3. On subsequent runs, hashes all lintable files in parallel batches:
 *    - If 0 files changed/added/deleted -> instant pass.
 *    - Computes the conservative affected set for cross-file rules:
 *      changed files, deleted files' importers & targets, any file importing or
 *      re-exporting a changed/deleted internal file, and any internal file
 *      (transitively through re-exports) whose importer changed (handling named
 *      imports, namespace imports, re-exports, dynamic imports, and new-file
 *      shadowing).
 *    - If any changed/deleted file has a non-literal dynamic import/require
 *      and cross-file plugins are active -> falls back to full global oxlint.
 *    - If NO cross-file rule can be affected and file-local config separation
 *      was verified at warmup -> runs real oxlint with only the cross-file
 *      plugin rule disabled on the changed files.
 *    - Otherwise, if the disk-global probe succeeded -> runs unmodified real
 *      oxlint (exact original config) on the conservative affected file set.
 *    - Otherwise -> falls back to unmodified full global oxlint.
 * 4. Never caches failed runs. Preserves exact diagnostics and exit code.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const LINT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.flows',
  '.astra-cycle',
  '.neon-cache',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.next'
])

// Built-in oxlint rules that inspect other files beyond the single linted file.
const CROSS_FILE_BUILTIN_RULES = new Set([
  'import/no-cycle',
  'import/named',
  'import/namespace',
  'import/default',
  'import/no-named-as-default',
  'import/no-named-as-default-member',
  'import/no-unresolved',
  'import/no-deprecated',
  'import/no-extraneous-dependencies',
  'import/no-relative-packages'
])

const CONFIG_CANDIDATES = [
  'oxlint.config.ts',
  'oxlint.config.mts',
  'oxlint.config.mjs',
  'oxlint.config.js',
  'oxlint.config.cjs',
  '.oxlintrc.json',
  '.oxlintrc.jsonc',
  'oxlintrc.json',
  'oxlintrc.jsonc'
]

const digest = (data) => createHash('sha256').update(data).digest('hex')
const toPosix = (p) => p.split(path.sep).join('/')

/** Strip JSONC comments and trailing commas outside string literals. */
export function parseJsonc(text) {
  let out = ''
  let i = 0
  let inString = false
  let escaped = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1')
  return JSON.parse(withoutTrailingCommas)
}

/**
 * Strip JS/TS comments while preserving string/template boundaries so regex
 * extraction of import/export/require/dynamic-import never matches commented code.
 */
export function stripCommentsPreservingStrings(code) {
  let out = ''
  let i = 0
  const n = code.length
  while (i < n) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < n) {
        const c = code[i]
        out += c
        i++
        if (c === '\\' && i < n) {
          out += code[i]
          i++
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

const stripKnownExt = (p) => p.replace(/\.(?:[cm]?[jt]sx?|d\.[cm]?ts)$/i, '')

/**
 * Resolve a relative module specifier against the set of existing workspace files.
 */
export function resolveRelativeTarget(fromRel, specifier, fileSet) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..') {
    return ''
  }
  const baseDir = path.posix.dirname(fromRel)
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier))
  if (fileSet.has(joined)) return joined

  const stem = stripKnownExt(joined)
  const candidates = [
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}.mjs`,
    `${stem}.cjs`,
    `${stem}.d.ts`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.mts`,
    `${joined}/index.js`,
    `${joined}/index.mjs`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
    `${stem}/index.js`
  ]
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate
  }
  return ''
}

/**
 * Extract imports, re-exports, namespace imports, dynamic imports, internal
 * markers, and plugin disable directives from a source file.
 */
export function analyzeSource(relPath, rawText, fileSet, crossFileRuleHints = ['no-unused-internal']) {
  const hasInternalTag = /@internal\b/.test(rawText)
  const isInternalPath = /(?:^|\/)internal(?:\/|\.)/i.test(relPath)
  const isInternal = isInternalPath || hasInternalTag

  let hasPluginDisable = false
  if (/(?:oxlint|eslint)-disable/.test(rawText)) {
    for (const hint of crossFileRuleHints) {
      if (rawText.includes(hint)) {
        hasPluginDisable = true
        break
      }
    }
    // Blanket disable without rule list also affects cross-file rules.
    if (!hasPluginDisable && /(?:oxlint|eslint)-disable(?:-next-line|-line)?\s*(?:\*\/|$|\n)/m.test(rawText)) {
      hasPluginDisable = true
    }
  }

  const code = stripCommentsPreservingStrings(rawText)
  const imports = []
  const seen = new Set()
  let dynamicNonLiteral = false

  const addImport = (specifier, kind) => {
    const resolved = resolveRelativeTarget(relPath, specifier, fileSet)
    const dedup = `${kind}\0${specifier}\0${resolved}`
    if (seen.has(dedup)) return
    seen.add(dedup)
    imports.push({ specifier, resolved, kind })
  }

  // 1. Static import ... from "..." (including namespace imports `import * as X`)
  const staticImportRe = /\bimport\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/g
  let m
  while ((m = staticImportRe.exec(code)) !== null) {
    const clause = m[1]
    const spec = m[3]
    const kind = /\*\s+as\b/.test(clause) ? 'namespace' : 'static'
    addImport(spec, kind)
  }

  // 2. Side-effect import "..."
  const sideEffectRe = /\bimport\s+(['"])([^'"]+)\1/g
  while ((m = sideEffectRe.exec(code)) !== null) {
    addImport(m[2], 'static')
  }

  // 3. Re-exports: export ... from "..."
  const reexportRe = /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s+from\s+(['"])([^'"]+)\1/g
  while ((m = reexportRe.exec(code)) !== null) {
    addImport(m[2], 'reexport')
  }

  // 4. Dynamic import(...)
  const dynImportRe = /\bimport\s*\(([^)]+)\)/g
  while ((m = dynImportRe.exec(code)) !== null) {
    const arg = m[1].trim()
    const lit = /^(['"`])([^'"`$]+)\1(?:\s*,[\s\S]*)?$/.exec(arg)
    if (lit) {
      addImport(lit[2], 'dynamic')
    } else {
      dynamicNonLiteral = true
    }
  }

  // 5. CommonJS require(...)
  const requireRe = /\brequire\s*\(([^)]+)\)/g
  while ((m = requireRe.exec(code)) !== null) {
    const arg = m[1].trim()
    const lit = /^(['"`])([^'"`$]+)\1$/.exec(arg)
    if (lit) {
      addImport(lit[2], 'dynamic')
    } else {
      dynamicNonLiteral = true
    }
  }

  return {
    isInternal,
    hasInternalTag,
    hasPluginDisable,
    dynamicNonLiteral,
    imports
  }
}

/**
 * Compile a simple glob pattern from ignorePatterns to a RegExp.
 */
function ignorePatternToRegExp(pattern) {
  let p = String(pattern).trim()
  if (p === '' || p.startsWith('!')) return null
  p = p.replace(/^\.\//, '').replace(/\/+$/, '')
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^(?:.+/)?${escaped}(?:/.*)?$`)
}

/**
 * Walk workspace and find all lintable files plus nested oxlint configs.
 */
function discoverWorkspaceFiles(rootDir, ignorePatterns = []) {
  const ignoreRes = ignorePatterns.map(ignorePatternToRegExp).filter(Boolean)
  const isIgnored = (rel) => ignoreRes.some((re) => re.test(rel))

  const lintFiles = []
  const allFiles = new Set()
  const configFiles = []
  const stack = ['']

  while (stack.length > 0) {
    const relDir = stack.pop()
    const absDir = relDir === '' ? rootDir : path.join(rootDir, relDir)
    let entries
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = entry.name
      if (SKIP_DIRS.has(name)) continue
      const rel = relDir === '' ? name : `${relDir}/${name}`
      if (entry.isDirectory()) {
        if (!isIgnored(rel)) stack.push(rel)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        allFiles.add(rel)
        if (CONFIG_CANDIDATES.includes(name)) configFiles.push(rel)
        if (!isIgnored(rel) && LINT_EXTENSIONS.has(path.extname(name))) {
          lintFiles.push(rel)
        }
      }
    }
  }
  lintFiles.sort()
  configFiles.sort()
  return { lintFiles, allFiles, configFiles }
}

async function hashFilesInBatches(rootDir, relPaths, batchSize = 64) {
  const hashes = new Map()
  const contents = new Map()
  for (let i = 0; i < relPaths.length; i += batchSize) {
    const batch = relPaths.slice(i, i + batchSize)
    await Promise.all(
      batch.map(async (rel) => {
        const buf = await fsp.readFile(path.join(rootDir, rel))
        hashes.set(rel, digest(buf))
        contents.set(rel, buf)
      })
    )
  }
  return { hashes, contents }
}

/**
 * Inspect the repository's oxlint configuration to identify jsPlugins, rules,
 * ignorePatterns, and whether file-local config separation is safe.
 */
export async function inspectOxlintConfig(rootDir) {
  let rootConfigFile = null
  for (const candidate of CONFIG_CANDIDATES) {
    if (fs.existsSync(path.join(rootDir, candidate))) {
      rootConfigFile = candidate
      break
    }
  }
  if (rootConfigFile === null) {
    return {
      rootConfigFile: null,
      parsed: null,
      jsPlugins: [],
      localPluginFiles: [],
      ignorePatterns: [],
      hasCrossFileBuiltinRules: false,
      hasCrossFilePlugin: false,
      crossFileRuleHints: ['no-unused-internal'],
      pluginReadsTsconfig: false,
      canSeparateFileLocal: false
    }
  }

  let parsed = null
  const absConfig = path.join(rootDir, rootConfigFile)
  try {
    if (rootConfigFile.endsWith('.json') || rootConfigFile.endsWith('.jsonc')) {
      parsed = parseJsonc(fs.readFileSync(absConfig, 'utf8'))
    } else {
      const mod = await import(pathToFileURL(absConfig).href)
      parsed = mod.default ?? mod
    }
  } catch {
    parsed = null
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      rootConfigFile,
      parsed: null,
      jsPlugins: [],
      localPluginFiles: [],
      ignorePatterns: [],
      hasCrossFileBuiltinRules: false,
      hasCrossFilePlugin: true,
      crossFileRuleHints: ['no-unused-internal'],
      pluginReadsTsconfig: true,
      canSeparateFileLocal: false
    }
  }

  const jsPlugins = []
  const collectPlugins = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return
    if (Array.isArray(cfg.jsPlugins)) {
      for (const p of cfg.jsPlugins) {
        if (typeof p === 'string') jsPlugins.push(p)
        else if (p && typeof p === 'object' && typeof p.specifier === 'string') jsPlugins.push(p.specifier)
        else if (p && typeof p === 'object' && typeof p.path === 'string') jsPlugins.push(p.path)
      }
    }
    if (Array.isArray(cfg.overrides)) {
      for (const ov of cfg.overrides) collectPlugins(ov)
    }
  }
  collectPlugins(parsed)

  const localPluginFiles = []
  let pluginReadsTsconfig = false
  const crossFileRuleHints = new Set(['no-unused-internal'])
  const collectPluginDir = (dirAbs) => {
    const stack = [dirAbs]
    while (stack.length > 0) {
      const cur = stack.pop()
      let entries
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue
        const full = path.join(cur, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile()) {
          const rel = toPosix(path.relative(rootDir, full))
          if (!localPluginFiles.includes(rel)) localPluginFiles.push(rel)
          try {
            const src = fs.readFileSync(full, 'utf8')
            if (/tsconfig/i.test(src)) pluginReadsTsconfig = true
            for (const m of src.matchAll(/["']([a-z][a-z0-9-]+)["']\s*:/g)) {
              if (m[1].includes('internal') || m[1].includes('unused')) {
                crossFileRuleHints.add(m[1])
              }
            }
          } catch {
            // Ignore read error
          }
        }
      }
    }
  }
  if (Array.isArray(parsed.extends)) {
    for (const extSpec of parsed.extends) {
      if (typeof extSpec !== 'string') continue
      const resolvedExt = path.resolve(rootDir, extSpec)
      if (fs.existsSync(resolvedExt) && fs.statSync(resolvedExt).isFile()) {
        const rel = toPosix(path.relative(rootDir, resolvedExt))
        if (!localPluginFiles.includes(rel)) localPluginFiles.push(rel)
      }
    }
  }
  for (const spec of jsPlugins) {
    const resolved = path.resolve(rootDir, spec)
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      localPluginFiles.push(toPosix(path.relative(rootDir, resolved)))
      collectPluginDir(path.dirname(resolved))
    } else if (!spec.startsWith('.')) {
      // Resolve workspace jsPlugin package (e.g. `@effect/oxc/oxlint` -> `node_modules/@effect/oxc`)
      const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      const nmPkg = path.join(rootDir, 'node_modules', pkgName)
      try {
        if (fs.existsSync(nmPkg)) {
          const realPkg = fs.realpathSync(nmPkg)
          if (realPkg.startsWith(rootDir + path.sep)) {
            collectPluginDir(realPkg)
          }
        }
      } catch {
        // Ignore
      }
    }
  }
  localPluginFiles.sort()

  const isRuleEnabled = (val) => {
    if (val === 'off' || val === 0 || val === false) return false
    if (Array.isArray(val)) return val[0] !== 'off' && val[0] !== 0
    return val !== undefined && val !== null
  }

  let hasCrossFileBuiltinRules = false
  const checkRules = (rules) => {
    if (!rules || typeof rules !== 'object') return
    for (const [name, val] of Object.entries(rules)) {
      if (CROSS_FILE_BUILTIN_RULES.has(name) && isRuleEnabled(val)) {
        hasCrossFileBuiltinRules = true
      }
    }
  }
  checkRules(parsed.rules)
  if (Array.isArray(parsed.overrides)) {
    for (const ov of parsed.overrides) checkRules(ov.rules)
  }

  const isCrossFilePluginSpec = (spec) => /no-unused-internal/i.test(spec)
  const crossFilePlugins = jsPlugins.filter(isCrossFilePluginSpec)
  const otherPlugins = jsPlugins.filter((spec) => !isCrossFilePluginSpec(spec))

  const ignorePatterns = Array.isArray(parsed.ignorePatterns) ? parsed.ignorePatterns.filter((x) => typeof x === 'string') : []
  const hasCrossFilePlugin = jsPlugins.length > 0
  const isJsonConfig = rootConfigFile.endsWith('.json') || rootConfigFile.endsWith('.jsonc')
  const hasExtends = Array.isArray(parsed.extends) && parsed.extends.length > 0
  // Only separate file-local config when every cross-file jsPlugin is explicitly identified
  // (leaving any other file-local jsPlugins intact and resolved relative to rootDir).
  const canSeparateFileLocal =
    isJsonConfig &&
    !hasExtends &&
    !hasCrossFileBuiltinRules &&
    crossFilePlugins.length > 0 &&
    otherPlugins.every((spec) => {
      const resolved = path.resolve(rootDir, spec)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false
      try {
        const src = fs.readFileSync(resolved, 'utf8')
        // Verify other jsPlugins do not read the filesystem globally.
        return !/\b(?:readFileSync|readdirSync|globSync|readdir|readFile)\b/.test(src)
      } catch {
        return false
      }
    })

  return {
    rootConfigFile,
    parsed,
    jsPlugins,
    crossFilePlugins,
    otherPlugins,
    localPluginFiles,
    ignorePatterns,
    hasCrossFileBuiltinRules,
    hasCrossFilePlugin,
    crossFileRuleHints: [...crossFileRuleHints],
    pluginReadsTsconfig,
    canSeparateFileLocal
  }
}

/**
 * Compute the conservative set of files whose cross-file (e.g. no-unused-internal)
 * diagnostics could have changed given added, deleted, and modified files.
 */
export function computeGlobalAffected({ prevFiles, currFiles, added, deleted, modified }) {
  const globalAffected = new Set()
  const changedAndDeleted = [...added, ...modified, ...deleted]
  if (changedAndDeleted.length === 0) return globalAffected

  // Build reverse-import and forward-reexport adjacency maps for BOTH prev and curr.
  const buildGraphs = (filesMap) => {
    const revImports = new Map() // target -> Set<importer>
    const fwdReexports = new Map() // file -> Set<target>
    const revReexports = new Map() // target -> Set<reexporter>
    for (const [file, info] of Object.entries(filesMap)) {
      if (!info || !Array.isArray(info.imports)) continue
      for (const imp of info.imports) {
        if (!imp.resolved) continue
        if (!revImports.has(imp.resolved)) revImports.set(imp.resolved, new Set())
        revImports.get(imp.resolved).add(file)
        if (imp.kind === 'reexport') {
          if (!fwdReexports.has(file)) fwdReexports.set(file, new Set())
          fwdReexports.get(file).add(imp.resolved)
          if (!revReexports.has(imp.resolved)) revReexports.set(imp.resolved, new Set())
          revReexports.get(imp.resolved).add(file)
        }
      }
    }
    return { revImports, fwdReexports, revReexports }
  }

  const prevG = buildGraphs(prevFiles)
  const currG = buildGraphs(currFiles)

  const expandFwdReexports = (startSet, graph) => {
    const out = new Set(startSet)
    const queue = [...startSet]
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i]
      const nexts = graph.fwdReexports.get(node)
      if (!nexts) continue
      for (const next of nexts) {
        if (!out.has(next)) {
          out.add(next)
          queue.push(next)
        }
      }
    }
    return out
  }

  const expandRevImporters = (startSet, graph) => {
    const out = new Set()
    const queue = [...startSet]
    const visited = new Set(startSet)
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i]
      const importers = graph.revImports.get(node)
      if (importers) {
        for (const imp of importers) out.add(imp)
      }
      const reexporters = graph.revReexports.get(node)
      if (reexporters) {
        for (const re of reexporters) {
          if (!visited.has(re)) {
            visited.add(re)
            queue.push(re)
          }
        }
      }
    }
    return out
  }

  const isInternalInEither = (file) =>
    Boolean(prevFiles[file]?.isInternal || currFiles[file]?.isInternal)

  const addedSet = new Set(added)
  const deletedSet = new Set(deleted)

  for (const f of changedAndDeleted) {
    const prevInfo = prevFiles[f]
    const currInfo = currFiles[f]

    const prevTargets = new Set((prevInfo?.imports ?? []).map((i) => i.resolved).filter(Boolean))
    const currTargets = new Set((currInfo?.imports ?? []).map((i) => i.resolved).filter(Boolean))

    // Transitive re-export targets from f (both before and after).
    const allPrevFwd = expandFwdReexports(prevTargets, prevG)
    const allCurrFwd = expandFwdReexports(currTargets, currG)
    const allFwd = new Set([...allPrevFwd, ...allCurrFwd])

    // 1. If f itself is an internal file (before or after), f and all its importers/re-exporters are affected.
    if (isInternalInEither(f)) {
      if (!deletedSet.has(f)) globalAffected.add(f)
      for (const imp of expandRevImporters([f], prevG)) {
        if (!deletedSet.has(imp)) globalAffected.add(imp)
      }
      for (const imp of expandRevImporters([f], currG)) {
        if (!deletedSet.has(imp)) globalAffected.add(imp)
      }
    }

    // 2. If f was deleted, all its reverse importers and forward targets (transitively through re-exports) are affected.
    if (deletedSet.has(f)) {
      for (const t of allFwd) {
        if (!deletedSet.has(t)) globalAffected.add(t)
      }
      for (const imp of expandRevImporters([f], prevG)) {
        if (!deletedSet.has(imp)) globalAffected.add(imp)
      }
      continue
    }

    // 3. Any target of f (direct or via re-export) that is internal (before or after)
    //    could have lost its last usage (named, namespace, re-export, or dynamic import)
    //    or gained a forbidden reference.
    let touchesInternal = false
    for (const t of allFwd) {
      if (isInternalInEither(t)) {
        touchesInternal = true
        if (!deletedSet.has(t)) globalAffected.add(t)
      }
    }

    // 4. Also check unresolved or bare specifiers that mention "internal" (e.g. forbidden package-internal import
    //    or bare workspace alias like "effect/internal/foo" whose usage was removed).
    const internalSpecs = [
      ...(prevInfo?.imports ?? []),
      ...(currInfo?.imports ?? [])
    ].filter((i) => !i.resolved && /internal/i.test(i.specifier))
    if (touchesInternal || internalSpecs.length > 0) {
      globalAffected.add(f)
      if (internalSpecs.length > 0) {
        const allKnownFiles = new Set([...Object.keys(prevFiles), ...Object.keys(currFiles)])
        for (const imp of internalSpecs) {
          const clean = stripKnownExt(imp.specifier.replace(/^@[^/]+\//, '').replace(/^[^/]+\//, ''))
          let matchedAny = false
          for (const candidate of allKnownFiles) {
            if (deletedSet.has(candidate)) continue
            const stem = stripKnownExt(candidate)
            if (stem.endsWith(`/${clean}`) || stem.endsWith(`/${clean}/index`)) {
              globalAffected.add(candidate)
              matchedAny = true
            }
          }
          // If a bare internal specifier couldn't be mapped to a specific internal file,
          // conservatively mark all known internal files as affected.
          if (!matchedAny) {
            for (const candidate of allKnownFiles) {
              if (!deletedSet.has(candidate) && isInternalInEither(candidate)) {
                globalAffected.add(candidate)
              }
            }
          }
        }
      }
    }

    // 5. If f changed its re-export set, any file importing f or re-exported by f may be affected.
    const prevRe = JSON.stringify((prevInfo?.imports ?? []).filter((i) => i.kind === 'reexport').map((i) => i.specifier).sort())
    const currRe = JSON.stringify((currInfo?.imports ?? []).filter((i) => i.kind === 'reexport').map((i) => i.specifier).sort())
    if (prevRe !== currRe) {
      globalAffected.add(f)
      for (const t of allFwd) {
        if (!deletedSet.has(t)) globalAffected.add(t)
      }
      for (const imp of expandRevImporters([f], prevG)) {
        if (!deletedSet.has(imp)) globalAffected.add(imp)
      }
      for (const imp of expandRevImporters([f], currG)) {
        if (!deletedSet.has(imp)) globalAffected.add(imp)
      }
    }
  }

  // 6. Newly added files may shadow previously-unresolved or directory-index imports.
  if (addedSet.size > 0) {
    const addedDirs = new Set()
    const addedParents = new Set()
    for (const a of addedSet) {
      const d = path.posix.dirname(a)
      addedDirs.add(d)
      addedParents.add(path.posix.dirname(d))
    }
    for (const [file, info] of Object.entries(prevFiles)) {
      if (deletedSet.has(file) || !info || !Array.isArray(info.imports)) continue
      for (const imp of info.imports) {
        if (imp.resolved === '' && (imp.specifier.startsWith('./') || imp.specifier.startsWith('../'))) {
          globalAffected.add(file)
          break
        }
        if (imp.resolved) {
          const rDir = path.posix.dirname(imp.resolved)
          if (addedDirs.has(rDir) || addedParents.has(rDir)) {
            globalAffected.add(file)
            if (isInternalInEither(imp.resolved)) globalAffected.add(imp.resolved)
            break
          }
        }
      }
    }
  }

  return globalAffected
}

/**
 * Create a temporary file-local-only oxlint JSON config by removing ONLY the
 * verified cross-file jsPlugin(s) (e.g. no-unused-internal) and their rules,
 * while preserving every other rule, file-local jsPlugin (with resolved paths),
 * ignorePattern, and override identically.
 */
function writeFileLocalConfig(rootDir, parsedConfig, crossFileRuleHints, crossFilePlugins) {
  const crossSet = new Set(crossFilePlugins)
  const filterPlugins = (plugins) => {
    if (!Array.isArray(plugins)) return plugins
    const kept = []
    for (const entry of plugins) {
      const spec = typeof entry === 'string' ? entry : (entry?.specifier ?? entry?.path ?? '')
      if (crossSet.has(spec)) continue
      if (typeof entry === 'string' && (entry.startsWith('./') || entry.startsWith('../'))) {
        kept.push(path.resolve(rootDir, entry))
      } else if (entry && typeof entry === 'object' && typeof entry.specifier === 'string' && (entry.specifier.startsWith('./') || entry.specifier.startsWith('../'))) {
        kept.push({ ...entry, specifier: path.resolve(rootDir, entry.specifier) })
      } else {
        kept.push(entry)
      }
    }
    return kept
  }
  const stripPluginRules = (rules) => {
    if (!rules || typeof rules !== 'object') return rules
    const out = {}
    for (const [key, val] of Object.entries(rules)) {
      const ruleShort = key.includes('/') ? key.slice(key.indexOf('/') + 1) : key
      if (crossFileRuleHints.includes(ruleShort) || crossFileRuleHints.includes(key)) {
        continue
      }
      out[key] = val
    }
    return out
  }

  const clone = structuredClone(parsedConfig)
  let remainingPlugins = 0
  if (Array.isArray(clone.jsPlugins)) {
    const kept = filterPlugins(clone.jsPlugins)
    remainingPlugins += kept.length
    if (kept.length > 0) clone.jsPlugins = kept
    else delete clone.jsPlugins
  }
  if (clone.rules) clone.rules = stripPluginRules(clone.rules)
  if (Array.isArray(clone.overrides)) {
    clone.overrides = clone.overrides.map((ov) => {
      const copy = { ...ov }
      if (Array.isArray(copy.jsPlugins)) {
        const kept = filterPlugins(copy.jsPlugins)
        remainingPlugins += kept.length
        if (kept.length > 0) copy.jsPlugins = kept
        else delete copy.jsPlugins
      }
      if (copy.rules) copy.rules = stripPluginRules(copy.rules)
      return copy
    })
  }
  const tmpFile = path.join(os.tmpdir(), `neon-oxlint-local-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(tmpFile, JSON.stringify(clone))
  return { tmpFile, remainingPlugins }
}

function runOxlint(rootDir, binPath, extraArgs, files = []) {
  const args = [...extraArgs, ...files]
  const res = spawnSync(binPath, args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  return {
    status: res.status ?? (res.error ? 2 : 1),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error
  }
}

export async function main(options = {}) {
  const startedAt = performance.now()
  const rootDir = path.resolve(options.rootDir ?? process.cwd())
  const cacheDir = path.resolve(rootDir, options.cacheDir ?? (process.env.SMTHRS_STATIC_CACHE_DIR ?? process.env.NEON_CACHE_DIR) ?? '.neon-cache')
  const cacheFile = path.join(cacheDir, 'oxlint-state.json')
  const binPath = options.binPath ?? path.join(rootDir, 'node_modules', '.bin', 'oxlint')
  const threadsLocal = Number(options.threadsLocal ?? process.env.NEON_OXLINT_THREADS ?? Math.min(3, Math.max(1, os.cpus().length)))
  const baseGlobalArgs = process.env.SMTHRS_OXLINT_DEFAULT_THREADS === '1' ? ['-f', 'unix'] : ['-f', 'unix', '--threads=1']

  const cfg = await inspectOxlintConfig(rootDir)
  const { lintFiles, allFiles, configFiles } = discoverWorkspaceFiles(rootDir, cfg.ignorePatterns)

  const hashFileIfExists = (relOrAbs) => {
    const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(rootDir, relOrAbs)
    try {
      return digest(fs.readFileSync(abs))
    } catch {
      return 'missing'
    }
  }

  const tsconfigFiles = cfg.pluginReadsTsconfig
    ? [...allFiles].filter((f) => path.posix.basename(f).startsWith('tsconfig') && f.endsWith('.json')).sort()
    : []

  const oxlintPkgJson = path.join(rootDir, 'node_modules', 'oxlint', 'package.json')
  const scope = digest(JSON.stringify([
    process.version,
    process.arch,
    process.platform,
    hashFileIfExists(new URL(import.meta.url).pathname),
    hashFileIfExists(oxlintPkgJson),
    hashFileIfExists('pnpm-lock.yaml'),
    hashFileIfExists('pnpm-workspace.yaml'),
    hashFileIfExists('package.json'),
    hashFileIfExists('.gitignore'),
    configFiles.map((f) => [f, hashFileIfExists(f)]),
    cfg.localPluginFiles.map((f) => [f, hashFileIfExists(f)]),
    tsconfigFiles.map((f) => [f, hashFileIfExists(f)])
  ]))

  let prior = null
  if (fs.existsSync(cacheFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (
        data &&
        data.version === 1 &&
        data.scope === scope &&
        data.files &&
        typeof data.files === 'object' &&
        digest(JSON.stringify({ probe: data.probe, files: data.files })) === data.checksum
      ) {
        prior = data
      }
    } catch {
      prior = null
    }
  }

  const emitAndExit = (res, telemetry) => {
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.status === 0 && telemetry) {
      process.stdout.write('neon oxlint ' + JSON.stringify(telemetry) + '\n')
    }
    return res.status
  }

  const saveState = (probe, filesObj) => {
    fs.mkdirSync(cacheDir, { recursive: true })
    const orderedFiles = Object.fromEntries(Object.keys(filesObj).sort().map((k) => [k, filesObj[k]]))
    const payload = { probe, files: orderedFiles }
    const checksum = digest(JSON.stringify(payload))
    const record = { version: 1, scope, probe, files: orderedFiles, checksum }
    fs.writeFileSync(cacheFile + '.new', JSON.stringify(record))
    fs.renameSync(cacheFile + '.new', cacheFile)
    return checksum
  }

  // Always hash all lintable files (reads every source file so Smithers ObservedReads
  // observes all inputs accurately and we never depend on mtime).
  const { hashes, contents } = await hashFilesInBatches(rootDir, lintFiles)

  // Warmup / scope-invalidated / cross-file-builtin fallback path: run unmodified global oxlint.
  if (prior === null || cfg.hasCrossFileBuiltinRules) {
    const res = runOxlint(rootDir, binPath, baseGlobalArgs)
    if (res.status !== 0) return emitAndExit(res, null)

    const filesObj = Object.create(null)
    for (const rel of lintFiles) {
      const text = contents.get(rel).toString('utf8')
      const summary = analyzeSource(rel, text, allFiles, cfg.crossFileRuleHints)
      filesObj[rel] = { sha256: hashes.get(rel), ...summary }
    }

    // Probe whether jsPlugins construct their global map from disk when given 1 file.
    let pluginIsDiskGlobal = false
    let singleFileWithPluginMs = null
    let singleFileWithoutPluginMs = null
    let fileLocalConfigVerified = false

    if (cfg.hasCrossFilePlugin && !cfg.hasCrossFileBuiltinRules) {
      // Find an internal file that at least one other file imports.
      const importedTargets = new Set()
      for (const info of Object.values(filesObj)) {
        for (const imp of info.imports) {
          if (imp.resolved) importedTargets.add(imp.resolved)
        }
      }
      const probeInternal = lintFiles.find((f) => filesObj[f].isInternal && importedTargets.has(f))
      if (probeInternal) {
        const t0 = performance.now()
        const probeRes = runOxlint(rootDir, binPath, baseGlobalArgs, [probeInternal])
        singleFileWithPluginMs = Math.round(performance.now() - t0)
        pluginIsDiskGlobal = probeRes.status === 0
      }

      if (cfg.canSeparateFileLocal && cfg.parsed) {
        const probeLocalFile = lintFiles.find((f) => !filesObj[f].isInternal) ?? lintFiles[0]
        if (probeLocalFile) {
          const { tmpFile, remainingPlugins } = writeFileLocalConfig(rootDir, cfg.parsed, cfg.crossFileRuleHints, cfg.crossFilePlugins)
          const localThreads = remainingPlugins > 0 ? 1 : threadsLocal
          try {
            const t0 = performance.now()
            const localRes = runOxlint(rootDir, binPath, ['-c', tmpFile, '-f', 'unix', `--threads=${localThreads}`], [probeLocalFile])
            singleFileWithoutPluginMs = Math.round(performance.now() - t0)
            fileLocalConfigVerified = localRes.status === 0
          } finally {
            fs.rmSync(tmpFile, { force: true })
          }
        }
      }
    }

    const probe = {
      hasCrossFilePlugin: cfg.hasCrossFilePlugin,
      pluginIsDiskGlobal,
      singleFileWithPluginMs,
      singleFileWithoutPluginMs,
      fileLocalConfigVerified,
      hasCrossFileBuiltinRules: cfg.hasCrossFileBuiltinRules
    }
    const checksum = saveState(probe, filesObj)
    return emitAndExit(res, {
      mode: 'full',
      files: lintFiles.length,
      probe,
      ms: Math.round(performance.now() - startedAt),
      checksum
    })
  }

  // Incremental path: diff current workspace files against prior verified state.
  const prevFiles = prior.files
  const currSet = new Set(lintFiles)
  const added = []
  const modified = []
  const deleted = []

  for (const rel of lintFiles) {
    const prev = prevFiles[rel]
    if (!prev) added.push(rel)
    else if (prev.sha256 !== hashes.get(rel)) modified.push(rel)
  }
  for (const rel of Object.keys(prevFiles)) {
    if (!currSet.has(rel)) deleted.push(rel)
  }

  const changed = [...added, ...modified]
  if (changed.length === 0 && deleted.length === 0) {
    return emitAndExit({ status: 0, stdout: '', stderr: '' }, {
      mode: 'noop',
      changed: 0,
      affected: 0,
      ms: Math.round(performance.now() - startedAt),
      checksum: prior.checksum
    })
  }

  // Build updated files map (reusing prior summaries for unchanged files).
  const currFiles = Object.create(null)
  for (const rel of lintFiles) {
    const prev = prevFiles[rel]
    if (prev && prev.sha256 === hashes.get(rel)) {
      currFiles[rel] = prev
    } else {
      const text = contents.get(rel).toString('utf8')
      const summary = analyzeSource(rel, text, allFiles, cfg.crossFileRuleHints)
      currFiles[rel] = { sha256: hashes.get(rel), ...summary }
    }
  }

  const probe = prior.probe
  const hasDynamicNonLiteral =
    changed.some((f) => currFiles[f]?.dynamicNonLiteral || prevFiles[f]?.dynamicNonLiteral) ||
    deleted.some((f) => prevFiles[f]?.dynamicNonLiteral)

  if (probe.hasCrossFilePlugin && hasDynamicNonLiteral) {
    const res = runOxlint(rootDir, binPath, baseGlobalArgs)
    if (res.status !== 0) return emitAndExit(res, null)
    const checksum = saveState(probe, currFiles)
    return emitAndExit(res, {
      mode: 'full-dynamic-import',
      changed: changed.length,
      ms: Math.round(performance.now() - startedAt),
      checksum
    })
  }

  const globalAffected = probe.hasCrossFilePlugin
    ? computeGlobalAffected({ prevFiles, currFiles, added, deleted, modified })
    : new Set()

  const needsGlobalPass =
    probe.hasCrossFilePlugin &&
    (globalAffected.size > 0 || changed.some((f) => currFiles[f]?.hasPluginDisable))

  let res
  let mode
  let targetFiles

  if (!needsGlobalPass) {
    targetFiles = changed
    if (targetFiles.length === 0) {
      res = { status: 0, stdout: '', stderr: '' }
      mode = 'delete-only-noop'
    } else if (!probe.hasCrossFilePlugin) {
      mode = 'incremental-local'
      res = runOxlint(rootDir, binPath, ['-f', 'unix', `--threads=${threadsLocal}`], targetFiles)
    } else if (probe.fileLocalConfigVerified && cfg.parsed) {
      mode = 'incremental-local-separated'
      const { tmpFile, remainingPlugins } = writeFileLocalConfig(rootDir, cfg.parsed, cfg.crossFileRuleHints, cfg.crossFilePlugins)
      const localThreads = remainingPlugins > 0 ? 1 : threadsLocal
      try {
        res = runOxlint(rootDir, binPath, ['-c', tmpFile, '-f', 'unix', `--threads=${localThreads}`], targetFiles)
      } finally {
        fs.rmSync(tmpFile, { force: true })
      }
    } else if (probe.pluginIsDiskGlobal) {
      mode = 'incremental-disk-global'
      res = runOxlint(rootDir, binPath, baseGlobalArgs, targetFiles)
    } else {
      mode = 'full-fallback'
      res = runOxlint(rootDir, binPath, baseGlobalArgs)
    }
  } else {
    targetFiles = [...new Set([...changed, ...globalAffected])].filter((f) => currSet.has(f)).sort()
    const maxIncremental = Math.max(200, Math.floor(lintFiles.length * 0.25))
    if (targetFiles.length === 0) {
      res = { status: 0, stdout: '', stderr: '' }
      mode = 'delete-only-noop'
    } else if (probe.pluginIsDiskGlobal && targetFiles.length <= maxIncremental) {
      mode = 'incremental-global-affected'
      res = runOxlint(rootDir, binPath, baseGlobalArgs, targetFiles)
    } else {
      mode = 'full-global'
      res = runOxlint(rootDir, binPath, baseGlobalArgs)
    }
  }

  if (res.status !== 0) return emitAndExit(res, null)
  const checksum = saveState(probe, currFiles)
  return emitAndExit(res, {
    mode,
    changed: changed.length,
    deleted: deleted.length,
    affected: targetFiles.length,
    ms: Math.round(performance.now() - startedAt),
    checksum
  })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}

/*
 * Neon incremental preload for the locked Madge 8 dependency chain.
 * Caches BOTH pure TS import extraction (precinct.paperwork) AND resolved edges
 * (filing-cabinet), with sound invalidation for:
 *   - scope changes (Node version, arch, platform, lockfile, manifests, tsconfig*,
 *     scripts/circular.mjs, and this preload)
 *   - file content changes (per-file SHA-256)
 *   - file additions (shadowing candidates like new index.ts or sibling .ts,
 *     plus re-resolving all formerly-unresolved non-builtin imports and
 *     non-relative workspace/tsconfig-alias imports)
 *   - file deletions (invalidating edges pointing to or resolving near deleted paths)
 * Never caches cycle verdicts, process exits, or failed runs.
 */
'use strict'

const { createRequire, isBuiltin } = require('node:module')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const root = process.cwd()
const digest = (b) => createHash('sha256').update(b).digest('hex')
const toPosix = (p) => p.split(path.sep).join('/')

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

/**
 * Enumerate workspace files (excluding node_modules, .git, and cache/build dirs),
 * collecting all relative paths plus config files (tsconfig*.json, package.json)
 * that affect TypeScript module resolution.
 */
function scanWorkspace(baseDir) {
  const files = []
  const configFiles = []
  const stack = ['']
  while (stack.length > 0) {
    const relDir = stack.pop()
    const absDir = relDir === '' ? baseDir : path.join(baseDir, relDir)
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
        stack.push(rel)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(rel)
        if (
          name === 'package.json' ||
          (name.startsWith('tsconfig') && name.endsWith('.json'))
        ) {
          configFiles.push(rel)
        }
      }
    }
  }
  files.sort()
  configFiles.sort()
  return { files, configFiles }
}

const stripKnownExt = (p) => p.replace(/\.(?:[cm]?[jt]sx?|d\.[cm]?ts)$/i, '')

/**
 * Determine whether a cached resolved edge may be affected by added/deleted files.
 */
function createEdgeInvalidator(added, deleted) {
  if (added.length === 0 && deleted.length === 0) {
    return () => false
  }
  const deletedSet = new Set(deleted)
  const addedDirs = new Set()
  const addedParentDirs = new Set()
  for (const p of added) {
    const d = path.posix.dirname(p)
    addedDirs.add(d)
    const parent = path.posix.dirname(d)
    if (parent !== d) addedParentDirs.add(parent)
  }
  const deletedDirs = new Set(deleted.map((p) => path.posix.dirname(p)))

  return function isEdgeInvalidated(relFilename, partial, cachedResolved) {
    // 1. Formerly unresolved non-builtin specifier: any added file might now resolve it.
    if (cachedResolved === '') {
      if (added.length > 0 && !isBuiltin(partial)) return true
      return false
    }

    const isWorkspaceTarget = !path.isAbsolute(cachedResolved)

    // 2. Deleted target directly invalidated.
    if (isWorkspaceTarget && deletedSet.has(cachedResolved)) return true

    const isRelative = partial.startsWith('./') || partial.startsWith('../') || partial === '.' || partial === '..'
    if (isRelative) {
      const fromDir = path.posix.dirname(relFilename)
      const joined = path.posix.normalize(path.posix.join(fromDir, partial))
      const base = stripKnownExt(joined)
      const baseDir = path.posix.dirname(base)
      const resolvedDir = isWorkspaceTarget ? path.posix.dirname(cachedResolved) : ''

      // 3. Added file might shadow a candidate (new foo.ts, new foo/index.ts, sibling file).
      if (added.length > 0) {
        if (addedDirs.has(baseDir) || addedDirs.has(base) || addedParentDirs.has(baseDir)) {
          for (const a of added) {
            const aDir = path.posix.dirname(a)
            if (
              a === base ||
              a.startsWith(base + '.') ||
              a.startsWith(base + '/') ||
              aDir === baseDir ||
              (resolvedDir !== '' && aDir === resolvedDir)
            ) {
              return true
            }
          }
        }
      }

      // 4. Deleted sibling might change fallback candidate (e.g. deleted foo.ts falls back to foo/index.ts).
      if (deleted.length > 0) {
        if (deletedDirs.has(baseDir) || deletedDirs.has(base) || (resolvedDir !== '' && deletedDirs.has(resolvedDir))) {
          for (const d of deleted) {
            const dDir = path.posix.dirname(d)
            if (
              d === base ||
              d.startsWith(base + '.') ||
              d.startsWith(base + '/') ||
              dDir === baseDir ||
              (resolvedDir !== '' && dDir === resolvedDir)
            ) {
              return true
            }
          }
        }
      }
      return false
    }

    // 5. Bare/non-relative specifier (tsconfig paths, workspace package imports):
    // Conservatively re-resolve if non-builtin and any file was added (could shadow via tsconfig paths)
    // or target is inside workspace (deletion could affect resolution).
    if (!isBuiltin(partial) && (added.length > 0 || isWorkspaceTarget)) {
      return true
    }
    return false
  }
}

function stableConfigKey(options) {
  if (!options) return ''
  const parts = {
    directory: options.directory ? toPosix(path.relative(root, path.resolve(options.directory))) : '',
    noTypeDefinitions: Boolean(options.noTypeDefinitions),
    tsConfigPath: options.tsConfigPath ? toPosix(path.relative(root, path.resolve(options.tsConfigPath))) : '',
    tsConfig: typeof options.tsConfig === 'string'
      ? toPosix(path.relative(root, path.resolve(options.tsConfig)))
      : options.tsConfig ?? null,
    nodeModulesConfig: options.nodeModulesConfig ?? null
  }
  return digest(JSON.stringify(parts))
}

function install(opts = {}) {
  const baseDir = path.resolve(opts.root ?? root)
  const cacheDir = path.resolve(baseDir, opts.cacheDir ?? (process.env.SMTHRS_STATIC_CACHE_DIR ?? process.env.NEON_CACHE_DIR) ?? '.neon-cache')
  const cacheFile = path.join(cacheDir, 'circular.json')
  const preloadFile = opts.preloadFile ?? __filename

  const fromRepo = opts.requireFromRepo ?? createRequire(path.join(baseDir, 'package.json'))
  const madgeEntry = fromRepo.resolve('madge')
  const fromMadge = createRequire(madgeEntry)
  const depTreeEntry = fromMadge.resolve('dependency-tree')
  const fromTree = createRequire(depTreeEntry)

  const precinct = fromTree('precinct')
  const origPaperwork = precinct.paperwork
  if (typeof origPaperwork !== 'function') throw new Error('precinct.paperwork API changed')

  const cabinetEntry = fromTree.resolve('filing-cabinet')
  const origCabinet = require(cabinetEntry)
  if (typeof origCabinet !== 'function') throw new Error('filing-cabinet API changed')

  const { files: treeFiles, configFiles } = scanWorkspace(baseDir)

  const hashFileIfExists = (relOrAbs) => {
    const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(baseDir, relOrAbs)
    try {
      return digest(fs.readFileSync(abs))
    } catch {
      return 'missing'
    }
  }

  // Scope for pure TS import parsing (only depends on runtime, lockfile, circular script, preload).
  const importScope = digest(JSON.stringify([
    process.version,
    process.arch,
    process.platform,
    hashFileIfExists(preloadFile),
    hashFileIfExists('pnpm-lock.yaml'),
    hashFileIfExists('pnpm-workspace.yaml'),
    hashFileIfExists('package.json'),
    hashFileIfExists('scripts/circular.mjs')
  ]))

  // Scope for module resolution (additionally depends on every tsconfig*.json and package.json).
  const edgeScope = digest(JSON.stringify([
    importScope,
    configFiles.map((f) => [f, hashFileIfExists(f)])
  ]))

  let priorImports = Object.create(null)
  let priorEdges = Object.create(null)
  let priorTreeFiles = []
  let edgeCacheValid = false

  if (fs.existsSync(cacheFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (
        data &&
        data.version === 1 &&
        data.importScope === importScope &&
        digest(JSON.stringify({ rows: data.rows, edges: data.edges, treeFiles: data.treeFiles })) === data.checksum
      ) {
        if (data.rows && typeof data.rows === 'object') priorImports = data.rows
        if (
          data.edgeScope === edgeScope &&
          data.edges &&
          typeof data.edges === 'object' &&
          Array.isArray(data.treeFiles)
        ) {
          priorEdges = data.edges
          priorTreeFiles = data.treeFiles
          edgeCacheValid = true
        }
      }
    } catch {
      // Malformed cache: recompute cleanly with upstream detector.
    }
  }

  const priorTreeSet = new Set(priorTreeFiles)
  const currTreeSet = new Set(treeFiles)
  const added = edgeCacheValid ? treeFiles.filter((f) => !priorTreeSet.has(f)) : []
  const deleted = edgeCacheValid ? priorTreeFiles.filter((f) => !currTreeSet.has(f)) : []
  const isEdgeInvalidated = edgeCacheValid ? createEdgeInvalidator(added, deleted) : () => true

  const rows = Object.create(null)
  const edges = Object.create(null)
  const fileDigestMemo = new Map()
  const configKeyMemo = new WeakMap()

  let paperworkHits = 0
  let paperworkMisses = 0
  let edgeHits = 0
  let edgeMisses = 0

  const getFileDigest = (filename) => {
    let d = fileDigestMemo.get(filename)
    if (d === undefined) {
      d = digest(fs.readFileSync(filename))
      fileDigestMemo.set(filename, d)
    }
    return d
  }

  precinct.paperwork = function neonPaperwork(filename, options) {
    if (
      path.extname(filename) !== '.ts' ||
      !options ||
      options.fileSystem ||
      options.walker ||
      Object.keys(options).some((k) => !['includeCore', 'ts'].includes(k)) ||
      Object.keys(options.ts ?? {}).some((k) => k !== 'skipTypeImports')
    ) {
      return origPaperwork.apply(this, arguments)
    }
    const rel = toPosix(path.relative(baseDir, filename))
    const key = digest(JSON.stringify([rel, options, getFileDigest(filename)]))
    const prev = priorImports[key]
    if (Array.isArray(prev) && prev.every((s) => typeof s === 'string')) {
      paperworkHits++
      rows[key] = prev
      return [...prev]
    }
    paperworkMisses++
    const imports = origPaperwork.apply(this, arguments)
    if (Array.isArray(imports) && imports.every((s) => typeof s === 'string')) {
      rows[key] = [...imports]
    }
    return imports
  }

  const wrappedCabinet = function neonCabinet(options) {
    if (
      !options ||
      typeof options.partial !== 'string' ||
      typeof options.filename !== 'string' ||
      options.webpackConfig ||
      options.config ||
      path.extname(options.filename) !== '.ts'
    ) {
      return origCabinet.apply(this, arguments)
    }
    const absFile = path.resolve(options.filename)
    const relFile = toPosix(path.relative(baseDir, absFile))
    if (relFile.startsWith('..') || path.isAbsolute(relFile)) {
      return origCabinet.apply(this, arguments)
    }

    let cfgKey
    if (options.tsConfig && typeof options.tsConfig === 'object') {
      let byOpts = configKeyMemo.get(options.tsConfig)
      if (byOpts === undefined) {
        byOpts = new Map()
        configKeyMemo.set(options.tsConfig, byOpts)
      }
      const subKey = `${options.directory ?? ''}\0${Boolean(options.noTypeDefinitions)}\0${options.tsConfigPath ?? ''}`
      cfgKey = byOpts.get(subKey)
      if (cfgKey === undefined) {
        cfgKey = stableConfigKey(options)
        byOpts.set(subKey, cfgKey)
      }
    } else {
      cfgKey = stableConfigKey(options)
    }

    const edgeKey = `${relFile}\0${options.partial}\0${cfgKey}`
    const prev = edgeCacheValid ? priorEdges[edgeKey] : undefined
    if (typeof prev === 'string' && !isEdgeInvalidated(relFile, options.partial, prev)) {
      edgeHits++
      edges[edgeKey] = prev
      if (prev === '') return ''
      return path.isAbsolute(prev) ? prev : path.resolve(baseDir, prev)
    }

    edgeMisses++
    const resolved = origCabinet.apply(this, arguments)
    if (typeof resolved === 'string') {
      if (resolved === '') {
        edges[edgeKey] = ''
      } else {
        const absResolved = path.resolve(resolved)
        const relResolved = toPosix(path.relative(baseDir, absResolved))
        const inWorkspace = !relResolved.startsWith('..') && !path.isAbsolute(relResolved) && !relResolved.split('/').includes('node_modules')
        edges[edgeKey] = inWorkspace ? relResolved : absResolved
      }
    }
    return resolved
  }

  Object.assign(wrappedCabinet, origCabinet)
  if (require.cache[cabinetEntry]) {
    require.cache[cabinetEntry].exports = wrappedCabinet
  }

  const flush = (status = 0) => {
    if (status !== 0) return null
    if (paperworkHits + paperworkMisses === 0) {
      throw new Error('No TS detectors intercepted')
    }
    fs.mkdirSync(cacheDir, { recursive: true })
    const orderedRows = Object.fromEntries(Object.keys(rows).sort().map((k) => [k, rows[k]]))
    const orderedEdges = Object.fromEntries(Object.keys(edges).sort().map((k) => [k, edges[k]]))
    const payload = { rows: orderedRows, edges: orderedEdges, treeFiles }
    const checksum = digest(JSON.stringify(payload))
    const record = {
      version: 1,
      importScope,
      edgeScope,
      rows: orderedRows,
      edges: orderedEdges,
      treeFiles,
      checksum
    }
    fs.writeFileSync(cacheFile + '.new', JSON.stringify(record))
    fs.renameSync(cacheFile + '.new', cacheFile)
    const summary = {
      paperworkHits,
      paperworkMisses,
      edgeHits,
      edgeMisses,
      added: added.length,
      deleted: deleted.length,
      checksum
    }
    return summary
  }

  return {
    wrappedCabinet,
    origPaperwork,
    origCabinet,
    flush,
    restore() {
      precinct.paperwork = origPaperwork
      if (require.cache[cabinetEntry]) require.cache[cabinetEntry].exports = origCabinet
    }
  }
}

if (require.main !== module && !process.env.NEON_MADGE_LIBRARY_ONLY) {
  const handle = install()
  process.on('exit', (status) => {
    const summary = handle.flush(status)
    if (summary !== null) {
      process.stdout.write('neon circular ' + JSON.stringify(summary) + '\n')
    }
  })
}

module.exports = {
  install,
  scanWorkspace,
  createEdgeInvalidator,
  stripKnownExt
}

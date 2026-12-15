/**
 * Project-scoped Vitest Evidence Reporter for Smithers CI.
 *
 * Captures exact runner-defined `(projectName, unitPath)` identity and full
 * per-test-case outcomes directly from Vitest's own module/task runtime:
 *   - Produces case outcome digests and 7-tuple `SMITHERS_CASES_V1` rows
 *     bit-for-bit identical to `oracle/case-reporter.mjs` & `oracle/audit.py`.
 *   - Distinguishes genuine `passed` from `expectedFail` (`it.fails` / `test.fails`),
 *     `failed`, `skipped`, and `todo` (matching Vitest 5's own summary accounting).
 *   - Preserves exact duplicate test-name multiplicity (never collapses via Set).
 *   - Never merges test cases across distinct Vitest projects.
 *   - Atomic JSON output to `$SMTHRS_VITEST_EVIDENCE_OUT`.
 */

import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

export const EVIDENCE_REPORTER_SCHEMA = "smthrs-vitest-evidence/1"

const sha256 = (data) => createHash("sha256").update(data).digest("hex")
const shaJson = (value) => sha256(JSON.stringify(value))
const toPosix = (p) => String(p).split(path.sep).join("/")

const writeFileAtomic = (absPath, content) => {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  const tmp = `${absPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  fs.writeFileSync(tmp, content, "utf8")
  fs.renameSync(tmp, absPath)
}

const normalizeRepoRel = (filePath, realRoot, normRoot) => {
  let realSuite
  try {
    realSuite = fs.realpathSync(filePath)
  } catch {
    realSuite = path.resolve(filePath)
  }
  const absNorm = toPosix(realSuite)
  if (absNorm.startsWith(`${normRoot}/`)) {
    return absNorm.slice(normRoot.length + 1)
  }
  return toPosix(path.relative(realRoot, realSuite))
}

const isValidUnitPath = (unitPath) =>
  typeof unitPath === "string" &&
  unitPath.length > 0 &&
  !path.isAbsolute(unitPath) &&
  !unitPath.startsWith("/") &&
  !unitPath.split("/").includes("..")

const collectCasesFromTaskTree = (tasks, ancestors, out) => {
  if (!Array.isArray(tasks)) return
  for (const task of tasks) {
    if (!task || typeof task !== "object") continue
    const name = String(task.name ?? "")
    const nextAncestors = [...ancestors, name]
    if (task.type === "suite" && Array.isArray(task.tasks)) {
      collectCasesFromTaskTree(task.tasks, nextAncestors, out)
      continue
    }
    if (task.type === "test" || task.type === "custom") {
      out.push({
        suitePath: nextAncestors,
        fullName: nextAncestors.filter(Boolean).join(" "),
        state: task.result?.state,
        fails: task.fails === true,
        mode: String(task.mode ?? "run"),
        validSuitePath: nextAncestors.every((x) => typeof x === "string")
      })
    }
  }
}

const classifyCase = ({ suitePath, fullName, state, fails, mode, validSuitePath }) => {
  const isFails = fails === true
  if (state === "skipped" || state === "skip") {
    if (mode === "todo") {
      return { suitePath, fullName, mode, fails: isFails, status: "todo", oracleStatus: "todo", expectedFail: false, validSuitePath }
    }
    return { suitePath, fullName, mode, fails: isFails, status: "skipped", oracleStatus: "skipped", expectedFail: false, validSuitePath }
  }
  if (state === "passed" || state === "pass") {
    if (isFails) {
      return { suitePath, fullName, mode, fails: true, status: "expectedFail", oracleStatus: "expected failure", expectedFail: true, validSuitePath }
    }
    return { suitePath, fullName, mode, fails: false, status: "passed", oracleStatus: "passed", expectedFail: false, validSuitePath }
  }
  if (mode === "todo" || state === "todo") {
    return { suitePath, fullName, mode, fails: isFails, status: "todo", oracleStatus: "todo", expectedFail: false, validSuitePath }
  }
  return { suitePath, fullName, mode, fails: isFails, status: "failed", oracleStatus: "failed", expectedFail: false, validSuitePath }
}

const summarizeCases = (rawCases) => {
  let passed = 0
  let failed = 0
  let skipped = 0
  let todo = 0
  let expectedFail = 0
  let allSuitePathsValid = true
  const names = []
  const tuples = []
  const oracleCaseHashes = []

  for (const raw of rawCases) {
    const c = classifyCase(raw)
    if (!c.validSuitePath) allSuitePathsValid = false
    names.push(c.fullName)
    tuples.push(JSON.stringify([c.fullName, c.status, c.expectedFail]))
    oracleCaseHashes.push(shaJson([c.suitePath, c.mode, c.fails === true, c.oracleStatus]))
    if (c.status === "passed") passed++
    else if (c.status === "expectedFail") expectedFail++
    else if (c.status === "failed") failed++
    else if (c.status === "todo") todo++
    else skipped++
  }

  names.sort()
  tuples.sort()
  oracleCaseHashes.sort()
  const caseOutcomeDigest = shaJson(oracleCaseHashes)

  return {
    passed,
    failed,
    skipped,
    todo,
    expectedFail,
    listedTests: rawCases.length,
    allSuitePathsValid,
    testNamesDigest: sha256(names.join("\n")),
    caseMultiplicityDigest: sha256(tuples.join("\n")),
    caseOutcomeDigest
  }
}

export default class VitestEvidenceReporter {
  constructor(options = {}) {
    this._options = options ?? {}
    this._written = false
    this._outPath = options?.outputFile || process.env.SMTHRS_VITEST_EVIDENCE_OUT || ""
    this._repoRoot = options?.repoRoot || process.env.SMTHRS_VITEST_EVIDENCE_REPO_ROOT || process.cwd()
    this._stage = options?.stage || process.env.SMTHRS_VITEST_EVIDENCE_STAGE || ""
    this._emitStdout = options?.emitStdout !== false && process.env.SMTHRS_VITEST_EVIDENCE_STDOUT !== "0"
  }

  _finish(payload) {
    if (this._written) return
    this._written = true
    if (this._outPath) {
      writeFileAtomic(this._outPath, JSON.stringify(payload, null, 2) + "\n")
    }
    if (this._emitStdout && payload.success) {
      for (const mod of payload.modules) {
        if (Array.isArray(mod.caseRow) && mod.caseRow.length === 7) {
          console.log("SMITHERS_CASES_V1=" + JSON.stringify(mod.caseRow))
        }
      }
    }
  }

  onTestRunEnd(testModules = [], unhandledErrors = [], reason = "passed") {
    if (this._written) return
    let realRoot
    try {
      realRoot = fs.realpathSync(this._repoRoot)
    } catch {
      realRoot = path.resolve(this._repoRoot)
    }
    const normRoot = toPosix(realRoot).replace(/\/+$/, "")

    const modules = []
    const seenKeys = new Set()
    const duplicateProjectUnits = []
    const unhandledErrorCount = Array.isArray(unhandledErrors) ? unhandledErrors.length : 0

    for (const mod of testModules) {
      if (!mod) continue
      const rawProject = mod.project?.name ?? mod.task?.file?.projectName ?? mod.task?.projectName ?? ""
      const validProject = typeof rawProject === "string"
      const projectName = validProject ? rawProject : String(rawProject)
      const moduleId = String(mod.moduleId ?? mod.task?.filepath ?? "")
      if (!moduleId) continue
      const unitPath = normalizeRepoRel(moduleId, realRoot, normRoot)
      const validPath = isValidUnitPath(unitPath)
      const projectUnitKey = `${projectName}::${unitPath}`
      if (seenKeys.has(projectUnitKey)) {
        duplicateProjectUnits.push(projectUnitKey)
      } else {
        seenKeys.add(projectUnitKey)
      }

      const rawCases = []
      if (mod.children && typeof mod.children.allTests === "function") {
        for (const testCase of mod.children.allTests()) {
          const res = typeof testCase.result === "function" ? testCase.result() : testCase.task?.result
          const opts = testCase.options ?? {}
          const suitePath = [testCase.name]
          let suite = testCase.parent
          while (suite && suite.type === "suite") {
            suitePath.unshift(suite.name)
            suite = suite.parent
          }
          const validSuitePath = suite === mod && suitePath.every((x) => typeof x === "string")
          const fullName = String(testCase.fullName ?? suitePath.join(" "))
          rawCases.push({
            suitePath,
            fullName,
            state: res?.state,
            fails: Boolean(opts.fails ?? testCase.task?.fails) === true,
            mode: String(opts.mode ?? testCase.task?.mode ?? "run"),
            validSuitePath
          })
        }
      } else if (Array.isArray(mod.task?.tasks)) {
        collectCasesFromTaskTree(mod.task.tasks, [], rawCases)
      }

      const stats = summarizeCases(rawCases)
      const modState = typeof mod.state === "function" ? String(mod.state()) : String(mod.task?.result?.state ?? "passed")
      const modErrors = typeof mod.errors === "function" ? mod.errors() : (mod.task?.result?.errors ?? [])
      const modErrorCount = Array.isArray(modErrors) ? modErrors.length : 0
      const diag = typeof mod.diagnostic === "function" ? mod.diagnostic() : null
      const durationMs = Math.max(
        0,
        Math.round(
          typeof diag?.duration === "number"
            ? diag.duration
            : typeof mod.task?.result?.duration === "number"
              ? mod.task.result.duration
              : 0
        )
      )

      const moduleStateOk =
        modState === "passed" || modState === "pass" || modState === "skipped" || modState === "skip" || modState === "pending" || modState === "todo"
      const ok =
        reason === "passed" &&
        unhandledErrorCount === 0 &&
        validProject &&
        validPath &&
        stats.allSuitePathsValid &&
        moduleStateOk &&
        modErrorCount === 0 &&
        stats.failed === 0

      const caseRow = [
        projectName,
        unitPath,
        stats.listedTests,
        stats.expectedFail,
        stats.skipped,
        stats.todo,
        stats.caseOutcomeDigest
      ]

      const { allSuitePathsValid: _omit, ...publicStats } = stats
      modules.push({
        projectName,
        unitPath,
        moduleState: modState,
        errorCount: modErrorCount,
        ok,
        caseRow,
        stats: {
          ...publicStats,
          caseRow,
          durationMs
        }
      })
    }

    const success =
      reason === "passed" &&
      unhandledErrorCount === 0 &&
      duplicateProjectUnits.length === 0 &&
      modules.every((m) => m.ok)

    this._finish({
      schema: EVIDENCE_REPORTER_SCHEMA,
      api: "onTestRunEnd",
      stage: this._stage,
      reason: String(reason ?? ""),
      success,
      unhandledErrorCount,
      duplicateProjectUnits,
      modules
    })
  }

  onFinished(files = [], errors = []) {
    if (this._written) return
    let realRoot
    try {
      realRoot = fs.realpathSync(this._repoRoot)
    } catch {
      realRoot = path.resolve(this._repoRoot)
    }
    const normRoot = toPosix(realRoot).replace(/\/+$/, "")

    const modules = []
    const seenKeys = new Set()
    const duplicateProjectUnits = []
    const unhandledErrorCount = Array.isArray(errors) ? errors.length : 0

    for (const file of files) {
      if (!file || typeof file.filepath !== "string") continue
      const projectName = String(file.projectName ?? "")
      const unitPath = normalizeRepoRel(file.filepath, realRoot, normRoot)
      const validPath = isValidUnitPath(unitPath)
      const projectUnitKey = `${projectName}::${unitPath}`
      if (seenKeys.has(projectUnitKey)) {
        duplicateProjectUnits.push(projectUnitKey)
      } else {
        seenKeys.add(projectUnitKey)
      }

      const rawCases = []
      collectCasesFromTaskTree(file.tasks ?? [], [], rawCases)
      const stats = summarizeCases(rawCases)
      const modState = String(file.result?.state ?? "pass")
      const modErrorCount = Array.isArray(file.result?.errors) ? file.result.errors.length : 0
      const durationMs = Math.max(0, Math.round(typeof file.result?.duration === "number" ? file.result.duration : 0))
      const moduleStateOk =
        modState === "pass" || modState === "passed" || modState === "skip" || modState === "skipped" || modState === "todo"
      const ok = unhandledErrorCount === 0 && validPath && stats.allSuitePathsValid && moduleStateOk && modErrorCount === 0 && stats.failed === 0

      const caseRow = [
        projectName,
        unitPath,
        stats.listedTests,
        stats.expectedFail,
        stats.skipped,
        stats.todo,
        stats.caseOutcomeDigest
      ]

      const { allSuitePathsValid: _omit, ...publicStats } = stats
      modules.push({
        projectName,
        unitPath,
        moduleState: modState,
        errorCount: modErrorCount,
        ok,
        caseRow,
        stats: {
          ...publicStats,
          caseRow,
          durationMs
        }
      })
    }

    const success =
      unhandledErrorCount === 0 &&
      duplicateProjectUnits.length === 0 &&
      modules.every((m) => m.ok)

    this._finish({
      schema: EVIDENCE_REPORTER_SCHEMA,
      api: "onFinished",
      stage: this._stage,
      reason: success ? "passed" : "failed",
      success,
      unhandledErrorCount,
      duplicateProjectUnits,
      modules
    })
  }
}

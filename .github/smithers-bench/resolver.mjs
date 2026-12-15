// src/Resolver.ts
import * as Compose from "@smthrs/targets/Compose";
import { failureMessage } from "@smthrs/targets/GeneratedFile";
import * as Input from "@smthrs/targets/Input";
import * as SafeFs from "@smthrs/targets/SafeFs";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parse as parseJsonc, printParseErrorCode } from "jsonc-parser";
import * as NodeFs from "node:fs/promises";
import { isBuiltin } from "node:module";
import * as NodePath3 from "node:path";
import { version as typescriptVersion } from "typescript";
import * as ts from "typescript/unstable/ast";

// src/internal/js-extension-siblings.js
var jsExtensionSiblings = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"]
};

// src/internal/ParseModule.ts
import { resolve } from "node:path";
import { API } from "typescript/unstable/sync";
var parseModule = (path, text, open = (options) => new API(options)) => {
  return parseModules([{ path, text }], open)[0];
};
var syntaxExtension = (path) => /\.(tsx|jsx|mts|cts|mjs|cjs|js)$/i.exec(path)?.[1]?.toLowerCase() ?? "ts";
var parseModules = (inputs, open = (options) => new API(options)) => {
  if (inputs.length === 0) return [];
  const directory = resolve(".__smithers_syntax__").replace(/\\/g, "/");
  const config = `${directory}/tsconfig.json`;
  const files = /* @__PURE__ */ new Map();
  const names2 = inputs.map(({ path, text }, index) => {
    const name = `input${index || ""}.${syntaxExtension(path)}`;
    files.set(`${directory}/${name}`, text);
    return name;
  });
  files.set(
    config,
    JSON.stringify({
      files: names2,
      compilerOptions: { noLib: true, noResolve: true, allowJs: true, types: [] }
    })
  );
  const api = open({
    cwd: directory,
    fs: {
      readFile: (name) => files.get(name) ?? null,
      fileExists: (name) => files.has(name),
      directoryExists: (name) => name === directory,
      getAccessibleEntries: () => ({ files: [], directories: [] }),
      realpath: (name) => name
    }
  });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    return names2.map((name, index) => {
      const source = project?.program.getSourceFile(`${directory}/${name}`);
      if (source === void 0) throw new Error(`TypeScript did not return a syntax tree for ${inputs[index].path}`);
      return source;
    });
  } finally {
    api.close();
  }
};

// src/internal/Path.ts
import * as NodePath from "node:path";
var contains = (root, candidate, path = NodePath) => {
  const relative2 = path.relative(root, candidate);
  if (relative2 === "" || relative2 === ".") return true;
  if (path.isAbsolute(relative2)) return false;
  const [first] = relative2.split(path.sep);
  return first !== "..";
};
var containedRelative = (root, candidate) => contains(root, candidate) ? NodePath.relative(root, candidate) : void 0;

// src/internal/Text.ts
import { createHash } from "node:crypto";
import * as NodePath2 from "node:path";
var posix = (value) => value.split(NodePath2.sep).join("/");
var sha256Hex = (content) => typeof content === "string" ? createHash("sha256").update(content, "utf8").digest("hex") : createHash("sha256").update(content).digest("hex");

// src/internal/WorkspaceFiles.ts
var plainWorkspaceFile = ".smithers/WORKSPACE.smithers";
var workspaceFiles = [".smithers/WORKSPACE.ts", plainWorkspaceFile, "WORKSPACE.ts"];
var names = new Set(workspaceFiles.map((file) => file.slice(file.lastIndexOf("/") + 1)));
var workspaceFileNames = [...names];
var isWorkspaceFileName = (name) => names.has(name);

// src/Resolver.ts
var implementationFingerprint = "smthrs-resolver/6";
var maximumClosureFiles = 2e5;
var maximumModuleBytes = 8 * 1024 * 1024;
var dynamicTextLimit = 200;
var scannableExtensions = /* @__PURE__ */ new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe"]);
var probeExtensions = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json"];
var indexNames = ["index.ts", "index.tsx", "index.d.ts", "index.js", "index.jsx"];
var canonicalJson = (value) => JSON.stringify(value, (_key, entry) => {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
  const record = entry;
  const sorted = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key];
  }
  return sorted;
});
var ResolverConfigError = class extends Data.TaggedError("smithers-build/ResolverConfigError") {
  constructor(reason, message) {
    super({ reason, message });
  }
};
var workspaceRelative = (workspaceRoot, absolute, what) => {
  const relative2 = containedRelative(workspaceRoot, absolute);
  if (relative2 === void 0) {
    throw new ResolverConfigError("outside_workspace", `${what} resolves outside the workspace: ${absolute}`);
  }
  return posix(relative2);
};
var readWorkspaceText = async (path, options) => {
  const entry = await SafeFs.resolveFile(path, options);
  if (entry === void 0) throw new Error(`${options.what} does not exist: ${path}`);
  const text = await SafeFs.readText(entry.path, options);
  if (text === void 0) throw new Error(`${options.what} disappeared: ${path}`);
  const digest = await SafeFs.digestEntry(entry, { ...options, maximumBytes: options.limit });
  return { text, digest };
};
var readTsconfigChain = async (workspaceRoot, relativePath, layers, sources, depth, io = SafeFs.defaultIo) => {
  if (depth > 8) {
    throw new ResolverConfigError("extends_too_deep", `tsconfig extends chain exceeds 8 files at ${relativePath}`);
  }
  const absolute = NodePath3.join(workspaceRoot, relativePath);
  let text;
  let digest;
  try {
    const content = await readWorkspaceText(absolute, {
      root: await SafeFs.canonicalRoot(workspaceRoot, io),
      io,
      limit: SafeFs.defaultTextBytes,
      what: "tsconfig"
    });
    text = content.text;
    digest = content.digest;
  } catch (cause) {
    throw new ResolverConfigError("unreadable", `tsconfig could not be read: ${relativePath}: ${failureMessage(cause)}`);
  }
  sources.push({ path: posix(NodePath3.normalize(relativePath)), digest });
  const errors = [];
  const parsed = parseJsonc(text, errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length > 0) {
    throw new ResolverConfigError(
      "invalid",
      `tsconfig is not valid JSONC: ${relativePath}: ${printParseErrorCode(errors[0].error)}`
    );
  }
  if (parsed !== void 0 && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
    throw new ResolverConfigError("invalid", `tsconfig must be a JSONC object: ${relativePath}`);
  }
  const config = parsed ?? {};
  const extendsValue = config["extends"];
  if (extendsValue !== void 0) {
    if (typeof extendsValue !== "string" || !(extendsValue.startsWith("./") || extendsValue.startsWith("../"))) {
      throw new ResolverConfigError(
        "unsupported",
        `tsconfig extends form is not supported by the resolver yet (only a single relative path): ${relativePath}`
      );
    }
    const parentAbsolute = NodePath3.resolve(NodePath3.dirname(absolute), extendsValue);
    const withExtension = NodePath3.extname(parentAbsolute) === "" ? `${parentAbsolute}.json` : parentAbsolute;
    await readTsconfigChain(
      workspaceRoot,
      workspaceRelative(workspaceRoot, withExtension, "tsconfig extends target"),
      layers,
      sources,
      depth + 1,
      io
    );
  }
  const compilerOptions = config["compilerOptions"];
  layers.push({
    directory: NodePath3.dirname(absolute),
    compilerOptions: typeof compilerOptions === "object" && compilerOptions !== null ? compilerOptions : {}
  });
};
var loadResolverConfig = async (options) => {
  const workspaceRoot = NodePath3.resolve(options.workspaceRoot);
  let tsconfigPath = options.tsconfig;
  if (tsconfigPath === void 0) {
    try {
      await NodeFs.access(NodePath3.join(workspaceRoot, "tsconfig.json"));
      tsconfigPath = "tsconfig.json";
    } catch {
      tsconfigPath = void 0;
    }
  }
  const layers = [];
  const sources = [];
  if (tsconfigPath !== void 0) {
    await readTsconfigChain(workspaceRoot, tsconfigPath, layers, sources, 0, options.io);
  }
  let baseUrl;
  let pathsMap;
  for (const layer of layers) {
    const declaredBaseUrl = layer.compilerOptions["baseUrl"];
    if (typeof declaredBaseUrl === "string") {
      baseUrl = workspaceRelative(
        workspaceRoot,
        NodePath3.resolve(layer.directory, declaredBaseUrl),
        "tsconfig baseUrl"
      );
    }
    const declaredPaths = layer.compilerOptions["paths"];
    if (typeof declaredPaths === "object" && declaredPaths !== null && !Array.isArray(declaredPaths)) {
      pathsMap = { directory: layer.directory, map: declaredPaths };
    }
  }
  const paths = [];
  if (pathsMap !== void 0) {
    const pathsBase = baseUrl === void 0 ? workspaceRelative(workspaceRoot, pathsMap.directory, "tsconfig paths directory") : baseUrl;
    for (const pattern of Object.keys(pathsMap.map).sort()) {
      const targets = pathsMap.map[pattern];
      if (!Array.isArray(targets) || targets.some((entry) => typeof entry !== "string")) {
        throw new ResolverConfigError(
          "invalid",
          `tsconfig paths entry ${JSON.stringify(pattern)} must map to an array of strings`
        );
      }
      if ((pattern.match(/\*/g) ?? []).length > 1) {
        throw new ResolverConfigError(
          "invalid",
          `tsconfig paths pattern ${JSON.stringify(pattern)} has more than one *`
        );
      }
      paths.push({
        pattern,
        targets: targets.map((target) => {
          if ((target.match(/\*/g) ?? []).length > 1) {
            throw new ResolverConfigError(
              "invalid",
              `tsconfig paths target ${JSON.stringify(target)} has more than one *`
            );
          }
          const joined = posix(NodePath3.normalize(NodePath3.join(pathsBase, target)));
          if (joined === ".." || joined.startsWith("../")) {
            throw new ResolverConfigError(
              "outside_workspace",
              `tsconfig paths target ${JSON.stringify(target)} escapes the workspace`
            );
          }
          return joined === "." ? "" : joined;
        })
      });
    }
  }
  const configDigest = sha256Hex(canonicalJson({
    fingerprint: implementationFingerprint,
    tsVersion: typescriptVersion,
    sources,
    baseUrl: baseUrl ?? null,
    paths,
    probeExtensions,
    indexNames
  }));
  return { workspaceRoot, configDigest, baseUrl, paths, sources };
};
var boundedText = (node, source) => {
  const text = node.getText(source).replace(/\s+/g, " ");
  return text.length > dynamicTextLimit ? `${text.slice(0, dynamicTextLimit - 3)}...` : text;
};
var isImportMetaUrl = (node) => ts.isPropertyAccessExpression(node) && node.name.text === "url" && ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.expression.name.text === "meta";
var extractSpecifiers = (path, text) => importsOf(parseModule(path, text));
var importsOf = (source) => {
  const found = [];
  const literalText = (expression) => ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) ? expression.text : void 0;
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier === void 0 ? void 0 : literalText(node.moduleSpecifier);
      if (specifier !== void 0) found.push({ specifier, dynamic: false });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression);
      if (specifier !== void 0) found.push({ specifier, dynamic: false, mode: "require" });
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.length === 2 && isImportMetaUrl(node.arguments[1])) {
      const argument = node.arguments[0];
      const specifier = literalText(argument);
      found.push(
        specifier === void 0 ? { specifier: boundedText(argument, source), dynamic: true, mode: "reference" } : { specifier, dynamic: false, mode: "reference" }
      );
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImportCall = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const isRequireResolve = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "require" && callee.name.text === "resolve";
      if (isImportCall || isRequire || isRequireResolve) {
        const argument = node.arguments[0];
        const specifier = argument === void 0 ? void 0 : literalText(argument);
        if (specifier !== void 0) {
          found.push(isImportCall ? { specifier, dynamic: false } : { specifier, dynamic: false, mode: "require" });
        } else {
          found.push({
            specifier: argument === void 0 ? boundedText(node, source) : boundedText(argument, source),
            dynamic: true
          });
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
};
var TreeReader = class {
  directories = /* @__PURE__ */ new Map();
  manifests = /* @__PURE__ */ new Map();
  root;
  constructor(root) {
    this.root = root;
  }
  importsManifest(fromDirectory) {
    let manifest = this.manifests.get(fromDirectory);
    if (manifest === void 0) {
      manifest = readImportsManifest(this, fromDirectory);
      this.manifests.set(fromDirectory, manifest);
    }
    return manifest;
  }
  async listing(relativeDirectory) {
    const cached = this.directories.get(relativeDirectory);
    if (cached !== void 0) return cached;
    let entries;
    try {
      entries = await NodeFs.readdir(NodePath3.join(this.root, relativeDirectory), { withFileTypes: true });
    } catch {
      this.directories.set(relativeDirectory, null);
      return null;
    }
    const listing = /* @__PURE__ */ new Map();
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        try {
          const stat2 = await NodeFs.stat(NodePath3.join(this.root, relativeDirectory, entry.name));
          listing.set(entry.name, stat2.isFile() ? "file" : stat2.isDirectory() ? "dir" : "other");
        } catch {
          listing.set(entry.name, "other");
        }
        continue;
      }
      listing.set(entry.name, entry.isFile() ? "file" : entry.isDirectory() ? "dir" : "other");
    }
    this.directories.set(relativeDirectory, listing);
    return listing;
  }
  /** The kind of one workspace-relative path, or null when absent. */
  async kind(relativePath) {
    if (relativePath === "") return "dir";
    const slash = relativePath.lastIndexOf("/");
    const directory = slash === -1 ? "" : relativePath.slice(0, slash);
    const name = slash === -1 ? relativePath : relativePath.slice(slash + 1);
    const listing = await this.listing(directory);
    return listing?.get(name) ?? null;
  }
};
var containedJoin = (...segments) => {
  const joined = posix(NodePath3.normalize(NodePath3.join(...segments)));
  if (joined === ".." || joined.startsWith("../") || NodePath3.isAbsolute(joined)) return null;
  return joined === "." ? "" : joined;
};
var extensionOf = (path) => {
  const slash = path.lastIndexOf("/");
  const name = slash === -1 ? path : path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? null : name.slice(dot);
};
var probeModulePath = async (reader, raw) => {
  const directory = raw === "./" ? "" : raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (directory === raw && raw !== "") {
    const extension = extensionOf(raw);
    if (extension !== null && extension in jsExtensionSiblings) {
      const stem = raw.slice(0, raw.length - extension.length);
      for (const sibling of jsExtensionSiblings[extension]) {
        const candidate = `${stem}${sibling}`;
        if (await reader.kind(candidate) === "file") return candidate;
      }
      return await reader.kind(raw) === "file" ? raw : null;
    }
    if (extension !== null && await reader.kind(raw) === "file") return raw;
    for (const probe of probeExtensions) {
      const candidate = `${raw}${probe}`;
      if (await reader.kind(candidate) === "file") return candidate;
    }
    if (extension === null && await reader.kind(raw) === "file") return raw;
  }
  if (await reader.kind(directory) === "dir") {
    for (const index of indexNames) {
      const candidate = directory === "" ? index : `${directory}/${index}`;
      if (await reader.kind(candidate) === "file") return candidate;
    }
  }
  return null;
};
var parsePackageSpecifier = (specifier) => {
  const segments = specifier.split("/");
  if (specifier.startsWith("@")) {
    if (segments.length < 2 || segments[0] === "@" || segments[1] === "") return null;
    const name = `${segments[0]}/${segments[1]}`;
    return { name, subpath: segments.length === 2 ? "." : `./${segments.slice(2).join("/")}` };
  }
  return { name: segments[0], subpath: segments.length === 1 ? "." : `./${segments.slice(1).join("/")}` };
};
var readManifest = async (root, relativePath) => {
  let text;
  try {
    text = await NodeFs.readFile(NodePath3.join(root, relativePath), "utf8");
  } catch {
    return null;
  }
  if (text.length > 1024 * 1024) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
var exportTargetUsable = (target, depth) => {
  if (depth > 8) return false;
  if (typeof target === "string") return true;
  if (Array.isArray(target)) return target.some((entry) => exportTargetUsable(entry, depth + 1));
  if (typeof target === "object" && target !== null) {
    return Object.values(target).some((entry) => exportTargetUsable(entry, depth + 1));
  }
  return false;
};
var exportsAdmits = (exportsField, subpath) => {
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return subpath === ".";
  if (typeof exportsField !== "object" || exportsField === null) return false;
  const record = exportsField;
  const keys = Object.keys(record);
  if (!keys.some((key) => key.startsWith("."))) {
    return subpath === "." && exportTargetUsable(record, 0);
  }
  if (subpath in record) return exportTargetUsable(record[subpath], 0);
  let best;
  for (const key of keys) {
    const star = key.indexOf("*");
    if (star === -1 || key.indexOf("*", star + 1) !== -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.length >= prefix.length + suffix.length && subpath.startsWith(prefix) && subpath.endsWith(suffix) && (best === void 0 || prefix.length > best.key.indexOf("*"))) {
      best = { key, target: record[key] };
    }
  }
  return best !== void 0 && exportTargetUsable(best.target, 0);
};
var ancestorsOf = (relativeDirectory) => {
  const found = [];
  let current = relativeDirectory;
  for (; ; ) {
    found.push(current);
    if (current === "") return found;
    const slash = current.lastIndexOf("/");
    current = slash === -1 ? "" : current.slice(0, slash);
  }
};
var readImportsManifest = async (reader, fromDirectory) => {
  for (const directory of ancestorsOf(fromDirectory)) {
    const path = directory === "" ? "package.json" : `${directory}/package.json`;
    if (await reader.kind(path) !== "file") continue;
    let content;
    try {
      content = await readWorkspaceText(NodePath3.join(reader.root, path), {
        root: await SafeFs.canonicalRoot(reader.root),
        limit: SafeFs.defaultTextBytes,
        what: "package imports manifest"
      });
    } catch (cause) {
      throw new ClosureError("unreadable", `imports manifest could not be read: ${path}: ${failureMessage(cause)}`);
    }
    let imports;
    try {
      const value = JSON.parse(content.text);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        imports = value["imports"];
      }
    } catch {
    }
    return { path, directory, digest: content.digest, imports };
  }
  return null;
};
var importsTarget = (target, mode, depth = 0) => {
  if (depth > 8) return void 0;
  if (target === null || typeof target === "string") return target;
  if (Array.isArray(target)) {
    for (const entry of target) {
      const selected = importsTarget(entry, mode, depth + 1);
      if (typeof selected === "string") return selected;
    }
    return null;
  }
  if (typeof target === "object") {
    for (const [condition, entry] of Object.entries(target)) {
      if (condition !== "default" && condition !== "types" && condition !== "node" && condition !== mode) continue;
      const selected = importsTarget(entry, mode, depth + 1);
      if (selected !== void 0) return selected;
    }
  }
  return void 0;
};
var matchImportsTarget = (imports, specifier, mode) => {
  if (typeof imports !== "object" || imports === null || Array.isArray(imports)) return null;
  const record = imports;
  if (Object.hasOwn(record, specifier)) return importsTarget(record[specifier], mode) ?? null;
  let best;
  for (const key of Object.keys(record)) {
    if (!key.startsWith("#")) continue;
    const star = key.indexOf("*");
    if (star === -1 || key.indexOf("*", star + 1) !== -1) continue;
    const suffix = key.slice(star + 1);
    if (specifier.length > star + suffix.length && specifier.startsWith(key.slice(0, star)) && specifier.endsWith(suffix) && (best === void 0 || star > best.star || star === best.star && key.length > best.key.length)) {
      best = { key, star, matched: specifier.slice(star, specifier.length - suffix.length) };
    }
  }
  if (best === void 0) return null;
  const target = importsTarget(record[best.key], mode);
  return typeof target === "string" ? target.split("*").join(best.matched) : null;
};
var resolvePackageSpecifier = async (reader, fromDirectory, specifier) => {
  const parsed = parsePackageSpecifier(specifier);
  if (parsed === null) return { specifier, status: "unresolved" };
  for (const ancestor of ancestorsOf(fromDirectory)) {
    const packageRoot = containedJoin(ancestor, "node_modules", parsed.name);
    if (packageRoot === null || await reader.kind(packageRoot) !== "dir") continue;
    const manifest = await readManifest(reader.root, `${packageRoot}/package.json`);
    if (manifest !== null && manifest["exports"] !== void 0) {
      return exportsAdmits(manifest["exports"], parsed.subpath) ? { specifier, status: "package", packageName: parsed.name } : { specifier, status: "unresolved" };
    }
    return { specifier, status: "package", packageName: parsed.name };
  }
  return { specifier, status: "unresolved" };
};
var pathsCandidates = (config, specifier) => {
  let exact;
  let best;
  for (const entry of config.paths) {
    const star = entry.pattern.indexOf("*");
    if (star === -1) {
      if (entry.pattern === specifier) exact = entry.targets;
      continue;
    }
    const prefix = entry.pattern.slice(0, star);
    const suffix = entry.pattern.slice(star + 1);
    if (specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix) && (best === void 0 || prefix.length > best.prefixLength)) {
      best = {
        prefixLength: prefix.length,
        matched: specifier.slice(prefix.length, specifier.length - suffix.length),
        targets: entry.targets
      };
    }
  }
  if (exact !== void 0) return exact;
  if (best === void 0) return [];
  const matched = best.matched;
  return best.targets.map((target) => target.includes("*") ? target.replace("*", matched) : target);
};
var stripQuery = (specifier) => {
  const query = specifier.indexOf("?");
  return query === -1 ? specifier : specifier.slice(0, query);
};
var resolveReference = async (reader, fromDirectory, site) => {
  if (site.dynamic) return { specifier: site.specifier, status: "dynamic" };
  const fragment = site.specifier.indexOf("#");
  const path = stripQuery(fragment === -1 ? site.specifier : site.specifier.slice(0, fragment));
  const unresolved = { specifier: site.specifier, status: "unresolved" };
  if (path.startsWith("/") || path.includes(":") || path.includes("\\")) return unresolved;
  const joined = containedJoin(fromDirectory, path);
  if (joined === null) return unresolved;
  const trimmed = joined.endsWith("/") ? joined.slice(0, -1) : joined;
  const raw = trimmed === "." ? "" : trimmed;
  const segments = raw.split("/");
  const name = segments.slice(segments.lastIndexOf("node_modules") + 1);
  if (name.length < segments.length && name.length > (name[0]?.startsWith("@") ? 1 : 0)) {
    return {
      specifier: site.specifier,
      status: "package",
      packageName: name[0].startsWith("@") ? `${name[0]}/${name[1]}` : name[0]
    };
  }
  const kind = await reader.kind(raw);
  if (kind === "file") return { specifier: site.specifier, status: "resolved-file", resolved: raw };
  return kind === "dir" ? { specifier: site.specifier, status: "dynamic" } : unresolved;
};
var resolveSpecifier = async (config, reader, fromFile, site) => {
  if (site.mode === "reference") {
    const slash2 = fromFile.lastIndexOf("/");
    return resolveReference(reader, slash2 === -1 ? "" : fromFile.slice(0, slash2), site);
  }
  if (site.dynamic) return { specifier: site.specifier, status: "dynamic" };
  const specifier = stripQuery(site.specifier);
  if (specifier === "") return { specifier: site.specifier, status: "unresolved" };
  if (isBuiltin(specifier)) return { specifier: site.specifier, status: "builtin" };
  const slash = fromFile.lastIndexOf("/");
  const fromDirectory = slash === -1 ? "" : fromFile.slice(0, slash);
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    const raw = containedJoin(fromDirectory, specifier);
    if (raw === null) return { specifier: site.specifier, status: "unresolved" };
    const resolved = await probeModulePath(reader, raw);
    return resolved === null ? { specifier: site.specifier, status: "unresolved" } : { specifier: site.specifier, status: "resolved-file", resolved };
  }
  if (specifier.startsWith("/") || /^[A-Za-z]:/.test(specifier) || specifier.includes(":")) {
    return { specifier: site.specifier, status: "unresolved" };
  }
  if (specifier.startsWith("#")) {
    const unresolved = { specifier: site.specifier, status: "unresolved" };
    if (specifier === "#" || specifier.startsWith("#/")) return unresolved;
    const manifest = reader instanceof TreeReader ? await reader.importsManifest(fromDirectory) : await readImportsManifest(reader, fromDirectory);
    if (manifest === null) return unresolved;
    const target = matchImportsTarget(manifest.imports, specifier, site.mode === "require" ? "require" : "import");
    if (target === null) return unresolved;
    if (target.startsWith("./")) {
      const local = containedJoin(target);
      if (local === null || local === "") return unresolved;
      const raw = containedJoin(manifest.directory, local);
      if (raw === null) return unresolved;
      const resolved = await probeModulePath(reader, raw);
      if (resolved === null) return unresolved;
      await SafeFs.resolveFile(NodePath3.join(reader.root, resolved), {
        root: await SafeFs.canonicalRoot(reader.root),
        what: "package imports target"
      });
      return { specifier: site.specifier, status: "resolved-file", resolved };
    }
    if (isBuiltin(target)) {
      return { specifier: site.specifier, status: "builtin" };
    }
    if (target === "" || target.startsWith(".") || target.startsWith("/") || target.startsWith("#") || target.includes(":")) {
      return unresolved;
    }
    const edge = await resolvePackageSpecifier(reader, manifest.directory, target);
    return { ...edge, specifier: site.specifier };
  }
  for (const candidate of pathsCandidates(config, specifier)) {
    const resolved = await probeModulePath(reader, candidate);
    if (resolved !== null) return { specifier: site.specifier, status: "resolved-file", resolved };
  }
  if (config.baseUrl !== void 0) {
    const raw = containedJoin(config.baseUrl, specifier);
    if (raw !== null) {
      const resolved = await probeModulePath(reader, raw);
      if (resolved !== null) return { specifier: site.specifier, status: "resolved-file", resolved };
    }
  }
  return resolvePackageSpecifier(reader, fromDirectory, specifier);
};
var StoredRow = Schema.Struct({
  digest: Schema.String,
  specifiers: Schema.Array(Schema.Struct({
    specifier: Schema.String,
    dynamic: Schema.Boolean,
    mode: Schema.optional(Schema.Literals(["require", "reference"]))
  }))
});
var decodeStoredRow = Schema.decodeUnknownOption(StoredRow);
var rowCacheTarget = "ImportClosureRow";
var rowCacheKey = (fileDigest, configDigest, path = "input.ts") => sha256Hex(`smthrs-resolver-row\0${syntaxExtension(path)}\0${fileDigest}\0${configDigest}`);
var ClosureError = class extends Data.TaggedError("smithers-build/ClosureError") {
  constructor(reason, message) {
    super({ reason, message });
  }
};
var sortedIssues = (issues) => [...issues.keys()].sort().map((key) => issues.get(key));
var computeClosure = async (options) => {
  const { cache, config } = options;
  const maximumFiles = options.maximumFiles ?? maximumClosureFiles;
  const root = await SafeFs.canonicalRoot(config.workspaceRoot);
  const reader = new TreeReader(config.workspaceRoot);
  const files = /* @__PURE__ */ new Map();
  const packages = /* @__PURE__ */ new Set();
  const unresolved = /* @__PURE__ */ new Map();
  const dynamic = /* @__PURE__ */ new Map();
  let parsed = 0;
  let cached = 0;
  const entrySet = new Set(options.entries);
  const queue = [...options.entries];
  const queued = new Set(queue);
  const pending = [];
  let bytes = 0;
  const flush = async () => {
    const misses = /* @__PURE__ */ new Map();
    for (const item of pending) {
      if (item.specifiers !== void 0) continue;
      if (misses.has(item.key)) cached += 1;
      else misses.set(item.key, item);
    }
    const sources = parseModules([...misses.values()]);
    const extracted = /* @__PURE__ */ new Map();
    let index = 0;
    for (const [key, item] of misses) {
      const specifiers = importsOf(sources[index++]);
      extracted.set(key, specifiers);
      parsed += 1;
      if (cache !== void 0) {
        const row = {
          key,
          target: rowCacheTarget,
          label: item.path,
          exitOk: true,
          output: { digest: item.digest, specifiers },
          storedAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        await cache.put(key, row);
      }
    }
    for (const item of pending) {
      const { path, edges, manifest } = item;
      const specifiers = item.specifiers ?? extracted.get(item.key);
      if (manifest !== null && specifiers.some((site) => !site.dynamic && site.specifier.startsWith("#"))) {
        if (!files.has(manifest.path) && files.size >= maximumFiles) {
          throw new ClosureError("too_many_files", `import closure exceeds ${maximumFiles} files`);
        }
        files.set(manifest.path, manifest.digest);
        edges.push({ specifier: "#", status: "resolved-file", resolved: manifest.path });
        if (options.rows?.has(manifest.path) === false) {
          options.rows.set(manifest.path, { path: manifest.path, digest: manifest.digest, edges: [] });
        }
      }
      for (const site of specifiers) {
        if (site.mode === "reference" && options.references !== true) continue;
        const edge = await resolveSpecifier(config, reader, path, site);
        edges.push(edge);
        switch (edge.status) {
          case "resolved-file": {
            if (!queued.has(edge.resolved)) {
              queued.add(edge.resolved);
              queue.push(edge.resolved);
            }
            break;
          }
          case "package": {
            packages.add(edge.packageName);
            break;
          }
          case "builtin": {
            break;
          }
          case "unresolved": {
            unresolved.set(`${path}\0${edge.specifier}`, { file: path, specifier: edge.specifier });
            break;
          }
          case "dynamic": {
            dynamic.set(`${path}\0${edge.specifier}`, { file: path, specifier: edge.specifier });
            break;
          }
        }
      }
    }
    pending.length = 0;
    bytes = 0;
  };
  for (let cursor = 0; cursor < queue.length || pending.length > 0; ) {
    if (cursor === queue.length || pending.length >= 64 || bytes >= maximumModuleBytes) {
      await flush();
      continue;
    }
    const path = queue[cursor++];
    if (files.has(path)) continue;
    if (files.size >= maximumFiles) {
      throw new ClosureError("too_many_files", `import closure exceeds ${maximumFiles} files`);
    }
    if (containedJoin(path) !== path || path === "") {
      throw new ClosureError(
        "invalid_entry",
        `closure entry is not a normalized workspace-relative path: ${JSON.stringify(path)}`
      );
    }
    const extension = extensionOf(path);
    const scannable = extension !== null && scannableExtensions.has(extension);
    let text;
    let digest;
    try {
      const absolute = NodePath3.join(config.workspaceRoot, path);
      if (scannable) {
        const content = await readWorkspaceText(absolute, {
          root,
          io: options.io,
          limit: maximumModuleBytes,
          what: "module (parse bound)"
        });
        text = content.text;
        digest = content.digest;
      } else {
        digest = await SafeFs.digestFile(absolute, { root, io: options.io, what: "closure file" });
      }
      if (digest === void 0) throw new Error(`file does not exist: ${path}`);
    } catch (cause) {
      throw new ClosureError(
        entrySet.has(path) ? "missing_entry" : "unreadable",
        entrySet.has(path) ? `closure entry does not exist: ${path}: ${failureMessage(cause)}` : `closure file could not be read: ${path}: ${failureMessage(cause)}`
      );
    }
    files.set(path, digest);
    const edges = [];
    options.rows?.set(path, { path, digest, edges });
    if (text === void 0) continue;
    const slash = path.lastIndexOf("/");
    const manifest = await reader.importsManifest(slash === -1 ? "" : path.slice(0, slash));
    const configDigest = manifest === null ? config.configDigest : sha256Hex(canonicalJson({
      config: config.configDigest,
      importsManifest: { path: manifest.path, digest: manifest.digest }
    }));
    const key = rowCacheKey(digest, configDigest, path);
    let specifiers;
    if (cache !== void 0) {
      const stored = await cache.get(key);
      if (stored !== null && stored.exitOk && stored.target === rowCacheTarget) {
        const decoded = decodeStoredRow(stored.output);
        if (Option.isSome(decoded) && decoded.value.digest === digest) {
          specifiers = decoded.value.specifiers;
          cached += 1;
        }
      }
    }
    pending.push({ path, text, digest, edges, manifest, key, specifiers });
    bytes += Buffer.byteLength(text);
  }
  return {
    result: {
      files: [...files.keys()].sort().map((path) => ({ path, digest: files.get(path) })),
      packages: [...packages].sort(),
      unresolved: sortedIssues(unresolved),
      dynamic: sortedIssues(dynamic)
    },
    stats: { parsed, cached }
  };
};
var packageDirectoryOf = (workspaceRoot, base) => {
  if (base === "") return "";
  const relative2 = containedRelative(NodePath3.resolve(workspaceRoot), base);
  if (relative2 === void 0) {
    throw new ResolverConfigError("outside_workspace", `anchored source is declared outside the workspace: ${base}`);
  }
  if (relative2 === "") return "";
  return posix(relative2);
};
var expandAnchoredSources = async (options) => {
  const found = /* @__PURE__ */ new Set();
  for (const { base, source } of options.sources) {
    const packageDirectory = packageDirectoryOf(options.workspaceRoot, base);
    if (source._tag === "File") {
      const path = Input.resolvePath(packageDirectory, source.path);
      try {
        await NodeFs.access(NodePath3.join(options.workspaceRoot, path));
        found.add(path);
      } catch {
        if (options.requireFiles) {
          throw new ClosureError("missing_entry", `declared entry file does not exist: ${path}`);
        }
      }
      continue;
    }
    const matches = await Input.expandGlob(options.workspaceRoot, packageDirectory, source, {
      cacheDirectory: options.cacheDirectory
    });
    for (const match of matches) {
      const basename = NodePath3.posix.basename(match);
      if (!Input.isDeclarationFileName(basename) && !isWorkspaceFileName(basename)) found.add(match);
    }
  }
  return [...found].sort();
};
var closureOfEntries = async (options, entries) => {
  const config = await loadResolverConfig({
    workspaceRoot: options.workspaceRoot,
    tsconfig: options.tsconfig
  });
  const files = await expandAnchoredSources({
    workspaceRoot: options.workspaceRoot,
    cacheDirectory: options.cacheDirectory,
    sources: entries,
    requireFiles: true
  });
  const outcome = await computeClosure({ config, entries: files, cache: options.cache });
  return outcome.result;
};
var ImportClosureLive = (options) => Compose.ResolveImportClosure.toLayer(
  (payload) => Effect.tryPromise({
    try: () => closureOfEntries(options, payload.entries),
    catch: (cause) => cause instanceof Compose.ImportClosureError ? cause : new Compose.ImportClosureError({ message: failureMessage(cause) })
  })
);
var issueLimit = 200;
var cappedIssues = (issues) => issues.slice(0, issueLimit);
var operandPaths = async (options, operand, side) => {
  if (operand._tag === "SourceSet") {
    return expandAnchoredSources({
      workspaceRoot: options.workspaceRoot,
      cacheDirectory: options.cacheDirectory,
      sources: operand.sources,
      requireFiles: false
    });
  }
  const closure = await closureOfEntries(options, operand.entries);
  if (closure.unresolved.length > 0 || closure.dynamic.length > 0) {
    throw new Compose.FilesTestError({
      message: `the ${side} closure is incomplete (${closure.unresolved.length} unresolved, ${closure.dynamic.length} dynamic import(s)); the check fails closed rather than reasoning from an incomplete file set`,
      leftover: [],
      unresolved: cappedIssues(closure.unresolved),
      dynamic: cappedIssues(closure.dynamic)
    });
  }
  return closure.files.map((file) => file.path);
};
var CheckFilesDifferenceLive = (options) => Compose.CheckFilesDifference.toLayer(
  (payload) => Effect.tryPromise({
    try: async () => {
      const left = await operandPaths(options, payload.left, "left");
      const right = new Set(await operandPaths(options, payload.right, "right"));
      const leftover = left.filter((path) => !right.has(path));
      if (leftover.length > 0) {
        throw new Compose.FilesTestError({
          message: `expected the file-set difference to be empty, but ${leftover.length} file(s) in the left set are missing from the right set`,
          leftover: leftover.slice(0, issueLimit),
          unresolved: [],
          dynamic: []
        });
      }
      return void 0;
    },
    catch: (cause) => cause instanceof Compose.FilesTestError ? cause : new Compose.FilesTestError({
      message: failureMessage(cause),
      leftover: [],
      unresolved: [],
      dynamic: []
    })
  })
);
export {
  CheckFilesDifferenceLive,
  ClosureError,
  ImportClosureLive,
  ResolverConfigError,
  closureOfEntries,
  computeClosure,
  expandAnchoredSources,
  extractSpecifiers,
  implementationFingerprint,
  loadResolverConfig,
  maximumClosureFiles,
  maximumModuleBytes,
  operandPaths,
  packageDirectoryOf,
  resolveSpecifier,
  rowCacheKey,
  rowCacheTarget
};

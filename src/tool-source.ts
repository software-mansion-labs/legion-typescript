// Finds the source a model should read for a tool.
//
// A tool is described by the file it was defined in, the way a developer
// would read it. That file is TypeScript only while a TypeScript runner
// executes it; after a build the definition lives in compiled JavaScript,
// with the original reachable through a source map if one was shipped. When
// neither is there, what always is are the tool's functions themselves:
// their text, and the doc comment above each one if the build kept it.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface CallSite {
  file: string;
  line: number;
  column: number;
}

export interface ToolSource {
  text: string;
  /** Markdown fence tag. */
  language: "ts" | "js";
}

type HostFunction = (...parameters: never[]) => unknown;

interface SourceMap {
  sources?: (string | null)[];
  sourcesContent?: (string | null)[];
  sourceRoot?: string;
  mappings?: string;
}

/**
 * Where the caller of `below` is, as V8 reports it: the position in the file
 * that is actually running, before any source map. `undefined` on engines
 * without V8's stack trace API.
 */
export function captureCallSite(below: (...parameters: never[]) => unknown): CallSite | undefined {
  if (typeof Error.captureStackTrace !== "function") return undefined;

  const holder: { stack?: unknown } = {};
  const previousPrepare = Error.prepareStackTrace;
  const previousLimit = Error.stackTraceLimit;
  try {
    // Engines differ on whether the limit applies before or after the frames
    // above the caller are dropped, so leave room for both.
    Error.stackTraceLimit = 10;
    Error.prepareStackTrace = (_error, frames) => frames;
    Error.captureStackTrace(holder, below);
    const frame = (holder.stack as NodeJS.CallSite[] | undefined)?.[0];
    const file = frame?.getFileName();
    if (!frame || !file) return undefined;
    return {
      file: filePath(file),
      line: frame.getLineNumber() ?? 1,
      column: frame.getColumnNumber() ?? 1,
    };
  } catch {
    return undefined;
  } finally {
    Error.prepareStackTrace = previousPrepare;
    Error.stackTraceLimit = previousLimit;
  }
}

function filePath(file: string): string {
  const withoutQuery = file.replace(/[?#].*$/, "");
  if (!withoutQuery.startsWith("file://")) return withoutQuery;
  try {
    return decodeURIComponent(new URL(withoutQuery).pathname).replace(/^\/([A-Za-z]:)/, "$1");
  } catch {
    return withoutQuery;
  }
}

/** The source to show for a tool defined at `site` with these functions. */
export function toolSource(
  name: string,
  functions: Readonly<Record<string, HostFunction>>,
  site: CallSite | undefined,
): ToolSource {
  const fileText = site && readText(site.file);

  if (site && fileText !== undefined) {
    if (isTypeScript(site.file)) return { text: fileText.trim(), language: "ts" };

    const original = originalSource(site, fileText);
    if (original) return original;
  }

  return { text: renderFunctions(name, functions, fileText), language: "js" };
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function isTypeScript(file: string): boolean {
  return /\.[cm]?tsx?$/.test(file);
}

// The file a compiled definition came from: the source map names it, and
// carries its text or points at it on disk. A map can name any path, and
// what is read reaches the model, so only the source files of the package
// the compiled file belongs to are read from disk.
function originalSource(site: CallSite, fileText: string): ToolSource | undefined {
  const reference = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(fileText)?.[1];
  if (!reference) return undefined;
  const root = packageRoot(site.file);
  const readable = (path: string, extension: RegExp) =>
    root !== undefined && inside(root, path) && extension.test(path);

  let mapText: string | undefined;
  let mapDirectory = dirname(site.file);
  const inline = /^data:application\/json[^,]*;base64,(.*)$/.exec(reference);
  if (inline?.[1]) {
    mapText = Buffer.from(inline[1], "base64").toString("utf8");
  } else {
    const mapPath = resolve(mapDirectory, decodeURIComponent(reference));
    mapDirectory = dirname(mapPath);
    if (readable(mapPath, /\.map$/)) mapText = readText(mapPath);
  }
  if (mapText === undefined) return undefined;

  let map: SourceMap;
  try {
    map = JSON.parse(mapText) as SourceMap;
  } catch {
    return undefined;
  }

  const sources = map.sources ?? [];
  const index = sources.length === 1 ? 0 : sourceIndexAt(map.mappings ?? "", site);
  const sourceName = index === undefined ? undefined : sources[index];
  if (index === undefined || !sourceName) return undefined;

  const sourcePath = resolve(mapDirectory, map.sourceRoot ?? "", sourceName);
  const text =
    map.sourcesContent?.[index] ??
    (readable(sourcePath, SOURCE_FILE) ? readText(sourcePath) : undefined);
  if (!text) return undefined;

  return { text: text.trim(), language: isTypeScript(sourceName) ? "ts" : "js" };
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

// The nearest directory with a package.json that names a package: a
// nameless one, as `{"type":"module"}` in a dual build's dist/esm, only
// marks a directory inside one. The nearest package.json stands when none
// names a package.
function packageRoot(file: string): string | undefined {
  let nearest: string | undefined;
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      nearest ??= directory;
      if (namesPackage(manifest)) return directory;
    }
    if (dirname(directory) === directory) return nearest;
  }
}

function namesPackage(manifest: string): boolean {
  try {
    return typeof (JSON.parse(readText(manifest) ?? "") as { name?: unknown }).name === "string";
  } catch {
    return false;
  }
}

function inside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== "" && !fromRoot.startsWith("..") && !isAbsolute(fromRoot);
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Which entry of `sources` the generated position maps to. Segments are
// base64 VLQ fields; the second, when present, is a delta of the source index
// that runs on across lines.
function sourceIndexAt(mappings: string, site: CallSite): number | undefined {
  const lines = mappings.split(";");
  let sourceIndex = 0;
  let found: number | undefined;

  for (let lineIndex = 0; lineIndex < lines.length && lineIndex < site.line; lineIndex++) {
    const target = lineIndex === site.line - 1;
    let generatedColumn = 0;
    for (const segment of (lines[lineIndex] ?? "").split(",")) {
      if (segment === "") continue;
      const fields = decodeVlq(segment);
      generatedColumn += fields[0] ?? 0;
      if (fields.length < 4) continue;
      sourceIndex += fields[1] ?? 0;
      if (!target) {
        found = sourceIndex;
      } else if (generatedColumn <= site.column - 1 || found === undefined) {
        found = sourceIndex;
      }
    }
  }

  return found;
}

function decodeVlq(segment: string): number[] {
  const fields: number[] = [];
  let value = 0;
  let shift = 0;
  for (const character of segment) {
    const digit = BASE64.indexOf(character);
    if (digit < 0) break;
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
    } else {
      fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return fields;
}

// The functions as an object literal. A function's own text is exact
// wherever it ended up, in a compiled file or a bundle; its doc comment is
// whatever block comment sits right above that text in the file.
function renderFunctions(
  name: string,
  functions: Readonly<Record<string, HostFunction>>,
  fileText: string | undefined,
): string {
  const members = Object.entries(functions).map(([key, hostFunction]) => {
    const text = Function.prototype.toString.call(hostFunction);
    const position = fileText === undefined ? -1 : fileText.indexOf(text);
    const before = position < 0 || fileText === undefined ? "" : fileText.slice(0, position);

    const indentation = /(?:^|\n)([ \t]*)[^\n]*$/.exec(before)?.[1] ?? "";
    const body = indentation ? text.replaceAll(`\n${indentation}`, "\n") : text;
    const comment =
      /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/)\s*(?:(?:[\w$]+|"[^"\n]*"|'[^'\n]*')\s*:\s*)?$/.exec(
        before,
      )?.[1];
    const documentation = comment ? `${comment.replaceAll(`\n${indentation}`, "\n")}\n` : "";

    const isMethod = new RegExp(`^(?:async\\s+)?\\*?\\s*${escapeForPattern(key)}\\s*\\(`).test(
      text,
    );
    const member = isMethod ? body : `${JSON.stringify(key)}: ${body}`;
    return indent(`${documentation}${member},`);
  });

  return `const ${name} = {\n${members.join("\n\n")}\n};`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const STATIC_IMPORT_RE = /(?:^|[;\n])\s*(?:import|export)\s+(?:[^"\x27;\n]*?\s+from\s+)?["\x27](\.\.?\/[^"\x27\s]+)["\x27]/gm;
const DYNAMIC_REF_RE = /\b(?:import|require)\(\s*["\x27](\.\.?\/[^"\x27\s]+)["\x27]\s*\)/g;
const JS_EXTS = ["", ".js", ".mjs", ".cjs"];

function resolveWithin(distDir, fromFile, spec) {
  const cleanSpec = spec.split(/[?#]/)[0];
  const baseDir = path.dirname(fromFile);
  for (const ext of JS_EXTS) {
    const candidate = path.resolve(baseDir, cleanSpec + ext);
    const rel = path.relative(distDir, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { abs: candidate, rel: rel.split(path.sep).join("/") };
    }
  }
  return null;
}

/**
 * Collects every expected proxy bundle entry plus any relative output file
 * (static ESM imports/re-exports, dynamic import(), or require()) referenced
 * within distDir. Missing entry files throw immediately instead of skipping.
 */
export function collectReferencedBundleFiles(distDir, entryRelPaths) {
  const absDist = path.resolve(distDir);
  const visited = new Set();
  const queue = [];

  for (const rawRel of entryRelPaths) {
    const rel = rawRel.split(path.sep).join("/");
    const abs = path.resolve(absDist, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`Debrand target missing: ${rel}`);
    }
    if (!visited.has(rel)) {
      visited.add(rel);
      queue.push({ rel, abs });
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    const content = readFileSync(current.abs, "utf8");
    const refs = new Set();
    for (const match of content.matchAll(STATIC_IMPORT_RE)) {
      refs.add(match[1]);
    }
    for (const match of content.matchAll(DYNAMIC_REF_RE)) {
      refs.add(match[1]);
    }
    for (const spec of refs) {
      const resolved = resolveWithin(absDist, current.abs, spec);
      if (resolved && !visited.has(resolved.rel)) {
        visited.add(resolved.rel);
        queue.push(resolved);
      }
    }
  }

  return [...visited].sort();
}

export function debrandBundleFiles(distDir, entryRelPaths, rules) {
  const absDist = path.resolve(distDir);
  const files = collectReferencedBundleFiles(absDist, entryRelPaths);
  for (const rel of files) {
    const target = path.resolve(absDist, rel);
    let content = readFileSync(target, "utf8");
    for (const [before, after] of rules) {
      content = content.replaceAll(before, after);
    }
    content = content.replace(/(?<![/.\w-])OpenMausBot(?![/.\w-])/g, "DoroBot");
    content = content.replace(/(?<![/.\w-])MausBot(?![/.\w-])/g, "DoroBot");
    writeFileSync(target, content);
  }
  return files;
}

export function assertCleanProxyBundles(distDir, entryRelPaths) {
  const absDist = path.resolve(distDir);
  const files = collectReferencedBundleFiles(absDist, entryRelPaths);
  for (const rel of files) {
    const txt = readFileSync(path.resolve(absDist, rel), "utf8");
    if (txt.includes("OpenMausBot") || txt.includes("openmausbot-")) {
      throw new Error(`Verification failed: ${rel} still contains upstream brand marker`);
    }
  }
  return {
    entries: entryRelPaths.length,
    totalChecked: files.length,
    referenced: files.length - entryRelPaths.length,
    files,
  };
}

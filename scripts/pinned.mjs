import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { trackedFiles } from "./comments.mjs";

export const MODEL_HOME = "packages/core/src/default-models.ts";

const CHECKED = new Set(
  ".ts .tsx .js .jsx .mjs .cjs .ps1 .sh .cs .swift .html .json .yml .yaml .toml".split(" "),
);
const TEST_FILE = /(^|\/)(tests?|e2e|fixtures|__snapshots__)\/|\.test\.[a-z]+$/;
const FAMILIES =
  "gpt|claude|opus|sonnet|haiku|fable|gemini|gemma|qwen|llama|mistral|deepseek|codestral|grok";
const MODEL = new RegExp(`\\b(?:${FAMILIES})(?:[- ][a-z]+)*[-: .]?v?\\d[\\w.:-]*`, "gi");
const VERSION = String.raw`\d+\.\d+\.\d+`;
const APP_PATH = new RegExp(
  [
    String.raw`\b[A-Za-z][\w.]*_${VERSION}`,
    String.raw`\bapp-${VERSION}`,
    String.raw`(?:Program Files|AppData|LOCALAPPDATA|WindowsApps|Cellar|\.nvm)[^"'\n]*[\\/][^\\/"'\n]*${VERSION}`,
  ].join("|"),
  "gi",
);

export function isChecked(path) {
  return CHECKED.has(extname(path)) && !TEST_FILE.test(path);
}

export function findPinned(path, text) {
  if (!isChecked(path)) return [];
  const rules = [["versioned app path", APP_PATH]];
  if (path !== MODEL_HOME) rules.push(["model name", MODEL]);
  return text.split("\n").flatMap((content, index) =>
    rules.flatMap(([kind, pattern]) =>
      [...content.matchAll(pattern)].map((match) => ({
        path,
        line: index + 1,
        kind,
        text: match[0],
      })),
    ),
  );
}

export function pinnedIn(root) {
  return trackedFiles(root)
    .filter(isChecked)
    .flatMap((path) => {
      try {
        return findPinned(path, readFileSync(join(root, path), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    });
}

const FIXES = {
  "model name": `read it from the catalog, or name the default in ${MODEL_HOME}`,
  "versioned app path": "find the app at runtime; this folder changes when the app updates",
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = pinnedIn(process.cwd());
  for (const { path, line, kind, text } of found)
    console.error(`${path}:${line}: hardcoded ${kind} "${text}": ${FIXES[kind]}`);
  if (found.length > 0) process.exitCode = 1;
}

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Materialize the installed lockfile graph into a portable (junction-free) tree.
const output = resolve(process.argv[2]);
const installed = new Map();
function locate(parent, name) {
  for (let folder = parent; ; folder = dirname(folder)) {
    const found = join(folder, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return realpathSync(found);
    if (folder === dirname(folder)) return;
  }
}
function copyDependencies(source, target) {
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  for (const name of Object.keys({
    ...pkg.dependencies,
    ...pkg.optionalDependencies,
    ...pkg.peerDependencies,
  })) {
    const actual = locate(source, name);
    if (!actual) {
      if (pkg.dependencies?.[name] && !pkg.optionalDependencies?.[name])
        throw Error(`Missing ${name}`);
      continue;
    }
    const shared = join(output, "node_modules", name);
    const destination =
      installed.has(shared) && installed.get(shared) !== actual
        ? join(target, "node_modules", name)
        : shared;
    if (installed.get(destination) === actual) continue;
    installed.set(destination, actual);
    if (name === "@baton/core") {
      mkdirSync(destination, { recursive: true });
      cpSync(join(actual, "package.json"), join(destination, "package.json"));
      cpSync(join(actual, "dist"), join(destination, "dist"), { recursive: true });
    } else {
      cpSync(actual, destination, {
        recursive: true,
        dereference: true,
        filter: (file) => !["node_modules", ".git"].includes(file.split(/[\\/]/).at(-1)),
      });
    }
    copyDependencies(actual, destination);
  }
}
copyDependencies(resolve("packages/daemon"), join(output, "packages/daemon"));

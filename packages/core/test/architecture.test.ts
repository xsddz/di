import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";

const sourceRoot = new URL("../src/", import.meta.url);

async function typescriptFiles(directory: URL): Promise<URL[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
    if (entry.isDirectory()) return typescriptFiles(url);
    return entry.name.endsWith(".ts") ? [url] : [];
  }));
  return nested.flat();
}

function imports(source: string): string[] {
  return [...source.matchAll(/(?:from\s+|import\s*)["']([^"']+)["']/g)].map((match) => match[1]!);
}

test("ports, domain and application do not depend on pi infrastructure", async () => {
  for (const layer of ["ports", "domain", "application"]) {
    for (const file of await typescriptFiles(new URL(`${layer}/`, sourceRoot))) {
      const source = await readFile(file, "utf-8");
      const forbidden = imports(source).filter((specifier) =>
        specifier.startsWith("@earendil-works/") || specifier.includes("infrastructure/"),
      );
      assert.deepEqual(forbidden, [], `${file.pathname} contains forbidden imports: ${forbidden.join(", ")}`);
    }
  }
});

test("all pi package imports are isolated under infrastructure/pi", async () => {
  const rootPath = sourceRoot.pathname;
  for (const file of await typescriptFiles(sourceRoot)) {
    const source = await readFile(file, "utf-8");
    if (!imports(source).some((specifier) => specifier.startsWith("@earendil-works/"))) continue;
    const path = relative(rootPath, file.pathname);
    assert.match(path, /^infrastructure\/pi\//, `${path} imports pi outside infrastructure/pi`);
  }
});

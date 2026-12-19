import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { relative } from "node:path";
import test from "node:test";

const coreSourceRoot = new URL("../src/", import.meta.url);
const appSourceRoot = new URL("../../../apps/di/src/", import.meta.url);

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
  return [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s*)["']([^"']+)["']/g)].map((match) => match[1]!);
}

test("ports, domain and application do not depend on pi infrastructure", async () => {
  for (const layer of ["ports", "domain", "application"]) {
    for (const file of await typescriptFiles(new URL(`${layer}/`, coreSourceRoot))) {
      const source = await readFile(file, "utf-8");
      const forbidden = imports(source).filter((specifier) =>
        specifier.startsWith("@earendil-works/") || specifier.includes("infrastructure/"),
      );
      assert.deepEqual(forbidden, [], `${file.pathname} contains forbidden imports: ${forbidden.join(", ")}`);
    }
  }
});

test("all pi package imports are isolated inside infrastructure/pi/sdk gateway", async () => {
  const rootPath = coreSourceRoot.pathname;
  for (const file of await typescriptFiles(coreSourceRoot)) {
    const source = await readFile(file, "utf-8");
    if (!imports(source).some((specifier) => specifier.startsWith("@earendil-works/"))) continue;
    const path = relative(rootPath, file.pathname);
    assert.match(path, /^infrastructure\/pi\/sdk\//, `${path} imports pi outside infrastructure/pi/sdk`);
  }
});

test("apps/di never imports pi packages directly", async () => {
  const rootPath = appSourceRoot.pathname;
  for (const file of await typescriptFiles(appSourceRoot)) {
    const source = await readFile(file, "utf-8");
    const forbidden = imports(source).filter((specifier) => specifier.startsWith("@earendil-works/"));
    assert.deepEqual(forbidden, [], `${relative(rootPath, file.pathname)} imports pi directly: ${forbidden.join(", ")}`);
  }
});

test("pi infrastructure avoids unsafe double-cast escape hatches", async () => {
  const piRoot = new URL("infrastructure/pi/", coreSourceRoot);
  const rootPath = coreSourceRoot.pathname;
  for (const file of await typescriptFiles(piRoot)) {
    const source = await readFile(file, "utf-8");
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    assert.equal(
      /\bas\s+unknown\s+as\b/.test(stripped),
      false,
      `${relative(rootPath, file.pathname)} contains unsafe 'as unknown as' cast`,
    );
  }
});

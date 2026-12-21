import { createHash } from "node:crypto";
import type { AgentMigrationBundle } from "../../ports/agent/migration.js";

function canonical(value: unknown, isRoot = false): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, false)).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => (!isRoot || key !== "integrity") && item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item, false)}`)
    .join(",")}}`;
}

export function migrationDigest(bundle: Omit<AgentMigrationBundle, "integrity"> | AgentMigrationBundle): string {
  return createHash("sha256").update(canonical(bundle, true)).digest("hex");
}

export function sealMigrationBundle(bundle: Omit<AgentMigrationBundle, "integrity">): AgentMigrationBundle {
  return { ...bundle, integrity: { algorithm: "sha256", digest: migrationDigest(bundle) } };
}

export function verifyMigrationBundle(bundle: AgentMigrationBundle): boolean {
  if (!bundle || typeof bundle !== "object" || !bundle.integrity || typeof bundle.integrity !== "object") {
    return false;
  }
  return bundle.integrity.algorithm === "sha256" && bundle.integrity.digest === migrationDigest(bundle);
}

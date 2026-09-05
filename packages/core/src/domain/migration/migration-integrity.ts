import { createHash } from "node:crypto";
import type { AgentMigrationBundle } from "../../ports/agent/migration.js";

function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => key !== "integrity" && item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}

export function migrationDigest(bundle: Omit<AgentMigrationBundle, "integrity"> | AgentMigrationBundle): string {
  return createHash("sha256").update(canonical(bundle)).digest("hex");
}

export function sealMigrationBundle(bundle: Omit<AgentMigrationBundle, "integrity">): AgentMigrationBundle {
  return { ...bundle, integrity: { algorithm: "sha256", digest: migrationDigest(bundle) } };
}

export function verifyMigrationBundle(bundle: AgentMigrationBundle): boolean {
  return bundle.integrity.algorithm === "sha256" && bundle.integrity.digest === migrationDigest(bundle);
}

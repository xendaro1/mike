import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { setStorageAdapter } from "../../../lib/storage";
import type { DbJob } from "../../../lib/dbq/types";
import { tableDb } from "../../../__tests__/helpers/tableDb";

const checks = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/access")>()),
  ensureDocAccess: async () => (checks.count++, { ok: true }),
  createDocumentAccessChecker: () => async () => (checks.count++, { ok: true }),
}));
import { handleExportBuild } from "../exportBuild";

it("exports a 120-document selection with batched lookups instead of two reads per document", async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `d${String(i).padStart(3, "0")}`);
  const fake = tableDb({
    documents: ids.map((id) => ({ id, user_id: "u1", project_id: null, current_version_id: `v-${id}` })),
    document_versions: ids.map((id) => ({ id: `v-${id}`, document_id: id, storage_path: `${id}.docx`, filename: `${id}.docx`, version_number: 1, deleted_at: null })),
    db_jobs: [{ id: "export-1", payload: {}, status: "running", attempts: 1, claimed_at: null }],
  });
  let archive: Buffer | undefined;
  setStorageAdapter({
    enabled: true, configurationHint: "test",
    headFile: async () => ({ size: 1, etag: null, contentType: null }),
    openReadStream: async () => (async function* () { yield new Uint8Array([1]); })(),
    uploadFileFromPath: async (_key: string, filePath: string) => { archive = await readFile(filePath); },
  } as never);
  const job = {
    id: "export-1", kind: "export.build", payload: { userId: "u1", type: "documents-zip", document_ids: ids },
    status: "running", attempts: 1, max_attempts: 3, claimed_at: null,
  } as unknown as DbJob;
  await handleExportBuild(fake.db, job);
  const zip = await JSZip.loadAsync(archive!);
  expect(Object.keys(zip.files)).toHaveLength(120);
  // Bounded by batches, not by documents (the old loop issued 1 + 2 per
  // document): every id list fits the gateway, and the round trips are a
  // handful for 120 documents, whatever the exact batching.
  expect(Math.max(...fake.calls.flatMap((call) => call.inSizes))).toBeLessThanOrEqual(50);
  expect(fake.calls.length).toBeLessThanOrEqual(11);
});

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { setStorageAdapter, StorageOperationError } from "../../../lib/storage";
import { NonRetryableJobError } from "../../../lib/dbq/runner";
import type { DbJob } from "../../../lib/dbq/types";
import { MAX_ZIP_EXPORT_BYTES } from "../../../lib/zipExport";

vi.mock("../../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/access")>()),
  createDocumentAccessChecker: () => async () => ({ ok: true }),
}));
vi.mock("../../../lib/documentVersions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/documentVersions")>()),
  attachActiveVersionPaths: async (_db: unknown, docs: Array<Record<string, unknown>>) => {
    for (const doc of docs) Object.assign(doc, { storage_path: `${doc.id}.docx`, filename: `${doc.id}.docx`, active_version_number: 1, source: "upload" });
    return docs;
  },
}));
import { handleExportBuild } from "../exportBuild";

/** Each stored file's size as storage reports it; a key it lacks is not there. */
let sizes: Record<string, number>;
const head = vi.fn(async (key: string) => (key in sizes ? { size: sizes[key]!, etag: null, contentType: null } : null));
/** Stored files being read right now, and the most at once. */
let reading = 0;
let mostReading = 0;
const open = vi.fn(async (key: string): Promise<AsyncIterable<Uint8Array>> => (async function* () {
  mostReading = Math.max(mostReading, ++reading);
  try {
    // Two chunks with a pause between, so reads that overlapped would show.
    yield Buffer.from(`bytes of `);
    await new Promise((resolve) => setTimeout(resolve, 1));
    yield Buffer.from(key);
  } finally {
    reading--;
  }
})());
/** A whole file read into memory, or a whole archive uploaded from it: neither may happen. */
const download = vi.fn<(key: string) => Promise<ArrayBuffer | null>>();
const upload = vi.fn<(key: string, bytes: ArrayBuffer, contentType: string) => Promise<void>>();
/** The archives uploaded from disk, by key, and the scratch files they came from. */
const uploaded = new Map<string, Buffer>();
const scratchFiles: string[] = [];
const uploadFromPath = vi.fn(async (key: string, filePath: string, _contentType: string) => {
  scratchFiles.push(filePath);
  uploaded.set(key, await readFile(filePath));
});
const job: DbJob = {
  id: "export-1", kind: "export.build",
  payload: { userId: "u1", type: "documents-zip", document_ids: ["d1", "d2"] },
  status: "running", attempts: 1, max_attempts: 3, run_at: "", claimed_at: null,
  finished_at: null, last_error: null, dedupe_key: null, result: null, created_at: "",
};
/** The export's own db_jobs row as the build ends; null once deleted. */
let jobRow: { payload: Record<string, unknown> } | null = { payload: {} };
const db = {
  from: (table: string) => table === "db_jobs"
    ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: jobRow, error: null }) }) }) }
    : { select: () => ({ in: async () => ({ data: ["d1", "d2"].map(id => ({ id, user_id: "u1", project_id: null })), error: null }) }) },
};
const remove = vi.fn<(key: string) => Promise<void>>();

beforeEach(() => {
  sizes = { "d1.docx": 16, "d2.docx": 16 };
  reading = 0;
  mostReading = 0;
  uploaded.clear();
  scratchFiles.length = 0;
  for (const mock of [head, open, uploadFromPath]) mock.mockClear();
  download.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  upload.mockReset().mockResolvedValue(undefined);
  remove.mockReset().mockResolvedValue(undefined);
  jobRow = { payload: {} };
  setStorageAdapter({
    enabled: true, configurationHint: "test", headFile: head, openReadStream: open,
    downloadFile: download, uploadFile: upload, uploadFileFromPath: uploadFromPath, deleteFile: remove,
  } as never);
});

describe("document export size", () => {
  it("refuses a selection over the ZIP byte limit before it reads or uploads anything", async () => {
    // Together one byte past the limit the direct ZIP download applies.
    sizes = { "d1.docx": MAX_ZIP_EXPORT_BYTES, "d2.docx": 1 };
    await expect(handleExportBuild(db as never, job)).rejects.toBeInstanceOf(NonRetryableJobError);
    expect(head).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(uploadFromPath).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("builds a selection exactly at the limit", async () => {
    sizes = { "d1.docx": MAX_ZIP_EXPORT_BYTES - 1, "d2.docx": 1 };
    await expect(handleExportBuild(db as never, job)).resolves.toMatchObject({ filename: "documents.zip" });
  });

  it("streams one stored file at a time into a scratch file and uploads the archive from there", async () => {
    await expect(handleExportBuild(db as never, job)).resolves.toEqual({
      storage_path: "exports/u1/export-1-documents.zip", filename: "documents.zip", content_type: "application/zip",
    });
    // Never a whole file, or the whole archive, in one buffer.
    expect(download).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(mostReading).toBe(1);
    expect(uploadFromPath).toHaveBeenCalledExactlyOnceWith("exports/u1/export-1-documents.zip", scratchFiles[0], "application/zip");
    const zip = await JSZip.loadAsync(uploaded.get("exports/u1/export-1-documents.zip")!);
    expect(Object.keys(zip.files)).toEqual(["d1.docx", "d2.docx"]);
    expect(await zip.file("d2.docx")!.async("string")).toBe("bytes of d2.docx");
    // The scratch file does not outlive the build.
    expect(existsSync(scratchFiles[0]!)).toBe(false);
  });

  it("leaves out a document whose file storage no longer has", async () => {
    delete sizes["d1.docx"];
    await handleExportBuild(db as never, job);
    expect(open).toHaveBeenCalledExactlyOnceWith("d2.docx");
    const zip = await JSZip.loadAsync(uploaded.get("exports/u1/export-1-documents.zip")!);
    expect(Object.keys(zip.files)).toEqual(["d2.docx"]);
  });
});

describe("required document export reads", () => {
  it.each(["ECONNRESET", "AccessDenied"])("fails before publishing a partial ZIP when a selected document read fails with %s", async code => {
    open.mockImplementationOnce(async () => (async function* () { yield Buffer.from("first"); })())
      .mockRejectedValueOnce(Object.assign(new Error("storage failure"), { code }));
    await expect(handleExportBuild(db as never, job)).rejects.toBeInstanceOf(StorageOperationError);
    expect(uploadFromPath).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it.each([
    ["canceled", { payload: { canceled: true } }],
    ["deleted", null],
  ])("removes its file and ends without it when a delete %s it during the build", async (_how, row) => {
    jobRow = row;
    await expect(handleExportBuild(db as never, job)).rejects.toThrow(/canceled/);
    expect(uploadFromPath).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(uploadFromPath.mock.calls[0]![0]);
  });
});

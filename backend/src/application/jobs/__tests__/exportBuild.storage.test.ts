import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { setStorageAdapter, StorageOperationError } from "../../../lib/storage";
import { NonRetryableJobError, processClaimedJob } from "../../../lib/dbq/runner";
import type { DbJob } from "../../../lib/dbq/types";
import { tableDb } from "../../../__tests__/helpers/tableDb";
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
  status: "running", attempts: 1, max_attempts: 3, run_at: "", claimed_at: "2026-01-01T00:00:00Z",
  finished_at: null, last_error: null, dedupe_key: null, result: null, created_at: "",
};
/** The key the first attempt's archive is stored under. */
const ARCHIVE = "exports/u1/export-1-1-documents.zip";
/** The database, with the export's own db_jobs row as its claim left it. */
let fake: ReturnType<typeof tableDb>;
let db: ReturnType<typeof tableDb>["db"];
/** Change the export's row while its archive uploads; null deletes it. */
function duringBuild(change: Record<string, unknown> | null) {
  uploadFromPath.mockImplementationOnce(async (key, filePath) => {
    uploaded.set(key, await readFile(filePath));
    if (change) Object.assign(fake.tables.db_jobs[0]!, change);
    else fake.tables.db_jobs = [];
  });
}
const remove = vi.fn(async (key: string) => { uploaded.delete(key); });
const list = vi.fn(async (prefix: string) => [...uploaded.keys()].filter((key) => key.startsWith(prefix)));

beforeEach(() => {
  sizes = { "d1.docx": 16, "d2.docx": 16 };
  reading = 0;
  mostReading = 0;
  uploaded.clear();
  scratchFiles.length = 0;
  for (const mock of [head, open, uploadFromPath, remove, list]) mock.mockClear();
  download.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  upload.mockReset().mockResolvedValue(undefined);
  fake = tableDb({
    db_jobs: [{ ...job }],
    documents: ["d1", "d2"].map((id) => ({ id, user_id: "u1", project_id: null })),
  });
  db = fake.db;
  setStorageAdapter({
    enabled: true, configurationHint: "test", headFile: head, openReadStream: open,
    downloadFile: download, uploadFile: upload, uploadFileFromPath: uploadFromPath, deleteFile: remove, listFiles: list,
  } as never);
});

describe("document export size", () => {
  it("refuses a selection over the ZIP byte limit before it reads or uploads anything", async () => {
    // Together one byte past the limit the direct ZIP download applies.
    sizes = { "d1.docx": MAX_ZIP_EXPORT_BYTES, "d2.docx": 1 };
    await expect(handleExportBuild(db, job)).rejects.toBeInstanceOf(NonRetryableJobError);
    expect(head).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(uploadFromPath).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("builds a selection exactly at the limit", async () => {
    sizes = { "d1.docx": MAX_ZIP_EXPORT_BYTES - 1, "d2.docx": 1 };
    await expect(handleExportBuild(db, job)).resolves.toMatchObject({ filename: "documents.zip" });
  });

  it("streams one stored file at a time into a scratch file and uploads the archive from there", async () => {
    await expect(handleExportBuild(db, job)).resolves.toEqual({
      storage_path: ARCHIVE, filename: "documents.zip", content_type: "application/zip",
    });
    // Never a whole file, or the whole archive, in one buffer.
    expect(download).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(mostReading).toBe(1);
    expect(uploadFromPath).toHaveBeenCalledExactlyOnceWith(ARCHIVE, scratchFiles[0], "application/zip");
    const zip = await JSZip.loadAsync(uploaded.get(ARCHIVE)!);
    expect(Object.keys(zip.files)).toEqual(["d1.docx", "d2.docx"]);
    expect(await zip.file("d2.docx")!.async("string")).toBe("bytes of d2.docx");
    // The scratch file does not outlive the build.
    expect(existsSync(scratchFiles[0]!)).toBe(false);
  });

  it("leaves out a document whose file storage no longer has", async () => {
    delete sizes["d1.docx"];
    await handleExportBuild(db, job);
    expect(open).toHaveBeenCalledExactlyOnceWith("d2.docx");
    const zip = await JSZip.loadAsync(uploaded.get(ARCHIVE)!);
    expect(Object.keys(zip.files)).toEqual(["d2.docx"]);
  });
});

describe("required document export reads", () => {
  it.each(["ECONNRESET", "AccessDenied"])("fails before publishing a partial ZIP when a selected document read fails with %s", async code => {
    open.mockImplementationOnce(async () => (async function* () { yield Buffer.from("first"); })())
      .mockRejectedValueOnce(Object.assign(new Error("storage failure"), { code }));
    await expect(handleExportBuild(db, job)).rejects.toBeInstanceOf(StorageOperationError);
    expect(uploadFromPath).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("an export that lost its row or its claim while it was built", () => {
  // A crashed first attempt left its file; attempt 2 is the one building.
  const second = { ...job, attempts: 2, claimed_at: "2026-01-01T00:10:00Z" };
  beforeEach(() => {
    uploaded.set(ARCHIVE, Buffer.from("an earlier attempt's copy"));
    fake.tables.db_jobs = [{ ...second }];
  });

  it("keeps its file, and leaves another attempt's alone, while it holds the claim", async () => {
    await expect(handleExportBuild(db, second)).resolves.toMatchObject({ storage_path: "exports/u1/export-1-2-documents.zip" });
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ["canceled", { payload: { ...job.payload, canceled: true } }],
    ["deleted", null],
  ])("removes every attempt's file when a delete %s it", async (_how, change) => {
    duringBuild(change);
    await expect(handleExportBuild(db, second)).rejects.toThrow(/canceled/);
    expect(uploadFromPath).toHaveBeenCalledOnce();
    expect([...uploaded.keys()]).toEqual([]);
  });

  it.each([
    ["a later attempt claimed it", { attempts: 3, claimed_at: "2026-01-01T00:20:00Z" }],
    ["a later attempt finished it", { status: "done", attempts: 3, claimed_at: "2026-01-01T00:20:00Z" }],
    ["it was abandoned", { status: "failed" }],
  ])("removes only its own file, and does not retry, when %s", async (_how, change) => {
    duringBuild(change);
    await expect(handleExportBuild(db, second)).rejects.toBeInstanceOf(NonRetryableJobError);
    expect([...uploaded.keys()]).toEqual([ARCHIVE]);
  });

  it("leaves the later claim's row alone and no file of its own behind when the runner settles it", async () => {
    const later = { attempts: 3, claimed_at: "2026-01-01T00:20:00Z" };
    duringBuild(later);
    await processClaimedJob(db, { "export.build": handleExportBuild }, second);
    expect(fake.tables.db_jobs[0]).toMatchObject({ ...later, status: "running", result: null });
    expect([...uploaded.keys()]).toEqual([ARCHIVE]);
  });
});

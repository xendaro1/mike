// Sequential requests reuse parser imports. No database or application boot.
import { EXTRACTION_OPS, type ExtractionOp } from "./ops";
import { EXTRACTION_MAX_TEXT_BYTES, ExtractionLimitError, isAllocationFailure } from "./limits";
import { extractionFailureToWire } from "./failure";

function assertOutputWithinLimit(result: unknown): void {
  const seen = new WeakSet<object>();
  let bytes = 0;
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value);
      if (bytes > EXTRACTION_MAX_TEXT_BYTES) {
        throw new ExtractionLimitError("extraction output exceeds 16 MB");
      }
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const item of Object.values(value)) visit(item);
  };
  visit(result);
}

process.on("message", (request: { op: ExtractionOp; bytes: ArrayBuffer; fileType: string; maxExpandedBytes?: number }) => {
  void (async () => {
    try {
      const result = await EXTRACTION_OPS[request.op](request.bytes, request.fileType, request.maxExpandedBytes);
      // Bound every string in structured output before IPC can allocate it in
      // the parent; playbook structures intentionally repeat source text.
      assertOutputWithinLimit(result);
      process.send?.({ ok: true, result });
    } catch (error) {
      const limited = error instanceof ExtractionLimitError || isAllocationFailure(error);
      // A thrown Error does not survive IPC as itself; send its labels, and
      // whether the parser rejected the bytes, so the parent can rebuild the
      // same kind and code and a job knows whether to retry.
      process.send?.(limited
        ? { ok: false, limited, message: "parser resource budget exceeded" }
        : { ok: false, limited, ...extractionFailureToWire(error) });
    }
  })();
});

process.on("disconnect", () => {
  if (process.platform !== "win32") {
    try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
  } else process.exit(1);
});

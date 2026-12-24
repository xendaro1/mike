// Queue transport adapter; authorization and artifact creation belong to the workflow.
import { exportArtifactPaths, storedExportFiles } from "../../lib/dbq/exportJob";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import type { Db, DbJob } from "../../lib/dbq/types";
import { deleteFile, listFiles } from "../../lib/storage";
import { buildExport } from "../exports/buildExport";

export async function handleExportBuild(db: Db, job: DbJob): Promise<Record<string, unknown>> {
    const result = await buildExport(db, { id: job.id, attempt: job.attempts, payload: job.payload });
    const outcome = await claimOutcome(db, job);
    if (outcome === "held") return result;
    if (outcome === "canceled") {
        // The person deleted the data this export copies while it was built
        // (deleteExportArtifacts): every attempt's files go, and the job
        // ends without them.
        for (const path of await storedExportFiles({ ...job, result }, listFiles)) await deleteFile(path);
        throw new NonRetryableJobError("[export.build] canceled: the exported data was deleted");
    }
    // The build outlasted its claim, so the runner will not record this
    // result and no row would name its files. They go; those of the attempt
    // that has the job now are not this one's to touch.
    for (const path of exportArtifactPaths(result)) await deleteFile(path);
    throw new NonRetryableJobError(
        "[export.build] superseded: the job's claim ended before its build did",
        { reportLevel: "warning" },
    );
}

/**
 * What became of the job while its export was built. "held": its row is
 * still as this claim left it, by the columns the runner fences its own
 * writes on (lib/dbq/runner.ts). "canceled": a delete canceled or removed
 * it. "superseded": it was claimed again, or given up on, as stale.
 */
async function claimOutcome(db: Db, job: DbJob): Promise<"held" | "canceled" | "superseded"> {
    const held = await db
        .from("db_jobs")
        .select("payload")
        .eq("id", job.id)
        .eq("status", "running")
        .eq("attempts", job.attempts)
        .eq("claimed_at", job.claimed_at)
        .maybeSingle();
    if (held.error) throw held.error;
    if (held.data) return isCanceled(held.data) ? "canceled" : "held";
    const current = await db
        .from("db_jobs")
        .select("payload")
        .eq("id", job.id)
        .maybeSingle();
    if (current.error) throw current.error;
    return !current.data || isCanceled(current.data) ? "canceled" : "superseded";
}

function isCanceled(row: { payload?: unknown }): boolean {
    return (row.payload as Record<string, unknown> | null)?.canceled === true;
}

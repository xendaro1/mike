/**
 * Every storage key a finished export.build job's result names: its one
 * artifact, or each part of an archive split into parts.
 */
export function exportArtifactPaths(result: unknown): string[] {
    if (!result || typeof result !== "object") return [];
    const { storage_path: storagePath, parts } = result as {
        storage_path?: unknown;
        parts?: unknown;
    };
    const paths = new Set<string>();
    if (typeof storagePath === "string" && storagePath) paths.add(storagePath);
    if (Array.isArray(parts)) {
        for (const part of parts) {
            const key = (part as { storage_path?: unknown } | null)?.storage_path;
            if (typeof key === "string" && key) paths.add(key);
        }
    }
    return [...paths];
}

/**
 * Where every file of one export job is stored. Each attempt writes under
 * its own number after this prefix, so attempts that overlap (a claim that
 * went stale is claimed again) never overwrite or delete each other's files.
 * It starts with the user, whose prefix account erasure purges.
 */
export function exportArtifactPrefix(userId: string, jobId: string): string {
    return `exports/${userId}/${jobId}-`;
}

/** The storage key of a file one attempt of an export job writes. */
export function exportArtifactKey(
    job: { userId: string; jobId: string; attempt: number },
    name: string,
): string {
    return `${exportArtifactPrefix(job.userId, job.jobId)}${job.attempt}-${name}`;
}

/**
 * Every key an export job left in storage: what its result names, and what
 * is stored under its prefix, where an attempt that crashed or lost its
 * claim can have left files no result names.
 */
export async function storedExportFiles(
    row: { id: string; payload: unknown; result: unknown },
    listFiles: (prefix: string) => Promise<string[]>,
): Promise<string[]> {
    const userId = (row.payload as { userId?: unknown } | null | undefined)?.userId;
    const listed =
        typeof userId === "string" && userId
            ? await listFiles(exportArtifactPrefix(userId, row.id))
            : [];
    return [...new Set([...exportArtifactPaths(row.result), ...listed])];
}

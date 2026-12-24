/**
 * Searching in the task pane's Add documents dialog asks the server, which
 * looks in every folder and page; the dialog itself holds only the rows it
 * has loaded.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { searchLibrary, searchProjectDirectory } = vi.hoisted(() => ({
    searchLibrary: vi.fn(),
    searchProjectDirectory: vi.fn(),
}));
vi.mock("../../../word-addin/src/taskpane/api/mikeApi", () => ({
    searchLibrary,
    searchProjectDirectory,
}));
vi.mock("../../../word-addin/src/taskpane/lib/notify", () => ({
    reportFault: (_error: unknown, options: { fallback: string }) => ({
        message: options.fallback,
    }),
}));

import { useDirectorySearch } from "../../../word-addin/src/taskpane/hooks/useDirectorySearch";

const ORG = "11111111-1111-4111-8111-111111111111";
const DEBOUNCE_MS = 250;
const documents = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
        id: `doc-${from + index}`,
        filename: `Lease ${from + index}.pdf`,
    }));
const projects = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
        id: `project-${from + index}`,
        name: `Matter ${from + index}`,
        documents: [],
    }));

type Props = Parameters<typeof useDirectorySearch>[0];
const search = (props: Partial<Props> = {}) =>
    renderHook((next: Props) => useDirectorySearch(next), {
        initialProps: { open: true, tab: "files", query: "lease", workspace: ORG, ...props },
    });
const settle = (ms = DEBOUNCE_MS) =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });

beforeEach(() => {
    vi.useFakeTimers();
    searchLibrary.mockReset().mockResolvedValue({ documents: [], documentsHasMore: false });
    searchProjectDirectory.mockReset().mockResolvedValue([]);
});
afterEach(() => {
    vi.useRealTimers();
});

describe("searching the Add documents dialog", () => {
    it("asks the server for the query in the pane's workspace", async () => {
        searchLibrary.mockResolvedValueOnce({
            documents: documents(0, 2),
            documentsHasMore: false,
        });
        const { result } = search();
        expect(result.current.loading).toBe(true);

        await settle();

        expect(searchLibrary).toHaveBeenCalledTimes(1);
        expect(searchLibrary).toHaveBeenCalledWith("files", {
            search: "lease",
            limit: 40,
            offset: 0,
            workspace: ORG,
            signal: expect.any(AbortSignal),
        });
        expect(result.current).toMatchObject({
            loading: false,
            loaded: true,
            hasMore: false,
            documents: documents(0, 2),
        });
    });

    it("waits for a pause in typing and drops the answer to an older query", async () => {
        let answerOld: (value: unknown) => void = () => {};
        searchLibrary.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
        const { result, rerender } = search({ query: "l" });
        rerender({ open: true, tab: "files", query: "le", workspace: ORG });
        await settle();
        expect(searchLibrary.mock.calls.map(([, options]) => options.search)).toEqual(["le"]);

        rerender({ open: true, tab: "files", query: "lease", workspace: ORG });
        expect(searchLibrary.mock.calls[0]?.[1].signal.aborted).toBe(true);
        await act(async () => answerOld({ documents: documents(90, 1), documentsHasMore: false }));
        expect(result.current).toMatchObject({ loading: true, loaded: false, documents: [] });

        await settle();
        expect(result.current).toMatchObject({ loading: false, loaded: true, documents: [] });
    });

    it("continues from the offset the last page ended at", async () => {
        searchLibrary
            .mockResolvedValueOnce({ documents: documents(0, 40), documentsHasMore: true })
            .mockResolvedValueOnce({ documents: documents(39, 3), documentsHasMore: false });
        const { result } = search();
        await settle();
        expect(result.current.hasMore).toBe(true);

        await act(async () => result.current.loadMore());

        expect(searchLibrary.mock.calls.map(([, options]) => options.offset)).toEqual([0, 40]);
        // A row that moved between pages is listed once.
        expect(result.current.documents).toHaveLength(42);
        expect(result.current).toMatchObject({ hasMore: false, loadingMore: false });
    });

    it("pages projects, whose list says there is more by one extra row", async () => {
        searchProjectDirectory
            .mockResolvedValueOnce(projects(0, 41))
            .mockResolvedValueOnce(projects(40, 1));
        const { result } = search({ tab: "projects" });
        await settle();
        expect(result.current.projects).toHaveLength(40);
        expect(result.current.hasMore).toBe(true);

        await act(async () => result.current.loadMore());

        expect(
            searchProjectDirectory.mock.calls.map(([options]) => [options.limit, options.offset]),
        ).toEqual([
            [41, 0],
            [41, 40],
        ]);
        expect(result.current.projects).toHaveLength(41);
        expect(result.current.hasMore).toBe(false);
        expect(searchLibrary).not.toHaveBeenCalled();
    });

    it("reports a failed search without calling it an empty one, and searches again", async () => {
        searchLibrary.mockRejectedValueOnce(new Error("offline"));
        const { result } = search();
        await settle();
        expect(result.current).toMatchObject({
            loading: false,
            loaded: false,
            error: "Mike couldn't search your documents. Try again.",
        });

        act(() => result.current.searchAgain());
        await settle();
        expect(result.current).toMatchObject({ loaded: true, error: null });
        expect(searchLibrary).toHaveBeenCalledTimes(2);
    });

    it("keeps the results when a later page fails", async () => {
        searchLibrary
            .mockResolvedValueOnce({ documents: documents(0, 40), documentsHasMore: true })
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce({ documents: documents(40, 1), documentsHasMore: false });
        const { result } = search();
        await settle();
        await act(async () => result.current.loadMore());
        expect(result.current).toMatchObject({
            loaded: true,
            hasMore: true,
            loadingMore: false,
            error: "Mike couldn't search your documents. Try again.",
        });
        expect(result.current.documents).toHaveLength(40);

        await act(async () => result.current.loadMore());
        expect(result.current.documents).toHaveLength(41);
        expect(result.current.error).toBeNull();
    });

    it("asks nothing while the query is empty and forgets the results once it is", async () => {
        searchLibrary.mockResolvedValue({ documents: documents(0, 1), documentsHasMore: false });
        const { result, rerender } = search({ query: "" });
        await settle();
        expect(searchLibrary).not.toHaveBeenCalled();
        expect(result.current.loading).toBe(false);

        rerender({ open: true, tab: "files", query: "lease", workspace: ORG });
        await settle();
        expect(result.current.documents).toHaveLength(1);

        rerender({ open: true, tab: "files", query: "", workspace: ORG });
        expect(result.current).toMatchObject({ loading: false, loaded: false, documents: [] });
    });
});

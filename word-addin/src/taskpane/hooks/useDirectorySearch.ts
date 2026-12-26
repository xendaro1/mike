import { useCallback, useEffect, useRef, useState } from "react";
import {
  searchLibrary,
  searchProjectDirectory,
  type ProjectSearchResult,
} from "../api/mikeApi";
import { mergeById } from "../lib/directoryIndex";
import { reportFault } from "../lib/notify";
import type { Document } from "../types";

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_PAGE_SIZE = 40;

interface SearchPage {
  documents: Document[];
  projects: ProjectSearchResult[];
  /** Where the next page starts: rows the server returned, repeats included. */
  nextOffset: number;
  hasMore: boolean;
}

export interface DirectorySearch {
  documents: Document[];
  projects: ProjectSearchResult[];
  /** The first page is on its way, the pause after typing included. */
  loading: boolean;
  /** The server has answered this query, so no rows means no matches. */
  loaded: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  loadMore: () => void;
  /** Runs the query again from the first page. */
  searchAgain: () => void;
  dismissError: () => void;
}

async function fetchPage(
  tab: "files" | "templates" | "projects",
  options: { search: string; workspace: string; offset: number; signal: AbortSignal },
): Promise<SearchPage> {
  if (tab === "projects") {
    // The projects list has no "has more" flag: one extra row says it.
    const rows = await searchProjectDirectory({
      ...options,
      limit: SEARCH_PAGE_SIZE + 1,
    });
    const projects = rows.slice(0, SEARCH_PAGE_SIZE);
    return {
      documents: [],
      projects,
      nextOffset: options.offset + projects.length,
      hasMore: rows.length > SEARCH_PAGE_SIZE,
    };
  }
  const { documents, documentsHasMore } = await searchLibrary(tab, {
    ...options,
    limit: SEARCH_PAGE_SIZE,
  });
  return {
    documents,
    projects: [],
    nextOffset: options.offset + documents.length,
    hasMore: !!documentsHasMore,
  };
}

/**
 * The Add documents dialog's search. The server looks through every folder
 * and page of the open tab, where the dialog has only the rows it loaded.
 */
export function useDirectorySearch({
  open,
  tab,
  query,
  workspace,
}: {
  open: boolean;
  tab: "files" | "templates" | "projects";
  /** Trimmed; nothing is searched while it is empty. */
  query: string;
  workspace: string;
}): DirectorySearch {
  const active = open && query !== "";
  // Results and failures name the search they answer, so neither is ever
  // shown for the next one while it is still on its way.
  const key = JSON.stringify([active, tab, query, workspace]);
  const [results, setResults] = useState<(SearchPage & { key: string }) | null>(
    null,
  );
  const [failure, setFailure] = useState<{
    key: string;
    message: string | null;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  const page = results?.key === key ? results : null;
  const failed = failure?.key === key ? failure : null;

  const fail = useCallback((reason: unknown, failedKey: string): void => {
    setFailure({
      key: failedKey,
      message: reportFault(reason, {
        fallback: "Mike couldn't search your documents. Try again.",
        operation: "documents.directory",
      }).message,
    });
  }, []);

  useEffect(() => {
    setResults(null);
    setFailure(null);
    setLoadingMore(false);
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    controllerRef.current = controller;
    const timer = window.setTimeout(() => {
      fetchPage(tab, { search: query, workspace, offset: 0, signal })
        .then((first) => {
          if (!signal.aborted) setResults({ ...first, key });
        })
        .catch((reason: unknown) => {
          if (!signal.aborted) fail(reason, key);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, attempt, fail, key, query, tab, workspace]);

  const loadMore = (): void => {
    const signal = controllerRef.current?.signal;
    if (!page?.hasMore || loadingMore || !signal || signal.aborted) return;
    setLoadingMore(true);
    setFailure(null);
    fetchPage(tab, { search: query, workspace, offset: page.nextOffset, signal })
      .then((next) => {
        if (signal.aborted) return;
        setResults({
          key,
          documents: mergeById(page.documents, next.documents),
          projects: mergeById(page.projects, next.projects),
          nextOffset: next.nextOffset,
          hasMore: next.hasMore,
        });
      })
      .catch((reason: unknown) => {
        if (!signal.aborted) fail(reason, key);
      })
      .finally(() => {
        if (!signal.aborted) setLoadingMore(false);
      });
  };

  const searchAgain = useCallback(
    (): void => setAttempt((current) => current + 1),
    [],
  );
  const dismissError = useCallback(
    (): void =>
      setFailure((current) => current && { ...current, message: null }),
    [],
  );

  return {
    documents: page?.documents ?? [],
    projects: page?.projects ?? [],
    loading: active && !page && !failed,
    loaded: page !== null,
    loadingMore,
    hasMore: !!page?.hasMore,
    error: failed?.message ?? null,
    loadMore,
    searchAgain,
    dismissError,
  };
}

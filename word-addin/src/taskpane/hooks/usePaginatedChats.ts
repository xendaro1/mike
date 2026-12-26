import { useCallback, useEffect, useRef, useState } from "react";
import { PERSONAL_WORKSPACE } from "@mike/client";
import type { Chat } from "../types";
import { listCloudWordChats } from "../api/mikeApi";
import { listLocalWordChats } from "../lib/localWordChats";
import type { WordChatStorageMode } from "../lib/wordChatSettings";
import { WORD_CHAT_HISTORY_CHANGED } from "../lib/wordChatHistoryEvents";
import { reportFault } from "../lib/notify";
import { onSessionRecovered } from "../lib/sessionRefresh";
import { isWorkspaceGoneError } from "../lib/workspaceState";

export interface PaginatedChatsState {
  chats: Chat[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  /** Loads the next page: the list's usual number of chats, or `limit`. */
  loadMore: (limit?: number) => void;
  /** Asks again for the page that failed, or else reloads the list. */
  retry: () => void;
}

const HISTORY_REQUEST_TIMEOUT_MS = 15_000;

/**
 * How many chats a search reads at a time. It may have to go through all of
 * them, so it asks for as many as the server answers with (100, one of which
 * only tells whether there are more).
 */
export const HISTORY_SEARCH_PAGE_SIZE = 99;

export function usePaginatedChats(
  pageSize: number,
  active: boolean,
  documentId: string,
  ownerId: string,
  storageMode: WordChatStorageMode,
  /** "personal" or an organization id: only that workspace's chats. */
  workspace: string = PERSONAL_WORKSPACE,
): PaginatedChatsState {
  const [offset, setOffset] = useState(0);
  const [chats, setChats] = useState<Chat[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [revision, setRevision] = useState(0);
  // Monotonic fetch trigger: loadMore() bumps this so the fetch effect re-runs
  // even when the numeric offset is unchanged (a page that failed is asked for
  // again at the same offset).
  const [requestId, setRequestId] = useState(0);
  // Where the next page starts, and how many chats it asks for.
  const nextOffsetRef = useRef(0);
  const nextLimitRef = useRef(pageSize);
  const requestPendingRef = useRef(false);
  const loadedScopeRef = useRef("");

  useEffect(() => {
    const refresh = (): void => setRevision((current) => current + 1);
    window.addEventListener(WORD_CHAT_HISTORY_CHANGED, refresh);
    return () => window.removeEventListener(WORD_CHAT_HISTORY_CHANGED, refresh);
  }, []);

  useEffect(() => {
    if (!active) return;
    const scope = JSON.stringify([
      documentId,
      ownerId,
      pageSize,
      revision,
      storageMode,
      workspace,
    ]);
    if (loadedScopeRef.current !== scope) {
      loadedScopeRef.current = scope;
      // Clear stale rows BEFORE any early return so a scope switch never
      // leaves the previous document's chats on screen while offset resets.
      setChats([]);
      setHasMore(false);
      if (offset !== 0) {
        setOffset(0);
        return;
      }
    }
    // Chats on this device are Personal, and an organization's are only ever
    // saved to the account: with local storage there is nothing to list here.
    if (storageMode === "local" && workspace !== PERSONAL_WORKSPACE) {
      setChats([]);
      setHasMore(false);
      setError(null);
      setLoading(false);
      setLoadingMore(false);
      requestPendingRef.current = false;
      return;
    }
    const limit = offset === 0 ? pageSize : nextLimitRef.current;
    let cancelled = false;
    const controller = new AbortController();
    let timedOut = false;
    let timeoutId: number | null = null;
    requestPendingRef.current = true;
    if (offset === 0) setLoading(true);
    else setLoadingMore(true);
    setError(null);

    const request =
      storageMode === "cloud"
        ? listCloudWordChats(
            documentId,
            limit + 1,
            offset,
            controller.signal,
            workspace,
          )
        : listLocalWordChats(documentId, ownerId, limit + 1, offset);
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("Chat history took too long to load."));
      }, HISTORY_REQUEST_TIMEOUT_MS);
    });
    void Promise.race([request, timeout])
      .then((items) => {
        if (cancelled) return;
        const next = items ?? [];
        const page = next.slice(0, limit);
        // Counted from the page, not from the list: a page of chats the list
        // already has (new ones pushed them down) must still move on.
        nextOffsetRef.current = offset + page.length;
        setChats((current) => {
          if (offset === 0) return page;
          const known = new Set(current.map((chat) => chat.id));
          return [...current, ...page.filter((chat) => !known.has(chat.id))];
        });
        setHasMore(next.length > limit);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(
          timedOut
            ? "Chat history took too long to load."
            : // The pane moves back to Personal once its organizations are
              // read again (lib/addinWorkspace); until then, say why.
              isWorkspaceGoneError(reason)
              ? "You're no longer a member of this workspace."
              : reportFault(reason, {
                fallback: "Mike couldn't load your chat history. Try again.",
                operation: "word_chat.turn",
              }).message,
        );
      })
      .finally(() => {
        if (timeoutId !== null) window.clearTimeout(timeoutId);
        if (cancelled) return;
        requestPendingRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      });

    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [active, documentId, offset, ownerId, pageSize, requestId, revision, storageMode, workspace]);

  const loadMore = useCallback((limit: number = pageSize): void => {
    if (!active || !hasMore || requestPendingRef.current) return;
    requestPendingRef.current = true;
    nextLimitRef.current = limit;
    setLoadingMore(true);
    // requestId guarantees a fetch even when the next page starts at the
    // current offset (the last request for it failed), where an offset-only
    // effect key would never re-run and the spinner plus requestPendingRef
    // would deadlock all further pagination.
    setRequestId((current) => current + 1);
    setOffset(nextOffsetRef.current);
  }, [active, hasMore, pageSize]);

  const retry = useCallback((): void => {
    // More to load means the first page is in: an older one failed, and the
    // chats already listed stay where they are.
    if (error && hasMore) loadMore(nextLimitRef.current);
    else setRevision((current) => current + 1);
  }, [error, hasMore, loadMore]);

  // A list that failed on an unchecked session reloads once it is back.
  useEffect(() => onSessionRecovered(retry), [retry]);

  return {
    chats,
    loading,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry,
  };
}

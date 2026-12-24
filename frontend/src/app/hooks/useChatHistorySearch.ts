"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Chat } from "@/app/components/shared/types";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";
import { chatActivityAt } from "@/app/lib/chatActivity";
import { listChats } from "@/app/lib/mikeApi";
import { appendUniqueRows, splitOverfetchedPage } from "@/app/lib/paginatedRows";
import { reportFault } from "@/app/lib/userFacingError";

/**
 * A search may have to go through every chat, so it asks for as many as the
 * server answers with at once: 100, one of which only tells whether there are
 * more.
 */
const SEARCH_PAGE_SIZE = 99;

type SearchState = {
    chats: Chat[];
    hasMore: boolean;
    loadingMore: boolean;
    error: string | null;
};
const NOTHING_READ: SearchState = {
    chats: [],
    hasMore: true,
    loadingMore: false,
    error: null,
};

/** One reading of the history; its late answers are dropped once replaced. */
type Reading = {
    pending: boolean;
    cursor: { beforeUpdatedAt: string; beforeId: string } | null;
};
const newReading = (): Reading => ({ pending: false, cursor: null });

/**
 * The chats a history search can match: those the sidebar has loaded, joined
 * by the older ones `loadMore` reads. They are read apart from the sidebar's
 * list, so searching does not lengthen it. What was read is kept from one
 * query to the next, and dropped when the search closes (`active`) or the
 * workspace changes.
 */
export function useChatHistorySearch(active: boolean) {
    const { chats: loaded, hasMoreChats } = useChatHistoryContext();
    const workspace = useWorkspaceParam();
    const [state, setState] = useState(NOTHING_READ);
    const readingRef = useRef(newReading());

    useEffect(
        () => () => {
            readingRef.current = newReading();
            setState(NOTHING_READ);
        },
        [active, workspace],
    );

    const loadMore = useCallback(async () => {
        const reading = readingRef.current;
        if (reading.pending) return;
        reading.pending = true;
        setState((current) => ({ ...current, loadingMore: true, error: null }));
        try {
            const { rows, hasMore } = splitOverfetchedPage(
                await listChats({
                    limit: SEARCH_PAGE_SIZE + 1,
                    workspace,
                    ...reading.cursor,
                }),
                SEARCH_PAGE_SIZE,
            );
            if (reading !== readingRef.current) return;
            const last = rows.at(-1);
            const lastActivity = last && chatActivityAt(last);
            reading.cursor =
                last && lastActivity
                    ? { beforeUpdatedAt: lastActivity, beforeId: last.id }
                    : null;
            setState((current) => ({
                chats: appendUniqueRows(current.chats, rows),
                // Without a cursor the next page would be the first one again.
                hasMore: hasMore && reading.cursor !== null,
                loadingMore: false,
                error: null,
            }));
        } catch (error) {
            if (reading !== readingRef.current) return;
            const { message } = reportFault(error, {
                action: "search your chats",
            });
            setState((current) => ({
                ...current,
                loadingMore: false,
                error: message,
            }));
        } finally {
            reading.pending = false;
        }
    }, [workspace]);

    const chats = useMemo(
        // The app's own rows first: they carry renames and new activity.
        () => appendUniqueRows(loaded ?? [], state.chats),
        [loaded, state.chats],
    );

    return {
        chats,
        // Nothing to look for once the sidebar has every chat.
        hasMore: hasMoreChats && state.hasMore,
        loadingMore: state.loadingMore,
        error: state.error,
        loadMore: useCallback(() => void loadMore(), [loadMore]),
    };
}

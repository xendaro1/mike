"use client";

import { useEffect, type RefObject } from "react";

/** How close to its end a scrolling list counts as being at the end. */
const END_THRESHOLD_PX = 24;

/** Whether a scrolling list shows its end, which one with room to spare does. */
export function isAtListEnd(list: HTMLElement): boolean {
    return (
        list.scrollHeight - list.scrollTop - list.clientHeight <=
        END_THRESHOLD_PX
    );
}

/**
 * Keeps a search over a list that loads in pages honest. The rows are filtered
 * from what is loaded, and a few matches leave nothing to scroll, so scrolling
 * alone would never bring in the pages the other matches are on. While the
 * list shows its end, this asks for the next page, one at a time, until the
 * matches fill the list or there is nothing left to load.
 *
 * Pass `loadMore` only while another page can be asked for: leave it out when
 * nothing is searched for, a page is loading, the last one failed (its Retry
 * starts it again), or every page is in.
 */
export function useLoadWhileSearching(
    listRef: RefObject<HTMLElement | null>,
    loadMore: (() => void) | undefined,
): void {
    // Every render may have changed the rows, and so whether they fill the
    // list. A page being asked for takes `loadMore` away, which ends the run.
    useEffect(() => {
        if (!loadMore || !listRef.current) return;
        if (isAtListEnd(listRef.current)) loadMore();
    });
}

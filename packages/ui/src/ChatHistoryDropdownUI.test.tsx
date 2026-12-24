import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ChatHistoryDropdownUI,
    type ChatHistoryDropdownUIProps,
} from "./ChatHistoryDropdownUI";

function renderMenu(props: Partial<ChatHistoryDropdownUIProps> = {}) {
    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    render(
        <ChatHistoryDropdownUI
            open
            onOpenChange={onOpenChange}
            trigger={<button type="button">History</button>}
            items={[
                { id: "a", title: "Lease review", time: { label: "2m" } },
                { id: "b", title: "NDA triage", current: true },
            ]}
            onSelect={onSelect}
            query=""
            onQueryChange={vi.fn()}
            emptyLabel="No chats yet."
            {...props}
        />,
    );
    return { onSelect, onOpenChange };
}

describe("ChatHistoryDropdownUI", () => {
    it("lists chats as menu items with their time and marks the current one", () => {
        renderMenu();

        expect(
            screen.getByRole("menuitem", { name: /Lease review.*2m/ }),
        ).toBeVisible();
        expect(
            screen.getByRole("menuitem", { name: "NDA triage" }),
        ).toHaveAttribute("aria-current", "page");
        expect(
            screen.getByRole("searchbox", { name: "Search chats" }),
        ).toHaveAttribute("data-dropdown-input", "flush");
    });

    it("closes on select by default and stays open when asked to", () => {
        const first = renderMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Lease review/ }));
        expect(first.onSelect).toHaveBeenCalledWith("a");
        expect(first.onOpenChange).toHaveBeenCalledWith(false);
    });

    it("keeps the menu open for a caller that loads the chat first", () => {
        const { onSelect, onOpenChange } = renderMenu({
            closeOnSelect: false,
            items: [{ id: "a", title: "Lease review", pending: true }],
        });
        fireEvent.click(screen.getByRole("menuitem", { name: /Lease review/ }));

        expect(onSelect).toHaveBeenCalledWith("a");
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(
            screen.getByRole("status", { name: "Opening Lease review" }),
        ).toBeVisible();
    });

    it("shows a failure in place of rows it does not have and retries it", () => {
        const onRetry = vi.fn();
        renderMenu({ items: [], error: "History unavailable", onRetry });

        expect(screen.getByRole("alert")).toHaveTextContent(
            "History unavailable",
        );
        expect(screen.queryByText("No chats yet.")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(onRetry).toHaveBeenCalledOnce();
    });

    it("keeps the rows it has when the next page fails", () => {
        const onRetry = vi.fn();
        const onReachEnd = vi.fn();
        const { onSelect } = renderMenu({
            error: "History unavailable",
            onRetry,
            onReachEnd,
        });

        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent("History unavailable");
        const lastRow = screen.getByRole("menuitem", { name: "NDA triage" });
        expect(
            lastRow.compareDocumentPosition(alert) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        // Retry asks for the page again; scrolling past the failure does not.
        fireEvent.scroll(lastRow.parentElement!);
        expect(onReachEnd).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(onRetry).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole("menuitem", { name: /Lease review/ }));
        expect(onSelect).toHaveBeenCalledWith("a");
    });

    it("shows the loading and empty states", () => {
        const { unmount } = render(
            <ChatHistoryDropdownUI
                open
                onOpenChange={vi.fn()}
                trigger={<button type="button">History</button>}
                items={[]}
                onSelect={vi.fn()}
                query=""
                onQueryChange={vi.fn()}
                emptyLabel="No chats yet."
                loading
            />,
        );
        expect(screen.getByRole("status")).toHaveTextContent("Loading chats…");
        unmount();

        renderMenu({ items: [] });
        expect(screen.getByText("No chats yet.")).toBeVisible();
    });

    it("asks for the next page when the list is scrolled to its end", () => {
        const onReachEnd = vi.fn();
        renderMenu({
            onReachEnd,
            loadingMore: true,
            listProps: { "data-testid": "history-list" },
        });

        fireEvent.scroll(screen.getByTestId("history-list"));
        expect(onReachEnd).toHaveBeenCalledOnce();
        expect(screen.getByText("Loading more chats…")).toBeVisible();
    });

    describe("searching while older chats are still unloaded", () => {
        // jsdom lays nothing out, so by default every list "fits" its box.
        function layOutList(heights: { scroll: number; client: number }) {
            vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
                heights.scroll,
            );
            vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
                heights.client,
            );
        }
        afterEach(() => vi.restoreAllMocks());

        it("asks for the next page when the matches do not fill the list", () => {
            layOutList({ scroll: 60, client: 60 });
            const onReachEnd = vi.fn();
            renderMenu({ query: "lease", onReachEnd });

            expect(onReachEnd).toHaveBeenCalledOnce();
        });

        it("leaves the next page to scrolling once the matches fill the list", () => {
            layOutList({ scroll: 600, client: 192 });
            const onReachEnd = vi.fn();
            renderMenu({ query: "lease", onReachEnd });

            expect(onReachEnd).not.toHaveBeenCalled();
        });

        it.each([
            ["the menu is closed", { open: false }],
            ["nothing is searched for", { query: " " }],
            ["the first page is loading", { loading: true }],
            ["the next page is loading", { loadingMore: true }],
            ["the last page failed", { error: "History unavailable" }],
        ])("does not ask while %s", (_when, props) => {
            const onReachEnd = vi.fn();
            renderMenu({ query: "lease", onReachEnd, ...props });

            expect(onReachEnd).not.toHaveBeenCalled();
        });

        it("says it is still searching until there is nothing more to load", () => {
            const props = {
                open: true,
                onOpenChange: vi.fn(),
                trigger: <button type="button">History</button>,
                items: [],
                onSelect: vi.fn(),
                query: "lease",
                onQueryChange: vi.fn(),
                emptyLabel: "No matches.",
            };
            const { rerender } = render(
                <ChatHistoryDropdownUI {...props} onReachEnd={vi.fn()} />,
            );
            expect(screen.getByRole("status")).toHaveTextContent(
                "Searching older chats…",
            );
            expect(screen.queryByText("No matches.")).toBeNull();

            rerender(<ChatHistoryDropdownUI {...props} />);
            expect(screen.getByText("No matches.")).toBeVisible();
            expect(screen.queryByText("Searching older chats…")).toBeNull();
        });
    });
});

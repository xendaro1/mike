/**
 * The task pane's Chat History search reaches the document's older chats,
 * not only the pages that were scrolled into view. jsdom lays nothing out,
 * so the list always has room for more: it pages until nothing is left.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { listCloudWordChats } = vi.hoisted(() => ({
    listCloudWordChats: vi.fn(),
}));
vi.mock("../../../word-addin/src/taskpane/api/mikeApi", () => ({
    listOrgs: vi.fn(async () => []),
    listCloudWordChats,
}));
vi.mock("../../../word-addin/src/taskpane/lib/notify", () => ({
    notifyInfo: vi.fn(),
    reportFault: (_error: unknown, options: { fallback: string }) => ({
        message: options.fallback,
    }),
}));

import { ChatHistoryList } from "../../../word-addin/src/taskpane/components/history/ChatHistoryList";

const chats = (count: number, titles: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, index) => ({
        id: `chat-${index}`,
        project_id: null,
        user_id: "user-1",
        title: titles[index] ?? `Chat ${index}`,
        created_at: "2026-11-21T10:00:00Z",
    }));

const serve = (all: ReturnType<typeof chats>) =>
    listCloudWordChats.mockImplementation(
        async (_document: string, limit: number, offset: number) =>
            all.slice(offset, offset + limit),
    );

/** [limit, offset] of every page asked for. */
const pages = () =>
    listCloudWordChats.mock.calls.map(([, limit, offset]) => [limit, offset]);

const list = (search: string) => (
    <ChatHistoryList
        pageSize={20}
        search={search}
        onSelect={vi.fn()}
        documentId="document-1"
        ownerId="user-1"
        storageMode="cloud"
    />
);

beforeEach(() => {
    listCloudWordChats.mockReset();
});

describe("searching the task pane's chat history", () => {
    it("finds a chat that no page has loaded yet", async () => {
        serve(chats(150, { 130: "Engagement letter" }));
        const { rerender } = render(list(""));
        await screen.findByRole("button", { name: /Chat 19/ });
        expect(pages()).toEqual([[21, 0]]);

        rerender(list("engagement"));

        expect(
            await screen.findByRole("button", { name: /Engagement letter/ }),
        ).toBeInTheDocument();
        // Larger pages than scrolling asks for: up to the server's 100.
        expect(pages()).toEqual([
            [21, 0],
            [100, 20],
            [100, 119],
        ]);
    });

    it("says there are no matches only once every chat was searched", async () => {
        serve(chats(45));
        const { rerender } = render(list(""));
        await screen.findByRole("button", { name: /Chat 19/ });

        let answer: () => void = () => {};
        const rest = chats(45).slice(20);
        listCloudWordChats.mockReturnValueOnce(
            new Promise((resolve) => (answer = () => resolve(rest))),
        );
        rerender(list("engagement"));

        expect(
            await screen.findByText("Searching older chats…"),
        ).toBeInTheDocument();
        expect(screen.queryByText("No matches found")).not.toBeInTheDocument();
        answer();
        expect(await screen.findByText("No matches found")).toBeInTheDocument();
        expect(pages()).toHaveLength(2);
    });

    it("stops at a failed page and offers Retry", async () => {
        serve(chats(45, { 30: "Engagement letter" }));
        const { rerender } = render(list(""));
        await screen.findByRole("button", { name: /Chat 19/ });

        listCloudWordChats.mockRejectedValueOnce(new Error("offline"));
        rerender(list("engagement"));

        await screen.findByRole("alert");
        expect(pages()).toHaveLength(2);
        await userEvent
            .setup()
            .click(screen.getByRole("button", { name: "Retry" }));
        expect(
            await screen.findByRole("button", { name: /Engagement letter/ }),
        ).toBeInTheDocument();
    });

    it("keeps the matches it has when an older page fails", async () => {
        serve(chats(45, { 3: "Lease A", 30: "Lease B" }));
        const { rerender } = render(list(""));
        await screen.findByRole("button", { name: /Chat 19/ });

        let fail: () => void = () => {};
        listCloudWordChats.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                fail = () => reject(new Error("offline"));
            }),
        );
        rerender(list("lease"));
        await waitFor(() => expect(pages()).toHaveLength(2));
        fail();

        await screen.findByRole("alert");
        expect(screen.getByRole("button", { name: /Lease A/ })).toBeEnabled();
        rerender(list("lease a"));
        expect(screen.getByRole("button", { name: /Lease A/ })).toBeEnabled();
        expect(pages()).toHaveLength(2);

        // Retry asks for the page that failed, and leaves the matches alone.
        rerender(list("lease"));
        await userEvent
            .setup()
            .click(screen.getByRole("button", { name: "Retry" }));
        expect(screen.getByRole("button", { name: /Lease A/ })).toBeEnabled();
        expect(
            await screen.findByRole("button", { name: /Lease B/ }),
        ).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(pages()).toEqual([
            [21, 0],
            [100, 20],
            [100, 20],
        ]);
    });

    it("moves on past a page of chats it already has", async () => {
        // 99 chats are started elsewhere while the search is reading, so the
        // third page answers with rows the second one already brought.
        const all = chats(200, { 170: "Engagement letter" });
        const started = chats(99).map((chat) => ({
            ...chat,
            id: `new-${chat.id}`,
        }));
        listCloudWordChats.mockImplementation(
            async (_document: string, limit: number, offset: number) =>
                (offset < 119 ? all : [...started, ...all]).slice(
                    offset,
                    offset + limit,
                ),
        );
        const { rerender } = render(list(""));
        await screen.findByRole("button", { name: /Chat 19/ });

        rerender(list("engagement"));

        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: /Engagement letter/ }),
            ).toBeInTheDocument(),
        );
        expect(pages().map(([, offset]) => offset)).toEqual([0, 20, 119, 218]);
    });
});

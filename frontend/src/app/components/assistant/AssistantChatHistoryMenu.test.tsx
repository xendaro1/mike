import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Chat } from "@/app/components/shared/types";
import { MikeApiError } from "@/app/lib/mikeApi";
import { AssistantChatHistoryMenu } from "./AssistantChatHistoryMenu";

// Searching the assistant's history has to reach every chat, not only the
// pages the sidebar happens to have loaded. jsdom lays nothing out, so the
// menu's list always has room for more: it pages until nothing is left.

const mocks = vi.hoisted(() => ({
    history: {
        chats: [] as Chat[],
        hasMoreChats: true,
        loadingMoreChats: false,
        loadMoreChats: vi.fn(async () => {}),
    },
    listChats: vi.fn(),
    workspace: "personal",
}));

vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => mocks.history,
}));
vi.mock("@/app/contexts/WorkspaceContext", () => ({
    useWorkspaceParam: () => mocks.workspace,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    listChats: mocks.listChats,
}));

const at = (index: number) =>
    new Date(Date.UTC(2026, 10, 30) - index * 60_000).toISOString();
const makeChat = (index: number, title = `Chat ${index}`): Chat => ({
    id: `chat-${index}`,
    project_id: null,
    user_id: "user-1",
    title,
    created_at: at(index),
    updated_at: at(index),
});

/** GET /chat over `all`: newest first, before the cursor, at most `limit`. */
function serve(all: Chat[]) {
    mocks.listChats.mockImplementation(
        async ({ limit, beforeId }: { limit: number; beforeId?: string }) => {
            const start = beforeId
                ? all.findIndex((chat) => chat.id === beforeId) + 1
                : 0;
            return all.slice(start, start + limit);
        },
    );
}

function renderMenu() {
    const props = {
        onOpenChange: vi.fn(),
        trigger: <button type="button">History</button>,
        currentChatId: "chat-0",
        onLoad: vi.fn(),
    };
    const view = render(<AssistantChatHistoryMenu open {...props} />);
    return {
        ...props,
        rerender: (open = true) =>
            view.rerender(<AssistantChatHistoryMenu open={open} {...props} />),
    };
}

const searchFor = async (text: string) => {
    const user = userEvent.setup();
    const field = screen.getByRole("searchbox", { name: "Search chats" });
    await user.clear(field);
    // One change, as pasted: each keystroke is its own search otherwise.
    await user.click(field);
    await user.paste(text);
    return user;
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspace = "personal";
    mocks.history.chats = Array.from({ length: 20 }, (_, i) => makeChat(i));
    mocks.history.hasMoreChats = true;
});

describe("searching the assistant's chat history", () => {
    it("finds a chat on a page that was never loaded", async () => {
        const all = Array.from({ length: 250 }, (_, i) =>
            makeChat(i, i === 230 ? "Engagement letter" : undefined),
        );
        serve(all);
        const { onLoad } = renderMenu();

        const user = await searchFor("engagement");

        await user.click(
            await screen.findByRole("menuitem", { name: /Engagement letter/ }),
        );
        expect(onLoad).toHaveBeenCalledWith("chat-230");
        // Its own pages, as large as the server allows, from a cursor.
        expect(mocks.listChats.mock.calls.map(([options]) => options)).toEqual([
            { limit: 100, workspace: "personal" },
            {
                limit: 100,
                workspace: "personal",
                beforeUpdatedAt: at(98),
                beforeId: "chat-98",
            },
            {
                limit: 100,
                workspace: "personal",
                beforeUpdatedAt: at(197),
                beforeId: "chat-197",
            },
        ]);
        // The sidebar's own list is not grown by a search.
        expect(mocks.history.loadMoreChats).not.toHaveBeenCalled();
    });

    it("says there are no matches only once every chat was searched", async () => {
        let answer: (chats: Chat[]) => void = () => {};
        mocks.listChats.mockReturnValue(
            new Promise<Chat[]>((resolve) => (answer = resolve)),
        );
        renderMenu();

        await searchFor("engagement");
        expect(screen.getByText("Searching older chats…")).toBeInTheDocument();
        expect(screen.queryByText("No matches.")).not.toBeInTheDocument();

        answer(Array.from({ length: 30 }, (_, i) => makeChat(i)));
        expect(await screen.findByText("No matches.")).toBeInTheDocument();
        expect(mocks.listChats).toHaveBeenCalledTimes(1);
    });

    it("lists a chat once, under the title the app has for it", async () => {
        mocks.history.chats = [makeChat(0, "Renamed lease")];
        serve([makeChat(0, "Old lease"), makeChat(1, "Second lease")]);
        renderMenu();

        await searchFor("lease");

        await screen.findByRole("menuitem", { name: /Second lease/ });
        expect(
            screen.getAllByRole("menuitem").map((row) => row.textContent),
        ).toEqual([
            expect.stringContaining("Renamed lease"),
            expect.stringContaining("Second lease"),
        ]);
    });

    it("asks for nothing when every chat is already loaded", async () => {
        mocks.history.hasMoreChats = false;
        renderMenu();

        await searchFor("engagement");

        expect(screen.getByText("No matches.")).toBeInTheDocument();
        expect(mocks.listChats).not.toHaveBeenCalled();
    });

    it("stops at a failure and searches on when retried", async () => {
        mocks.listChats.mockRejectedValueOnce(
            new MikeApiError({ message: "relation boom", status: 500 }),
        );
        renderMenu();

        const user = await searchFor("engagement");
        expect(await screen.findByRole("alert")).not.toHaveTextContent("boom");
        expect(mocks.listChats).toHaveBeenCalledTimes(1);
        expect(screen.queryByText("No matches.")).not.toBeInTheDocument();

        serve([makeChat(0), makeChat(30, "Engagement letter")]);
        await user.click(screen.getByRole("button", { name: "Retry" }));
        expect(
            await screen.findByRole("menuitem", { name: /Engagement letter/ }),
        ).toBeInTheDocument();
    });

    it("keeps the matches it has when an older page fails", async () => {
        mocks.history.chats = [makeChat(0), makeChat(1, "Lease A")];
        mocks.listChats.mockRejectedValue(
            new MikeApiError({ message: "relation boom", status: 500 }),
        );
        const { onLoad } = renderMenu();

        const user = await searchFor("lease");
        await screen.findByRole("alert");
        expect(
            screen.getByRole("menuitem", { name: /Lease A/ }),
        ).toBeInTheDocument();

        // Another query still searches what is loaded, and asks for nothing.
        await searchFor("lease a");
        expect(
            screen.getByRole("menuitem", { name: /Lease A/ }),
        ).toBeInTheDocument();
        expect(mocks.listChats).toHaveBeenCalledTimes(1);

        await searchFor("lease");
        serve([makeChat(0), makeChat(1, "Lease A"), makeChat(30, "Lease B")]);
        await user.click(screen.getByRole("button", { name: "Retry" }));
        await screen.findByRole("menuitem", { name: /Lease B/ });
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        await user.click(screen.getByRole("menuitem", { name: /Lease A/ }));
        expect(onLoad).toHaveBeenCalledWith("chat-1");
    });

    it("drops an answer for a workspace that is no longer active", async () => {
        let answer: (chats: Chat[]) => void = () => {};
        mocks.listChats.mockReturnValueOnce(
            new Promise<Chat[]>((resolve) => (answer = resolve)),
        );
        const { rerender } = renderMenu();
        await searchFor("engagement");

        serve([makeChat(40, "Engagement for the firm")]);
        mocks.workspace = "org-1";
        rerender();
        answer([makeChat(30, "Personal engagement")]);

        await screen.findByRole("menuitem", { name: /Engagement for the firm/ });
        await waitFor(() =>
            expect(
                screen.queryByRole("menuitem", { name: /Personal engagement/ }),
            ).not.toBeInTheDocument(),
        );
        expect(mocks.listChats).toHaveBeenLastCalledWith({
            limit: 100,
            workspace: "org-1",
        });
    });

    it("reads the chats afresh each time the menu is opened", async () => {
        serve([makeChat(30, "Engagement letter")]);
        const { rerender } = renderMenu();
        await searchFor("engagement");
        await screen.findByRole("menuitem", { name: /Engagement letter/ });

        rerender(false);
        // Deleted from the sidebar in the meantime.
        serve([]);
        rerender(true);

        expect(await screen.findByText("No matches.")).toBeInTheDocument();
        expect(mocks.listChats).toHaveBeenCalledTimes(2);
    });
});

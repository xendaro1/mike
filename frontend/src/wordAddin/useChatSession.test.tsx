/**
 * The task pane's open chat. "Delete device-only chats" also deletes the chat
 * on screen, so the pane must let go of it: a transcript left open would go
 * back into the next turn under the deleted chat's id.
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { clearLocalWordChats } = vi.hoisted(() => ({
    clearLocalWordChats: vi.fn(),
}));
vi.mock("../../../word-addin/src/taskpane/lib/localWordChats", () => ({
    clearLocalWordChats,
}));

import { useChatSession } from "../../../word-addin/src/taskpane/hooks/useChatSession";

const OWNER = "user-1";
const MESSAGES = [
    { id: "message-1", role: "user" as const, content: "Summarise this." },
];

function openChat(storage: "local" | "cloud") {
    const hook = renderHook(() => useChatSession(storage, OWNER));
    act(() =>
        hook.result.current.openChat("chat-1", MESSAGES, "model-1", "low", "turn-1"),
    );
    expect(hook.result.current).toMatchObject({
        chatId: "chat-1",
        chatModel: "model-1",
        chatReasoningLevel: "low",
        chatInSession: true,
        initialMessages: MESSAGES,
        resumeTurnId: "turn-1",
    });
    return hook;
}

beforeEach(() => {
    clearLocalWordChats.mockReset().mockResolvedValue(undefined);
});

describe("deleting device-only chats", () => {
    it("replaces the open device-only chat with a new one", async () => {
        const { result } = openChat("local");
        const openedSession = result.current.chatSessionKey;

        await act(() => result.current.clearLocalChats());

        expect(clearLocalWordChats).toHaveBeenCalledWith(OWNER);
        expect(result.current).toMatchObject({
            chatId: null,
            chatModel: null,
            chatReasoningLevel: null,
            chatInSession: false,
            initialMessages: [],
            resumeTurnId: null,
        });
        // A new session: the panel drops its transcript and any running turn.
        expect(result.current.chatSessionKey).not.toBe(openedSession);
    });

    it("leaves an open cloud chat alone", async () => {
        const { result } = openChat("cloud");
        const openedSession = result.current.chatSessionKey;

        await act(() => result.current.clearLocalChats());

        expect(clearLocalWordChats).toHaveBeenCalledWith(OWNER);
        expect(result.current).toMatchObject({
            chatId: "chat-1",
            initialMessages: MESSAGES,
            chatSessionKey: openedSession,
        });
    });

    it("keeps the chat and passes the failure on when nothing was deleted", async () => {
        const failure = new Error("storage unavailable");
        clearLocalWordChats.mockRejectedValueOnce(failure);
        const { result } = openChat("local");
        const openedSession = result.current.chatSessionKey;

        await act(() =>
            expect(result.current.clearLocalChats()).rejects.toBe(failure),
        );

        expect(result.current).toMatchObject({
            chatId: "chat-1",
            initialMessages: MESSAGES,
            chatSessionKey: openedSession,
        });
    });
});

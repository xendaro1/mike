import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import type { Message } from "../types";
import { clearLocalWordChats } from "../lib/localWordChats";
import type {
  ReasoningLevel,
  WordChatOpenHandler,
  WordChatStorageMode,
} from "../lib/wordChatTypes";

export interface ChatSession {
  /** The conversation boundary: a new value drops the panel's transcript and
   *  abandons a turn it still has running. */
  chatSessionKey: number;
  chatId: string | null;
  chatModel: string | null;
  setChatModel: Dispatch<SetStateAction<string | null>>;
  chatReasoningLevel: ReasoningLevel | null;
  setChatReasoningLevel: Dispatch<SetStateAction<ReasoningLevel | null>>;
  chatInSession: boolean;
  initialMessages: Message[];
  /**
   * The turn the opened chat still has running on the server, if any. The
   * panel attaches to it once its session has mounted; it is per-session, so
   * it travels with `chatSessionKey`.
   */
  resumeTurnId: string | null;
  handleChatIdChange: (chatId: string) => void;
  markChatStarted: () => void;
  openChat: WordChatOpenHandler;
  /** Leaves the open chat for a new, empty one. */
  resetChat: () => void;
  /**
   * Deletes every device-only chat of the account, the open one included. A
   * failed delete rejects and leaves the open chat as it was.
   */
  clearLocalChats: () => Promise<void>;
}

/** Which chat the task pane has open, and how it is opened and left. */
export function useChatSession(
  storageMode: WordChatStorageMode,
  ownerId: string,
): ChatSession {
  const [chatSessionKey, setChatSessionKey] = useState(0);
  const [chatId, setChatId] = useState<string | null>(null);
  const [chatModel, setChatModel] = useState<string | null>(null);
  const [chatReasoningLevel, setChatReasoningLevel] =
    useState<ReasoningLevel | null>(null);
  const [chatInSession, setChatInSession] = useState(false);
  const [initialMessages, setInitialMessages] = useState<Message[]>([]);
  const [resumeTurnId, setResumeTurnId] = useState<string | null>(null);

  const handleChatIdChange = useCallback((nextChatId: string) => {
    setChatId(nextChatId);
    setChatInSession(true);
  }, []);
  const markChatStarted = useCallback(() => setChatInSession(true), []);

  const openChat: WordChatOpenHandler = (
    selectedChatId,
    messages,
    model,
    reasoningLevel,
    activeTurnId,
  ): void => {
    setChatId(selectedChatId);
    setChatModel(model);
    setChatReasoningLevel(reasoningLevel);
    setChatInSession(true);
    setInitialMessages(messages);
    setResumeTurnId(activeTurnId ?? null);
    setChatSessionKey((current) => current + 1);
  };

  const resetChat = (): void => {
    setChatId(null);
    setChatModel(null);
    setChatReasoningLevel(null);
    setChatInSession(false);
    setInitialMessages([]);
    setResumeTurnId(null);
    setChatSessionKey((current) => current + 1);
  };

  const clearLocalChats = async (): Promise<void> => {
    await clearLocalWordChats(ownerId);
    // The open chat was one of them. Left on screen, its transcript would go
    // out with the next message, which would save it under the same id again.
    if (storageMode === "local") resetChat();
  };

  return {
    chatSessionKey,
    chatId,
    chatModel,
    setChatModel,
    chatReasoningLevel,
    setChatReasoningLevel,
    chatInSession,
    initialMessages,
    resumeTurnId,
    handleChatIdChange,
    markChatStarted,
    openChat,
    resetChat,
    clearLocalChats,
  };
}

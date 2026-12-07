import type { Socket } from "socket.io-client";

import type { DndAck, DndSession, OutboxItem, OutboxPayload } from "./types";

const flushing = new WeakMap<Socket, boolean>();
const enqueueQueues = new WeakMap<Window, Promise<void>>();

const storageKey = (session: DndSession) =>
  `dnd-outbox:${session.roomId}:${session.characterId || "gm"}`;

export const readOutbox = (win: Window, session: DndSession): OutboxItem[] => {
  try {
    const value = JSON.parse(
      win.localStorage.getItem(storageKey(session)) || "[]",
    );
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

const writeOutbox = (win: Window, session: DndSession, items: OutboxItem[]) => {
  if (items.length) {
    win.localStorage.setItem(storageKey(session), JSON.stringify(items));
  } else {
    win.localStorage.removeItem(storageKey(session));
  }
};

const fingerprint = async (win: Window, payload: OutboxPayload["payload"]) => {
  const Encoder = (win as unknown as { TextEncoder: typeof TextEncoder })
    .TextEncoder;
  const bytes = new Encoder().encode(JSON.stringify(payload));
  const digest = await win.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

export const enqueueSheetEvent = (
  win: Window,
  session: DndSession,
  event: OutboxPayload,
): Promise<void> => {
  const previous = enqueueQueues.get(win) || Promise.resolve();
  const enqueue = previous
    .catch(() => {})
    .then(async () => {
      const item: OutboxItem = {
        ...event,
        fingerprint: await fingerprint(win, event.payload),
      };
      const items = readOutbox(win, session);
      if (!items.some((entry) => entry.fingerprint === item.fingerprint)) {
        items.push(item);
        writeOutbox(win, session, items);
      }
    });
  enqueueQueues.set(win, enqueue);
  return enqueue.finally(() => {
    if (enqueueQueues.get(win) === enqueue) {
      enqueueQueues.delete(win);
    }
  });
};

export const flushOutbox = async (
  win: Window,
  session: DndSession,
  socket: Socket,
) => {
  if (!socket.connected || flushing.get(socket)) {
    return;
  }
  flushing.set(socket, true);
  try {
    let items = readOutbox(win, session);
    while (items.length && socket.connected) {
      const item = items[0];
      const ack = await socket
        .timeout(5000)
        .emitWithAck(item.type === "health" ? "dnd:health" : "dnd:roll", {
          ...item.payload,
          fingerprint: item.fingerprint,
        })
        .catch((): DndAck => ({ ok: false, error: "Нет соединения" }));
      if (!ack?.ok) {
        break;
      }
      items = readOutbox(win, session).filter(
        (entry) => entry.fingerprint !== item.fingerprint,
      );
      writeOutbox(win, session, items);
    }
  } finally {
    flushing.set(socket, false);
  }
};

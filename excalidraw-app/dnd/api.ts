import type { DndRoomState, DndSession } from "./types";

export const dndFetch = async <T>(
  win: Window,
  path: string,
  session?: DndSession,
  init?: RequestInit,
): Promise<T> => {
  const response = await win.fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(session ? { authorization: `Bearer ${session.token}` } : {}),
      ...init?.headers,
    },
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || `HTTP ${response.status}`) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return body as T;
};

export const getRoomState = (win: Window, session: DndSession) =>
  dndFetch<DndRoomState>(
    win,
    `/api/dnd/rooms/${session.roomId}/state`,
    session,
  );

export const getSheetUrl = (
  win: Window,
  session: DndSession,
  characterId: string,
) =>
  dndFetch<{ url: string }>(
    win,
    `/api/dnd/rooms/${session.roomId}/sheet/${characterId}`,
    session,
  );

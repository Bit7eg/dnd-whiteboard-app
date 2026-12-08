import type { DndRoomState, DndSession } from "./types";

export const dndFetch = async <T>(
  win: Window,
  path: string,
  init?: RequestInit,
): Promise<T> => {
  const response = await win.fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body
        ? {
            "content-type": "application/json",
            "x-dnd-request": "same-origin",
          }
        : {}),
      ...init?.headers,
    },
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(
      body.error || `HTTP ${response.status}`,
    ) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return body as T;
};

export const getCurrentSession = (win: Window) =>
  dndFetch<DndSession>(win, "/api/dnd/auth/session");

export const getRoomState = (win: Window, session: DndSession) =>
  dndFetch<DndRoomState>(
    win,
    `/api/dnd/boards/${encodeURIComponent(session.roomId)}/state`,
  );

export const getSheetUrl = (
  win: Window,
  session: DndSession,
  characterId: string,
) =>
  dndFetch<{ url: string }>(
    win,
    `/api/dnd/boards/${encodeURIComponent(
      session.roomId,
    )}/sheet/${encodeURIComponent(characterId)}`,
  );

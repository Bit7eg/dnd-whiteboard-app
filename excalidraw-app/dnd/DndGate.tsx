import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { dndFetch, getRoomState } from "./api";
import type { DndRole, DndSession } from "./types";

import "./DndGate.scss";

const savedSessionKey = (roomId: string) => `dnd-session:${roomId}`;

export const DndGate = ({
  children,
}: {
  children: (session: DndSession) => ReactNode;
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [session, setSession] = useState<DndSession | null>(null);
  const [checking, setChecking] = useState(true);
  const [roomId, setRoomId] = useState("demo");
  const [role, setRole] = useState<DndRole>("gm");
  const [accessKey, setAccessKey] = useState(import.meta.env.DEV ? "gm-key" : "");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win) {
      return;
    }
    const stored = win.sessionStorage.getItem(savedSessionKey("demo"));
    if (!stored) {
      setChecking(false);
      return;
    }
    try {
      const saved = JSON.parse(stored) as DndSession;
      getRoomState(win, saved)
        .then(() => {
          win.history.replaceState(
            {},
            "",
            `${win.location.pathname}${win.location.search}#room=${saved.roomId},${saved.collabKey}`,
          );
          setSession(saved);
        })
        .catch(() => win.sessionStorage.removeItem(savedSessionKey(saved.roomId)))
        .finally(() => setChecking(false));
    } catch {
      win.sessionStorage.removeItem(savedSessionKey("demo"));
      setChecking(false);
    }
  }, []);

  const selectRole = (nextRole: DndRole) => {
    setRole(nextRole);
    setAccessKey(import.meta.env.DEV ? `${nextRole}-key` : "");
    setError("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win || !roomId.trim() || !accessKey) {
      setError("Укажите комнату и ключ доступа.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const nextSession = await dndFetch<DndSession>(
        win,
        `/api/dnd/rooms/${encodeURIComponent(roomId.trim())}/join`,
        undefined,
        {
          method: "POST",
          body: JSON.stringify({ role, accessKey }),
        },
      );
      win.sessionStorage.setItem(
        savedSessionKey(nextSession.roomId),
        JSON.stringify(nextSession),
      );
      win.history.replaceState(
        {},
        "",
        `${win.location.pathname}${win.location.search}#room=${nextSession.roomId},${nextSession.collabKey}`,
      );
      setSession(nextSession);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Не удалось войти");
    } finally {
      setSubmitting(false);
    }
  };

  if (session) {
    return <>{children(session)}</>;
  }

  return (
    <div className="dnd-gate" ref={rootRef}>
      <main className="dnd-gate__panel">
        <div className="dnd-gate__sigil" aria-hidden="true">20</div>
        <p className="dnd-gate__overline">САМОСТОЯТЕЛЬНЫЙ СТОЛ · EXCALIDRAW + LSS</p>
        <h1>Dungeons &amp; Dragons</h1>
        <p className="dnd-gate__lead">
          Общая карта для мастера и игроков. Листы и броски остаются связаны с персонажами.
        </p>
        {checking ? (
          <p className="dnd-gate__status" role="status">Восстанавливаем сессию…</p>
        ) : (
          <form onSubmit={submit}>
            <label className="dnd-gate__field">
              <span>Комната</span>
              <input
                value={roomId}
                onChange={(event) => setRoomId(event.target.value)}
                autoComplete="off"
                required
              />
            </label>
            <fieldset className="dnd-gate__roles">
              <legend>Ваша роль</legend>
              <button
                type="button"
                className={role === "gm" ? "is-active" : ""}
                onClick={() => selectRole("gm")}
                aria-pressed={role === "gm"}
              >
                Мастер
              </button>
              <button
                type="button"
                className={role === "player" ? "is-active" : ""}
                onClick={() => selectRole("player")}
                aria-pressed={role === "player"}
              >
                Игрок
              </button>
            </fieldset>
            <label className="dnd-gate__field">
              <span>Ключ доступа</span>
              <input
                type="password"
                value={accessKey}
                onChange={(event) => setAccessKey(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            {error && <p className="dnd-gate__error" role="alert">{error}</p>}
            <button className="dnd-gate__submit" type="submit" disabled={submitting}>
              {submitting ? "Подключаем…" : "Войти за стол"}
            </button>
          </form>
        )}
        <p className="dnd-gate__footnote">
          Для локального запуска: gm-key / player-key. В production ключи задаются на сервере.
        </p>
      </main>
    </div>
  );
};

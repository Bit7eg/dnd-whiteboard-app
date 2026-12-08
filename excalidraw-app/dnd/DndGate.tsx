import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { dndFetch, getCurrentSession } from "./api";
import { OwnerPanel } from "./OwnerPanel";
import type { DndSession } from "./types";

import "./DndGate.scss";

export const DndGate = ({
  children,
}: {
  children: (session: DndSession) => ReactNode;
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [session, setSession] = useState<DndSession | null>(null);
  const [checking, setChecking] = useState(true);
  const [ownerMode, setOwnerMode] = useState(false);
  const [boardName, setBoardName] = useState("demo");
  const [login, setLogin] = useState(import.meta.env.DEV ? "Gamemaster" : "");
  const [password, setPassword] = useState(import.meta.env.DEV ? "gm-key" : "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win) {
      return;
    }
    if (win.location.pathname === "/owner") {
      setOwnerMode(true);
      setChecking(false);
      return;
    }
    getCurrentSession(win)
      .then((saved) => {
        win.history.replaceState(
          {},
          "",
          `${win.location.pathname}${win.location.search}#room=${saved.roomId},${saved.collabKey}`,
        );
        setSession(saved);
      })
      .catch(() => setSession(null))
      .finally(() => setChecking(false));
  }, []);

  const submitLogin = async (event: FormEvent) => {
    event.preventDefault();
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win || !boardName.trim() || !login.trim() || !password) {
      setError("Укажите название доски, логин и пароль.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const nextSession = await dndFetch<DndSession>(
        win,
        "/api/dnd/auth/login",
        {
          method: "POST",
          body: JSON.stringify({ boardName, login, password }),
        },
      );
      win.history.replaceState(
        {},
        "",
        `${win.location.pathname}${win.location.search}#room=${nextSession.roomId},${nextSession.collabKey}`,
      );
      setCurrentPassword(nextSession.mustChangePassword ? password : "");
      setSession(nextSession);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Не удалось войти");
    } finally {
      setSubmitting(false);
    }
  };

  const submitPasswordChange = async (event: FormEvent) => {
    event.preventDefault();
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win || !session) {
      return;
    }
    if (newPassword !== confirmation) {
      setError("Новый пароль и подтверждение не совпадают.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const nextSession = await dndFetch<DndSession>(
        win,
        "/api/dnd/auth/change-password",
        {
          method: "POST",
          body: JSON.stringify({
            currentPassword,
            newPassword,
          }),
        },
      );
      setSession(nextSession);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось сменить пароль",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (ownerMode) {
    return <OwnerPanel />;
  }

  if (session && !session.mustChangePassword) {
    return <>{children(session)}</>;
  }

  return (
    <div className="dnd-gate" ref={rootRef}>
      <main className="dnd-gate__panel">
        <div className="dnd-gate__sigil" aria-hidden="true">
          20
        </div>
        <p className="dnd-gate__overline">
          САМОСТОЯТЕЛЬНЫЙ СТОЛ · EXCALIDRAW + LSS
        </p>
        <h1>Dungeons &amp; Dragons</h1>
        <p className="dnd-gate__lead">
          {session?.mustChangePassword
            ? `Доска «${session.boardName}». Замените временный пароль мастера перед началом работы.`
            : "Войдите на свою доску. Название, логин и пароль выдаёт мастер или владелец сервера."}
        </p>
        {checking ? (
          <p className="dnd-gate__status" role="status">
            Восстанавливаем сессию…
          </p>
        ) : session?.mustChangePassword ? (
          <form onSubmit={submitPasswordChange}>
            <label className="dnd-gate__field">
              <span>Временный пароль</span>
              <input
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <label className="dnd-gate__field">
              <span>Новый постоянный пароль</span>
              <input
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                minLength={10}
                maxLength={128}
                required
              />
            </label>
            <label className="dnd-gate__field">
              <span>Повторите новый пароль</span>
              <input
                type="password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="new-password"
                minLength={10}
                maxLength={128}
                required
              />
            </label>
            {error && (
              <p className="dnd-gate__error" role="alert">
                {error}
              </p>
            )}
            <button
              className="dnd-gate__submit"
              type="submit"
              disabled={submitting}
            >
              {submitting ? "Сохраняем…" : "Установить пароль и войти"}
            </button>
          </form>
        ) : (
          <form onSubmit={submitLogin}>
            <label className="dnd-gate__field">
              <span>Название доски</span>
              <input
                value={boardName}
                onChange={(event) => setBoardName(event.target.value)}
                autoComplete="off"
                required
              />
            </label>
            <label className="dnd-gate__field">
              <span>Логин</span>
              <input
                value={login}
                onChange={(event) => setLogin(event.target.value)}
                autoComplete="username"
                required
              />
            </label>
            <label className="dnd-gate__field">
              <span>Пароль</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            {error && (
              <p className="dnd-gate__error" role="alert">
                {error}
              </p>
            )}
            <button
              className="dnd-gate__submit"
              type="submit"
              disabled={submitting}
            >
              {submitting ? "Подключаем…" : "Войти за стол"}
            </button>
          </form>
        )}
        {!session?.mustChangePassword && (
          <p className="dnd-gate__footnote">
            {import.meta.env.DEV
              ? "Локальная доска demo: Gamemaster / gm-key или player / player-key."
              : "Доступ к доске настраивает её мастер."}{" "}
            <a href="/owner">Панель владельца сервера</a>
          </p>
        )}
      </main>
    </div>
  );
};

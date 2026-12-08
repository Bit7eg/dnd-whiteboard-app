import { useRef, useState } from "react";
import type { FormEvent } from "react";

import { dndFetch } from "./api";
import type { DndOwnerBoard } from "./types";

export const OwnerPanel = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [ownerKey, setOwnerKey] = useState(
    import.meta.env.DEV ? "owner-key" : "",
  );
  const [boards, setBoards] = useState<DndOwnerBoard[] | null>(null);
  const [boardName, setBoardName] = useState("");
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const [resetBoardId, setResetBoardId] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const ownerFetch = async <T,>(path: string, init?: RequestInit) => {
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win) {
      throw new Error("Окно браузера недоступно.");
    }
    return dndFetch<T>(win, path, {
      ...init,
      headers: { authorization: `Bearer ${ownerKey}`, ...init?.headers },
    });
  };

  const refresh = async (event?: FormEvent) => {
    event?.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      setBoards(await ownerFetch<DndOwnerBoard[]>("/api/dnd/owner/boards"));
    } catch (caught) {
      setBoards(null);
      setError(caught instanceof Error ? caught.message : "Не удалось войти");
    } finally {
      setSubmitting(false);
    }
  };

  const createBoard = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const board = await ownerFetch<DndOwnerBoard>("/api/dnd/owner/boards", {
        method: "POST",
        body: JSON.stringify({ name: boardName, temporaryPassword }),
      });
      setBoards((current) => [...(current || []), board]);
      setNotice(
        `Доска «${board.name}» создана. Передайте мастеру название доски, логин Gamemaster и временный пароль: ${temporaryPassword}`,
      );
      setBoardName("");
      setTemporaryPassword("");
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось создать доску",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const resetGm = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const board = await ownerFetch<DndOwnerBoard>(
        `/api/dnd/owner/boards/${encodeURIComponent(resetBoardId)}/reset-gm`,
        {
          method: "POST",
          body: JSON.stringify({ temporaryPassword: resetPassword }),
        },
      );
      setNotice(
        `Для доски «${board.name}» установлен новый временный пароль Gamemaster: ${resetPassword}`,
      );
      setResetBoardId("");
      setResetPassword("");
      setBoards(await ownerFetch<DndOwnerBoard[]>("/api/dnd/owner/boards"));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось сбросить пароль",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dnd-gate dnd-owner" ref={rootRef}>
      <main className="dnd-gate__panel">
        <p className="dnd-gate__overline">ЛОКАЛЬНОЕ УПРАВЛЕНИЕ СЕРВЕРОМ</p>
        <h1>Владелец сервера</h1>
        <p className="dnd-gate__lead">
          Создание досок и сброс паролей мастеров доступны только с этого
          устройства.
        </p>
        {boards === null ? (
          <form onSubmit={refresh}>
            <label className="dnd-gate__field">
              <span>Ключ владельца сервера</span>
              <input
                type="password"
                value={ownerKey}
                onChange={(event) => setOwnerKey(event.target.value)}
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
              {submitting ? "Проверяем…" : "Открыть панель"}
            </button>
          </form>
        ) : (
          <div className="dnd-owner__workspace">
            <section>
              <h2>Новая доска</h2>
              <form onSubmit={createBoard}>
                <label className="dnd-gate__field">
                  <span>Название доски</span>
                  <input
                    value={boardName}
                    onChange={(event) => setBoardName(event.target.value)}
                    minLength={2}
                    maxLength={80}
                    required
                  />
                </label>
                <label className="dnd-gate__field">
                  <span>Временный пароль Gamemaster</span>
                  <input
                    type="password"
                    value={temporaryPassword}
                    onChange={(event) =>
                      setTemporaryPassword(event.target.value)
                    }
                    autoComplete="new-password"
                    minLength={10}
                    maxLength={128}
                    required
                  />
                </label>
                <button
                  className="dnd-gate__submit"
                  type="submit"
                  disabled={submitting}
                >
                  Создать доску
                </button>
              </form>
            </section>
            <section>
              <h2>Доски сервера</h2>
              {boards.length === 0 ? (
                <p>Досок пока нет.</p>
              ) : (
                <ul className="dnd-owner__boards">
                  {boards.map((board) => (
                    <li key={board.id}>
                      <div>
                        <strong>{board.name}</strong>
                        <span>
                          Игроков: {board.playerCount}
                          {board.mustChangePassword
                            ? " · ожидается смена пароля"
                            : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setResetBoardId(board.id)}
                      >
                        Сбросить мастера
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {resetBoardId && (
              <form className="dnd-owner__reset" onSubmit={resetGm}>
                <h2>Сброс Gamemaster</h2>
                <label className="dnd-gate__field">
                  <span>Новый временный пароль</span>
                  <input
                    type="password"
                    value={resetPassword}
                    onChange={(event) => setResetPassword(event.target.value)}
                    autoComplete="new-password"
                    minLength={10}
                    maxLength={128}
                    required
                  />
                </label>
                <button
                  className="dnd-gate__submit"
                  type="submit"
                  disabled={submitting}
                >
                  Установить временный пароль
                </button>
                <button type="button" onClick={() => setResetBoardId("")}>
                  Отмена
                </button>
              </form>
            )}
          </div>
        )}
        {notice && (
          <p className="dnd-owner__notice" role="status">
            {notice}
          </p>
        )}
        {error && boards !== null && (
          <p className="dnd-gate__error" role="alert">
            {error}
          </p>
        )}
        <p className="dnd-gate__footnote">
          <a href="/">Вернуться ко входу на доску</a>
        </p>
      </main>
    </div>
  );
};

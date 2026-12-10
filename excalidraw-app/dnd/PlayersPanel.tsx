import { useCallback, useEffect, useState } from "react";

import { dndFetch } from "./api";
import { readAvatar } from "./avatar";
import { LssControls } from "./LssControls";

import type { FormEvent } from "react";
import type { DndPlayer, DndSession } from "./types";

export const PlayersPanel = ({
  win,
  session,
  onClose,
  onBoardRenamed,
}: {
  win: Window;
  session: DndSession;
  onClose: () => void;
  onBoardRenamed: (name: string) => void;
}) => {
  const [players, setPlayers] = useState<DndPlayer[]>([]);
  const [boardName, setBoardName] = useState(session.boardName);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [characterName, setCharacterName] = useState("");
  const [role, setRole] = useState<"player" | "trusted">("player");
  const [sheetUrl, setSheetUrl] = useState("");
  const [avatarData, setAvatarData] = useState("");
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [credentials, setCredentials] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const boardPath = `/api/dnd/boards/${encodeURIComponent(session.roomId)}`;
  const loadPlayers = useCallback(async () => {
    try {
      setPlayers(await dndFetch<DndPlayer[]>(win, `${boardPath}/players`));
      setError("");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось загрузить игроков",
      );
    } finally {
      setLoading(false);
    }
  }, [boardPath, win]);

  useEffect(() => {
    void loadPlayers();
  }, [loadPlayers]);

  const resetForm = () => {
    setEditingId(null);
    setLogin("");
    setPassword("");
    setCharacterName("");
    setRole("player");
    setSheetUrl("");
    setAvatarData("");
    setRemoveAvatar(false);
  };

  const editPlayer = (player: DndPlayer) => {
    setEditingId(player.id);
    setLogin(player.login);
    setPassword("");
    setCharacterName(player.characterName);
    setRole(player.role);
    setSheetUrl(player.sheetUrl);
    setAvatarData("");
    setRemoveAvatar(false);
    setCredentials("");
    setError("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setCredentials("");
    try {
      const payload: Record<string, unknown> = {
        login,
        characterName,
        role,
        sheetUrl,
        avatarData: avatarData || undefined,
        removeAvatar,
      };
      if (!editingId || password) {
        payload.password = password;
      }
      await dndFetch<DndPlayer>(
        win,
        editingId
          ? `${boardPath}/players/${encodeURIComponent(editingId)}`
          : `${boardPath}/players`,
        {
          method: editingId ? "PATCH" : "POST",
          body: JSON.stringify(payload),
        },
      );
      if (password) {
        setCredentials(
          `Данные для игрока: логин ${login}, пароль ${password}. После закрытия этого сообщения пароль будет доступен только через новый сброс.`,
        );
      }
      resetForm();
      await loadPlayers();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось сохранить игрока",
      );
    } finally {
      setSaving(false);
    }
  };

  const deletePlayer = async (player: DndPlayer) => {
    if (!win.confirm(`Удалить игрока ${player.login} и его токен с доски?`)) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      await dndFetch(
        win,
        `${boardPath}/players/${encodeURIComponent(player.id)}`,
        {
          method: "DELETE",
          body: JSON.stringify({}),
        },
      );
      if (editingId === player.id) {
        resetForm();
      }
      await loadPlayers();
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось удалить игрока",
      );
    } finally {
      setSaving(false);
    }
  };

  const renameBoard = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await dndFetch<{ name: string }>(win, boardPath, {
        method: "PATCH",
        body: JSON.stringify({ name: boardName }),
      });
      onBoardRenamed(result.name);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось переименовать доску",
      );
    } finally {
      setSaving(false);
    }
  };

  const editingAvatar = players.find(
    (player) => player.id === editingId,
  )?.avatarUrl;

  return (
    <div className="dnd-players-backdrop" onClick={onClose}>
      <section
        className="dnd-players"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dnd-players-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dnd-players__header">
          <div>
            <h2 id="dnd-players-title">Доска и игроки</h2>
            <p>Индивидуальные доступы, листы и изображения токенов.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть управление игроками"
            autoFocus
          >
            ×
          </button>
        </header>

        <div className="dnd-players__content">
          <form className="dnd-players__board-name" onSubmit={renameBoard}>
            <label>
              Название доски
              <input
                value={boardName}
                onChange={(event) => setBoardName(event.target.value)}
                minLength={2}
                maxLength={80}
                required
              />
            </label>
            <button type="submit" disabled={saving}>
              Переименовать
            </button>
          </form>

          <LssControls win={win} session={session} />

          <section className="dnd-players__list" aria-label="Игроки доски">
            <h3>Участники</h3>
            {loading ? (
              <p>Загружаем игроков…</p>
            ) : players.length === 0 ? (
              <p>Игроков пока нет. Добавьте первого с помощью формы ниже.</p>
            ) : (
              <ul>
                {players.map((player) => (
                  <li key={player.id} data-testid={`player-${player.login}`}>
                    {player.avatarUrl ? (
                      <img src={player.avatarUrl} alt="" />
                    ) : (
                      <span
                        className="dnd-players__placeholder"
                        aria-hidden="true"
                      >
                        {player.characterName.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <div>
                      <strong>{player.characterName}</strong>
                      <span>
                        {player.login} ·{" "}
                        {player.role === "trusted"
                          ? "Доверенный игрок"
                          : "Обычный игрок"}{" "}
                        · {player.characterId}
                      </span>
                    </div>
                    <button type="button" onClick={() => editPlayer(player)}>
                      Изменить
                    </button>
                    <button
                      type="button"
                      onClick={() => void deletePlayer(player)}
                      disabled={saving}
                    >
                      Удалить
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <form className="dnd-players__form" onSubmit={submit}>
            <h3>{editingId ? "Изменить игрока" : "Добавить игрока"}</h3>
            <div className="dnd-players__form-grid">
              <label>
                Логин
                <input
                  value={login}
                  onChange={(event) => setLogin(event.target.value)}
                  autoComplete="off"
                  minLength={3}
                  maxLength={32}
                  required
                />
              </label>
              <label>
                {editingId ? "Новый пароль (если нужен сброс)" : "Пароль"}
                <input
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="new-password"
                  minLength={10}
                  maxLength={128}
                  required={!editingId}
                />
              </label>
              <label>
                Имя персонажа
                <input
                  value={characterName}
                  onChange={(event) => setCharacterName(event.target.value)}
                  maxLength={80}
                  required
                />
              </label>
              <label>
                Роль
                <select
                  value={role}
                  onChange={(event) =>
                    setRole(event.target.value as "player" | "trusted")
                  }
                >
                  <option value="player">Обычный игрок</option>
                  <option value="trusted">Доверенный игрок</option>
                </select>
              </label>
              <label className="dnd-players__sheet-url">
                Ссылка на лист Long Story Short
                <input
                  value={sheetUrl}
                  onChange={(event) => setSheetUrl(event.target.value)}
                  placeholder="https://longstoryshort.app/iframe/characters/digital/…"
                  required
                />
              </label>
              <label className="dnd-players__sheet-url">
                Изображение токена
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file) {
                      return;
                    }
                    try {
                      setAvatarData(await readAvatar(win, file));
                      setRemoveAvatar(false);
                      setError("");
                    } catch (caught) {
                      setError(
                        caught instanceof Error
                          ? caught.message
                          : "Ошибка изображения",
                      );
                      event.target.value = "";
                    }
                  }}
                />
              </label>
            </div>
            {(avatarData || (editingId && !removeAvatar && editingAvatar)) && (
              <div className="dnd-players__avatar-preview">
                <img
                  src={avatarData || editingAvatar || ""}
                  alt="Предпросмотр токена"
                />
                <button
                  type="button"
                  onClick={() => {
                    setAvatarData("");
                    setRemoveAvatar(true);
                  }}
                >
                  Убрать изображение
                </button>
              </div>
            )}
            <div className="dnd-players__form-actions">
              <button className="is-primary" type="submit" disabled={saving}>
                {saving
                  ? "Сохраняем…"
                  : editingId
                  ? "Сохранить изменения"
                  : "Добавить игрока"}
              </button>
              {editingId && (
                <button type="button" onClick={resetForm}>
                  Отменить редактирование
                </button>
              )}
            </div>
          </form>

          {credentials && (
            <p className="dnd-players__credentials" role="status">
              {credentials}
            </p>
          )}
          {error && (
            <p className="dnd-players__error" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
    </div>
  );
};

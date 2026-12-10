import { useCallback, useEffect, useRef, useState } from "react";

import { dndFetch } from "./api";
import { readAvatar } from "./avatar";

import type { FormEvent } from "react";
import type { DndManagedCharacter, DndSession } from "./types";

export const CharactersPanel = ({
  win,
  session,
  initialEditId,
  onClose,
}: {
  win: Window;
  session: DndSession;
  initialEditId: string | null;
  onClose: () => void;
}) => {
  const [characters, setCharacters] = useState<DndManagedCharacter[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [sheetUrl, setSheetUrl] = useState("");
  const [avatarData, setAvatarData] = useState("");
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const initialHandledRef = useRef(false);

  const boardPath = `/api/dnd/boards/${encodeURIComponent(session.roomId)}`;
  const editCharacter = useCallback((character: DndManagedCharacter) => {
    setEditingId(character.id);
    setName(character.name);
    setSheetUrl(character.sheetUrl || "");
    setAvatarData("");
    setRemoveAvatar(false);
    setError("");
  }, []);

  const loadCharacters = useCallback(async () => {
    try {
      const result = await dndFetch<DndManagedCharacter[]>(
        win,
        `${boardPath}/characters`,
      );
      setCharacters(result);
      setError("");
      if (initialEditId && !initialHandledRef.current) {
        initialHandledRef.current = true;
        const initial = result.find(
          (character) => character.id === initialEditId,
        );
        if (initial) {
          editCharacter(initial);
        }
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось загрузить персонажей",
      );
    } finally {
      setLoading(false);
    }
  }, [boardPath, editCharacter, initialEditId, win]);

  useEffect(() => {
    void loadCharacters();
  }, [loadCharacters]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setSheetUrl("");
    setAvatarData("");
    setRemoveAvatar(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingId) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      await dndFetch<DndManagedCharacter>(
        win,
        `${boardPath}/characters/${encodeURIComponent(editingId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            name,
            sheetUrl,
            avatarData: avatarData || undefined,
            removeAvatar,
          }),
        },
      );
      resetForm();
      await loadCharacters();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось сохранить персонажа",
      );
    } finally {
      setSaving(false);
    }
  };

  const deleteCharacter = async (character: DndManagedCharacter) => {
    if (
      !win.confirm(
        `Удалить токен «${character.name}»? Его лист в Long Story Short не изменится.`,
      )
    ) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      await dndFetch(
        win,
        `${boardPath}/characters/${encodeURIComponent(character.id)}`,
        { method: "DELETE", body: JSON.stringify({}) },
      );
      if (editingId === character.id) {
        resetForm();
      }
      await loadCharacters();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось удалить персонажа",
      );
    } finally {
      setSaving(false);
    }
  };

  const editingAvatar = characters.find(
    (character) => character.id === editingId,
  )?.avatarUrl;

  return (
    <div className="dnd-players-backdrop" onClick={onClose}>
      <section
        className="dnd-players dnd-characters"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dnd-characters-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dnd-players__header">
          <div>
            <h2 id="dnd-characters-title">Персонажи мастера</h2>
            <p>Токены без отдельного входа для игрока.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть управление персонажами"
            autoFocus
          >
            ×
          </button>
        </header>

        <div className="dnd-players__content">
          <section className="dnd-players__list" aria-label="Персонажи мастера">
            {loading ? (
              <p>Загружаем персонажей…</p>
            ) : characters.length === 0 ? (
              <p>
                Здесь появятся токены, созданные кнопкой «+ Персонаж». Токены
                игроков настраиваются в разделе «Игроки».
              </p>
            ) : (
              <ul>
                {characters.map((character) => (
                  <li
                    key={character.id}
                    data-testid={`character-${character.id}`}
                  >
                    {character.avatarUrl ? (
                      <img src={character.avatarUrl} alt="" />
                    ) : (
                      <span
                        className="dnd-players__placeholder"
                        aria-hidden="true"
                      >
                        {character.name.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <div>
                      <strong>{character.name}</strong>
                      <span>
                        {character.sheetUrl
                          ? character.id
                          : "Лист Long Story Short не привязан"}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => editCharacter(character)}
                    >
                      Изменить
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteCharacter(character)}
                      disabled={saving}
                    >
                      Удалить
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {editingId && (
            <form className="dnd-players__form" onSubmit={submit}>
              <h3>Настроить токен</h3>
              <div className="dnd-players__form-grid">
                <label>
                  Имя персонажа
                  <input
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={80}
                    required
                  />
                </label>
                <label className="dnd-players__sheet-url">
                  Ссылка на лист Long Story Short (необязательно)
                  <input
                    value={sheetUrl}
                    onChange={(event) => setSheetUrl(event.target.value)}
                    placeholder="https://longstoryshort.app/iframe/characters/digital/…"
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
              {(avatarData || (!removeAvatar && editingAvatar)) && (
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
                  {saving ? "Сохраняем…" : "Сохранить изменения"}
                </button>
                <button type="button" onClick={resetForm}>
                  Отменить редактирование
                </button>
              </div>
            </form>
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

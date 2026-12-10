import { sceneCoordsToViewportCoords } from "@excalidraw/excalidraw";
import { useEffect, useRef, useState } from "react";

import { io } from "socket.io-client";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { dndFetch, getRoomState } from "./api";
import { CharactersPanel } from "./CharactersPanel";
import { flushOutbox } from "./outbox";
import { PlayersPanel } from "./PlayersPanel";
import { SheetBridge } from "./SheetBridge";

import "./DndOverlay.scss";

import type { DndAck, DndCharacter, DndRoomState, DndSession } from "./types";

import type { Socket } from "socket.io-client";
import type { PointerEvent as ReactPointerEvent } from "react";

const emitAck = (
  socket: Socket,
  event: string,
  payload: unknown,
): Promise<DndAck> => socket.timeout(5000).emitWithAck(event, payload);

export const DndOverlay = ({
  win,
  session,
  excalidrawAPI,
}: {
  win: Window;
  session: DndSession;
  excalidrawAPI: ExcalidrawImperativeAPI;
}) => {
  const [room, setRoom] = useState<DndRoomState>({
    revision: 0,
    characters: [],
    chat: [],
    lss: { configured: false, authorized: false, connected: false },
  });
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [openCharacterId, setOpenCharacterId] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(true);
  const [playersOpen, setPlayersOpen] = useState(false);
  const [charactersOpen, setCharactersOpen] = useState(false);
  const [editCharacterId, setEditCharacterId] = useState<string | null>(null);
  const [boardName, setBoardName] = useState(session.boardName);
  const [notice, setNotice] = useState("");
  const [, setViewportVersion] = useState(0);
  const [dragPosition, setDragPosition] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const dragRef = useRef<{
    character: DndCharacter;
    x: number;
    y: number;
    startClientX: number;
    startClientY: number;
    zoom: number;
  } | null>(null);

  useEffect(() => {
    const nextSocket = io(win.location.origin, {
      auth: { channel: "dnd" },
      transports: ["websocket", "polling"],
    });
    setSocket(nextSocket);
    nextSocket.on("connect", () => {
      setConnected(true);
      nextSocket.emit("join-room", session.roomId);
      void flushOutbox(win, session, nextSocket);
    });
    nextSocket.on("disconnect", () => setConnected(false));
    nextSocket.on("dnd:state", setRoom);
    nextSocket.on("dnd:error", ({ message }: { message: string }) =>
      setNotice(message),
    );
    nextSocket.on("connect_error", () => setConnected(false));
    getRoomState(win, session)
      .then(setRoom)
      .catch((error) => setNotice(error.message));
    return () => {
      nextSocket.close();
      setSocket(null);
    };
  }, [session, win]);

  useEffect(() => {
    const URLConstructor = (win as unknown as { URL: typeof URL }).URL;
    const url = new URLConstructor(win.location.href);
    const outcome = url.searchParams.get("lss");
    if (!outcome) {
      return;
    }
    setNotice(
      outcome === "connected"
        ? "Long Story Short подключён. Передайте игрокам код комнаты в разделе «Игроки»."
        : outcome === "denied"
        ? "Подключение Long Story Short отменено."
        : "Не удалось подключить Long Story Short. Повторите попытку.",
    );
    url.searchParams.delete("lss");
    win.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, [win]);

  useEffect(() => {
    const refresh = () => setViewportVersion((version) => version + 1);
    const unsubscribeScroll = excalidrawAPI.onScrollChange(refresh);
    const unsubscribeChange = excalidrawAPI.onChange(refresh);
    win.addEventListener("resize", refresh);
    return () => {
      unsubscribeScroll();
      unsubscribeChange();
      win.removeEventListener("resize", refresh);
    };
  }, [excalidrawAPI, win]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenCharacterId(null);
        setPlayersOpen(false);
        setCharactersOpen(false);
        setChatOpen(false);
      }
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener("keydown", onKeyDown);
  }, [win]);

  const openSheet = async (characterId: string) => {
    if (!socket) {
      return;
    }
    try {
      const ack = await emitAck(socket, "dnd:sheet:open", { characterId });
      if (ack.ok) {
        setOpenCharacterId(characterId);
        setNotice("");
      } else {
        setNotice(ack.error || "Лист недоступен");
      }
    } catch {
      setNotice("Не удалось открыть лист: нет соединения");
    }
  };

  const addCharacter = async () => {
    if (!socket) {
      return;
    }
    try {
      const ack = await emitAck(socket, "dnd:token:add", {
        name: "Новый герой",
      });
      if (ack.ok && ack.characterId) {
        setEditCharacterId(ack.characterId);
        setCharactersOpen(true);
        setNotice("");
      } else {
        setNotice(ack.error || "Не удалось добавить персонажа");
      }
    } catch {
      setNotice("Не удалось добавить персонажа: нет соединения");
    }
  };

  const startDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    character: DndCharacter,
  ) => {
    if (
      event.button !== 0 ||
      (session.role === "player" && session.characterId !== character.id)
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const zoom = excalidrawAPI.getAppState().zoom.value;
    dragRef.current = {
      character,
      x: character.x,
      y: character.y,
      startClientX: event.clientX,
      startClientY: event.clientY,
      zoom,
    };
    setDragPosition({ id: character.id, x: character.x, y: character.y });
  };

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag) {
      return;
    }
    drag.x = drag.character.x + (event.clientX - drag.startClientX) / drag.zoom;
    drag.y = drag.character.y + (event.clientY - drag.startClientY) / drag.zoom;
    setDragPosition({ id: drag.character.id, x: drag.x, y: drag.y });
  };

  const finishDrag = async (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag) {
      return;
    }
    event.currentTarget.releasePointerCapture(event.pointerId);
    dragRef.current = null;
    setDragPosition(null);
    if (
      !socket ||
      (drag.x === drag.character.x && drag.y === drag.character.y)
    ) {
      return;
    }
    try {
      const ack = await emitAck(socket, "dnd:token:move", {
        characterId: drag.character.id,
        x: drag.x,
        y: drag.y,
      });
      setNotice(ack.ok ? "" : ack.error || "Перемещение отклонено");
    } catch {
      setNotice("Перемещение не отправлено: нет соединения");
    }
  };

  useEffect(() => {
    if (
      openCharacterId &&
      !room.characters.some((character) => character.id === openCharacterId)
    ) {
      setOpenCharacterId(null);
    }
  }, [openCharacterId, room.characters]);

  const appState = excalidrawAPI.getAppState();
  const canEditBoard = session.role !== "player";
  const ownCharacter = session.characterId
    ? room.characters.find((character) => character.id === session.characterId)
    : null;
  const visibleSheetCharacter = canEditBoard
    ? openCharacterId
    : openCharacterId === session.characterId
    ? session.characterId
    : null;

  return (
    <div className="dnd-layer">
      <div className="dnd-toolbar">
        <span className="dnd-toolbar__brand">
          {boardName} ·{" "}
          {session.role === "gm"
            ? "Мастер"
            : session.role === "trusted"
            ? `${session.login} · доверенный`
            : session.login}
        </span>
        <span
          className={`dnd-toolbar__connection ${connected ? "is-online" : ""}`}
        >
          {connected ? "Синхронизировано" : "Оффлайн · outbox сохранён"}
        </span>
        {canEditBoard && (
          <>
            <button type="button" onClick={addCharacter}>
              + Персонаж
            </button>
            <button
              type="button"
              onClick={() => {
                setEditCharacterId(null);
                setCharactersOpen(true);
              }}
            >
              Токены
            </button>
          </>
        )}
        {session.role === "gm" && (
          <button type="button" onClick={() => setPlayersOpen(true)}>
            Игроки
          </button>
        )}
        <button
          type="button"
          onClick={async () => {
            try {
              await dndFetch(win, "/api/dnd/auth/logout", {
                method: "POST",
                body: JSON.stringify({}),
              });
            } finally {
              win.location.reload();
            }
          }}
        >
          Выйти
        </button>
      </div>

      <div className="dnd-tokens" aria-label="Персонажи на карте">
        {room.characters.map((character) => {
          const position =
            dragPosition?.id === character.id ? dragPosition : character;
          const point = sceneCoordsToViewportCoords(
            { sceneX: position.x, sceneY: position.y },
            appState,
          );
          const owned = canEditBoard || session.characterId === character.id;
          const health = character.health;
          const healthPercent =
            health.max > 0
              ? Math.max(0, Math.min(100, (health.current / health.max) * 100))
              : 0;
          const lowerHealthHalf = healthPercent <= 50;
          const healthSegmentPercent = lowerHealthHalf
            ? healthPercent
            : healthPercent - 50;
          const healthLightness = lowerHealthHalf
            ? 0.58 + healthSegmentPercent * 0.004
            : 0.78 - healthSegmentPercent * 0.0046;
          const healthChroma = lowerHealthHalf
            ? 0.19 - healthSegmentPercent * 0.0006
            : 0.16 - healthSegmentPercent * 0.0002;
          const healthHue = lowerHealthHalf
            ? 25 + healthSegmentPercent * 1.4
            : 95 + healthSegmentPercent;
          return (
            <button
              type="button"
              className={`dnd-token ${owned ? "is-owned" : "is-foreign"}`}
              key={character.id}
              style={
                {
                  left: point.x,
                  top: point.y,
                  transform: `translate(-50%, -50%) scale(${appState.zoom.value})`,
                  "--token-color": character.color,
                  "--hp-color": `oklch(${healthLightness} ${healthChroma} ${healthHue})`,
                } as React.CSSProperties
              }
              onPointerDown={(event) => startDrag(event, character)}
              onPointerMove={moveDrag}
              onPointerUp={finishDrag}
              onPointerCancel={() => {
                dragRef.current = null;
                setDragPosition(null);
              }}
              onDoubleClick={() => void openSheet(character.id)}
              aria-label={`${character.name}, HP ${health.current} из ${health.max}`}
              aria-disabled={!owned}
              data-testid={`token-${character.id}`}
              data-character-id={character.id}
              data-x={position.x}
              data-y={position.y}
              data-hp-percent={Math.round(healthPercent)}
            >
              <span className="dnd-token__avatar" aria-hidden="true">
                {character.avatarUrl ? (
                  <img src={character.avatarUrl} alt="" />
                ) : (
                  character.name.slice(0, 1).toUpperCase()
                )}
              </span>
              <span className="dnd-token__name">{character.name}</span>
              <span className="dnd-token__hp">
                <span className="dnd-token__hp-track" aria-hidden="true">
                  <span
                    className="dnd-token__hp-fill"
                    style={{ width: `${healthPercent}%` }}
                  />
                </span>
                <span data-testid={`hp-${character.id}`}>
                  {health.current} / {health.max}
                  {health.temp > 0 ? ` +${health.temp}` : ""}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {notice && (
        <div className="dnd-notice" role="alert">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice("")}
            aria-label="Закрыть уведомление"
          >
            ×
          </button>
        </div>
      )}

      {socket && ownCharacter && visibleSheetCharacter !== ownCharacter.id && (
        <SheetBridge
          win={win}
          session={session}
          socket={socket}
          characterId={ownCharacter.id}
          visible={false}
          characterApiAuthorized={room.lss.authorized}
          onClose={() => setOpenCharacterId(null)}
        />
      )}
      {socket && visibleSheetCharacter && (
        <SheetBridge
          key={visibleSheetCharacter}
          win={win}
          session={session}
          socket={socket}
          characterId={visibleSheetCharacter}
          visible
          characterApiAuthorized={room.lss.authorized}
          onClose={() => setOpenCharacterId(null)}
        />
      )}

      {playersOpen && (
        <PlayersPanel
          win={win}
          session={session}
          onClose={() => setPlayersOpen(false)}
          onBoardRenamed={setBoardName}
        />
      )}

      {charactersOpen && (
        <CharactersPanel
          win={win}
          session={session}
          initialEditId={editCharacterId}
          onClose={() => {
            setCharactersOpen(false);
            setEditCharacterId(null);
          }}
        />
      )}

      <section
        className={`dnd-chat ${chatOpen ? "is-open" : ""}`}
        aria-label="Чат бросков"
      >
        <button
          type="button"
          className="dnd-chat__toggle"
          onClick={() => setChatOpen((open) => !open)}
          aria-expanded={chatOpen}
        >
          <span>Броски кубов</span>
          <span>{room.chat.length}</span>
        </button>
        {chatOpen && (
          <div className="dnd-chat__messages" data-testid="dnd-chat">
            {room.chat.length === 0 ? (
              <p>Броски из листов появятся здесь.</p>
            ) : (
              room.chat.slice(-30).map((message) => {
                const rolls =
                  message.rolls ||
                  (message.total !== undefined
                    ? [
                        {
                          title: message.title,
                          formula: message.formula || "",
                          breakdown: message.breakdown || "",
                          total: message.total,
                        },
                      ]
                    : []);
                return (
                  <article
                    key={message.id}
                    className={`dnd-chat__message is-${message.kind || "roll"}`}
                    data-roll-id={message.id}
                    data-message-kind={message.kind || "roll"}
                  >
                    <header className="dnd-chat__message-header">
                      <strong>{message.characterName}</strong>
                      <small>
                        {message.kind === "spell" ? "Заклинание" : "Бросок"}
                      </small>
                    </header>
                    <h3>{message.title}</h3>
                    {message.details?.map((detail) => (
                      <span className="dnd-chat__detail" key={detail}>
                        {detail}
                      </span>
                    ))}
                    {message.description && (
                      <p className="dnd-chat__description">
                        {message.description}
                      </p>
                    )}
                    {rolls.map((roll, index) => (
                      <div
                        className="dnd-chat__roll"
                        key={`${roll.title}-${index}`}
                      >
                        <div className="dnd-chat__roll-heading">
                          {roll.title !== message.title && (
                            <span>{roll.title}</span>
                          )}
                          <strong>{roll.total}</strong>
                        </div>
                        {roll.formula && <small>{roll.formula}</small>}
                        {roll.breakdown && roll.breakdown !== roll.formula && (
                          <small>{roll.breakdown}</small>
                        )}
                      </div>
                    ))}
                  </article>
                );
              })
            )}
          </div>
        )}
      </section>
    </div>
  );
};

import {
  createBridgeSheetSource,
  SHEET_IFRAME_SANDBOX,
} from "@longstoryshort/vtt-sdk";
import { useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";

import { getSheetUrl } from "./api";
import { enqueueSheetEvent, flushOutbox } from "./outbox";
import type { DndSession } from "./types";

export const SheetBridge = ({
  win,
  session,
  socket,
  characterId,
  visible,
  characterApiAuthorized,
  onClose,
}: {
  win: Window;
  session: DndSession;
  socket: Socket;
  characterId: string;
  visible: boolean;
  characterApiAuthorized: boolean;
  onClose: () => void;
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [sheetUrl, setSheetUrl] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    getSheetUrl(win, session, characterId)
      .then(({ url }) => {
        if (active) {
          const URLConstructor = (win as unknown as { URL: typeof URL }).URL;
          setSheetUrl(new URLConstructor(url, win.location.origin).href);
        }
      })
      .catch((caught) => active && setError(caught.message));
    return () => {
      active = false;
    };
  }, [characterId, session, win]);

  useEffect(() => {
    if (!sheetUrl || !iframeRef.current) {
      return;
    }
    const URLConstructor = (win as unknown as { URL: typeof URL }).URL;
    const origin = new URLConstructor(sheetUrl).origin;
    const source = createBridgeSheetSource({
      iframe: iframeRef.current,
      host: win,
      allowedOrigins: [origin],
      targetOrigin: origin,
    });
    const unsubscribe = source.onEvent((event) => {
      if (
        characterApiAuthorized ||
        (event.type !== "dnd:health" && event.type !== "lss:roll")
      ) {
        return;
      }
      const outboxEvent =
        event.type === "dnd:health"
          ? { type: "health" as const, payload: event.payload }
          : { type: "roll" as const, payload: event.payload };
      void enqueueSheetEvent(win, session, outboxEvent)
        .then(() => flushOutbox(win, session, socket))
        .catch((caught) => setError(caught.message));
    });
    return () => {
      unsubscribe();
      source.dispose();
    };
  }, [characterApiAuthorized, characterId, session, sheetUrl, socket, win]);

  return (
    <aside
      className={`dnd-sheet ${visible ? "is-visible" : "is-hidden"}`}
      aria-label="Лист персонажа"
      aria-hidden={!visible}
      data-testid="dnd-sheet"
    >
      <div className="dnd-sheet__header">
        <div>
          <strong>Лист персонажа</strong>
          <span>Long Story Short</span>
        </div>
        <button type="button" onClick={onClose} aria-label="Закрыть лист">
          ×
        </button>
      </div>
      {error && (
        <p className="dnd-sheet__error" role="alert">
          {error}
        </p>
      )}
      {sheetUrl ? (
        <iframe
          ref={iframeRef}
          src={sheetUrl}
          title={`Лист ${characterId}`}
          sandbox={SHEET_IFRAME_SANDBOX}
          allow="clipboard-write"
        />
      ) : (
        !error && <p className="dnd-sheet__loading">Загружаем лист…</p>
      )}
    </aside>
  );
};

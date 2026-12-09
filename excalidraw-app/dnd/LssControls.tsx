import { useCallback, useEffect, useState } from "react";

import { dndFetch } from "./api";
import type { DndLssStatus, DndSession } from "./types";

export const LssControls = ({
  win,
  session,
}: {
  win: Window;
  session: DndSession;
}) => {
  const [status, setStatus] = useState<DndLssStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const path = `/api/dnd/boards/${encodeURIComponent(session.roomId)}/lss`;

  const load = useCallback(async () => {
    try {
      setStatus(await dndFetch<DndLssStatus>(win, path));
      setError("");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Не удалось получить состояние LSS",
      );
    }
  }, [path, win]);

  useEffect(() => {
    void load();
    const timer = win.setInterval(() => void load(), 5000);
    return () => win.clearInterval(timer);
  }, [load, win]);

  const connect = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await dndFetch<{ url: string }>(win, `${path}/connect`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      win.location.assign(result.url);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось подключить LSS",
      );
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (
      !win.confirm(
        "Отключить Long Story Short на этом сервере? Игроки останутся в комнате LSS, но синхронизация с доской прекратится.",
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      setStatus(
        await dndFetch<DndLssStatus>(win, path, {
          method: "DELETE",
          body: JSON.stringify({}),
        }),
      );
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Не удалось отключить LSS",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dnd-lss" aria-labelledby="dnd-lss-title">
      <div className="dnd-lss__heading">
        <div>
          <h3 id="dnd-lss-title">Синхронизация Long Story Short</h3>
          <p>HP и открытые броски поступают на сервер через Character API.</p>
        </div>
        {status && (
          <span
            className={`dnd-lss__state ${
              status.connected ? "is-connected" : ""
            }`}
            data-testid="lss-connection-state"
          >
            {status.connected
              ? "Активна"
              : status.authorized
              ? "Переподключение"
              : "Не подключена"}
          </span>
        )}
      </div>

      {!status ? (
        <p>Загружаем состояние…</p>
      ) : !status.configured ? (
        <p>
          OAuth-приложение ещё не настроено. После получения client_id добавьте
          его в параметр DND_LSS_CLIENT_ID на сервере.
        </p>
      ) : (
        <>
          <div className="dnd-lss__actions">
            <button
              type="button"
              className="is-primary"
              onClick={() => void connect()}
              disabled={busy}
            >
              {status.authorized
                ? "Подтвердить доступ заново"
                : "Подключить LSS"}
            </button>
            {status.authorized && (
              <button
                type="button"
                onClick={() => void disconnect()}
                disabled={busy}
              >
                Отключить на сервере
              </button>
            )}
          </div>
          {status.authorized && status.roomCode && (
            <div className="dnd-lss__room-code">
              <div>
                <span>Код комнаты для игроков</span>
                <code data-testid="lss-room-code">{status.roomCode}</code>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await win.navigator.clipboard.writeText(
                    status.roomCode || "",
                  );
                  setCopied(true);
                }}
              >
                {copied ? "Скопировано" : "Скопировать"}
              </button>
            </div>
          )}
          {status.authorized && (
            <p>
              Игрок открывает свой лист LSS, нажимает портрет, выбирает
              «Комната» и вводит этот код. Для передачи бросков в листе должна
              оставаться включённой настройка «Отправлять сообщения».
            </p>
          )}
        </>
      )}
      {(error || status?.lastError) && (
        <p className="dnd-lss__error" role="alert">
          {error || status?.lastError}
        </p>
      )}
    </section>
  );
};

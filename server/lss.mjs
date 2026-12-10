import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const TOKEN_TIMEOUT_MS = 10_000;
const ATTEMPT_TTL_MS = 5 * 60 * 1000;

class ConsentRequired extends Error {}

class UpstreamError extends Error {
  constructor(status, retryAt = null) {
    super(`Character API returned HTTP ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}

const retryAt = (value) => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Date.now() + seconds * 1000
    : null;
};

const pause = (milliseconds) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });

const clean = (value, maximum = 160) =>
  String(value || "")
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, maximum);

const cleanMultiline = (value, maximum = 6000) =>
  String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maximum);

export const createLssIntegration = ({
  boards,
  clientId,
  redirectUri,
  apiOrigin,
  authorizeUrl,
  ownerKey,
  persist,
  applyEvent,
  emitState,
  randomUUID,
  newSecret,
}) => {
  const configured = Boolean(clientId);
  const attempts = new Map();
  const runtimes = new Map();
  const refreshQueues = new Map();
  const encryptionKey = createHash("sha256")
    .update(`ink-and-roll:lss:${ownerKey}`)
    .digest();

  const encrypt = (value) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
    const data = Buffer.concat([
      cipher.update(String(value), "utf8"),
      cipher.final(),
    ]);
    return {
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      data: data.toString("base64url"),
    };
  };

  const decrypt = (stored) => {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      encryptionKey,
      Buffer.from(stored.iv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(stored.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(stored.data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  };

  const runtimeFor = (boardId) => {
    if (!runtimes.has(boardId)) {
      runtimes.set(boardId, {
        active: false,
        connected: false,
        lastError: "",
        controller: null,
      });
    }
    return runtimes.get(boardId);
  };

  const publicState = (board) => ({
    configured,
    authorized: Boolean(board.lss?.refreshToken),
    connected: Boolean(runtimeFor(board.id).connected),
  });

  const status = (board) => ({
    ...publicState(board),
    roomId: board.lss?.roomId || null,
    roomCode: board.lss?.roomCode || null,
    lastError: runtimeFor(board.id).lastError || "",
  });

  const setStatus = (board, connected, lastError = "") => {
    const runtime = runtimeFor(board.id);
    if (runtime.connected === connected && runtime.lastError === lastError) {
      return;
    }
    runtime.connected = connected;
    runtime.lastError = lastError;
    emitState(board);
  };

  const tokenRequest = async (fields) => {
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(new URL("/oauth/token", apiOrigin), {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...fields, client_id: clientId }),
      });
    } catch (error) {
      throw new Error(`Character API token request failed: ${error.message}`);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      if (response.status === 400 && body?.error === "invalid_grant") {
        throw new ConsentRequired("Требуется повторное подключение LSS.");
      }
      throw new UpstreamError(
        response.status,
        response.status === 429
          ? retryAt(response.headers.get("retry-after"))
          : null,
      );
    }
    const body = await response.json();
    const accessToken = body?.access_token;
    const refreshToken = body?.refresh_token;
    const roomId = body?.room_id;
    const ttl = body?.expires_in;
    if (
      typeof accessToken !== "string" ||
      !accessToken ||
      typeof refreshToken !== "string" ||
      !refreshToken ||
      String(body?.token_type).toLowerCase() !== "bearer" ||
      typeof body?.scope !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(String(roomId)) ||
      !Number.isSafeInteger(ttl) ||
      ttl < 1 ||
      ttl > 3600
    ) {
      throw new Error("Character API returned an invalid token response.");
    }
    return {
      credentials: {
        accessToken: encrypt(accessToken),
        refreshToken: encrypt(refreshToken),
        refreshId: null,
        refreshAt: startedAt + ttl * 1000 - Math.min(60_000, ttl * 200),
        roomId,
        scope: body.scope,
      },
      roomCode: body.room_code,
    };
  };

  const clearCredentials = (board) => {
    if (board.lss) {
      board.lss = {
        roomId: board.lss.roomId,
        roomCode: board.lss.roomCode,
      };
      persist();
    }
    setStatus(board, false, "Требуется повторное подключение LSS.");
  };

  const refreshAccess = async (board, rejectedToken) => {
    const current = board.lss;
    if (!current?.refreshToken) {
      throw new ConsentRequired("Подключите комнату Long Story Short.");
    }
    const currentAccess = decrypt(current.accessToken);
    if (Date.now() < current.refreshAt && rejectedToken !== currentAccess) {
      return currentAccess;
    }
    if (!current.refreshId) {
      current.refreshId = randomUUID();
      persist();
    }
    try {
      const { credentials } = await tokenRequest({
        grant_type: "refresh_token",
        refresh_token: decrypt(current.refreshToken),
        refresh_id: current.refreshId,
      });
      if (
        credentials.roomId !== current.roomId ||
        credentials.scope !== current.scope
      ) {
        throw new Error("Character API changed the room or its permissions.");
      }
      board.lss = {
        ...current,
        ...credentials,
        roomCode: current.roomCode,
      };
      persist();
      return decrypt(credentials.accessToken);
    } catch (error) {
      if (error instanceof ConsentRequired) {
        clearCredentials(board);
      }
      throw error;
    }
  };

  const accessFor = (board, rejectedToken = null) => {
    const previous = refreshQueues.get(board.id) || Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(() => refreshAccess(board, rejectedToken));
    refreshQueues.set(board.id, operation);
    return operation.finally(() => {
      if (refreshQueues.get(board.id) === operation) {
        refreshQueues.delete(board.id);
      }
    });
  };

  const authorize = (board) => {
    if (!configured) {
      const error = new Error(
        "Character API ещё не настроен: добавьте DND_LSS_CLIENT_ID на сервере.",
      );
      error.status = 503;
      throw error;
    }
    const now = Date.now();
    for (const [state, attempt] of attempts) {
      if (attempt.expiresAt <= now) {
        attempts.delete(state);
      }
    }
    const state = newSecret(24);
    const verifier = newSecret(32);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    attempts.set(state, {
      boardId: board.id,
      authVersion: board.gm.authVersion,
      verifier,
      expiresAt: now + ATTEMPT_TTL_MS,
    });
    const target = new URL(authorizeUrl);
    target.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "room:read",
      ext_room_id: board.id,
      room_name: clean(board.name, 128) || board.id,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    if (board.lss?.roomId) {
      target.searchParams.set("room_id", board.lss.roomId);
    }
    return target.href;
  };

  const callback = async (query) => {
    const state = clean(query.get("state"), 256);
    const attempt = attempts.get(state);
    attempts.delete(state);
    if (!attempt || attempt.expiresAt <= Date.now()) {
      return "/?lss=error";
    }
    const board = boards.get(attempt.boardId);
    if (!board || board.gm.authVersion !== attempt.authVersion) {
      return "/?lss=error";
    }
    if (query.get("error") === "access_denied") {
      return "/?lss=denied";
    }
    const code = clean(query.get("code"), 128);
    if (!code) {
      return "/?lss=error";
    }
    try {
      const { credentials, roomCode } = await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: attempt.verifier,
      });
      if (
        !/^[a-zA-Z0-9]{6}$/.test(String(roomCode)) ||
        (board.lss?.roomId && board.lss.roomId !== credentials.roomId)
      ) {
        throw new Error("Character API returned an unexpected room.");
      }
      board.lss = { ...credentials, roomCode };
      persist();
      setStatus(board, false, "");
      start(board.id);
      return "/?lss=connected";
    } catch (error) {
      console.error(`LSS OAuth callback: ${error.message}`);
      setStatus(board, false, "Не удалось завершить подключение LSS.");
      return "/?lss=error";
    }
  };

  const syncCharacter = (board, data) => {
    const character = board.characters.find(
      (entry) => entry.id === data?.characterId,
    );
    const hp = data?.snapshot?.hp;
    if (!character || !hp) {
      return;
    }
    const current = Number(hp.current);
    const max = Number(hp.max);
    const temp = Number(hp.temp || 0);
    if (
      ![current, max, temp].every(Number.isFinite) ||
      current < 0 ||
      max < 0 ||
      temp < 0
    ) {
      return;
    }
    const version = String(data.snapshotVersion || "");
    if (
      character.lssSnapshotVersion &&
      version &&
      Date.parse(version) < Date.parse(character.lssSnapshotVersion)
    ) {
      return;
    }
    if (
      character.lssSnapshotVersion === version &&
      character.health.current === current &&
      character.health.max === max &&
      character.health.temp === temp
    ) {
      return;
    }
    character.health = { current, max, temp };
    character.lssSnapshotVersion = version;
    applyEvent(board);
  };

  const rememberEvent = (board, key) => {
    board.lssEventIds ||= {};
    if (board.lssEventIds[key]) {
      return false;
    }
    board.lssEventIds[key] = Date.now();
    const entries = Object.entries(board.lssEventIds);
    if (entries.length > 5000) {
      board.lssEventIds = Object.fromEntries(entries.slice(-4000));
    }
    return true;
  };

  const formatRollPart = (part) => {
    if (!part || typeof part !== "object") {
      return null;
    }
    if (
      (part.type === "dice" ||
        part.type === "group" ||
        part.type === "number") &&
      Number.isFinite(part.value)
    ) {
      return String(part.value);
    }
    if (part.type === "op" && typeof part.op === "string") {
      return clean(part.op, 3);
    }
    if (part.type === "open") {
      return `${clean(part.fn || "", 32)}(`;
    }
    if (part.type === "close") {
      return ")";
    }
    if (part.type === "comma") {
      return ",";
    }
    return null;
  };

  const formatRollBreakdown = (parts) => {
    if (!Array.isArray(parts) || parts.length === 0) {
      return "";
    }
    const formatted = parts.map(formatRollPart);
    return formatted.every((part) => typeof part === "string")
      ? clean(formatted.join(""), 500)
      : "";
  };

  const normalizeRoll = (roll) => {
    const record = roll?.record;
    if (
      typeof record?.notation !== "string" ||
      !Number.isFinite(record?.total)
    ) {
      return null;
    }
    const notation = clean(record.notation, 500);
    const display = roll?.display || {};
    return {
      title: clean(display.title || "Бросок", 160),
      formula: clean(record.formula || notation, 500),
      breakdown: formatRollBreakdown(record.parts),
      total: String(record.total),
    };
  };

  const eventMessageId = (key) =>
    `lss-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

  const appendRoll = (board, eventId, characterId, roll) => {
    const character = board.characters.find(
      (entry) => entry.id === characterId,
    );
    const normalized = normalizeRoll(roll);
    if (!character || !normalized) {
      return;
    }
    const key = `${characterId}:${eventId}:roll`;
    if (!rememberEvent(board, key)) {
      return;
    }
    board.chat.push({
      id: eventMessageId(key),
      characterId,
      characterName: character.name,
      kind: "roll",
      title: normalized.title,
      rolls: [normalized],
      timestamp: Date.now(),
    });
    board.chat = board.chat.slice(-200);
    applyEvent(board);
  };

  const appendSpell = (board, eventId, characterId, spell, rolls) => {
    const character = board.characters.find(
      (entry) => entry.id === characterId,
    );
    if (!character || !spell || typeof spell !== "object") {
      return;
    }
    const key = `${characterId}:${eventId}:spell`;
    if (!rememberEvent(board, key)) {
      return;
    }
    const details = [];
    const castLevel = Number(spell.castLevel);
    if (Number.isInteger(castLevel) && castLevel >= 0) {
      details.push(
        castLevel === 0 ? "Заговор" : `Круг сотворения: ${castLevel}`,
      );
    }
    if (spell.payment === "ritual") {
      details.push("Ритуал");
    }
    board.chat.push({
      id: eventMessageId(key),
      characterId,
      characterName: character.name,
      kind: "spell",
      title: clean(spell.name || "Заклинание", 160),
      description: cleanMultiline(spell.card?.description),
      details,
      rolls: rolls.map(normalizeRoll).filter(Boolean),
      timestamp: Date.now(),
    });
    board.chat = board.chat.slice(-200);
    applyEvent(board);
  };

  const receive = (board, type, data) => {
    if (type === "character") {
      syncCharacter(board, data);
    } else if (
      type === "roll" &&
      typeof data?.id === "string" &&
      typeof data?.characterId === "string"
    ) {
      appendRoll(board, data.id, data.characterId, data.roll);
    } else if (
      type === "spell.cast" &&
      typeof data?.id === "string" &&
      typeof data?.characterId === "string" &&
      Array.isArray(data?.rolls)
    ) {
      appendSpell(board, data.id, data.characterId, data.spell, data.rolls);
    }
  };

  const readStream = async (board, response) => {
    const decoder = new TextDecoder();
    let buffer = "";
    let type = "message";
    let dataLines = [];
    const dispatch = () => {
      if (dataLines.length) {
        const raw = dataLines.join("\n");
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          throw new Error("Character API sent invalid SSE JSON.");
        }
        receive(board, type, data);
      }
      type = "message";
      dataLines = [];
    };
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (line === "") {
          dispatch();
        } else if (line.startsWith("event:")) {
          type = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer) {
      throw new Error("Character API closed an incomplete SSE frame.");
    }
    dispatch();
  };

  const run = async (boardId) => {
    const runtime = runtimeFor(boardId);
    let failures = 0;
    let rejectedToken = null;
    while (runtime.active) {
      const board = boards.get(boardId);
      if (!board?.lss?.refreshToken) {
        setStatus(board, false, "Требуется подключение LSS.");
        break;
      }
      let controller;
      let renewTimer;
      let retryDelay = Math.min(15_000, 1000 * 2 ** Math.min(failures, 4));
      let renewing = false;
      try {
        const accessToken = await accessFor(board, rejectedToken);
        rejectedToken = null;
        if (!runtime.active) {
          break;
        }
        controller = new AbortController();
        runtime.controller = controller;
        renewTimer = setTimeout(() => {
          renewing = true;
          controller.abort();
        }, Math.max(1000, board.lss.refreshAt - Date.now()));
        renewTimer.unref?.();
        const response = await fetch(
          new URL(
            `/character-api/v1/rooms/${board.lss.roomId}/events`,
            apiOrigin,
          ),
          {
            headers: {
              authorization: `Bearer ${accessToken}`,
              accept: "text/event-stream",
            },
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          if (response.status === 401) {
            rejectedToken = accessToken;
          }
          if (response.status === 403) {
            clearCredentials(board);
            throw new ConsentRequired("Доступ LSS отозван.");
          }
          throw new UpstreamError(
            response.status,
            response.status === 429
              ? retryAt(response.headers.get("retry-after"))
              : null,
          );
        }
        failures = 0;
        setStatus(board, true, "");
        await readStream(board, response);
        if (!renewing && runtime.active) {
          throw new Error("Character API closed the event stream.");
        }
      } catch (error) {
        if (!runtime.active || renewing) {
          // A planned token renewal or local disconnect is not a failure.
        } else if (error instanceof ConsentRequired) {
          setStatus(board, false, error.message);
          break;
        } else {
          failures += 1;
          setStatus(
            board,
            false,
            "Связь с LSS прервана, выполняется переподключение.",
          );
          if (error instanceof UpstreamError && error.retryAt) {
            retryDelay = Math.max(retryDelay, error.retryAt - Date.now());
          }
        }
      } finally {
        if (renewTimer) {
          clearTimeout(renewTimer);
        }
        controller?.abort();
        runtime.controller = null;
      }
      if (runtime.active && !renewing) {
        await pause(retryDelay);
      }
    }
    runtime.active = false;
    const board = boards.get(boardId);
    if (board && runtime.connected) {
      setStatus(board, false, runtime.lastError);
    }
  };

  const start = (boardId) => {
    const board = boards.get(boardId);
    if (!configured || !board?.lss?.refreshToken) {
      return;
    }
    const runtime = runtimeFor(boardId);
    if (runtime.active) {
      return;
    }
    runtime.active = true;
    runtime.connected = false;
    runtime.lastError = "";
    void run(boardId);
  };

  const stop = (boardId) => {
    const runtime = runtimeFor(boardId);
    runtime.active = false;
    runtime.controller?.abort();
    const board = boards.get(boardId);
    if (board) {
      setStatus(board, false, "");
    }
  };

  const disconnect = (board) => {
    stop(board.id);
    board.lss = board.lss?.roomId
      ? { roomId: board.lss.roomId, roomCode: board.lss.roomCode }
      : undefined;
    persist();
    emitState(board);
  };

  const restore = () => {
    for (const board of boards.values()) {
      start(board.id);
    }
  };

  return {
    configured,
    publicState,
    status,
    authorize,
    callback,
    disconnect,
    restore,
    start,
    stop,
  };
};

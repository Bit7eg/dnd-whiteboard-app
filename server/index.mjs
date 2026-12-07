import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";

const here = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === "production";
const port = Number(process.env.DND_API_PORT || 3001);
const host = process.env.DND_API_HOST || "0.0.0.0";
const dataFile =
  process.env.DND_DATA_FILE || path.join(here, "data", "rooms.json");
const gmKey = process.env.DND_GM_KEY || (isProduction ? "" : "gm-key");
const playerKey =
  process.env.DND_PLAYER_KEY || (isProduction ? "" : "player-key");
const collabKey =
  process.env.DND_COLLAB_KEY || (isProduction ? "" : "dnd-demo-key-123456789");
const playerCharacterId = process.env.DND_PLAYER_CHARACTER_ID || "character-a";
const playerCharacterName = process.env.DND_PLAYER_CHARACTER_NAME || "Артур";
const playerHealth = {
  current: Number(process.env.DND_PLAYER_HP_CURRENT || 24),
  max: Number(process.env.DND_PLAYER_HP_MAX || 32),
  temp: Number(process.env.DND_PLAYER_HP_TEMP || 0),
};

if (!gmKey || !playerKey || collabKey.length !== 22) {
  throw new Error(
    "Set DND_GM_KEY, DND_PLAYER_KEY and a 22-character DND_COLLAB_KEY before starting production.",
  );
}
if (!/^[a-zA-Z0-9_-]+$/.test(playerCharacterId)) {
  throw new Error("DND_PLAYER_CHARACTER_ID contains unsupported characters.");
}
if (
  ![playerHealth.current, playerHealth.max, playerHealth.temp].every(
    Number.isFinite,
  ) ||
  [playerHealth.current, playerHealth.max, playerHealth.temp].some(
    (value) => value < 0,
  )
) {
  throw new Error(
    "DND_PLAYER_HP_CURRENT, DND_PLAYER_HP_MAX and DND_PLAYER_HP_TEMP must be non-negative numbers.",
  );
}
if (isProduction && !process.env.DND_SHEET_URL_TEMPLATE) {
  throw new Error(
    "Set DND_SHEET_URL_TEMPLATE with a {characterId} placeholder for the production sheet origin.",
  );
}

const sheetUrl = (characterId) => {
  const template = process.env.DND_SHEET_URL_TEMPLATE;
  return template
    ? template.replaceAll("{characterId}", encodeURIComponent(characterId))
    : `/mock-sheet/${characterId}`;
};

const seedRoom = () => ({
  revision: 0,
  characters: [
    {
      id: playerCharacterId,
      name: playerCharacterName,
      x: 160,
      y: 140,
      color: "#b77b39",
      health: { ...playerHealth },
      sheetUrl: sheetUrl(playerCharacterId),
    },
    {
      id: "character-other",
      name: "Страж",
      x: 360,
      y: 250,
      color: "#527568",
      health: { current: 18, max: 18, temp: 0 },
      sheetUrl: sheetUrl("character-other"),
    },
  ],
  chat: [],
  fingerprints: {},
  scene: null,
});

let rooms = new Map([["demo", seedRoom()]]);
if (existsSync(dataFile)) {
  try {
    const stored = JSON.parse(readFileSync(dataFile, "utf8"));
    rooms = new Map(Object.entries(stored.rooms));
    if (!rooms.has("demo")) {
      rooms.set("demo", seedRoom());
    }
  } catch (error) {
    throw new Error(`Cannot read DND_DATA_FILE: ${error.message}`);
  }
}

const persist = () => {
  mkdirSync(path.dirname(dataFile), { recursive: true });
  const temporary = `${dataFile}.${process.pid}.tmp`;
  writeFileSync(
    temporary,
    JSON.stringify({ rooms: Object.fromEntries(rooms) }, null, 2),
  );
  renameSync(temporary, dataFile);
};

const sessions = new Map();
const json = (response, status, body) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
};

const readJson = async (request) => {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 1024 * 1024) {
      throw new Error("Request body is too large");
    }
  }
  return body ? JSON.parse(body) : {};
};

const safeEqual = (left, right) => {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
};

const getSession = (request) => {
  const match = String(request.headers.authorization || "").match(
    /^Bearer (.+)$/,
  );
  return match ? sessions.get(match[1]) : null;
};

const publicRoom = (room) => ({
  revision: room.revision,
  characters: room.characters.map(
    ({ sheetUrl: _sheetUrl, ...character }) => character,
  ),
  chat: room.chat,
});

const characterFor = (session, characterId) => {
  const room = rooms.get(session.roomId);
  const character = room?.characters.find((entry) => entry.id === characterId);
  if (!room || !character) {
    return { error: [404, "Персонаж не найден"] };
  }
  if (session.role !== "gm" && session.characterId !== characterId) {
    return { error: [403, "Можно работать только со своим персонажем"] };
  }
  return { room, character };
};

const fingerprintOf = (payload) =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const serveFile = (response, file) => {
  if (!existsSync(file)) {
    return false;
  }
  response.writeHead(200, {
    "content-type": mime[path.extname(file)] || "application/octet-stream",
  });
  response.end(readFileSync(file));
  return true;
};

const httpServer = createServer(async (request, response) => {
  const url = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`,
  );
  try {
    const joinMatch = url.pathname.match(
      /^\/api\/dnd\/rooms\/([a-zA-Z0-9_-]+)\/join$/,
    );
    if (request.method === "POST" && joinMatch) {
      const roomId = joinMatch[1];
      const room = rooms.get(roomId);
      if (!room) {
        return json(response, 404, { error: "Комната не найдена" });
      }
      const body = await readJson(request);
      const role =
        body.role === "gm" && safeEqual(body.accessKey, gmKey)
          ? "gm"
          : body.role === "player" && safeEqual(body.accessKey, playerKey)
          ? "player"
          : null;
      if (!role) {
        return json(response, 401, { error: "Неверный ключ доступа" });
      }
      const token = randomBytes(32).toString("base64url");
      const characterId = role === "player" ? playerCharacterId : null;
      sessions.set(token, { token, roomId, role, characterId });
      return json(response, 200, {
        token,
        roomId,
        role,
        characterId,
        collabKey,
      });
    }

    const stateMatch = url.pathname.match(
      /^\/api\/dnd\/rooms\/([a-zA-Z0-9_-]+)\/state$/,
    );
    if (request.method === "GET" && stateMatch) {
      const session = getSession(request);
      if (!session || session.roomId !== stateMatch[1]) {
        return json(response, 401, { error: "Требуется новый вход" });
      }
      return json(response, 200, publicRoom(rooms.get(session.roomId)));
    }

    const sheetMatch = url.pathname.match(
      /^\/api\/dnd\/rooms\/([a-zA-Z0-9_-]+)\/sheet\/([a-zA-Z0-9_-]+)$/,
    );
    if (request.method === "GET" && sheetMatch) {
      const session = getSession(request);
      if (!session || session.roomId !== sheetMatch[1]) {
        return json(response, 401, { error: "Требуется новый вход" });
      }
      const result = characterFor(session, sheetMatch[2]);
      if (result.error) {
        return json(response, result.error[0], { error: result.error[1] });
      }
      return json(response, 200, { url: result.character.sheetUrl });
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return json(response, 200, { ok: true });
    }

    const mockMatch = url.pathname.match(/^\/mock-sheet\/([a-zA-Z0-9_-]+)$/);
    if (request.method === "GET" && mockMatch) {
      return serveFile(response, path.join(here, "mock-sheet.html"))
        ? undefined
        : json(response, 404, { error: "Not found" });
    }

    const buildRoot = path.resolve(here, "../excalidraw-app/build");
    if (request.method === "GET" && existsSync(buildRoot)) {
      const requested = decodeURIComponent(url.pathname);
      const candidate = path.resolve(buildRoot, `.${requested}`);
      if (
        candidate.startsWith(`${buildRoot}${path.sep}`) &&
        serveFile(response, candidate)
      ) {
        return;
      }
      if (serveFile(response, path.join(buildRoot, "index.html"))) {
        return;
      }
    }
    return json(response, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    return json(response, 400, { error: error.message });
  }
});

const io = new Server(httpServer, {
  cors: { origin: false },
  maxHttpBufferSize: 5 * 1024 * 1024,
});

io.use((socket, next) => {
  const session = sessions.get(socket.handshake.auth?.token);
  if (!session) {
    return next(new Error("unauthorized"));
  }
  socket.data.session = session;
  socket.data.channel =
    socket.handshake.auth?.channel === "dnd" ? "dnd" : "scene";
  next();
});

const emitState = (roomId) => {
  io.to(`dnd:${roomId}`).emit("dnd:state", publicRoom(rooms.get(roomId)));
};

const acknowledge = (callback, result) => {
  if (typeof callback === "function") {
    callback(result);
  }
};

io.on("connection", (socket) => {
  const session = socket.data.session;
  socket.emit("init-room");

  socket.on("join-room", (roomId) => {
    if (roomId !== session.roomId) {
      return;
    }
    const channelRoom = `${socket.data.channel}:${roomId}`;
    socket.join(channelRoom);
    if (socket.data.channel === "dnd") {
      emitState(roomId);
      return;
    }
    const clients = io.sockets.adapter.rooms.get(channelRoom);
    const scene = rooms.get(roomId).scene;
    if (scene) {
      socket.emit(
        "client-broadcast",
        Buffer.from(scene.data, "base64"),
        new Uint8Array(scene.iv),
      );
    } else if (clients?.size === 1) {
      socket.emit("first-in-room");
    } else {
      socket.to(channelRoom).emit("new-user", socket.id);
    }
    io.to(channelRoom).emit("room-user-change", [...(clients || [])]);
  });

  socket.on("server-broadcast", (roomId, encrypted, iv) => {
    if (
      roomId !== session.roomId ||
      session.role !== "gm" ||
      !encrypted ||
      !iv
    ) {
      socket.emit("dnd:error", {
        message: "Только мастер может изменять сцену",
      });
      return;
    }
    const scene = {
      data: Buffer.from(encrypted).toString("base64"),
      iv: Array.from(iv),
    };
    rooms.get(roomId).scene = scene;
    persist();
    socket.to(`scene:${roomId}`).emit("client-broadcast", encrypted, iv);
  });

  socket.on("server-volatile-broadcast", (roomId, encrypted, iv) => {
    if (roomId === session.roomId && encrypted && iv) {
      socket.to(`scene:${roomId}`).emit("client-broadcast", encrypted, iv);
    }
  });

  socket.on("dnd:token:move", (payload, callback) => {
    const result = characterFor(session, payload?.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > 100000 ||
      Math.abs(y) > 100000
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Некорректные координаты",
        status: 400,
      });
    }
    result.character.x = x;
    result.character.y = y;
    result.room.revision += 1;
    persist();
    emitState(session.roomId);
    acknowledge(callback, { ok: true, revision: result.room.revision });
  });

  socket.on("dnd:token:add", (payload, callback) => {
    if (session.role !== "gm") {
      return acknowledge(callback, {
        ok: false,
        error: "Только мастер может добавлять персонажей",
        status: 403,
      });
    }
    const room = rooms.get(session.roomId);
    const id = `character-${randomUUID().slice(0, 8)}`;
    let defaultX = 240;
    const defaultY = 220;
    while (
      room.characters.some(
        (entry) => Math.hypot(entry.x - defaultX, entry.y - defaultY) < 140,
      )
    ) {
      defaultX += 140;
    }
    room.characters.push({
      id,
      name: String(payload?.name || "Новый персонаж").slice(0, 80),
      x: Number.isFinite(payload?.x) ? payload.x : defaultX,
      y: Number.isFinite(payload?.y) ? payload.y : defaultY,
      color: "#7d5c88",
      health: { current: 10, max: 10, temp: 0 },
      sheetUrl: sheetUrl(id),
    });
    room.revision += 1;
    persist();
    emitState(session.roomId);
    acknowledge(callback, { ok: true, characterId: id });
  });

  socket.on("dnd:sheet:open", (payload, callback) => {
    const result = characterFor(session, payload?.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    acknowledge(callback, { ok: true, url: result.character.sheetUrl });
  });

  const receiveSheetEvent = (type, payload, callback) => {
    if (
      !payload ||
      typeof payload !== "object" ||
      payload.characterId !== session.characterId
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Событие принимается только от владельца листа",
        status: 403,
      });
    }
    const result = characterFor(session, payload.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    const { fingerprint: suppliedFingerprint, ...eventPayload } = payload;
    const fingerprint = fingerprintOf(eventPayload);
    if (
      suppliedFingerprint !== fingerprint ||
      !/^[a-f0-9]{64}$/.test(String(suppliedFingerprint))
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Некорректный fingerprint",
        status: 400,
      });
    }
    const room = result.room;
    const key = `${type}:${payload.characterId}:${fingerprint}`;
    if (room.fingerprints[key]) {
      return acknowledge(callback, { ok: true, duplicate: true });
    }
    room.fingerprints[key] = Date.now();
    const fingerprintEntries = Object.entries(room.fingerprints);
    if (fingerprintEntries.length > 5000) {
      room.fingerprints = Object.fromEntries(fingerprintEntries.slice(-4000));
    }
    if (type === "health") {
      const current = Number(payload.current);
      const max = Number(payload.max);
      const temp = Number(payload.temp);
      if (
        ![current, max, temp].every(Number.isFinite) ||
        max < 0 ||
        current < 0 ||
        temp < 0
      ) {
        return acknowledge(callback, {
          ok: false,
          error: "Некорректные HP",
          status: 400,
        });
      }
      result.character.health = { current, max, temp };
    } else {
      room.chat.push({
        id: randomUUID(),
        characterId: payload.characterId,
        characterName: String(
          payload.characterName || result.character.name,
        ).slice(0, 80),
        title: String(payload.title || "Бросок").slice(0, 160),
        formula: String(payload.formula || "").slice(0, 160),
        breakdown: String(payload.breakdown || "").slice(0, 160),
        total: String(payload.total || "").slice(0, 80),
        timestamp: Number(payload.timestamp) || Date.now(),
      });
      room.chat = room.chat.slice(-200);
    }
    room.revision += 1;
    persist();
    emitState(session.roomId);
    acknowledge(callback, { ok: true, revision: room.revision });
  };

  socket.on("dnd:health", (payload, callback) =>
    receiveSheetEvent("health", payload, callback),
  );
  socket.on("dnd:roll", (payload, callback) =>
    receiveSheetEvent("roll", payload, callback),
  );

  socket.on("disconnect", () => {
    const channelRoom = `${socket.data.channel}:${session.roomId}`;
    const clients = io.sockets.adapter.rooms.get(channelRoom);
    io.to(channelRoom).emit("room-user-change", [...(clients || [])]);
  });
});

httpServer.listen(port, host, () => {
  console.log(`DnD server listening on http://${host}:${port}`);
});

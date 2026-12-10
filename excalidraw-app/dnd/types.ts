import type {
  DiceRollPayload,
  HealthChangedPayload,
} from "@longstoryshort/vtt-sdk";

export type DndRole = "gm" | "trusted" | "player";

export interface DndSession {
  roomId: string;
  boardName: string;
  role: DndRole;
  login: string;
  characterId: string | null;
  collabKey: string;
  mustChangePassword: boolean;
}

export interface DndCharacter {
  id: string;
  name: string;
  x: number;
  y: number;
  color: string;
  avatarUrl?: string | null;
  health: HealthChangedPayload;
}

export interface DndPlayer {
  id: string;
  login: string;
  role: "player" | "trusted";
  characterId: string;
  characterName: string;
  sheetUrl: string;
  avatarUrl: string | null;
}

export interface DndManagedCharacter {
  id: string;
  name: string;
  sheetUrl: string | null;
  avatarUrl: string | null;
}

export interface DndOwnerBoard {
  id: string;
  name: string;
  createdAt: number;
  playerCount: number;
  mustChangePassword: boolean;
}

export interface DndChatRoll {
  title: string;
  formula: string;
  breakdown: string;
  total: string;
}

export interface DndChatMessage {
  id: string;
  characterId: string;
  characterName: string;
  kind?: "roll" | "spell";
  title: string;
  description?: string;
  details?: string[];
  rolls?: DndChatRoll[];
  // Boards created before spell cards store a roll directly on the message.
  formula?: string;
  breakdown?: string;
  total?: string;
  timestamp: number;
}

export interface DndLssState {
  configured: boolean;
  authorized: boolean;
  connected: boolean;
}

export interface DndLssStatus extends DndLssState {
  roomId: string | null;
  roomCode: string | null;
  lastError: string;
}

export interface DndRoomState {
  revision: number;
  characters: DndCharacter[];
  chat: DndChatMessage[];
  lss: DndLssState;
}

export type OutboxPayload =
  | { type: "health"; payload: HealthChangedPayload }
  | { type: "roll"; payload: DiceRollPayload };

export type OutboxItem = OutboxPayload & {
  fingerprint: string;
};

export interface DndAck {
  ok: boolean;
  error?: string;
  status?: number;
  duplicate?: boolean;
  revision?: number;
  url?: string;
  characterId?: string;
}

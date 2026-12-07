import type { DiceRollPayload, HealthChangedPayload } from "@longstoryshort/vtt-sdk";

export type DndRole = "gm" | "player";

export interface DndSession {
  token: string;
  roomId: string;
  role: DndRole;
  characterId: string | null;
  collabKey: string;
}

export interface DndCharacter {
  id: string;
  name: string;
  x: number;
  y: number;
  color: string;
  health: HealthChangedPayload;
}

export interface DndChatMessage {
  id: string;
  characterId: string;
  characterName: string;
  title: string;
  formula: string;
  breakdown: string;
  total: string;
  timestamp: number;
}

export interface DndRoomState {
  revision: number;
  characters: DndCharacter[];
  chat: DndChatMessage[];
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

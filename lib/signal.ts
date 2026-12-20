"use client";

import { getApp, getApps, initializeApp } from "firebase/app";
import {
  get,
  getDatabase,
  onChildAdded,
  onDisconnect,
  onValue,
  push,
  ref,
  remove,
  set,
  update,
  type Database,
} from "firebase/database";
import { publicEnv } from "./env";

let db: Database | null = null;

export function getDb(): Database {
  if (db) return db;
  const app = getApps().length ? getApp() : initializeApp(publicEnv.firebase);
  db = getDatabase(app);
  return db;
}

export type TrackRef = { sessionId: string; trackName: string; kind: "audio" | "video" };

// open: the link is enough. restricted: the host lets each person in.
export type RoomMode = "open" | "restricted";

export type RoomNode = {
  hostKey: string;
  mode: RoomMode;
  createdAt: number;
  closed?: boolean;
  closedAt?: number;
};

export type PeerStatus = "pending" | "admitted" | "denied";

export type PeerNode = {
  name: string;
  at: number;
  camOn: boolean;
  micOn: boolean;
  screenOn: boolean;
  tracks?: Record<string, TrackRef>;
  status?: PeerStatus;
  askedAt?: number;
  removed?: boolean;
  muteNonce?: number;
};

export function peerPath(code: string, peerId: string) {
  return `rooms/${code}/peers/${peerId}`;
}

function roomPath(code: string) {
  return `rooms/${code}/meta`;
}

/* ---------- the room itself: who hosts it, and how people get in ---------- */

export async function readRoom(code: string): Promise<RoomNode | null> {
  const snap = await get(ref(getDb(), roomPath(code)));
  return (snap.val() as RoomNode) ?? null;
}

export async function createRoom(code: string, node: RoomNode) {
  await set(ref(getDb(), roomPath(code)), node);
}

export async function patchRoom(code: string, patch: Partial<RoomNode>) {
  await update(ref(getDb(), roomPath(code)), patch);
}

export function watchRoom(code: string, cb: (room: RoomNode | null) => void) {
  return onValue(ref(getDb(), roomPath(code)), (snap) => {
    cb((snap.val() as RoomNode) ?? null);
  });
}

export async function announcePeer(code: string, peerId: string, node: PeerNode) {
  const database = getDb();
  const r = ref(database, peerPath(code, peerId));
  await set(r, node);
  onDisconnect(r).remove();
}

export async function patchPeer(code: string, peerId: string, patch: Partial<PeerNode>) {
  await update(ref(getDb(), peerPath(code, peerId)), patch);
}

// a host action is a write to someone else's node, so it carries a stamp the
// other client can tell apart from its own state
let lastStamp = 0;
export function stamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

export async function forceMute(code: string, peerId: string) {
  await update(ref(getDb(), peerPath(code, peerId)), { micOn: false, muteNonce: stamp() });
}

export async function removePeer(code: string, peerId: string) {
  await update(ref(getDb(), peerPath(code, peerId)), { removed: true });
}

export async function dropPeer(code: string, peerId: string) {
  await remove(ref(getDb(), peerPath(code, peerId)));
}

export function watchPeers(code: string, cb: (peers: Record<string, PeerNode>) => void) {
  return onValue(ref(getDb(), `rooms/${code}/peers`), (snap) => {
    cb((snap.val() as Record<string, PeerNode>) ?? {});
  });
}

export function pushDocUpdate(code: string, peerId: string, updateB64: string) {
  return push(ref(getDb(), `rooms/${code}/doc/u`), { f: peerId, u: updateB64, at: Date.now() });
}

export function watchDocUpdates(
  code: string,
  onUpdate: (updateB64: string, key: string, at: number) => void,
) {
  return onChildAdded(ref(getDb(), `rooms/${code}/doc/u`), (snap) => {
    const v = snap.val();
    if (v?.u) onUpdate(v.u as string, snap.key as string, v.at as number);
  });
}

export function readSnapshot(code: string, cb: (updateB64: string | null) => void) {
  return onValue(
    ref(getDb(), `rooms/${code}/doc/snapshot`),
    (snap) => cb((snap.val()?.u as string) ?? null),
    { onlyOnce: true },
  );
}

export async function writeSnapshot(code: string, peerId: string, updateB64: string) {
  await set(ref(getDb(), `rooms/${code}/doc/snapshot`), { by: peerId, u: updateB64, at: Date.now() });
}

export async function pruneUpdates(code: string, keys: string[]) {
  await Promise.all(keys.map((k) => remove(ref(getDb(), `rooms/${code}/doc/u/${k}`))));
}

export async function saveMinutes(code: string, minutes: unknown) {
  await set(ref(getDb(), `rooms/${code}/minutes`), { minutes, at: Date.now() });
}

export function watchMinutes(code: string, cb: (minutes: unknown | null) => void) {
  return onValue(ref(getDb(), `rooms/${code}/minutes`), (snap) => cb(snap.val()?.minutes ?? null));
}

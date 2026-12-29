import type { Store } from "./store.js";

type Beat = { at: number; due: number };
// Authentication, liveness and task durability never depend on this display field.
export class HeartbeatCheckpoints {
  private pending = new Map<string, Beat>();
  private update;
  private arrive;
  private sequence = 0;
  constructor(private store: Store) {
    this.update = store.db.prepare(
      "UPDATE devices SET last_seen=? WHERE id=? AND revoked_at IS NULL AND (last_seen IS NULL OR last_seen<?)",
    );
    this.arrive = store.db.prepare(
      "UPDATE devices SET last_seen=max(COALESCE(last_seen,0),?),agent_version=? WHERE id=? AND revoked_at IS NULL",
    );
  }
  open(id: string, version: string, at: number, remember: () => void) {
    this.store.transaction(() => {
      remember();
      this.arrive.run(at, version, id);
    });
    this.store.activity.heartbeat_writes++;
    this.discard(id);
    // Spread first checkpoints for devices that enroll together.
    return at + 1000 * (1 + (this.sequence++ % 28));
  }
  beat(id: string, at: number, due: number) {
    const last = this.pending.get(id);
    this.pending.set(id, {
      at: Math.max(last?.at ?? 0, at),
      due: Math.min(last?.due ?? due, due),
    });
  }
  discard(id: string) {
    this.pending.delete(id);
  }
  flush(now: number, id?: string) {
    const rows: [string, Beat][] = [];
    if (id !== undefined) {
      const entry = this.pending.get(id);
      if (entry) rows.push([id, entry]);
    } else
      for (const entry of this.pending) {
        if (entry[1].due <= now) rows.push(entry);
        if (rows.length >= 128 && now !== Infinity) break;
      }
    if (!rows.length) return [];
    this.store.transaction(() => {
      for (const [device, { at }] of rows) this.update.run(at, device, at);
    });
    this.store.activity.heartbeat_writes += rows.length;
    for (const [device] of rows) this.pending.delete(device);
    return rows.map(([device]) => device);
  }
}

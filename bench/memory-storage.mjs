import { Session } from '@shopify/shopify-api';

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** In-memory SessionStorage that returns copies (like a database would) with an optional I/O delay. */
export class MemorySessionStorage {
  constructor({ readMs = 0, writeMs = 0 } = {}) {
    this.rows = new Map();
    this.readMs = readMs;
    this.writeMs = writeMs;
    this.writes = 0;
    this.deletes = 0;
  }
  async storeSession(session) {
    await sleep(this.writeMs);
    this.rows.set(session.id, session.toObject());
    this.writes += 1;
    return true;
  }
  async loadSession(id) {
    await sleep(this.readMs);
    const row = this.rows.get(id);
    return row ? new Session({ ...row }) : undefined;
  }
  async deleteSession(id) {
    this.deletes += 1;
    return this.rows.delete(id);
  }
  async deleteSessions(ids) {
    ids.forEach((id) => this.rows.delete(id));
    return true;
  }
  async findSessionsByShop(shop) {
    return [...this.rows.values()].filter((r) => r.shop === shop).map((r) => new Session({ ...r }));
  }
  peek(id) {
    return this.rows.get(id);
  }
}

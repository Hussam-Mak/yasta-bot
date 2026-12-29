import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { decrypt, encrypt } from './crypto.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, external_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE (platform, external_id));
CREATE TABLE IF NOT EXISTS usage (
  person TEXT NOT NULL, kind TEXT NOT NULL, period TEXT NOT NULL, n INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, period, person));
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL, external_id TEXT NOT NULL, link TEXT NOT NULL, note TEXT,
  author TEXT, title TEXT, text TEXT, summary TEXT, transcript TEXT, on_screen TEXT,
  links TEXT NOT NULL DEFAULT '[]', media TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending', problem TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL,
  UNIQUE (user_id, platform, external_id));
CREATE INDEX IF NOT EXISTS posts_queue ON posts (status, next_attempt_at);
CREATE TABLE IF NOT EXISTS post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, tag TEXT NOT NULL, PRIMARY KEY (post_id, tag));
CREATE TABLE IF NOT EXISTS link_codes (
  code_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS auth_requests (
  id_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, params TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  params TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id TEXT NOT NULL, client_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, resource TEXT, expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS tokens_client ON tokens (client_id);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, body TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, received_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pieces (
  id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, file_id TEXT, mime_type TEXT, duration_ms INTEGER, text TEXT, state TEXT NOT NULL DEFAULT 'new');
CREATE INDEX IF NOT EXISTS pieces_post ON pieces (post_id);
CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, sealed TEXT NOT NULL);
`;

export class Db {
  readonly sql: DatabaseSync;
  readonly #secret: string;

  constructor(path: string, secret: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.#secret = secret;
    this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
    this.sql.exec(SCHEMA);
  }

  get<T>(query: string, ...args: SQLInputValue[]): T | undefined {
    return this.sql.prepare(query).get(...args) as T | undefined;
  }
  all<T>(query: string, ...args: SQLInputValue[]): T[] {
    return this.sql.prepare(query).all(...args) as T[];
  }
  run(query: string, ...args: SQLInputValue[]): number {
    return Number(this.sql.prepare(query).run(...args).changes);
  }
  tx<T>(work: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  /** Bot tokens and chat keys are encrypted at rest with APP_SECRET. */
  getSecret<T>(name: string): T | undefined {
    const row = this.get<{ sealed: string }>('SELECT sealed FROM secrets WHERE name = ?', name);
    return row && (JSON.parse(decrypt(this.#secret, row.sealed)) as T);
  }
  setSecret(name: string, value: unknown): void {
    this.run('INSERT INTO secrets (name, sealed) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed',
      name, encrypt(this.#secret, JSON.stringify(value)));
  }
  deleteSecret(name: string): void {
    this.run('DELETE FROM secrets WHERE name = ?', name);
  }

  /** Clears expired sign-in data and old event ids. */
  sweep(now = Date.now()): void {
    for (const table of ['link_codes', 'auth_requests', 'auth_codes', 'tokens']) {
      this.run(`DELETE FROM ${table} WHERE expires_at < ?`, now);
    }
    this.run('DELETE FROM events WHERE received_at < ?', now - 7 * 86_400_000);
    this.run('DELETE FROM usage WHERE updated_at < ?', now - 62 * 86_400_000);
    this.run(`DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM tokens)
      AND id NOT IN (SELECT client_id FROM auth_requests) AND id NOT IN (SELECT client_id FROM auth_codes)`, now - 86_400_000);
  }
}

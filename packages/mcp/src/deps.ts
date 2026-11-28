import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AppConfig, CalendarConfig, RuleTable, Template } from '@rw/core';
import type { Store } from '@rw/db';

// Object storage for evidence attachments and staged bulk files. Production uses the bank's object
// storage with server-side encryption and KMS keys (spec 6.2, 8.3); this adapter encrypts with
// AES-256-GCM so local data is not stored in clear.
export interface ObjectStore {
  put(key: string, data: Buffer | string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
}

export function fsObjectStore(root: string, keyHex?: string): ObjectStore {
  const key = keyHex ? Buffer.from(keyHex, 'hex') : randomBytes(32); // ephemeral key if none configured
  if (key.length !== 32) throw new Error('OBJECT_STORE_KEY must be 32 bytes hex');
  const path = (k: string) => {
    if (!/^[A-Za-z0-9/_.-]+$/.test(k) || k.includes('..')) throw new Error('Invalid object key');
    return resolve(root, k);
  };
  return {
    async put(k, data) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([c.update(typeof data === 'string' ? Buffer.from(data) : data), c.final()]);
      const p = path(k);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, Buffer.concat([iv, c.getAuthTag(), enc]));
    },
    async get(k) {
      const p = path(k);
      if (!existsSync(p)) return null;
      const raw = readFileSync(p);
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
    },
  };
}

export function memoryObjectStore(): ObjectStore & { keys(): string[] } {
  const m = new Map<string, Buffer>();
  return {
    put: async (k, d) => void m.set(k, Buffer.from(d)),
    get: async (k) => m.get(k) ?? null,
    keys: () => [...m.keys()],
  };
}

export interface CapabilityDeps {
  store: Store;
  config: AppConfig;
  calendar: CalendarConfig;
  objects: ObjectStore;
  staging: ObjectStore;
  now: () => string;
  ruleTables: () => Promise<RuleTable[]>;
  templates: () => Promise<Template[]>;
  killSwitches: () => Promise<Record<string, boolean>>;
}

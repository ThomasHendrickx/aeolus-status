import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What one run of the checks leaves for the next, by key: a check's slug. A run always writes a value, so the workflow carries the newest on. */
export interface Memory {
  read(key: string): string | undefined;
  write(key: string, value: string): void;
}

/** A memory in a folder, one file per key: the workflow carries the folder from one run to the next. */
export function fileMemory(dir: string): Memory {
  const file = (key: string): string => join(dir, key);
  return {
    read(key) {
      try {
        return readFileSync(file(key), 'utf8');
      } catch {
        return undefined;
      }
    },
    write(key, value) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file(key), value);
    },
  };
}

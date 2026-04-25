import { existsSync, mkdirSync } from 'fs';

export const MEETING_STORAGE_DIR = process.env.STORAGE_DIR ?? 'storage';

export function ensureMeetingStorageDir(): void {
  if (!existsSync(MEETING_STORAGE_DIR)) {
    mkdirSync(MEETING_STORAGE_DIR, { recursive: true });
  }
}

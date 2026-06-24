import { existsSync, mkdirSync } from 'fs';
import { writeFile } from 'fs/promises';
import { resolve } from 'path';
import { convertAnyAudioToWav } from './meeting-audio-ffmpeg.util';

export const MEETING_STORAGE_DIR = process.env.STORAGE_DIR ?? 'storage';

export function ensureMeetingStorageDir(): void {
  if (!existsSync(MEETING_STORAGE_DIR)) {
    mkdirSync(MEETING_STORAGE_DIR, { recursive: true });
  }
}

export interface SavedMeetingAudio {
  filename: string;
  filePath: string;
  wavBuffer: Buffer;
}

/**
 * Convert any uploaded audio to WAV and persist it to disk under MEETING_STORAGE_DIR.
 *
 * Audio is the source of truth — this must run BEFORE any DB row is created, so a
 * mid-upload failure cannot leave an orphan meeting record without playable audio.
 */
export async function saveMeetingAudioToStorage(buffer: Buffer): Promise<SavedMeetingAudio> {
  ensureMeetingStorageDir();
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const filename = `meeting-${unique}.wav`;
  const filePath = resolve(MEETING_STORAGE_DIR, filename);
  const wavBuffer = await convertAnyAudioToWav(buffer);
  await writeFile(filePath, wavBuffer);
  return { filename, filePath, wavBuffer };
}

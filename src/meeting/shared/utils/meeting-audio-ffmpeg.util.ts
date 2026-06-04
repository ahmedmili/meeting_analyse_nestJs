import { spawn } from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

export type AudioDownloadFormat = 'wav' | 'mp3' | 'ogg' | 'webm' | 'flac' | 'm4a';

export function normalizeAudioDownloadFormat(value: string | undefined): AudioDownloadFormat {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'mp3' || v === 'ogg' || v === 'webm' || v === 'flac' || v === 'm4a' || v === 'wav') return v;
  return 'wav';
}

export function ffmpegOutputMime(format: AudioDownloadFormat): string {
  if (format === 'mp3') return 'audio/mpeg';
  if (format === 'ogg') return 'audio/ogg';
  if (format === 'webm') return 'audio/webm';
  if (format === 'flac') return 'audio/flac';
  if (format === 'm4a') return 'audio/mp4';
  return 'audio/wav';
}

export function ffmpegOutputExt(format: AudioDownloadFormat): string {
  return format === 'm4a' ? '.m4a' : `.${format}`;
}

export async function convertAnyAudioToWav(inputBuffer: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'meeting-audio-'));
  const inputPath = join(dir, 'input.bin');
  const outputPath = join(dir, 'normalized.wav');
  try {
    await writeFile(inputPath, inputBuffer);
    await new Promise<void>((resolve, reject) => {
      const args = [
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-acodec',
        'pcm_s16le',
        '-ar',
        '48000',
        '-ac',
        '1',
        '-af',
        'highpass=f=80',
        outputPath,
      ];
      const proc = spawn('ffmpeg', args, { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', (err) => reject(new Error(`ffmpeg indisponible: ${err.message}`)));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg conversion vers WAV échouée (${code}): ${stderr}`));
      });
    });
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function convertWavForDownload(
  inputPath: string,
  format: AudioDownloadFormat,
): Promise<Buffer> {
  if (format === 'wav') {
    return readFile(inputPath);
  }
  const dir = await mkdtemp(join(tmpdir(), 'meeting-audio-export-'));
  const outputPath = join(dir, `audio${ffmpegOutputExt(format)}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const args = ['-y', '-i', inputPath, '-vn'];
      if (format === 'mp3') args.push('-codec:a', 'libmp3lame', '-q:a', '2');
      if (format === 'ogg') args.push('-codec:a', 'libopus', '-b:a', '128k');
      if (format === 'webm') args.push('-codec:a', 'libopus', '-b:a', '128k');
      if (format === 'flac') args.push('-codec:a', 'flac');
      if (format === 'm4a') args.push('-codec:a', 'aac', '-b:a', '160k');
      args.push(outputPath);
      const proc = spawn('ffmpeg', args, { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      proc.on('error', (err) => reject(new Error(`ffmpeg indisponible: ${err.message}`)));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg export ${format} échoué (${code}): ${stderr}`));
      });
    });
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

import { normalizeAudioDownloadFormat } from './meeting-audio-ffmpeg.util';

describe('meeting-audio-ffmpeg.util', () => {
  it('normalizes download format aliases', () => {
    expect(normalizeAudioDownloadFormat('wav')).toBe('wav');
    expect(normalizeAudioDownloadFormat('MP3')).toBe('mp3');
    expect(normalizeAudioDownloadFormat('unknown')).toBe('wav');
  });
});

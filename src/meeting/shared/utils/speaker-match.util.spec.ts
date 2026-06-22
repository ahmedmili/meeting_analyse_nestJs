import { enrichSpeakerInfoFromPrisma } from './speaker-match.util';

describe('speaker-match user scoping', () => {
  const originalIncludeLegacy = process.env.SPEAKER_MATCH_INCLUDE_LEGACY_GLOBAL;

  afterEach(() => {
    if (originalIncludeLegacy === undefined) {
      delete process.env.SPEAKER_MATCH_INCLUDE_LEGACY_GLOBAL;
    } else {
      process.env.SPEAKER_MATCH_INCLUDE_LEGACY_GLOBAL = originalIncludeLegacy;
    }
  });

  it('queries speaker profiles for the meeting owner only by default', async () => {
    const prisma = {
      speakerProfile: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p-owner', name: 'Alice', userId: 'user-a', embeddings: [[1, 0]] },
        ]),
      },
    } as any;

    const out = await enrichSpeakerInfoFromPrisma(
      prisma,
      {
        SPEAKER_00: {
          name: null,
          profile_id: null,
          confidence: null,
          embedding: [1, 0],
        } as any,
      },
      'user-a',
      0.8,
    );

    expect(prisma.speakerProfile.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-a' },
    });
    expect(out.SPEAKER_00.name).toBe('Alice');
    expect(out.SPEAKER_00.profile_id).toBe('p-owner');
  });

  it('clears Python-provided identities outside the allowed owner scope', async () => {
    const prisma = {
      speakerProfile: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p-owner', name: 'Alice', userId: 'user-a', embeddings: [[1, 0]] },
        ]),
      },
    } as any;

    const out = await enrichSpeakerInfoFromPrisma(
      prisma,
      {
        SPEAKER_00: {
          name: 'Bob',
          profile_id: 'p-other',
          confidence: 0.99,
          embedding: [1, 0],
          identity_mode: 'auto_assign',
          profile_match_source: 'python',
        } as any,
      },
      'user-a',
      0.8,
    );

    expect(out.SPEAKER_00.name).toBeNull();
    expect(out.SPEAKER_00.profile_id).toBeNull();
    expect(out.SPEAKER_00.confidence).toBeNull();
    expect(out.SPEAKER_00.identity_mode).toBe('needs_review');
  });

  it('includes legacy global profiles only when explicitly enabled', async () => {
    process.env.SPEAKER_MATCH_INCLUDE_LEGACY_GLOBAL = 'true';
    const prisma = {
      speakerProfile: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p-legacy', name: 'Legacy Alice', userId: null, embeddings: [[1, 0]] },
        ]),
      },
    } as any;

    await enrichSpeakerInfoFromPrisma(
      prisma,
      {
        SPEAKER_00: {
          name: null,
          profile_id: null,
          confidence: null,
          embedding: [1, 0],
        } as any,
      },
      'user-a',
      0.8,
    );

    expect(prisma.speakerProfile.findMany).toHaveBeenCalledWith({
      where: { OR: [{ userId: 'user-a' }, { userId: null }] },
    });
  });
});

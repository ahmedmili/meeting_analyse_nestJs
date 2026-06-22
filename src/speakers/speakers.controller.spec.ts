import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SpeakersController } from './speakers.controller';

function makeController() {
  const prisma: any = {
    speakerProfile: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    meeting: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  };
  const ai: any = {
    previewEnrollSpeaker: jest.fn(),
    enrollSpeaker: jest.fn(),
    registerSpeaker: jest.fn(),
  };
  return { controller: new SpeakersController(prisma, ai), prisma, ai };
}

describe('SpeakersController', () => {
  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_x';
    process.env.REQUIRE_AUTH_FOR_SPEAKERS = 'true';
  });

  it('rejects list when requester is unauthenticated', async () => {
    const { controller } = makeController();
    await expect(controller.listSpeakers({} as any)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('validates embedding values on create', async () => {
    const { controller } = makeController();
    await expect(
      controller.createSpeaker(
        { authUserId: 'u1' } as any,
        { name: 'Alice', embedding: [1, NaN] as any },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects adding an embedding to another user speaker profile', async () => {
    const { controller, prisma } = makeController();
    prisma.speakerProfile.findUnique.mockResolvedValue({
      id: 'profile-other',
      name: 'Alice',
      userId: 'u2',
      embeddings: [[1, 0]],
    });

    await expect(
      controller.createSpeaker(
        { authUserId: 'u1' } as any,
        { name: 'Alice', embedding: [1, 0], profile_id: 'profile-other' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.speakerProfile.update).not.toHaveBeenCalled();
  });

  it('maps enroll null response to ServiceUnavailableException', async () => {
    const { controller, ai } = makeController();
    ai.enrollSpeaker.mockResolvedValue(null);
    await expect(
      controller.enrollSpeaker(
        { authUserId: 'u1' } as any,
        { buffer: Buffer.from('a'), originalname: 'a.wav' } as any,
        'Alice',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('maps enroll failed response to BadGatewayException', async () => {
    const { controller, ai } = makeController();
    ai.enrollSpeaker.mockResolvedValue({ ok: false, error: 'upstream down' });
    await expect(
      controller.enrollSpeaker(
        { authUserId: 'u1' } as any,
        { buffer: Buffer.from('a'), originalname: 'a.wav' } as any,
        'Alice',
      ),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('persists from-meeting enrollment directly in owner-scoped Prisma profile', async () => {
    const { controller, prisma, ai } = makeController();
    prisma.meeting.findUnique.mockResolvedValue({
      userId: 'u1',
      speakerInfo: {
        SPEAKER_00: { embedding: [1, 0] },
      },
    });
    prisma.speakerProfile.findUnique.mockResolvedValue({
      id: 'profile-1',
      name: 'Alice',
      userId: 'u1',
      embeddings: [[0.9, 0.1]],
    });
    prisma.speakerProfile.update.mockResolvedValue({
      id: 'profile-1',
      name: 'Alice',
      userId: 'u1',
      embeddings: [[0.9, 0.1], [1, 0]],
    });

    const res = await controller.enrollFromMeeting(
      { authUserId: 'u1' } as any,
      {
        meetingId: 'meeting-1',
        speakerId: 'SPEAKER_00',
        name: 'Alice',
        profile_id: 'profile-1',
      } as any,
    );

    expect(ai.registerSpeaker).not.toHaveBeenCalled();
    expect(prisma.speakerProfile.update).toHaveBeenCalledWith({
      where: { id: 'profile-1' },
      data: {
        name: 'Alice',
        embeddings: [[0.9, 0.1], [1, 0]],
        userId: 'u1',
      },
    });
    expect(res).toEqual(expect.objectContaining({
      ok: true,
      profile_id: 'profile-1',
      source: 'meeting_speaker_info',
    }));
  });
});

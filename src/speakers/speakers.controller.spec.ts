import {
  BadGatewayException,
  BadRequestException,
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
});

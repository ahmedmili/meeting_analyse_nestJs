import { UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';
import { MeetingProgressController } from './meeting-progress.controller';
import { MeetingProgressService } from './meeting-progress.service';
import { MeetingProgressTokenService } from './meeting-progress-token.service';

describe('MeetingProgressController', () => {
  let controller: MeetingProgressController;
  const originalClerkSecret = process.env.CLERK_SECRET_KEY;

  const mockProgress = { stream: jest.fn() };
  const mockTokens = {
    getSecret: jest.fn().mockReturnValue('stream-secret'),
    sign: jest.fn().mockReturnValue('signed-token'),
    verify: jest.fn(),
  };

  beforeEach(async () => {
    delete process.env.CLERK_SECRET_KEY;
    mockTokens.sign.mockClear();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MeetingProgressController],
      providers: [
        { provide: MeetingProgressService, useValue: mockProgress },
        { provide: MeetingProgressTokenService, useValue: mockTokens },
        ClerkAuthGuard,
      ],
    }).compile();

    controller = module.get(MeetingProgressController);
  });

  afterAll(() => {
    if (originalClerkSecret === undefined) {
      delete process.env.CLERK_SECRET_KEY;
    } else {
      process.env.CLERK_SECRET_KEY = originalClerkSecret;
    }
  });

  it('sans CLERK_SECRET_KEY : signe avec user_id query', () => {
    const res = controller.getProgressToken(
      { headers: {} } as any,
      'meeting-1',
      'user_dev',
    );

    expect(res).toEqual({ token: 'signed-token' });
    expect(mockTokens.sign).toHaveBeenCalledWith('meeting-1', 'user_dev');
  });

  it('sans CLERK_SECRET_KEY ni user_id : 401', () => {
    expect(() =>
      controller.getProgressToken({ headers: {} } as any, 'meeting-1', undefined),
    ).toThrow(UnauthorizedException);
  });

  it('avec CLERK_SECRET_KEY : exige req.authUserId', () => {
    process.env.CLERK_SECRET_KEY = 'sk_test_x';

    expect(() =>
      controller.getProgressToken({ headers: {} } as any, 'meeting-1', 'user_dev'),
    ).toThrow(UnauthorizedException);

    const res = controller.getProgressToken(
      { authUserId: 'clerk-user-1', headers: {} } as any,
      'meeting-1',
      'user_dev',
    );
    expect(res).toEqual({ token: 'signed-token' });
    expect(mockTokens.sign).toHaveBeenCalledWith('meeting-1', 'clerk-user-1');
  });
});

import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { UnauthorizedException } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { PrismaService } from '../../prisma/prisma.service';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';

describe('MeetingsController', () => {
  let controller: MeetingsController;
  const mockMeeting = {
    count: jest.fn(),
    findMany: jest.fn(),
  };
  const mockPrisma = {
    meeting: mockMeeting,
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  };

  const originalSecret = process.env.CLERK_SECRET_KEY;

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.CLERK_SECRET_KEY;
    const moduleRef = await Test.createTestingModule({
      controllers: [MeetingsController],
      providers: [
        { provide: PrismaService, useValue: mockPrisma },
        Reflector,
        ClerkAuthGuard,
      ],
    }).compile();
    controller = moduleRef.get(MeetingsController);
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.CLERK_SECRET_KEY;
    } else {
      process.env.CLERK_SECRET_KEY = originalSecret;
    }
  });

  it('retourne items et pagination (filtré par user_id sans Clerk serveur)', async () => {
    const items = [
      {
        id: 'meeting-1',
        title: 'Test',
        file: null,
        participants: null,
        meetingDate: null,
        lang: 'fr',
        userId: 'user-a',
        categoryId: null,
        summaryModel: null,
        detectedLanguage: null,
        aiStatus: null,
        transcript: 'Bonjour',
        createdAt: new Date('2026-01-01'),
      },
    ];
    mockMeeting.count.mockResolvedValue(1);
    mockMeeting.findMany.mockResolvedValue(items);

    const res = await controller.listMeetings(
      { headers: {} } as any,
      '1',
      '10',
      'user-a',
    );

    expect(res.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
    expect(res.items).toEqual([
      {
        id: 'meeting-1',
        title: 'Test',
        file: null,
        participants: null,
        meetingDate: null,
        lang: 'fr',
        userId: 'user-a',
        categoryId: null,
        summaryModel: null,
        detectedLanguage: null,
        aiStatus: null,
        createdAt: items[0].createdAt,
        hasIaContent: true,
      },
    ]);
    expect(mockMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 10,
        where: { userId: 'user-a' },
      }),
    );
  });

  it('sans user_id et sans Clerk : liste vide sans appeler Prisma', async () => {
    const res = await controller.listMeetings({ headers: {} } as any, '1', '10', undefined);

    expect(res.items).toEqual([]);
    expect(res.pagination.total).toBe(0);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('totalPages vaut au moins 1 quand total est 0', async () => {
    mockMeeting.count.mockResolvedValue(0);
    mockMeeting.findMany.mockResolvedValue([]);

    const res = await controller.listMeetings(
      { headers: {} } as any,
      '1',
      '10',
      'user-b',
    );

    expect(res.pagination.totalPages).toBe(1);
  });

  it('plafonne limit à 100', async () => {
    mockMeeting.count.mockResolvedValue(0);
    mockMeeting.findMany.mockResolvedValue([]);

    await controller.listMeetings({ headers: {} } as any, '1', '999', 'user-c');

    expect(mockMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100, where: { userId: 'user-c' } }),
    );
  });

  it('avec CLERK_SECRET_KEY : filtre par req.authUserId', async () => {
    process.env.CLERK_SECRET_KEY = 'sk_test_x';
    mockMeeting.count.mockResolvedValue(0);
    mockMeeting.findMany.mockResolvedValue([]);

    await controller.listMeetings(
      { headers: {}, authUserId: 'clerk-user-1' } as any,
      '1',
      '10',
      'ignored-query',
    );

    expect(mockMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'clerk-user-1' } }),
    );
  });

  it('avec CLERK_SECRET_KEY et sans authUserId : 401', async () => {
    process.env.CLERK_SECRET_KEY = 'sk_test_x';
    await expect(
      controller.listMeetings({ headers: {} } as any, '1', '10'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

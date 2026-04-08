import { Test } from '@nestjs/testing';
import { MeetingsController } from './meetings.controller';
import { PrismaService } from '../prisma/prisma.service';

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

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      controllers: [MeetingsController],
      providers: [{ provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    controller = moduleRef.get(MeetingsController);
  });

  it('retourne items et pagination', async () => {
    const items = [
      {
        id: 'meeting-1',
        title: 'Test',
        file: null,
        participants: null,
        meetingDate: null,
        lang: 'fr',
        userId: null,
        categoryId: null,
        summaryModel: null,
        detectedLanguage: null,
        aiStatus: null,
        createdAt: new Date('2026-01-01'),
      },
    ];
    mockMeeting.count.mockResolvedValue(1);
    mockMeeting.findMany.mockResolvedValue(items);

    const res = await controller.listMeetings('1', '10');

    expect(res.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
    expect(res.items).toEqual(items);
    expect(mockMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0, take: 10 }),
    );
  });

  it('totalPages vaut au moins 1 quand total est 0', async () => {
    mockMeeting.count.mockResolvedValue(0);
    mockMeeting.findMany.mockResolvedValue([]);

    const res = await controller.listMeetings('1', '10');

    expect(res.pagination.totalPages).toBe(1);
  });

  it('plafonne limit à 100', async () => {
    mockMeeting.count.mockResolvedValue(0);
    mockMeeting.findMany.mockResolvedValue([]);

    await controller.listMeetings('1', '999');

    expect(mockMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100 }),
    );
  });
});

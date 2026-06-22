import { BadGatewayException } from '@nestjs/common';
import { MeetingController } from './meeting.controller';

describe('MeetingController persistent chat', () => {
  const originalClerkSecret = process.env.CLERK_SECRET_KEY;
  const meeting = {
    id: 'meeting-1',
    title: 'Planning',
    meetingDate: '2026-05-28',
    participants: 'Alice',
    aiStatus: 'ok',
    detectedLanguage: 'en',
    lang: 'en',
    userId: 'user-1',
    summary: { context: 'Q2 budget and launch planning', key_points: ['Budget', 'Launch'] },
    structured: null,
    diarizedTranscript: [],
    transcript: 'The team discusses Q2 budget and launch planning.',
  };

  const req = { headers: {} } as any;

  beforeEach(() => {
    delete process.env.CLERK_SECRET_KEY;
  });

  afterEach(() => {
    if (originalClerkSecret === undefined) {
      delete process.env.CLERK_SECRET_KEY;
    } else {
      process.env.CLERK_SECRET_KEY = originalClerkSecret;
    }
  });

  function makeController(overrides?: {
    ai?: Record<string, jest.Mock>;
    chat?: Record<string, jest.Mock>;
    meetingFindUnique?: jest.Mock;
  }) {
    const chat = {
      findMany: jest.fn(),
      create: jest.fn(),
      deleteMany: jest.fn(),
      ...(overrides?.chat ?? {}),
    };
    const prisma = {
      meeting: {
        findUnique: overrides?.meetingFindUnique ?? jest.fn().mockResolvedValue(meeting),
      },
      meetingChatMessage: chat,
    } as any;
    const ai = {
      runMeetingChat: jest.fn().mockResolvedValue({
        ok: true,
        reply: 'It is about Q2 budget.',
        model_used: 'hf_api:test',
        sources: [{ id: 'summary', score: 1, preview: 'Q2 budget' }],
        retrieval_used: true,
      }),
      ...(overrides?.ai ?? {}),
    } as any;
    const meetingAccess = {
      getVisibleMeeting: jest.fn().mockImplementation(async () => meeting),
    };
    const controller = new MeetingController(ai, prisma, {} as any, {} as any, meetingAccess as any);
    return { controller, prisma, ai, chat };
  }

  it('loads persisted chat history ordered by creation', async () => {
    const { controller, chat } = makeController({
      chat: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'm1',
            role: 'user',
            content: 'Hi',
            modelUsed: null,
            sources: null,
            retrievalUsed: null,
            createdAt: new Date('2026-05-28T10:00:00Z'),
          },
        ]),
      } as any,
    });

    const res = await controller.getMeetingChatHistory(req, 'meeting-1');

    expect(chat.findMany).toHaveBeenCalledWith({
      where: { meetingId: 'meeting-1', userId: 'user-1' },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
    expect(res.messages).toEqual([
      {
        id: 'm1',
        role: 'user',
        text: 'Hi',
        model_used: undefined,
        sources: [],
        retrieval_used: undefined,
        created_at: new Date('2026-05-28T10:00:00Z'),
      },
    ]);
  });

  it('clears persisted chat for the visible meeting/user', async () => {
    const { controller, chat } = makeController({
      chat: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) } as any,
    });

    const res = await controller.clearMeetingChatHistory(req, 'meeting-1');

    expect(chat.deleteMany).toHaveBeenCalledWith({
      where: { meetingId: 'meeting-1', userId: 'user-1' },
    });
    expect(res).toEqual({ ok: true, deleted: 2 });
  });

  it('saves user and assistant messages and sends saved recent history to AI', async () => {
    const userCreated = {
      id: 'u1',
      role: 'user',
      content: 'What is this about?',
      modelUsed: null,
      sources: null,
      retrievalUsed: null,
      createdAt: new Date('2026-05-28T10:00:00Z'),
    };
    const assistantCreated = {
      id: 'a1',
      role: 'assistant',
      content: 'It is about Q2 budget.',
      modelUsed: 'hf_api:test',
      sources: [{ id: 'summary', preview: 'Q2 budget' }],
      retrievalUsed: true,
      createdAt: new Date('2026-05-28T10:00:02Z'),
    };
    const { controller, ai, chat } = makeController({
      chat: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'old1',
            role: 'user',
            content: 'previous question',
            modelUsed: null,
            sources: null,
            retrievalUsed: null,
            createdAt: new Date('2026-05-28T09:59:00Z'),
          },
        ]),
        create: jest.fn().mockResolvedValueOnce(userCreated).mockResolvedValueOnce(assistantCreated),
      } as any,
    });

    const res = await controller.meetingChat(req, 'meeting-1', { message: 'What is this about?' } as any);

    expect(chat.create).toHaveBeenNthCalledWith(1, {
      data: {
        meetingId: 'meeting-1',
        userId: 'user-1',
        role: 'user',
        content: 'What is this about?',
      },
    });
    expect(ai.runMeetingChat).toHaveBeenCalledWith(expect.objectContaining({
      history: [{ role: 'user', content: 'previous question' }],
    }));
    expect(chat.create).toHaveBeenNthCalledWith(2, {
      data: {
        meetingId: 'meeting-1',
        userId: 'user-1',
        role: 'assistant',
        content: 'It is about Q2 budget.',
        modelUsed: 'hf_api:test',
        sources: [{ id: 'summary', score: 1, preview: 'Q2 budget' }],
        retrievalUsed: true,
      },
    });
    expect(res.assistant_message?.id).toBe('a1');
  });

  it('does not save assistant message when AI returns invalid response', async () => {
    const { controller, chat } = makeController({
      ai: { runMeetingChat: jest.fn().mockResolvedValue({ ok: false, error: 'bad' }) },
      chat: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({
          id: 'u1',
          role: 'user',
          content: 'Question',
          modelUsed: null,
          sources: null,
          retrievalUsed: null,
          createdAt: new Date(),
        }),
      } as any,
    });

    await expect(controller.meetingChat(req, 'meeting-1', { message: 'Question' } as any)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(chat.create).toHaveBeenCalledTimes(1);
  });
});

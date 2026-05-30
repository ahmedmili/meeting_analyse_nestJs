import { Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMeetingVisibleToRequester } from './utils';

@Injectable()
export class MeetingAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async getVisibleMeeting<T extends object = any>(
    req: Request,
    id: string,
    options: Omit<Parameters<PrismaService['meeting']['findUnique']>[0], 'where'> = {},
  ): Promise<T> {
    const meeting = await this.prisma.meeting.findUnique({
      ...options,
      where: { id },
    } as any);
    if (!meeting) {
      throw new NotFoundException(`Réunion introuvable : ${id}`);
    }
    assertMeetingVisibleToRequester(req, (meeting as { userId?: string | null }).userId);
    return meeting as T;
  }
}

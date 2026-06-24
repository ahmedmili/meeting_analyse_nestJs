import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMeetingVisibleToRequester } from './utils';

@Injectable()
export class MeetingAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async getVisibleMeeting<T = NonNullable<Awaited<ReturnType<PrismaService['meeting']['findUnique']>>>>(
    req: Request,
    id: string,
    options: Omit<Prisma.MeetingFindUniqueArgs, 'where'> = {},
  ): Promise<T> {
    const meeting = await this.prisma.meeting.findUnique({
      ...options,
      where: { id },
    });
    if (!meeting) {
      throw new NotFoundException(`Réunion introuvable : ${id}`);
    }
    assertMeetingVisibleToRequester(req, (meeting as { userId?: string | null }).userId);
    return meeting as unknown as T;
  }
}

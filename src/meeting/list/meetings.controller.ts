import {
  Controller,
  Get,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';

@UseGuards(ClerkAuthGuard)
@Controller('meetings')
export class MeetingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async listMeetings(
    @Req() req: Request,
    @Query('page') pageQuery?: string,
    @Query('limit') limitQuery?: string,
    /** Filtre côté dev (sans `CLERK_SECRET_KEY`) : uniquement les réunions de cet utilisateur. */
    @Query('user_id') userIdQuery?: string,
  ) {
    const page = Math.max(parseInt(pageQuery ?? '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(limitQuery ?? '10', 10) || 10, 1), 100);
    const skip = (page - 1) * limit;

    const secret = process.env.CLERK_SECRET_KEY?.trim();
    const authId = req.authUserId;

    let where: Prisma.MeetingWhereInput = {};

    if (secret) {
      if (!authId) {
        throw new UnauthorizedException();
      }
      where = { userId: authId };
    } else {
      const uid = (userIdQuery ?? '').trim();
      if (uid) {
        where = { userId: uid };
      } else {
        return {
          items: [],
          pagination: {
            page,
            limit,
            total: 0,
            totalPages: 1,
          },
        };
      }
    }

    const [total, items] = await this.prisma.$transaction([
      this.prisma.meeting.count({ where }),
      this.prisma.meeting.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          file: true,
          participants: true,
          meetingDate: true,
          lang: true,
          userId: true,
          categoryId: true,
          summaryModel: true,
          detectedLanguage: true,
          aiStatus: true,
          aiError: true,
          transcript: true,
          createdAt: true,
        } as any,
      }),
    ]);

    const mappedItems = items.map((m) => ({
      ...m,
      transcript: undefined,
      hasIaContent: Boolean(String((m as any).transcript ?? '').trim()),
    }));

    return {
      items: mappedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
      },
    };
  }
}

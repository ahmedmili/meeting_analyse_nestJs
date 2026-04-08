import { Controller, Get, Query } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Controller('meetings')
export class MeetingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async listMeetings(
    @Query('page') pageQuery?: string,
    @Query('limit') limitQuery?: string,
  ) {
    const page = Math.max(parseInt(pageQuery ?? '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(limitQuery ?? '10', 10) || 10, 1), 100);
    const skip = (page - 1) * limit;

    const [total, items] = await this.prisma.$transaction([
      this.prisma.meeting.count(),
      this.prisma.meeting.findMany({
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
          createdAt: true,
        },
      }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
      },
    };
  }
}

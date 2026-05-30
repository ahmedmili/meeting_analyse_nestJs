import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class MeetingPipelineLogger {
  private readonly logger = new Logger(MeetingPipelineLogger.name);

  structured(
    level: 'log' | 'warn' | 'error',
    event: string,
    meetingId: string,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = {
      ts: new Date().toISOString(),
      event,
      meeting_id: meetingId,
      ...extra,
    };
    const line = JSON.stringify(payload);
    if (level === 'error') this.logger.error(line);
    else if (level === 'warn') this.logger.warn(line);
    else this.logger.log(line);
  }

  error(message: string, trace?: string): void {
    this.logger.error(message, trace);
  }
}

import { Injectable } from '@nestjs/common';

@Injectable()
export class MeetingReprocessService {
  private readonly activeReprocessRuns = new Map<string, string>();

  startRun(meetingId: string): string {
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.activeReprocessRuns.set(meetingId, runId);
    return runId;
  }

  isCurrentRun(meetingId: string, runId: string): boolean {
    return this.activeReprocessRuns.get(meetingId) === runId;
  }

  finishRun(meetingId: string, runId: string): void {
    if (this.isCurrentRun(meetingId, runId)) {
      this.activeReprocessRuns.delete(meetingId);
    }
  }
}

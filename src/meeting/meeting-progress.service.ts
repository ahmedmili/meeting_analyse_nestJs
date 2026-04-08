import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';

export interface MeetingProgressEvent {
  step: string;
  message: string;
  done?: boolean;
}

@Injectable()
export class MeetingProgressService {
  private readonly streams = new Map<string, Subject<MeetingProgressEvent>>();

  stream(meetingId: string): Observable<MeetingProgressEvent> {
    return this.getOrCreate(meetingId).asObservable();
  }

  emit(meetingId: string, event: MeetingProgressEvent): void {
    this.getOrCreate(meetingId).next(event);
    if (event.done) {
      this.complete(meetingId);
    }
  }

  complete(meetingId: string): void {
    const stream = this.streams.get(meetingId);
    if (!stream) return;
    stream.complete();
    this.streams.delete(meetingId);
  }

  private getOrCreate(meetingId: string): Subject<MeetingProgressEvent> {
    let stream = this.streams.get(meetingId);
    if (!stream) {
      stream = new Subject<MeetingProgressEvent>();
      this.streams.set(meetingId, stream);
    }
    return stream;
  }
}

import { Injectable } from '@nestjs/common';
import { Observable, Subject, concat, of } from 'rxjs';

export interface MeetingProgressEvent {
  step: string;
  message: string;
  done?: boolean;
  progress_pct?: number;
  speaker_count?: number;
}

@Injectable()
export class MeetingProgressService {
  private readonly streams = new Map<string, Subject<MeetingProgressEvent>>();
  private readonly lastEvents = new Map<string, MeetingProgressEvent>();

  stream(meetingId: string): Observable<MeetingProgressEvent> {
    const subject = this.getOrCreate(meetingId);
    const last = this.lastEvents.get(meetingId);
    const initial: MeetingProgressEvent =
      last && !last.done
        ? { ...last }
        : {
            step: 'waiting',
            message: 'En attente du pipeline IA…',
          };
    return concat(of({ ...initial }), subject.asObservable());
  }

  getLastEvent(meetingId: string): MeetingProgressEvent | null {
    const last = this.lastEvents.get(meetingId);
    return last ? { ...last } : null;
  }

  reset(meetingId: string): void {
    this.lastEvents.delete(meetingId);
    const stream = this.streams.get(meetingId);
    if (stream?.closed) {
      this.streams.delete(meetingId);
    }
  }

  emit(meetingId: string, event: MeetingProgressEvent): void {
    this.lastEvents.set(meetingId, { ...event });
    this.getOrCreate(meetingId).next({ ...event });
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
    if (!stream || stream.closed) {
      stream = new Subject<MeetingProgressEvent>();
      this.streams.set(meetingId, stream);
    }
    return stream;
  }
}

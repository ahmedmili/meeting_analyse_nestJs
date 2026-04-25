import { MeetingProgressService } from './meeting-progress.service';

describe('MeetingProgressService', () => {
  it('émet les événements puis termine le flux quand done est true', () => {
    const svc = new MeetingProgressService();
    const steps: string[] = [];
    const sub = svc.stream('m-test').subscribe((e) => {
      steps.push(e.step);
    });
    svc.emit('m-test', { step: 'received', message: 'ok' });
    svc.emit('m-test', { step: 'saved', message: 'fini', done: true });
    sub.unsubscribe();
    expect(steps).toEqual(['received', 'saved']);
  });

  it('isole les flux par meetingId', () => {
    const svc = new MeetingProgressService();
    const a: string[] = [];
    const b: string[] = [];
    svc.stream('id-a').subscribe((e) => a.push(e.step));
    svc.stream('id-b').subscribe((e) => b.push(e.step));
    svc.emit('id-a', { step: 'x', message: '' });
    svc.emit('id-b', { step: 'y', message: '', done: true });
    svc.emit('id-a', { step: 'z', message: '', done: true });
    expect(a).toEqual(['x', 'z']);
    expect(b).toEqual(['y']);
  });
});

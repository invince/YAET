import {Profile} from '../profile/Profile';
import {LocalTerminalSession} from './LocalTerminalSession';

describe('LocalTerminalSession', () => {
  function makeDeps() {
    return {
      tabService: {
        connected: jasmine.createSpy('connected'),
        disconnected: jasmine.createSpy('disconnected'),
      },
      electron: {
        openLocalTerminalSession: jasmine.createSpy('openLocalTerminalSession'),
        closeLocalTerminalSession: jasmine.createSpy('closeLocalTerminalSession'),
      },
    };
  }

  it('open asks the electron terminal service, then marks the tab connected', () => {
    const {tabService, electron} = makeDeps();
    const session = new LocalTerminalSession(new Profile(), 'LOCAL_TERMINAL', tabService as any, electron as any);

    session.open();

    expect(electron.openLocalTerminalSession).toHaveBeenCalledWith(session);
    expect(tabService.connected).toHaveBeenCalledWith(session.id);
    expect(electron.openLocalTerminalSession).toHaveBeenCalledBefore(tabService.connected as jasmine.Spy);
  });

  it('close asks the electron terminal service, then marks the tab disconnected', () => {
    const {tabService, electron} = makeDeps();
    const session = new LocalTerminalSession(new Profile(), 'LOCAL_TERMINAL', tabService as any, electron as any);

    session.close();

    expect(electron.closeLocalTerminalSession).toHaveBeenCalledWith(session);
    expect(tabService.disconnected).toHaveBeenCalledWith(session.id);
  });
});

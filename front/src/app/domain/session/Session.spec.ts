import {Profile} from '../profile/Profile';
import {Session} from './Session';

describe('Session', () => {
  function makeTabService() {
    return {
      connected: jasmine.createSpy('connected'),
      disconnected: jasmine.createSpy('disconnected'),
    };
  }

  it('gets an id and keeps profile, type and tab service', () => {
    const tabService = makeTabService();
    const profile = new Profile();
    const session = new Session(profile, 'SSH_TERMINAL', tabService as any);

    expect(session.id).toBeTruthy();
    expect(session.profile).toBe(profile);
    expect(session.profileType).toBe('SSH_TERMINAL');
    expect(session.pendingTerminalSize).toBeUndefined();
  });

  it('gives every session a different id', () => {
    const tabService = makeTabService();
    const a = new Session(new Profile(), 'X', tabService as any);
    const b = new Session(new Profile(), 'X', tabService as any);
    expect(a.id).not.toBe(b.id);
  });

  it('open marks the tab connected and close marks it disconnected', () => {
    const tabService = makeTabService();
    const session = new Session(new Profile(), 'X', tabService as any);

    session.open();
    expect(tabService.connected).toHaveBeenCalledWith(session.id);

    session.close();
    expect(tabService.disconnected).toHaveBeenCalledWith(session.id);
  });

  it('clone copies profile and type into a new session', () => {
    const tabService = makeTabService();
    const profile = new Profile();
    profile.name = 'server';
    const session = new Session(profile, 'SSH_TERMINAL', tabService as any);

    const clone = session.clone();

    expect(clone).not.toBe(session);
    expect(clone.id).not.toBe(session.id);
    expect(clone.profile).toBe(profile);
    expect(clone.profileType).toBe('SSH_TERMINAL');
  });
});

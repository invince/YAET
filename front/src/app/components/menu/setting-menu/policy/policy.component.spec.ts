import {PolicyComponent, PolicySnapshot} from './policy.component';

describe('PolicyComponent (execution policy UI)', () => {
  let component: PolicyComponent;
  let electron: {
    getPolicy: jasmine.Spy;
    setBuiltinPolicyDecision: jasmine.Spy;
    revokeGrant: jasmine.Spy;
    revokeGrantPrefix: jasmine.Spy;
  };
  let notifications: string[];

  const snapshot: PolicySnapshot = {
    policy: {
      defaults: {headless: 'allow', ui: 'ask', grantTtlMs: 600000, auditRetentionDays: 14},
      acknowledgeRisk: true,
      rules: [],
    },
    effectiveRules: [
      {id: 'deny-files-delete', source: 'builtin', decision: 'deny', match: {verb: 'files.delete'}},
      {id: 'u1', source: 'user', decision: 'ask', match: {verb: 'exec'}},
    ],
    grants: [
      {id: 'g1', scope: 'tunnel:t1@1.2.3.4', issuedAt: 'a', expiresAt: 'b', policyId: 'ask-tunnel', requestId: 'r1'},
    ],
  };

  beforeEach(() => {
    notifications = [];
    electron = {
      getPolicy: jasmine.createSpy('getPolicy').and.resolveTo(snapshot),
      setBuiltinPolicyDecision: jasmine.createSpy('setBuiltinPolicyDecision').and.resolveTo({
        ...snapshot,
        effectiveRules: [{id: 'deny-files-delete', source: 'builtin', decision: 'allow', match: {}}],
      }),
      revokeGrant: jasmine.createSpy('revokeGrant').and.resolveTo({...snapshot, grants: []}),
      revokeGrantPrefix: jasmine.createSpy('revokeGrantPrefix').and.resolveTo({...snapshot, grants: []}),
    };
    component = new PolicyComponent(
      electron as never,
      {success: (m: string) => notifications.push(m), error: (m: string) => notifications.push(m)} as never,
      {warn: () => {}} as never,
      {detectChanges: () => {}} as never,
    );
  });

  it('loads and exposes the headless warning state', async () => {
    await component.refresh();
    expect(electron.getPolicy).toHaveBeenCalled();
    expect(component.headlessOpen).toBe(true);
    expect(component.snapshot?.grants.length).toBe(1);
  });

  it('updates a builtin decision and keeps user rules read-only', async () => {
    await component.refresh();
    const builtin = snapshot.effectiveRules[0];
    const user = snapshot.effectiveRules[1];

    await component.setDecision(builtin, 'allow');
    expect(electron.setBuiltinPolicyDecision).toHaveBeenCalledWith('deny-files-delete', 'allow');

    await component.setDecision(user, 'deny');
    expect(electron.setBuiltinPolicyDecision).toHaveBeenCalledTimes(1);
  });

  it('revokes one grant and by prefix', async () => {
    await component.refresh();
    await component.revoke(snapshot.grants[0]);
    expect(electron.revokeGrant).toHaveBeenCalledWith('g1');

    component.revokePrefix = 'tunnel:t1@';
    await component.revokeByPrefix();
    expect(electron.revokeGrantPrefix).toHaveBeenCalledWith('tunnel:t1@');
    expect(component.revokePrefix).toBe('');
  });
});

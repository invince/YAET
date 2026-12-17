import {AiSettings, migrateAiProviders, activeAiProvider, syncActiveAiProvider, recordAiUsage, allowedAiTools} from './AiSettings';

describe('AiSettings provider migration', () => {
  it('upgrades a legacy single-provider config into one provider', () => {
    const ai: any = {apiUrl: 'https://x/v1', token: 'tok', model: 'm1'};
    migrateAiProviders(ai);
    expect(ai.providers.length).toBe(1);
    expect(ai.activeProviderId).toBe(ai.providers[0].id);
    expect(activeAiProvider(ai)).toEqual(jasmine.objectContaining({apiUrl: 'https://x/v1', token: 'tok', model: 'm1'}));
  });

  it('is idempotent and keeps the existing list', () => {
    const ai: any = {providers: [{id: 'a', apiUrl: 'u', token: 't', model: 'm'}], activeProviderId: 'a'};
    migrateAiProviders(ai);
    migrateAiProviders(ai);
    expect(ai.providers.length).toBe(1);
  });

  it('repairs a missing active id', () => {
    const ai: any = {providers: [{id: 'a', apiUrl: 'u', token: '', model: ''}], activeProviderId: 'gone'};
    migrateAiProviders(ai);
    expect(ai.activeProviderId).toBe('a');
  });

  it('syncActiveAiProvider mirrors the active provider into the legacy fields', () => {
    const ai: any = {
      activeProviderId: 'b',
      providers: [{id: 'a', apiUrl: 'ua', token: 'ta', model: 'ma'}, {id: 'b', apiUrl: 'ub', token: 'tb', model: 'mb'}],
    };
    syncActiveAiProvider(ai);
    expect([ai.apiUrl, ai.token, ai.model]).toEqual(['ub', 'tb', 'mb']);
  });
});

describe('AiSettings usage', () => {
  it('accumulates usage per active provider and ignores empty reports', () => {
    const ai: any = {activeProviderId: 'a', providers: [], usage: {}};
    recordAiUsage(ai, {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15});
    recordAiUsage(ai, {prompt_tokens: 1, completion_tokens: 1});
    recordAiUsage(ai, {});
    expect(ai.usage.a).toEqual({prompt: 11, completion: 6, total: 17, calls: 2});
  });
});

describe('AiSettings tool whitelist', () => {
  it('null means unrestricted, a list restricts', () => {
    const ai: any = {
      activeProviderId: 'a',
      providers: [{id: 'a', enabledTools: null}, {id: 'b', enabledTools: ['local_execute']}],
    };
    expect(allowedAiTools(ai)).toBeNull();
    expect(allowedAiTools(ai, 'b')).toEqual(['local_execute']);
    expect(allowedAiTools(ai, 'missing')).toBeNull();
  });

  it('a fresh AiSettings has the D2 fields', () => {
    const ai = new AiSettings();
    expect(ai.providers).toEqual([]);
    expect(ai.usage).toEqual({});
  });
});

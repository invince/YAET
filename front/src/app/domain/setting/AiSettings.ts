export type AiMode = 'web' | 'acp';

export interface ContextOptimization {
  enabled: boolean;
  level: number;
  idleSummary: boolean;
  maxContextTokens: number;
}

/** One configured AI endpoint. `apiUrl/token/model` on AiSettings mirror the
 *  active provider so every existing consumer keeps working unchanged. */
export interface AiProvider {
  id: string;
  name: string;
  apiUrl: string;
  token: string;
  model: string;
  /** Tool names this provider may use; null/undefined means every tool. */
  enabledTools?: string[] | null;
}

export interface AiUsage {
  prompt: number;
  completion: number;
  total: number;
  calls: number;
}

export class AiSettings {
  mode: AiMode = 'web';

  apiUrl: string = 'https://api.openai.com/v1';
  token: string = '';
  model: string = '';

  acpCommand: string = '';
  acpArgs: string = '';
  acpModel: string = '';

  useContext: boolean = true;
  agentMode: boolean = false;
  contextMaxLines: number = 50;
  crossSessionAccess: boolean = false;

  // P1-1: guards the LLM HTTP call only (tool execution has its own timeouts).
  requestTimeoutMs: number = 120000;

  // P1-1C: whole-run context budget (est. tokens, len/4). Depth cap stops LONG
  // runs; this stops FAT ones (huge tool outputs blowing the model window).
  maxLoopTokens: number = 100000;

  downloadDir: string = '';

  contextOptimization: ContextOptimization = {
    enabled: true,
    level: 2,
    idleSummary: true,
    maxContextTokens: 4000,
  };

  /** D2: every configured provider; the active one is mirrored above. */
  providers: AiProvider[] = [];
  activeProviderId: string = '';
  /** D2: cumulative API usage per provider id. */
  usage: { [providerId: string]: AiUsage } = {};
}

export function activeAiProvider(ai: any): AiProvider | null {
  if (!ai || !Array.isArray(ai.providers) || ai.providers.length === 0) return null;
  return ai.providers.find((p: AiProvider) => p.id === ai.activeProviderId) || ai.providers[0];
}

/** Copy the active provider into the legacy single-provider fields. */
export function syncActiveAiProvider(ai: any): void {
  const provider = activeAiProvider(ai);
  if (!provider) return;
  ai.activeProviderId = provider.id;
  ai.apiUrl = provider.apiUrl;
  ai.token = provider.token;
  ai.model = provider.model;
}

/** One-time upgrade of a legacy single-provider config into the list. */
export function migrateAiProviders(ai: any): void {
  if (!ai) return;
  if (!Array.isArray(ai.providers)) ai.providers = [];
  if (!ai.usage || typeof ai.usage !== 'object') ai.usage = {};
  if (ai.providers.length === 0) {
    ai.providers.push({
      id: 'default',
      name: 'Default',
      apiUrl: ai.apiUrl || 'https://api.openai.com/v1',
      token: ai.token || '',
      model: ai.model || '',
      enabledTools: null,
    });
  }
  if (!ai.providers.some((p: AiProvider) => p.id === ai.activeProviderId)) {
    ai.activeProviderId = ai.providers[0].id;
  }
  syncActiveAiProvider(ai);
}

/** Add one API usage report to the active provider's totals. */
export function recordAiUsage(ai: any, usage: any): boolean {
  if (!ai || !usage) return false;
  const prompt = usage.prompt_tokens || 0;
  const completion = usage.completion_tokens || 0;
  const total = usage.total_tokens || (prompt + completion);
  if (!prompt && !completion && !total) return false;
  if (!ai.usage || typeof ai.usage !== 'object') ai.usage = {};
  const id = ai.activeProviderId || 'default';
  const entry = ai.usage[id] || (ai.usage[id] = {prompt: 0, completion: 0, total: 0, calls: 0});
  entry.prompt += prompt;
  entry.completion += completion;
  entry.total += total;
  entry.calls += 1;
  return true;
}

/** Tool names a provider may use; null means no restriction. */
export function allowedAiTools(ai: any, providerId?: string): string[] | null {
  if (!ai || !Array.isArray(ai.providers)) return null;
  const id = providerId || ai.activeProviderId;
  const provider = ai.providers.find((p: AiProvider) => p.id === id);
  return provider && Array.isArray(provider.enabledTools) ? provider.enabledTools : null;
}

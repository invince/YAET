export interface SyncPlan {
  files: { name: string; state: 'identical' | 'diverged' | 'local-only' | 'remote-only' | 'both-missing' }[];
  diverged: string[];
}

export class CloudResponse {
  succeed: boolean = false;

  ok: string[] = [];
  ko: string[] = [];

  /** Set when a sync was refused because local and remote differ (E2). */
  requiresDecision?: boolean;
  plan?: SyncPlan;
}

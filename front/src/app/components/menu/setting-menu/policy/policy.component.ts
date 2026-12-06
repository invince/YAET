import {CommonModule} from '@angular/common';
import {ChangeDetectorRef, Component, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {MatButton} from '@angular/material/button';
import {MatIcon} from '@angular/material/icon';
import {ElectronService} from '../../../../services/electron/electron.service';
import {LogService} from '../../../../services/log.service';
import {NotificationService} from '../../../../services/notification.service';

export interface PolicyRule {
  id: string;
  source: 'builtin' | 'user' | 'grant' | string;
  decision: 'allow' | 'deny' | 'ask';
  match?: any;
  when?: any;
  reason?: string;
}

export interface PolicyGrant {
  id: string;
  scope: string;
  issuedAt: string;
  expiresAt: string;
  policyId: string;
  requestId?: string | null;
}

export interface PolicySnapshot {
  policy: {
    defaults: { headless: string; ui: string; grantTtlMs: number; auditRetentionDays: number };
    acknowledgeRisk: boolean;
    rules: PolicyRule[];
  };
  effectiveRules: PolicyRule[];
  grants: PolicyGrant[];
}

@Component({
  selector: 'app-policy',
  standalone: true,
  imports: [CommonModule, FormsModule, MatIcon, MatButton],
  templateUrl: './policy.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './policy.component.scss',
})
export class PolicyComponent implements OnInit {
  snapshot: PolicySnapshot | null = null;
  loading = false;
  revokePrefix = '';

  constructor(
    private electron: ElectronService,
    private notification: NotificationService,
    private log: LogService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    void this.refresh();
  }

  async refresh(): Promise<void> {
    this.loading = true;
    try {
      this.snapshot = await this.electron.getPolicy();
    } catch (err) {
      this.log.warn('policy refresh failed: ' + err);
      this.notification.error('Failed to load execution policy');
    } finally {
      this.loading = false;
      this.cdr.detectChanges();
    }
  }

  get defaults() {
    return this.snapshot?.policy?.defaults;
  }

  get headlessOpen(): boolean {
    return this.defaults?.headless === 'allow';
  }

  whenText(rule: PolicyRule): string {
    return JSON.stringify(rule.match ?? rule.when ?? {}, null, 0);
  }

  async setDecision(rule: PolicyRule, decision: 'allow' | 'deny' | 'ask'): Promise<void> {
    if (rule.source !== 'builtin' || rule.decision === decision) return;
    try {
      this.snapshot = await this.electron.setBuiltinPolicyDecision(rule.id, decision);
      this.notification.success(`Rule ${rule.id} set to ${decision}`);
    } catch (err) {
      this.log.warn('policy update failed: ' + err);
      this.notification.error('Failed to update policy.json');
    }
    this.cdr.detectChanges();
  }

  async revoke(grant: PolicyGrant): Promise<void> {
    try {
      this.snapshot = await this.electron.revokeGrant(grant.id);
      this.notification.success('Grant revoked');
    } catch (err) {
      this.log.warn('grant revoke failed: ' + err);
      this.notification.error('Failed to revoke grant');
    }
    this.cdr.detectChanges();
  }

  async revokeByPrefix(): Promise<void> {
    const prefix = this.revokePrefix.trim();
    if (!prefix) return;
    try {
      this.snapshot = await this.electron.revokeGrantPrefix(prefix);
      this.notification.success(`Grants with prefix "${prefix}" revoked`);
      this.revokePrefix = '';
    } catch (err) {
      this.log.warn('grant prefix revoke failed: ' + err);
      this.notification.error('Failed to revoke grants');
    }
    this.cdr.detectChanges();
  }
}

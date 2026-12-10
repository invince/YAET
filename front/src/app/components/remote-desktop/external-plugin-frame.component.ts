import {
  AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, Input, NgZone, OnDestroy, ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Session } from '../../domain/session/Session';
import { PluginFrameBridgeService, PluginFrameHandle } from '../../plugin/services/plugin-frame-bridge.service';

/**
 * Hosts one external plugin inside a sandboxed iframe (#289).
 *
 * The iframe has an opaque origin and no preload, so the plugin cannot reach the
 * app document, `window.electronAPI`, storage or the other plugins. Everything it
 * wants goes through `PluginFrameBridgeService` → `plugins.rpc` → the gate in
 * `back/src/adapter/ipc/pluginRpc.js`.
 */
@Component({
  selector: 'app-external-plugin-frame',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="frame-host" #host>
      <iframe #frame
              class="plugin-frame"
              title="plugin"
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"></iframe>
      @if (error) {
      <div class="frame-error">
        <div class="frame-error-title">Plugin could not start</div>
        <div class="frame-error-detail">{{ pluginId }}: {{ error }}</div>
      </div>
      }
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    .frame-host { position: relative; width: 100%; height: 100%; }
    .plugin-frame { width: 100%; height: 100%; border: 0; display: block; background: transparent; }
    .frame-error {
      position: absolute; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: 6px; padding: 16px;
      color: var(--mat-sys-error, #c62828); text-align: center;
    }
    .frame-error-title { font-weight: 600; }
    .frame-error-detail { font-size: 12px; opacity: 0.8; word-break: break-word; }
  `],
})
export class ExternalPluginFrameComponent implements AfterViewInit, OnDestroy {
  @Input() pluginId = '';
  /** custom element the plugin declares in manifest.frontend */
  @Input() element = '';
  @Input() mode: 'session' | 'form' = 'session';
  @Input() profileType = '';
  @Input() session?: Session;
  @Input() formValue: unknown = null;

  @ViewChild('frame', { static: true }) frame!: ElementRef<HTMLIFrameElement>;
  @ViewChild('host', { static: true }) host!: ElementRef<HTMLDivElement>;

  error = '';
  private handle: PluginFrameHandle | null = null;
  private resizeObserver: ResizeObserver | null = null;

  constructor(private bridge: PluginFrameBridgeService, private zone: NgZone) {}

  ngAfterViewInit(): void {
    if (!this.pluginId || !this.element) {
      this.error = 'manifest is missing a frontend element';
      return;
    }
    const init = {
      pluginId: this.pluginId,
      element: this.element,
      mode: this.mode,
      profileType: this.profileType,
      sessionId: this.session?.id,
      profileTypes: this.mode === 'session' ? this.profileTypesOf(this.session) : undefined,
      formValue: this.mode === 'form' ? this.formValue : undefined,
    };

    this.bridge.attach(this.frame.nativeElement, init)
      .then((handle) => {
        this.handle = handle;
        this.observeResize();
        if (this.mode === 'form') this.forwardFormChanges(handle);
      })
      .catch((err: Error) => {
        this.zone.run(() => { this.error = err?.message || String(err); });
      });
  }

  /** Read the plugin's form value over the RPC bridge (no DOM access). */
  getFormValue(): Promise<unknown> {
    return this.handle ? this.handle.getFormValue() : Promise.resolve(null);
  }

  setFormValue(value: unknown): void {
    this.handle?.setFormValue(value);
  }

  onChange(cb: () => void): void {
    if (this.handle) this.handle.onFormChange(cb);
    else this.pendingChangeHandlers.push(cb);
  }

  private pendingChangeHandlers: Array<() => void> = [];

  /**
   * Only plain data crosses the boundary: the plugin gets
   * `{ getProfile(type) }` backed by these bodies, never the live Profile object
   * (which would hand it methods and, with them, ambient authority).
   */
  private profileTypesOf(session?: Session): Record<string, unknown> {
    const profile: any = session?.profile;
    if (!profile) return {};
    const types: string[] = profile.profileTypes
      || (profile.profileData instanceof Map ? Array.from(profile.profileData.keys()) : []);
    const out: Record<string, unknown> = {};
    for (const type of types) {
      try {
        out[type] = JSON.parse(JSON.stringify(profile.getProfile?.(type) ?? null));
      } catch {
        out[type] = null;
      }
    }
    return out;
  }

  private forwardFormChanges(handle: PluginFrameHandle): void {
    handle.onFormChange(() => this.pendingChangeHandlers.forEach((fn) => fn()));
    this.pendingChangeHandlers = this.pendingChangeHandlers.slice();
  }

  private observeResize(): void {
    if (typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(() => {
      const height = this.host?.nativeElement?.clientHeight || 0;
      if (height) this.handle?.resize(height);
    });
    if (this.host?.nativeElement) this.resizeObserver.observe(this.host.nativeElement);
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.handle?.dispose();
    this.handle = null;
  }
}

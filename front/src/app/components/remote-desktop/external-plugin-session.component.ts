import {Component, Input, ChangeDetectionStrategy} from '@angular/core';
import {Session} from '../../domain/session/Session';
import {ExternalPluginFrameComponent} from './external-plugin-frame.component';

/**
 * External plugin UI lives in a sandboxed iframe (#289) — it used to be a custom
 * element created in the app document, with the app's whole IPC bridge in reach.
 *
 * The plugin keeps its contract (`setSession({ id, profile.getProfile(type) })`),
 * so existing external plugins work unchanged; what changed is that the frame has
 * no `window.electronAPI` and can only ask for the channels its manifest declares.
 */
@Component({
  selector: 'app-external-plugin-session',
  standalone: true,
  imports: [ExternalPluginFrameComponent],
  template: `
    <app-external-plugin-frame
      [pluginId]="pluginId"
      [element]="sessionElement"
      mode="session"
      [profileType]="session?.profileType || ''"
      [session]="session">
    </app-external-plugin-frame>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    :host { display: block; width: 100%; height: 100%; }
  `],
})
export class ExternalPluginSessionComponent {
  @Input() session!: Session;
  @Input() sessionElement = '';
  @Input() pluginId = '';
}

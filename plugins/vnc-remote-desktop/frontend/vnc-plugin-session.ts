import {ElementRef} from '@angular/core';
import {Profile} from '../../../front/src/app/domain/profile/Profile';
import {Session} from '../../../front/src/app/domain/session/Session';
import {TabService} from '../../../front/src/app/services/tab.service';
import {VncService} from './services/vnc.service';
import {NgxSpinnerService} from 'ngx-spinner';
import {NotificationService} from '../../../front/src/app/services/notification.service';

export class VncPluginSession extends Session {

  constructor(profile: Profile, profileType: string,
              tabService: TabService,
              private vncService: VncService,
              private spinner: NgxSpinnerService,
              private notification: NotificationService,
  ) {
    super(profile, profileType, tabService);
  }

  override close(): void {
    this.vncService.disconnect(this.id);
    super.close();
  }

  override open(vncContainer: ElementRef): void {
    this.spinner.show();
    this.vncService.connect(this.id, this.profile?.getProfile('VNC_REMOTE_DESKTOP'), vncContainer)
      .then(
        () => {
          this.spinner.hide();
          this.tabService.connected(this.id);
        }
      ).catch(
      err => {
        this.spinner.hide();
        const message = err?.message || err?.error || (typeof err === 'string' ? err : JSON.stringify(err));
        this.notification.error('ERROR: ' + (message || 'Unknown VNC error'));
      }
    );
    super.open();
  }
}

import {SftpService} from '../services/sftp.service';
import {TabService} from '../../../../front/src/app/services/tab.service';
import {Profile} from '../../../../front/src/app/domain/profile/Profile';
import {Session} from '../../../../front/src/app/domain/session/Session';

export class SftpSession extends Session {

  constructor(profile: Profile, profileType: string,
    tabService: TabService,
    private sftpService: SftpService,
  ) {
    super(profile, profileType, tabService);
  }


  override close(): void {
    super.close();
  }

  override async open(): Promise<void> {
    // The first list request must not race the backend registration: wait for
    // session.fe.<proto>.register before the file list is rendered (#321).
    await this.sftpService.connect(this.id, this.profile.getProfile('SSH_TERMINAL'), this.profile.proxyId);
    super.open();
  }

}

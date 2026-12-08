import {Session} from '../../../../front/src/app/domain/session/Session';
import {Profile} from '../../../../front/src/app/domain/profile/Profile';
import {TabService} from '../../../../front/src/app/services/tab.service';
import {FtpService} from '../services/ftp.service';

export class FtpSession extends Session {

  constructor(profile: Profile, profileType: string,
              tabService: TabService,
              private ftpService: FtpService,
  ) {
    super(profile, profileType, tabService);
  }


  override close(): void {
    super.close();
  }

  override async open(): Promise<void> {
    // The first list request must not race the backend registration: wait for
    // session.fe.<proto>.register before the file list is rendered (#321).
    await this.ftpService.connect(this.id, this.profile.getProfile('FTP_FILE_EXPLORER'));
    super.open();
  }

}
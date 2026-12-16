import {LocalTerminalProfile, LocalTerminalType} from '../profile/LocalTerminalProfile';

export class TerminalSettings {
  public localTerminal: LocalTerminalProfile;

  /** Command-completion notification (roadmap C3): 'off' | 'toast' | 'full'.
   *  'full' also forwards to main for an OS notification + webhook POST. */
  public completionNotifyMode: string = 'toast';

  /** Webhook URL POSTed (by main) on completion when mode is 'full'. */
  public completionNotifyWebhookUrl: string = '';

  constructor() {
    this.localTerminal = new LocalTerminalProfile();
  }

  get localTerminalType(): LocalTerminalType {
    return this.localTerminal?.type;
  }

  set localTerminalType(value: LocalTerminalType) {
    this.localTerminal.type = value;
  }
}

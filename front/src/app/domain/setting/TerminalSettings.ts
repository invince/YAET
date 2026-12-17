import {LocalTerminalProfile, LocalTerminalType} from '../profile/LocalTerminalProfile';

export class TerminalSettings {
  public localTerminal: LocalTerminalProfile;

  /** Command-completion notification (roadmap C3): 'off' | 'toast' | 'full'.
   *  Off by default - notifications are opt-in. 'full' also forwards to main
   *  for an OS notification + webhook POST. */
  public completionNotifyMode: string = 'off';

  /** Webhook URL POSTed (by main) on completion when mode is 'full'. */
  public completionNotifyWebhookUrl: string = '';

  /** Allow recording terminal sessions to .cast files (roadmap C1). When
   *  false the record button is hidden and main refuses to start one. */
  public recordingEnabled: boolean = true;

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

export class GeneralSettings {

  autoUpdate: boolean = true;
  // 'stable' downloads latest.yml; 'beta' downloads prereleases (beta.yml).
  updateChannel: string = 'stable';
  proxyId: string = '';
  language: string = 'en';
  // Seconds a plugin backend may sit completely idle before its child process
  // is stopped and forked again on the next need. 0 disables reaping. Kept in
  // the settings model so a wholesale settings.json rewrite does not drop it.
  pluginIdleReapSeconds: number = 300;
}


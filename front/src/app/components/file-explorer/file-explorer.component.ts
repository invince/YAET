import {AsyncPipe} from '@angular/common';
import {HttpClient} from '@angular/common/http';
import {Component, Input, OnDestroy, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {Session} from '../../domain/session/Session';
import {TabService} from '../../services/tab.service';
import {AbstractFileManager} from './abstract-file-manager';
import {FileListComponent} from './custom/file-list.component';
import {NODE_EXPRESS_API_ROOT} from '../../services/electron/ElectronConstant';


@Component({
    selector: 'app-file-explorer',
    imports: [
    AsyncPipe,
    FileListComponent
],
    template: `
    @if (ready | async; as settings) {
      <app-file-list [ajaxSettings]="settings" [path]="path" (pathChange)="path = $event" [session]="session"></app-file-list>
    }
    `,
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrl: './file-explorer.component.scss'
})
export class FileExplorerComponent extends AbstractFileManager implements OnInit, OnDestroy {
  @Input() session!: Session;

  constructor(http: HttpClient, private tabService: TabService) {
    super(http);
  }

  async ngOnInit(): Promise<void> {
    // Wait for the session register invoke before building the URLs the first
    // read will use; the file list is only created once `ready` resolves.
    await this.session.open();
    this.ajaxSettings = this.generateAjaxSettings();
    this.markReady(this.ajaxSettings);
  }

  ngOnDestroy(): void {
    const isTabStillActive = this.tabService.tabs.some(t => t.id === this.session.id);
    if (!isTabStillActive) {
      this.session.close();
    }
  }

  generateAjaxSettings(): any {
    const apiPath = this.session.profileType.replace(/_FILE_EXPLORER$/i, '').toLowerCase().replace(/_/g, '-');
    const base = `${NODE_EXPRESS_API_ROOT}/v1/${apiPath}`;
    return {
      url: `${base}/${this.session.id}`,
      uploadUrl: `${base}/upload/${this.session.id}`,
      downloadUrl: `${base}/download/${this.session.id}`,
      openUrl: `${base}/open/${this.session.id}`,
    };
  }

  getCurrentPath(): string | undefined {
    return this.path;
  }
}

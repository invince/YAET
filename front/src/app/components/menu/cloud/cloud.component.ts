import {CommonModule} from '@angular/common';
import {Component, Inject, OnDestroy, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {FormBuilder, FormGroup, FormsModule, ReactiveFormsModule, Validators} from '@angular/forms';
import {MatButtonModule} from '@angular/material/button';
import {MatCheckbox} from '@angular/material/checkbox';
import {MatDialog, MatDialogActions, MatDialogContent, MatDialogRef, MatDialogTitle} from '@angular/material/dialog';
import {MatFormFieldModule} from '@angular/material/form-field';
import {MatIcon} from '@angular/material/icon';
import {MatInput} from '@angular/material/input';
import {MatListModule} from '@angular/material/list';
import {MatRadioModule} from '@angular/material/radio';
import {MatSelectChange, MatSelectModule} from '@angular/material/select';
import {TranslateModule, TranslateService} from '@ngx-translate/core';
import isEqual from 'lodash/isEqual';
import {NgxSpinnerService} from 'ngx-spinner';
import {AuthType, SecretType} from '../../../domain/Secret';
import {CloudSettings} from '../../../domain/setting/CloudSettings';
import {CloudService} from '../../../services/cloud.service';
import {MasterKeyService} from '../../../services/master-key.service';
import {NotificationService} from '../../../services/notification.service';
import {ProfileService} from '../../../services/profile.service';
import {ProxyStorageService} from '../../../services/proxy-storage.service';
import {ProxyService} from '../../../services/proxy.service';
import {SecretStorageService} from '../../../services/secret-storage.service';
import {SecretService} from '../../../services/secret.service';
import {SettingService} from '../../../services/setting.service';
import {SecretQuickFormComponent} from '../../dialog/secret-quick-form/secret-quick-form.component';
import {MenuComponent} from '../menu.component';

@Component({
  selector: 'app-cloud-menu',
  imports: [
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    MatFormFieldModule,
    MatRadioModule,
    MatSelectModule,
    MatListModule,
    MatButtonModule,
    MatIcon,
    MatInput,
    MatCheckbox,
    TranslateModule,
    MatDialogTitle,
    MatDialogContent,
    MatDialogActions,
  ],
  templateUrl: './cloud.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrl: './cloud.component.scss'
})
export class CloudComponent extends MenuComponent implements OnInit, OnDestroy {
  AUTH_OPTIONS = AuthType;

  SYNC_ITEMS = CloudService.OPTIONS;

  allSelected = false;
  indeterminateState = false;

  processing = false;

  form!: FormGroup;

  constructor(
    private fb: FormBuilder,
    public masterKeyService: MasterKeyService,
    public secretStorageService: SecretStorageService,

    public secretService: SecretService,
    private settingService: SettingService,
    private profileService: ProfileService,
    private cloudService: CloudService,
    private notification: NotificationService,

    private spinner: NgxSpinnerService,
    public dialog: MatDialog,
    public proxyService: ProxyService,
    public proxyStorage: ProxyStorageService,
    public dialogRef: MatDialogRef<CloudComponent>,
    @Inject(TranslateService) private translate: TranslateService
  ) {
    super();
  }

  ngOnDestroy(): void {

  }

  ngOnInit(): void {
    if (!this.cloudService.isLoaded) {
      this.notification.info('Cloud Setting not loaded, we\'ll reload it, please close Cloud menu and reopen');
      this.cloudService.reload();
    }

    let cloudSettings = this.cloudService.cloud;

    this.form = this.fb.group(
      {
        url: [cloudSettings.url, [Validators.required]],
        items: [cloudSettings.items],

        authType: [cloudSettings.authType, [Validators.required]],
        login: [cloudSettings.login],
        password: [cloudSettings.password],
        secretId: [cloudSettings.secretId],
        proxyId: [cloudSettings.proxyId],
      },
      { validators: [this.secretOrPasswordMatchValidator] }
    );

    this.allSelected = isEqual(cloudSettings.items, this.SYNC_ITEMS);
  }

  toggleAll(event: any) {
    const isChecked = event.checked;
    this.allSelected = isChecked;
    this.indeterminateState = false;
    if (isChecked) {
      this.form?.get('items')?.setValue(this.SYNC_ITEMS);
    } else {
      this.form?.get('items')?.setValue([]);
    }
  }

  secretOrPasswordMatchValidator(group: FormGroup) {
    let authType = group.get('authType')?.value;
    if (authType == 'login') {
      return group.get('password')?.value ? null : { passwordRequired: true };
    } else if (authType == 'secret') {
      return group.get('secretId')?.value ? null : { secretRequired: true };
    } else {
      return { authTypeRequired: true };
    }
  }

  onSelectSecret($event: MatSelectChange) {
    this.form.get('password')?.setValue(null);
  }

  formToModel(): CloudSettings {
    let cloud = new CloudSettings();
    cloud.url = this.form.get('url')?.value;
    cloud.authType = this.form.get('authType')?.value;
    cloud.items = this.form.get('items')?.value;
    if (cloud.authType == 'login') {
      cloud.login = this.form.get('login')?.value;
      cloud.password = this.form.get('password')?.value;
      cloud.secretId = '';
    } else if (cloud.authType == 'secret') {
      cloud.login = '';
      cloud.password = '';
      cloud.secretId = this.form.get('secretId')?.value;
    }
    cloud.proxyId = this.form.get('proxyId')?.value;
    return cloud;
  }

  upload() {
    if (this.form.valid) {
      this.processing = true;
      this.spinner.show();
      let cloud = this.formToModel();
      this.cloudService.save(cloud).then(
        () => {
          const runUpload = (strategy?: string): Promise<any> => this.cloudService.upload(cloud, strategy).then((response) => {
            this.spinner.hide();
            if (response.succeed) {
              this.notification.info(this.translate.instant('CLOUD.UPLOADED'));
            } else if (response.requiresDecision) {
              // E2: local and remote both changed the same file. Overwriting the
              // remote is a decision, never automatic.
              const names = (response.plan?.diverged || []).join(', ');
              if (confirm(`These files differ between this machine and the cloud:\n${names}\n\nOverwrite the CLOUD copies with the local ones?`)) {
                this.spinner.show();
                runUpload('force-local');
                return;
              }
            } else {
              this.notification.error(this.translate.instant('CLOUD.ERROR_OCCURRED') + ': ' + response.ko);
            }
            this.processing = false;
          }).catch((err) => {
            this.spinner.hide();
            this.processing = false;
            this.notification.error(this.translate.instant('CLOUD.UPLOAD_FAILED') + ': ' + err.message);
          });
          runUpload();
        }
      );
    }
  }

  download() {
    if (this.form.valid) {
      this.spinner.show();
      this.processing = true;
      let cloud = this.formToModel();
      this.cloudService.save(cloud).then(
        () => {
          const runDownload = (strategy?: string): Promise<any> => this.cloudService.download(cloud, strategy).then((response) => {
            this.spinner.hide();
            if (!response.succeed && response.requiresDecision) {
              const names = (response.plan?.diverged || []).join(', ');
              if (confirm(`These files differ between this machine and the cloud:\n${names}\n\nReplace the LOCAL copies with the cloud ones? (old files are backed up first)`)) {
                this.spinner.show();
                runDownload('force-remote');
                return;
              }
              this.processing = false;
              return;
            }
            if (response.succeed) {
              this.notification.info(this.translate.instant('CLOUD.DOWNLOADED'));
              for (const item of cloud.items) {
                if (item.toLowerCase() == SettingService.CLOUD_OPTION.toLowerCase()) {
                  this.settingService.reload();
                }
                if (item.toLowerCase() == ProfileService.CLOUD_OPTION.toLowerCase()) {
                  this.profileService.reload();
                }
                if (item.toLowerCase() == SecretService.CLOUD_OPTION.toLowerCase()) {
                  this.secretService.reload();
                }
                if (item.toLowerCase() == ProxyService.CLOUD_OPTION.toLowerCase()) {
                  this.proxyService.reload();
                }
              }
            } else {
              this.notification.error(this.translate.instant('CLOUD.ERROR_OCCURRED') + ': ' + response.ko);
            }
            this.processing = false;
          }).catch((err) => {
            this.spinner.hide();
            this.processing = false;
            this.notification.error(this.translate.instant('CLOUD.DOWNLOAD_FAILED') + ': ' + err.message);
          });
          runDownload();
        });
    }
  }

  backup() {
    const items: string[] = this.form.get('items')?.value || [];
    if (!items.length) {
      this.notification.error(this.translate.instant('CLOUD.NO_ITEMS_SELECTED'));
      return;
    }
    this.spinner.show();
    this.processing = true;
    this.cloudService.backup(items).then((response) => {
      this.spinner.hide();
      if (response.succeed) {
        this.notification.info(this.translate.instant('CLOUD.BACKED_UP') + ': ' + response.ok.join(', '));
      } else {
        this.notification.error(this.translate.instant('CLOUD.BACKUP_FAILED') + ': ' + response.ko);
      }
      this.processing = false;
    }).catch((err) => {
      this.spinner.hide();
      this.processing = false;
      this.notification.error(this.translate.instant('CLOUD.BACKUP_FAILED') + ': ' + err.message);
    });
  }

  restore() {
    this.spinner.show();
    this.processing = true;
    this.cloudService.restore().then((response) => {
      this.spinner.hide();
      if (response.succeed) {
        this.notification.info(this.translate.instant('CLOUD.RESTORED') + ': ' + response.ok.join(', '));
      } else {
        this.notification.error(this.translate.instant('CLOUD.RESTORE_FAILED') + ': ' + response.ko);
      }
      this.processing = false;
    }).catch((err) => {
      this.spinner.hide();
      this.processing = false;
      this.notification.error(this.translate.instant('CLOUD.RESTORE_FAILED') + ': ' + err.message);
    });
  }

  getItemControlName(item: string) {
    return 'items_' + item;
  }

  filterSecret() {
    return this.secretStorageService.filter(one => one.secretType == SecretType.LOGIN_PASSWORD);
  }

  quickCreateSecret() {
    this.dialog.open(SecretQuickFormComponent, {
      width: '650px',
      data: {
        secretTypes: [SecretType.LOGIN_PASSWORD]
      }
    });
  }

  translateAuthType(type: string): string {
    const keyMap: Record<string, string> = {
      [AuthType.NA]: 'COMMON.NONE',
      [AuthType.LOGIN]: 'CLOUD.LOGIN',
      [AuthType.SECRET]: 'CLOUD.SECRET',
    };
    return this.translate.instant(keyMap[type] || type);
  }

  override close() {
    this.dialogRef.close();
  }
}

import {Component, ChangeDetectionStrategy} from '@angular/core';

import {ReactiveFormsModule, Validators} from '@angular/forms';
import {TranslateModule} from '@ngx-translate/core';
import {MatFormFieldModule} from '@angular/material/form-field';
import {MatInput} from '@angular/material/input';
import {MatIcon} from '@angular/material/icon';
import {MatIconButton} from '@angular/material/button';
import {MatSlideToggle} from '@angular/material/slide-toggle';
import {RdpProfile} from '../../../../front/src/app/domain/profile/RdpProfile';
import {AuthType, SecretType} from '../../../../front/src/app/domain/Secret';
import {ProfileFormBase, profileFormProviders} from '../../../../front/src/app/components/forms/profile-form.base';
import {FormModelBridge} from '../../../../front/src/app/utils/model-form.bridge';
import {AuthValue, mergeAuth, pickAuth} from '../../../../front/src/app/utils/AuthValidators';
import {AuthFormComponent} from '../../../../front/src/app/components/menu/profile-form/auth-form.component';

@Component({
  selector: 'app-rdp-profile-form',
  imports: [
    ReactiveFormsModule,
    TranslateModule,
    MatFormFieldModule,
    MatInput,
    MatIcon,
    MatIconButton,
    MatSlideToggle,
    AuthFormComponent
],
  providers: profileFormProviders(() => RdpProfileFormComponent),
  templateUrl: './rdp-profile-form.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './rdp-profile-form.component.scss'
})
export class RdpProfileFormComponent extends ProfileFormBase<RdpProfile> {

  readonly AUTH_OPTIONS: AuthType[] = [AuthType.NA, AuthType.LOGIN, AuthType.SECRET];
  readonly SECRET_TYPES: SecretType[] = [SecretType.LOGIN_PASSWORD];

  protected override readonly bridge = new FormModelBridge<RdpProfile>([
    {form: 'host', validators: [Validators.required], defaultValue: () => ''},
    {form: 'port', validators: [Validators.required], defaultValue: () => 3389},
    {form: 'domain', defaultValue: () => ''},
    {form: 'fullScreen', defaultValue: () => false},
    {form: 'asAdmin', defaultValue: () => false},
    {
      form: 'auth',
      fromModel: (_value, model) => pickAuth(model, AuthType.LOGIN),
      toModel: (value, model) => mergeAuth(model, value as AuthValue),
    },
  ]);

  protected override createEmptyModel(): RdpProfile {
    return new RdpProfile();
  }
}

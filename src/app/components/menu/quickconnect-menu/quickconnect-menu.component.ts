
import {Component, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {FormsModule, ReactiveFormsModule} from '@angular/forms';
import {MatButtonModule} from '@angular/material/button';
import {MatFormFieldModule} from '@angular/material/form-field';
import {MatIcon} from '@angular/material/icon';
import {MatSelectModule} from '@angular/material/select';
import {TranslateModule} from '@ngx-translate/core';
import {Profile, Profiles} from '../../../domain/profile/Profile';
import {NotificationService} from '../../../services/notification.service';
import {ProfileService} from '../../../services/profile.service';
import {MenuComponent} from '../menu.component';
import {ProfileFormComponent} from "../profile-form/profile-form.component";

@Component({
  selector: 'app-quickconnect-menu',
  imports: [
    FormsModule,
    ReactiveFormsModule,
    MatFormFieldModule,
    MatButtonModule,
    MatSelectModule,
    MatIcon,
    ProfileFormComponent,
    TranslateModule
],
  templateUrl: './quickconnect-menu.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './quickconnect-menu.component.scss'
})
export class QuickconnectMenuComponent extends MenuComponent implements OnInit {

  profile: Profile = new Profile();
  profilesCopy!: Profiles;
  savingProfile = false;
  constructor(
    private profileService: ProfileService,
    private notification: NotificationService,
  ) {
    super();
  }

  ngOnInit(): void {
    this.profilesCopy = this.profileService.profilesCopy;
  }

  async onSaveOne($event: Profile) {
    this.savingProfile = true;
    this.profilesCopy.update($event);
    try {
      await this.profileService.save(this.profilesCopy);
      this.notification.success(`New profile ${$event.name} saved`);
      this.close();
    } catch {
      this.notification.error('Failed to save profile');
      this.savingProfile = false;
    }
  }

  onCancel($event: Profile) {
    this.close(); // no need deleteLocal
  }
}

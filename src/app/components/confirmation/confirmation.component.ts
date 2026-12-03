import {Component, Inject, ChangeDetectionStrategy} from '@angular/core';
import {MAT_DIALOG_DATA, MatDialogModule, MatDialogRef} from '@angular/material/dialog';
import {MatButton} from '@angular/material/button';

@Component({
    selector: 'app-confirmation',
    imports: [
        MatDialogModule,
        MatButton
    ],
    templateUrl: './confirmation.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrl: './confirmation.component.scss'
})
export class ConfirmationComponent {

  constructor(
    public dialogRef: MatDialogRef<ConfirmationComponent>,
    @Inject(MAT_DIALOG_DATA) public data: {
      message: string,
      okBtnLabel: string,
      abortBtnLabel: string,
    }
  ) {}

  onAbort(): void {
    this.dialogRef.close(false);
  }

  onContinue(): void {
    this.dialogRef.close(true);
  }
}

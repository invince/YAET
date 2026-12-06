import {Injectable, OnDestroy} from '@angular/core';
import {MatSnackBar, MatSnackBarConfig} from '@angular/material/snack-bar';
import {Subscription} from 'rxjs';

interface Notification {
  message: string;
  btnLabel: string;
  options: MatSnackBarConfig;
  onAction: () => void;
}

@Injectable({
  providedIn: 'root',
})
export class NotificationService implements OnDestroy {
  private messages: Notification[] = [];
  private isProcessingQueue = false;
  private subscriptions: Subscription[] = [];

  constructor(private _snackBar: MatSnackBar) {}


  public queue(
    message: string,
    btnLabel: string,
    options: MatSnackBarConfig,
    onAction: () => void
  ): void {
    if (!message) {
      return;
    }

    const notification: Notification = { message, btnLabel, options, onAction };
    this.messages.push(notification);
    this.startQueueRunner();
  }


  public info(
    message: string,
    btnLabel: string = 'OK',
    onAction: () => void = () => {}
  ): void {
   this.queue(message, btnLabel, { duration: 3000},  onAction);
  }

  /**
   * Warning with an action button and a long dwell time: used for "you can
   * improve this" prompts that must not disappear before they are read.
   */
  public warn(
    message: string,
    btnLabel: string = 'OK',
    onAction: () => void = () => {},
    durationMs: number = 15000
  ): void {
    this.queue(message, btnLabel, { duration: durationMs, panelClass: [ 'warn-snackbar' ] }, onAction);
  }

  public success(
    message: string,
    btnLabel: string = 'OK',
    onAction: () => void = () => {}
  ): void {
   this.queue(message, btnLabel, { duration: 3000, panelClass: [ 'success-snackbar' ] },  onAction);
  }

  /**
   * `durationMs` exists because a 3 s error is unreadable when it is the only
   * signal that something serious happened (see the startup fallback in
   * config-store.service, which keeps its message up for 15 s).
   */
  public error(
    message: string,
    btnLabel: string = 'OK',
    onAction: () => void = () => {},
    durationMs: number = 3000
  ): void {
    this.queue(message, btnLabel, { duration: durationMs, panelClass: [ 'error-snackbar' ] },  onAction);
  }

  /**
   * Starts processing the queue if not already running.
   */
  private startQueueRunner(): void {
    if (this.isProcessingQueue) {
      return;
    }

    this.isProcessingQueue = true;
    this.processQueue();
  }

  /**
   * Processes the queue until it is empty.
   */
  private async processQueue(): Promise<void> {
    while (this.messages.length > 0) {
      const notification = this.messages.shift()!;
      await this.showNotification(notification);
    }

    this.isProcessingQueue = false; // Stop the queue runner when the queue is empty.
  }

  /**
   * Displays a notification and waits for it to be dismissed.
   */
  private showNotification(notification: Notification): Promise<void> {
    return new Promise((resolve) => {
      const snackBarRef = this._snackBar.open(
        notification.message,
        notification.btnLabel,
        notification.options
      );

      const actionSub = snackBarRef.onAction().subscribe(() => {
        notification.onAction();
      });

      const afterDismissSub = snackBarRef.afterDismissed().subscribe(() => {
        resolve(); // Resolve the promise after dismissal.
      });

      this.subscriptions.push(actionSub, afterDismissSub);
    });
  }

  /**
   * Cleans up subscriptions on service destruction.
   */
  ngOnDestroy(): void {
    this.subscriptions.forEach((subscription) => subscription.unsubscribe());
  }
}

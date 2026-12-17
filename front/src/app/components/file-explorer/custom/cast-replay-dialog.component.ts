import {
  AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, Inject, OnDestroy, ViewChild,
} from '@angular/core';
import {CommonModule} from '@angular/common';
import {MatButtonModule} from '@angular/material/button';
import {MatDialogModule, MAT_DIALOG_DATA, MatDialogRef} from '@angular/material/dialog';
import {MatProgressBarModule} from '@angular/material/progress-bar';
import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import {parseAsciinema, planReplay, ReplayStep} from '../../../services/asciinema';

export interface CastReplayData {
  fileName: string;
  content: string;
}

/**
 * In-app replay of an asciinema v2 recording (roadmap C1). Renders the recorded
 * output into a throwaway xterm at the recorded timing, with play/pause,
 * restart and speed control. Input events are not replayed (see planReplay).
 */
@Component({
  selector: 'app-cast-replay-dialog',
  standalone: true,
  imports: [CommonModule, MatDialogModule, MatButtonModule, MatProgressBarModule],
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <h2 mat-dialog-title>Replay {{data.fileName}}</h2>
    <mat-dialog-content class="replay-content">
      @if (error) {
        <p class="replay-error">{{ error }}</p>
      } @else {
        <div class="replay-shell" #host></div>
        <div class="replay-controls">
          <button mat-button (click)="togglePlay()">{{ playing ? 'Pause' : 'Play' }}</button>
          <button mat-button (click)="restart()">Restart</button>
          @for (option of speeds; track option.label) {
            <button mat-button [class.active]="speed === option.value" (click)="setSpeed(option.value)">{{ option.label }}</button>
          }
          <span class="replay-progress-label">{{ progress }} / {{ total }} events</span>
        </div>
        <mat-progress-bar mode="determinate" [value]="percent"></mat-progress-bar>
        @if (headerInfo) {
          <p class="replay-meta">{{ headerInfo }}</p>
        }
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button (click)="close()">Close</button>
    </mat-dialog-actions>
  `,
  styles: [`
    .replay-content { min-width: 720px; display: flex; flex-direction: column; gap: 8px; }
    .replay-shell { width: 100%; height: 420px; background: #1e1e1e; }
    .replay-controls { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .replay-controls .active { text-decoration: underline; font-weight: 600; }
    .replay-progress-label { margin-left: auto; font-size: 12px; opacity: .7; }
    .replay-error { color: #b00020; }
    .replay-meta { font-size: 12px; opacity: .7; margin: 0; }
  `],
})
export class CastReplayDialogComponent implements AfterViewInit, OnDestroy {
  @ViewChild('host') host!: ElementRef<HTMLElement>;

  readonly speeds = [
    {label: '1x', value: 1},
    {label: '2x', value: 2},
    {label: '4x', value: 4},
    {label: 'Instant', value: 0},
  ];
  speed = 1;
  playing = false;
  error: string | null = null;
  headerInfo = '';
  progress = 0;

  private term?: Terminal;
  private steps: ReplayStep[] = [];
  private total = 0;
  private index = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(
    @Inject(MAT_DIALOG_DATA) public data: CastReplayData,
    private dialogRef: MatDialogRef<CastReplayDialogComponent>,
  ) {
    try {
      const {header, events, skipped} = parseAsciinema(data.content);
      this.steps = planReplay(events, {speed: this.speed});
      this.total = this.steps.length;
      this.headerInfo = `${header.width}x${header.height}${header.title ? ` "${header.title}"` : ''}`
        + `${skipped ? `, ${skipped} malformed lines skipped` : ''}`;
    } catch (err: any) {
      this.error = err?.message || String(err);
    }
  }

  get percent(): number {
    return this.total === 0 ? 0 : Math.round((this.progress / this.total) * 100);
  }

  ngAfterViewInit(): void {
    if (this.error || !this.steps.length) return;
    const fit = new FitAddon();
    this.term = new Terminal({fontSize: 13, convertEol: false});
    this.term.loadAddon(fit);
    this.term.open(this.host.nativeElement);
    try { fit.fit(); } catch { /* container may be hidden during open */ }
    this.play();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.clearTimer();
    try { this.term?.dispose(); } catch { /* already disposed */ }
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private scheduleNext(): void {
    if (this.destroyed || this.index >= this.steps.length) {
      this.playing = false;
      return;
    }
    const step = this.steps[this.index];
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.destroyed) return;
      if (step.type === 'o') this.term?.write(step.data);
      else {
        const match = /^(\d+)x(\d+)$/.exec(step.data);
        if (match) this.term?.resize(Number(match[1]), Number(match[2]));
      }
      this.index++;
      this.progress = this.index;
      this.scheduleNext();
    }, step.delayMs);
  }

  play(): void {
    if (this.playing || this.error || this.index >= this.steps.length) return;
    this.playing = true;
    this.scheduleNext();
  }

  togglePlay(): void {
    if (this.playing) {
      this.playing = false;
      this.clearTimer();
    } else {
      this.play();
    }
  }

  setSpeed(value: number): void {
    this.speed = value;
    const wasPlaying = this.playing;
    this.clearTimer();
    this.playing = false;
    // Recompute delays from where we are: re-plan and skip consumed steps.
    const {events} = parseAsciinema(this.data.content);
    this.steps = planReplay(events, {speed: value || 1, instant: value === 0});
    if (wasPlaying) this.play();
  }

  restart(): void {
    this.clearTimer();
    this.playing = false;
    this.index = 0;
    this.progress = 0;
    this.term?.reset();
    this.play();
  }

  close(): void {
    this.dialogRef.close();
  }
}

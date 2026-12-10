import {
  Component, ChangeDetectionStrategy, Input, ViewChild,
} from '@angular/core';
import {ControlValueAccessor, NG_VALUE_ACCESSOR} from '@angular/forms';
import {ExternalPluginFrameComponent} from '../../remote-desktop/external-plugin-frame.component';

/**
 * Profile form contributed by an external plugin, hosted in a sandboxed iframe (#289).
 *
 * The plugin keeps its own contract (`setForm(value)` / `getForm()`); the value
 * crosses the frame boundary as plain data over the RPC bridge instead of the
 * host reaching into a custom element that shares the app document.
 */
@Component({
  selector: 'app-external-plugin-form',
  standalone: true,
  imports: [ExternalPluginFrameComponent],
  template: `
    <app-external-plugin-frame
      #frame
      [pluginId]="pluginId"
      [element]="pluginFormElement"
      mode="form"
      [profileType]="profileType"
      [formValue]="initialValue">
    </app-external-plugin-frame>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    :host { display: block; }
    app-external-plugin-frame { display: block; min-height: 180px; }
  `],
  providers: [{
    provide: NG_VALUE_ACCESSOR,
    useExisting: ExternalPluginFormComponent,
    multi: true,
  }],
})
export class ExternalPluginFormComponent implements ControlValueAccessor {
  @Input() pluginId = '';
  @Input() pluginFormElement = '';
  @Input() profileType = '';
  @ViewChild('frame', { static: true }) frame!: ExternalPluginFrameComponent;

  initialValue: unknown = null;

  private _onChange: (value: unknown) => void = () => {};
  private _onTouched: () => void = () => {};
  private changeBound = false;

  writeValue(obj: any): void {
    this.initialValue = obj ?? null;
    // A later write (reset / edit) goes straight to the frame.
    if (this.changeBound) this.frame?.setFormValue?.bind(this.frame)(this.initialValue);
  }

  registerOnChange(fn: (value: unknown) => void): void {
    this._onChange = fn;
    if (!this.changeBound) {
      this.changeBound = true;
      // The plugin reports `change`; pulling the value is an RPC round trip.
      const pull = () => {
        this.frame?.getFormValue?.().then((value) => this._onChange(value ?? {}));
      };
      queueMicrotask(() => this.frame?.onChange?.(pull));
    }
  }

  registerOnTouched(fn: () => void): void {
    this._onTouched = fn;
  }

  setDisabledState(_isDisabled: boolean): void {
    // The frame owns its own inputs; disabling is not enforced across the boundary.
  }
}

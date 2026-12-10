import {
  AfterViewInit,
  Component,
  ComponentRef,
  EventEmitter,
  inject,
  Injector,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  Type,
  ViewChild,
  ViewContainerRef,
  ChangeDetectionStrategy
} from '@angular/core';
import {
  AbstractControl,
  ControlValueAccessor,
  NG_VALIDATORS,
  NG_VALUE_ACCESSOR,
  NgControl,
  ValidationErrors,
  Validator
} from '@angular/forms';
import {Subscription} from 'rxjs';
import cloneDeep from 'lodash/cloneDeep';
import isEqual from 'lodash/isEqual';

/**
 * Host component that dynamically renders a plugin form component
 * and bridges ControlValueAccessor between the parent form and the inner component.
 *
 * Usage:
 *   <app-plugin-form-host [componentType]="VncProfileFormComponent" formControlName="vncProfileForm">
 */
@Component({
  selector: 'app-plugin-form-host',
  template: `<ng-container #host></ng-container>`,
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: PluginFormHostComponent,
      multi: true,
    },
    {
      provide: NG_VALIDATORS,
      useExisting: PluginFormHostComponent,
      multi: true,
    },
  ],
})
export class PluginFormHostComponent implements AfterViewInit, OnChanges, OnDestroy, ControlValueAccessor, Validator {
  @Input() componentType!: Type<any>;
  /**
   * Inputs forwarded to the dynamically created plugin form component.
   * A plugin form that needs configuration (e.g. the shared remote terminal
   * form: `type`, `supportedSecretType`) gets it from its manifest through here
   * instead of hard-coding one profile type's defaults in the form itself.
   */
  @Input() componentInputs: Record<string, unknown> = {};
  @ViewChild('host', { read: ViewContainerRef }) host!: ViewContainerRef;

  @Output() dirtyStateChange = new EventEmitter<boolean>();

  private innerRef: ComponentRef<any> | null = null;
  private innerComponent: any;
  private pendingValue: any;
  private dirtySubscription?: Subscription;
  private originalWrittenValue: unknown;
  private readonly injector = inject(Injector);
  private onChange: (value: any) => void = () => {};
  private onTouched: () => void = () => {};

  private get parentNgControl(): NgControl | null {
    return this.injector.get(NgControl, null);
  }

  ngAfterViewInit() {
    if (this.componentType && this.host) {
      this.createComponent();
    }
  }

  ngOnChanges(changes: SimpleChanges) {
    if (changes['componentType'] && !changes['componentType'].firstChange && this.host) {
      this.destroyInnerComponent();
      this.createComponent();
    } else if (changes['componentInputs'] && !changes['componentInputs'].firstChange) {
      this.applyInputs();
    }
  }

  private createComponent() {
    const type = this.componentType;
    if (!type || !this.host) return;

    const ref = this.host.createComponent(type);
    this.innerRef = ref;
    this.innerComponent = ref.instance;
    this.applyInputs();
    ref.changeDetectorRef.detectChanges();

    if (this.innerComponent.registerOnChange) {
      this.innerComponent.registerOnChange((value: any) => {
        if (!isEqual(value, this.originalWrittenValue)) {
          this.onChange(value);
        } else if (this.parentNgControl?.control) {
          this.parentNgControl.control.markAsPristine();
          this.parentNgControl.control.markAsUntouched();
        }
      });
    }

    if (this.innerComponent.registerOnTouched) {
      this.innerComponent.registerOnTouched(() => this.onTouched());
    }

    if (this.innerComponent.dirtyStateChange) {
      this.dirtySubscription = this.innerComponent.dirtyStateChange.subscribe((dirty: boolean) => {
        this.dirtyStateChange.emit(dirty);
      });
    }

    if (this.pendingValue !== undefined) {
      this.innerComponent.writeValue(this.pendingValue);
      this.pendingValue = undefined;
    }

    queueMicrotask(() => this.parentNgControl?.control?.updateValueAndValidity({emitEvent: false}));
  }

  private applyInputs() {
    if (!this.innerRef) return;
    for (const [name, value] of Object.entries(this.componentInputs || {})) {
      // Only forward to real inputs: the host is shared by every plugin form,
      // and setInput() on a component that does not declare the input throws.
      if (name in this.innerRef.instance) {
        this.innerRef.setInput(name, value);
      }
    }
  }

  private destroyInnerComponent() {
    this.dirtySubscription?.unsubscribe();
    this.dirtySubscription = undefined;
    this.innerComponent = null;
    this.innerRef = null;
    if (this.host) {
      this.host.clear();
    }
  }

  writeValue(value: any): void {
    this.originalWrittenValue = cloneDeep(value);
    if (this.innerComponent) {
      this.innerComponent.writeValue(value);
    } else {
      this.pendingValue = value;
    }
  }

  registerOnChange(fn: any): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: any): void {
    this.onTouched = fn;
  }

  setDisabledState?(isDisabled: boolean): void {
    if (this.innerComponent && this.innerComponent.setDisabledState) {
      this.innerComponent.setDisabledState(isDisabled);
    }
  }

  validate(control: AbstractControl): ValidationErrors | null {
    if (this.innerComponent && this.innerComponent.validate) {
      return this.innerComponent.validate(control);
    }
    return null;
  }

  ngOnDestroy() {
    this.destroyInnerComponent();
  }
}

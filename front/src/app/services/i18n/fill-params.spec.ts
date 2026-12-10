import { TestBed } from '@angular/core/testing';
import {
  provideTranslateService, TranslateLoader, TranslateService,
} from '@ngx-translate/core';
import { firstValueFrom, of } from 'rxjs';
import { fillTranslationParams } from './fill-params';

const ZH = { SETTINGS: { PLUGIN_ENABLED_TRUST: '{name} 已启用 —— 后端同权。' } };

class FakeLoader implements TranslateLoader {
  getTranslation(): any {
    return of(ZH);
  }
}

describe('fillTranslationParams', () => {
  it('replaces a known placeholder', () => {
    expect(fillTranslationParams('{name} 已启用', { name: 'S3 File Explorer' }))
      .toBe('S3 File Explorer 已启用');
  });

  it('leaves an unknown placeholder alone instead of printing "undefined"', () => {
    expect(fillTranslationParams('{name} 和 {other}', { name: 'S3' })).toBe('S3 和 {other}');
  });

  it('handles numbers and null text', () => {
    expect(fillTranslationParams('安装了 {n} 个', { n: 3 })).toBe('安装了 3 个');
    expect(fillTranslationParams(null)).toBe('');
  });
});

describe('ngx-translate 17 interpolation (why fillTranslationParams exists)', () => {
  let translate: TranslateService;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslateService({
          defaultLanguage: 'zh',
          loader: { provide: TranslateLoader, useClass: FakeLoader },
        }),
      ],
    });
    translate = TestBed.inject(TranslateService);
    await firstValueFrom(translate.use('zh'));
  });

  // If this ever starts failing, the workaround can go: the library began
  // interpolating again and fillTranslationParams becomes a no-op.
  it('instant() returns the raw template, so the app must fill the value itself', () => {
    const raw = translate.instant('SETTINGS.PLUGIN_ENABLED_TRUST', { name: 'S3' });
    expect(raw).toContain('{name}');
    expect(fillTranslationParams(raw, { name: 'S3' })).toBe('S3 已启用 —— 后端同权。');
  });
});

/**
 * Fill `{key}` placeholders in a translated string.
 *
 * ngx-translate 17 drops the `interpolateParams` argument in this app — both
 * `instant()` and `get()` return the raw template ("{name} 已启用"), verified by
 * `fill-params.spec.ts` against the configured `provideTranslateService`,
 * `TranslateDefaultParser` alone interpolates correctly. Until the translation
 * layer is fixed or replaced, messages that carry a value fill it themselves.
 */
export function fillTranslationParams(
  text: string | null | undefined,
  params: Record<string, unknown> = {},
): string {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
  ));
}

// Karma config for YAET unit tests (ng test).
// Mirrors the built-in config from @angular/build's karma builder, plus a
// coverage gate via coverageReporter.check (karma-coverage).
//
// `@angular-devkit/build-angular` is gone as of Angular 21: the builder is
// `@angular/build:karma`, which registers its own framework/plugins. Requiring
// the old plugin here fails with "Cannot find module
// '@angular-devkit/build-angular/plugins/karma'".
const path = require('path');

module.exports = function (config) {
  const workspaceRoot = __dirname;
  config.set({
    basePath: '',
    frameworks: ['jasmine'],
    plugins: [
      'karma-jasmine',
      'karma-chrome-launcher',
      'karma-jasmine-html-reporter',
      'karma-coverage',
    ].map((p) => require(p)),
    jasmineHtmlReporter: {
      suppressAll: true,
    },
    coverageReporter: {
      dir: path.join(workspaceRoot, 'coverage'),
      subdir: '.',
      reporters: [{ type: 'html' }, { type: 'text-summary' }],
      check: {
        global: { statements: 60, branches: 40, functions: 50, lines: 60 },
      },
    },
    reporters: ['progress', 'kjhtml'],
    browsers: ['Chrome'],
    customLaunchers: {
      ChromeHeadlessNoSandbox: {
        base: 'ChromeHeadless',
        flags: ['--no-sandbox', '--headless', '--disable-gpu', '--disable-dev-shm-usage'],
      },
    },
    restartOnFileChange: true,
  });
};

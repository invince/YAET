/**
 * Code that runs inside a plugin's sandboxed iframe.
 *
 * Served by main at `yaet-plugin://<id>/<token>/client.js` — see
 * `adapter/protocol/pluginProtocol.js`. It used to be an inline string in the
 * renderer, which the app CSP blocked (`script-src` has no 'unsafe-inline'), so
 * every plugin frame died before it could report ready.
 *
 * What a plugin gets here is deliberately tiny and shaped like the old bridge:
 *
 *   window.electronAPI.invoke(channel, data) -> Promise
 *   window.electronAPI.send(channel, data)   -> void
 *   window.electronAPI.on(channel, cb)       -> void
 *   window.electronAPI.removeListener(channel, cb)
 *   window.electronAPI.platform              -> string
 *
 * …and a `session` object with the two members real plugins use (`id`,
 * `profile.getProfile(type)`), passed in as plain data.
 *
 * Nothing here decides what is allowed: every call is forwarded to the host,
 * which checks the plugin's manifest, then to main, which checks it again. This
 * file must never grow a channel list of its own.
 */
(function () {
  'use strict';
  // The token travels in the URL path (`yaet-plugin://<id>/<token>/index.html`):
  // this document is loaded from a real, per-plugin origin now, so there is no
  // inline script to set a global before this file runs.
  var TOKEN = (location.pathname.split('/')[1] || '');
  var pending = Object.create(null);
  var nextId = 1;
  var listeners = Object.create(null);
  var ready = false;
  var initPayload = null;

  function post(message) {
    message.token = TOKEN;
    window.parent.postMessage(message, '*');
  }

  function fail(message) {
    post({ type: 'plugin:error', message: String(message && message.message || message) });
  }

  /**
   * Wait until the plugin bundle has registered `tag`.
   *
   * The bundle is a separate <script> and it is large; the parser can hand control
   * back to the event loop between the two scripts, so an init message can arrive
   * before `customElements.define()` has run. Creating the element at that moment
   * produced an unknown HTMLElement: it never upgraded (it is detached when the
   * definition lands), `setSession()` was skipped because the method did not exist,
   * and the frame still reported ready — a blank pane with no error (#314).
   */
  function whenDefined(tag, timeoutMs) {
    if (!tag) return Promise.reject(new Error('manifest declares no frontend element'));
    if (customElements.get(tag)) return Promise.resolve();
    return Promise.race([
      customElements.whenDefined(tag),
      new Promise(function (_resolve, reject) {
        setTimeout(function () {
          reject(new Error('plugin did not define <' + tag + '> in time'));
        }, timeoutMs || 5000);
      }),
    ]);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data || {};
    if (data.token !== TOKEN) return;

    if (data.type === 'plugin:init') {
      initPayload = data;
      install();
      return;
    }
    if (data.type === 'plugin:call-result') {
      var entry = pending[data.id];
      if (!entry) return;
      delete pending[data.id];
      clearTimeout(entry.timer);
      if (data.ok) entry.resolve(data.data);
      else {
        var err = new Error((data.error && data.error.message) || 'plugin call failed');
        err.code = data.error && data.error.code;
        entry.reject(err);
      }
      return;
    }
    if (data.type === 'plugin:event') {
      var handlers = listeners[data.channel];
      if (!handlers) return;
      handlers.slice().forEach(function (fn) {
        try { fn(data.data); } catch (e) { fail(e); }
      });
      return;
    }
    if (data.type === 'plugin:form-value') {
      var form = document.querySelector(initPayload.element);
      var value = null;
      try { value = form && typeof form.getForm === 'function' ? form.getForm() : null; } catch (e) { value = null; }
      post({ type: 'plugin:form-result', id: data.id, value: value });
      return;
    }
    if (data.type === 'plugin:form-set') {
      var target = document.querySelector(initPayload.element);
      try { if (target && typeof target.setForm === 'function') target.setForm(data.value); } catch (e) { fail(e); }
      return;
    }
    if (data.type === 'plugin:resize') {
      document.documentElement.style.height = data.height + 'px';
      return;
    }
  });

  function call(kind, channel, data) {
    if (!ready) return Promise.reject(new Error('plugin frame is not initialised'));
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending[id] = {
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          delete pending[id];
          var err = new Error('plugin call timed out: ' + channel);
          err.code = 'PLUGIN_CALL_TIMEOUT';
          reject(err);
        }, 30000),
      };
      post({ type: 'plugin:call', id: id, kind: kind, channel: channel, data: data });
    });
  }

  async function install() {
    // A plugin can only ever see this shape, never the host's real bridge.
    var api = {
      platform: (initPayload.platform || 'unknown'),
      invoke: function (channel, data) { return call('invoke', channel, data); },
      send: function (channel, data) { call('send', channel, data).catch(function () {}); },
      on: function (channel, cb) {
        if (typeof cb !== 'function') return;
        (listeners[channel] = listeners[channel] || []).push(cb);
        post({ type: 'plugin:subscribe', channel: channel });
      },
      removeListener: function (channel, cb) {
        var handlers = listeners[channel];
        if (!handlers) return;
        var at = handlers.indexOf(cb);
        if (at >= 0) handlers.splice(at, 1);
      },
    };
    try {
      Object.defineProperty(window, 'electronAPI', { value: api, writable: false, configurable: false });
    } catch (e) {
      window.electronAPI = api;
    }

    ready = true;

    // Creating the element before the bundle defined it yields an unknown
    // HTMLElement that never upgrades — see `whenDefined()` (#314). Wait for the
    // definition, and report it if it never arrives: a blank frame is worse than
    // a visible error.
    try {
      await whenDefined(initPayload.element, 5000);
    } catch (e) {
      fail(e);
      return;
    }

    // The bundle has loaded (the host only sends init after the page load event),
    // so the custom element is defined. Mount it and hand it the session shape real
    // plugins use: { id, profile: { getProfile(type) } } — plain data, no live
    // objects cross the frame boundary.
    try {
      var element = document.createElement(initPayload.element);
      element.setAttribute('data-profile-type', initPayload.profileType || '');
      if (initPayload.mode === 'session' && typeof element.setSession === 'function') {
        element.setSession({
          id: initPayload.sessionId,
          profile: {
            getProfile: function (type) {
              return (initPayload.profileTypes || {})[type] || null;
            },
          },
        });
      }
      if (initPayload.mode === 'form') {
        element.addEventListener('change', function () {
          post({ type: 'plugin:form-changed' });
        });
        if (initPayload.formValue && typeof element.setForm === 'function') element.setForm(initPayload.formValue);
      }
      document.body.appendChild(element);
      post({ type: 'plugin:ready', mode: initPayload.mode });
    } catch (e) {
      fail(e);
    }
  }

  // Tell the host we are alive. This runs after `plugin.js` (the shell loads the
  // bundle first), so `customElements.define()` has already happened — the init
  // message cannot overtake the definition (#314).
  post({ type: 'plugin:booting' });
})();

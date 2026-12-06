/**
 * PTY session tools (session_attach/session_send/session_read/session_close/
 * session_list). The implementation lives in runtime/session/sessionAttach.js;
 * this module is the shared tool-facing entry point.
 */
module.exports = require('../../session/sessionAttach');

/**
 * Detached-exec tools (exec_detach/exec_read/exec_kill).
 * The implementation lives in runtime/exec/execDetached.js; this module is the
 * shared tool-facing entry point so adapters never import runtime internals.
 */
module.exports = require('../../exec/execDetached');

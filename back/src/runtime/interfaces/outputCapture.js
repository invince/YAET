/**
 * Published contract for bounded command-output stream capture.
 *
 * This module is part of runtime/interfaces/**, the only part of the runtime
 * that plugins (terminal connectors / file explorer) are allowed to import.
 * It is a pure re-export — do NOT write implementation here. The function
 * lives in runtime/exec/outputCapture (internal implementation) and is
 * re-exported by name so the contract surface stays explicit and reviewable.
 *
 * createStreamCapture keeps at most maxBytes per stream in memory while still
 * counting every byte, and optionally forwards every byte to a `sink`
 * Writable (the disk-spill path, see runtime/exec/outputSpill.js).
 *
 * Run: node --test back/src/runtime/exec/outputCapture.spec.js
 */
const outputCapture = require('../exec/outputCapture');

module.exports = {
  createStreamCapture: outputCapture.createStreamCapture,
};

/**
 * Connector ops — "give me the connector for this profile" is an operation, not
 * a runtime detail. Tools ask ops for it so the call has a verb and one call
 * site, instead of every handler reaching into `runtime.getConnector()` and
 * bypassing the op layer.
 *
 * The resolver is injected (the runtime owns connector construction); ops only
 * enforces the contract: a profile is required and the connector is returned
 * unchanged.
 */
function createConnectorOps({ runtime } = {}) {
  if (!runtime || typeof runtime.getConnector !== 'function') {
    throw new Error('createConnectorOps requires a runtime with getConnector');
  }

  return {
    async resolve(profileId, options = {}) {
      if (!profileId) throw new Error('profileId is required');
      return runtime.getConnector(profileId, options);
    },
  };
}

module.exports = { createConnectorOps };

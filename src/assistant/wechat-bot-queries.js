'use strict';

const { createAssistantHub } = require('./assistant-hub');

/**
 * Compatibility adapter binding WeChat Bot transport queries to ChatsHub's shared Assistant Hub.
 */
function createBotQueries(deps) {
  return createAssistantHub(deps);
}

module.exports = { createBotQueries };

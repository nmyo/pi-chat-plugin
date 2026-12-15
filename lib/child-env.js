'use strict';
// The launcher needs the config to resolve paths. Pi tools do not need inline JSON.
function childEnv(launcher = false) {
  const keys = ['HOME','PATH','LANG','PI_AGENT_DIR','PI_CODING_AGENT_DIR','PI_PLATFORM_CONFIG',
    'PI_BRIDGE_STATE_DIR','PI_SCHEDULE_DIR','PI_MODEL_ENDPOINTS','PI_DEFAULT_PROVIDER',
    'PI_DEFAULT_MODEL','PI_MODEL_STATE_FILE'];
  if (launcher) keys.push('PI_BRIDGE_CONFIG');
  else keys.push('PI_REMINDER_BOT','PI_CHAT_ID','PI_CHAT_USER','PI_SESSION_DIR');
  return Object.fromEntries(keys.filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
}
module.exports={childEnv};

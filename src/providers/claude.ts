/**
 * Host-side container config for the `claude` provider.
 *
 * The agent-runner reads CLAUDE_CODE_AUTO_COMPACT_WINDOW from the container
 * env, which the host builds from scratch. Pass the operator's value through
 * (service env, else `.env`, which the host does not load into process.env).
 */
import { compactWindowFor, ROTATE_BYTES_WITH_WINDOW } from '../atlas-compact-window.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { type ProviderContainerContribution, registerProviderContainerConfig } from './provider-container-registry.js';

const KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

registerProviderContainerConfig('claude', (ctx): ProviderContainerContribution => {
  // Atlas layer: a per-agent window (data/compact-windows.json) wins over the install-wide one.
  const own = compactWindowFor(ctx.agentGroupId);
  if (own) return { env: { [KEY]: own, CLAUDE_TRANSCRIPT_ROTATE_BYTES: ROTATE_BYTES_WITH_WINDOW } };
  const value = ctx.hostEnv[KEY]?.trim() || readEnvFile([KEY])[KEY]?.trim();
  if (!value) return {};
  if (!/^[1-9]\d*$/.test(value)) {
    log.warn(`Ignoring ${KEY}: expected a positive integer token count`, { value });
    return {};
  }
  return { env: { [KEY]: value } };
});

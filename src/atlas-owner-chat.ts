/**
 * Atlas layer: the owner's own chat with the bot, as the dashboard chat uses it.
 *
 * The chat is set in atlas.config.json (`owner.channel`, `owner.platformId`); without it the dashboard chat is off.
 * The chat is wired to one agent at a time. Writing to another lead from the dashboard first moves that wiring to
 * the lead (switchOwnerChat), so the lead answers in the same chat and the conversation is one, wherever the owner
 * reads it. The agent the chat belonged to before the first switch is the home agent: it keeps its right to write
 * to the owner whoever he talks to, so digests and alerts still arrive. An agent that got that right only because
 * the owner connected to it loses it again when he leaves. State: data/dashboard-chat-switch.json.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atlasConfig, type OwnerConfig } from './atlas-config.js';
import { DATA_DIR } from './config.js';
import { getDb } from './db/connection.js';
import {
  createMessagingGroupAgent,
  deleteMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupByPlatform,
} from './db/messaging-groups.js';
import { getSessionsByAgentGroup } from './db/sessions.js';
import { log } from './log.js';
import { deleteDestination, getDestinationByTarget } from './modules/agent-to-agent/db/agent-destinations.js';
import { writeDestinations } from './modules/agent-to-agent/write-destinations.js';
import { getOwners } from './modules/permissions/db/user-roles.js';
import { getUser } from './modules/permissions/db/users.js';

export interface OwnerChat {
  /** Messaging group of the owner's own chat with the bot. */
  mgId: string;
  /** Channel type, e.g. `telegram`. */
  channel: string;
  platformId: string;
  instance: string;
  /** Namespaced owner user id, e.g. `telegram:123`. */
  userId: string;
  name: string | null;
}

/** The owner's user id: from the config, else the DB owner on that channel, else derived from the chat id. */
export function ownerUserId(owner: OwnerConfig, dbOwners: string[]): string {
  if (owner.userId) return owner.userId;
  const onChannel = dbOwners.find((id) => id.startsWith(`${owner.channel}:`));
  if (onChannel) return onChannel;
  return owner.platformId.startsWith(`${owner.channel}:`) ? owner.platformId : `${owner.channel}:${owner.platformId}`;
}

/** The configured owner chat, or null when it is not configured or not registered yet. */
export async function findOwnerChat(owner: OwnerConfig | null = atlasConfig().owner): Promise<OwnerChat | null> {
  if (!owner) return null;
  const mg = await getMessagingGroupByPlatform(owner.channel, owner.platformId);
  if (!mg) return null;
  const userId = ownerUserId(
    owner,
    (await getOwners()).map((o) => o.user_id),
  );
  return {
    mgId: mg.id,
    channel: owner.channel,
    platformId: owner.platformId,
    instance: mg.instance ?? owner.channel,
    userId,
    name: (await getUser(userId))?.display_name ?? null,
  };
}

interface SwitchState {
  /** Agent group the owner's chat belongs to when he is not connected to anyone else. */
  home?: string;
  /** Agent groups that can write to the owner only because he connected to them. */
  temporary?: string[];
}

function stateFile(dataDir: string): string {
  return path.join(dataDir, 'dashboard-chat-switch.json');
}

function readState(dataDir: string): SwitchState {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(dataDir), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as SwitchState) : {};
  } catch {
    return {};
  }
}

function saveState(state: SwitchState, dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(stateFile(dataDir), `${JSON.stringify(state, null, 2)}\n`);
}

async function refreshProjections(agentGroupId: string): Promise<void> {
  for (const session of await getSessionsByAgentGroup(agentGroupId)) {
    if (session.status !== 'active') continue;
    try {
      await writeDestinations(agentGroupId, session.id);
    } catch (err) {
      // A session without a folder yet gets its destinations when its container starts.
      log.debug('Owner chat switch: destinations not refreshed for a session', { sessionId: session.id, err });
    }
  }
}

/** Move the owner's chat to the target agent. Returns the notices to show (empty when nothing changed). */
export async function switchOwnerChat(
  chat: OwnerChat,
  target: { id: string; name: string },
  dataDir: string = DATA_DIR,
): Promise<string[]> {
  const wirings = await getMessagingGroupAgents(chat.mgId);
  if (wirings.length !== 1) return ['Your chat is not bound to a single agent: switching does not work there.'];
  const current = wirings[0];
  if (current.agent_group_id === target.id) return [];
  const state = readState(dataDir);
  const home = state.home ?? current.agent_group_id;
  const temporary = new Set(state.temporary ?? []);
  const targetHadRight = Boolean(await getDestinationByTarget(target.id, 'channel', chat.mgId));
  const leaving = current.agent_group_id;
  const leavingRight = temporary.has(leaving) ? await getDestinationByTarget(leaving, 'channel', chat.mgId) : undefined;

  await getDb().transaction(async () => {
    await deleteMessagingGroupAgent(current.id);
    if (leavingRight) await deleteDestination(leaving, leavingRight.local_name);
    // Also creates the target's destination to this chat when it has none.
    await createMessagingGroupAgent({
      id: randomUUID(),
      messaging_group_id: chat.mgId,
      agent_group_id: target.id,
      engage_mode: current.engage_mode,
      engage_pattern: current.engage_pattern,
      sender_scope: current.sender_scope,
      ignored_message_policy: current.ignored_message_policy,
      session_mode: current.session_mode,
      priority: current.priority,
      threads: current.threads ?? null,
      created_at: new Date().toISOString(),
    });
  });

  temporary.delete(leaving);
  if (!targetHadRight && target.id !== home) temporary.add(target.id);
  saveState({ home, temporary: [...temporary] }, dataDir);
  await refreshProjections(leaving);
  await refreshProjections(target.id);
  log.info('Owner chat switched to another agent', { from: leaving, to: target.id });
  return [target.id === home ? `You are talking to ${target.name} again.` : `You are now talking to ${target.name}.`];
}

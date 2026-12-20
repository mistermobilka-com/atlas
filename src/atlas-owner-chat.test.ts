import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findOwnerChat, ownerUserId, switchOwnerChat, type OwnerChat } from './atlas-owner-chat.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgents,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { getDestinationByTarget } from './modules/agent-to-agent/db/agent-destinations.js';

const NOW = '2026-12-20T10:00:00.000Z';
let dataDir: string;

async function seed(): Promise<OwnerChat> {
  for (const [id, name, folder] of [
    ['ag-main', 'Assistant', 'main'],
    ['ag-nous', 'Nous', 'orchestrator'],
    ['ag-orb', 'Archon', 'orbit-archon'],
  ]) {
    await createAgentGroup({ id, name, folder, agent_provider: null, created_at: NOW });
  }
  await createMessagingGroup({
    id: 'mg-owner',
    channel_type: 'testchat',
    platform_id: 'testchat:42',
    instance: 'testchat',
    name: 'Owner',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: NOW,
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-owner',
    agent_group_id: 'ag-main',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: NOW,
  });
  const chat = await findOwnerChat({ channel: 'testchat', platformId: 'testchat:42', userId: null });
  if (!chat) throw new Error('owner chat not found');
  return chat;
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-chat-'));
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('owner user id', () => {
  it('prefers the config, then a DB owner on the channel, then the chat id', () => {
    const owner = { channel: 'telegram', platformId: 'telegram:42', userId: null };
    expect(ownerUserId({ ...owner, userId: 'telegram:7' }, [])).toBe('telegram:7');
    expect(ownerUserId(owner, ['slack:U1', 'telegram:9'])).toBe('telegram:9');
    expect(ownerUserId(owner, [])).toBe('telegram:42');
    expect(ownerUserId({ channel: 'discord', platformId: 'D123', userId: null }, [])).toBe('discord:D123');
  });
});

describe('switching the owner chat', () => {
  it('finds nothing when no chat is configured or registered', async () => {
    expect(await findOwnerChat(null)).toBeNull();
    expect(await findOwnerChat({ channel: 'testchat', platformId: 'testchat:404', userId: null })).toBeNull();
  });

  it('moves the wiring, keeps the home agent and takes back a temporary right', async () => {
    const chat = await seed();
    expect(chat).toMatchObject({ mgId: 'mg-owner', channel: 'testchat', userId: 'testchat:42' });

    expect(await switchOwnerChat(chat, { id: 'ag-main', name: 'Assistant' }, dataDir)).toEqual([]);

    expect(await switchOwnerChat(chat, { id: 'ag-orb', name: 'Archon' }, dataDir)).toEqual([
      'You are now talking to Archon.',
    ]);
    expect((await getMessagingGroupAgents('mg-owner')).map((w) => w.agent_group_id)).toEqual(['ag-orb']);
    expect(await getDestinationByTarget('ag-orb', 'channel', 'mg-owner')).toBeTruthy();

    await switchOwnerChat(chat, { id: 'ag-nous', name: 'Nous' }, dataDir);
    // The lead the owner left loses the right it had only for that talk; the home agent keeps its own.
    expect(await getDestinationByTarget('ag-orb', 'channel', 'mg-owner')).toBeFalsy();
    expect(await getDestinationByTarget('ag-main', 'channel', 'mg-owner')).toBeTruthy();

    expect(await switchOwnerChat(chat, { id: 'ag-main', name: 'Assistant' }, dataDir)).toEqual([
      'You are talking to Assistant again.',
    ]);
    expect(await getDestinationByTarget('ag-nous', 'channel', 'mg-owner')).toBeFalsy();
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'dashboard-chat-switch.json'), 'utf8'))).toEqual({
      home: 'ag-main',
      temporary: [],
    });
  });
});

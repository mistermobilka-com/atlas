// Runs inside the agent image (deploy/atlas-plan-usage), as the host user's uid, with that user's Claude login
// mounted at ~/.claude. Prints one JSON line: the plan's rate limits as the Agent SDK reports them. No message is
// sent to any model.
import { query } from '@anthropic-ai/claude-agent-sdk';

async function* idle() {
  await new Promise(() => {});
}

const q = query({ prompt: idle(), options: { cwd: '/tmp', settingSources: [] } });
const timer = setTimeout(() => {
  console.log(JSON.stringify({ error: 'timeout' }));
  process.exit(2);
}, 60_000);
try {
  const a = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
  console.log(
    JSON.stringify({
      available: a?.rate_limits_available === true,
      subscription: typeof a?.subscription_type === 'string' ? a.subscription_type : null,
      rate_limits: a?.rate_limits ?? null,
    }),
  );
  clearTimeout(timer);
  process.exit(0);
} catch (err) {
  console.log(JSON.stringify({ error: String(err).slice(0, 300) }));
  process.exit(1);
}

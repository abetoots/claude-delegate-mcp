import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runClaude as defaultRunClaude } from './claude.js';
import { startedByLeg as detectLegDepth } from './leg-depth.js';

export const KEEPALIVE_MS = 10_000;
interface ServerDeps {
  keepaliveMs?: number;
  runClaude?: typeof defaultRunClaude;
  startedByLeg?: boolean;
  root?: string;
  receiptPath?: string;
  settingsPath?: string;
}
export function createServer({
  keepaliveMs = KEEPALIVE_MS, runClaude = defaultRunClaude, startedByLeg = detectLegDepth(), root = process.cwd(), receiptPath, settingsPath,
}: ServerDeps = {}): McpServer {
  const server = new McpServer({ name: 'claude-delegate', version: '0.1.0' });
  server.registerTool('claude', {
    description: 'Get a one-shot, read-only Claude second opinion in the calling session’s working directory.',
    inputSchema: {
      // missing prompts reach the handler so it can write a bad-request receipt
      prompt: z.any().nonoptional().catch(undefined).describe('Required non-empty string: the question or task for Claude.'),
      model: z.any().optional().describe('Optional non-empty string: Claude model; defaults to the model in Claude settings, then opus.'),
      effort: z.any().optional().describe('Optional non-empty string: reasoning effort passed to Claude.'),
      timeout: z.any().optional().describe('Optional string matching ^\\d+(s|m)$, such as 90s or 20m; defaults to 20m and may not exceed 30m.'),
      cwd: z.any().optional().describe('Optional non-empty string: defaults to the calling session’s working directory. Resolve paths from that directory and keep them within it.'),
      add_dirs: z.any().optional().describe('Optional array of non-empty strings: additional directories (defaults to none). Resolve paths from the calling session’s working directory and keep them within it.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args, extra) => {
    let childCwd: string | null = null, childAddDirs: string[] | null = null;
    const record = async (status: 'refused' | 'ok' | 'error' | 'timeout', reason: string | null, details: Record<string, unknown> = {}) => {
      const path = receiptPath ?? join(process.env.CLAUDE_DELEGATE_STATE_DIR ?? join(homedir(), '.local', 'state', 'claude-delegate'), 'receipts.jsonl');
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, JSON.stringify({
        ts: new Date().toISOString(), status, reason, cwd: root, child_cwd: childCwd, child_add_dirs: childAddDirs, ...details,
      }) + '\n', { mode: 0o600 });
    };
    const refuse = async (reason: string, text = `Refused: ${reason}.`) => {
      try { await record('refused', reason); } catch { return { content: [{ type: 'text' as const, text: 'Refused: receipt could not be written.' }], isError: true }; }
      return { content: [{ type: 'text' as const, text }], isError: true };
    };
    const validString = (x: unknown) => typeof x === 'string' && x.length > 0;
    const timeout = args.timeout ?? '20m';
    const match = typeof timeout === 'string' ? /^(\d+)(s|m)$/.exec(timeout) : null;
    const timeoutMs = match ? Number(match[1]) * (match[2] === 'm' ? 60_000 : 1_000) : NaN;
    if (!validString(args.prompt) || (args.model !== undefined && !validString(args.model)) || (args.effort !== undefined && !validString(args.effort)) || (args.cwd !== undefined && !validString(args.cwd)) || (args.add_dirs !== undefined && (!Array.isArray(args.add_dirs) || !args.add_dirs.every(validString))) || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1_800_000) return refuse('bad-request');
    if (startedByLeg) return refuse('depth', 'refused: this leg was started by another leg (AI_LEG_DEPTH is set); only a lead may call a leg');
    let cwd: string, addDirs: string[];
    try {
      const parent = await realpath(root);
      cwd = await realpath(resolve(root, args.cwd ?? '.'));
      addDirs = await Promise.all((args.add_dirs ?? []).map((p: string) => realpath(resolve(root, p))));
      childCwd = cwd;
      childAddDirs = addDirs;
      const inside = (p: string) => {
        const rel = relative(parent, p);
        return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
      };
      if (![cwd, ...addDirs].every(inside)) return refuse('outside-parent');
    } catch { return refuse('outside-parent'); }
    let model = args.model;
    if (!model) {
      try { const settings = JSON.parse(await readFile(settingsPath ?? join(homedir(), '.claude', 'settings.json'), 'utf8')); model = validString(settings.model) ? settings.model : 'opus'; } catch { model = 'opus'; }
    }
    const token = extra._meta?.progressToken;
    let progress = 0;
    const timer = token === undefined ? undefined : setInterval(() => { void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++progress, message: 'working' } }).catch(() => {}); }, keepaliveMs);
    try {
      const result = await runClaude({ prompt: args.prompt, model, ...(args.effort === undefined ? {} : { effort: args.effort }), timeoutMs, cwd, addDirs }, { signal: extra.signal });
      const status = result.status;
      const reason = status === 'ok' ? null : status === 'timeout' ? 'timeout' : 'child-error';
      await record(status, reason, { model_resolved: result.model_resolved, duration_seconds: result.duration_seconds });
      return { content: [{ type: 'text' as const, text: status === 'ok' ? result.response || '(empty response)' : `Claude failed: ${reason}.` }], structuredContent: { status, response: status === 'ok' ? result.response : '', model_resolved: result.model_resolved, duration_seconds: result.duration_seconds }, isError: status !== 'ok' };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const reason = code === 'cancelled' || code === 'no-result' ? code : 'child-error';
      try { await record('error', reason); } catch { return { content: [{ type: 'text' as const, text: 'Claude failed: receipt could not be written.' }], isError: true }; }
      return { content: [{ type: 'text' as const, text: `Claude failed: ${reason}.` }], isError: true };
    } finally { if (timer !== undefined) clearInterval(timer); }
  });
  return server;
}

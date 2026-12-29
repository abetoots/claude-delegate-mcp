import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ClaudeResult, runClaude } from './claude.js';
import { createServer } from './server.js';

let dir: string, root: string, receipt: string, settings: string;
let client: Client;
const run = vi.fn<typeof runClaude>();
const result: ClaudeResult = { session_id: 's', status: 'ok', response: 'answer', model_resolved: 'resolved', duration_seconds: 1, num_turns: 1 };
const depthMessage = 'refused: this leg was started by another leg (AI_LEG_DEPTH is set); only a lead may call a leg';

async function connect(options: Parameters<typeof createServer>[0] = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ root, runClaude: run, receiptPath: receipt, settingsPath: settings, keepaliveMs: 10, ...options }).connect(b);
  const client = new Client({ name: 'test', version: '1' });
  onTestFinished(() => client.close());
  await client.connect(a);
  return client;
}

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-')));
  root = join(dir, 'root');
  mkdirSync(root);
  receipt = join(dir, 'state', 'receipts.jsonl');
  settings = join(dir, 'settings.json');
  vi.stubEnv('AI_DELEGATION_TICKET', undefined);
  vi.stubEnv('CLAUDE_DELEGATE_DEPTH', undefined);
  run.mockReset().mockResolvedValue(result);
  client = await connect({ startedByLeg: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (existsSync(receipt)) {
    const text = readFileSync(receipt, 'utf8');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('answer');
  }
});

const call = (args: Record<string, unknown> = {}, delegate = client) =>
  delegate.callTool({ name: 'claude', arguments: { prompt: 'secret prompt', ...args } });
const receipts = () => readFileSync(receipt, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
const receiptRow = (details: Record<string, unknown>) =>
  ({ ts: expect.any(String), cwd: root, child_cwd: null, child_add_dirs: null, ...details });
const expectRefused = (response: Awaited<ReturnType<typeof call>>, reason: string, details: Record<string, unknown> = {}, message = `Refused: ${reason}.`) => {
  expect(response).toEqual({ content: [{ type: 'text', text: message }], isError: true });
  expect(receipts()).toEqual([receiptRow({ status: 'refused', reason, ...details })]);
  expect(run).not.toHaveBeenCalled();
};

describe('read-only delegation', () => {
  it('advertises a required prompt, the timeout bounds, and the read-only hint', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(item => item.name === 'claude')!;
    expect(tool.description).toMatch(/one-shot.*read-only/i);
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toContain('prompt');
    const properties = tool.inputSchema.properties as Record<string, { description: string }>;
    expect(properties.prompt.description).toMatch(/required/i);
    expect(properties.timeout.description).toMatch(/20m/);
    expect(properties.timeout.description).toMatch(/30m/);
    expect(properties.timeout.description).toContain(String.raw`^\d+(s|m)$`);
    for (const field of ['model', 'effort', 'cwd', 'add_dirs']) expect(properties[field].description).toBeTruthy();
    expect(properties).not.toHaveProperty('grant');
  });

  it('validates arguments before depth', async () => {
    const nested = await connect({ startedByLeg: true });
    const response = await nested.callTool({ name: 'claude', arguments: {} });
    expectRefused(response, 'bad-request');
  });

  it('refuses a leg before resolving directories and records depth', async () => {
    const nested = await connect({ startedByLeg: true });
    expectRefused(await call({ cwd: 'missing' }, nested), 'depth', {}, depthMessage);
  });

  it('detects leg depth by default when the server starts', async () => {
    vi.stubEnv('AI_LEG_DEPTH', '1');
    const nested = await connect();
    vi.stubEnv('AI_LEG_DEPTH', undefined);
    expectRefused(await call({}, nested), 'depth', {}, depthMessage);
  });

  it.each([
    { startedByLeg: true, text: 'Refused: receipt could not be written.' },
    { startedByLeg: false, text: 'Claude failed: receipt could not be written.' },
  ])('reports a receipt write failure with startedByLeg=$startedByLeg', async ({ startedByLeg, text }) => {
    const blocked = join(dir, 'file');
    writeFileSync(blocked, '');
    const delegate = await connect({ startedByLeg, receiptPath: join(blocked, 'receipt') });
    expect(await call({}, delegate)).toEqual({ content: [{ type: 'text', text }], isError: true });
    expect(run).toHaveBeenCalledTimes(startedByLeg ? 0 : 1);
  });

  it('uses the server cwd when no root is supplied', async () => {
    const delegate = await connect({ root: undefined, startedByLeg: false });
    expect((await call({}, delegate)).isError).toBe(false);
    expect(run.mock.calls[0][0].cwd).toBe(realpathSync(process.cwd()));
    expect(receipts()[0].cwd).toBe(process.cwd());
  });

  it.each([['answer', 'answer'], ['', '(empty response)']])('runs once with defaults and records the result for %j', async (response, text) => {
    run.mockResolvedValue({ ...result, response });
    expect(await call()).toEqual({
      content: [{ type: 'text', text }],
      structuredContent: { status: 'ok', response, model_resolved: 'resolved', duration_seconds: 1 },
      isError: false,
    });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toEqual({ prompt: 'secret prompt', model: 'opus', timeoutMs: 1_200_000, cwd: root, addDirs: [] });
    expect(receipts()).toEqual([receiptRow({
      status: 'ok', reason: null, child_cwd: root, child_add_dirs: [], model_resolved: 'resolved', duration_seconds: 1,
    })]);
    expect(statSync(receipt).mode & 0o777).toBe(0o600);
  });

  it('allows repeated calls with old admission inputs', async () => {
    vi.stubEnv('AI_DELEGATION_TICKET', 'obsolete');
    vi.stubEnv('CLAUDE_DELEGATE_DEPTH', '1');
    for (let i = 0; i < 6; i++) expect((await call({ grant: 'unknown' })).isError).toBe(false);
    expect(run).toHaveBeenCalledTimes(6);
    expect(receipts().map(row => row.status)).toEqual(Array(6).fill('ok'));
  });

  it.each([
    ['.', 'extra', '.', 'extra'],
    ['sub', 'extra', 'sub', 'extra'],
    ['inside', 'inside', 'sub', 'sub'],
  ])('resolves cwd %s and extra dir %s from the server root', async (cwd, addDir, expectedCwd, expectedAddDir) => {
    mkdirSync(join(root, 'sub'));
    mkdirSync(join(root, 'extra'));
    symlinkSync(join(root, 'sub'), join(root, 'inside'));
    const childCwd = join(root, expectedCwd);
    const childAddDirs = [join(root, expectedAddDir), root];
    expect((await call({ cwd, add_dirs: [addDir, root] })).isError).toBe(false);
    expect(run.mock.calls[0][0]).toMatchObject({ cwd: childCwd, addDirs: childAddDirs });
    expect(receipts()[0]).toMatchObject({ cwd: root, child_cwd: childCwd, child_add_dirs: childAddDirs });
  });

  describe.each(['cwd', 'add_dirs'] as const)('%s containment', field => {
    it.each(['..', '../root2', 'escape', 'missing'])('refuses %s', async path => {
      const sibling = join(dir, 'root2');
      mkdirSync(sibling);
      symlinkSync(sibling, join(root, 'escape'));
      const outside = path === '..' ? dir : sibling;
      const details = path === 'missing' ? {} : {
        child_cwd: field === 'cwd' ? outside : root,
        child_add_dirs: field === 'add_dirs' ? [root, outside] : [],
      };
      const args = field === 'cwd' ? { cwd: path } : { add_dirs: ['.', path] };
      expectRefused(await call(args), 'outside-parent', details);
    });
  });

  it('reads model settings per call and forwards explicit model and effort', async () => {
    writeFileSync(settings, JSON.stringify({ model: 'configured' }));
    await call();
    writeFileSync(settings, JSON.stringify({ model: '' }));
    await call();
    await call({ model: 'explicit', effort: 'high' });
    expect(run.mock.calls.map(([options]) => options.model)).toEqual(['configured', 'opus', 'explicit']);
    expect(run.mock.calls[2][0].effort).toBe('high');
  });

  it.each([{ timeout: '31m' }, { timeout: '0s' }, { timeout: '0m' }, { timeout: '1801s' }, { prompt: '' },
    { model: 1 }, { effort: '' }, { cwd: '' }, { add_dirs: [2] }])('rejects invalid arguments %j', async args => {
    expectRefused(await call(args), 'bad-request');
  });

  it.each(['30m', '1800s'])('accepts timeout %s', async timeout => {
    expect((await call({ timeout })).isError).toBe(false);
    expect(run.mock.calls[0][0].timeoutMs).toBe(1_800_000);
  });

  it.each([['cancelled', 'cancelled'], ['no-result', 'no-result'], ['other', 'child-error']])('records child rejection %s', async (code, reason) => {
    run.mockRejectedValue(Object.assign(new Error('secret'), { code }));
    expect(await call()).toEqual({ content: [{ type: 'text', text: `Claude failed: ${reason}.` }], isError: true });
    expect(receipts()).toEqual([receiptRow({ status: 'error', reason, child_cwd: root, child_add_dirs: [] })]);
  });

  it.each([['error', 'child-error'], ['timeout', 'timeout']] as const)('reports child %s', async (status, reason) => {
    run.mockResolvedValue({ ...result, status });
    expect(await call()).toEqual({
      content: [{ type: 'text', text: `Claude failed: ${reason}.` }],
      structuredContent: { status, response: '', model_resolved: 'resolved', duration_seconds: 1 },
      isError: true,
    });
    expect(receipts()).toEqual([receiptRow({
      status, reason, child_cwd: root, child_add_dirs: [], model_resolved: 'resolved', duration_seconds: 1,
    })]);
  });

  it('sends progress while running', async () => {
    run.mockImplementation(async () => { await new Promise(r => setTimeout(r, 50)); return result; });
    let progress = 0;
    await client.callTool({ name: 'claude', arguments: { prompt: 'hi' } }, undefined, { onprogress: () => { progress++; } });
    expect(progress).toBeGreaterThan(0);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { startedByLeg } from './leg-depth.js';

let proc: string;
beforeEach(() => { proc = mkdtempSync(join(tmpdir(), 'leg-depth-')); });

function parent(pid: number, ppid: number, environ?: string) {
  const dir = join(proc, String(pid));
  mkdirSync(dir);
  writeFileSync(join(dir, 'stat'), `${pid} (worker) name) S ${ppid} 0\n`);
  if (environ !== undefined) writeFileSync(join(dir, 'environ'), environ);
}

it.each([
  [{ AI_LEG_DEPTH: '1' }, true],
  [{ AI_LEG_DEPTH: '0' }, true],
  [{ AI_LEG_DEPTH: '' }, false],
  [{}, false],
] as const)('checks the local environment %j', (env, expected) => {
  parent(20, 1, 'OTHER=1\0');
  expect(startedByLeg(env, proc, 20)).toBe(expected);
});

it.each(['OTHER=1\0', undefined, 'AI_LEG_DEPTH=\0'])('finds the grandparent marker through %j', environ => {
  parent(20, 10, environ);
  parent(10, 1, 'OTHER=1\0AI_LEG_DEPTH=1\0');
  expect(startedByLeg({}, proc, 20)).toBe(true);
});

it('ignores an empty marker on the parent', () => {
  parent(20, 1, 'AI_LEG_DEPTH=\0OTHER=1\0');
  expect(startedByLeg({}, proc, 20)).toBe(false);
});

it('falls back to the local environment when proc is absent', () => {
  expect(startedByLeg({}, join(proc, 'missing'), 20)).toBe(false);
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

const dir = mkdtempSync(join(tmpdir(), 'delegate-test-'));
export default defineConfig({
  test: { env: { HOME: dir, CLAUDE_DELEGATE_STATE_DIR: dir } },
});

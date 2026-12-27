import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, copyFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// A piped prompt (`cat doc.md | claude -p`) is read to EOF by the FIRST attempt when
// stdin is inherited. After a rate-limit retry, the second claude then runs with an
// empty prompt — the retry silently produces a wrong answer. The launcher must buffer
// piped stdin once and re-feed it to every attempt.
describe('print-mode retry re-feeds piped stdin', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'car-stdin-'));
    await mkdir(join(dir, 'home'), { recursive: true });
    // Instant retry: relative reset "0 minutes" + no margin.
    await writeFile(join(dir, 'home', '.claude-auto-retry.json'),
      JSON.stringify({ marginSeconds: 0, maxRetries: 2 }));
    // Stub claude: consumes stdin like the real `claude -p`. Run 1 prints a rate-limit
    // banner; run 2 echoes what it received on stdin.
    await writeFile(join(dir, 'claude'), [
      '#!/bin/sh',
      `n=$(cat "${dir}/count" 2>/dev/null || echo 0)`,
      `n=$((n+1)); echo $n > "${dir}/count"`,
      'echo "${0##*/}" >> "$HOME/targets"',
      'input=$(cat)',
      'if [ "$n" = "1" ]; then',
      '  echo "rate limit"',
      '  echo "try again in 0 minutes"',
      'else',
      '  echo "GOT:[$input]"',
      'fi',
    ].join('\n'));
    await chmod(join(dir, 'claude'), 0o755);
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  // Buffering stdin must not turn into an unconditional read-to-EOF: `ssh host claude
  // -p '…'` and CI harnesses hold stdin open without ever writing. The claude CLI itself
  // proceeds after a 3s no-data grace; the launcher must mirror it, not hang forever
  // ahead of claude.
  it('does not hang when stdin is an open pipe that never sends data', async () => {
    const { spawn } = await import('node:child_process');
    const env = { ...process.env, HOME: join(dir, 'home'), PATH: `${dir}:${process.env.PATH}` };
    delete env.CLAUDE_AUTO_RETRY_ACTIVE;
    delete env.CLAUDE_AUTO_RETRY_BIN;
    await writeFile(join(dir, 'count'), '1');   // stub claude answers normally (run 2 shape)
    const child = spawn(process.execPath, [join(REPO_ROOT, 'src', 'launcher.js'), '-p', 'go'],
      { env, stdio: ['pipe', 'pipe', 'pipe'] });
    // Deliberately never write to child.stdin and never close it.
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    const timeout = new Promise((resolve) => setTimeout(() => resolve('hung'), 10_000));
    const result = await Promise.race([exited, timeout]);
    child.kill('SIGKILL');
    assert.notEqual(result, 'hung', 'launcher must proceed after the no-stdin grace');
    assert.equal(result, 0);
  });

  for (const target of ['claude', 'another CLI']) {
    it(`the retry attempt for ${target} receives the original piped prompt`, async () => {
      const env = { HOME: join(dir, 'home'), PATH: `${dir}:${process.env.PATH}` };
      if (target !== 'claude') {
        env.CLAUDE_AUTO_RETRY_BIN = join(dir, target);
        await copyFile(join(dir, 'claude'), env.CLAUDE_AUTO_RETRY_BIN);
      }
      await writeFile(join(dir, 'count'), '0');
      await writeFile(join(env.HOME, 'targets'), '');
      const out = execFileSync(process.execPath, [join(REPO_ROOT, 'src', 'launcher.js'), '-p', 'go'], {
        env, input: 'the important prompt', encoding: 'utf-8', timeout: 30_000,
      });
      assert.equal(await readFile(join(dir, 'count'), 'utf-8'), '2\n');
      assert.equal(await readFile(join(env.HOME, 'targets'), 'utf-8'), `${target}\n${target}\n`);
      assert.match(out, /GOT:\[the important prompt\]/);
    });
  }
});

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { exec, spawn } from 'child_process';
vi.mock('./document-inbox.js', () => ({ ensureDocumentInbox: (group: string) => `/host-inbox/${group}` }));

// Sentinel markers must match container-runner.ts
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

// Mock config
vi.mock('./config.js', () => ({
  CONTAINER_DNS_SERVERS: [],
  CONTAINER_IMAGE: 'nanoclaw-agent:latest',
  CONTAINER_MAX_OUTPUT_SIZE: 10485760,
  CONTAINER_TIMEOUT: 1800000, // 30min
  DATA_DIR: '/tmp/nanoclaw-test-data',
  GROUPS_DIR: '/tmp/nanoclaw-test-groups',
  HISTORY_SEARCH_ENABLED: true,
  IDLE_TIMEOUT: 1800000, // 30min
  TIMEZONE: 'America/Toronto',
}));

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock fs
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn(),
      mkdtempSync: vi.fn(() => '/tmp/nanoclaw-test-data/ephemeral-sessions/test-group-fixture'),
      writeFileSync: vi.fn(),
      readFileSync: vi.fn(() => ''),
      readdirSync: vi.fn(() => []),
      statSync: vi.fn(() => ({ isDirectory: () => false })),
      copyFileSync: vi.fn(),
    },
  };
});

// Mock mount-security
vi.mock('./mount-security.js', () => ({
  validateAdditionalMounts: vi.fn(() => []),
}));

// Create a controllable fake ChildProcess
function createFakeProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn();
  proc.pid = 12345;
  return proc;
}

let fakeProc: ReturnType<typeof createFakeProcess>;

// Mock child_process.spawn
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn(() => fakeProc),
    exec: vi.fn((_cmd: string, _opts: unknown, cb?: (err: Error | null) => void) => {
      if (cb) cb(null);
      return new EventEmitter();
    }),
  };
});

import { buildVolumeMounts, runContainerAgent, ContainerOutput } from './container-runner.js';
import type { RegisteredGroup } from './types.js';

const testGroup: RegisteredGroup = {
  name: 'Test Group',
  folder: 'test-group',
  trigger: '@Andy',
  added_at: new Date().toISOString(),
};

it('mounts only the selected group inbox read-only, even before the first document', () => {
  for (const profile of ['full', 'research', 'read-only'] as const) {
    expect(buildVolumeMounts(testGroup, false, profile)).toContainEqual({
      hostPath: '/host-inbox/test-group', containerPath: '/workspace/inbox', readonly: true,
    });
  }
});

it('shadows secret files wherever the project root is mounted', async () => {
  const fs = (await import('fs')).default;
  const shadows = ['.env', 'data/env/env'].map((f) => ({
    hostPath: '/dev/null', containerPath: `/workspace/project/${f}`, readonly: true,
  }));
  vi.mocked(fs.existsSync).mockImplementation((p) => /\/(\.env|data\/env\/env)$/.test(String(p)));
  try {
    for (const profile of ['full', 'soul-maintenance', 'read-only', undefined] as const) {
      const mounts = buildVolumeMounts(testGroup, true, profile); // undefined = main chat, no profile
      const projectIdx = mounts.findIndex((m) => m.containerPath === '/workspace/project');
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      for (const shadow of shadows) {
        // The shadow must come after the project mount it covers.
        expect(mounts.findIndex((m) => m.containerPath === shadow.containerPath)).toBeGreaterThan(projectIdx);
        expect(mounts).toContainEqual(shadow);
      }
    }
    const research = buildVolumeMounts(testGroup, false, 'research'); // no project mount, nothing to shadow
    for (const shadow of shadows) expect(research).not.toContainEqual(shadow);
    // A missing file gets no shadow: Docker can't create its mountpoint in a read-only project mount.
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith('/.env'));
    const envOnly = buildVolumeMounts(testGroup, true, 'read-only');
    expect(envOnly).toContainEqual(shadows[0]);
    expect(envOnly).not.toContainEqual(shadows[1]);
  } finally {
    vi.mocked(fs.existsSync).mockImplementation(() => false);
  }
});

const testInput = {
  prompt: 'Hello',
  groupFolder: 'test-group',
  chatJid: 'test@g.us',
  isMain: false,
};

function emitOutputMarker(proc: ReturnType<typeof createFakeProcess>, output: ContainerOutput) {
  const json = JSON.stringify(output);
  proc.stdout.push(`${OUTPUT_START_MARKER}\n${json}\n${OUTPUT_END_MARKER}\n`);
}

describe('container-runner timeout behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeProc = createFakeProcess();
    vi.mocked(exec).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('timeout after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output with a result
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Here is my response',
      newSessionId: 'session-123',
    });

    // Let output processing settle
    await vi.advanceTimersByTimeAsync(10);

    // Fire the hard timeout (IDLE_TIMEOUT + 30s = 1830000ms)
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event (as if container was stopped by the timeout)
    fakeProc.emit('close', 137);

    // Let the promise resolve
    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-123');
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'Here is my response' }),
    );
  });

  it('timeout with no output resolves as error', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // No output emitted — fire the hard timeout
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event
    fakeProc.emit('close', 137);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
    expect(onOutput).not.toHaveBeenCalled();
  });

  it('normal exit after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Done',
      newSessionId: 'session-456',
    });

    await vi.advanceTimersByTimeAsync(10);

    // Normal exit (no timeout)
    fakeProc.emit('close', 0);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-456');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes the host timezone into the container', async () => {
    const resultPromise = runContainerAgent(testGroup, testInput, () => {}, async () => {});
    const args = vi.mocked(spawn).mock.calls.at(-1)![1] as string[];
    expect(args[args.indexOf('TZ=America/Toronto') - 1]).toBe('-e');
    expect(args.indexOf('TZ=America/Toronto')).toBeLessThan(args.indexOf('nanoclaw-agent:latest'));
    emitOutputMarker(fakeProc, { status: 'success', result: 'done' });
    fakeProc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await resultPromise).status).toBe('success');
  });

  it('does not apply an absolute budget to interactive execution', async () => {
    const resultPromise = runContainerAgent(
      testGroup,
      { ...testInput, absoluteTimeoutMs: 100 },
      () => {},
      async () => {},
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.mocked(exec)).not.toHaveBeenCalled();
    emitOutputMarker(fakeProc, { status: 'success', result: 'done' });
    fakeProc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await resultPromise).status).toBe('success');
  });

  it('continuous output does not reset the absolute scheduled-task deadline', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        isScheduledTask: true,
        capabilityProfile: 'research' as const,
        absoluteTimeoutMs: 100,
      },
      () => {},
      onOutput,
    );

    await vi.advanceTimersByTimeAsync(50);
    emitOutputMarker(fakeProc, { status: 'success', result: 'partial' });
    await vi.advanceTimersByTimeAsync(50);
    fakeProc.emit('close', 137);
    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('error');
    expect(result.errorKind).toBe('absolute_timeout');
    expect(result.result).toBe('partial');
    expect(result.hadStreamingOutput).toBe(true);
  });

  it('uses the first timeout reason and force-kills only after the grace period', async () => {
    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        isScheduledTask: true,
        capabilityProfile: 'research' as const,
        absoluteTimeoutMs: 100,
      },
      () => {},
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(vi.mocked(exec)).toHaveBeenCalledTimes(1);
    expect(fakeProc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(14999);
    expect(fakeProc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL');

    fakeProc.emit('close', 137);
    await vi.advanceTimersByTimeAsync(1);
    expect((await resultPromise).errorKind).toBe('absolute_timeout');
    expect(vi.mocked(exec)).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

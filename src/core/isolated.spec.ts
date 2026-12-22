import childProcess, { type ChildProcess, execFile } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';

import { withEnv } from '../testing/loopback-server';
import { isolated, LANES, MEMORY_LIMIT_MB, SHARED_MEMORY_LIMIT_MB } from './isolated';
import { STEP_OUTPUT_ENV } from './limits';

interface Jobs {
  echo(value: unknown): unknown;
  nothing(input: null): undefined;
  endless(input: null): never;
  pid(input: null): number;
  fail(message: string): never;
  exit(code: number): never;
  signal(name: string): Promise<never>;
  chatty(input: null): string;
  half(input: null): never;
  text(length: number): string;
  bytes(length: number): Buffer;
  sleep(ms: number): Promise<number>;
  growList(input: null): never;
  growBuffers(input: null): never;
  hold(input: { mb: number; ms: number }): Promise<number>;
  reach(what: 'read' | 'write' | 'spawn'): Promise<string>;
  surroundings(input: null): { env: object; zone: number; args: string[] };
}

const file = require.resolve('../../test/jobs.cjs');
const run = isolated<Jobs>(file);
const runFile = isolated<Jobs>(file, 'file');
const MB = 1024 * 1024;
const tooMuchMemory = {
  code: 'invalid_input',
  retryable: false,
  message: 'This query needs too much memory. Make it simpler, or give it less data.',
};
const alive = ({ pid }: Pick<ChildProcess, 'pid'>): boolean => {
  if (pid === undefined) return false;
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('isolated', () => {
  const spawn = jest.spyOn(childProcess, 'spawn');
  const children = (): ChildProcess[] => spawn.mock.results.map((result) => result.value as ChildProcess);

  beforeEach(() => spawn.mockClear());
  afterEach(() => {
    jest.useRealTimers();
    expect(
      children()
        .filter(alive)
        .map(({ pid }) => pid),
    ).toEqual([]);
  });

  it('gives back what the job returns, a copy of its input in between', async () => {
    const input = { text: 'é😀\ud800', at: new Date(0), missing: undefined, list: [1, null, true] };
    expect(await run('echo', 'query', input)).toEqual({
      text: input.text,
      at: '1970-01-01T00:00:00.000Z',
      list: [1, null, true],
    });
    expect(await run('nothing', 'query', null)).toBeUndefined();
  });

  it('gives back bytes as the bytes they are', async () => {
    const bytes = Buffer.from([0, 255, 118, 98, 10, 0]);
    const back = await runFile('echo', 'file', bytes);
    expect(Buffer.isBuffer(back)).toBe(true);
    expect(back).toEqual(bytes);
    expect(await runFile('bytes', 'file', 0)).toEqual(Buffer.alloc(0));
  });

  it('leaves out what a library logs', async () => {
    expect(await run('chatty', 'query', null)).toBe('mine');
  });

  it("reports the job's own error with its message", async () => {
    await expect(run('fail', 'query', 'mine')).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'mine',
      retryable: false,
    });
  });

  it('starts without a shell, and with the input neither in its environment nor among its arguments', async () => {
    const { env, args } = (await run('surroundings', 'query', null)) ?? {};
    expect(Object.keys(env ?? {}).filter((name) => !name.startsWith('__CF'))).toEqual(
      ['TZ', STEP_OUTPUT_ENV].filter((name) => process.env[name] !== undefined),
    );
    expect(args).toEqual([process.execPath]);
    const [command, , options] = spawn.mock.calls[0] as unknown as [string, string[], object];
    expect(command).toBe(process.execPath);
    expect(options).toMatchObject({ stdio: ['pipe', 'pipe', 'ignore'] });
    await run('echo', 'query', 'private words');
    expect(JSON.stringify(spawn.mock.calls)).not.toContain('private words');
  });

  it('reads a time without a zone as this process does', async () => {
    await withEnv({ TZ: 'Asia/Tokyo' }, async () => {
      expect(await run('surroundings', 'query', null)).toMatchObject({ zone: -540 });
    });
  });

  it.each(['read', 'write', 'spawn'] as const)('may not %s anything of the server', async (what) => {
    expect(await run('reach', 'query', what)).toBe('ERR_ACCESS_DENIED');
  });

  it('ends a job past its time, and then takes the next in line', async () => {
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 50);
    const { places, limitMs } = LANES.text;
    const slow = Array.from({ length: places }, () =>
      run('endless', 'query', null).catch((err: unknown) => err),
    );
    const next = run('echo', 'query', 'mine');
    const started = Date.now();
    for (const err of await Promise.all(slow)) {
      expect(err).toMatchObject({
        code: 'invalid_input',
        retryable: false,
        message: 'This query took too long. Make it simpler, or give it less data.',
      });
    }
    clearInterval(clock);
    expect(Date.now() - started).toBeGreaterThanOrEqual(limitMs);
    expect(ticks).toBeGreaterThan(limitMs / 50 / 2);
    expect(await next).toBe('mine');
  });

  it('keeps a place for each kind of job', async () => {
    const files = [runFile('sleep', 'file', 1_000), runFile('sleep', 'file', 1)];
    const started = Date.now();
    await run('echo', 'query', 1);
    expect(Date.now() - started).toBeLessThan(900);
    expect(spawn).toHaveBeenCalledTimes(2);
    await Promise.all(files);
  });

  it.each(['growList', 'growBuffers'] as const)('ends a job out of memory: %s', async (name) => {
    await expect(run(name, 'query', null)).rejects.toMatchObject(tooMuchMemory);
  });

  it('refuses text over what a step may return, and a file over the largest', async () => {
    const message = (mb: number): string =>
      `This query gives more than ${mb} MB. Make it return less, or give it less data.`;
    await expect(run('text', 'query', 4 * MB)).rejects.toMatchObject({
      code: 'invalid_input',
      message: message(4),
    });
    expect(await run('text', 'query', 4 * MB - 2)).toHaveLength(4 * MB - 2);
    await withEnv({ [STEP_OUTPUT_ENV]: String(MB) }, async () => {
      await expect(run('text', 'query', MB)).rejects.toMatchObject({ message: message(1) });
    });
    await withEnv({ [STEP_OUTPUT_ENV]: '0' }, async () => {
      expect(await run('text', 'query', 5 * MB)).toHaveLength(5 * MB);
      await expect(run('text', 'query', 16 * MB)).rejects.toMatchObject({ message: message(16) });
    });
    expect(await runFile('bytes', 'query', 25 * MB)).toHaveLength(25 * MB);
    await expect(runFile('bytes', 'query', 25 * MB + 1)).rejects.toMatchObject({ message: message(25) });
  });

  it('names an answer too long for any text as too large', async () => {
    await expect(run('text', 'query', 2 ** 30)).rejects.toMatchObject({
      message: 'This query gives more than 4 MB. Make it return less, or give it less data.',
    });
  });

  it('refuses input that has no copy', async () => {
    await expect(run('echo', 'query', { run: (): number => 1 })).rejects.toMatchObject({
      code: 'invalid_input',
      message: "This query was given data it can't read. Give it text, numbers, lists and objects.",
    });
  });

  it.each([
    ['an exit', () => run('exit', 'query', 7), 'exit code 7'],
    ['a crash', () => run('signal', 'query', 'SIGSEGV'), 'SIGSEGV'],
    ['half an answer', () => run('half', 'query', null), 'its answer is incomplete'],
  ])('fails for good on %s', async (_label, job, how) => {
    await expect(job()).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
      message: `This query stopped before it finished (${how}). Make it simpler, or give it less data.`,
    });
  });

  it('says so when no process can start, and lets the next job run', async () => {
    const real = process.execPath;
    process.execPath = '/nowhere/node';
    try {
      for (let i = 0; i <= LANES.text.places; i += 1) {
        await expect(run('echo', 'query', 1)).rejects.toMatchObject({
          message: 'This step runs in a process of its own, and this server could not start one (ENOENT).',
          retryable: true,
        });
      }
    } finally {
      process.execPath = real;
    }
    expect(await run('echo', 'query', 1)).toBe(1);
  });

  it('survives a server with no free file handles', async () => {
    const out = await inOwnGroup(`
      const { openSync } = require('node:fs');
      const answers = [];
      const { isolated } = require(${JSON.stringify(require.resolve('../../dist/core/isolated.js'))});
      const run = isolated(${JSON.stringify(file)});
      (async () => {
        const taken = [];
        try { for (;;) taken.push(openSync('/dev/null')); } catch {}
        for (let free = 0; free < 6; free += 1) {
          answers.push(await run('echo', 'query', 1).then(() => 'ran', (err) => err.message));
          require('node:fs').closeSync(taken.pop());
        }
        for (const one of taken) require('node:fs').closeSync(one);
        answers.push(await run('echo', 'query', 'last'));
        console.log(JSON.stringify(answers));
      })();
    `);
    const answers = JSON.parse(out) as string[];
    expect(answers[0]).toBe(
      'This step runs in a process of its own, and this server could not start one (EMFILE).',
    );
    expect(answers.at(-1)).toBe('last');
  });

  it('gives up a wait that lasts too long', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const slow = Array.from({ length: LANES.text.places }, () => run('sleep', 'query', 300));
    const waiting = run('echo', 'query', 1).catch((err: unknown) => err);
    jest.advanceTimersByTime(LANES.text.waitMs);
    expect(await waiting).toMatchObject({
      message: 'Too many steps like this one are running. Try again in a moment.',
      retryable: true,
    });
    await Promise.all(slow);
  });

  it('ends a job whose parent has gone', async () => {
    const pid = await inOwnGroup(`
      const childProcess = require('node:child_process');
      const { spawn } = childProcess;
      childProcess.spawn = (...args) => {
        const child = spawn(...args);
        child.stdout.once('data', () => {
          process.stdout.write(String(child.pid));
          setTimeout(() => process.exit(), 100);
        });
        return child;
      };
      const { isolated } = require(${JSON.stringify(require.resolve('../../dist/core/isolated.js'))});
      isolated(${JSON.stringify(file)})('endless', 'query', null);
    `);
    await new Promise((done) => setTimeout(done, 1_000));
    expect(Number(pid)).toBeGreaterThan(1);
    expect(alive({ pid: Number(pid) })).toBe(false);
  });

  describe('watching real memory', () => {
    const { platform } = process;
    const write = jest.spyOn(fs, 'writeFileSync');
    const read = jest.spyOn(fs, 'readFileSync');
    const holding = (...mb: number[]): void => {
      read.mockImplementation((path) => {
        const index = children().findIndex(({ pid }) => path === `/proc/${pid}/status`);
        return `VmHWM:\t 9 kB\nVmRSS:\t ${(mb[index] ?? 0) * 1024} kB\n`;
      });
    };

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      write.mockReturnValue();
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      write.mockReset();
      read.mockReset();
    });
    afterAll(() => {
      write.mockRestore();
      read.mockRestore();
    });

    it('ends a job above its own limit', async () => {
      holding(MEMORY_LIMIT_MB + 1);
      await expect(run('sleep', 'query', 4_000)).rejects.toMatchObject(tooMuchMemory);
      expect(write).toHaveBeenCalledWith(`/proc/${children()[0]?.pid}/oom_score_adj`, '1000');
    });

    it.each([
      ['first', [330, 311], ['rejected', 'fulfilled']],
      ['second', [311, 330], ['fulfilled', 'rejected']],
      ['neither', [330, 310], ['fulfilled', 'fulfilled']],
    ])('ends the larger of two above the limit they share: %s', async (_label, mb, expected) => {
      expect(SHARED_MEMORY_LIMIT_MB).toBe(640);
      holding(...mb);
      const settled = await Promise.allSettled([run('sleep', 'query', 400), runFile('sleep', 'query', 400)]);
      expect(settled.map(({ status }) => status)).toEqual(expected);
      for (const one of settled) {
        if (one.status === 'rejected') expect(one.reason).toMatchObject(tooMuchMemory);
      }
    });
  });

  (process.platform === 'linux' ? describe : describe.skip)('on Linux', () => {
    const of = (name: string): string => readFileSync(`/proc/${children()[0]?.pid}/${name}`, 'utf8');

    it('has the highest score', async () => {
      const running = run('sleep', 'query', 500);
      await new Promise((done) => setTimeout(done, 50));
      expect(of('oom_score_adj').trim()).toBe('1000');
      await running;
    });

    it.each(['growList', 'growBuffers'] as const)('stays under 800 MB: %s', async (name) => {
      let peak = 0;
      const measure = setInterval(() => {
        try {
          peak = Math.max(peak, Number(/VmHWM:\s+(\d+)/.exec(of('status'))?.[1] ?? 0) / 1024);
        } catch {
          // It has just ended.
        }
      }, 5);
      await expect(run(name, 'query', null)).rejects.toMatchObject(tooMuchMemory);
      clearInterval(measure);
      expect(peak).toBeGreaterThan(MEMORY_LIMIT_MB / 2);
      expect(peak).toBeLessThan(800);
      expect(await run('echo', 'query', 'next')).toBe('next');
    });
  });
});

/** Runs `script` in a process group of its own, so that a signal gone astray never reaches the test runner. */
function inOwnGroup(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const command = `ulimit -n 64; exec "$0" -e "$1"`;
    const child = execFile(
      '/bin/sh',
      ['-c', command, process.execPath, script],
      { env: { ...process.env, NODE_OPTIONS: '' }, detached: true } as object,
      (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)),
    );
    child.stdin?.end();
  });
}

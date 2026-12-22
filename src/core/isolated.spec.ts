import childProcess, { type ChildProcess } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';

import { runInPlainNode } from '../testing/plain-node';
import {
  COMPUTE_LIMIT_MS,
  isolated,
  JobFailure,
  MEMORY_LIMIT_MB,
  PROCESSES,
  SHARED_MEMORY_LIMIT_MB,
  WAIT_LIMIT_MS,
} from './isolated';

const job = { what: 'query' };
const endless = (): never => {
  for (;;);
};
const oneLargeValue = (): never => {
  let list = [1, 2, 3];
  for (;;) list = list.concat(list);
};
const tooMuchMemory = {
  code: 'invalid_input',
  retryable: false,
  message: 'This query needs too much memory. Make it simpler, or give it less data.',
};
const alive = ({ pid }: ChildProcess): boolean => {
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
    expect(children().filter(alive)).toEqual([]);
  });

  it('gives back what the job returns, a copy of its input in between', async () => {
    const input = {
      text: 'é😀\ud800',
      at: new Date(0),
      missing: undefined,
      pattern: /b+/gi,
      bytes: Buffer.from('hi'),
    };
    const out = await isolated(
      job,
      ({ text, at, missing, pattern, bytes }: typeof input) => ({
        text,
        at,
        missing: missing === undefined,
        found: 'aBb'.match(pattern),
        bytes: Buffer.isBuffer(bytes),
      }),
      input,
    );
    expect(out).toEqual({
      text: input.text,
      at: '1970-01-01T00:00:00.000Z',
      missing: true,
      found: ['Bb'],
      bytes: true,
    });
    expect(await isolated(job, () => undefined, null)).toBeUndefined();
  });

  it("reports the job's own error with its message", async () => {
    const failing = isolated(
      job,
      () => {
        throw new Error('mine');
      },
      null,
    );
    await expect(failing).rejects.toEqual(new JobFailure('mine'));
  });

  it('starts without a shell, an environment, or the input among its arguments', async () => {
    await isolated(job, (text: string) => text.length, 'private words');
    const [command, args, options] = spawn.mock.calls[0] as unknown as [string, string[], object];
    expect(command).toBe(process.execPath);
    expect(args.join(' ')).not.toContain('private words');
    expect(options).toEqual({ env: { TZ: process.env.TZ }, stdio: ['pipe', 'pipe', 'ignore'] });
  });

  it('reads a time without a zone as this process does', async () => {
    const before = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    try {
      expect(await isolated(job, (at: string) => Date.parse(at), '2026-01-01T10:00:00')).toBe(1767258000000);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('may read no file and start no process', async () => {
    const tried = await isolated(
      job,
      (_: null, load) =>
        [
          () => (load('node:fs') as typeof import('node:fs')).readFileSync('/etc/hosts'),
          () => (load('node:child_process') as typeof import('node:child_process')).spawnSync('ls'),
        ].map((attempt) => {
          try {
            attempt();
            return 'allowed';
          } catch (err) {
            return (err as NodeJS.ErrnoException).code;
          }
        }),
      null,
    );
    expect(tried).toEqual(['ERR_ACCESS_DENIED', 'ERR_ACCESS_DENIED']);
  });

  it('ends a job past its time, and then takes the next in line', async () => {
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 50);
    const slow = Array.from({ length: PROCESSES }, () =>
      isolated(job, endless, null).catch((err: unknown) => err),
    );
    const next = isolated(job, () => 'mine', null);
    const started = Date.now();
    for (const err of await Promise.all(slow)) {
      expect(err).toMatchObject({
        code: 'invalid_input',
        retryable: false,
        message: 'This query took too long. Make it simpler, or give it less data.',
      });
    }
    clearInterval(clock);
    expect(Date.now() - started).toBeGreaterThanOrEqual(COMPUTE_LIMIT_MS);
    expect(ticks).toBeGreaterThan(COMPUTE_LIMIT_MS / 50 / 2);
    expect(await next).toBe('mine');
  });

  it.each([
    [
      'many small values',
      (): unknown => {
        const kept: unknown[] = [];
        for (;;) kept.push({ a: [kept.length] });
      },
    ],
    ['one large value', oneLargeValue],
  ])('ends a job out of memory with %s', async (_label, body) => {
    await expect(isolated(job, body, null)).rejects.toMatchObject(tooMuchMemory);
  });

  it('refuses a result over the limit, and one that never stops coming', async () => {
    const tooLarge = {
      code: 'invalid_input',
      message: 'This query gives more than 16 MB. Make it return less, or give it less data.',
    };
    await expect(isolated(job, () => 'é'.repeat(9 * 1024 * 1024), null)).rejects.toMatchObject(tooLarge);
    const pouring = isolated(
      job,
      async () => {
        for (;;) await new Promise((done) => process.stdout.write('v'.repeat(1024 * 1024), done));
      },
      null,
    );
    await expect(pouring).rejects.toMatchObject(tooLarge);
  });

  it('refuses input that has no copy', async () => {
    await expect(isolated(job, () => 1, { run: (): number => 1 })).rejects.toMatchObject({
      code: 'invalid_input',
      message: "This query was given data it can't read. Give it text, numbers, lists and objects.",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('says so when no process can start, and lets the next job run', async () => {
    const real = process.execPath;
    process.execPath = '/nowhere/node';
    try {
      for (let i = 0; i <= PROCESSES; i += 1) {
        await expect(isolated(job, () => 1, null)).rejects.toMatchObject({
          message: 'This step runs in a process of its own, and this server could not start one (ENOENT).',
        });
      }
    } finally {
      process.execPath = real;
    }
    expect(await isolated(job, () => 1, null)).toBe(1);
  });

  it('gives up a wait that lasts too long', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const slow = Array.from({ length: PROCESSES }, () =>
      isolated(job, () => new Promise((done) => setTimeout(done, 300)), null),
    );
    const waiting = isolated(job, () => 1, null).catch((err: unknown) => err);
    jest.advanceTimersByTime(WAIT_LIMIT_MS);
    expect(await waiting).toMatchObject({
      message: 'Too many steps like this one are running. Try again in a moment.',
      retryable: true,
    });
    await Promise.all(slow);
  });

  it('ends a job whose parent has gone', async () => {
    const pid = await runInPlainNode(`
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
      require(${JSON.stringify(require.resolve('./isolated.ts'))}).isolated({ what: 'query' }, () => { for (;;); }, null);
    `);
    const child = { pid: Number(pid) } as ChildProcess;
    expect(alive(child)).toBe(true);
    await new Promise((done) => setTimeout(done, 1_000));
    expect(alive(child)).toBe(false);
  });

  describe('watching real memory', () => {
    const { platform } = process;
    const write = jest.spyOn(fs, 'writeFileSync');
    const read = jest.spyOn(fs, 'readFileSync');
    const holding = (...mb: number[]): void => {
      read.mockImplementation((file) => {
        const index = children().findIndex(({ pid }) => file === `/proc/${pid}/status`);
        return `VmHWM:\t 9 kB\nVmRSS:\t ${(mb[index] ?? 0) * 1024} kB\n`;
      });
    };
    const soon = (): Promise<string> => new Promise((done) => setTimeout(() => done('done'), 300));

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
      await expect(isolated(job, endless, null)).rejects.toMatchObject(tooMuchMemory);
      expect(write).toHaveBeenCalledWith(`/proc/${children()[0]?.pid}/oom_score_adj`, '1000');
    });

    it.each([
      ['first', [330, 311], ['rejected', 'fulfilled']],
      ['second', [311, 330], ['fulfilled', 'rejected']],
      ['neither', [330, 310], ['fulfilled', 'fulfilled']],
    ])('ends the larger of two above the limit they share: %s', async (_label, mb, expected) => {
      expect(SHARED_MEMORY_LIMIT_MB).toBe(640);
      holding(...mb);
      const settled = await Promise.allSettled([isolated(job, soon, null), isolated(job, soon, null)]);
      expect(settled.map(({ status }) => status)).toEqual(expected);
      for (const one of settled) {
        if (one.status === 'rejected') expect(one.reason).toMatchObject(tooMuchMemory);
        else expect(one.value).toBe('done');
      }
    });
  });

  (process.platform === 'linux' ? describe : describe.skip)('on Linux', () => {
    const of = (file: string): string => readFileSync(`/proc/${children()[0]?.pid}/${file}`, 'utf8');

    it('has the highest score', async () => {
      const running = isolated(job, () => new Promise((done) => setTimeout(done, 500)), null);
      await new Promise(setImmediate);
      expect(of('oom_score_adj').trim()).toBe('1000');
      await running;
    });

    it.each([
      ['one large value', oneLargeValue],
      [
        'buffers, which no heap limit counts',
        (): unknown => {
          const kept: Buffer[] = [];
          for (;;) kept.push(Buffer.alloc(8 * 1024 * 1024, 1));
        },
      ],
    ])('stays under 800 MB with %s', async (_label, body) => {
      let peak = 0;
      const measure = setInterval(() => {
        try {
          peak = Math.max(peak, Number(/VmHWM:\s+(\d+)/.exec(of('status'))?.[1] ?? 0) / 1024);
        } catch {
          // It has just ended.
        }
      }, 5);
      await expect(isolated(job, body, null)).rejects.toMatchObject(tooMuchMemory);
      clearInterval(measure);
      expect(peak).toBeGreaterThan(MEMORY_LIMIT_MB / 2);
      expect(peak).toBeLessThan(800);
      expect(await isolated(job, () => 'next', null)).toBe('next');
    });
  });
});

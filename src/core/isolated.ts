import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { serialize } from 'node:v8';

import { ActionError } from './errors';
import { answerLimitBytes, FILE_LIMIT_BYTES, refused, STEP_OUTPUT_ENV, tooLarge } from './limits';

/** Per kind of job: how long one may compute once its process is up, how many compute at once, and how long one may wait for its turn. */
export const LANES = {
  text: { limitMs: 5_000, places: 2, waitMs: 60_000 },
  file: { limitMs: 60_000, places: 1, waitMs: 120_000 },
} as const;

export type Lane = keyof typeof LANES;

/** The heap of one job's process. */
const HEAP_LIMIT_MB = 384;

/** The most real memory that process may take; Node's heap limit leaves out buffers and gives way to one large value. */
export const MEMORY_LIMIT_MB = 512;

/** The most real memory all jobs may take together; above it the largest ends. */
export const SHARED_MEMORY_LIMIT_MB = 640;

const START_LIMIT_MS = 30_000;
const WATCH_EVERY_MS = 10;
/** The process looks at its own memory more often: its parent may be busy. */
const WATCH_ITSELF_EVERY_MS = 2;

type Child = ChildProcessByStdio<Writable, Readable, null>;
/** What a process says, one letter each: it is up, then a value as JSON, bytes, an error's message, or a value over the limit. */
type Kind = 'v' | 'b' | 'e' | 'l';
interface Answer {
  kind: Kind;
  body: Buffer;
}
interface Job {
  what: string;
  lane: Lane;
  file: string;
  name: string;
}

// Nobody is left to end a process whose parent died, so it ends itself, as it does over its memory.
const watchdog = (limitMs: number): string => `
const started = Date.now();
setInterval(() => {
  if (process.memoryUsage.rss() > ${MEMORY_LIMIT_MB * 1024 * 1024} || process.ppid !== ${process.pid} || Date.now() - started > ${2 * limitMs + START_LIMIT_MS}) process.kill(process.pid, 'SIGKILL');
}, ${WATCH_ITSELF_EVERY_MS});`;

const program = ({ file, name, lane }: Job): string => `
const { Worker } = require('node:worker_threads');
new Worker(${JSON.stringify(watchdog(LANES[lane].limitMs))}, { eval: true }).unref();
// What a library logs must not mix with what this says.
globalThis.console = new console.Console(process.stderr);
const say = (part) => new Promise((done) => process.stdout.write(part, done));
(async () => {
  const run = require(${JSON.stringify(file)})[${JSON.stringify(name)}];
  await say('u');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const result = await run(require('node:v8').deserialize(Buffer.concat(chunks)));
    const bytes = result instanceof Uint8Array;
    const body = bytes ? result : Buffer.from(JSON.stringify(result) ?? '');
    if (body.byteLength > (bytes ? ${FILE_LIMIT_BYTES} : ${answerLimitBytes()})) await say(bytes ? 'lb' : 'lv');
    else {
      await say(bytes ? 'b' : 'v');
      await say(body);
    }
  } catch (err) {
    const tooLong = err instanceof RangeError && err.message === 'Invalid string length';
    await say(tooLong ? 'lv' : 'e' + String(err?.message ?? err));
  }
  process.exit();
})();`;

const outOfMemory = (what: string): ActionError =>
  refused(`This ${what} needs too much memory. Make it simpler, or give it less data.`);

const stopped = (what: string, how: string): ActionError =>
  refused(`This ${what} stopped before it finished (${how}). Make it simpler, or give it less data.`);

const unavailable = (message: string, cause?: unknown): ActionError =>
  new ActionError({ message, status: 503, cause });

const notStarted = (err: unknown): ActionError =>
  unavailable(
    `This step runs in a process of its own, and this server could not start one (${(err as NodeJS.ErrnoException).code ?? 'unknown reason'}).`,
    err,
  );

class Slots {
  private waiting: (() => void)[] = [];

  constructor(
    private free: number,
    private readonly waitMs: number,
  ) {}

  async hold<T>(work: () => Promise<T>): Promise<T> {
    await this.take();
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    }
  }

  private take(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const start = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((other) => other !== start);
        reject(unavailable('Too many steps like this one are running. Try again in a moment.'));
      }, this.waitMs);
      this.waiting.push(start);
    });
  }
}

const slots: Record<Lane, Slots> = {
  text: new Slots(LANES.text.places, LANES.text.waitMs),
  file: new Slots(LANES.file.places, LANES.file.waitMs),
};

type Work<M> = { [K in keyof M]: M[K] extends (input: never) => unknown ? K : never }[keyof M] & string;
type Input<F> = F extends (input: infer I) => unknown ? I : never;
type Output<F> = F extends (input: never) => infer O ? Awaited<O> : never;

/**
 * Runs the functions a `*.work.ts` module exports, each call in a process of its own that ends when it passes its time or memory.
 * A result travels as JSON, or as raw bytes when it is a Uint8Array. `what` is the person's input as the messages name it.
 */
export function isolated<M>(file: string, lane: Lane = 'text') {
  return <K extends Work<M>>(name: K, what: string, input: Input<M[K]>): Promise<Output<M[K]>> =>
    slots[lane].hold(async () => {
      const job: Job = { what, lane, file, name };
      const copy = copyOf(what, input);
      const { kind, body } = await answerOf(await start(job), job, copy);
      if (kind === 'b') return body as Output<M[K]>;
      const text = body.toString('utf8');
      if (kind === 'e') throw refused(text);
      if (kind === 'l') throw tooLarge(what, text === 'b' ? FILE_LIMIT_BYTES : answerLimitBytes());
      return valueOf(text, what) as Output<M[K]>;
    });
}

function valueOf(text: string, what: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw stopped(what, 'its answer is incomplete');
  }
}

function copyOf(what: string, input: unknown): Buffer {
  try {
    return serialize(input);
  } catch (err) {
    throw refused(
      `This ${what} was given data it can't read. Give it text, numbers, lists and objects.`,
      err,
    );
  }
}

const HEAP = [`--max-old-space-size=${HEAP_LIMIT_MB}`, '--max-semi-space-size=4'];

// The person's data goes over a pipe: arguments show in the system's process list.
async function start(job: Job): Promise<Child> {
  const args = [...HEAP, ...permissions(job.file), '-e', program(job)];
  const { TZ, [STEP_OUTPUT_ENV]: stepOutput } = process.env;
  let child: Child;
  try {
    child = spawn(process.execPath, args, {
      env: { TZ, [STEP_OUTPUT_ENV]: stepOutput },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    throw notStarted(err);
  }
  // Without a process the child has no streams, and a signal to it would reach this process's whole group.
  if (child.pid === undefined) throw notStarted(await new Promise((resolve) => child.once('error', resolve)));
  killFirst(child.pid);
  return child;
}

// Looked up as this loads: a server short of file handles could not do it later.
const LIBRARY = require.resolve('jsonata');

/** The process may read this package and the packages it uses, and nothing else. */
function permissions(file: string): string[] {
  if (!process.allowedNodeEnvironmentFlags.has('--permission')) return [];
  const readable = new Set([file, LIBRARY].map(packagesOf));
  return ['--permission', '--allow-worker', ...[...readable].map((folder) => `--allow-fs-read=${folder}`)];
}

function packagesOf(file: string): string {
  const folder = `${sep}node_modules${sep}`;
  const at = file.indexOf(folder);
  return at < 0 ? dirname(dirname(__dirname)) + sep : file.slice(0, at + folder.length);
}

// Linux, short of memory, ends the process with the highest score.
function killFirst(pid: number): void {
  if (process.platform !== 'linux') return;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, '1000');
  } catch {
    // Its own limits still hold.
  }
}

interface Watched {
  mb: number;
  end: () => void;
}
const watched = new Set<Watched>();

// Only Linux tells a parent what its child holds; elsewhere the process watches itself alone.
function watchMemory(pid: number | undefined, end: () => void): () => void {
  if (process.platform !== 'linux' || pid === undefined) return () => undefined;
  const job: Watched = { mb: 0, end };
  watched.add(job);
  const timer = setInterval(() => {
    job.mb = residentMb(pid);
    if (job.mb > MEMORY_LIMIT_MB) end();
    else if (sum([...watched]) > SHARED_MEMORY_LIMIT_MB) largest([...watched]).end();
  }, WATCH_EVERY_MS);
  return () => {
    clearInterval(timer);
    watched.delete(job);
  };
}

const sum = (jobs: Watched[]): number => jobs.reduce((total, { mb }) => total + mb, 0);
const largest = (jobs: Watched[]): Watched => jobs.reduce((most, job) => (job.mb > most.mb ? job : most));

function residentMb(pid: number): number {
  try {
    return Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'latin1'))?.[1] ?? 0) / 1024;
  } catch {
    return 0; // It has just ended.
  }
}

async function answerOf(child: Child, { what, lane }: Job, input: Buffer): Promise<Answer> {
  // Bytes and text share the pipe, so while it reads the larger of the two limits holds.
  const limit = Math.max(FILE_LIMIT_BYTES, answerLimitBytes());
  let timer: NodeJS.Timeout | undefined;
  let stopWatching = (): void => undefined;
  const gone = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.on('error', () => resolve());
  });
  const expireAfter = (ms: number, expire: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(expire, ms);
  };
  try {
    return await new Promise<Answer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stopWatching = watchMemory(child.pid, () => reject(outOfMemory(what)));
      expireAfter(START_LIMIT_MS, () => reject(notStarted({ code: 'no answer' })));
      child.stdout.on('data', (chunk: Buffer) => {
        if (bytes === 0) {
          expireAfter(LANES[lane].limitMs, () =>
            reject(refused(`This ${what} took too long. Make it simpler, or give it less data.`)),
          );
        }
        bytes += chunk.length;
        chunks.push(chunk);
        if (bytes > limit + 2) reject(tooLarge(what, limit));
      });
      child.once('close', (code, signal) => {
        const said = Buffer.concat(chunks);
        const kind = said.toString('latin1', 1, 2);
        if (code === 0 && /^[vbel]$/.test(kind)) {
          resolve({ kind: kind as Kind, body: said.subarray(2) });
          return;
        }
        // Out of memory, Node aborts and Linux kills.
        if (signal === 'SIGABRT' || signal === 'SIGKILL') reject(outOfMemory(what));
        else if (bytes > 0) reject(stopped(what, signal ?? `exit code ${code}`));
        else reject(notStarted({ code: signal ?? `exit code ${code}` }));
      });
      child.on('error', (err) => reject(notStarted(err)));
      // A process that ended before it read everything is told by its close.
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
  } finally {
    clearTimeout(timer);
    stopWatching();
    child.kill('SIGKILL');
    await gone;
  }
}

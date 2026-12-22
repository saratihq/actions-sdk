import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { serialize } from 'node:v8';

import { ActionError } from './errors';

/** How long one job may compute, counted from when its process is up. */
export const COMPUTE_LIMIT_MS = 5_000;

/** How many jobs compute at once; the rest wait, first come first served. */
export const PROCESSES = 2;

/** How long a job may wait for its turn. */
export const WAIT_LIMIT_MS = 60_000;

/** The heap of one job's process. */
const HEAP_LIMIT_MB = 384;

/** The most real memory that process may take; Node's heap limit leaves out buffers and gives way to one large value. */
export const MEMORY_LIMIT_MB = 512;

/** The most real memory all jobs may take together; above it the largest ends. */
export const SHARED_MEMORY_LIMIT_MB = 640;

/** The most a job may answer with, as JSON. */
export const RESULT_LIMIT_BYTES = 16 * 1024 * 1024;

const START_LIMIT_MS = 30_000;
const WATCH_EVERY_MS = 10;

/** An error the job itself threw, with its message. */
export class JobFailure extends Error {}

type Child = ChildProcessByStdio<Writable, Readable, null>;
/** What a process says, one letter each: it is up, then a value as JSON, an error's message, or a value over the limit. */
type Answer = { kind: 'v' | 'e' | 'l'; text: string };

// Nobody is left to end a process whose parent died, so it ends itself.
const watchdog = `
const started = Date.now();
setInterval(() => {
  if (process.ppid !== ${process.pid} || Date.now() - started > ${2 * COMPUTE_LIMIT_MS + START_LIMIT_MS}) process.kill(process.pid, 'SIGKILL');
}, 250);`;

const program = (body: string): string => `
const { Worker } = require('node:worker_threads');
new Worker(${JSON.stringify(watchdog)}, { eval: true }).unref();
const body = ${body};
const say = (text) => new Promise((done) => process.stdout.write(text, done));
(async () => {
  await say('u');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const json = JSON.stringify(await body(require('node:v8').deserialize(Buffer.concat(chunks)), require)) ?? '';
    await say(Buffer.byteLength(json) > ${RESULT_LIMIT_BYTES} ? 'l' : 'v' + json);
  } catch (err) {
    await say('e' + String(err?.message ?? err));
  }
  process.exit();
})();`;

const refused = (message: string, cause?: unknown): ActionError =>
  new ActionError({ code: 'invalid_input', message, retryable: false, cause });

const outOfMemory = (what: string): ActionError =>
  refused(`This ${what} needs too much memory. Make it simpler, or give it less data.`);

const unavailable = (message: string, cause?: unknown): ActionError =>
  new ActionError({ message, status: 503, cause });

class Slots {
  private free = PROCESSES;
  private waiting: (() => void)[] = [];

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
      }, WAIT_LIMIT_MS);
      this.waiting.push(start);
    });
  }
}

const slots = new Slots();

export interface IsolatedOptions {
  /** The person's work as the messages name it: "pattern", "query". */
  what: string;
  /** The resolved file of a package `body` loads; its `node_modules` is all the process may read. */
  library?: string;
}

/**
 * Runs `body` in a process of its own, ended when it passes its time or memory.
 * `body` is sent as source, so it may use only its two arguments, a copy of `input` and `require`. Its result comes back as JSON.
 */
export function isolated<TInput, TResult>(
  { what, library }: IsolatedOptions,
  body: (input: TInput, load: NodeJS.Require) => TResult | Promise<TResult>,
  input: TInput,
): Promise<TResult | undefined> {
  return slots.hold(async () => {
    const sent = copyOf(what, input);
    const answer = await answerOf(start(program(body.toString()), library), what, sent);
    if (answer.kind === 'e') throw new JobFailure(answer.text);
    if (answer.kind === 'l') throw tooLarge(what);
    return answer.text === '' ? undefined : (JSON.parse(answer.text) as TResult);
  });
}

const tooLarge = (what: string): ActionError =>
  refused(
    `This ${what} gives more than ${RESULT_LIMIT_BYTES / 1024 / 1024} MB. Make it return less, or give it less data.`,
  );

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
function start(source: string, library: string | undefined): Child {
  const args = [...HEAP, ...permissions(library), '-e', source];
  try {
    const child = spawn(process.execPath, args, {
      env: { TZ: process.env.TZ },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (child.pid !== undefined) killFirst(child.pid);
    return child;
  } catch (err) {
    throw notStarted(err);
  }
}

const notStarted = (err: unknown): ActionError =>
  unavailable(
    `This step runs in a process of its own, and this server could not start one (${(err as NodeJS.ErrnoException).code ?? 'unknown reason'}).`,
    err,
  );

function permissions(library: string | undefined): string[] {
  if (!process.allowedNodeEnvironmentFlags.has('--permission')) return [];
  const modules = library && /^.*?[\\/]node_modules[\\/]/.exec(library)?.[0];
  return ['--permission', '--allow-worker', ...(modules ? [`--allow-fs-read=${modules}`] : [])];
}

// Where memory runs out, Linux ends the process with the highest score.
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

// Only Linux tells a parent what its child holds; elsewhere the heap limit stands alone.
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

async function answerOf(child: Child, what: string, input: Buffer): Promise<Answer> {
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
          expireAfter(COMPUTE_LIMIT_MS, () =>
            reject(refused(`This ${what} took too long. Make it simpler, or give it less data.`)),
          );
        }
        bytes += chunk.length;
        chunks.push(chunk);
        if (bytes > RESULT_LIMIT_BYTES + 2) reject(tooLarge(what));
      });
      child.once('close', (code, signal) => {
        const said = Buffer.concat(chunks).toString('utf8');
        const kind = said[1];
        if (code === 0 && (kind === 'v' || kind === 'e' || kind === 'l')) {
          resolve({ kind, text: said.slice(2) });
          return;
        }
        // Out of memory, Node aborts and Linux kills.
        const memory = signal === 'SIGABRT' || signal === 'SIGKILL';
        reject(
          memory
            ? outOfMemory(what)
            : unavailable(`This ${what} stopped before it finished (${signal ?? `exit code ${code}`}).`),
        );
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

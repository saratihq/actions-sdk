/** Jobs for the specs of `core/isolated`. */
const grow = (make) => {
  const kept = [];
  for (;;) kept.push(make());
};

module.exports = {
  echo: (value) => value,
  nothing: () => undefined,
  endless: () => {
    for (;;);
  },
  pid: () => process.pid,
  fail: (message) => {
    throw new Error(message);
  },
  exit: (code) => process.exit(code),
  signal: (name) => {
    process.kill(process.pid, name);
    return new Promise(() => setInterval(() => undefined, 1_000));
  },
  chatty: () => {
    console.log('v"a library talks"');
    return 'mine';
  },
  half: () => {
    process.stdout.write('v{"a":');
    process.exit(0);
  },
  text: (length) => 'x'.repeat(length),
  bytes: (length) => Buffer.alloc(length, 7),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms, process.pid)),
  growList: () => {
    let list = [{}];
    for (;;) list = list.concat(list);
  },
  growBuffers: () => grow(() => Buffer.alloc(8 * 1024 * 1024, 1)),
  hold: ({ mb, ms }) => {
    const kept = Buffer.alloc(mb * 1024 * 1024, 1);
    return new Promise((done) => setTimeout(() => done(kept.length), ms));
  },
  reach: async (what) => {
    try {
      if (what === 'write') require('node:fs').writeFileSync(`${__dirname}/written`, '');
      if (what === 'read') require('node:fs').readFileSync('/etc/hosts');
      if (what === 'spawn') require('node:child_process').spawnSync('true');
      return 'reached';
    } catch (err) {
      return err.code;
    }
  },
  surroundings: () => ({ env: process.env, zone: new Date(0).getTimezoneOffset(), args: process.argv }),
};

/** Builds the package before the tests: steps run their work modules in a process of its own, from the files that ship. */
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

const root = join(__dirname, '..');

module.exports = () => {
  // Not incremental: its cache outlives a deleted dist, and then nothing is built.
  const tsc = [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--incremental', 'false'];
  execFileSync(process.execPath, tsc, {
    cwd: root,
    stdio: 'inherit',
  });
};

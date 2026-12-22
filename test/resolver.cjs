/** Sends a `*.work` module to its built file, since a plain Node process cannot load a TypeScript one. */
const { join, relative } = require('node:path');

const src = join(__dirname, '../src');
const dist = join(__dirname, '../dist');

module.exports = (request, options) =>
  request.endsWith('.work')
    ? join(dist, relative(src, options.basedir), `${request}.js`)
    : options.defaultResolver(request, options);

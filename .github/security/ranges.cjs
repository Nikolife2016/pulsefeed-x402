const fs = require('node:fs');
const path = require('node:path');
const npm = fs.realpathSync(process.argv[2]);
const semver = require(path.resolve(path.dirname(npm), '../node_modules/semver'));
const queries = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(queries.map(([version, range]) => {
  if (!semver.valid(version) || !semver.validRange(range)) throw new Error('Invalid exact version or advisory range');
  return semver.satisfies(version, range, {includePrerelease: true});
})));

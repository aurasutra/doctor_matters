// Metro watches the whole project root. Three things in there are pure noise,
// and each one costs a full bundle rebuild:
//
//   .kilo/worktrees/<name>/  This checkout has git worktrees nested INSIDE the
//                            project root, and each is a complete second copy of
//                            src/, assets/ and package.json. An edit anywhere in
//                            one of them changed the file map and reloaded the
//                            app even though nothing it imports had changed.
//   .git/                    Objects and FETCH_HEAD churn constantly.
//   .expo/                   Dev-server state. start.log alone reached 17.8 MB
//                            over ~100 restarts because it is never truncated.
//
// The block list is appended to Expo's defaults rather than replacing them, so
// .expo/types (typed routes) and android/app/build stay excluded as before.
//
// maxWorkers is capped because the default of 10 per server is per-process: with
// both apps plus two Next.js dev servers running, 20 Metro workers pushed the
// machine to 1.6 GB free of 15.7 GB and bundles stalled mid-transform with no
// bundling:done ever emitted. Fewer workers trades a little bundle time for a
// dev server that actually finishes.

const { getDefaultConfig } = require('expo/metro-config');
const fs = require('fs');
const path = require('path');

const projectRoot = __dirname;

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(projectRoot);

const workspaceRoot = path.resolve(projectRoot, '..');
const sharedRoot = path.resolve(projectRoot, 'packages', 'shared');
config.projectRoot = projectRoot;
config.serverRoot = projectRoot;
config.watchFolders = [
  projectRoot,
  sharedRoot,
  path.resolve(workspaceRoot, 'node_modules'),
];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

config.resolver.extraNodeModules = {
  '@aurasutra/doctor-shared': sharedRoot,
};

const prevResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  try {
    return prevResolveRequest
      ? prevResolveRequest(context, moduleName, platform)
      : context.resolveRequest(context, moduleName, platform);
  } catch (err) {
    // Some packages (e.g. react-native-screens, react-native-gesture-handler) set
    // "react-native": "src/..." in package.json without shipping src/ in the tarball.
    // When Metro fails to resolve that missing entry, fall back to module/main.
    if (
      err &&
      typeof err.message === 'string' &&
      err.message.includes('specifies a `main` module field that could not be resolved') &&
      !moduleName.startsWith('.') &&
      !moduleName.startsWith('/')
    ) {
      try {
        const pkgJsonPath = require.resolve(`${moduleName}/package.json`, {
          paths: [path.dirname(context.originModulePath), projectRoot, workspaceRoot],
        });
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        const fallbackRel = pkg.main || pkg.module;
        if (fallbackRel) {
          const fallbackAbs = path.resolve(path.dirname(pkgJsonPath), fallbackRel);
          const candidates = [fallbackAbs, `${fallbackAbs}.js`, path.join(fallbackAbs, 'index.js')];
          const hit = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
          if (hit) {
            return { type: 'sourceFile', filePath: hit };
          }
        }
      } catch {
        // fall through and rethrow original error
      }
    }
    throw err;
  }
};

// Metro matches these against the project-root-relative path, so a pattern that
// requires a leading separator would miss .git at the root. Match either.
const neverWatched = [
  /(^|[/\\])\.kilo([/\\]|$)/,
  /(^|[/\\])\.git([/\\]|$)/,
  /(^|[/\\])\.expo([/\\]|$)/,
];

config.resolver.blockList = [
  ...(Array.isArray(config.resolver.blockList) ? config.resolver.blockList : []),
  ...neverWatched,
];

config.maxWorkers = 4;

module.exports = config;

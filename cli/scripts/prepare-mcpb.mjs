import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDist = path.join(cliRoot, 'dist');
const extensionSource = path.join(cliRoot, 'mcpb');
const output = path.join(sourceDist, 'mcpb');
const requireFromCli = createRequire(path.join(cliRoot, 'package.json'));
const packageJson = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8'));

if (!fs.existsSync(path.join(sourceDist, 'index.js'))) {
  throw new Error('CLI build is missing. Run npm run build -w freellmapi first.');
}

fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(path.join(output, 'server'), { recursive: true });
fs.copyFileSync(path.join(extensionSource, 'manifest.json'), path.join(output, 'manifest.json'));
fs.copyFileSync(path.join(extensionSource, 'server', 'index.js'), path.join(output, 'server', 'index.js'));
fs.writeFileSync(path.join(output, 'server', 'package.json'), '{"type":"module"}\n');
fs.cpSync(sourceDist, path.join(output, 'server', 'dist'), { recursive: true });

const copiedPackages = new Set();
function resolvePackage(name, fromDirectory) {
  let directory = path.dirname(requireFromCli.resolve(name, { paths: [fromDirectory] }));
  while (directory !== path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === name) return directory;
    directory = path.dirname(directory);
  }
  throw new Error(`Could not locate installed package ${name}.`);
}

function copyDependency(name, fromDirectory) {
  if (copiedPackages.has(name)) return;
  const source = resolvePackage(name, fromDirectory);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const destination = path.join(output, 'server', 'node_modules', ...name.split('/'));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, dereference: true });
  copiedPackages.add(name);
  for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    copyDependency(dependency, source);
  }
}

for (const dependency of Object.keys(packageJson.dependencies ?? {})) {
  copyDependency(dependency, cliRoot);
}

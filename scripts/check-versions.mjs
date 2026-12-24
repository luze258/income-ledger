import { readFile } from 'node:fs/promises';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const lockJson = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url)));
const cargoToml = await readFile(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8');
const tauriConfig = JSON.parse(
  await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url)),
);
const cargoLock = await readFile(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
if (
  !cargoLock
    .replaceAll('\r\n', '\n')
    .includes(`name = "income_ledger"\nversion = "${packageJson.version}"`)
)
  throw new Error('Cargo.lock 应用版本不一致');
const cargoVersion = cargoToml.match(/^version = "([^"]+)"/m)?.[1];

if (!cargoVersion) throw new Error('无法读取 src-tauri/Cargo.toml 中的版本号。');
if (packageJson.version !== cargoVersion) {
  throw new Error(
    `版本不一致：package.json 为 ${packageJson.version}，Cargo.toml 为 ${cargoVersion}。`,
  );
}
if (lockJson.version !== packageJson.version) {
  throw new Error(
    `版本不一致：package.json 为 ${packageJson.version}，package-lock.json 为 ${lockJson.version}。`,
  );
}
if (lockJson.packages?.['']?.version !== packageJson.version) {
  throw new Error(
    `版本不一致：package.json 为 ${packageJson.version}，package-lock.json 根包版本不匹配。`,
  );
}
if (tauriConfig.version !== '../package.json') {
  throw new Error('tauri.conf.json 必须通过 ../package.json 读取发布版本。');
}

console.log(`版本一致：v${packageJson.version}`);

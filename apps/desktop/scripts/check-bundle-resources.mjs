#!/usr/bin/env node
/**
 * **打包产物的插件资源完整性检查**（2026-12-13）。
 *
 * 起因：full SKU 构建成功、`.app` 也能启动，但 `Contents/Resources/resources/pi-plugins/
 * pi-todo/src/*.ts` 整组缺失 —— `install()` 只拷了插件顶层文件。构建机上跑那个 `.app`
 * 仍然正常（`pi/resources.rs` 的第三候选正好命中源码树），换台机器才炸。
 *
 * 这个脚本不看 `tauri.conf.json` 的字符串（那条静态闸门已经证明过**不够**），而是直接
 * 比对**已经打出来的包**：源码树 `src-tauri/resources/pi-plugins` 里的每个文件，都必须在
 * 目标 Resources 里存在且字节数一致。默认找 macOS 的 debug App；其他平台/CI 用
 * `--resources <dir>` 指向 `.../Resources/resources`。
 *
 * 用法：
 *   pnpm --filter @piggy/desktop bundle:check
 *   node scripts/check-bundle-resources.mjs --resources "/path/to/Resources/resources"
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TAURI = join(HERE, '..', 'src-tauri');
const SOURCE = join(TAURI, 'resources', 'pi-plugins');

/** 解析 `--resources <dir>`（或第一个位置参数）。 */
function targetFromArgv(argv) {
  const i = argv.indexOf('--resources');
  if (i >= 0) return argv[i + 1] ?? '';
  return argv[0] && !argv[0].startsWith('-') ? argv[0] : '';
}

const DEFAULT_TARGET = join(
  TAURI,
  'target',
  'debug',
  'bundle',
  'macos',
  'Piggy.app',
  'Contents',
  'Resources',
  'resources',
);
const targetRoot = resolve(targetFromArgv(process.argv.slice(2)) || DEFAULT_TARGET);
const targetPlugins = join(targetRoot, 'pi-plugins');
const sourcePlugins = SOURCE;

/** 递归列出文件（相对路径，统一 `/`）。 */
function listFiles(root, dir = root) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === '.DS_Store') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(root, full));
    else out.push(relative(root, full).split('\\').join('/'));
  }
  return out;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

if (!existsSync(sourcePlugins)) {
  console.error(`✗ 源码插件目录不存在：${sourcePlugins}`);
  process.exit(1);
}
if (!existsSync(targetPlugins)) {
  console.error(`✗ 目标包里没有 pi-plugins：${targetPlugins}`);
  console.error('  先构建一个 SKU：pnpm --filter @piggy/desktop exec tauri build --debug --bundles app');
  console.error('  或传 --resources <Resources/resources 目录>');
  process.exit(1);
}

const missing = [];
const changed = [];
for (const rel of listFiles(sourcePlugins)) {
  const src = join(sourcePlugins, rel);
  const dst = join(targetPlugins, rel);
  if (!existsSync(dst)) {
    missing.push(rel);
    continue;
  }
  if (sha256(src) !== sha256(dst)) changed.push(rel);
}

/* 目录本身也要能被 pi 当扩展加载：每个清单的 entry 必须在包里。 */
const broken = [];
for (const name of readdirSync(targetPlugins).sort()) {
  if (name === '.DS_Store') continue;
  const manifestPath = join(targetPlugins, name, 'piggy-plugin.json');
  if (!existsSync(manifestPath)) {
    broken.push(`${name}: 缺 piggy-plugin.json`);
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = typeof manifest.entry === 'string' ? manifest.entry : '';
  if (!entry || !existsSync(join(targetPlugins, name, entry))) {
    broken.push(`${name}: 入口 ${entry || '(空)'} 不存在`);
  }
}

if (missing.length || changed.length || broken.length) {
  console.error(`\n✗ 打包资源不完整（${targetPlugins}）：`);
  for (const rel of missing.slice(0, 40)) console.error(`  · 缺文件：pi-plugins/${rel}`);
  if (missing.length > 40) console.error(`  · …还有 ${missing.length - 40} 个缺失文件`);
  for (const rel of changed.slice(0, 20)) console.error(`  · 内容不一致：pi-plugins/${rel}`);
  for (const line of broken) console.error(`  · ${line}`);
  process.exit(1);
}

const count = listFiles(sourcePlugins).length;
console.log(`✓ bundle:check：${count} 个插件文件全部在 ${targetPlugins}`);

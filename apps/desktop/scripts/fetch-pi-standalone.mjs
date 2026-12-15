/**
 * 捆绑 pi standalone（docs/08 §7.1，M2 独立发布）。
 *
 * 从 pi GitHub Releases 下载对应平台资产的 **完整分发包**，校验 SHA256 后解包到
 * `src-tauri/resources/pi/`，供 `tauri.full.conf.json` 的 `bundle.resources` 随 full SKU 分发
 * （lite SKU 不执行本脚本）。
 *
 * ## 资产命名（实证，不是猜的）
 * pi 的 release 资产是 `pi-{os}-{arch}.{ext}`，os ∈ darwin|linux|windows：
 *   pi-darwin-arm64.tar.gz / pi-darwin-x64.tar.gz / pi-linux-arm64.tar.gz
 *   pi-linux-x64.tar.gz    / pi-windows-arm64.zip / pi-windows-x64.zip
 * 来源：`.github/workflows/build-binaries.yml` 的 `binary_assets` 数组。已用
 * `GET /repos/earendil-works/pi/releases/latest` 核对过实际资产清单。
 * 本脚本此前拼的是 `pi-standalone-{TRIPLE}.{EXT}`，**这个资产不存在**（永远 404），
 * 且 `process.platform` 在 Windows 上是 `win32` 而资产里写的是 `windows`——两个独立缺陷。
 *
 * ## 为什么不能只留二进制
 * pi 是 Bun 单文件可执行；资源按 `dirname(process.execPath)` 解析
 * （packages/coding-agent/src/config.ts:396-399 `if (isBunBinary) return dirname(process.execPath)`）。
 * 所以 `export-html/`（`pi_export_html` 用，core/export-html/index.ts:143 是无保护的 readFileSync）、
 * `theme/`、`package.json`（版本号）、`photon_rs_bg.wasm` 都必须跟二进制放在一起。
 * 只拷二进制会让"导出 HTML"在 full SKU 里直接抛异常。
 *
 * ## 用法
 *   node scripts/fetch-pi-standalone.mjs [--version 1.10.0] [--os darwin] [--arch arm64]
 * 环境变量：
 *   PI_STANDALONE_URL   资产直链模板（{VERSION}/{OS}/{ARCH}/{ASSET} 占位）
 *   PI_STANDALONE_FILE  本地已下载资产（跳过下载，仅校验+安装）——**自定义 pi 走这条**
 *   PI_SHA256           资产 sha256（不设则尝试从 release 的 SHA256SUMS 自动取）
 *   PI_SKIP_SHA256=1    显式跳过校验（仅本地调试；正式发布不要用）
 *   HTTP_PROXY / HTTPS_PROXY（大小写都认）  走 HTTP(S) 代理下载；`NO_PROXY` 例外清单照常生效
 *
 * 退出码：0 成功；非 0 失败。
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { connect as tlsConnect } from 'node:tls';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = join(HERE, '..');
const OUT_DIR = join(DESKTOP, 'src-tauri', 'resources', 'pi');

const REPO = 'earendil-works/pi';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

/** Node 的 platform 名 → pi 资产里的 os 名。`win32` → `windows` 是必须的映射。 */
const OS_NAME = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
if (!OS_NAME) {
  console.error(`[fetch-pi] 不支持的平台: ${process.platform}`);
  process.exit(1);
}

/* 默认版本 = **与 Piggy 一起验证过的那个 pi**（docs/08 §7.1 的成对锚定）。
   2026-12-15 从 1.5.0 升到 1.10.0（docs/15 规矩 171）：`modes/rpc/` 的
   `rpc-types.ts` 零 diff，扩展 API 只增不删；生成物按 1.10.0 重生成后
   provider 目录 42 → 44 条（新增 `google-ai-ultra`、`qwen-token-plan-individual-cn`，
   Qwen Token Plan 改名/换网关、`openai-codex` 去掉 "(legacy)"），内置扩展表仍 4 条。
   1.10.0 的 Breaking Change 在 codemode（`reachesTools`、`registerPendingNamespace`），
   只影响自定义工具/扩展；RPC 侧主要行为变化是启动/切换会话时把 diagnostics 写到 stderr、
   SIGTERM/SIGHUP 也走有序关闭，见 docs/02 §9 与 docs/15 规矩 171。 */
const VERSION = arg('--version', '1.10.0');
const OS = arg('--os', OS_NAME);
const ARCH = arg('--arch', process.arch);
const ASSET = `pi-${OS}-${ARCH}${OS === 'windows' ? '.zip' : '.tar.gz'}`;
const EXT = ASSET.endsWith('.zip') ? 'zip' : 'tar.gz';
const URL_TEMPLATE =
  process.env.PI_STANDALONE_URL ??
  `https://github.com/${REPO}/releases/download/v{VERSION}/{ASSET}`;

/* ---------------- 代理（HTTP(S)_PROXY / NO_PROXY） ----------------
 *
 * 2026-12-10 用户："能不能尝试读取 HTTP(s)_PROXY，这样可以透过代理下载"。
 * GitHub Releases 走的是 **HTTPS**：只把请求行指到代理（absolute-form）不够，
 * 必须先 `CONNECT` 建隧道。三条路都在 {@link requestOnce} 里：
 *   ① 无代理：直接 https/http；
 *   ② HTTP 目标 + 代理：absolute-form；
 *   ③ HTTPS 目标 + 代理：CONNECT → 在隧道 socket 上 TLS → HTTP/1.1。
 *
 * 只认 **HTTP(S) 代理**，不做 SOCKS：后者要一整套握手（且 Node 标准库没有），
 * 而这条脚本的用途是"在公司网络里把构建用的 pi 拉下来"。
 * `NO_PROXY` 照常生效（逗号分隔；`*`、`.corp.example` 后缀、`host:port`）。
 */
function envValue(env, ...names) {
  for (const name of names) {
    const v = env[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/** `NO_PROXY` 命中？`target` 是 `URL`。导出给自检/测试直接调用。 */
export function shouldBypassProxy(target, env = process.env) {
  const raw = envValue(env, 'NO_PROXY', 'no_proxy');
  if (!raw) return false;
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');
  for (const item of raw.split(',')) {
    let entry = item.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryHost = entry;
    let entryPort = null;
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
    if (m) {
      entryHost = m[1];
      entryPort = m[2];
    }
    if (entryPort && entryPort !== port) continue;
    entryHost = entryHost.replace(/^\[|\]$/g, '').replace(/^\*\./, '.').replace(/^\./, '');
    if (!entryHost) continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

/** 目标 URL 该走哪个代理；不该走/没配就返回 null。导出给自检/测试直接调用。 */
export function proxyFor(target, env = process.env) {
  if (shouldBypassProxy(target, env)) return null;
  /* HTTPS 目标优先 HTTPS_PROXY，其次 HTTP_PROXY（很多公司只配 http_proxy，curl 也这么回落）；
     HTTP 目标只认 HTTP_PROXY。 */
  const raw =
    target.protocol === 'https:'
      ? envValue(env, 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy')
      : envValue(env, 'HTTP_PROXY', 'http_proxy');
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let proxy;
  try {
    proxy = new URL(withScheme);
  } catch {
    throw new Error(`代理地址解析失败：${raw}`);
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`只支持 HTTP(S) 代理（当前 ${proxy.protocol}//，来自 ${raw}）`);
  }
  return proxy;
}

/** 代理 URL 里的 userinfo → `Proxy-Authorization`（没有就 null）。 */
export function proxyAuthorization(proxy) {
  if (!proxy || (!proxy.username && !proxy.password)) return null;
  const user = decodeURIComponent(proxy.username ?? '');
  const pass = decodeURIComponent(proxy.password ?? '');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

/**
 * 发一个 GET，返回 `{ req, res }`（**不跟随重定向**，由 {@link responseWithRedirects} 处理）。
 */
function requestOnce(rawUrl) {
  const target = new URL(rawUrl);
  const proxy = proxyFor(target);
  const auth = proxyAuthorization(proxy);
  const headers = {
    'User-Agent': 'piggy-fetch-pi',
    Accept: '*/*',
  };
  return new Promise((resolve, reject) => {
    if (!proxy) {
      const req = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
        target,
        { method: 'GET', headers },
        (res) => resolve({ req, res }),
      );
      req.on('error', reject);
      req.end();
      return;
    }
    const proxyTransport = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const proxyPort = proxy.port || (proxy.protocol === 'https:' ? 443 : 80);
    if (target.protocol === 'http:') {
      const req = proxyTransport(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: 'GET',
          path: target.href,
          headers: { ...headers, Host: target.host, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
          setHost: false,
        },
        (res) => resolve({ req, res }),
      );
      req.on('error', reject);
      req.end();
      return;
    }
    const authority = `${target.hostname}:${target.port || 443}`;
    const req = proxyTransport({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
      setHost: false,
    });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}（${proxy.host}）`));
        return;
      }
      if (head?.length) socket.unshift(head);
      const tls = tlsConnect({ socket, servername: target.hostname });
      tls.once('error', reject);
      /* 已经建好的 TLS socket：用一个**自定义 http.Agent** 把它交给请求。
         实测（Node 24）：`agent:false + createConnection` 会**忽略**自定义连接、按
         host/port 直连（表现为 `socket hang up`）；`https.request` 则会对这条已加密的
         socket **再做一次 TLS 握手**（`self-signed certificate`）。自定义 Agent 的
         `createConnection` 是唯一"直接复用这条 socket"的形态（本机代理实测通过）。 */
      const agent = new HttpAgent({ keepAlive: false });
      agent.createConnection = () => tls;
      const inner = httpRequest(
        {
          host: target.hostname,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers,
          agent,
        },
        (innerRes) => resolve({ req: inner, res: innerRes }),
      );
      inner.on('error', reject);
      inner.end();
    });
    req.on('error', reject);
    req.end();
  });
}

/** GET + 跟随重定向（最多 5 跳）。 */
async function responseWithRedirects(rawUrl, redirects = 0) {
  if (redirects > 5) throw new Error('重定向过多');
  const { res } = await requestOnce(rawUrl);
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400 && res.headers.location) {
    res.resume();
    return responseWithRedirects(new URL(res.headers.location, rawUrl).toString(), redirects + 1);
  }
  return { res, url: rawUrl };
}

/** 下载到本地文件（带代理与重定向；导出只给本地自检脚本用）。 */
export async function download(url, dest) {
  const { res, url: finalUrl } = await responseWithRedirects(url);
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`HTTP ${res.statusCode}: ${finalUrl}`);
  }
  await new Promise((resolve, reject) => {
    const file = createWriteStream(dest);
    res.pipe(file);
    file.on('finish', () => file.close(() => resolve()));
    file.on('error', reject);
    res.on('error', reject);
  });
}

/** 拿一段文本（带代理与重定向；3xx 非 200 / 网络错误返回 null）。导出只给本地自检脚本用。 */
export async function fetchText(url) {
  try {
    const { res } = await responseWithRedirects(url);
    if (res.statusCode !== 200) {
      res.resume();
      return null;
    }
    return await new Promise((resolve) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(body));
      res.on('error', () => resolve(null));
    });
  } catch {
    return null;
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** pi 的 SHA256SUMS 是 `sha256  filename` 每行一条（coreutils 格式）。 */
function parseSums(text, asset) {
  if (!text) return null;
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2].trim() === asset) return m[1].toLowerCase();
  }
  return null;
}

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function findFile(dir, name) {
  for (const entry of readdirSyncSafe(dir)) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(p, name);
      if (hit) return hit;
    } else if (entry.name === name) {
      return p;
    }
  }
  return null;
}

/**
 * 把解包目录里**除二进制之外**的资源搬进 OUT_DIR，保留相对结构。
 *
 * 二进制被 rename 到 OUT_DIR 根（Tauri 的 resource_dir()/resources/pi/pi 是固定约定，
 * 见 lib.rs builtin_pi_path），其余目录/文件按原相对路径铺开，以维持 pi 的
 * `dirname(execPath)` 资源解析。
 */
function installAssets(unpackRoot, binPath, binName, outDir) {
  const binDir = dirname(binPath);
  const moved = [];
  const walk = (dir) => {
    for (const entry of readdirSyncSafe(dir)) {
      const src = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(src);
        continue;
      }
      if (src === binPath) continue;
      const rel = relative(binDir, src);
      const dest = join(outDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest);
      moved.push(rel);
    }
  };
  walk(binDir);
  chmodSync(join(outDir, binName), 0o755);
  return moved;
}

async function main() {
  const localFile = process.env.PI_STANDALONE_FILE;
  const url = URL_TEMPLATE.replace('{VERSION}', VERSION)
    .replace('{OS}', OS)
    .replace('{ARCH}', ARCH)
    .replace('{ASSET}', ASSET);

  // 先解包到临时目录再落位：避免半成品被 tauri build 打进去
  const staging = join(OUT_DIR, '.staging');
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const archive = localFile ?? join(staging, ASSET);

  if (localFile) {
    if (!existsSync(localFile)) throw new Error(`本地资产不存在: ${localFile}`);
    console.log(`[fetch-pi] 使用本地资产 ${localFile}`);
  } else {
    const proxy = proxyFor(new URL(url));
    if (proxy) console.log(`[fetch-pi] 经代理 ${proxy.protocol}//${proxy.hostname} 下载`);
    console.log(`[fetch-pi] 下载 ${url}`);
    await download(url, archive);
  }
  if (!statSync(archive).size) throw new Error('资产为空');

  // SHA256：显式传入 > release 的 SHA256SUMS > 警告
  let expected = process.env.PI_SHA256?.toLowerCase().trim();
  let sumSource = expected ? 'PI_SHA256' : null;
  if (!expected && !localFile) {
    expected = parseSums(await fetchText(`https://github.com/${REPO}/releases/download/v${VERSION}/SHA256SUMS`), ASSET);
    sumSource = expected ? 'SHA256SUMS' : null;
  }
  if (process.env.PI_SKIP_SHA256 === '1') {
    console.warn('[fetch-pi] 警告：PI_SKIP_SHA256=1，已跳过校验（仅限本地调试）');
  } else if (expected) {
    const actual = sha256File(archive);
    if (actual !== expected) {
      throw new Error(`SHA256 不匹配：期望 ${expected}，实际 ${actual}`);
    }
    console.log(`[fetch-pi] SHA256 校验通过（来源 ${sumSource}）${actual.slice(0, 12)}…`);
  } else {
    console.warn('[fetch-pi] 警告：拿不到期望的 SHA256（未设 PI_SHA256 且 SHA256SUMS 取不到/无此资产），跳过校验');
  }

  // 解包（macOS/linux 用系统 tar；Windows 10+ 自带 bsdtar 可解 zip）
  const binName = OS === 'windows' ? 'pi.exe' : 'pi';
  const flag = EXT === 'zip' ? '-xf' : '-xzf';
  const tar = spawnSync('tar', [flag, archive, '-C', staging], { stdio: 'inherit' });
  if (tar.status !== 0) throw new Error('解包失败');
  const unpackedBin = findFile(staging, binName);
  if (!unpackedBin) throw new Error(`解包产物中未找到 ${binName}`);

  // 落位：清空旧的 OUT_DIR（保留 .staging），二进制放根、其余资源保结构
  for (const entry of readdirSyncSafe(OUT_DIR)) {
    if (entry.name === '.staging') continue;
    rmSync(join(OUT_DIR, entry.name), { recursive: true, force: true });
  }
  const finalBin = join(OUT_DIR, binName);
  renameSync(unpackedBin, finalBin);
  const assets = installAssets(staging, unpackedBin, binName, OUT_DIR);
  rmSync(staging, { recursive: true, force: true });
  if (!localFile) rmSync(archive, { force: true });

  console.log(`[fetch-pi] 已安装 ${finalBin}（pi v${VERSION} ${OS}-${ARCH}，full SKU 打包用）`);
  if (assets.length) {
    console.log(`[fetch-pi] 附带资源 ${assets.length} 个：${assets.slice(0, 6).join(', ')}${assets.length > 6 ? ' …' : ''}`);
  } else {
    console.warn('[fetch-pi] 警告：资产里没有附带资源（export-html/theme 等）——导出 HTML 可能在 full SKU 里失败');
  }
}

/* `--print-proxy <url>`：只解析代理配置并打印（不联网）。
   给"公司网络里到底走没走代理"这件事故一个一眼能核对的自检入口，也方便本地验证
   HTTPS_PROXY / HTTP_PROXY / NO_PROXY 的优先级（见 docs/17 §2.6a）。 */
const printProxyAt = process.argv.indexOf('--print-proxy');
if (printProxyAt >= 0) {
  const raw = process.argv[printProxyAt + 1];
  if (!raw) {
    console.error('[fetch-pi] --print-proxy 需要一个 URL');
    process.exit(2);
  }
  try {
    const proxy = proxyFor(new URL(raw));
    console.log(
      proxy
        ? JSON.stringify({ proxy: proxy.href, authorization: Boolean(proxyAuthorization(proxy)) })
        : JSON.stringify(null),
    );
  } catch (e) {
    console.error(`[fetch-pi] ${e.message}`);
    process.exit(2);
  }
  process.exit(0);
}

/* 只有**直接执行**这个脚本才进 main：`--print-proxy` 与将来可能的单测 import 都不该
   触发"下载 + 改 resources/pi"的副作用。 */
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolvePath(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((e) => {
    console.error('[fetch-pi] 失败:', e.message);
    process.exit(1);
  });
}

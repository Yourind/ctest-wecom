import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export class CollectorError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = 'CollectorError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

const authError = () => new CollectorError(
  'AUTH_REQUIRED', 'CTest 登录状态已失效或尚未登录，请运行 Invoke-CtestBrowserReport.ps1 -Login。', 2
);

export function parseArgs(args) {
  const result = { login: false };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--login') {
      if (result.login) throw new CollectorError('ARGUMENTS', '重复的 --login 参数。');
      result.login = true;
    } else if (argument === '--config' || argument === '--output') {
      const key = argument.slice(2);
      const value = args[++index];
      if (!value || value.startsWith('--') || result[key]) {
        throw new CollectorError('ARGUMENTS', `${argument} 需要唯一的文件路径。`);
      }
      result[key] = value;
    } else {
      throw new CollectorError('ARGUMENTS', '不支持的参数。使用 --config <配置路径> 和 --login 或 --output <输出路径>。');
    }
  }
  if (!result.config || (result.login ? Boolean(result.output) : !result.output)) {
    throw new CollectorError('ARGUMENTS', '必须指定 --config，并且在 --login 与 --output 之间选择一个。');
  }
  return result;
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) {
    throw new CollectorError('CONFIG', `配置 ${label} 必须是非空单行字符串。`);
  }
  return value.trim();
}

function seconds(value, fallback, label, maximum) {
  const actual = value === undefined ? fallback : value;
  if (!Number.isInteger(actual) || actual < 1 || actual > maximum) {
    throw new CollectorError('CONFIG', `配置 ${label} 必须是 1 到 ${maximum} 之间的整数。`);
  }
  return actual * 1000;
}

export function normalizeConfig(raw, configFile, environment = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CollectorError('CONFIG', '配置文件必须是 JSON 对象。');
  }
  let base;
  try {
    base = new URL(requireText(raw.baseUrl ?? 'https://devops.cwoa.net', 'baseUrl'));
  } catch {
    throw new CollectorError('CONFIG', '配置 baseUrl 不是有效地址。');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) ||
      base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new CollectorError('CONFIG', '配置 baseUrl 应为不带账号、路径或查询参数的 HTTPS 站点地址。');
  }
  const browser = raw.browser ?? {};
  if (!browser || typeof browser !== 'object' || Array.isArray(browser)) {
    throw new CollectorError('CONFIG', '配置 browser 必须是 JSON 对象。');
  }
  const environmentValue = name => Object.entries(environment)
    .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  let profileValue = browser.profileDirectory;
  if (profileValue === undefined) {
    const local = environmentValue('LOCALAPPDATA');
    if (!local) throw new CollectorError('CONFIG', '未找到 LOCALAPPDATA，请显式配置 browser.profileDirectory。');
    profileValue = path.join(local, 'ctest-wecom', 'browser-profile');
  }
  profileValue = requireText(profileValue, 'browser.profileDirectory').replace(/%([^%]+)%/g, (_, name) => {
    const expanded = environmentValue(name);
    if (!expanded) throw new CollectorError('CONFIG', 'browser.profileDirectory 引用了不存在的环境变量。');
    return expanded;
  });
  // Relative profile paths are anchored to the config file, while expanded
  // Windows environment paths remain absolute after expansion.
  const profileDirectory = path.resolve(path.dirname(path.resolve(configFile)), profileValue);
  if (profileDirectory === path.parse(profileDirectory).root ||
      /[/\\](?:Google[/\\]Chrome|Microsoft[/\\]Edge|Chromium)[/\\]User Data(?:[/\\]|$)/i.test(profileDirectory)) {
    throw new CollectorError('CONFIG', '请为自动化指定独立浏览器配置目录，不能使用日常 Chrome/Edge 的 User Data。');
  }
  if (browser.headless !== undefined && typeof browser.headless !== 'boolean') {
    throw new CollectorError('CONFIG', '配置 browser.headless 必须是布尔值。');
  }
  if (browser.channel !== undefined && !['msedge', 'chrome'].includes(browser.channel)) {
    throw new CollectorError('CONFIG', '配置 browser.channel 仅支持 msedge 或 chrome；不配置时使用 Playwright Chromium。');
  }
  const taskId = requireText(raw.taskId, 'taskId');
  const projectId = requireText(raw.projectId ?? 'aiops', 'projectId');
  const tenantId = requireText(raw.tenantId ?? 'Canway', 'tenantId');
  return {
    baseUrl: base.origin,
    taskId,
    projectId,
    tenantId,
    profileDirectory,
    headless: browser.headless ?? true,
    channel: browser.channel,
    timeoutMs: seconds(browser.timeoutSeconds, 60, 'browser.timeoutSeconds', 300),
    loginTimeoutMs: seconds(browser.loginTimeoutSeconds, 600, 'browser.loginTimeoutSeconds', 3600),
    executeUrl: `${base.origin}/devops/console/ctest/${encodeURIComponent(projectId)}/execute?taskId=${encodeURIComponent(taskId)}`,
    endpoint: `/ms/ctest/api/user/case_exec/round/list/${encodeURIComponent(taskId)}`,
  };
}

export async function loadConfig(configFile, environment = process.env) {
  let raw;
  try {
    raw = JSON.parse((await fs.readFile(configFile, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new CollectorError('CONFIG', '无法读取配置 JSON，请检查配置路径和文件格式。');
  }
  return normalizeConfig(raw, configFile, environment);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export async function acquireProfileLock(profileDirectory, { processAlive = isProcessAlive } = {}) {
  await fs.mkdir(profileDirectory, { recursive: true });
  const lockFile = path.join(profileDirectory, '.ctest-wecom.lock');
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle;
    try {
      handle = await fs.open(lockFile, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }));
      await handle.close();
      return async () => {
        try {
          const current = JSON.parse(await fs.readFile(lockFile, 'utf8'));
          if (current.token === token) await fs.unlink(lockFile);
        } catch { /* 只清理本进程持有的锁。 */ }
      };
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (error.code !== 'EEXIST') {
        throw new CollectorError('PROFILE_ACCESS', '无法创建独立浏览器目录或占用锁，请检查本地文件权限。');
      }
      let recovery;
      const recoveryFile = `${lockFile}.recovery`;
      try {
        recovery = await fs.open(recoveryFile, 'wx', 0o600);
        await recovery.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }));
      } catch (recoveryError) {
        if (recovery) {
          await recovery.close().catch(() => {});
          await fs.unlink(recoveryFile).catch(() => {});
        }
        if (recoveryError.code === 'EEXIST') {
          // 不自动删除恢复锁：两个恢复进程的崩溃与重启可能交错，
          // 仅凭旧 PID 删除会有误删另一个进程新锁的竞态。
          throw new CollectorError('PROFILE_BUSY', '浏览器配置锁正在恢复，或上次异常退出留下了恢复锁。若重试仍失败，请确认本项目登录和采集进程全部退出后，手动删除独立浏览器目录中的 .ctest-wecom.lock.recovery，再重试。');
        }
        throw new CollectorError('PROFILE_ACCESS', '无法创建浏览器恢复锁，请检查本地文件权限。');
      }
      try {
        // 恢复锁使两个同时启动的进程不能删除对方刚创建的新占用锁。
        let stale = false;
        try {
          const existing = JSON.parse(await fs.readFile(lockFile, 'utf8'));
          stale = Number.isInteger(existing.pid) && existing.pid > 0 && !processAlive(existing.pid);
        } catch { /* 不删除来源不明的占用锁。 */ }
        if (!stale || attempt > 0) {
          throw new CollectorError('PROFILE_BUSY', '浏览器配置正在使用中，请先关闭本项目的登录或采集进程。');
        }
        try { await fs.unlink(lockFile); }
        catch { throw new CollectorError('PROFILE_BUSY', '无法清理已退出进程的浏览器占用锁。'); }
      } finally {
        await recovery.close().catch(() => {});
        try {
          const currentRecovery = JSON.parse(await fs.readFile(recoveryFile, 'utf8'));
          if (currentRecovery.token === token) await fs.unlink(recoveryFile);
        } catch { /* 不删除可能已被替换的恢复锁。 */ }
      }
    }
  }
}

// 此函数在 CTest 页面内运行，不读取或导出 Cookie，也不返回响应原文。
export async function browserFetch({ origin, endpoint, taskId, projectId, tenantId, timeoutMs }) {
  if (globalThis.location.origin !== origin) return { originMismatch: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'include',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-DEVOPS-PROJECT-ID': projectId,
        'X-DEVOPS-TENANT-ID': tenantId,
      },
      body: JSON.stringify({
        keyword: '',
        filter: { baseFilter: [], customFilter: [], defaultFilter: '' },
        sortField: 'round_create_time',
        sortType: 'DESC',
        taskId,
        group: '',
      }),
    });
    if (response.type === 'opaqueredirect' || response.redirected || (response.status >= 300 && response.status < 400)) {
      return { redirected: true, httpStatus: response.status };
    }
    const text = await response.text();
    let body;
    try { body = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { return { httpStatus: response.status, invalidJson: true, html: /^\s*</.test(text) }; }
    return { httpStatus: response.status, body };
  } catch (error) {
    return { timeout: controller.signal.aborted || error?.name === 'AbortError', networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

export function validateResponse(result) {
  if (result?.timeout) throw new CollectorError('REQUEST_TIMEOUT', 'CTest 采集请求超时，本次未生成日报。', 4);
  if (result?.originMismatch || result?.redirected || result?.httpStatus === 401 || result?.html) throw authError();
  if (result?.networkError) throw new CollectorError('NETWORK', 'CTest 采集请求失败，请检查网络后重试。', 4);
  if (result?.httpStatus === 403) {
    throw new CollectorError('ACCESS_DENIED', 'CTest 拒绝访问，请运行 -Login 检查登录状态和账号权限。', 2);
  }
  if (!result || result.httpStatus !== 200) {
    const status = Number.isInteger(result?.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599
      ? `HTTP ${result.httpStatus}` : '未知 HTTP 状态';
    const error = new CollectorError('HTTP_STATUS', `CTest 接口返回 ${status}，本次已停止采集。`, 4);
    error.httpStatus = Number.isInteger(result?.httpStatus) ? result.httpStatus : null;
    throw error;
  }
  const body = result.body;
  if (body && [401, '401'].includes(body.status)) throw authError();
  if (result.invalidJson || !body || typeof body !== 'object' ||
      !Object.hasOwn(body, 'status') || ![0, '0'].includes(body.status)) {
    throw new CollectorError('BUSINESS_STATUS', 'CTest 返回了无效响应或业务失败，本次已停止采集。');
  }
  if (!Array.isArray(body.data)) {
    throw new CollectorError('RESPONSE_DATA', 'CTest 活动响应缺少 data 数组，请检查接口是否发生变化。');
  }
  return { status: 0, data: body.data };
}

function sameOrigin(page, origin) {
  try { return !page.isClosed() && new URL(page.url()).origin === origin; }
  catch { return false; }
}

async function fetchFromPage(page, config, timeoutMs) {
  let result;
  try {
    result = await page.evaluate(browserFetch, {
      origin: config.baseUrl,
      endpoint: config.endpoint,
      taskId: config.taskId,
      projectId: config.projectId,
      tenantId: config.tenantId,
      timeoutMs,
    });
  } catch {
    if (page.isClosed()) throw new CollectorError('BROWSER_CLOSED', '浏览器已关闭，本次未完成采集。');
    throw new CollectorError('PAGE_CHANGED', '页面正在跳转或无法执行采集，请重新登录后重试。', 2);
  }
  return validateResponse(result);
}

async function writeResponse(output, response) {
  let handle;
  try {
    handle = await fs.open(output, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(response), 'utf8');
  } catch {
    if (handle) await fs.unlink(output).catch(() => {});
    throw new CollectorError('OUTPUT', '无法创建采集结果文件，请检查输出目录或是否存在同名文件。');
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function runCollector(config, { login = false, output } = {}, dependencies = {}) {
  const log = dependencies.log ?? (() => {});
  const pause = dependencies.delay ?? delay;
  const now = dependencies.now ?? Date.now;
  const deadline = now() + (login ? config.loginTimeoutMs : config.timeoutMs);
  const remaining = () => Math.max(1, Math.min(config.timeoutMs, deadline - now()));
  const release = await acquireProfileLock(config.profileDirectory);
  let context;
  let interrupted = false;
  const onInterrupt = () => {
    interrupted = true;
    if (context) void context.close().catch(() => {});
  };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onInterrupt);
  try {
    let chromium = dependencies.chromium;
    if (!chromium) {
      try { ({ chromium } = await import('playwright')); }
      catch { throw new CollectorError('DEPENDENCY', '未安装 Playwright，请先运行 npm install；使用默认 Chromium 时另需运行 npx playwright install chromium。'); }
    }
    try {
      context = await chromium.launchPersistentContext(config.profileDirectory, {
        headless: login ? false : config.headless,
        ...(config.channel ? { channel: config.channel } : {}),
        timeout: remaining(),
        viewport: { width: 1280, height: 900 },
      });
    } catch {
      throw new CollectorError('BROWSER_LAUNCH', '无法启动所选独立浏览器。请确认所选 Edge/Chrome 已安装，或已安装 Playwright Chromium，并关闭正在使用同一配置的浏览器。');
    }
    if (interrupted) throw new CollectorError('INTERRUPTED', '操作已取消，本次未生成日报。');
    const initialPage = context.pages()[0] ?? await context.newPage();
    if (login) log('请在打开的独立浏览器中完成 CTest/SSO 登录，验证成功后浏览器会自动关闭。');
    try {
      await initialPage.goto(config.executeUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });
    } catch {
      if (!login) {
        if (!sameOrigin(initialPage, config.baseUrl)) throw authError();
        throw new CollectorError('NAVIGATION', '打开 CTest 页面失败或超时，请检查网络后重试。', 4);
      }
      // SSO 跳转可以在导航超时后继续，登录模式在总截止时间内等待用户完成。
    }
    let initializationRetries = 0;
    while (now() < deadline) {
      if (interrupted) throw new CollectorError('INTERRUPTED', '操作已取消，本次未生成日报。');
      const pages = context.pages().filter(page => !page.isClosed());
      if (pages.length === 0) throw new CollectorError('BROWSER_CLOSED', '浏览器已关闭，本次未完成登录或采集。');
      const page = pages.find(candidate => sameOrigin(candidate, config.baseUrl));
      if (!page && !login) throw authError();
      if (page) {
        try {
          const response = await fetchFromPage(page, config, remaining());
          if (interrupted) throw new CollectorError('INTERRUPTED', '操作已取消，本次未生成日报。');
          if (!login) {
            if (!output) throw new CollectorError('OUTPUT', '采集模式需要指定输出 JSON 文件。');
            await writeResponse(output, response);
          }
          log(login ? 'CTest 登录验证成功，登录状态已由独立浏览器配置保存。' : 'CTest 活动统计采集成功。');
          return response;
        } catch (error) {
          // CTest 的页面初始化请求可能尚未完成；实际站点在此窗口内返回 417。
          // 只对这个只读统计请求做有限重试，认证失败仍立即交给原有处理。
          if (error instanceof CollectorError && error.code === 'HTTP_STATUS' &&
              error.httpStatus === 417 && initializationRetries < 3) {
            const waitMs = Math.min(1000 * (2 ** initializationRetries), Math.max(0, deadline - now()));
            if (waitMs > 0) {
              initializationRetries++;
              log(`CTest 页面初始化期间返回 HTTP 417，等待后重试（${initializationRetries}/3）。`);
              await pause(waitMs);
              continue;
            }
          }
          const recoverable = ['AUTH_REQUIRED', 'ACCESS_DENIED', 'PAGE_CHANGED', 'NETWORK', 'REQUEST_TIMEOUT'];
          if (!login || !(error instanceof CollectorError) || !recoverable.includes(error.code)) throw error;
        }
      }
      if (!login) throw authError();
      await pause(Math.min(1000, Math.max(1, deadline - now())));
    }
    throw new CollectorError(login ? 'LOGIN_TIMEOUT' : 'REQUEST_TIMEOUT',
      login ? '等待登录超时，请重新运行 -Login，在浏览器中完成认证。' : 'CTest 采集超时，本次未生成日报。', login ? 2 : 4);
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onInterrupt);
    if (context) await context.close().catch(() => {});
    await release();
  }
}

export async function main(args = process.argv.slice(2)) {
  try {
    const options = parseArgs(args);
    const config = await loadConfig(options.config);
    await runCollector(config, options, { log: message => process.stdout.write(`${message}\n`) });
    return 0;
  } catch (error) {
    const safe = error instanceof CollectorError ? error : new CollectorError('UNEXPECTED', '浏览器采集未完成，请检查配置、浏览器安装和本地文件权限。');
    process.stderr.write(`[${safe.code}] ${safe.message}\n`);
    return safe.exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}

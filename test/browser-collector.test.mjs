import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseArgs, normalizeConfig, loadConfig, acquireProfileLock,
  browserFetch, validateResponse, runCollector,
} from '../Collect-CtestRounds.mjs';

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ctest-browser-test-'));
  t.after(async () => {
    const target = path.resolve(directory);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(target).startsWith('ctest-browser-test-'));
    await fs.rm(target, { recursive: true, force: true });
  });
  return directory;
}

const rawConfig = (profileDirectory = 'browser-profile') => ({
  baseUrl: 'https://ctest.example', taskId: 'task-1', projectId: 'aiops', tenantId: 'Canway',
  browser: { profileDirectory, timeoutSeconds: 1, loginTimeoutSeconds: 1 },
});
const success = { httpStatus: 200, body: { status: 0, data: [{ id: 'round-1', name: '【SIT】测试' }] } };
const code = expected => error => error?.code === expected;

function fakeBrowser({ result = success, goto, evaluate, pages: customPages, launch } = {}) {
  const calls = { close: 0, evaluate: 0, launch: [] };
  const page = {
    currentUrl: 'https://ctest.example/devops/console/ctest/aiops/execute',
    isClosed: () => false,
    url() { return this.currentUrl; },
    async goto(url, options) { if (goto) return goto(this, url, options); this.currentUrl = url; },
    async evaluate(fn, argument) {
      calls.evaluate++;
      assert.equal(fn, browserFetch);
      assert.equal(argument.origin, 'https://ctest.example');
      return evaluate ? evaluate(argument) : result;
    },
  };
  const context = {
    pages: () => customPages ? customPages(page) : [page],
    async newPage() { return page; },
    async close() { calls.close++; },
  };
  const chromium = {
    async launchPersistentContext(profile, options) {
      calls.launch.push({ profile, options });
      if (launch) return launch();
      return context;
    },
  };
  return { chromium, calls, page, context };
}

test('CLI requires one mode and never treats unknown arguments as paths', () => {
  assert.deepEqual(parseArgs(['--config', 'config.json', '--login']), { config: 'config.json', login: true });
  assert.deepEqual(parseArgs(['--output', 'response.json', '--config', 'config.json']), { login: false, output: 'response.json', config: 'config.json' });
  for (const args of [[], ['--config', 'c'], ['--config', 'c', '--login', '--output', 'o'], ['--config', '--login'], ['--cookie', 'secret'], ['--config', 'c', '--login', '--login']]) {
    assert.throws(() => parseArgs(args), code('ARGUMENTS'));
  }
});

test('configuration resolves profile path, expands env and accepts UTF-8 BOM', async t => {
  const directory = await temporary(t);
  const configFile = path.join(directory, 'config.json');
  const raw = rawConfig('%LOCALAPPDATA%/ctest-wecom/browser-profile');
  await fs.writeFile(configFile, '\uFEFF' + JSON.stringify(raw), 'utf8');
  const config = await loadConfig(configFile, { localappdata: directory });
  assert.equal(config.profileDirectory, path.join(directory, 'ctest-wecom', 'browser-profile'));
  assert.equal(config.headless, true);
  assert.equal(config.timeoutMs, 1000);
  assert.ok(config.executeUrl.includes('taskId=task-1'));
  assert.equal(normalizeConfig(rawConfig(), configFile).profileDirectory, path.join(directory, 'browser-profile'));
});

test('configuration rejects unsafe origins, daily browser profiles, invalid timeouts and headers', () => {
  const file = path.resolve('config.json');
  for (const baseUrl of ['http://ctest.example', 'https://secret@example.com', 'https://ctest.example/path', 'https://ctest.example/?token=secret']) {
    assert.throws(() => normalizeConfig({ ...rawConfig(), baseUrl }, file), code('CONFIG'));
  }
  for (const browser of [
    { profileDirectory: path.resolve('Google/Chrome/User Data/Default') },
    { profileDirectory: 'profile', headless: 'false' },
    { profileDirectory: 'profile', channel: 'chromium' },
    { profileDirectory: 'profile', channel: '' },
    { profileDirectory: 'profile', channel: null },
    { profileDirectory: 'profile', timeoutSeconds: 0 },
    { profileDirectory: '%MISSING%/profile' },
  ]) assert.throws(() => normalizeConfig({ ...rawConfig(), browser }, file, {}), code('CONFIG'));
  assert.throws(() => normalizeConfig({ ...rawConfig(), tenantId: 'Canway\r\nCookie: secret' }, file), code('CONFIG'));
  assert.throws(() => normalizeConfig({ ...rawConfig(), browser: {} }, file, {}), code('CONFIG'));
  assert.equal(normalizeConfig({ ...rawConfig(), baseUrl: 'http://127.0.0.1:5000' }, file).baseUrl, 'http://127.0.0.1:5000');
});

test('response validation isolates auth, network, timeout and schema failures without echoing server text', () => {
  assert.deepEqual(validateResponse(success), { status: 0, data: success.body.data });
  const cases = [
    [{ httpStatus: 401, body: { message: 'secret' } }, 'AUTH_REQUIRED'],
    [{ httpStatus: 200, body: { status: 401 } }, 'AUTH_REQUIRED'],
    [{ redirected: true }, 'AUTH_REQUIRED'],
    [{ originMismatch: true }, 'AUTH_REQUIRED'],
    [{ httpStatus: 200, invalidJson: true, html: true }, 'AUTH_REQUIRED'],
    [{ httpStatus: 403 }, 'ACCESS_DENIED'],
    [{ timeout: true, networkError: true }, 'REQUEST_TIMEOUT'],
    [{ networkError: true }, 'NETWORK'],
    [{ httpStatus: 500 }, 'HTTP_STATUS'],
    [{ httpStatus: 200, body: { status: 10, message: 'secret' } }, 'BUSINESS_STATUS'],
    [{ httpStatus: 200, body: { data: [] } }, 'BUSINESS_STATUS'],
    [{ httpStatus: 200, body: { status: 0, data: {} } }, 'RESPONSE_DATA'],
  ];
  for (const [response, expected] of cases) {
    assert.throws(() => validateResponse(response), error => error.code === expected && !error.message.includes('secret'));
  }
});

test('browser fetch uses same-origin credentials and stops redirects; request timeout aborts fetch', async t => {
  const originalFetch = globalThis.fetch;
  const originalLocation = globalThis.location;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.location = originalLocation; });
  globalThis.location = { origin: 'https://ctest.example' };
  const argument = { origin: 'https://ctest.example', endpoint: '/round/list/task-1', taskId: 'task-1', tenantId: 'Canway', projectId: 'aiops', timeoutMs: 50 };
  globalThis.fetch = async (url, request) => {
    assert.equal(url, argument.endpoint);
    assert.equal(request.credentials, 'include');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.headers['X-DEVOPS-PROJECT-ID'], 'aiops');
    assert.equal(Object.hasOwn(request.headers, 'Cookie'), false);
    assert.equal(JSON.parse(request.body).taskId, 'task-1');
    return { status: 200, text: async () => JSON.stringify(success.body) };
  };
  assert.deepEqual(await browserFetch(argument), success);
  globalThis.fetch = async () => ({ type: 'opaqueredirect', status: 0 });
  assert.deepEqual(await browserFetch(argument), { redirected: true, httpStatus: 0 });
  globalThis.fetch = (_, request) => new Promise((resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(Object.assign(new Error('secret'), { name: 'AbortError' })), { once: true });
  });
  assert.deepEqual(await browserFetch({ ...argument, timeoutMs: 5 }), { timeout: true, networkError: true });
  globalThis.location = { origin: 'https://sso.example' };
  assert.deepEqual(await browserFetch(argument), { originMismatch: true });
});

test('profile lock rejects concurrent collection, releases safely and recovers a stopped process', async t => {
  const directory = await temporary(t);
  const profile = path.join(directory, 'profile');
  const release = await acquireProfileLock(profile);
  await assert.rejects(acquireProfileLock(profile), code('PROFILE_BUSY'));
  await release();
  const lockFile = path.join(profile, '.ctest-wecom.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: 12345, token: 'old' }));
  const releaseRecovered = await acquireProfileLock(profile, { processAlive: () => false });
  const current = JSON.parse(await fs.readFile(lockFile, 'utf8'));
  assert.equal(current.pid, process.pid);
  assert.notEqual(current.token, 'old');
  await releaseRecovered();
  await assert.rejects(fs.access(lockFile), { code: 'ENOENT' });
});

test('simultaneous stale-lock recovery allows only one holder', async t => {
  const directory = await temporary(t);
  const profile = path.join(directory, 'profile');
  await fs.mkdir(profile);
  await fs.writeFile(path.join(profile, '.ctest-wecom.lock'), JSON.stringify({ pid: 12345, token: 'stale' }));
  const options = { processAlive: pid => pid === process.pid };
  const results = await Promise.allSettled([acquireProfileLock(profile, options), acquireProfileLock(profile, options)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of results) {
    if (result.status === 'fulfilled') await result.value();
    else assert.equal(result.reason.code, 'PROFILE_BUSY');
  }
});

test('a leftover recovery lock is preserved and reports a bounded manual recovery path', async t => {
  const directory = await temporary(t);
  const profile = path.join(directory, 'profile');
  await fs.mkdir(profile);
  const lockFile = path.join(profile, '.ctest-wecom.lock');
  const recoveryFile = `${lockFile}.recovery`;
  const staleLock = JSON.stringify({ pid: 12345, token: 'stale-main' });
  await fs.writeFile(lockFile, staleLock);
  for (const recoveryContents of ['', JSON.stringify({ pid: process.pid, token: 'other-recovery' })]) {
    await fs.writeFile(recoveryFile, recoveryContents);
    await assert.rejects(acquireProfileLock(profile, { processAlive: () => false }), error =>
      error.code === 'PROFILE_BUSY' && error.message.includes('.ctest-wecom.lock.recovery') &&
      error.message.includes('全部退出') && error.message.includes('手动删除'));
    assert.equal(await fs.readFile(lockFile, 'utf8'), staleLock);
    assert.equal(await fs.readFile(recoveryFile, 'utf8'), recoveryContents);
  }
  // 人工确认进程全部退出并移除恢复锁后，原有死进程锁可正常恢复。
  await fs.unlink(recoveryFile);
  const release = await acquireProfileLock(profile, { processAlive: () => false });
  await release();
  await assert.rejects(fs.access(lockFile), { code: 'ENOENT' });
  await assert.rejects(fs.access(recoveryFile), { code: 'ENOENT' });
});

test('collection writes only validated business JSON, closes own context and releases lock', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const output = path.join(directory, 'response.json');
  const browser = fakeBrowser();
  await runCollector(config, { output }, browser);
  assert.deepEqual(JSON.parse(await fs.readFile(output, 'utf8')), { status: 0, data: success.body.data });
  assert.equal(browser.calls.close, 1);
  assert.equal(browser.calls.launch[0].options.headless, true);
  assert.equal(Object.hasOwn(browser.calls.launch[0].options, 'channel'), false);
  await assert.rejects(fs.access(path.join(config.profileDirectory, '.ctest-wecom.lock')), { code: 'ENOENT' });
});

test('configured browser channels use the installed browser with an independent profile', async t => {
  const directory = await temporary(t);
  for (const channel of ['msedge', 'chrome']) {
    const raw = rawConfig();
    raw.browser.channel = channel;
    const config = normalizeConfig(raw, path.join(directory, 'config.json'));
    assert.equal(config.channel, channel);
    const browser = fakeBrowser();
    await runCollector(config, { output: path.join(directory, `${channel}.json`) }, browser);
    assert.equal(browser.calls.launch[0].options.channel, channel);
    assert.equal(browser.calls.launch[0].profile, config.profileDirectory);
    assert.equal(browser.calls.close, 1);
  }
});

test('expired collection never creates output, always closes browser and frees the profile', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const output = path.join(directory, 'response.json');
  const browser = fakeBrowser({ result: { httpStatus: 401, body: { message: 'secret' } } });
  await assert.rejects(runCollector(config, { output }, browser), code('AUTH_REQUIRED'));
  assert.equal(browser.calls.close, 1);
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
  const release = await acquireProfileLock(config.profileDirectory);
  await release();
});

test('ordinary collection stops on SSO redirect without executing fetch on SSO origin', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const browser = fakeBrowser({ goto: page => { page.currentUrl = 'https://sso.example/login'; } });
  await assert.rejects(runCollector(config, { output: path.join(directory, 'response.json') }, browser), code('AUTH_REQUIRED'));
  assert.equal(browser.calls.evaluate, 0);
  assert.equal(browser.calls.close, 1);
});

test('login follows a same-origin tab, waits past 401, writes no response and forces visible mode', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  let attempts = 0;
  const browser = fakeBrowser({
    evaluate: () => ++attempts === 1 ? { httpStatus: 401 } : success,
    pages: page => [{ isClosed: () => false, url: () => 'https://sso.example/login' }, page],
  });
  await runCollector(config, { login: true }, { ...browser, delay: async () => {} });
  assert.equal(attempts, 2);
  assert.equal(browser.calls.launch[0].options.headless, false);
  assert.equal(browser.calls.close, 1);
  assert.deepEqual((await fs.readdir(directory)).sort(), ['browser-profile']);
});

test('login has an overall deadline and releases its browser and lock', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const browser = fakeBrowser({ result: { httpStatus: 401 } });
  let clock = 0;
  await assert.rejects(runCollector(config, { login: true }, {
    ...browser, now: () => clock, delay: async ms => { clock += ms; },
  }), code('LOGIN_TIMEOUT'));
  assert.equal(browser.calls.close, 1);
  const release = await acquireProfileLock(config.profileDirectory);
  await release();
});

test('browser launch failure does not expose its raw exception and releases lock', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const browser = fakeBrowser({ launch: () => { throw new Error('Cookie: secret; URL: https://example/?token=secret'); } });
  await assert.rejects(runCollector(config, { output: path.join(directory, 'response.json') }, browser), error => error.code === 'BROWSER_LAUNCH' && !error.message.includes('secret'));
  const release = await acquireProfileLock(config.profileDirectory);
  await release();
});

test('initial HTTP 417 responses can settle before a validated result is written', async t => {
  const directory = await temporary(t);
  const config = { ...normalizeConfig(rawConfig(), path.join(directory, 'config.json')), timeoutMs: 10000 };
  const output = path.join(directory, 'response.json');
  let clock = 0;
  let attempts = 0;
  const pauses = [];
  const browser = fakeBrowser({ evaluate: async () => {
    await assert.rejects(fs.access(output), { code: 'ENOENT' });
    return ++attempts < 3 ? { httpStatus: 417, body: { status: 417, message: 'secret' } } : success;
  } });
  await runCollector(config, { output }, {
    ...browser, now: () => clock,
    delay: async ms => { pauses.push(ms); clock += ms; },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(pauses, [1000, 2000]);
  assert.deepEqual(JSON.parse(await fs.readFile(output, 'utf8')), { status: 0, data: success.body.data });
  assert.equal(browser.calls.close, 1);
});

test('persistent HTTP 417 stops after bounded retries and leaves no response', async t => {
  const directory = await temporary(t);
  const config = { ...normalizeConfig(rawConfig(), path.join(directory, 'config.json')), timeoutMs: 10000 };
  const output = path.join(directory, 'response.json');
  let clock = 0;
  const pauses = [];
  const browser = fakeBrowser({ result: { httpStatus: 417, body: { message: 'secret' } } });
  await assert.rejects(runCollector(config, { output }, {
    ...browser, now: () => clock,
    delay: async ms => { pauses.push(ms); clock += ms; },
  }), error => error.code === 'HTTP_STATUS' && error.httpStatus === 417 && error.message.includes('HTTP 417') && !error.message.includes('secret'));
  assert.equal(browser.calls.evaluate, 4);
  assert.deepEqual(pauses, [1000, 2000, 4000]);
  assert.equal(browser.calls.close, 1);
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
});

test('initialization retries share the overall collection deadline', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  let clock = 0;
  const browser = fakeBrowser({ result: { httpStatus: 417 } });
  await assert.rejects(runCollector(config, { output: path.join(directory, 'response.json') }, {
    ...browser, now: () => clock, delay: async ms => { clock += ms; },
  }), code('REQUEST_TIMEOUT'));
  assert.equal(clock, 1000);
  assert.equal(browser.calls.evaluate, 1);
  assert.equal(browser.calls.close, 1);
});

test('output refuses to overwrite an existing file', async t => {
  const directory = await temporary(t);
  const config = normalizeConfig(rawConfig(), path.join(directory, 'config.json'));
  const output = path.join(directory, 'response.json');
  await fs.writeFile(output, 'preserve');
  await assert.rejects(runCollector(config, { output }, fakeBrowser()), code('OUTPUT'));
  assert.equal(await fs.readFile(output, 'utf8'), 'preserve');
});

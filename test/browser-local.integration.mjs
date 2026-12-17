import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, runCollector } from '../Collect-CtestRounds.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));

test('real browser persists an HttpOnly login and previews through PowerShell; expiry stops before report processing', { timeout: 90000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ctest-browser-local-'));
  let issueCookie = true;
  let expired = false;
  let initializationFailures = 0;
  let authenticatedCalls = 0;
  let requestsWithExpectedHeaders = 0;
  const session = 'local-test-session-only';
  const response = { status: 0, data: [
    { id: 'sit', name: '【sIt】本地验证', result: { success: { total: 3 }, fail: { total: 1 }, blocking: { total: 2 }, noExec: { total: 4 } } },
    { id: 'self', name: '研发自测', result: { success: { total: 900 }, fail: { total: 0 }, blocking: { total: 0 }, noExec: { total: 0 } } },
  ] };
  const server = http.createServer(async (request, reply) => {
    if (request.method === 'POST') {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (request.headers['x-devops-project-id'] === 'aiops' &&
          request.headers['x-devops-tenant-id'] === 'Canway' &&
          JSON.parse(body).taskId === 'local-task') requestsWithExpectedHeaders++;
      reply.setHeader('Content-Type', 'application/json');
      if (initializationFailures > 0) {
        initializationFailures--;
        reply.writeHead(417).end(JSON.stringify({ status: 417 }));
      } else if (expired || !request.headers.cookie?.includes(`ctest-session=${session}`)) {
        reply.writeHead(401).end(JSON.stringify({ status: 401 }));
      } else {
        authenticatedCalls++;
        reply.end(JSON.stringify(response));
      }
    } else {
      if (issueCookie) reply.setHeader('Set-Cookie', `ctest-session=${session}; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/`);
      reply.setHeader('Content-Type', 'text/html; charset=utf-8');
      reply.end('<!doctype html><title>CTest local fixture</title><p>Local fixture only</p>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const target = path.resolve(directory);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.match(path.basename(target), /^ctest-browser-local-/);
    await fs.rm(target, { recursive: true, force: true });
  });
  const configFile = path.join(directory, 'config.json');
  const stateFile = path.join(directory, 'state.json');
  const originalState = JSON.stringify({ taskId: 'local-task', rounds: [] });
  await fs.writeFile(stateFile, originalState);
  const raw = {
    baseUrl: `http://127.0.0.1:${server.address().port}`, taskId: 'local-task',
    taskName: 'Local offline integration', projectId: 'aiops', tenantId: 'Canway',
    cookieFile: 'MUST-NOT-READ-cookie.txt', webhookFile: 'MUST-NOT-READ-webhook.txt',
    stateFile: 'state.json', logFile: 'report.log',
    browser: { channel: process.env.CTEST_TEST_BROWSER_CHANNEL || 'msedge', profileDirectory: path.join(directory, 'profile'), timeoutSeconds: 20, headless: true },
  };
  await fs.writeFile(configFile, JSON.stringify(raw));
  const config = normalizeConfig(raw, configFile);
  const firstOutput = path.join(directory, 'first.json');
  await runCollector(config, { output: firstOutput });
  assert.deepEqual(JSON.parse(await fs.readFile(firstOutput, 'utf8')), response);
  issueCookie = false;
  // A second browser process must use the HttpOnly cookie saved by the first.
  const secondOutput = path.join(directory, 'second.json');
  await runCollector(config, { output: secondOutput });
  assert.deepEqual(JSON.parse(await fs.readFile(secondOutput, 'utf8')), response);
  assert.equal(authenticatedCalls, 2);
  const powershell = process.env.CTEST_TEST_POWERSHELL || 'powershell.exe';
  const wrapper = path.join(project, 'Invoke-CtestBrowserReport.ps1');
  initializationFailures = 2;
  const preview = await exec(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper, '-ConfigFile', configFile], { timeout: 30000, windowsHide: true });
  assert.match(preview.stdout, /60\.0%/);
  assert.match(preview.stdout, /50\.0%/);
  assert.ok(!preview.stdout.includes(session));
  assert.equal(await fs.readFile(stateFile, 'utf8'), originalState);
  assert.equal(authenticatedCalls, 3);
  assert.equal(requestsWithExpectedHeaders, 5);
  const logBeforeExpiry = await fs.readFile(path.join(directory, 'report.log'), 'utf8');
  expired = true;
  await assert.rejects(
    exec(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper, '-ConfigFile', configFile], { timeout: 30000, windowsHide: true }),
    error => error.code === 2 && error.stderr.includes('AUTH_REQUIRED') && !error.stderr.includes(session)
  );
  assert.equal(await fs.readFile(stateFile, 'utf8'), originalState);
  assert.equal(await fs.readFile(path.join(directory, 'report.log'), 'utf8'), logBeforeExpiry);
  assert.equal(authenticatedCalls, 3);
});

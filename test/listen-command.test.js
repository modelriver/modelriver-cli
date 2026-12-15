// Runs the real `modelriver listen` command against a mock ModelRiver API and
// Phoenix socket.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const CLI = path.join(__dirname, '..', 'bin', 'modelriver');
const API_KEY = 'mr_test_e2e_abcdefghijklmnopqrstuvwxyz';

describe('modelriver listen (end to end)', () => {
  let api;
  let wss;
  let child;

  afterEach(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    if (wss) for (const ws of wss.clients) ws.terminate();
    if (api) {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  });

  // `connect(n)` may answer the nth /cli/connect with [status, body];
  // `onJoin(ws)` runs after each accepted join.
  async function startApi({ prefix = '/api/v1', webhooks = [], connect, onJoin = () => {} } = {}) {
    const hits = [];
    let connects = 0;
    api = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === `${prefix}/cli/connect`) {
        connects += 1;
        const answer = connect && connect(connects);
        if (answer) {
          res.writeHead(answer[0]);
          return res.end(JSON.stringify(answer[1]));
        }
        res.writeHead(200);
        return res.end(JSON.stringify({
          ws_token: `ws-tok-${connects}`,
          websocket_url: `ws://127.0.0.1:${api.address().port}/socket`,
          user_id: 'u1',
          channel: 'cli_webhooks:u1',
        }));
      }
      if (req.url === `${prefix}/webhooks`) {
        res.writeHead(200);
        return res.end(JSON.stringify({ webhooks }));
      }
      res.writeHead(404);
      return res.end('{}');
    });
    wss = new WebSocketServer({ server: api });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        ws.send(JSON.stringify({ topic: msg.topic, event: 'phx_reply', ref: msg.ref, payload: { status: 'ok', response: {} } }));
        if (msg.event === 'phx_join') onJoin(ws, msg);
      });
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    return hits;
  }

  function runCli(args, { until, env = {}, cwd } = {}) {
    child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, MODELRIVER_API_KEY: API_KEY, ...env } });
    let output = '';
    let matched;
    const reached = new Promise((resolve) => { matched = resolve; });
    const onData = (d) => {
      output += d;
      if (until && until.test(output)) matched();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve({ code, output })));
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`CLI did not finish. Output:\n${output}`)), 10000).unref());
    if (until) return Promise.race([reached.then(() => ({ code: null, output })), exited, timeout]);
    return Promise.race([exited, timeout]);
  }

  it('stops with the reason when the API key is revoked while it listens', async () => {
    await startApi({
      webhooks: [{ id: 'w1', delivery_type: 'cli', enabled: true }],
      onJoin: (ws) => setTimeout(() => ws.close(1000), 50),
      connect: (n) => n > 1 && [401, { error: 'API key is paused', code: 'api_key_paused', message: 'This API key is paused.' }],
    });
    const { code, output } = await runCli(['listen', '--forward', '--api-url', `http://localhost:${api.address().port}`]);
    expect(output).toContain('Webhook forwarding active');
    expect(output).toContain('Webhook forwarding stopped: ModelRiver ended this connection. This API key is paused. (api_key_paused)');
    expect(code).toBe(1);
  }, 15000);

  it('says so when the project has no CLI webhook, since nothing would arrive', async () => {
    await startApi({ webhooks: [{ id: 'w1', delivery_type: 'http', enabled: true }] });
    const { output } = await runCli(
      ['listen', '--forward', '--api-url', `http://localhost:${api.address().port}`],
      { until: /Press Ctrl\+C/ }
    );
    expect(output).toMatch(/no enabled webhook with delivery "Localhost \(CLI\)"/);
  }, 15000);

  it('does not warn when a CLI webhook exists, and names the real forward path', async () => {
    await startApi({ webhooks: [{ id: 'w1', delivery_type: 'cli', enabled: true }] });
    const { output } = await runCli(
      ['listen', '--forward', '--port', '3999', '--api-url', `http://localhost:${api.address().port}`],
      { until: /Forwarding webhooks to .*\n/ }
    );
    expect(output).not.toMatch(/no enabled webhook/);
    expect(output).toContain('Forwarding webhooks to http://localhost:3999/webhook/modelriver');
  }, 15000);

  it('forward --port replaces the saved forward URL\'s port', async () => {
    await startApi({ webhooks: [{ id: 'w1', delivery_type: 'cli', enabled: true }] });
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelriver-forward-'));
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
      forward_url: 'http://localhost:3001/webhook/modelriver',
      api_url: `http://localhost:${api.address().port}`,
    }));
    const { output } = await runCli(['forward', '--port', '4001'], {
      until: /Forwarding webhooks to .*\n/,
      env: { MODELRIVER_CONFIG_DIR: configDir },
    });
    expect(output).toContain('Forwarding webhooks to http://localhost:4001/webhook/modelriver');
    fs.rmSync(configDir, { recursive: true, force: true });
  }, 15000);

  it('says so when the API key comes from a .modelriverrc in the folder', async () => {
    await startApi({ webhooks: [{ id: 'w1', delivery_type: 'cli', enabled: true }] });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'modelriver-rc-'));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelriver-home-'));
    fs.writeFileSync(path.join(folder, '.modelriverrc'), JSON.stringify({ api_key: API_KEY }));
    const { output } = await runCli(
      ['listen', '--forward', '--api-url', `http://localhost:${api.address().port}`],
      { until: /Press Ctrl\+C/, cwd: folder, env: { MODELRIVER_API_KEY: '', MODELRIVER_CONFIG_DIR: configDir } }
    );
    expect(output).toMatch(/Using the API key from .*\.modelriverrc \(not the one saved by "modelriver login"\)/);
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }, 15000);

  it('uses /v1 for a server given as <url>/v1 (a self-hosted install)', async () => {
    const hits = await startApi({ prefix: '/v1', webhooks: [{ id: 'w1', delivery_type: 'cli', enabled: true }] });
    await runCli(
      ['listen', '--forward', '--api-url', `http://localhost:${api.address().port}/v1`],
      { until: /Press Ctrl\+C/ }
    );
    expect(hits).toContain('POST /v1/cli/connect');
    expect(hits).toContain('GET /v1/webhooks');
  }, 15000);
});

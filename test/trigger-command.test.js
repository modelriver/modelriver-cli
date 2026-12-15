// Runs the real `modelriver trigger` and `modelriver webhook list` commands
// against a mock ModelRiver API.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'modelriver');
const API_KEY = 'mr_test_e2e_abcdefghijklmnopqrstuvwxyz';

describe('modelriver trigger (end to end)', () => {
  let api;

  afterEach(async () => {
    if (api) {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  });

  // `routes` maps "METHOD /path" to [status, body, content type?]
  async function startApi(routes) {
    const hits = [];
    api = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      const [status, body, type = 'application/json'] = routes[`${req.method} ${req.url}`] || [404, { errors: { detail: 'Not Found' } }];
      res.writeHead(status, { 'content-type': type });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    return hits;
  }

  function runCli(args) {
    const child = spawn(process.execPath, [CLI, '--api-url', `http://localhost:${api.address().port}`, ...args], {
      env: { ...process.env, MODELRIVER_API_KEY: API_KEY },
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI did not finish. Output:\n${output}`)); }, 10000);
      child.on('exit', (code) => { clearTimeout(timer); resolve({ code, output }); });
    });
  }

  it('creates the webhook before it sends the request, and says it stays', async () => {
    const hits = await startApi({
      'POST /api/v1/webhooks': [201, { id: 'wh_1', secret: 'whsec_abcdefghijklmnop' }],
      'POST /api/v1/ai/async': [202, { channel_id: 'ch_1', status: 'pending' }],
    });
    const { code, output } = await runCli(['trigger', '-w', 'wf', '--webhook-url', 'https://example.com/hook']);
    expect(code).toBe(0);
    expect(hits).toEqual(['POST /api/v1/webhooks', 'POST /api/v1/ai/async']);
    expect(output).toContain('Webhook ID: wh_1');
    expect(output).toContain('The webhook stays registered');
    expect(output).not.toContain('whsec_abcdefghijklmnop');
  }, 15000);

  it('deletes the webhook again when the request is refused', async () => {
    const hits = await startApi({
      'POST /api/v1/webhooks': [201, { id: 'wh_1', secret: 'whsec_abcdefghijklmnop' }],
      'POST /api/v1/ai/async': [404, { error: 'workflow_not_found', message: 'No workflow named "wf" in this project.' }],
      'DELETE /api/v1/webhooks/wh_1': [204, ''],
    });
    const { code, output } = await runCli(['trigger', '-w', 'wf', '--webhook-url', 'https://example.com/hook']);
    expect(code).toBe(1);
    expect(hits).toEqual(['POST /api/v1/webhooks', 'POST /api/v1/ai/async', 'DELETE /api/v1/webhooks/wh_1']);
    expect(output).toContain('Request failed: No workflow named "wf" in this project. (workflow_not_found)');
    expect(output).toContain('The webhook created for this request was deleted again.');
    // An API 404 with a code is the API's own answer, not a wrong URL
    expect(output).not.toContain('check the API URL');
  }, 15000);

  it('does not send the request when the webhook is refused', async () => {
    const hits = await startApi({
      'POST /api/v1/webhooks': [422, { error: 'invalid_webhook', details: 'The URL must use https.' }],
    });
    const { code, output } = await runCli(['trigger', '-w', 'wf', '--webhook-url', 'https://example.com/hook']);
    expect(code).toBe(1);
    expect(hits).toEqual(['POST /api/v1/webhooks']);
    expect(output).toContain('Failed to create webhook: The URL must use https. (invalid_webhook)');
  }, 15000);

  it('shows the server\'s reason for a 500 too', async () => {
    await startApi({
      'POST /api/v1/ai/async': [500, { error: 'Failed to load workflow', message: 'An error occurred while fetching the workflow. Please try again.' }],
    });
    const { code, output } = await runCli(['trigger', '-w', 'wf']);
    expect(code).toBe(1);
    expect(output).toContain('Request failed: An error occurred while fetching the workflow. Please try again. (Failed to load workflow)');
    expect(output).not.toContain('status code 500');
  }, 15000);

  it('names the URL, not the page, when the server answers 404 with an HTML page', async () => {
    await startApi({
      'GET /api/v1/webhooks': [404, `<!doctype html><html><head><title>Page not found</title></head><body>${'x'.repeat(2000)}</body></html>`, 'text/html'],
    });
    const { code, output } = await runCli(['webhook', 'list']);
    expect(code).toBe(1);
    expect(output).toContain(`Failed to list webhooks: HTTP 404. Nothing answers at GET http://localhost:${api.address().port}/api/v1/webhooks: check the API URL`);
    expect(output).not.toContain('<html');
    expect(output).not.toContain('xxxx');
  }, 15000);
});

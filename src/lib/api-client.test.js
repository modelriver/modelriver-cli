// Mock fs to prevent reading from actual ~/.modelriver/config.json
jest.mock('fs', () => ({
    existsSync: jest.fn(() => false),
    readFileSync: jest.fn(() => '{}'),
    writeFileSync: jest.fn(),
    mkdirSync: jest.fn(),
}));

describe('ApiClient', () => {
    const originalEnv = process.env;

    beforeEach(() => {
        jest.resetModules();
        // Re-apply the mock after resetModules
        jest.doMock('fs', () => ({
            existsSync: jest.fn(() => false),
            readFileSync: jest.fn(() => '{}'),
            writeFileSync: jest.fn(),
            mkdirSync: jest.fn(),
        }));
        process.env = { ...originalEnv };
        // Clear any config env vars first
        delete process.env.MODELRIVER_API_KEY;
        // Then set a valid API key for tests that need it
        process.env.MODELRIVER_API_KEY = 'mr_live_validtestkey123';
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    describe('constructor validation', () => {
        it('should throw error when API key is missing', () => {
            delete process.env.MODELRIVER_API_KEY;
            const ApiClient = require('./api-client');

            expect(() => new ApiClient(null, 'https://api.modelriver.com'))
                .toThrow('API key is required');
        });

        it('should throw error for invalid API key format', () => {
            const ApiClient = require('./api-client');

            expect(() => new ApiClient('invalid-key-format', 'https://api.modelriver.com'))
                .toThrow('Invalid API key format');
        });

        it('should accept mr_live_ prefixed keys', () => {
            const ApiClient = require('./api-client');

            expect(() => new ApiClient('mr_live_abc123', 'https://api.modelriver.com'))
                .not.toThrow();
        });

        it('should accept mr_test_ prefixed keys', () => {
            const ApiClient = require('./api-client');

            expect(() => new ApiClient('mr_test_abc123', 'https://api.modelriver.com'))
                .not.toThrow();
        });
    });

    describe('apiPath detection', () => {
        it('should use /v1 for production URLs', () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');

            expect(client.apiPath).toBe('/v1');
        });

        it('should use /v1 for *.modelriver.com subdomains', () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://staging.modelriver.com');

            expect(client.apiPath).toBe('/v1');
        });

        it('should use /api/v1 for localhost', () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'http://localhost:4000');

            expect(client.apiPath).toBe('/api/v1');
        });

        it('uses /v1 for a self-hosted server on its own domain', () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://ai.example.com');

            expect(client.apiPath).toBe('/v1');
            expect(client.apiUrl).toBe('https://ai.example.com');
        });

        it('uses /v1 on 127.0.0.1 and ::1 only when the URL says so', () => {
            const ApiClient = require('./api-client');
            expect(new ApiClient('mr_live_test123', 'http://127.0.0.1:4000').apiPath).toBe('/api/v1');
            expect(new ApiClient('mr_live_test123', 'http://[::1]:4000').apiPath).toBe('/api/v1');
            const selfHosted = new ApiClient('mr_live_test123', 'http://localhost:8080/v1');
            expect(selfHosted.apiPath).toBe('/v1');
            expect(selfHosted.apiUrl).toBe('http://localhost:8080');
        });

        it('takes the API path from the URL when it ends with one', () => {
            const ApiClient = require('./api-client');
            const dev = new ApiClient('mr_live_test123', 'https://dev.example.com/api/v1/');
            expect(dev.apiPath).toBe('/api/v1');
            expect(dev.apiUrl).toBe('https://dev.example.com');
            expect(new ApiClient('mr_live_test123', 'https://dev.example.com/api').apiPath).toBe('/api/v1');
            expect(new ApiClient('mr_live_test123', 'https://ai.example.com/mr/v1').apiUrl).toBe('https://ai.example.com/mr');
        });

        it('connects a self-hosted server at <url>/v1/cli/connect', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://ai.example.com');
            client.client.post = jest.fn(async () => ({ status: 200, data: { ws_token: 't' } }));
            await client.connectCLI();
            expect(client.client.post).toHaveBeenCalledWith('/v1/cli/connect', {});
        });
    });

    describe('URL normalization', () => {
        it('should strip trailing slashes from API URL', () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com/');

            expect(client.apiUrl).toBe('https://api.modelriver.com');
        });
    });

    describe('API URL scheme', () => {
        it.each(['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000', 'https://api.modelriver.com'])(
            'accepts %s',
            (url) => {
                const ApiClient = require('./api-client');
                expect(() => new ApiClient('mr_live_test123', url)).not.toThrow();
            }
        );

        it.each(['http://api.modelriver.com', 'http://my-dev-server.local', 'http://10.0.0.5:4000', 'ftp://localhost', 'not-a-url'])(
            'refuses %s',
            (url) => {
                const ApiClient = require('./api-client');
                expect(() => new ApiClient('mr_live_test123', url)).toThrow(/API URL/);
            }
        );
    });

    describe('secrets in debug output', () => {
        it('never prints the API key or a prefix of it', async () => {
            process.env.DEBUG = '1';
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            const ApiClient = require('./api-client');
            const key = 'mr_live_abcdefghijklmnopqrstuvwxyz0123456789';
            const client = new ApiClient(key, 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({ status: 200, data: { ws_token: 't' } }));
            await client.connectCLI();

            const printed = log.mock.calls.flat().join('\n');
            expect(printed).not.toContain(key.slice(8, 20));
            log.mockRestore();
        });
    });

    describe('refusals', () => {
        it("connectCLI reports the server's message and code, and keeps the status", async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({
                status: 401,
                data: { error: 'API key is paused', code: 'api_key_paused', message: 'This API key is paused, so its requests are refused.' },
            }));
            const error = await client.connectCLI().catch((e) => e);
            expect(error.message).toBe('Failed to connect CLI: This API key is paused, so its requests are refused. (api_key_paused)');
            expect(error.status).toBe(401);
            expect(error.code).toBe('api_key_paused');
        });

        it('connectCLI reports cli_access_ended with its message', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({
                status: 403,
                data: { error: 'cli_access_ended', message: 'Create a new API key.' },
            }));
            await expect(client.connectCLI()).rejects.toThrow('Failed to connect CLI: Create a new API key. (cli_access_ended)');
        });

        it('webhook calls throw on a refusal instead of returning the error body', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            const refused = { status: 403, data: { error: 'project_protected', details: 'This project is protected' } };
            client.client.get = jest.fn(async () => refused);
            client.client.post = jest.fn(async () => refused);
            client.client.put = jest.fn(async () => refused);
            client.client.delete = jest.fn(async () => refused);
            await expect(client.listWebhooks()).rejects.toThrow('Failed to list webhooks: This project is protected (project_protected)');
            await expect(client.createWebhook({ url: 'https://x.example' })).rejects.toThrow(/Failed to create webhook/);
            await expect(client.updateWebhook('w1', {})).rejects.toThrow(/Failed to update webhook/);
            await expect(client.deleteWebhook('w1')).rejects.toThrow(/Failed to delete webhook/);
            await expect(client.getWebhook('w1')).rejects.toThrow(/Failed to get webhook/);
        });

        it('createAsyncRequest keeps the response on the error for callers that print it', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            const response = { status: 402, data: { error: 'api_key_budget_exceeded', message: 'This API key reached its spending limit', details: { limit_usd: '5.00' } } };
            client.client.post = jest.fn(async () => response);
            const error = await client.createAsyncRequest({ workflow: 'w' }).catch((e) => e);
            expect(error.response).toBe(response);
            expect(error.message).toBe('Request failed: This API key reached its spending limit (api_key_budget_exceeded)');
        });
    });

    describe('createToolSession', () => {
        it('POSTs to <apiPath>/cli/tool-sessions and returns the session', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            const session = { session_id: 'cts_abc', expires_at: '2026-11-15T00:00:00Z', channel: 'cli_tools:2b6f0c1e-uuid', project_id: 'p1' };
            client.client.post = jest.fn(async () => ({ status: 201, data: session }));

            await expect(client.createToolSession()).resolves.toEqual(session);
            expect(client.client.post).toHaveBeenCalledWith('/v1/cli/tool-sessions', {});
        });

        it('uses /api/v1 on localhost', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'http://localhost:4000');
            client.client.post = jest.fn(async () => ({ status: 201, data: { session_id: 'cts_1', channel: 'cli_tools:u1' } }));
            await client.createToolSession();
            expect(client.client.post).toHaveBeenCalledWith('/api/v1/cli/tool-sessions', {});
        });

        it('reports server errors', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({ status: 404, data: { error: 'hosted_tools_unavailable', message: 'Hosted tools are not available for this organization.' } }));
            await expect(client.createToolSession()).rejects.toThrow('Failed to open tool session: Hosted tools are not available for this organization.');
        });

        it('rejects a reply without a session_id', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({ status: 200, data: {} }));
            await expect(client.createToolSession()).rejects.toThrow(/session_id/);
        });

        it('rejects a reply without a cli_tools channel', async () => {
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');
            client.client.post = jest.fn(async () => ({ status: 201, data: { session_id: 'cts_1' } }));
            await expect(client.createToolSession()).rejects.toThrow(/cli_tools channel/);
        });
    });

    describe('sendCallback', () => {
        it('refuses to send the API key to another host', async () => {
            const axios = require('axios');
            const post = jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: {} });
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');

            await expect(client.sendCallback('https://attacker.example.com/v1/callback/abc', {}))
                .rejects.toThrow(/Refusing to send your API key to https:\/\/attacker\.example\.com/);
            await expect(client.sendCallback('http://api.modelriver.com/v1/callback/abc', {}))
                .rejects.toThrow(/Refusing/);
            await expect(client.sendCallback('https://api.modelriver.com.attacker.example/v1/callback/abc', {}))
                .rejects.toThrow(/Refusing/);
            expect(post).not.toHaveBeenCalled();
            post.mockRestore();
        });

        it('sends to the configured API host without following redirects', async () => {
            const axios = require('axios');
            const post = jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { ok: true } });
            const ApiClient = require('./api-client');
            const client = new ApiClient('mr_live_test123', 'https://api.modelriver.com');

            await client.sendCallback('https://api.modelriver.com/v1/callback/abc', { data: {} });
            expect(post).toHaveBeenCalledWith(
                'https://api.modelriver.com/v1/callback/abc',
                { data: {} },
                expect.objectContaining({
                    headers: expect.objectContaining({ Authorization: 'Bearer mr_live_test123' }),
                    maxRedirects: 0,
                })
            );
            post.mockRestore();
        });
    });
});

const {
  ApiError,
  checkResponse,
  describeApiError,
  describeApiErrorDetails,
  isAccessRefused,
  logApiError,
} = require('./api-errors');

describe('describeApiError', () => {
  it('shows the message with the code after it', () => {
    expect(describeApiError({ error: 'API key is paused', code: 'api_key_paused', message: 'Resume it.' }, 401))
      .toBe('Resume it. (api_key_paused)');
    expect(describeApiError({ error: 'cli_access_ended', message: 'Create a new API key.' }, 403))
      .toBe('Create a new API key. (cli_access_ended)');
  });

  it('reads the OpenAI-shaped body', () => {
    expect(describeApiError({ error: { message: 'Limit reached', code: 'api_key_budget_exceeded' } }, 402))
      .toBe('Limit reached (api_key_budget_exceeded)');
  });

  it('uses a webhook error\'s text details as its message', () => {
    expect(describeApiError({ error: 'project_protected', details: 'This project is protected' }, 403))
      .toBe('This project is protected (project_protected)');
    expect(describeApiErrorDetails({ error: 'project_protected', details: 'This project is protected' })).toBeNull();
  });

  it('falls back to the code, then the status', () => {
    expect(describeApiError({ error: 'not_found' }, 404)).toBe('not_found');
    expect(describeApiError('Forbidden', 403)).toBe('Forbidden');
    expect(describeApiError({}, 404)).toBe('HTTP 404');
    expect(describeApiError(undefined)).toBe('Unknown error');
  });

  it('never prints terminal control characters from the server', () => {
    expect(describeApiError({ message: '\u001b[31mred' }, 400)).toBe('\\u001b[31mred');
  });
});

describe('describeApiError: bodies that are not ModelRiver\'s', () => {
  it('shows a short text body and ignores a page', () => {
    expect(describeApiError('Forbidden\n', 403)).toBe('Forbidden');
    expect(describeApiError('<!doctype html><html><body>Not found</body></html>', 404)).toBe('HTTP 404');
    expect(describeApiError('  <html>', 502)).toBe('HTTP 502');
    expect(describeApiError('x'.repeat(301), 500)).toBe('HTTP 500');
    expect(describeApiError('', 502)).toBe('HTTP 502');
  });

  it('reads the server\'s default error body', () => {
    expect(describeApiError({ errors: { detail: 'Not Found' } }, 404)).toBe('Not Found');
    expect(describeApiError({ errors: { url: ['must be https'] } }, 422)).toBe('HTTP 422');
    expect(describeApiErrorDetails({ errors: { url: ['must be https'] } })).toBe('{"url":["must be https"]}');
    expect(describeApiErrorDetails({ errors: { detail: 'Not Found' } })).toBeNull();
    expect(describeApiError({ errors: ['a'] }, 400)).toBe('HTTP 400');
  });
});

describe('describeApiErrorDetails', () => {
  it('gives object details as JSON, and nothing for empty ones', () => {
    expect(describeApiErrorDetails({ details: { limit_usd: '5.00' } })).toBe('{"limit_usd":"5.00"}');
    expect(describeApiErrorDetails({ details: {} })).toBeNull();
    expect(describeApiErrorDetails({ message: 'x' })).toBeNull();
  });
});

describe('checkResponse / ApiError', () => {
  it('returns a 2xx response and throws on anything else', () => {
    const ok = { status: 201, data: {} };
    expect(checkResponse(ok, 'Failed')).toBe(ok);
    expect(() => checkResponse({ status: 307, data: '' }, 'Failed')).toThrow('Failed: HTTP 307');
    const error = (() => { try { checkResponse({ status: 401, data: { code: 'api_key_revoked', message: 'Revoked.' } }, 'Failed to connect CLI'); } catch (e) { return e; } })();
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe('Failed to connect CLI: Revoked. (api_key_revoked)');
    expect(error.status).toBe(401);
    expect(error.code).toBe('api_key_revoked');
  });

  it('keeps the reason on its own, for messages that say what was being done themselves', () => {
    const error = new ApiError('Failed to connect CLI', { status: 401, data: { code: 'api_key_paused', message: 'This API key is paused.' } });
    expect(error.reason).toBe('This API key is paused. (api_key_paused)');
  });

  it('names the URL for a 404 that is not the API\'s own', () => {
    const config = { method: 'post', baseURL: 'http://localhost:8080/', url: '/api/v1/cli/connect?x=1' };
    const page = new ApiError('Failed to connect CLI', { status: 404, data: '<html>…</html>', config });
    expect(page.message).toBe('Failed to connect CLI: HTTP 404. Nothing answers at POST http://localhost:8080/api/v1/cli/connect: ' +
      'check the API URL (a self-hosted server reached on localhost needs /v1 on the end)');
    const noRoute = new ApiError('Failed', { status: 404, data: { errors: { detail: 'Not Found' } }, config });
    expect(noRoute.message).toContain('Failed: Not Found. Nothing answers at POST http://localhost:8080/api/v1/cli/connect');
    // The API's own 404 (it has a code), another status, an absolute URL
    expect(new ApiError('Failed', { status: 404, data: { error: 'webhook_not_found' }, config }).message).toBe('Failed: webhook_not_found');
    expect(new ApiError('Failed', { status: 403, data: '<html>', config }).message).toBe('Failed: HTTP 403');
    expect(new ApiError('Failed', { status: 404, data: null, config: { method: 'get', baseURL: 'http://a', url: 'https://b.example/v1/x' } }).message)
      .toContain('Nothing answers at GET https://b.example/v1/x:');
    expect(new ApiError('Failed', { status: 404, data: null }).message).toBe('Failed: HTTP 404');
  });

  it('counts 401 and 403 as access refused, nothing else', () => {
    expect(isAccessRefused(new ApiError('x', { status: 401, data: {} }))).toBe(true);
    expect(isAccessRefused({ response: { status: 403 } })).toBe(true);
    expect(isAccessRefused(new ApiError('x', { status: 429, data: {} }))).toBe(false);
    expect(isAccessRefused(new Error('No response from server'))).toBe(false);
  });

  it('logApiError prints the reason, then the details', () => {
    const lines = [];
    logApiError({ error: (line) => lines.push(line) },
      new ApiError('Request failed', { status: 402, data: { error: 'api_key_budget_exceeded', message: 'Limit reached', details: { limit_usd: '5.00' } } }));
    expect(lines).toEqual(['Request failed: Limit reached (api_key_budget_exceeded)', 'Details: {"limit_usd":"5.00"}']);
  });
});

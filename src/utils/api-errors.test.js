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

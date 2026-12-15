const { plainText } = require('./tool-approvals');

/**
 * The parts of an error body ModelRiver sends. Its shapes:
 * - `{error: "<code or short text>", code?, message?, details?}` (most of the API)
 * - `{error: "<code>", details: "<text>"}` (webhooks)
 * - `{error: {message, code, type}}` (the OpenAI-compatible endpoints)
 * - a plain string (a proxy's "Forbidden")
 * @param {*} data - response body
 * @returns {{message: string|null, code: string|null, details: *}}
 */
function errorParts(data) {
  if (typeof data === 'string') return { message: data || null, code: null, details: null };
  if (!data || typeof data !== 'object') return { message: null, code: null, details: null };

  const nested = data.error && typeof data.error === 'object' ? data.error : null;
  let message = stringOrNull(data.message) || stringOrNull(nested && nested.message);
  const code = stringOrNull(data.code) ||
    stringOrNull(typeof data.error === 'string' ? data.error : null) ||
    stringOrNull(nested && (nested.code || nested.type));
  let details = data.details;

  // Webhook errors put their explanation in "details"
  if (!message && typeof details === 'string') {
    message = details;
    details = null;
  }
  return { message, code, details };
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * One line saying why the server refused: its message, then its error code
 * in brackets when that adds something. Text from the server is shown as
 * plain text (no terminal control characters).
 * @param {*} data - response body
 * @param {number} [status]
 * @returns {string}
 */
function describeApiError(data, status) {
  const { message, code } = errorParts(data);
  if (message && code && code !== message) return `${plainText(message)} (${plainText(code)})`;
  if (message || code) return plainText(message || code);
  return status ? `HTTP ${status}` : 'Unknown error';
}

/**
 * The body's details, as one line of JSON, or null when there are none.
 * @param {*} data - response body
 * @returns {string|null}
 */
function describeApiErrorDetails(data) {
  const { details } = errorParts(data);
  if (details === null || details === undefined || details === '') return null;
  if (typeof details === 'object' && Object.keys(details).length === 0) return null;
  return plainText(details);
}

/**
 * A refused API request. `message` reads "<what>: <the server's reason>";
 * `response` is the axios response, `status` and `code` are copied from it.
 */
class ApiError extends Error {
  constructor(what, response) {
    super(`${what}: ${describeApiError(response && response.data, response && response.status)}`);
    this.name = 'ApiError';
    this.response = response;
    this.status = response ? response.status : undefined;
    this.code = errorParts(response && response.data).code;
  }
}

/**
 * Return the response, or throw an ApiError when its status is not 2xx.
 * (The API client accepts every status below 500, so 3xx and 4xx land here.)
 * @param {object} response - axios response
 * @param {string} what - what was being done, e.g. "Failed to list webhooks"
 * @returns {object} the response
 */
function checkResponse(response, what) {
  if (!response || response.status < 200 || response.status >= 300) {
    throw new ApiError(what, response || { status: 0, data: null });
  }
  return response;
}

/**
 * Print an error from an API call: the reason, then the details if any.
 * @param {object} logger - Logger
 * @param {Error} error
 */
function logApiError(logger, error) {
  logger.error(error.message);
  const details = error.response ? describeApiErrorDetails(error.response.data) : null;
  if (details) logger.error(`Details: ${details}`);
}

/**
 * Is this a refusal of the API key itself (revoked, expired, paused, unknown,
 * or its owner no longer in the organization)? Trying again won't help.
 * @param {Error} error
 * @returns {boolean}
 */
function isAccessRefused(error) {
  const status = error && (error.status || (error.response && error.response.status));
  return status === 401 || status === 403;
}

module.exports = {
  ApiError,
  apiErrorParts: errorParts,
  checkResponse,
  describeApiError,
  describeApiErrorDetails,
  isAccessRefused,
  logApiError,
};

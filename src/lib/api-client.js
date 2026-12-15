const axios = require('axios');
const config = require('./config');
const { checkApiUrl, apiPathFor } = require('../utils/url-helpers');
const { ApiError, checkResponse } = require('../utils/api-errors');

// A hosted-tools call id, as ModelRiver makes them (Signing.call_id/4).
const TOOL_CALL_ID = /^tc_[0-9a-f]{24}$/;

/**
 * Throw unless this is a tool call id, so nothing else ends up in the URL.
 * @param {string} callId
 */
function checkToolCallId(callId) {
  if (typeof callId !== 'string' || !TOOL_CALL_ID.test(callId)) {
    const shown = typeof callId === 'string' ? JSON.stringify(callId.slice(0, 80)) : String(callId);
    throw new Error(`${shown} is not a tool call id (expected "tc_" followed by 24 hex characters)`);
  }
}

function createAuthHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
}

class ApiClient {
  constructor(apiKey = null, apiUrl = null) {
    this.apiKey = apiKey || config.getApiKey();
    if (!this.apiKey) {
      throw new Error('API key is required. Set MODELRIVER_API_KEY env var or use --api-key flag.');
    }

    // Validate API key format
    if (!this.apiKey.startsWith('mr_live_') && !this.apiKey.startsWith('mr_test_')) {
      throw new Error('Invalid API key format. API keys must start with "mr_live_" or "mr_test_".');
    }

    // Throws unless the URL is https (http is allowed only for localhost).
    const givenUrl = apiUrl || config.getApiUrl();
    this.apiUrl = checkApiUrl(givenUrl);

    // /v1 on a production server (cloud or self-hosted), /api/v1 on a
    // development server; see apiPathFor.
    this.apiPath = apiPathFor(givenUrl);

    this.client = axios.create({
      baseURL: this.apiUrl,
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      validateStatus: function (status) {
        return status < 500; // Don't throw on 4xx errors, we'll handle them
      }
    });

    // axios throws for a 5xx with only the status in its message: give
    // those the server's reason too.
    this.client.interceptors.response.use(undefined, (error) => {
      if (error && error.response && !(error instanceof ApiError)) {
        throw new ApiError('Request failed', error.response);
      }
      throw error;
    });
  }


  /**
   * Create async AI request
   * @param {object} payload - Request payload {workflow, messages, format?}
   * @returns {Promise<object>} - Response with channel_id, ws_token, etc.
   */
  async createAsyncRequest(payload) {
    const response = await this.client.post(`${this.apiPath}/ai/async`, payload);
    return checkResponse(response, 'Request failed').data;
  }

  /**
   * Get reconnect token for existing channel
   * @param {string} channelId - Channel ID
   * @returns {Promise<object>} - Response with ws_token
   */
  async reconnectAsync(channelId) {
    const response = await this.client.post(`${this.apiPath}/ai/reconnect`, {
      channel_id: channelId
    });
    return checkResponse(response, 'Failed to reconnect').data;
  }

  /**
   * List all webhooks for the project
   * @returns {Promise<Array>} - Array of webhook objects
   */
  async listWebhooks() {
    const response = await this.client.get(`${this.apiPath}/webhooks`);
    const webhooks = checkResponse(response, 'Failed to list webhooks').data.webhooks;
    return Array.isArray(webhooks) ? webhooks : [];
  }

  /**
   * Get a specific webhook
   * @param {string} webhookId - Webhook ID
   * @returns {Promise<object>} - Webhook object
   */
  async getWebhook(webhookId) {
    const response = await this.client.get(`${this.apiPath}/webhooks/${encodeURIComponent(webhookId)}`);
    return checkResponse(response, 'Failed to get webhook').data;
  }

  /**
   * Create a new webhook
   * @param {object} webhook - {url, description?, secret?}
   * @returns {Promise<object>} - Created webhook with secret
   */
  async createWebhook(webhook) {
    const response = await this.client.post(`${this.apiPath}/webhooks`, webhook);
    return checkResponse(response, 'Failed to create webhook').data;
  }

  /**
   * Update a webhook
   * @param {string} webhookId - Webhook ID
   * @param {object} updates - {url?, description?, enabled?, secret?}
   * @returns {Promise<object>} - Updated webhook
   */
  async updateWebhook(webhookId, updates) {
    const response = await this.client.put(`${this.apiPath}/webhooks/${encodeURIComponent(webhookId)}`, updates);
    return checkResponse(response, 'Failed to update webhook').data;
  }

  /**
   * Delete a webhook
   * @param {string} webhookId - Webhook ID
   * @returns {Promise<void>}
   */
  async deleteWebhook(webhookId) {
    const response = await this.client.delete(`${this.apiPath}/webhooks/${encodeURIComponent(webhookId)}`);
    checkResponse(response, 'Failed to delete webhook');
  }

  /**
   * Connect CLI and get WebSocket token
   * @returns {Promise<object>} - {ws_token, websocket_url, project_id, user_id, channel}
   */
  async connectCLI() {
    const url = `${this.apiPath}/cli/connect`;
    if (process.env.DEBUG || this.verbose) {
      console.log('[DEBUG] Making request to:', `${this.apiUrl}${url}`);
    }

    let response;
    try {
      response = await this.client.post(url, {});
    } catch (error) {
      if (error.response) {
        // 5xx: axios throws for those
        throw new ApiError('Failed to connect CLI', error.response);
      } else if (error.request) {
        throw new Error('Failed to connect CLI: No response from server. Is the backend running?');
      }
      throw new Error(`Failed to connect CLI: ${error.message}`);
    }

    // A 401 or 403 here (key revoked, expired or paused; its owner left the
    // organization) carries the server's explanation, shown as it is.
    return checkResponse(response, 'Failed to connect CLI').data;
  }

  /**
   * Open a CLI tool session. Tool calls for this session are sent to the CLI
   * over the WebSocket channel the response names.
   * @returns {Promise<object>} - {session_id (the cts_ token), channel, expires_at, project_id}
   */
  async createToolSession() {
    const url = `${this.apiPath}/cli/tool-sessions`;
    let response;
    try {
      response = await this.client.post(url, {});
    } catch (error) {
      if (error.response) {
        response = error.response;
      } else if (error.request) {
        throw new Error('Failed to open tool session: No response from server. Is the backend running?');
      } else {
        throw new Error(`Failed to open tool session: ${error.message}`);
      }
    }

    checkResponse(response, 'Failed to open tool session');

    const data = response.data || {};
    if (typeof data.session_id !== 'string' || !data.session_id) {
      throw new Error('Failed to open tool session: the server did not return a session_id');
    }
    if (typeof data.channel !== 'string' || !data.channel.startsWith('cli_tools:')) {
      throw new Error('Failed to open tool session: the server did not return a cli_tools channel');
    }
    return data;
  }

  /**
   * Read a hosted-tools call waiting for approval: its prompt and the
   * arguments the developer chose to show.
   * GET /v1/ai/tool-calls/:call_id
   * @param {string} callId - tc_…
   * @returns {Promise<object>} - Axios response {status, data, headers}; 4xx don't throw
   */
  async getToolCall(callId) {
    checkToolCallId(callId);
    return this.client.get(`${this.apiPath}/ai/tool-calls/${encodeURIComponent(callId)}`, {
      maxRedirects: 0,
    });
  }

  /**
   * Approve or decline a hosted-tools call for its end user.
   * POST /v1/ai/tool-calls/:call_id/approve | reject
   * @param {string} callId - tc_…
   * @param {"approve"|"reject"} decision
   * @param {string} endUserId - must be the request's end_user.id
   * @returns {Promise<object>} - Axios response {status, data, headers}; 4xx don't throw
   */
  async decideToolCall(callId, decision, endUserId) {
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error(`Unknown decision "${decision}"`);
    }
    checkToolCallId(callId);
    return this.client.post(
      `${this.apiPath}/ai/tool-calls/${encodeURIComponent(callId)}/${decision}`,
      { end_user: { id: endUserId } },
      { maxRedirects: 0 }
    );
  }

  /**
   * Is this URL on the configured API host (same scheme, host and port)?
   * @param {string} url
   * @returns {boolean}
   */
  isApiOrigin(url) {
    try {
      return new URL(url).origin === new URL(this.apiUrl).origin;
    } catch (error) {
      return false;
    }
  }

  /**
   * Send an event-driven callback to complete a pending channel.
   * @param {string} callbackUrl - Full callback URL from webhook payload
   * @param {object} body - Callback payload { data?, task_id?, metadata? }
   * @returns {Promise<object>} - Axios-like response { status, data }
   */
  async sendCallback(callbackUrl, body) {
    // The API key goes only to the configured API host, never to a URL taken
    // from a webhook payload that points somewhere else.
    if (!this.isApiOrigin(callbackUrl)) {
      let origin = callbackUrl;
      try { origin = new URL(callbackUrl).origin; } catch (error) { /* keep as given */ }
      throw new Error(
        `Refusing to send your API key to ${origin}: callback URLs must be on the configured API host (${new URL(this.apiUrl).origin}). ` +
        'Use --channel-id, or set --api-url to match.'
      );
    }

    const response = await axios.post(callbackUrl, body, {
      headers: createAuthHeaders(this.apiKey),
      maxRedirects: 0,
      validateStatus: (status) => status < 500,
    });

    return response;
  }
}

module.exports = ApiClient;
module.exports.TOOL_CALL_ID = TOOL_CALL_ID;
module.exports.checkToolCallId = checkToolCallId;



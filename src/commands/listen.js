const express = require('express');
const ApiClient = require('../lib/api-client');
const CLIWebSocketClient = require('../lib/cli-websocket-client');
const WebhookVerifier = require('../lib/webhook-verifier');
const Logger = require('../utils/logger');
const Formatter = require('../utils/formatter');
const { parseForwardUrl } = require('../utils/url-helpers');
const { maskSecret } = require('../utils/secrets');
const { plainText } = require('../utils/tool-approvals');
const {
  printWebhookDetails,
  resolveCallbackUrl,
} = require('../utils/webhook-payload');

async function listenCommand(options) {
  let { apiKey, apiUrl, print, port, verbose, forward, forwardUrl } = options;
  const forwardOnly = forward === true;

  const spinner = Logger.spinner('Setting up webhook forwarding...');
  spinner.start();

  let apiClient;
  let wsClient;
  let localPort = port || 3001;
  let webhookSecret = null;

  try {
    // Validate API key
    if (!apiKey) {
      const config = require('../lib/config');
      apiKey = config.getApiKey();
      // Say so when the key is the folder's, not the one saved by login: the
      // project it belongs to is the one whose webhooks arrive here.
      if (apiKey && !process.env.MODELRIVER_API_KEY && apiKey === config.getLocalRcApiKey()) {
        Logger.warning(`\n> Using the API key from ${config.getLocalRcPath()} (not the one saved by "modelriver login").`);
      }
    }

    if (!apiKey) {
      spinner.fail('API key is required');
      Logger.error('API key is not set. Please set MODELRIVER_API_KEY environment variable or use --api-key flag.');

      // Check if this is localhost for better error message
      const isLocalhost = apiUrl && (
        apiUrl.includes('localhost') ||
        apiUrl.includes('127.0.0.1') ||
        apiUrl.includes('0.0.0.0')
      );

      if (isLocalhost) {
        Logger.warning('\n> Quick fix for localhost:');
        Logger.warning('> 1. Log in at http://localhost:4000');
        Logger.warning('> 2. Create a project if you don\'t have one');
        Logger.warning('> 3. Go to Project Settings > API Keys and create a new key');
        Logger.warning('> 4. Or run this script to create a test key:');
        Logger.warning('>    mix run scripts/create_test_api_key.exs USER_EMAIL');
        Logger.warning('> 5. Then set it:');
        Logger.warning('>    export MODELRIVER_API_KEY=your_key_here');
      } else {
        Logger.warning('\n> To fix this:');
        Logger.warning('> 1. Set MODELRIVER_API_KEY environment variable:');
        Logger.warning('>    export MODELRIVER_API_KEY=mr_live_YOUR_KEY');
        Logger.warning('> 2. Or use --api-key flag:');
        Logger.warning('>    modelriver listen --api-key mr_live_YOUR_KEY');
        Logger.warning('> 3. Get your API key from https://console.modelriver.com');
      }
      process.exit(1);
    }

    // Validate API key format
    if (!apiKey.startsWith('mr_live_') && !apiKey.startsWith('mr_test_')) {
      spinner.fail('Invalid API key format');
      Logger.error('API key must start with "mr_live_" or "mr_test_".');
      Logger.warning('> Make sure you copied the full API key from the dashboard');
      process.exit(1);
    }

    apiClient = new ApiClient(apiKey, apiUrl);

    // Debug: Show API key info if verbose
    if (verbose) {
      Logger.info(`> API URL: ${apiClient.apiUrl}`);
      Logger.info(`> API Path: ${apiClient.apiPath}`);
      Logger.info(`> API Key: ${maskSecret(apiKey)}`);
    }

    // Step 1: Get CLI WebSocket token
    spinner.text = 'Connecting to ModelRiver...';

    const connectResponse = await apiClient.connectCLI();
    const { ws_token, websocket_url, user_id, channel } = connectResponse;

    spinner.text = 'Connecting to WebSocket...';

    // Step 2: Connect to WebSocket
    wsClient = new CLIWebSocketClient(websocket_url, ws_token, verbose || false, {
      // Each reconnect asks for a new token, which also says when the API
      // key no longer gives access (then forwarding stops).
      refreshToken: () => apiClient.connectCLI(),
      maxReconnectAttempts: Infinity,
    });

    try {
      await wsClient.connect();
    } catch (error) {
      spinner.fail('WebSocket connection failed');
      Logger.error(error.message);
      process.exit(1);
    }

    spinner.text = 'Joining webhook channel...';

    // Step 3: Join CLI webhook channel
    try {
      await wsClient.joinChannel(channel);
    } catch (error) {
      spinner.fail('Failed to join channel');
      Logger.error(error.message);
      wsClient.close();
      process.exit(1);
    }

    // Where webhooks go: the forward URL, or the local server's default path
    const forwardTarget = () => parseForwardUrl(forwardUrl) || {
      hostname: 'localhost',
      port: localPort,
      path: '/webhook/modelriver',
      protocol: 'http'
    };

    // Step 4: ModelRiver sends events over this connection only for the
    // project's webhooks with delivery type "cli" ("Localhost (CLI)" in the
    // console). Check there is one, so a quiet terminal isn't a mystery.
    // (The API never returns webhook secrets, so payloads are shown with
    // their signature unchecked.)
    let cliWebhookMissing = false;
    try {
      const webhooks = await apiClient.listWebhooks();
      cliWebhookMissing = !webhooks.some((w) => w.delivery_type === 'cli' && w.enabled !== false);
    } catch (error) {
      Logger.warning(`> Could not check the project's webhooks: ${error.message}`);
    }

    spinner.succeed('Webhook forwarding active');

    Logger.success('\n> Ready! ModelRiver webhook forwarding is active');
    Logger.info(`> User ID: ${user_id}`);
    Logger.info(`> Channel: ${channel}`);
    Logger.info(`> Local port: ${localPort}`);
    if (cliWebhookMissing) {
      Logger.warning('> This project has no enabled webhook with delivery "Localhost (CLI)", so no events will arrive here.');
      Logger.warning('> Add one in the ModelRiver console: Webhooks > Create webhook > Webhook Type: Localhost (CLI).');
    }
    Logger.warning('> Press Ctrl+C to stop forwarding\n');

    // Step 5: Start local Express server (only if not forwarding to external server)
    let server = null;
    if (!forwardOnly) {
      const app = express();
      app.use(express.json());

      // Express 5 no longer accepts '*' as a path; app.use matches every path.
      app.use((req, res, next) => {
        if (req.method !== 'POST') return next();

        const signature = req.headers['x-modelriver-signature'];
        const timestamp = req.headers['x-modelriver-timestamp'];
        const webhookIdHeader = req.headers['x-modelriver-webhook-id'];

        // Express 5 leaves req.body undefined when no JSON body was parsed.
        const body = req.body || {};
        const { channel_id, timestamp: payloadTimestamp, data } = body;

        // Verify signature if we have a secret
        let isValid = null;
        if (webhookSecret && signature && timestamp && data) {
          isValid = WebhookVerifier.verify(
            signature,
            data,
            webhookSecret,
            timestamp
          );
        }

        // Skip printing when this request came from our own WebSocket forwarder
        // (already printed in the WebSocket handler). Still print external POSTs.
        const isInternalForward = req.headers['x-modelriver-cli-internal'] === '1';
        if (print && !isInternalForward) {
          printWebhookDetails(
            {
              channel_id,
              data,
              callback_url: body.callback_url || resolveCallbackUrl(body),
            },
            {
              Logger,
              Formatter,
              WebhookVerifier,
              webhookSecret,
              signature,
              timestamp: payloadTimestamp || timestamp,
              apiKey,
              label: 'Webhook received (local server)',
            }
          );
        }

        // Always return 200 to acknowledge receipt
        res.status(200).json({ received: true, verified: isValid });
      });

      // Express 5 calls this on errors too (e.g. EADDRINUSE); the 'error'
      // handler below reports those.
      server = app.listen(localPort, 'localhost', (error) => {
        if (error) return;
        Logger.success(`> Local server listening on http://localhost:${localPort}/webhook`);
      });

      server.on('error', (error) => {
        if (error.code === 'EADDRINUSE') {
          spinner.fail(`Port ${localPort} is already in use`);
          Logger.error(`Another process is listening on port ${localPort}.`);
          Logger.warning(`> Use a different port: modelriver listen --print --port ${Number(localPort) + 1}`);
          Logger.warning('> Or stop the other process and try again');
          if (wsClient) {
            wsClient.close();
          }
          process.exit(1);
        }

        Logger.error(`Local server error: ${error.message}`);
        if (wsClient) {
          wsClient.close();
        }
        process.exit(1);
      });
    } else {
      const t = forwardTarget();
      Logger.success(`> Forwarding webhooks to ${t.protocol}://${t.hostname}:${t.port}${t.path}`);
    }

    // Step 6: Listen for webhook events from WebSocket
    wsClient.onWebhook((webhookPayload) => {
      const { channel_id, timestamp, data, signature } = webhookPayload;

      if (print) {
        printWebhookDetails(webhookPayload, {
          Logger,
          Formatter,
          WebhookVerifier,
          webhookSecret,
          signature,
          timestamp,
          apiKey,
          label: 'Webhook received via WebSocket',
        });
      }

      // Forward to local server
      const http = require('http');
      const https = require('https');
      const postData = JSON.stringify({
        channel_id,
        timestamp,
        callback_url: resolveCallbackUrl(webhookPayload),
        data,
      });

      const parsedUrl = forwardTarget();

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
          'X-ModelRiver-Signature': signature || '',
          'X-ModelRiver-Timestamp': timestamp.toString(),
          'X-ModelRiver-Webhook-Id': webhookPayload.webhook_id || '',
          'X-ModelRiver-CLI-Internal': '1',
        }
      };

      // Use https or http based on protocol
      const requestModule = parsedUrl.protocol === 'https' ? https : http;
      const targetUrl = `${parsedUrl.protocol}://${parsedUrl.hostname}:${parsedUrl.port}${parsedUrl.path}`;

      const req = requestModule.request(options, (res) => {
        // Webhook forwarded successfully
        if (print) {
          Logger.info(`  → Forwarded to ${targetUrl} (status: ${res.statusCode})`);
        }
      });

      req.on('error', (error) => {
        Logger.error(`Failed to forward webhook to ${targetUrl}: ${error.message}`);
      });

      req.write(postData);
      req.end();
    });

    // Handle WebSocket close
    wsClient.onClose((code, reason) => {
      Logger.warning(`\n> WebSocket connection closed (code: ${code})`);
      if (reason) {
        Logger.warning(`> Reason: ${reason}`);
      }
    });

    // Cleanup on exit
    const cleanup = async () => {
      Logger.warning('\n\n> Cleaning up...');
      try {
        if (wsClient) {
          wsClient.close();
          Logger.info('> WebSocket connection closed');
        }
      } catch (error) {
        Logger.error(`> Failed to cleanup: ${error.message}`);
      }
      if (server) {
        server.close();
      }
      process.exit(0);
    };

    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);

    // Stop, rather than keep a local server up that no webhook reaches.
    const stop = (message) => {
      Logger.error(`\n> ${message}`);
      if (wsClient) wsClient.close();
      if (server) server.close();
      process.exit(1);
    };

    wsClient.onClient('close', (code, _reason, willReconnect) => {
      if (willReconnect || wsClient.closing) return;
      stop('Webhook forwarding stopped: the connection to ModelRiver closed. Run the command again to resume.');
    });

    wsClient.onClient('access_ended', (error) => {
      stop(`Webhook forwarding stopped: ModelRiver ended this connection. ${error.reason || error.message}`);
    });

    wsClient.onClient('reconnect_failed', () => {
      stop('Webhook forwarding stopped: could not reconnect to ModelRiver. Run the command again to resume.');
    });

    wsClient.onClient('rejoin_error', (_topic, error) => {
      stop(`Webhook forwarding stopped: could not rejoin the webhook channel (${error.message}).`);
    });

  } catch (error) {
    spinner.fail('Failed to setup webhook forwarding');
    Logger.error(error.message);

    // Provide helpful error messages
    if (error.message.includes('API key is required')) {
      Logger.warning('\n> To fix this:');
      Logger.warning('> 1. Set MODELRIVER_API_KEY environment variable:');
      Logger.warning('>    export MODELRIVER_API_KEY=mr_live_YOUR_KEY');
      Logger.warning('> 2. Or use --api-key flag:');
      Logger.warning('>    modelriver listen --api-key mr_live_YOUR_KEY');
      Logger.warning('> 3. Create an API key in the ModelRiver dashboard if you don\'t have one');
    } else if (error.message.includes('Invalid API key format')) {
      Logger.warning('\n> API keys must start with "mr_live_" or "mr_test_"');
      Logger.warning('> Example: mr_live_abc123...');
    } else if (error.response && (error.response.status === 401 || error.response.status === 403)) {
      // The server's reason (revoked, expired, paused, owner left) is in the message above
      Logger.warning('\n> Check the API key on the API keys page in the ModelRiver console.');
    }

    if (verbose && error.response?.data) {
      Logger.error(`\nServer response (HTTP ${error.response.status}): ${plainText(JSON.stringify(error.response.data, null, 2))}`);
    }
    if (wsClient) {
      wsClient.close();
    }
    process.exit(1);
  }
}

module.exports = { listenCommand };



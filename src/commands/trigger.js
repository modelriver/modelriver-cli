const ApiClient = require('../lib/api-client');
const Logger = require('../utils/logger');
const Formatter = require('../utils/formatter');
const { maskSecret } = require('../utils/secrets');
const { logApiError } = require('../utils/api-errors');

async function triggerCommand(options) {
  const { workflow, message, payload, webhookUrl, apiKey, apiUrl, printChannel, showSecret } = options;

  if (!workflow && !payload) {
    Logger.error('Error: --workflow or --payload is required');
    process.exit(1);
  }

  let spinner = null;
  try {
    const apiClient = new ApiClient(apiKey, apiUrl);

    spinner = Logger.spinner('Sending async request...');
    spinner.start();

    const requestPayload = payload
      ? JSON.parse(payload)
      : {
          workflow,
          messages: [{ role: 'user', content: message || 'Test from CLI' }]
        };

    // Allow --workflow with --payload when payload omits workflow
    if (workflow && !requestPayload.workflow) {
      requestPayload.workflow = workflow;
    }

    if (!requestPayload.workflow) {
      spinner.fail('Workflow required');
      Logger.error('Provide --workflow or include "workflow" in --payload JSON');
      process.exit(1);
    }

    // The webhook goes first, so this request's response is delivered to it.
    let webhookResponse = null;
    if (webhookUrl) {
      spinner.text = 'Creating webhook...';
      try {
        webhookResponse = await apiClient.createWebhook({
          url: webhookUrl,
          description: 'CLI test webhook'
        });
      } catch (error) {
        spinner.fail('Failed to create webhook; the request was not sent');
        logApiError(Logger, error);
        process.exit(1);
      }
      spinner.text = 'Sending async request...';
    }

    let response;
    try {
      response = await apiClient.createAsyncRequest(requestPayload);
    } catch (error) {
      // No request, so nothing for the new webhook to receive: take it away again
      if (webhookResponse && webhookResponse.id) {
        spinner.fail('Async request failed');
        try {
          await apiClient.deleteWebhook(webhookResponse.id);
          Logger.info('> The webhook created for this request was deleted again.');
        } catch (deleteError) {
          Logger.warning(`> Webhook ${webhookResponse.id} was created and could not be deleted: delete it in the ModelRiver console (Webhooks).`);
        }
      }
      throw error;
    }

    spinner.succeed('Async request created');

    if (printChannel || !webhookUrl) {
      Logger.section('Channel Details');
      console.log(Formatter.json({
        channel_id: response.channel_id,
        project_id: response.project_id,
        websocket_url: response.websocket_url,
        websocket_channel: response.websocket_channel,
        status: response.status
      }));
    }

    if (webhookResponse) {
      Logger.section('Webhook');
      Logger.success(`\n> Webhook ID: ${webhookResponse.id}`);
      if (showSecret) {
        Logger.warning(`> Secret: ${webhookResponse.secret}`);
        Logger.warning('> Save this secret - it won\'t be shown again!');
      } else {
        Logger.warning(`> Secret: ${maskSecret(webhookResponse.secret)} (hidden; run with --show-secret to print it once)`);
      }
      Logger.info(`\n> Response will be sent to: ${webhookUrl}`);
      Logger.warning('> The webhook stays registered: it receives every response of this project until you delete it in the ModelRiver console (Webhooks).');
    } else {
      Logger.info('\n> Use --webhook-url to automatically receive responses via webhook');
      Logger.info('> Or use "modelriver websocket" to connect and receive responses');
      Logger.info('> For event-driven workflows, complete with: modelriver callback --channel-id <id> --data \'{...}\'');
    }

  } catch (error) {
    if (spinner && spinner.isSpinning) spinner.fail('Async request failed');
    logApiError(Logger, error);
    process.exit(1);
  }
}

module.exports = { triggerCommand };



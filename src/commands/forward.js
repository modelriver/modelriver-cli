const config = require('../lib/config');
const Logger = require('../utils/logger');
const { extractPort } = require('../utils/url-helpers');
const { listenCommand } = require('./listen');

/**
 * Forward command - simplified webhook forwarding using saved config
 * This is a user-friendly shortcut for: modelriver listen --forward --print
 */
async function forwardCommand(options) {
    const { port, verbose } = options;

    // Saved configuration, unless -k / --api-url were given
    const apiKey = options.apiKey || config.getApiKey();
    let forwardUrl = config.getForwardUrl();

    if (!apiKey) {
        Logger.error('No API key configured.');
        Logger.info('Run "modelriver login" first to configure your credentials.');
        process.exit(1);
    }

    if (!forwardUrl) {
        Logger.error('No forward URL configured.');
        Logger.info('Run "modelriver login" first to configure your forward URL.');
        process.exit(1);
    }

    // Check if env var is overriding the config
    if (process.env.MODELRIVER_API_KEY && !options.apiKey) {
        Logger.warning('NOTICE: Using API key from MODELRIVER_API_KEY environment variable.');
        Logger.warning('This overrides your logged-in user configuration.');
        Logger.warning('Run `unset MODELRIVER_API_KEY` to use your saved login credentials.\n');
    }

    // --port replaces the saved URL's port; otherwise the URL's own is used
    let targetPort = port ? Number(port) : null;
    if (port && (!/^\d+$/.test(String(port)) || targetPort < 1 || targetPort > 65535)) {
        Logger.error(`Invalid --port "${port}": use a number from 1 to 65535.`);
        process.exit(1);
    }
    if (targetPort) {
        forwardUrl = withPort(forwardUrl, targetPort);
    } else {
        targetPort = extractPort(forwardUrl) || 4000;
    }

    Logger.info(`Using saved configuration:`);
    Logger.info(`  Forward URL: ${forwardUrl}`);
    Logger.info(`  Target Port: ${targetPort}`);
    console.log('');

    // Call listen command with forward options
    await listenCommand({
        apiKey,
        apiUrl: options.apiUrl || config.getApiUrl(),
        port: targetPort,
        forwardUrl: forwardUrl,
        forward: true,
        print: true,
        verbose
    });
}

/**
 * The URL with its port replaced (a URL without a scheme is taken as http).
 * @param {string} url
 * @param {number} port
 * @returns {string}
 */
function withPort(url, port) {
    try {
        const parsed = new URL(/^https?:\/\//.test(url) ? url : `http://${url}`);
        parsed.port = String(port);
        return parsed.toString();
    } catch (error) {
        return url;
    }
}

module.exports = { forwardCommand };

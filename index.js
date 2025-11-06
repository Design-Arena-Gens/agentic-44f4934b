const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const fs = require('fs-extra');
const path = require('path');

// Configuration
const CONFIG_PATH = path.join(__dirname, 'config.json');
const SESSION_PATH = path.join(__dirname, '.wwebjs_auth');
const MEDIA_PATH = path.join(__dirname, 'media_temp');

class WhatsAppRelayerBot {
  constructor() {
    this.config = null;
    this.client = null;
    this.stats = {
      messagesRelayed: 0,
      errors: 0,
      startTime: new Date()
    };
  }

  async initialize() {
    try {
      // Load configuration
      await this.loadConfig();

      // Ensure media temp directory exists
      await fs.ensureDir(MEDIA_PATH);

      // Initialize WhatsApp client
      this.client = new Client({
        authStrategy: new LocalAuth({
          dataPath: SESSION_PATH
        }),
        puppeteer: {
          headless: true,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
          ]
        }
      });

      // Setup event handlers
      this.setupEventHandlers();

      // Initialize client
      await this.client.initialize();

      this.log('Bot initialized successfully');
    } catch (error) {
      this.logError('Initialization failed', error);
      throw error;
    }
  }

  async loadConfig() {
    try {
      if (!await fs.pathExists(CONFIG_PATH)) {
        throw new Error('config.json not found. Please create configuration file.');
      }

      const configData = await fs.readFile(CONFIG_PATH, 'utf8');
      this.config = JSON.parse(configData);

      if (!this.config.groupMapping || Object.keys(this.config.groupMapping).length === 0) {
        throw new Error('No group mappings found in config.json');
      }

      this.log(`Loaded ${Object.keys(this.config.groupMapping).length} group mappings`);
    } catch (error) {
      this.logError('Failed to load config', error);
      throw error;
    }
  }

  setupEventHandlers() {
    // QR Code generation
    this.client.on('qr', (qr) => {
      this.log('QR Code received. Scan with WhatsApp:');
      qrcode.generate(qr, { small: true });
    });

    // Authentication
    this.client.on('authenticated', () => {
      this.log('Authentication successful');
    });

    // Ready state
    this.client.on('ready', async () => {
      this.log('Bot is ready and connected!');
      await this.listMonitoredGroups();
    });

    // Message received - Core relay logic
    this.client.on('message_create', async (message) => {
      await this.handleMessage(message);
    });

    // Disconnection handling
    this.client.on('disconnected', (reason) => {
      this.log(`Client disconnected: ${reason}`);
      this.log('Attempting to reconnect...');
      setTimeout(() => this.initialize(), 5000);
    });

    // Error handling
    this.client.on('auth_failure', (msg) => {
      this.logError('Authentication failure', msg);
    });

    this.client.on('error', (error) => {
      this.logError('Client error', error);
    });
  }

  async handleMessage(message) {
    try {
      const chat = await message.getChat();

      // Only process group messages
      if (!chat.isGroup) return;

      const sourceGroupId = chat.id._serialized;

      // Check if this group is in our mapping
      const destinationGroupId = this.config.groupMapping[sourceGroupId];

      if (!destinationGroupId) {
        // Not a monitored group, ignore
        return;
      }

      // Don't relay our own messages to prevent loops
      if (message.fromMe) return;

      this.log(`Relaying message from ${chat.name} to destination group`);

      // Relay the message with retry logic
      await this.relayMessageWithRetry(message, destinationGroupId);

    } catch (error) {
      this.stats.errors++;
      this.logError('Error handling message', error);
    }
  }

  async relayMessageWithRetry(message, destinationGroupId) {
    const maxRetries = this.config.settings?.retryAttempts || 3;
    const retryDelay = this.config.settings?.retryDelay || 2000;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await this.relayMessage(message, destinationGroupId);
        this.stats.messagesRelayed++;
        this.log(`✓ Message relayed successfully (attempt ${attempt}/${maxRetries})`);
        return;
      } catch (error) {
        this.logError(`Relay attempt ${attempt}/${maxRetries} failed`, error);

        if (attempt < maxRetries) {
          this.log(`Retrying in ${retryDelay}ms...`);
          await this.sleep(retryDelay);
        } else {
          this.stats.errors++;
          throw new Error(`Failed to relay message after ${maxRetries} attempts`);
        }
      }
    }
  }

  async relayMessage(message, destinationGroupId) {
    const contact = await message.getContact();
    const senderName = contact.pushname || contact.number;

    // Handle different message types
    if (message.hasMedia) {
      await this.relayMediaMessage(message, destinationGroupId, senderName);
    } else if (message.hasQuotedMsg && this.config.settings?.forwardReplies) {
      await this.relayReplyMessage(message, destinationGroupId, senderName);
    } else {
      await this.relayTextMessage(message, destinationGroupId, senderName);
    }
  }

  async relayTextMessage(message, destinationGroupId, senderName) {
    const text = message.body;
    const formattedMessage = `*${senderName}:*\n${text}`;

    await this.client.sendMessage(destinationGroupId, formattedMessage);
  }

  async relayReplyMessage(message, destinationGroupId, senderName) {
    try {
      const quotedMsg = await message.getQuotedMessage();
      const quotedContact = await quotedMsg.getContact();
      const quotedSenderName = quotedContact.pushname || quotedContact.number;
      const quotedText = quotedMsg.body || '[Media]';

      const formattedMessage = `*${senderName}* replied to *${quotedSenderName}:*\n` +
                              `> ${quotedText.substring(0, 100)}${quotedText.length > 100 ? '...' : ''}\n\n` +
                              `${message.body}`;

      await this.client.sendMessage(destinationGroupId, formattedMessage);
    } catch (error) {
      // Fallback to regular text message if reply handling fails
      await this.relayTextMessage(message, destinationGroupId, senderName);
    }
  }

  async relayMediaMessage(message, destinationGroupId, senderName) {
    const timeout = this.config.settings?.mediaDownloadTimeout || 60000;
    let media = null;
    let tempFilePath = null;

    try {
      this.log('Downloading media...');

      // Download media with timeout
      const downloadPromise = message.downloadMedia();
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Media download timeout')), timeout)
      );

      media = await Promise.race([downloadPromise, timeoutPromise]);

      if (!media) {
        throw new Error('Failed to download media');
      }

      this.log(`Media downloaded: ${media.mimetype}`);

      // Prepare caption
      const caption = message.body
        ? `*${senderName}:*\n${message.body}`
        : `*${senderName}* sent a ${this.getMediaType(media.mimetype)}`;

      // Create MessageMedia object
      const messageMedia = new MessageMedia(
        media.mimetype,
        media.data,
        media.filename || `file_${Date.now()}`
      );

      // Send media to destination
      await this.client.sendMessage(destinationGroupId, messageMedia, {
        caption: caption
      });

      this.log('Media relayed successfully');

    } catch (error) {
      this.logError('Failed to relay media', error);

      // Send error notification to destination group
      const errorMessage = `*${senderName}* sent a media file, but relay failed: ${error.message}`;
      await this.client.sendMessage(destinationGroupId, errorMessage);

      throw error;
    } finally {
      // Cleanup temp file if exists
      if (tempFilePath) {
        try {
          await fs.remove(tempFilePath);
        } catch (e) {
          // Ignore cleanup errors
        }
      }
    }
  }

  getMediaType(mimetype) {
    if (mimetype.startsWith('image/')) return 'image';
    if (mimetype.startsWith('video/')) return 'video';
    if (mimetype.startsWith('audio/')) return 'audio';
    if (mimetype.includes('pdf')) return 'PDF';
    if (mimetype.includes('document')) return 'document';
    return 'file';
  }

  async listMonitoredGroups() {
    try {
      const chats = await this.client.getChats();
      const groups = chats.filter(chat => chat.isGroup);

      this.log('\n=== Monitored Groups ===');

      for (const [sourceId, destId] of Object.entries(this.config.groupMapping)) {
        const sourceGroup = groups.find(g => g.id._serialized === sourceId);
        const destGroup = groups.find(g => g.id._serialized === destId);

        const sourceName = sourceGroup ? sourceGroup.name : 'Unknown';
        const destName = destGroup ? destGroup.name : 'Unknown';

        this.log(`${sourceName} → ${destName}`);
      }

      this.log('========================\n');
      this.log('To add groups, get their JID using /listgroups command');
    } catch (error) {
      this.logError('Failed to list groups', error);
    }
  }

  async listAllGroups() {
    try {
      const chats = await this.client.getChats();
      const groups = chats.filter(chat => chat.isGroup);

      console.log('\n=== All Available Groups ===');
      groups.forEach(group => {
        console.log(`Name: ${group.name}`);
        console.log(`JID: ${group.id._serialized}`);
        console.log('---');
      });
      console.log('============================\n');
    } catch (error) {
      this.logError('Failed to list all groups', error);
    }
  }

  getStats() {
    const uptime = Math.floor((new Date() - this.stats.startTime) / 1000);
    return {
      messagesRelayed: this.stats.messagesRelayed,
      errors: this.stats.errors,
      uptime: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m ${uptime % 60}s`,
      groupsMonitored: Object.keys(this.config.groupMapping).length
    };
  }

  log(message) {
    if (this.config?.settings?.enableLogs !== false) {
      const timestamp = new Date().toISOString();
      console.log(`[${timestamp}] ${message}`);
    }
  }

  logError(message, error) {
    const timestamp = new Date().toISOString();
    console.error(`[${timestamp}] ERROR: ${message}`);
    if (error) {
      console.error(error);
    }
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async shutdown() {
    this.log('Shutting down bot...');
    if (this.client) {
      await this.client.destroy();
    }
    this.log('Bot stopped');
    process.exit(0);
  }
}

// Main execution
(async () => {
  const bot = new WhatsAppRelayerBot();

  // Graceful shutdown handlers
  process.on('SIGINT', () => bot.shutdown());
  process.on('SIGTERM', () => bot.shutdown());

  // Handle uncaught errors
  process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception:', error);
    bot.logError('Uncaught exception', error);
  });

  process.on('unhandledRejection', (error) => {
    console.error('Unhandled Rejection:', error);
    bot.logError('Unhandled rejection', error);
  });

  try {
    await bot.initialize();

    // Display stats every 30 minutes
    setInterval(() => {
      const stats = bot.getStats();
      bot.log(`Stats: ${stats.messagesRelayed} messages relayed, ${stats.errors} errors, ${stats.uptime} uptime`);
    }, 30 * 60 * 1000);

  } catch (error) {
    console.error('Fatal error during initialization:', error);
    process.exit(1);
  }
})();

module.exports = WhatsAppRelayerBot;

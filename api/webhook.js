const { Telegraf, Markup } = require('telegraf');
const { MongoClient } = require('mongodb');

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGODB_URI = process.env.MONGODB_URI;
const DB_CHANNEL_ID = String(process.env.DB_CHANNEL_ID || '-1004365559436').trim();
const ADMIN_ID = String(process.env.ADMIN_ID || '5411921025').trim();
const BOT_USERNAME = process.env.BOT_USERNAME || 'LankaFile_bot';

let cachedClient = null;
async function getDb() {
  if (!cachedClient) {
    cachedClient = new MongoClient(MONGODB_URI, {
      maxPoolSize: 10,
      minPoolSize: 1,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000
    });
    await cachedClient.connect();
  }
  return cachedClient.db('file_store_bot');
}

let cachedSettings = null;
let settingsCacheExpiry = 0;

async function getSettings(db, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedSettings && now < settingsCacheExpiry) {
    return cachedSettings;
  }
  const col = db.collection('settings');
  let s = await col.findOne({ _id: 'config' });
  if (!s) {
    s = {
      _id: 'config',
      fsub_enabled: true,
      fsub_channels: [],
      protect_content: true,
      auto_delete: true,
      delete_delay_minutes: 180,
      welcome_text: "👋 Welcome {mention}! Click a valid link to get your files.",
      warning_text: "⚠️ Important: All messages will be deleted after {time}\n\n<blockquote>👑 HOT LANKA VIP ACCESS 💰 Fee: Rs. 500/= only 📩 Get VIP: @LankaAdmin_bot</blockquote>"
    };
    await col.insertOne(s);
  }
  cachedSettings = s;
  settingsCacheExpiry = now + 5 * 60 * 1000;
  return s;
}

const bot = new Telegraf(BOT_TOKEN, {
  handlerTimeout: 300000
});

// Admin-only command menu setup (runs once per cold start)
let commandsConfigured = false;
async function setupBotCommands() {
  if (commandsConfigured) return;
  try {
    // Normal users see only /start
    await bot.telegram.setMyCommands(
      [{ command: 'start', description: 'Start the bot & get files' }],
      { scope: { type: 'default' } }
    );

    // Admin sees full menu with /temp directly under /batch
    await bot.telegram.setMyCommands(
      [
        { command: 'start', description: 'Start the bot & get files' },
        { command: 'settings', description: 'Open admin control panel' },
        { command: 'batch', description: 'Create a batch link for files' },
        { command: 'temp', description: 'Create temporary file link' },
        { command: 'broadcast', description: 'Broadcast message to users' },
        { command: 'cancel', description: 'Cancel current operation' }
      ],
      { scope: { type: 'chat', chat_id: Number(ADMIN_ID) } }
    );
    commandsConfigured = true;
  } catch (err) {
    console.error('Command menu setup error:', err.message);
  }
}

function formatUserText(text, user) {
  if (!text) return '';
  const firstName = (user && user.first_name) ? user.first_name : '';
  const lastName = (user && user.last_name) ? user.last_name : '';
  const fullName = `${firstName}${lastName}`.trim() || 'User';
  const userId = user ? user.id : '';
  const mention = userId ? `<a href="tg://user?id=${userId}">${fullName}</a>` : fullName;

  return text
    .replace(/{mention}/g, mention)
    .replace(/{first_name}/g, firstName)
    .replace(/{last_name}/g, lastName);
}

async function checkFsub(ctx, userId, channels) {
  const checks = channels.map(async (ch) => {
    try {
      const channelId = String(ch.id).trim();
      const member = await ctx.telegram.getChatMember(channelId, userId);
      if (['left', 'kicked'].includes(member.status)) {
        return ch;
      }
      return null;
    } catch (e) {
      return ch;
    }
  });

  const results = await Promise.all(checks);
  return results.filter(Boolean);
}

function formatDuration(mins) {
  if (mins < 60) return `${mins} minutes`;
  const hrs = Math.floor(mins / 60);
  return `${hrs} hour${hrs > 1 ? 's' : ''}`;
}

function safeBase64Decode(str) {
  let cleaned = str.replace(/-/g, '+').replace(/_/g, '/');
  while (cleaned.length % 4 !== 0) {
    cleaned += '=';
  }
  return Buffer.from(cleaned, 'base64');
}

function decodeOldCodeX(buf) {
  for (let i = 8; i <= buf.length - 4; i++) {
    if (buf[i] === 0x00 && buf[i + 1] === 0x00) {
      const candidateId = buf.readUInt16BE(i + 2);
      if (candidateId > 0 && candidateId < 1000000) {
        return candidateId;
      }
    }
  }
  if (buf.length >= 14) {
    const val1 = buf.readUInt16BE(12);
    if (val1 > 0) return val1;
  }
  return null;
}

function parseBroadcastButtons(rawText) {
  const rows = [];
  if (!rawText) return rows;
  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const parts = line.split('|').map(p => p.trim()).filter(Boolean);
    const row = [];
    for (const part of parts) {
      const sepIdx = part.lastIndexOf(' - ');
      if (sepIdx === -1) continue;
      const label = part.slice(0, sepIdx).trim();
      const url = part.slice(sepIdx + 3).trim();
      if (label && /^https?:\/\//i.test(url)) {
        row.push({ text: label, url });
      }
    }
    if (row.length > 0) rows.push(row);
  }
  return rows;
}

async function sendBroadcastPreview(ctx, db, state) {
  const totalUsers = await db.collection('users').estimatedDocumentCount().catch(() => 0);
  const copyOpts = {};
  if (state.buttons && state.buttons.length > 0) {
    copyOpts.reply_markup = { inline_keyboard: state.buttons };
  }

  await ctx.telegram.copyMessage(ctx.chat.id, state.chat_id, state.message_id, copyOpts);
  return ctx.reply(
    `Send to ~${totalUsers} users?`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ Send', 'bc_confirm_send'),
        Markup.button.callback('❌ Cancel', 'bc_cancel')
      ]
    ])
  );
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function runBroadcastJob(ctx, db, job, statusMsgId) {
  const startTime = Date.now();
  const maxRunMs = 55000;
  const chunkSize = 25;
  const copyOpts = {};
  if (job.buttons && job.buttons.length > 0) {
    copyOpts.reply_markup = { inline_keyboard: job.buttons };
  }

  let sent = job.sent || 0;
  let blocked = job.blocked || 0;
  let failed = job.failed || 0;
  let lastUserId = job.last_user_id || 0;
  const total = job.total || 0;
  let chunksProcessed = 0;

  while (true) {
    if (Date.now() - startTime > maxRunMs) {
      await db.collection('broadcast_jobs').updateOne(
        { _id: job._id },
        {
          $set: {
            last_user_id: lastUserId,
            sent,
            blocked,
            failed,
            status: 'paused',
            updated_at: new Date()
          }
        }
      );

      return ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsgId,
        null,
        `Paused at ${sent + blocked + failed} / ${total}\nSent: ${sent}\nBlocked: ${blocked}\nFailed: ${failed}`,
        Markup.inlineKeyboard([
          [
            Markup.button.callback('▶️ Resume', `bc_resume_${job._id}`),
            Markup.button.callback('❌ Cancel', `bc_stop_${job._id}`)
          ]
        ])
      ).catch(() => {});
    }

    const users = await db.collection('users')
      .find({ _id: { $gt: lastUserId } }, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .limit(chunkSize)
      .toArray();

    if (users.length === 0) {
      await db.collection('broadcast_jobs').updateOne(
        { _id: job._id },
        {
          $set: {
            last_user_id: lastUserId,
            sent,
            blocked,
            failed,
            status: 'completed',
            updated_at: new Date()
          }
        }
      );

      return ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsgId,
        null,
        `Broadcast Done!\n\nTotal: ${total}\nSent: ${sent}\nBlocked: ${blocked}\nFailed: ${failed}`
      ).catch(() => {});
    }

    const blockedUsers = [];
    await Promise.all(
      users.map(async (u) => {
        try {
          await ctx.telegram.copyMessage(u._id, job.chat_id, job.message_id, copyOpts);
          sent++;
        } catch (e) {
          const code = e && e.response ? e.response.error_code : 0;
          const desc = (e && e.description) ? e.description.toLowerCase() : '';
          if (code === 429 && e.response && e.response.parameters && e.response.parameters.retry_after) {
            const waitSec = Math.min(e.response.parameters.retry_after, 10);
            await sleep((waitSec + 1) * 1000);
            try {
              await ctx.telegram.copyMessage(u._id, job.chat_id, job.message_id, copyOpts);
              sent++;
            } catch (retryErr) {
              const rDesc = (retryErr && retryErr.description) ? retryErr.description.toLowerCase() : '';
              if (rDesc.includes('blocked') || rDesc.includes('deactivated')) {
                blocked++;
                blockedUsers.push(u._id);
              } else {
                failed++;
              }
            }
          } else if (desc.includes('blocked') || desc.includes('deactivated')) {
            blocked++;
            blockedUsers.push(u._id);
          } else {
            failed++;
          }
        }
      })
    );

    if (blockedUsers.length > 0) {
      db.collection('users').deleteMany({ _id: { $in: blockedUsers } })
        .catch(err => console.error('Cleanup blocked users error:', err.message));
    }

    lastUserId = users[users.length - 1]._id;
    chunksProcessed++;

    await db.collection('broadcast_jobs').updateOne(
      { _id: job._id },
      {
        $set: {
          last_user_id: lastUserId,
          sent,
          blocked,
          failed,
          updated_at: new Date()
        }
      }
    );

    if (chunksProcessed % 4 === 0) {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsgId,
        null,
        `Sending... ${sent + blocked + failed} / ${total}\nSent: ${sent}\nBlocked: ${blocked}\nFailed: ${failed}`
      ).catch(() => {});
    }

    if (users.length === chunkSize) {
      await sleep(300);
    }
  }
}

async function buildPanel(db) {
  const [settings, totalUsers, pendingDeletions] = await Promise.all([
    getSettings(db, true),
    db.collection('users').estimatedDocumentCount().catch(() => 0),
    db.collection('deletion_queue').countDocuments().catch(() => 0)
  ]);

  const panelText = `⚙️ **Bot Control Panel**\n\n` +
    `👥 **Total Users:** \`${totalUsers}\`\n` +
    `⏳ **Pending Deletions:** \`${pendingDeletions}\`\n\n` +
    `• Force Sub: ${settings.fsub_enabled ? '🟢 ON' : '🔴 OFF'}\n` +
    `• Content Protect: ${settings.protect_content ? '🟢 ON' : '🔴 OFF'}\n` +
    `• Auto-Delete: ${settings.auto_delete ? '🟢 ON' : '🔴 OFF'}\n` +
    `• Delete Delay: ⏱️ ${formatDuration(settings.delete_delay_minutes)}\n` +
    `• FSUB Channels: ${settings.fsub_channels.length}`;

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback(`FSUB: ${settings.fsub_enabled ? '🟢 ON' : '🔴 OFF'}`, 'toggle_fsub'),
      Markup.button.callback(`Protect: ${settings.protect_content ? '🟢 ON' : '🔴 OFF'}`, 'toggle_protect')
    ],
    [
      Markup.button.callback(`Auto-Delete: ${settings.auto_delete ? '🟢 ON' : '🔴 OFF'}`, 'toggle_autodel'),
      Markup.button.callback('⏱️ Change Timer', 'open_timer_menu')
    ],
    [
      Markup.button.callback('📢 Manage FSUB Channels', 'manage_fsub')
    ],
    [
      Markup.button.callback('🚀 Start Text', 'edit_welcome'),
      Markup.button.callback('⚠️ Warning Text', 'edit_warning')
    ],
    [
      Markup.button.callback('🔄 Refresh', 'refresh_panel')
    ]
  ]);

  return { panelText, keyboard };
}

bot.start(async (ctx) => {
  if (!ctx.from) return;

  const db = await getDb();
  const settings = await getSettings(db);
  const payload = ctx.startPayload;
  const userId = ctx.from.id;

  const fName = ctx.from.first_name || '';
  const uName = ctx.from.username || null;
  db.collection('users').updateOne(
    { _id: userId },
    { 
      $set: { first_name: fName, username: uName, last_active: new Date() },
      $setOnInsert: { joined_at: new Date() }
    },
    { upsert: true }
  ).catch(err => console.error('User track error:', err.message));

  if (payload) {
    if (settings.fsub_enabled && settings.fsub_channels && settings.fsub_channels.length > 0) {
      const pendingChannels = await checkFsub(ctx, userId, settings.fsub_channels);
      if (pendingChannels.length > 0) {
        const buttons = pendingChannels.map(ch => [Markup.button.url(`📢 Join ${ch.title || 'Channel'}`, ch.link)]);
        buttons.push([Markup.button.url('🔄 Try Again', `https://t.me/${BOT_USERNAME}?start=${payload}`)]);
        return ctx.reply('⚠️ Please join our channel first to get your files:', Markup.inlineKeyboard(buttons));
      }
    }

    if (payload.startsWith('TEMP_')) {
      try {
        const tempCode = payload.replace('TEMP_', '');
        const tempDoc = await db.collection('temp_files').findOne({ _id: tempCode });

        if (!tempDoc || !Array.isArray(tempDoc.files) || tempDoc.files.length === 0) {
          return ctx.reply('❌ Invalid or expired temporary link.');
        }

        const sendPromises = tempDoc.files.map(f => {
          const opts = { protect_content: settings.protect_content };
          if (f.type === 'video') return ctx.telegram.sendVideo(ctx.chat.id, f.file_id, opts).catch(() => null);
          if (f.type === 'photo') return ctx.telegram.sendPhoto(ctx.chat.id, f.file_id, opts).catch(() => null);
          if (f.type === 'audio') return ctx.telegram.sendAudio(ctx.chat.id, f.file_id, opts).catch(() => null);
          return ctx.telegram.sendDocument(ctx.chat.id, f.file_id, opts).catch(() => null);
        });

        const results = await Promise.all(sendPromises);
        const sentMsgIds = results.filter(Boolean).map(res => res.message_id);

        if (sentMsgIds.length > 0) {
          if (ctx.message && ctx.message.message_id) {
            sentMsgIds.push(ctx.message.message_id);
          }

          let warnText = settings.warning_text.replace('{time}', formatDuration(settings.delete_delay_minutes));
          warnText = formatUserText(warnText, ctx.from);
          const warnMsg = await ctx.reply(warnText, { parse_mode: 'HTML' });
          sentMsgIds.push(warnMsg.message_id);

          if (settings.auto_delete) {
            const deleteAt = new Date(Date.now() + settings.delete_delay_minutes * 60 * 1000);
            db.collection('deletion_queue').insertOne({
              chat_id: ctx.chat.id,
              message_ids: sentMsgIds,
              delete_at: deleteAt
            }).catch(err => console.error('Deletion queue save error:', err.message));
          }
        } else {
          return ctx.reply('❌ No available files found for this link.');
        }
        return;
      } catch (err) {
        console.error('Temp link error:', err);
        return ctx.reply('❌ Error loading temporary files.');
      }
    }

    let msgIdsToSend = [];

    if (payload.startsWith('DW5')) {
      try {
        const rawBuf = safeBase64Decode(payload);
        const decodedOldId = decodeOldCodeX(rawBuf);
        if (decodedOldId && decodedOldId > 0) {
          msgIdsToSend.push(decodedOldId);
        }
      } catch (err) {
        console.error('Old link decode error:', err);
      }
    } else if (payload.startsWith('BATCH_')) {
      try {
        const b64Part = payload.replace('BATCH_', '');
        const rangeStr = safeBase64Decode(b64Part).toString('utf-8');
        const [startId, endId] = rangeStr.split('-').map(Number);
        if (startId && endId && startId <= endId) {
          for (let i = startId; i <= endId; i++) msgIdsToSend.push(i);
        }
      } catch (err) {
        console.error('Batch decode error:', err);
      }
    } else if (payload.startsWith('MULTI_')) {
      try {
        const codePart = payload.replace('MULTI_', '');
        const batchDoc = await db.collection('batches').findOne({ _id: codePart });
        if (batchDoc && Array.isArray(batchDoc.ids)) {
          msgIdsToSend = batchDoc.ids;
        } else {
          const idsStr = safeBase64Decode(codePart).toString('utf-8');
          msgIdsToSend = idsStr.split(',').map(Number).filter(id => !isNaN(id) && id > 0);
        }
      } catch (err) {
        console.error('Multi decode error:', err);
      }
    } else {
      try {
        const singleId = Number(safeBase64Decode(payload).toString('utf-8'));
        if (!isNaN(singleId) && singleId > 0) {
          msgIdsToSend.push(singleId);
        }
      } catch (err) {
        console.error('Single link decode error:', err);
      }
    }

    if (msgIdsToSend.length === 0) {
      return ctx.reply('❌ Invalid or expired link.');
    }

    const copyPromises = msgIdsToSend.map(msgId =>
      ctx.telegram.copyMessage(ctx.chat.id, DB_CHANNEL_ID, msgId, {
        protect_content: settings.protect_content
      }).catch(err => {
        console.warn(`Skipped missing msg ${msgId}:`, err.message);
        return null;
      })
    );

    const results = await Promise.all(copyPromises);
    const sentMsgIds = results.filter(Boolean).map(res => res.message_id);

    if (sentMsgIds.length > 0) {
      if (ctx.message && ctx.message.message_id) {
        sentMsgIds.push(ctx.message.message_id);
      }

      let warnText = settings.warning_text.replace('{time}', formatDuration(settings.delete_delay_minutes));
      warnText = formatUserText(warnText, ctx.from);
      const warnMsg = await ctx.reply(warnText, { parse_mode: 'HTML' });
      sentMsgIds.push(warnMsg.message_id);

      if (settings.auto_delete) {
        const deleteAt = new Date(Date.now() + settings.delete_delay_minutes * 60 * 1000);
        db.collection('deletion_queue').insertOne({
          chat_id: ctx.chat.id,
          message_ids: sentMsgIds,
          delete_at: deleteAt
        }).catch(err => console.error('Deletion queue save error:', err.message));
      }

    } else {
      return ctx.reply('❌ No available files found for this link.');
    }

    return;
  }

  const formattedWelcome = formatUserText(settings.welcome_text, ctx.from);
  return ctx.reply(formattedWelcome, { parse_mode: 'HTML' });
});

bot.command('settings', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  const { panelText, keyboard } = await buildPanel(db);
  return ctx.reply(panelText, { parse_mode: 'Markdown', ...keyboard });
});

bot.command('broadcast', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_broadcast_msg' } } }
  );
  return ctx.reply('Send the message to broadcast.');
});

bot.command('cancel', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $unset: { admin_state: "" } }
  );
  return ctx.reply('🚫 Operation cancelled.', Markup.removeKeyboard());
});

bot.action('refresh_panel', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const { panelText, keyboard } = await buildPanel(db);
  await ctx.answerCbQuery('Refreshed!');
  return ctx.editMessageText(panelText, { parse_mode: 'Markdown', ...keyboard }).catch(() => {});
});

bot.action('bc_skip_buttons', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const config = await db.collection('settings').findOne({ _id: 'config' });
  const state = config && config.admin_state ? config.admin_state : null;

  if (!state || state.mode !== 'awaiting_broadcast_buttons') {
    return ctx.answerCbQuery('No active broadcast.');
  }

  state.mode = 'awaiting_broadcast_confirm';
  state.buttons = [];
  await db.collection('settings').updateOne({ _id: 'config' }, { $set: { admin_state: state } });

  await ctx.answerCbQuery();
  await ctx.editMessageText('Preview:').catch(() => {});
  return sendBroadcastPreview(ctx, db, state);
});

bot.action('bc_cancel', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });
  await ctx.answerCbQuery('Cancelled');
  return ctx.editMessageText('Broadcast cancelled.').catch(() => {});
});

bot.action('bc_confirm_send', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const config = await db.collection('settings').findOne({ _id: 'config' });
  const state = config && config.admin_state ? config.admin_state : null;

  if (!state || state.mode !== 'awaiting_broadcast_confirm') {
    return ctx.answerCbQuery('No active broadcast.');
  }

  await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });
  await ctx.answerCbQuery('Starting...');
  const statusMsg = await ctx.editMessageText('Sending broadcast...').catch(() => ctx.reply('Sending broadcast...'));

  const totalUsers = await db.collection('users').estimatedDocumentCount().catch(() => 0);
  if (totalUsers === 0) {
    return ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      'No users found.'
    );
  }

  const jobId = Math.random().toString(36).substring(2, 10);
  const job = {
    _id: jobId,
    chat_id: state.chat_id,
    message_id: state.message_id,
    buttons: state.buttons || [],
    last_user_id: 0,
    total: totalUsers,
    sent: 0,
    blocked: 0,
    failed: 0,
    status: 'running',
    created_at: new Date(),
    updated_at: new Date()
  };

  await db.collection('broadcast_jobs').insertOne(job);
  return runBroadcastJob(ctx, db, job, statusMsg.message_id);
});

bot.action(/^bc_resume_(.+)$/, async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const jobId = ctx.match[1];
  const db = await getDb();
  const job = await db.collection('broadcast_jobs').findOne({ _id: jobId });

  if (!job || job.status === 'completed' || job.status === 'cancelled') {
    return ctx.answerCbQuery('Job not available.');
  }

  await db.collection('broadcast_jobs').updateOne(
    { _id: jobId },
    { $set: { status: 'running', updated_at: new Date() } }
  );

  await ctx.answerCbQuery('Resuming...');
  const statusMsgId = ctx.callbackQuery.message.message_id;
  await ctx.editMessageText(`Resuming... ${job.sent + job.blocked + job.failed} / ${job.total}`).catch(() => {});
  return runBroadcastJob(ctx, db, job, statusMsgId);
});

bot.action(/^bc_stop_(.+)$/, async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const jobId = ctx.match[1];
  const db = await getDb();
  await db.collection('broadcast_jobs').updateOne(
    { _id: jobId },
    { $set: { status: 'cancelled', updated_at: new Date() } }
  );
  await ctx.answerCbQuery('Stopped');
  return ctx.editMessageText('Broadcast stopped.').catch(() => {});
});

bot.action(/^(toggle_fsub|toggle_protect|toggle_autodel)$/, async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const action = ctx.match[1];
  const db = await getDb();
  const col = db.collection('settings');
  const settings = await getSettings(db);

  if (action === 'toggle_fsub') {
    await col.updateOne({ _id: 'config' }, { $set: { fsub_enabled: !settings.fsub_enabled } });
  } else if (action === 'toggle_protect') {
    await col.updateOne({ _id: 'config' }, { $set: { protect_content: !settings.protect_content } });
  } else if (action === 'toggle_autodel') {
    await col.updateOne({ _id: 'config' }, { $set: { auto_delete: !settings.auto_delete } });
  }

  await getSettings(db, true);
  await ctx.answerCbQuery('Updated!');
  const { panelText, keyboard } = await buildPanel(db);
  return ctx.editMessageText(panelText, { parse_mode: 'Markdown', ...keyboard });
});

bot.action('open_timer_menu', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const settings = await getSettings(db);

  const text = `⏱️ **Select Auto-Delete Delay:**\n\n` +
    `Current Delay: \`${formatDuration(settings.delete_delay_minutes)}\`\n\n` +
    `Choose how long files should remain before deletion:`;

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('⏱️ 5 Mins', 'set_time_5'),
      Markup.button.callback('⏱️ 15 Mins', 'set_time_15'),
      Markup.button.callback('⏱️ 1 Hour', 'set_time_60')
    ],
    [
      Markup.button.callback('⏱️ 3 Hours', 'set_time_180'),
      Markup.button.callback('⏱️ 6 Hours', 'set_time_360'),
      Markup.button.callback('⏱️ 24 Hours', 'set_time_1440')
    ],
    [
      Markup.button.callback('⬅️ Back to Settings', 'back_to_main_settings')
    ]
  ]);

  await ctx.answerCbQuery();
  return ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
});

bot.action(/^set_time_(\d+)$/, async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const mins = parseInt(ctx.match[1]);
  const db = await getDb();
  await db.collection('settings').updateOne({ _id: 'config' }, { $set: { delete_delay_minutes: mins } });
  await getSettings(db, true);

  await ctx.answerCbQuery(`Timer set to ${formatDuration(mins)}!`);
  const { panelText, keyboard } = await buildPanel(db);
  return ctx.editMessageText(panelText, { parse_mode: 'Markdown', ...keyboard });
});

bot.action('back_to_main_settings', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const { panelText, keyboard } = await buildPanel(db);
  await ctx.answerCbQuery();
  return ctx.editMessageText(panelText, { parse_mode: 'Markdown', ...keyboard });
});

bot.action('manage_fsub', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  const settings = await getSettings(db);

  let listText = "📢 **FSUB Channels List:**\n\n";
  const buttons = [];

  if (settings.fsub_channels.length === 0) {
    listText += "No channels added yet.\n";
  } else {
    settings.fsub_channels.forEach((ch, idx) => {
      listText += `${idx + 1}. [${ch.title}](${ch.link}) (ID: \`${ch.id}\`)\n`;
      buttons.push([Markup.button.callback(`🗑 Remove ${ch.title}`, `del_fsub_${ch.id}`)]);
    });
  }

  buttons.push([Markup.button.callback('➕ Add New Channel', 'add_fsub')]);
  buttons.push([Markup.button.callback('⬅️ Back to Settings', 'back_to_main_settings')]);

  await ctx.answerCbQuery();
  return ctx.editMessageText(listText, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
});

bot.action('add_fsub', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_fsub_forward' } } }
  );
  await ctx.answerCbQuery();
  return ctx.reply(
    "📢 **Add Force-Sub Channel:**\n\n" +
    "1. Add this bot as an **Admin** to your channel (with invite users right).\n" +
    "2. **Forward ANY message** from that channel to this chat.\n\n" +
    "Send /cancel to abort.",
    { parse_mode: 'Markdown' }
  );
});

bot.action(/^del_fsub_(.+)$/, async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const chId = ctx.match[1];
  const db = await getDb();
  await db.collection('settings').updateOne({ _id: 'config' }, { $pull: { fsub_channels: { id: chId } } });
  await getSettings(db, true);
  await ctx.answerCbQuery('Channel Removed!');
  return ctx.reply('Channel removed successfully. Send /settings to view changes.');
});

bot.action('edit_welcome', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_welcome_text' } } }
  );
  await ctx.answerCbQuery();
  return ctx.reply("Please send your new /start Welcome Message.\n\nYou can use placeholders:\n• {mention}\n• {first_name}\n• {last_name}");
});

bot.action('edit_warning', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_warning_text' } } }
  );
  await ctx.answerCbQuery();
  return ctx.reply("Please send your Warning Message.\n\nPlaceholders available: {time}, {mention}");
});

bot.command('batch', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('📁 Selected Album', 'batch_mode_multi'),
      Markup.button.callback('↔️ Start & End Range', 'batch_mode_range')
    ],
    [
      Markup.button.callback('❌ Cancel', 'batch_mode_cancel')
    ]
  ]);

  return ctx.reply('Select Batch Mode:', keyboard);
});

bot.command('temp', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return;
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_temp_files', files: [] } } }
  );

  return ctx.reply(
    'Temporary Link Mode\n' +
    'Tap "✅ Done" below when finished:',
    Markup.keyboard([
      ['✅ Done', '❌ Cancel']
    ]).resize()
  );
});

bot.action('batch_mode_multi', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_forward_multi', ids: [] } } }
  );
  await ctx.answerCbQuery();
  await ctx.deleteMessage().catch(() => {});

  return ctx.reply(
    'Forward your selected files from DB Channel now.\nTap "🏁 Done Batch" below when finished:',
    Markup.keyboard([
      ['🏁 Done Batch', '❌ Cancel']
    ]).resize()
  );
});

bot.action('batch_mode_range', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $set: { admin_state: { mode: 'awaiting_range_start' } } }
  );
  await ctx.answerCbQuery();
  return ctx.editMessageText('Forward the FIRST file from DB Channel.\nSend /cancel to abort.');
});

bot.action('batch_mode_cancel', async (ctx) => {
  if (!ctx.from || String(ctx.from.id) !== ADMIN_ID) return ctx.answerCbQuery('Unauthorized');
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: 'config' },
    { $unset: { admin_state: "" } }
  );
  await ctx.answerCbQuery();
  return ctx.editMessageText('Batch creation cancelled.');
});

bot.on(['message'], async (ctx) => {
  if (!ctx.from) return;
  const userId = ctx.from.id;

  if (String(userId) === ADMIN_ID) {
    const db = await getDb();
    const config = await db.collection('settings').findOne({ _id: 'config' });
    const state = config && config.admin_state ? config.admin_state : null;

    const text = ctx.message.text ? ctx.message.text.trim() : '';

    if (text === '❌ Cancel') {
      await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });
      return ctx.reply('🚫 Operation cancelled.', Markup.removeKeyboard());
    }

    if (text === '🏁 Done Batch') {
      if (state && state.mode === 'awaiting_forward_multi') {
        const allIds = state.ids || [];
        if (allIds.length === 0) {
          return ctx.reply('⚠️ No forwarded files received yet. Please forward files first!');
        }

        await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });

        allIds.sort((a, b) => a - b);
        const shortCode = Math.random().toString(36).substring(2, 10);
        await db.collection('batches').insertOne({
          _id: shortCode,
          ids: allIds,
          created_at: new Date()
        });

        const link = `https://t.me/${BOT_USERNAME}?start=MULTI_${shortCode}`;

        return ctx.reply(`🔥 Hot Lanka Exclusive 🔥\n${link}`, Markup.removeKeyboard());
      } else {
        return ctx.reply('No active batch session found.', Markup.removeKeyboard());
      }
    }

    if (text === '✅ Done') {
      if (state && state.mode === 'awaiting_temp_files') {
        const files = state.files || [];
        if (files.length === 0) {
          return ctx.reply('⚠️ No files received yet. Please send a file first!');
        }

        await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });

        const shortCode = Math.random().toString(36).substring(2, 10);
        await db.collection('temp_files').insertOne({
          _id: shortCode,
          files: files,
          created_at: new Date()
        });

        const link = `https://t.me/${BOT_USERNAME}?start=TEMP_${shortCode}`;
        return ctx.reply(`🔥 Hot Lanka Exclusive 🔥\n${link}`, Markup.removeKeyboard());
      } else {
        return ctx.reply('No active temp session found.', Markup.removeKeyboard());
      }
    }

    if (state && state.mode) {
      if (state.mode === 'awaiting_broadcast_msg') {
        await db.collection('settings').updateOne(
          { _id: 'config' },
          {
            $set: {
              admin_state: {
                mode: 'awaiting_broadcast_buttons',
                chat_id: ctx.chat.id,
                message_id: ctx.message.message_id,
                buttons: []
              }
            }
          }
        );

        return ctx.reply(
          'Add buttons?\nFormat: Button - https://link.com',
          {
            disable_web_page_preview: true,
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback('⏭ Skip', 'bc_skip_buttons'),
                Markup.button.callback('❌ Cancel', 'bc_cancel')
              ]
            ])
          }
        );
      }

      if (state.mode === 'awaiting_broadcast_buttons') {
        const buttons = parseBroadcastButtons(text);
        if (buttons.length === 0) {
          return ctx.reply(
            'Invalid format.\nUse: Button - https://link.com',
            { disable_web_page_preview: true }
          );
        }

        state.mode = 'awaiting_broadcast_confirm';
        state.buttons = buttons;
        await db.collection('settings').updateOne(
          { _id: 'config' },
          { $set: { admin_state: state } }
        );

        await ctx.reply('Preview:');
        return sendBroadcastPreview(ctx, db, state);
      }

      if (state.mode === 'awaiting_fsub_forward') {
        const fwdChat = ctx.message.forward_from_chat;
        if (fwdChat && (fwdChat.type === 'channel' || fwdChat.type === 'supergroup')) {
          try {
            let inviteLink = fwdChat.username ? `https://t.me/${fwdChat.username}` : null;
            if (!inviteLink) {
              inviteLink = await ctx.telegram.exportChatInviteLink(fwdChat.id);
            }

            const channelTitle = fwdChat.title || 'Channel';

            await db.collection('settings').updateOne(
              { _id: 'config' },
              { 
                $push: { fsub_channels: { id: String(fwdChat.id), title: channelTitle, link: inviteLink } },
                $unset: { admin_state: "" }
              }
            );
            await getSettings(db, true);

            return ctx.reply(
              `✅ **Channel Added Successfully!**\n\n` +
              `• Title: ${channelTitle}\n` +
              `• ID: \`${fwdChat.id}\`\n` +
              `• Link: ${inviteLink}`,
              { parse_mode: 'Markdown' }
            );
          } catch (err) {
            return ctx.reply(`❌ Could not verify channel: ${err.message}. Ensure the bot is an Admin with invite link permission.`);
          }
        } else {
          return ctx.reply('❌ Please forward a message directly from the Channel.');
        }
      }

      if (state.mode === 'awaiting_welcome_text') {
        await db.collection('settings').updateOne(
          { _id: 'config' }, 
          { $set: { welcome_text: ctx.message.text }, $unset: { admin_state: "" } }
        );
        await getSettings(db, true);
        return ctx.reply('✅ Welcome Message updated successfully!');
      } else if (state.mode === 'awaiting_warning_text') {
        await db.collection('settings').updateOne(
          { _id: 'config' }, 
          { $set: { warning_text: ctx.message.text }, $unset: { admin_state: "" } }
        );
        await getSettings(db, true);
        return ctx.reply('✅ Warning Message updated successfully!');
      }

      else if (state.mode === 'awaiting_range_start') {
        let fwdId = ctx.message.forward_from_message_id;
        if (!fwdId && ctx.message.text) {
          const m = ctx.message.text.match(/\/(\d+)$/) || [null, ctx.message.text];
          fwdId = parseInt(m[1]);
        }

        if (fwdId && !isNaN(fwdId)) {
          await db.collection('settings').updateOne(
            { _id: 'config' },
            { $set: { 'admin_state.mode': 'awaiting_range_end', 'admin_state.startId': fwdId } }
          );
          return ctx.reply(`First file saved (ID: ${fwdId}).\nNow forward the LAST file from DB Channel.`);
        } else {
          return ctx.reply('❌ Please forward a message from your DB Channel.');
        }
      } else if (state.mode === 'awaiting_range_end') {
        let fwdId = ctx.message.forward_from_message_id;
        if (!fwdId && ctx.message.text) {
          const m = ctx.message.text.match(/\/(\d+)$/) || [null, ctx.message.text];
          fwdId = parseInt(m[1]);
        }

        const startId = state.startId;
        const endId = fwdId;
        await db.collection('settings').updateOne({ _id: 'config' }, { $unset: { admin_state: "" } });

        if (startId && endId && startId <= endId) {
          const payload = Buffer.from(`${startId}-${endId}`).toString('base64');
          const link = `https://t.me/${BOT_USERNAME}?start=BATCH_${payload}`;
          return ctx.reply(`🔥 Hot Lanka Exclusive 🔥\n${link}`);
        } else {
          return ctx.reply('❌ Invalid IDs. Please run /batch to start again.');
        }
      }

      else if (state.mode === 'awaiting_forward_multi') {
        const fwdId = ctx.message.forward_from_message_id;
        if (fwdId) {
          await db.collection('settings').updateOne(
            { _id: 'config' },
            { $addToSet: { 'admin_state.ids': fwdId } }
          );
        }
        return;
      }

      else if (state.mode === 'awaiting_temp_files') {
        let fileObj = null;
        if (ctx.message.video) fileObj = { type: 'video', file_id: ctx.message.video.file_id };
        else if (ctx.message.document) fileObj = { type: 'document', file_id: ctx.message.document.file_id };
        else if (ctx.message.photo) {
          const largest = ctx.message.photo[ctx.message.photo.length - 1];
          fileObj = { type: 'photo', file_id: largest.file_id };
        } else if (ctx.message.audio) fileObj = { type: 'audio', file_id: ctx.message.audio.file_id };

        if (fileObj) {
          await db.collection('settings').updateOne(
            { _id: 'config' },
            { $push: { 'admin_state.files': fileObj } }
          );
        }
        return;
      }
    }

    const isMedia = ctx.message.document || ctx.message.video || ctx.message.photo || ctx.message.audio;
    if (isMedia) {
      try {
        if (ctx.message.forward_from_chat && String(ctx.message.forward_from_chat.id) === DB_CHANNEL_ID && ctx.message.forward_from_message_id) {
          const encoded = Buffer.from(String(ctx.message.forward_from_message_id)).toString('base64');
          const fileLink = `https://t.me/${BOT_USERNAME}?start=${encoded}`;
          return ctx.reply(`🔥 Hot Lanka Exclusive 🔥\n${fileLink}`);
        }

        const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
        const encoded = Buffer.from(String(copied.message_id)).toString('base64');
        const fileLink = `https://t.me/${BOT_USERNAME}?start=${encoded}`;

        return ctx.reply(`🔥 Hot Lanka Exclusive 🔥\n${fileLink}`);
      } catch (e) {
        console.error('Error storing single file:', e);
        return ctx.reply(`❌ Could not save file to Database Channel: ${e.message}`);
      }
    }
  }
});

module.exports = async (req, res) => {
  if (req.method === 'POST') {
    try {
      await setupBotCommands();
      if (req.body && typeof req.body === 'object') {
        await bot.handleUpdate(req.body);
      }
    } catch (err) {
      console.error('Webhook error:', err);
    }
    return res.status(200).send('OK');
  }
  return res.status(200).send('Bot is active!');
};

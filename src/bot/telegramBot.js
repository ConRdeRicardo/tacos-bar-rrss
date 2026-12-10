import { Telegraf, Markup } from 'telegraf';
import axios from 'axios';
import config from '../config/env.js';
import imageProcessor from '../services/imageProcessor.js';
import storageService from '../services/storageService.js';
import metaService from '../services/metaService.js';
import schedulerService from '../services/schedulerService.js';

export const bot = new Telegraf(config.telegram.token || '000000000:PLACEHOLDER_TOKEN_FOR_DEV', {
  handlerTimeout: 300000 // 5 minutos para evitar cortes en renderizado o subida de videos
});

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildPreviewKeyboard(storyId, hasAudio) {
  const audioRow = hasAudio
    ? [
        Markup.button.callback('🔀 Cambiar canción', `swap:${storyId}`),
        Markup.button.callback('🔇 Sin audio', `mute:${storyId}`)
      ]
    : [
        Markup.button.callback('🎵 Poner canción aleatoria', `swap:${storyId}`)
      ];

  return Markup.inlineKeyboard([
    [Markup.button.callback('📱 Publicar Ahora (IG + FB + WA)', `pub:${storyId}`)],
    audioRow,
    [
      Markup.button.callback('⏰ 10:00 PM', `sch:22:00:${storyId}`),
      Markup.button.callback('⏰ 11:30 PM', `sch:23:30:${storyId}`)
    ],
    [Markup.button.callback('❌ Descartar', `disc:${storyId}`)]
  ]);
}

function buildPreviewCaption({ sourceType, mediaType, publicUrl, audioName, driveWebLink, driveFileId }) {
  const mediaLabel = sourceType === 'video' ? 'Video Procesado' : 'Foto Procesada';
  const outputFormat = mediaType === 'video' ? 'MP4' : 'JPG';
  const audioLabel = audioName ? `🎵 ${escapeHtml(audioName)}` : '🔇 Sin audio';
  const driveLine =
    sourceType === 'image'
      ? `\n📁 <b>Respaldo foto Drive:</b> ${
          driveWebLink
            ? `<a href="${driveWebLink}">Ver en Google Drive</a>`
            : driveFileId
              ? '✅ Asegurado'
              : '⚠️ No disponible'
        }`
      : '';

  return `
✨ <b>${mediaLabel} (1080x1920 px → ${outputFormat})</b>

🔊 <b>Audio:</b> ${audioLabel}
🔗 <b>Enlace directo:</b> <a href="${publicUrl}">Abrir archivo procesado</a>${driveLine}

Selecciona una acción para continuar:
  `.trim();
}

// ==============================================================================
// 1. MIDDLEWARE DE SEGURIDAD (FILTRO DE USUARIOS AUTORIZADOS)
// ==============================================================================
bot.use(async (ctx, next) => {
  const userId = String(ctx.from?.id);

  if (!config.telegram.allowedIds.has(userId)) {
    console.warn(`[SEGURIDAD] Intento de acceso rechazado. ID Telegram: ${userId} (${ctx.from?.username || 'Sin username'})`);
    return ctx.reply(
      `⛔ <b>Acceso Denegado</b>\n\nNo estás autorizado para utilizar este bot de publicaciones.\nTu ID de Telegram es: <code>${userId}</code>\n\nContacta al administrador para que registre tu ID en <code>ALLOWED_TELEGRAM_IDS</code>.`,
      { parse_mode: 'HTML' }
    );
  }

  return next();
});

// ==============================================================================
// 2. COMANDOS BÁSICOS
// ==============================================================================
bot.command(['start', 'help'], async (ctx) => {
  const welcomeText = `
🎉 <b>Bot de Automatización de Historias - Discoteca / Tacos Bar</b>

Envía una <b>foto o video corto</b> para procesarlo y publicarlo en Instagram, Facebook & WhatsApp:

1️⃣ <b>Envío:</b> Manda la foto o video (o como archivo/documento).
2️⃣ <b>Plantilla PNG:</b> Se adaptará a <b>1080x1920 (9:16)</b> con la plantilla oficial.
3️⃣ <b>Música aleatoria:</b> Se selecciona una canción al azar desde tu carpeta de Google Drive.
4️⃣ <b>Control:</b> Escucha la previsualización, cambia de canción, quita el audio, publica o programa.

🆔 <b>Tu ID de Telegram:</b> <code>${ctx.from.id}</code>
  `.trim();

  ctx.reply(welcomeText, { parse_mode: 'HTML' });
});

bot.command('id', (ctx) => {
  ctx.reply(`Tu Telegram ID es: <code>${ctx.from.id}</code>`, { parse_mode: 'HTML' });
});

// ==============================================================================
// 3. CONTROLADOR MULTIMEDIA (FOTOS, VIDEOS Y DOCUMENTOS)
// ==============================================================================
async function handleMediaMessage(ctx, fileId, isVideoInput = false) {
  let statusMessage = null;

  try {
    statusMessage = await ctx.reply(
      isVideoInput
        ? '⏳ <i>Descargando video y renderizando formato Historia 9:16 con plantilla PNG...</i>'
        : '⏳ <i>Descargando imagen y procesando formato Historia 9:16 con plantilla PNG...</i>',
      { parse_mode: 'HTML' }
    );

    const fileLink = await ctx.telegram.getFileLink(fileId);

    const downloadResponse = await axios.get(fileLink.href, {
      responseType: 'arraybuffer',
      timeout: 60000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    });
    const rawBuffer = Buffer.from(downloadResponse.data);

    const isVideo = isVideoInput || imageProcessor.isVideoBuffer(rawBuffer);
    const sourceType = isVideo ? 'video' : 'image';

    // 1. Procesar imagen o video con plantilla PNG
    const baseProcessedBuffer = isVideo
      ? await imageProcessor.processStoryVideo(rawBuffer)
      : await imageProcessor.processStoryImage(rawBuffer);

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMessage.message_id,
      null,
      isVideo
        ? '⏳ <i>Buscando canción aleatoria en Google Drive...</i>'
        : '⏳ <i>Respaldando foto en Google Drive y buscando canción aleatoria...</i>',
      { parse_mode: 'HTML' }
    );

    const timestamp = Date.now();
    const baseExt = isVideo ? 'mp4' : 'jpg';
    const baseMime = isVideo ? 'video/mp4' : 'image/jpeg';
    const baseStoragePath = `stories/base_${timestamp}.${baseExt}`;

    // 2. Subir archivo base a Supabase + respaldar SOLO fotos en Google Drive + obtener canción aleatoria
    const [baseUpload, driveResult, randomAudio] = await Promise.all([
      storageService.uploadToSupabaseStorage(baseProcessedBuffer, baseStoragePath, baseMime),
      isVideo
        ? Promise.resolve({ driveFileId: null, driveWebLink: null })
        : storageService.uploadToGoogleDrive(baseProcessedBuffer, `story_${timestamp}.jpg`, 'image/jpeg'),
      storageService.getRandomAudioFromDrive()
    ]);

    let activeFilePath = baseUpload.filePath;
    let activePublicUrl = baseUpload.publicUrl;
    let mediaType = sourceType;
    let audioName = null;
    let audioDriveId = null;
    let finalBuffer = baseProcessedBuffer;

    // 3. Si hay canciones en la carpeta de Google Drive, mezclar música aleatoria
    if (randomAudio) {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMessage.message_id,
        null,
        `🎵 <i>Mezclando historia con: <b>${escapeHtml(randomAudio.name)}</b>...</i>`,
        { parse_mode: 'HTML' }
      );

      const muxedVideoBuffer = isVideo
        ? await imageProcessor.replaceVideoAudio(baseProcessedBuffer, randomAudio.buffer, randomAudio.ext)
        : await imageProcessor.createVideoFromImageAndAudio(baseProcessedBuffer, randomAudio.buffer, randomAudio.ext);

      const finalStoragePath = `stories/story_${timestamp}.mp4`;
      const finalUpload = await storageService.uploadToSupabaseStorage(
        muxedVideoBuffer,
        finalStoragePath,
        'video/mp4'
      );

      activeFilePath = finalUpload.filePath;
      activePublicUrl = finalUpload.publicUrl;
      mediaType = 'video';
      audioName = randomAudio.name;
      audioDriveId = randomAudio.id;
      finalBuffer = muxedVideoBuffer;
    }

    const storyRecord = await storageService.insertScheduledStoryRecord({
      telegramUserId: ctx.from.id,
      telegramChatId: ctx.chat.id,
      filePath: activeFilePath,
      imageUrl: activePublicUrl,
      mediaType,
      sourceType,
      sourceFilePath: baseUpload.filePath,
      audioName,
      audioDriveId,
      driveFileId: driveResult.driveFileId,
      driveWebLink: driveResult.driveWebLink,
      status: 'pending_review'
    });

    try {
      await ctx.telegram.deleteMessage(ctx.chat.id, statusMessage.message_id);
    } catch (_) {}

    const caption = buildPreviewCaption({
      sourceType,
      mediaType,
      publicUrl: activePublicUrl,
      audioName,
      driveWebLink: driveResult.driveWebLink,
      driveFileId: driveResult.driveFileId
    });

    const inlineKeyboard = buildPreviewKeyboard(storyRecord.id, Boolean(audioName));
    const extension = mediaType === 'video' ? 'mp4' : 'jpg';

    if (mediaType === 'video') {
      await ctx.replyWithVideo(
        { source: finalBuffer, filename: `historia_${timestamp}.mp4` },
        {
          caption,
          parse_mode: 'HTML',
          ...inlineKeyboard
        }
      );
    } else {
      await ctx.replyWithPhoto(
        { source: finalBuffer },
        {
          caption,
          parse_mode: 'HTML',
          ...inlineKeyboard
        }
      );
    }

    await ctx.replyWithDocument(
      { source: finalBuffer, filename: `historia_${timestamp}.${extension}` },
      {
        caption: '📥 <b>Archivo procesado en alta resolución (1080x1920)</b> listo para guardar en el celular.',
        parse_mode: 'HTML'
      }
    );
  } catch (error) {
    console.error(`[ERROR BOT] Fallo al procesar multimedia: ${error.message}`);
    if (statusMessage) {
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMessage.message_id,
          null,
          `❌ <b>Error durante el procesamiento:</b>\n${escapeHtml(error.message)}`,
          { parse_mode: 'HTML' }
        );
        return;
      } catch (_) {}
    }
    await ctx.reply(`❌ <b>Ocurrió un error:</b> ${escapeHtml(error.message)}`, { parse_mode: 'HTML' });
  }
}

bot.on('photo', async (ctx) => {
  const photos = ctx.message.photo;
  if (!photos || photos.length === 0) return;

  const highestResPhoto = photos[photos.length - 1];
  await handleMediaMessage(ctx, highestResPhoto.file_id, false);
});

bot.on('video', async (ctx) => {
  const video = ctx.message.video;
  if (!video) return;

  await handleMediaMessage(ctx, video.file_id, true);
});

bot.on('animation', async (ctx) => {
  const animation = ctx.message.animation;
  if (!animation) return;

  await handleMediaMessage(ctx, animation.file_id, true);
});

bot.on('document', async (ctx) => {
  const doc = ctx.message.document;
  if (!doc || !doc.mime_type) return;

  const isImage = doc.mime_type.startsWith('image/');
  const isVideo = doc.mime_type.startsWith('video/');

  if (!isImage && !isVideo) {
    return ctx.reply('⚠️ El documento enviado no es válido. Envía una imagen (JPG, PNG, WebP) o un video (MP4, MOV).');
  }

  await handleMediaMessage(ctx, doc.file_id, isVideo);
});

// ==============================================================================
// 4. ACCIONES DEL TECLADO INLINE (CALLBACK QUERIES)
// ==============================================================================

// Acción: Cambiar canción aleatoria (o poner canción si estaba sin audio)
bot.action(/^swap:(.+)$/, async (ctx) => {
  const storyId = ctx.match[1];
  await ctx.answerCbQuery('Buscando otra canción en Google Drive...');

  try {
    const story = await storageService.getStoryById(storyId);
    if (!story) throw new Error('No se encontró la historia en la base de datos.');
    if (!story.source_file_path) throw new Error('Esta historia no tiene archivo base para cambiar de canción.');

    await ctx.editMessageCaption('🔀 <i>Seleccionando otra canción aleatoria y generando nueva previsualización...</i>', {
      parse_mode: 'HTML'
    });

    const newAudio = await storageService.getRandomAudioFromDrive(story.audio_drive_id, true);
    if (!newAudio) {
      throw new Error('No se encontraron canciones en la carpeta de Google Drive (GOOGLE_DRIVE_AUDIO_FOLDER_ID).');
    }

    const baseBuffer = await storageService.downloadFromSupabaseStorage(story.source_file_path);
    const sourceType = story.source_type || 'image';

    const newVideoBuffer =
      sourceType === 'video'
        ? await imageProcessor.replaceVideoAudio(baseBuffer, newAudio.buffer, newAudio.ext)
        : await imageProcessor.createVideoFromImageAndAudio(baseBuffer, newAudio.buffer, newAudio.ext);

    const timestamp = Date.now();
    const newStoragePath = `stories/story_${timestamp}.mp4`;
    const uploadRes = await storageService.uploadToSupabaseStorage(
      newVideoBuffer,
      newStoragePath,
      'video/mp4'
    );

    if (story.file_path && story.file_path !== story.source_file_path) {
      await storageService.deleteSupabaseFile(story.file_path);
    }

    await storageService.updateScheduledStoryRecord(storyId, {
      file_path: uploadRes.filePath,
      image_url: uploadRes.publicUrl,
      media_type: 'video',
      audio_name: newAudio.name,
      audio_drive_id: newAudio.id
    });

    const caption = buildPreviewCaption({
      sourceType,
      mediaType: 'video',
      publicUrl: uploadRes.publicUrl,
      audioName: newAudio.name,
      driveWebLink: story.drive_web_link,
      driveFileId: story.drive_file_id
    });
    const inlineKeyboard = buildPreviewKeyboard(storyId, true);

    await ctx.replyWithVideo(
      { source: newVideoBuffer, filename: `historia_${timestamp}.mp4` },
      { caption, parse_mode: 'HTML', ...inlineKeyboard }
    );

    try {
      await ctx.deleteMessage();
    } catch (_) {}
  } catch (error) {
    console.error(`[ERROR ACCIÓN CAMBIAR CANCIÓN] ${error.message}`);
    await ctx.editMessageCaption(`⚠️ <b>No se pudo cambiar la canción:</b>\n${escapeHtml(error.message)}`, {
      parse_mode: 'HTML',
      ...buildPreviewKeyboard(storyId, true)
    }).catch(() => {});
  }
});

// Acción: Quitar audio (publicar foto estática o video mudo)
bot.action(/^mute:(.+)$/, async (ctx) => {
  const storyId = ctx.match[1];
  await ctx.answerCbQuery('Quitando música...');

  try {
    const story = await storageService.getStoryById(storyId);
    if (!story) throw new Error('No se encontró la historia en la base de datos.');
    if (!story.source_file_path) throw new Error('No se encontró el archivo base sin audio.');

    await ctx.editMessageCaption('🔇 <i>Preparando previsualización sin audio...</i>', {
      parse_mode: 'HTML'
    });

    const sourceType = story.source_type || 'image';
    const baseBuffer = await storageService.downloadFromSupabaseStorage(story.source_file_path);

    let newFilePath = story.source_file_path;
    let newPublicUrl = storageService.getSupabasePublicUrl(story.source_file_path);
    let previewBuffer = baseBuffer;

    // Si el archivo original era un video, generar copia sin pista de audio
    if (sourceType === 'video') {
      previewBuffer = await imageProcessor.stripVideoAudio(baseBuffer);
      const mutedPath = `stories/story_muted_${Date.now()}.mp4`;
      const mutedUpload = await storageService.uploadToSupabaseStorage(
        previewBuffer,
        mutedPath,
        'video/mp4'
      );
      newFilePath = mutedUpload.filePath;
      newPublicUrl = mutedUpload.publicUrl;
    }

    if (story.file_path && story.file_path !== story.source_file_path && story.file_path !== newFilePath) {
      await storageService.deleteSupabaseFile(story.file_path);
    }

    await storageService.updateScheduledStoryRecord(storyId, {
      file_path: newFilePath,
      image_url: newPublicUrl,
      media_type: sourceType,
      audio_name: null,
      audio_drive_id: null
    });

    const caption = buildPreviewCaption({
      sourceType,
      mediaType: sourceType,
      publicUrl: newPublicUrl,
      audioName: null,
      driveWebLink: story.drive_web_link,
      driveFileId: story.drive_file_id
    });
    const inlineKeyboard = buildPreviewKeyboard(storyId, false);

    if (sourceType === 'video') {
      await ctx.replyWithVideo(
        { source: previewBuffer, filename: `historia_sin_audio_${Date.now()}.mp4` },
        { caption, parse_mode: 'HTML', ...inlineKeyboard }
      );
    } else {
      await ctx.replyWithPhoto(
        { source: previewBuffer },
        { caption, parse_mode: 'HTML', ...inlineKeyboard }
      );
    }

    try {
      await ctx.deleteMessage();
    } catch (_) {}
  } catch (error) {
    console.error(`[ERROR ACCIÓN SIN AUDIO] ${error.message}`);
    await ctx.editMessageCaption(`⚠️ <b>Error al quitar el audio:</b>\n${escapeHtml(error.message)}`, {
      parse_mode: 'HTML'
    }).catch(() => {});
  }
});

bot.action(/^pub:(.+)$/, async (ctx) => {
  const storyId = ctx.match[1];
  await ctx.answerCbQuery('Iniciando publicación en IG, FB y WhatsApp...');

  try {
    await ctx.editMessageCaption(
      '⏳ <b>Publicando historia en Instagram, Facebook y WhatsApp...</b>\nPor favor espera unos segundos...',
      { parse_mode: 'HTML' }
    );

    const story = await storageService.getStoryById(storyId);
    if (!story) {
      throw new Error('No se encontró el registro de la historia en la base de datos.');
    }

    if (story.status === 'published') {
      return ctx.editMessageCaption('ℹ️ Esta historia ya fue publicada previamente.');
    }

    const results = await metaService.publishStoryToAll(story.image_url);

    const anyPublished = Boolean(results.instagram?.ok || results.facebook?.ok || results.whatsapp?.ok);

    await storageService.updateScheduledStoryRecord(storyId, {
      status: anyPublished ? 'published' : 'failed',
      published_at: anyPublished ? new Date().toISOString() : null,
      meta_container_id: results.instagram?.containerId || null,
      meta_media_id: results.instagram?.mediaId || null,
      error_message: anyPublished ? null : JSON.stringify(results)
    });

    const igLine = results.instagram?.ok
      ? `✅ Publicada (ID: <code>${escapeHtml(results.instagram.mediaId)}</code>)`
      : `❌ Error: ${escapeHtml(results.instagram?.error)}`;

    const fbLine = results.facebook?.ok
      ? `✅ Publicada (ID: <code>${escapeHtml(results.facebook.id)}</code>)`
      : `❌ Error: ${escapeHtml(results.facebook?.error)}`;

    const waLine = results.whatsapp?.ok
      ? `✅ Publicado (ID: <code>${escapeHtml(results.whatsapp.id)}</code>)`
      : `❌ Error: ${escapeHtml(results.whatsapp?.error)}`;

    const summaryCaption = `
${anyPublished ? '🎉 <b>¡Resultado de Publicación!</b>' : '⚠️ <b>No se pudo publicar en ninguna red</b>'}

📸 <b>Instagram:</b> ${igLine}
📘 <b>Facebook:</b> ${fbLine}
🟢 <b>WhatsApp:</b> ${waLine}
🔊 <b>Audio:</b> ${story.audio_name ? `🎵 ${escapeHtml(story.audio_name)}` : '🔇 Sin audio'}
🕒 <b>Hora:</b> ${new Date().toLocaleTimeString('es-CO', { timeZone: config.system.timezone })}
    `.trim();

    await ctx.editMessageCaption(summaryCaption, { parse_mode: 'HTML' });
  } catch (error) {
    console.error(`[ERROR ACCIÓN PUBLICAR] ${error.message}`);
    await storageService.updateScheduledStoryRecord(storyId, {
      status: 'failed',
      error_message: error.message
    }).catch(() => {});

    const safeError = escapeHtml(error.message);
    try {
      await ctx.editMessageCaption(`⚠️ <b>Error durante la publicación:</b>\n${safeError}`, {
        parse_mode: 'HTML'
      });
    } catch (_) {
      await ctx.editMessageCaption(`⚠️ Error durante la publicación: ${error.message}`).catch(() => {});
    }
  }
});

bot.action(/^sch:(\d{2}):(\d{2}):(.+)$/, async (ctx) => {
  const targetHour = parseInt(ctx.match[1], 10);
  const targetMinute = parseInt(ctx.match[2], 10);
  const storyId = ctx.match[3];

  await ctx.answerCbQuery('Programando historia...');

  try {
    const scheduledDate = schedulerService.calculateScheduledDate(targetHour, targetMinute);

    await storageService.updateScheduledStoryRecord(storyId, {
      status: 'pending',
      scheduled_at: scheduledDate.toISOString()
    });

    const timeLabel = `${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}`;
    const formattedTargetTime = scheduledDate.toLocaleString('es-CO', {
      timeZone: config.system.timezone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit'
    });

    const scheduleCaption = `
⏰ <b>¡Historia Programada con Éxito!</b>

🕒 <b>Hora programada:</b> ${timeLabel} (${formattedTargetTime})
📍 <b>Zona Horaria:</b> ${config.system.timezone}
🤖 El servicio publicará automáticamente la historia en Instagram, Facebook y WhatsApp al cumplirse la hora.
    `.trim();

    await ctx.editMessageCaption(scheduleCaption, { parse_mode: 'HTML' });
  } catch (error) {
    console.error(`[ERROR ACCIÓN PROGRAMAR] ${error.message}`);
    await ctx.editMessageCaption(`⚠️ <b>Error al programar la historia:</b>\n${escapeHtml(error.message)}`, {
      parse_mode: 'HTML'
    });
  }
});

bot.action(/^disc:(.+)$/, async (ctx) => {
  const storyId = ctx.match[1];
  await ctx.answerCbQuery('Historia descartada');

  try {
    const story = await storageService.getStoryById(storyId);
    if (story) {
      await storageService.deleteSupabaseFile(story.file_path);
      if (story.source_file_path && story.source_file_path !== story.file_path) {
        await storageService.deleteSupabaseFile(story.source_file_path);
      }
      await storageService.updateScheduledStoryRecord(storyId, {
        status: 'discarded',
        storage_cleaned: true,
        image_url: 'DISCARDED'
      });
    }

    await ctx.editMessageCaption('❌ <i>Esta historia ha sido descartada y eliminada del almacenamiento.</i>', {
      parse_mode: 'HTML'
    });
  } catch (error) {
    console.error(`[ERROR ACCIÓN DESCARTAR] ${error.message}`);
    await ctx.editMessageCaption('❌ <i>Historia descartada.</i>', { parse_mode: 'HTML' });
  }
});

export default bot;

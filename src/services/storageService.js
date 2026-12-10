import { createClient } from '@supabase/supabase-js';
import { google } from 'googleapis';
import { Readable } from 'stream';
import fs from 'fs';
import path from 'path';
import config from '../config/env.js';

// Polyfill seguro para entornos Node < 22 sin WebSocket nativo habilitado
// Evita excepciones durante la inicialización interna del módulo Realtime de Supabase
if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = class WebSocket {};
}

// Cliente Supabase instanciado con Service Role Key para operaciones de administración y storage
export const supabase = createClient(
  config.supabase.url || 'https://placeholder-project.supabase.co',
  config.supabase.serviceRoleKey || 'placeholder-service-key',
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

// Inicialización de Google Drive API Client
let driveClient = null;

function getDriveClient() {
  if (driveClient) return driveClient;

  const rawJson = (config.googleDrive.credentialsJson || '').trim();
  const hasKeyFile = fs.existsSync(config.googleDrive.credentialsPath);

  if (!rawJson && !hasKeyFile) {
    console.warn(`[WARN] No se encontraron credenciales de Google Drive (ni GOOGLE_CREDENTIALS_JSON ni archivo en ${config.googleDrive.credentialsPath}).`);
    return null;
  }

  try {
    let auth;
    if (rawJson) {
      // Soporta JSON plano o codificado en Base64 en la variable GOOGLE_CREDENTIALS_JSON
      const jsonText = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf-8');
      const credentials = JSON.parse(jsonText);
      auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/drive']
      });
    } else {
      auth = new google.auth.GoogleAuth({
        keyFile: config.googleDrive.credentialsPath,
        scopes: ['https://www.googleapis.com/auth/drive']
      });
    }

    driveClient = google.drive({ version: 'v3', auth });
    return driveClient;
  } catch (error) {
    console.error(`[ERROR] No se pudo inicializar Google Drive client: ${error.message}`);
    return null;
  }
}

const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.wav', '.aac', '.ogg'];

/**
 * Lista los archivos de audio disponibles en el bucket de Supabase Storage (`story-audio`).
 * Acepta cualquier nombre de archivo con extensión .mp3, .m4a, .wav, .aac o .ogg.
 */
export async function listAudioFilesFromSupabase() {
  const audioBucket = config.supabase.audioBucketName;

  const { data, error } = await supabase.storage
    .from(audioBucket)
    .list('', { limit: 200, sortBy: { column: 'name', order: 'asc' } });

  if (error) {
    console.error(`[ERROR] No se pudieron listar audios en Supabase (${audioBucket}): ${error.message}`);
    throw new Error(`Error accediendo al bucket ${audioBucket} en Supabase: ${error.message}`);
  }

  return (data || []).filter((item) => {
    if (!item?.name || item.name.startsWith('.')) return false;
    const lower = item.name.toLowerCase();
    return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
  });
}

/**
 * Selecciona una canción aleatoria del bucket `story-audio` en Supabase Storage y la descarga en memoria.
 * Si se pasa excludeFileId (nombre del archivo anterior) y hay más de 1 canción, evita repetirla.
 */
export async function getRandomAudioFromSupabase(excludeFileId = null, throwOnError = false) {
  const audioBucket = config.supabase.audioBucketName;
  let files = [];

  try {
    files = await listAudioFilesFromSupabase();
  } catch (error) {
    if (throwOnError) throw error;
    console.warn(`[WARN] Fallback sin música por error en Supabase Storage: ${error.message}`);
    return null;
  }

  if (files.length === 0) {
    return null;
  }

  let candidates = files;
  if (excludeFileId && files.length > 1) {
    candidates = files.filter((f) => f.name !== excludeFileId);
  }

  const chosen = candidates[Math.floor(Math.random() * candidates.length)];

  const { data, error } = await supabase.storage
    .from(audioBucket)
    .download(chosen.name);

  if (error) {
    if (throwOnError) {
      throw new Error(`Error descargando canción ${chosen.name}: ${error.message}`);
    }
    console.warn(`[WARN] No se pudo descargar ${chosen.name}: ${error.message}`);
    return null;
  }

  const arrayBuffer = await data.arrayBuffer();
  const ext = path.extname(chosen.name) || '.mp3';

  return {
    id: chosen.name,
    name: chosen.name,
    ext,
    buffer: Buffer.from(arrayBuffer)
  };
}

// Alias de compatibilidad hacia la nueva fuente en Supabase Storage
export const listAudioFilesFromDrive = listAudioFilesFromSupabase;
export const getRandomAudioFromDrive = getRandomAudioFromSupabase;

/**
 * Descarga un archivo desde Supabase Storage como Buffer.
 */
export async function downloadFromSupabaseStorage(filePath) {
  const { data, error } = await supabase.storage
    .from(config.supabase.bucketName)
    .download(filePath);

  if (error) {
    throw new Error(`Error descargando ${filePath} desde Supabase Storage: ${error.message}`);
  }

  const arrayBuffer = await data.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Obtiene la URL pública de un archivo existente en Supabase Storage.
 */
export function getSupabasePublicUrl(filePath) {
  const { data } = supabase.storage
    .from(config.supabase.bucketName)
    .getPublicUrl(filePath);
  return data?.publicUrl || '';
}

/**
 * Detecta automáticamente si el buffer o nombre de archivo corresponde a un video MP4 o a una imagen JPEG.
 */
function detectMediaType(buffer, fileName = '') {
  const header =
    Buffer.isBuffer(buffer) && buffer.length >= 12
      ? buffer.subarray(4, 12).toString('ascii')
      : '';
  const isVideoByHeader =
    header.includes('ftyp') || header.includes('moov') || header.includes('wide');
  const isVideoByName = String(fileName).toLowerCase().endsWith('.mp4');
  const isVideo = isVideoByHeader || isVideoByName;

  return {
    isVideo,
    extension: isVideo ? 'mp4' : 'jpg',
    mimeType: isVideo ? 'video/mp4' : 'image/jpeg'
  };
}

/**
 * Sube la imagen o video a Supabase Storage en el bucket configurado ('social-media').
 * 
 * @param {Buffer} buffer - Archivo procesado en buffer
 * @param {string} filePath - Ruta dentro del bucket (ej. 'stories/story_12345.jpg' o '.mp4')
 * @param {string} [mimeType] - Tipo MIME opcional ('image/jpeg' o 'video/mp4')
 * @returns {Promise<{ filePath: string, publicUrl: string }>}
 */
export async function uploadToSupabaseStorage(buffer, filePath, mimeType) {
  const resolvedMimeType = mimeType || detectMediaType(buffer, filePath).mimeType;

  const { data, error } = await supabase.storage
    .from(config.supabase.bucketName)
    .upload(filePath, buffer, {
      contentType: resolvedMimeType,
      upsert: true
    });

  if (error) {
    throw new Error(`Error subiendo archivo a Supabase Storage: ${error.message}`);
  }

  const { data: publicUrlData } = supabase.storage
    .from(config.supabase.bucketName)
    .getPublicUrl(filePath);

  if (!publicUrlData?.publicUrl) {
    throw new Error('No se pudo generar la URL pública de Supabase Storage.');
  }

  return {
    filePath,
    publicUrl: publicUrlData.publicUrl
  };
}

/**
 * Sube una copia permanente de la imagen o video a Google Drive en la carpeta especificada.
 * 
 * @param {Buffer} buffer - Archivo a respaldar
 * @param {string} fileName - Nombre del archivo en Drive
 * @param {string} [mimeType] - Tipo MIME opcional ('image/jpeg' o 'video/mp4')
 * @returns {Promise<{ driveFileId: string | null, driveWebLink: string | null }>}
 */
export async function uploadToGoogleDrive(buffer, fileName, mimeType) {
  const drive = getDriveClient();
  if (!drive || !config.googleDrive.folderId) {
    console.warn('[WARN] Google Drive no está configurado o no se encontró credenciales. Omitiendo respaldo en Drive.');
    return { driveFileId: null, driveWebLink: null };
  }

  const resolvedMimeType = mimeType || detectMediaType(buffer, fileName).mimeType;

  try {
    const mediaStream = Readable.from(buffer);

    const response = await drive.files.create({
      requestBody: {
        name: fileName,
        parents: [config.googleDrive.folderId]
      },
      media: {
        mimeType: resolvedMimeType,
        body: mediaStream
      },
      fields: 'id, name, webViewLink'
    });

    return {
      driveFileId: response.data.id || null,
      driveWebLink: response.data.webViewLink || null
    };
  } catch (error) {
    console.error(`[ERROR] Falló el respaldo en Google Drive: ${error.message}`);
    // No bloqueamos el flujo principal si Drive falla, pero registramos el error
    return { driveFileId: null, driveWebLink: null, error: error.message };
  }
}

/**
 * Almacenamiento Dual: Ejecuta la subida a Supabase Storage y a Google Drive de manera concurrente.
 * 
 * @param {Buffer} buffer - Buffer de imagen JPEG o video MP4 procesado
 * @param {string} [customName] - Nombre base opcional
 * @returns {Promise<{ filePath: string, publicUrl: string, driveFileId: string | null, driveWebLink: string | null }>}
 */
export async function uploadStoryDual(buffer, customName) {
  const timestamp = Date.now();
  const { extension, mimeType } = detectMediaType(buffer, customName);
  const fileName = customName || `story_${timestamp}.${extension}`;
  const storageFilePath = `stories/${fileName}`;

  // Ejecución simultánea en Supabase y Google Drive
  const [supabaseResult, driveResult] = await Promise.all([
    uploadToSupabaseStorage(buffer, storageFilePath, mimeType),
    uploadToGoogleDrive(buffer, fileName, mimeType)
  ]);

  return {
    filePath: supabaseResult.filePath,
    publicUrl: supabaseResult.publicUrl,
    driveFileId: driveResult.driveFileId,
    driveWebLink: driveResult.driveWebLink
  };
}

/**
 * Elimina un archivo de Supabase Storage.
 * 
 * @param {string} filePath - Ruta del archivo en el bucket
 * @returns {Promise<boolean>}
 */
export async function deleteSupabaseFile(filePath) {
  const { data, error } = await supabase.storage
    .from(config.supabase.bucketName)
    .remove([filePath]);

  if (error) {
    console.error(`[ERROR] No se pudo borrar ${filePath} de Supabase Storage: ${error.message}`);
    return false;
  }

  return true;
}

/**
 * Guarda un registro de historia en la tabla `scheduled_stories`.
 */
export async function insertScheduledStoryRecord({
  telegramUserId,
  telegramChatId,
  filePath,
  imageUrl,
  mediaType = 'image',
  sourceType = 'image',
  sourceFilePath = null,
  audioName = null,
  audioDriveId = null,
  driveFileId = null,
  driveWebLink = null,
  scheduledAt = null,
  status = 'pending_review'
}) {
  const insertPayload = {
    telegram_user_id: telegramUserId,
    telegram_chat_id: telegramChatId,
    file_path: filePath,
    image_url: imageUrl,
    media_type: mediaType,
    source_type: sourceType,
    source_file_path: sourceFilePath,
    audio_name: audioName,
    audio_drive_id: audioDriveId,
    drive_file_id: driveFileId,
    drive_web_link: driveWebLink,
    status,
    scheduled_at: scheduledAt ? scheduledAt.toISOString() : null
  };

  const { data, error } = await supabase
    .from('scheduled_stories')
    .insert([insertPayload])
    .select()
    .single();

  if (error) {
    throw new Error(`Error al insertar en scheduled_stories: ${error.message}`);
  }

  return data;
}

/**
 * Obtiene una historia por su ID único.
 */
export async function getStoryById(id) {
  const { data, error } = await supabase
    .from('scheduled_stories')
    .select('*')
    .eq('id', id)
    .single();

  if (error) {
    throw new Error(`Error al consultar historia ${id}: ${error.message}`);
  }

  return data;
}

/**
 * Actualiza los datos o estado de una historia programada.
 */
export async function updateScheduledStoryRecord(id, fieldsToUpdate) {
  const { data, error } = await supabase
    .from('scheduled_stories')
    .update(fieldsToUpdate)
    .eq('id', id)
    .select()
    .single();

  if (error) {
    throw new Error(`Error al actualizar scheduled_stories (ID: ${id}): ${error.message}`);
  }

  return data;
}

/**
 * Obtiene historias pendientes cuya fecha de programación sea menor o igual a la actual.
 */
export async function getPendingStoriesDue(date = new Date()) {
  const { data, error } = await supabase
    .from('scheduled_stories')
    .select('*')
    .eq('status', 'pending')
    .lte('scheduled_at', date.toISOString())
    .order('scheduled_at', { ascending: true });

  if (error) {
    throw new Error(`Error al consultar historias pendientes: ${error.message}`);
  }

  return data || [];
}

/**
 * Obtiene las historias creadas hace más de 48 horas cuyo almacenamiento no haya sido purgado.
 */
export async function getStoriesForPurge(hoursOld = 48) {
  const cutoffTime = new Date(Date.now() - hoursOld * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from('scheduled_stories')
    .select('id, file_path, source_file_path, image_url, created_at')
    .lt('created_at', cutoffTime)
    .eq('storage_cleaned', false);

  if (error) {
    throw new Error(`Error al consultar historias para purgar: ${error.message}`);
  }

  return data || [];
}

export default {
  supabase,
  listAudioFilesFromSupabase,
  getRandomAudioFromSupabase,
  listAudioFilesFromDrive,
  getRandomAudioFromDrive,
  downloadFromSupabaseStorage,
  getSupabasePublicUrl,
  uploadToSupabaseStorage,
  uploadToGoogleDrive,
  uploadStoryDual,
  deleteSupabaseFile,
  insertScheduledStoryRecord,
  getStoryById,
  updateScheduledStoryRecord,
  getPendingStoriesDue,
  getStoriesForPurge
};

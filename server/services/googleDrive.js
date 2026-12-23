const { google } = require('googleapis');
const { Readable } = require('stream');

/**
 * Integración con Google Drive para el almacenamiento de documentos.
 *
 * Requiere dos variables de entorno:
 *   - GOOGLE_SERVICE_ACCOUNT_JSON: el contenido COMPLETO del archivo JSON de la
 *     cuenta de servicio de Google Cloud (como una sola línea de texto).
 *   - GOOGLE_DRIVE_ROOT_FOLDER_ID: el ID de la carpeta de Drive (compartida con
 *     el correo de la cuenta de servicio, con permiso de Editor) donde se
 *     crearán las subcarpetas de cada estudiante.
 *
 * Si estas variables no están configuradas, las funciones lanzan un error
 * controlado en vez de fallar de forma confusa — así el resto de la app
 * (guardar la ficha) sigue funcionando aunque la carga de documentos no esté
 * lista todavía.
 */

let driveClient = null;
let inicializacionFallo = null;

function obtenerCliente() {
  if (driveClient) return driveClient;
  if (inicializacionFallo) throw inicializacionFallo;

  const credencialesJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!credencialesJson) {
    inicializacionFallo = new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON no está configurada. La carga de documentos a Google Drive no está disponible.'
    );
    throw inicializacionFallo;
  }

  let credenciales;
  try {
    credenciales = JSON.parse(credencialesJson);
  } catch (err) {
    inicializacionFallo = new Error('GOOGLE_SERVICE_ACCOUNT_JSON no contiene un JSON válido.');
    throw inicializacionFallo;
  }

  const auth = new google.auth.GoogleAuth({
    credentials: credenciales,
    scopes: ['https://www.googleapis.com/auth/drive'],
  });

  driveClient = google.drive({ version: 'v3', auth });
  return driveClient;
}

function carpetaRaiz() {
  const id = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID;
  if (!id) throw new Error('GOOGLE_DRIVE_ROOT_FOLDER_ID no está configurada.');
  return id;
}

// Quita acentos y caracteres no válidos para nombres de carpeta/archivo en Drive.
function nombreSeguro(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_\- ]/g, '')
    .trim()
    .slice(0, 120);
}

/**
 * Obtiene (o crea si no existe) la carpeta de Drive de un estudiante,
 * nombrada como "CURP_ApellidoPaterno_ApellidoMaterno_Nombres" (o solo el
 * nombre completo si no hay CURP todavía).
 */
async function obtenerOCrearCarpetaEstudiante({ curp, primerApellido, segundoApellido, nombres }) {
  const drive = obtenerCliente();
  const nombreCarpeta = nombreSeguro(
    [curp, primerApellido, segundoApellido, nombres].filter(Boolean).join('_')
  ) || `ficha_${Date.now()}`;

  const parent = carpetaRaiz();

  const busqueda = await drive.files.list({
    q: `name = '${nombreCarpeta.replace(/'/g, "\\'")}' and '${parent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    spaces: 'drive',
    corpora: 'allDrives',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  if (busqueda.data.files && busqueda.data.files.length) {
    return busqueda.data.files[0].id;
  }

  const nuevaCarpeta = await drive.files.create({
    requestBody: {
      name: nombreCarpeta,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parent],
    },
    fields: 'id',
    supportsAllDrives: true,
  });

  return nuevaCarpeta.data.id;
}

/**
 * Sube un archivo (buffer en memoria) a una carpeta de Drive, con un nombre
 * ya definido por quien llama (convención: CURP_TipoDeDocumento.ext).
 * Devuelve el fileId de Drive.
 */
async function subirArchivo({ buffer, nombreArchivo, mimeType, carpetaId }) {
  const drive = obtenerCliente();

  const respuesta = await drive.files.create({
    requestBody: {
      name: nombreArchivo,
      parents: [carpetaId],
    },
    media: {
      mimeType,
      body: Readable.from(buffer),
    },
    fields: 'id, webViewLink',
    supportsAllDrives: true,
  });

  return { fileId: respuesta.data.id, url: respuesta.data.webViewLink };
}

/**
 * Abre un archivo de Drive para mostrarlo en el panel (la cuenta de servicio lo lee;
 * quien revisa no necesita sesión de Google ni permisos sobre la carpeta).
 */
async function abrirArchivo(fileId) {
  const drive = obtenerCliente();
  const meta = await drive.files.get({ fileId, fields: 'name, mimeType, size', supportsAllDrives: true });
  const r = await drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' });
  return { nombre: meta.data.name, mimeType: meta.data.mimeType, tamano: meta.data.size, stream: r.data };
}

/**
 * Lee (solo lectura) una carpeta general con una subcarpeta por estudiante: devuelve las
 * subcarpetas con sus archivos (incluye los de subcarpetas internas, hasta 3 niveles) y los
 * archivos sueltos de la carpeta general. No modifica nada en Drive.
 */
const TIPO_CARPETA = 'application/vnd.google-apps.folder';
async function listarHijos(drive, carpetaId) {
  const elementos = [];
  let pageToken;
  do {
    const r = await drive.files.list({
      q: `'${String(carpetaId).replace(/[^A-Za-z0-9_-]/g, '')}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, webViewLink, modifiedTime)',
      pageSize: 200, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    elementos.push(...(r.data.files || []));
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  return elementos;
}
async function archivosDe(drive, carpetaId, ruta = '', nivel = 0) {
  const hijos = await listarHijos(drive, carpetaId);
  const archivos = [];
  for (const h of hijos) {
    if (h.mimeType === TIPO_CARPETA) {
      if (nivel < 2) archivos.push(...await archivosDe(drive, h.id, `${ruta}${h.name}/`, nivel + 1));
    } else {
      archivos.push({ id: h.id, nombre: `${ruta}${h.name}`, mime: h.mimeType, tamano: Number(h.size || 0), url: h.webViewLink || null });
    }
  }
  return archivos;
}
async function leerCarpetaGeneral(carpetaId) {
  const drive = obtenerCliente();
  const meta = await drive.files.get({ fileId: carpetaId, fields: 'id, name, mimeType', supportsAllDrives: true });
  if (meta.data.mimeType !== TIPO_CARPETA) throw Object.assign(new Error('El enlace no es de una carpeta.'), { estado: 400 });
  const hijos = await listarHijos(drive, carpetaId);
  const subcarpetas = [], sueltos = [];
  for (const h of hijos) {
    if (h.mimeType === TIPO_CARPETA) subcarpetas.push({ id: h.id, nombre: h.name, url: h.webViewLink || null, archivos: await archivosDe(drive, h.id) });
    else sueltos.push({ id: h.id, nombre: h.name, mime: h.mimeType, tamano: Number(h.size || 0), url: h.webViewLink || null });
  }
  return { carpeta: { id: meta.data.id, nombre: meta.data.name }, subcarpetas, sueltos };
}

module.exports = {
  leerCarpetaGeneral,
  abrirArchivo,
  obtenerOCrearCarpetaEstudiante,
  subirArchivo,
  nombreSeguro,
};

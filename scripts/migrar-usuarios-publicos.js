'use strict';

/*
 * Migra `usuarios` a `usuariosPublicos/{uid}` para el proyecto Firebase
 * `animeflvlite`. Usa Firebase Admin SDK con serviceAccountKey.json.
 *
 * Uso:
 *   node scripts/migrar-usuarios-publicos.js
 *   node scripts/migrar-usuarios-publicos.js --dry-run
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomInt } = require('node:crypto');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { FieldPath, FieldValue, getFirestore } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const DRY_RUN = process.argv.includes('--dry-run') || (process.env.DRY_RUN || '').trim().toLowerCase() === 'true';
const COLLECTION_USUARIOS = process.env.FIRESTORE_COLLECTION_USUARIOS || 'usuarios';
const COLLECTION_PUBLICOS = process.env.FIRESTORE_COLLECTION_PUBLICOS || 'usuariosPublicos';
const PAGE_SIZE = 500;
const BATCH_SIZE = 400;
const MAX_RETRIES = 3;
const CODE_PREFIX = 'AZ-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(level, message) {
  console.log(`${new Date().toISOString()} ${level} ${message}`);
}

function safeError(error) {
  return error && error.message ? error.message : String(error);
}

function initializeFirestore() {
  if (getApps().length) return getFirestore();
  const serviceAccountPath = path.resolve(process.env.SERVICE_ACCOUNT_PATH || path.join(__dirname, '..', 'serviceAccountKey.json'));
  if (!fs.existsSync(serviceAccountPath)) {
    throw new Error(`No existe la cuenta de servicio: ${serviceAccountPath}`);
  }
  initializeApp({ credential: cert(require(serviceAccountPath)) });
  return getFirestore();
}

async function getAllDocs(db, collectionName) {
  const docs = [];
  let lastDocument = null;
  do {
    let query = db.collection(collectionName).orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
    if (lastDocument) query = query.startAfter(lastDocument);
    const page = await query.get();
    docs.push(...page.docs);
    lastDocument = page.docs.at(-1) || null;
    if (page.size < PAGE_SIZE) break;
  } while (lastDocument);
  return docs;
}

function normalizeNombreKey(nombre) {
  return String(nombre || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function generateCodigo(usedCodes) {
  let codigo;
  do {
    codigo = CODE_PREFIX + Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  } while (usedCodes.has(codigo));
  usedCodes.add(codigo);
  return codigo;
}

async function commitWrites(db, writes) {
  let migrados = 0;
  let errores = 0;
  const fallidos = [];

  for (let index = 0; index < writes.length; index += BATCH_SIZE) {
    const chunk = writes.slice(index, index + BATCH_SIZE);
    const label = `[${index + 1}-${Math.min(index + BATCH_SIZE, writes.length)}/${writes.length}]`;
    let committed = false;

    for (let attempt = 0; attempt <= MAX_RETRIES && !committed; attempt += 1) {
      try {
        if (attempt > 0) {
          const backoff = Math.min(30000, 1000 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 400);
          log('WARN', `${label} reintento ${attempt}/${MAX_RETRIES} en ${Math.round(backoff / 1000)} s.`);
          await sleep(backoff);
        }
        const batch = db.batch();
        for (const write of chunk) {
          batch.set(db.collection(COLLECTION_PUBLICOS).doc(write.uid), write.payload, { merge: true });
        }
        await batch.commit();
        committed = true;
        migrados += chunk.length;
        log('INFO', `${label} batch escrito (${chunk.length} usuarios).`);
      } catch (error) {
        if (attempt === MAX_RETRIES) {
          errores += chunk.length;
          fallidos.push(...chunk);
          const uids = chunk.map((write) => write.uid).join(', ');
          log('ERROR', `${label} batch falló tras ${MAX_RETRIES} reintentos: ${safeError(error)}. UIDs: ${uids}`);
        }
      }
    }
  }

  return { migrados, errores, fallidos };
}

async function main() {
  const db = initializeFirestore();
  log('INFO', `Inicio migración | origen=${COLLECTION_USUARIOS} | destino=${COLLECTION_PUBLICOS} | DRY_RUN=${DRY_RUN}`);

  const [usuariosDocs, publicosDocs] = await Promise.all([
    getAllDocs(db, COLLECTION_USUARIOS),
    getAllDocs(db, COLLECTION_PUBLICOS),
  ]);

  const publicosByUid = new Map();
  const usedCodes = new Set();
  for (const doc of publicosDocs) {
    const data = doc.data() || {};
    const codigo = String(data.codigo || '').trim();
    if (codigo) usedCodes.add(codigo);
    publicosByUid.set(doc.id, { hasCodigo: Boolean(codigo), codigo });
  }
  const codigosExistentesCount = usedCodes.size;

  const writes = [];
  const omitidosDetalles = [];

  for (const doc of usuariosDocs) {
    const uid = doc.id;
    const data = doc.data() || {};
    const nombre = String(data.nombre || 'Usuario');
    const email = String(data.email || '');
    const existing = publicosByUid.get(uid);
    if (existing && existing.hasCodigo) {
      omitidosDetalles.push({ uid, nombre, email, codigo: existing.codigo });
      continue;
    }

    const codigo = generateCodigo(usedCodes);
    writes.push({
      uid,
      nombre,
      email,
      codigo,
      payload: {
        nombre,
        foto: '',
        nombreKey: normalizeNombreKey(nombre),
        codigo,
        actualizado: FieldValue.serverTimestamp(),
      },
    });
  }

  // La foto no está en Firestore: vive en Firebase Auth (photoURL).
  // Se consulta por lotes de hasta 100 uids.
  const fotosPorUid = new Map();
  const auth = getAuth();
  for (let index = 0; index < writes.length; index += 100) {
    const chunk = writes.slice(index, index + 100).map((write) => ({ uid: write.uid }));
    try {
      const result = await auth.getUsers(chunk);
      for (const userRecord of result.users) {
        if (userRecord.photoURL) fotosPorUid.set(userRecord.uid, userRecord.photoURL);
      }
      if (result.notFound.length > 0) {
        log('WARN', `${result.notFound.length} uids sin cuenta en Firebase Auth (lote ${index + 1}-${index + chunk.length}): ${result.notFound.map((u) => u.uid).join(', ')}`);
      }
    } catch (error) {
      log('WARN', `No se pudo consultar Firebase Auth para uids ${index + 1}-${index + chunk.length}: ${safeError(error)}. Se migrarán sin foto.`);
    }
  }

  for (const write of writes) {
    write.payload.foto = fotosPorUid.get(write.uid) || '';
  }

  log('INFO', `Usuarios leídos=${usuariosDocs.length} | ya tienen código=${omitidosDetalles.length} | a migrar=${writes.length} | códigos existentes=${codigosExistentesCount} | con foto=${fotosPorUid.size}.`);

  let fallidos = [];
  if (!DRY_RUN) {
    const result = await commitWrites(db, writes);
    fallidos = result.fallidos;
    log('INFO', 'DRY_RUN=false: escritura finalizada.');
  } else {
    log('INFO', 'DRY_RUN=true: no se escribirá nada en Firestore.');
  }

  const fallidosUids = new Set(fallidos.map((write) => write.uid));
  const migradosDetalles = DRY_RUN ? writes : writes.filter((write) => !fallidosUids.has(write.uid));
  const erroresDetalles = fallidos;

  const printDetalle = (titulo, items, codigoLabel = 'codigo') => {
    console.log(`${titulo}: ${items.length}`);
    for (const item of items) {
      console.log(`- ${item.uid} | ${item.nombre} | ${item.email || '-'} | ${item[codigoLabel] || '-'}`);
    }
    if (items.length > 0) console.log('');
  };

  console.log('--- Detalle ---');
  printDetalle('Omitidos (ya tienen código)', omitidosDetalles);
  printDetalle(`Usuarios migrados${DRY_RUN ? ' (simulado)' : ''}`, migradosDetalles);
  if (erroresDetalles.length > 0) {
    printDetalle('Errores (batch falló)', erroresDetalles);
  }

  console.log('--- Resumen ---');
  console.log(`total usuarios: ${usuariosDocs.length}`);
  console.log(`migrados: ${migradosDetalles.length}`);
  console.log(`omitidos: ${omitidosDetalles.length}`);
  console.log(`errores: ${erroresDetalles.length}`);

  if (erroresDetalles.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  log('ERROR', `Fallo de migración: ${safeError(error)}`);
  process.exitCode = 1;
});

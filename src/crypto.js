import crypto from 'node:crypto';

const VERIFY_TOKEN = 'TELEVAULT_MASTER_OK_V1';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function randomBytes(len = 32) {
  return crypto.randomBytes(len);
}

export function deriveMasterKey(password, saltBuffer) {
  if (!password || typeof password !== 'string') {
    throw new Error('Master password is required');
  }
  if (!Buffer.isBuffer(saltBuffer) || saltBuffer.length < 16) {
    throw new Error('Invalid KDF salt');
  }
  return crypto.scryptSync(password, saltBuffer, 32, SCRYPT_PARAMS);
}

export function createKeyVerifier(masterKey) {
  return encryptBytes(Buffer.from(VERIFY_TOKEN, 'utf8'), masterKey, Buffer.from('verifier:v1', 'utf8')).toString('base64');
}

export function verifyMasterKey(masterKey, verifierB64) {
  try {
    const plain = decryptBytes(Buffer.from(verifierB64, 'base64'), masterKey, Buffer.from('verifier:v1', 'utf8'));
    return plain.toString('utf8') === VERIFY_TOKEN;
  } catch {
    return false;
  }
}

export function generateFileKey() {
  return crypto.randomBytes(32);
}

export function wrapFileKey(fileKey, masterKey, fileId) {
  const aad = Buffer.from(`filekey:${fileId}`, 'utf8');
  return encryptBytes(fileKey, masterKey, aad).toString('base64');
}

export function unwrapFileKey(wrappedB64, masterKey, fileId) {
  const aad = Buffer.from(`filekey:${fileId}`, 'utf8');
  return decryptBytes(Buffer.from(wrappedB64, 'base64'), masterKey, aad);
}

/**
 * Encrypt raw bytes with AES-256-GCM.
 * Wire format: [1 byte version=1][12 byte IV][16 byte AUTH TAG][ciphertext...]
 */
export function encryptBytes(plaintextBuf, key, aadBuf = null) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aadBuf) cipher.setAAD(aadBuf);
  const encrypted = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([1]), iv, tag, encrypted]);
}

/**
 * Decrypt bytes produced by encryptBytes(). Throws if key, IV, tag, or AAD fail verification.
 */
export function decryptBytes(blobBuf, key, aadBuf = null) {
  if (!Buffer.isBuffer(blobBuf) || blobBuf.length < 29) {
    throw new Error('Encrypted blob is truncated or corrupted');
  }
  const version = blobBuf[0];
  if (version !== 1) {
    throw new Error(`Unsupported cipher version: ${version}`);
  }
  const iv = blobBuf.subarray(1, 13);
  const tag = blobBuf.subarray(13, 29);
  const ciphertext = blobBuf.subarray(29);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aadBuf) decipher.setAAD(aadBuf);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptString(text, key, context = 'str') {
  return encryptBytes(Buffer.from(text, 'utf8'), key, Buffer.from(context, 'utf8')).toString('base64');
}

export function decryptString(b64, key, context = 'str') {
  return decryptBytes(Buffer.from(b64, 'base64'), key, Buffer.from(context, 'utf8')).toString('utf8');
}

export function chunkAad(fileId, chunkIndex, originalSize, compressed) {
  return Buffer.from(`tvchunk:v1:${fileId}:${chunkIndex}:${originalSize}:${compressed ? 1 : 0}`, 'utf8');
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function opaqueBlobName() {
  return `${crypto.randomBytes(16).toString('hex')}.bin`;
}

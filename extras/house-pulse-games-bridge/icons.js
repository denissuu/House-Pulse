'use strict';

const fs = require('node:fs');
const path = require('node:path');

const IMAGE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp']
]);

// 85 KiB devin aproximativ 116 KiB în base64, sub limita API-ului de 120.000 caractere.
const MAX_ICON_BYTES = 85 * 1024;

async function readImageIcon(file) {
  if (!file) return null;
  const mime = IMAGE_TYPES.get(path.extname(file).toLowerCase());
  if (!mime) return null;
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ICON_BYTES) return null;
    return `data:${mime};base64,${await fs.promises.readFile(file, 'base64')}`;
  } catch {
    return null;
  }
}

module.exports = { readImageIcon, MAX_ICON_BYTES };

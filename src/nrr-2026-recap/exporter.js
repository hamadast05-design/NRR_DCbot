'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const archiver = require('archiver');
const archive = require('./archive');

const MAX_ZIP_BYTES = 7 * 1024 * 1024;
const MAX_BATCH_BYTES = 20 * 1024 * 1024;
const PAGE_SIZE = 1000;

function estimateRowBytes(row) {
  return Buffer.byteLength(JSON.stringify(row)) + Buffer.byteLength(archive.toCsv([row]));
}

function splitRows(rows) {
  const middle = Math.ceil(rows.length / 2);
  return [rows.slice(0, middle), rows.slice(middle)];
}

async function writeZip(rows, filePath, metadata) {
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(filePath);
    const zip = archiver('zip', { zlib: { level: 6 } });
    output.once('close', resolve);
    output.once('error', reject);
    zip.once('error', reject);
    zip.pipe(output);
    zip.append(JSON.stringify({ archive: 'NRR 2026 Recap', ...metadata, messages: rows }), { name: 'messages.json' });
    zip.append(archive.toCsv(rows), { name: 'messages.csv' });
    zip.append(
      'NRR 2026 Recap export\n' +
      'Period: ' + metadata.period + '\n' +
      'Part: ' + metadata.part_number + '\n' +
      'Messages in this part: ' + rows.length + '\n' +
      'The JSON and CSV files contain the same archived messages.\n',
      { name: 'README.txt' }
    );
    zip.finalize().catch(reject);
  });
}

async function writeBoundedVolumes(rows, dir, metadata, state) {
  if (!rows.length) return;
  const partNumber = state.nextPart++;
  const filePath = path.join(dir, 'nrr-2026-archive-part-' + String(partNumber).padStart(3, '0') + '.zip');
  await writeZip(rows, filePath, { ...metadata, part_number: partNumber });
  const stat = await fsp.stat(filePath);
  if (stat.size <= MAX_ZIP_BYTES) {
    state.files.push(filePath);
    return;
  }
  await fsp.unlink(filePath);
  state.nextPart = partNumber;
  if (rows.length <= 1) {
    throw new Error('A single archived message exceeds the safe Discord ZIP attachment limit.');
  }
  const [left, right] = splitRows(rows);
  await writeBoundedVolumes(left, dir, metadata, state);
  await writeBoundedVolumes(right, dir, metadata, state);
}

async function createExportVolumes({ db, guildId, month = null }) {
  const exportedAt = new Date();
  const snapshotAt = exportedAt.toISOString();
  const period = month ? '2026-' + String(month).padStart(2, '0') : '2026';
  const total = await db.countMessages(guildId, month, snapshotAt);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nrr-2026-export-'));
  const state = { files: [], nextPart: 1 };
  const metadata = { period, exported_at: snapshotAt, snapshot_cutoff: snapshotAt };
  let cursor = null;
  let batch = [];
  let batchBytes = 0;
  let exported = 0;

  try {
    while (true) {
      const page = await db.getMessagesPage(guildId, month, cursor, PAGE_SIZE, snapshotAt);
      if (!page.length) break;
      for (const row of page) {
        batch.push(row);
        batchBytes += estimateRowBytes(row);
        exported += 1;
        if (batchBytes >= MAX_BATCH_BYTES) {
          await writeBoundedVolumes(batch, dir, metadata, state);
          batch = [];
          batchBytes = 0;
        }
      }
      const last = page[page.length - 1];
      cursor = { createdAt: last.created_at, messageId: last.message_id };
      if (page.length < PAGE_SIZE) break;
    }
    if (batch.length) await writeBoundedVolumes(batch, dir, metadata, state);
    return { dir, files: state.files, total, exported, period };
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function cleanupExport(exported) {
  if (exported?.dir) await fsp.rm(exported.dir, { recursive: true, force: true }).catch(() => {});
}

module.exports = {
  MAX_ZIP_BYTES,
  MAX_BATCH_BYTES,
  PAGE_SIZE,
  estimateRowBytes,
  splitRows,
  createExportVolumes,
  cleanupExport,
};

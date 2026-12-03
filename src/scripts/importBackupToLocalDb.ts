// ===================================================================
// MongoDB ব্যাকআপ (EJSON ফাইল) থেকে লোকাল SQLite ডাটাবেসে ডাটা ইমপোর্ট
// Usage: node dist/scripts/importBackupToLocalDb.js <backupDir> [dbFile]
// It refuses to write into a collection that already has documents,
// so running it twice can never duplicate or overwrite data.
// ===================================================================

import fs from 'fs';
import path from 'path';
import { BSON } from 'mongodb';
import { openLocalDb } from '../app/db/localDb';

async function main() {
  const backupDir = process.argv[2];
  const dbFile = process.argv[3] || path.join(process.cwd(), 'data', 'techlight.db');
  if (!backupDir || !fs.existsSync(backupDir)) {
    console.error('Backup folder not found:', backupDir);
    process.exit(1);
  }

  const db = openLocalDb(dbFile);
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.indexes.json') && !f.startsWith('_'));

  const report: Record<string, { backup: number; inDb: number }> = {};
  for (const file of files) {
    const name = file.replace(/\.json$/, '');
    const docs = BSON.EJSON.parse(fs.readFileSync(path.join(backupDir, file), 'utf8'), { relaxed: true }) as any[];
    const col = db.collection(name);
    await db.createCollection(name);
    const existing = await col.estimatedDocumentCount();
    if (existing > 0) {
      console.log(`- ${name}: already has ${existing} documents, skipped`);
    } else if (docs.length) {
      await col.insertMany(docs);
    }
    report[name] = { backup: docs.length, inDb: await col.estimatedDocumentCount() };
  }

  let ok = true;
  for (const [name, r] of Object.entries(report)) {
    const status = r.backup === r.inDb ? 'OK' : 'MISMATCH';
    if (status !== 'OK') ok = false;
    console.log(`${status.padEnd(8)} ${name.padEnd(22)} backup=${r.backup} db=${r.inDb}`);
  }
  console.log(ok ? 'All collections match the backup.' : 'Some collections do not match the backup!');
  process.exit(ok ? 0 : 2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

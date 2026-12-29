// Check presets.json on the controller against the backups in data/backups, and restore one.
//   node server/cli-presets.js                 show health + comparison (read-only)
//   node server/cli-presets.js --restore       put the oldest valid backup back (asks nothing: you ran it)
//   node server/cli-presets.js --restore <file from data/backups>
import { Wled } from './wled.js';
import * as store from './store.js';
import { parsePresets, usedIds, listPresetBackups, comparePresetsBackup, restorePresetsBackup, deviceOf } from './presets.js';

const args = process.argv.slice(2);
const cfg = store.loadConfig();
const hostArg = args.indexOf('--host');
const target = { ...cfg.wled, host: hostArg >= 0 ? args[hostArg + 1] : cfg.wled.host, timeoutMs: 8000 };
if (!target.host) { console.error('No WLED address. Use --host <address> or set it in the app.'); process.exit(1); }
const ctx = { wled: new Wled(() => target), target: () => target, sim: null };

const text = await ctx.wled.readFile('presets.json');
const now = parsePresets(text);
console.log(`Controller ${target.host}: presets.json ${text === null ? 'missing' : `${text.length} bytes, ${now ? `valid, ${usedIds(now).length} presets` : 'NOT VALID JSON'}`}`);
const backups = listPresetBackups(ctx).filter((b) => b.valid);
if (!backups.length) { console.log(`No valid presets backups of ${deviceOf(ctx)} in data/backups.`); process.exit(0); }
const ri = args.indexOf('--restore');
const named = ri >= 0 && args[ri + 1] && !args[ri + 1].startsWith('--') ? args[ri + 1] : null;
const file = named || backups[backups.length - 1].file; // oldest = before TreeMapper wrote anything
const cmp = await comparePresetsBackup(ctx, file);
console.log(`Backup ${file}: ${cmp.backupBytes} bytes. ${cmp.identical ? 'Identical to the controller.' : `${cmp.differingBytes} bytes differ${cmp.affected.length ? `, inside preset ${cmp.affected.map((a) => `${a.id} "${a.name}"`).join(', ')}` : ''}.`}`);
if (ri < 0) { if (!cmp.identical) console.log('Run again with --restore to put this backup back on the controller.'); process.exit(0); }
if (cmp.identical) { console.log('Nothing to restore.'); process.exit(0); }
const r = await restorePresetsBackup(ctx, file);
console.log(`Restored and verified byte for byte (${r.bytes} bytes, ${r.attempts} upload${r.attempts > 1 ? 's' : ''}).${r.replacedCopy ? ` The replaced file was kept as data/${r.replacedCopy}.` : ''}`);
const after = parsePresets(await ctx.wled.readFile('presets.json'));
console.log(`Controller now: ${after ? `valid, ${usedIds(after).length} presets` : 'NOT VALID'}`);
process.exit(0);

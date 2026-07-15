// Copies node/credential icons (svg/png) into dist/ preserving their relative
// path, so n8n can resolve `icon: 'file:aiwarden.svg'` next to the compiled
// node. tsc only emits .js/.d.ts, not static assets.
import { cp, mkdir, readdir } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';

const ICON_EXT = new Set(['.svg', '.png']);
const SRC_DIRS = ['nodes', 'credentials'];

async function walk(dir) {
	const out = [];
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await walk(full)));
		} else if (ICON_EXT.has(extname(entry.name))) {
			out.push(full);
		}
	}
	return out;
}

let copied = 0;
for (const base of SRC_DIRS) {
	for (const file of await walk(base)) {
		const dest = join('dist', file);
		await mkdir(dirname(dest), { recursive: true });
		await cp(file, dest);
		copied += 1;
	}
}
console.log(`copy-icons: ${copied} icon(s) copied to dist/`);

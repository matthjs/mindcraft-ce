import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';

// Named places the bot remembers (base, last death spot, quarries / sand pits...). Saved to
// bots/<name>/places.json so a restart does not forget them. Each place can carry a note and a tally of what
// has been dug near it, so a quarry learns what it yields.
export class MemoryBank {
	constructor(file = null) {
		this.file = file;
		this.memory = {}; // name -> [x, y, z]
		this.info = {};   // name -> { note, found: { blockName: count } }
		try {
			if (file && existsSync(file)) {
				const j = JSON.parse(readFileSync(file, 'utf8'));
				this.memory = j.places || {};
				this.info = j.info || {};
			}
		} catch {}
	}

	_save() {
		if (!this.file) return;
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			writeFileSync(this.file, JSON.stringify({ places: this.memory, info: this.info }, null, 1));
		} catch {}
	}

	rememberPlace(name, x, y, z, note = null) {
		this.memory[name] = [x, y, z];
		this.info[name] ??= { found: {} };
		this.info[name].found ??= {};
		if (note != null && String(note).trim()) this.info[name].note = String(note).trim().slice(0, 300);
		this._save();
	}

	recallPlace(name) {
		return this.memory[name];
	}

	forgetPlace(name) {
		delete this.memory[name];
		delete this.info[name];
		this._save();
	}

	notePlace(name, note) {
		if (!this.memory[name]) return false;
		this.info[name] ??= { found: {} };
		this.info[name].note = String(note || '').trim().slice(0, 300);
		this._save();
		return true;
	}

	listPlaces() {
		return Object.keys(this.memory).map(name => ({
			name, pos: this.memory[name],
			note: this.info[name]?.note || '', found: this.info[name]?.found || {},
		}));
	}

	// A block was dug at pos: tally it for every saved place near enough to be its source.
	recordFound(pos, blockName, n = 1) {
		if (!pos || !blockName) return;
		let changed = false;
		for (const name of Object.keys(this.memory)) {
			const [x, y, z] = this.memory[name];
			if (Math.abs(pos.x - x) <= 24 && Math.abs(pos.z - z) <= 24 && Math.abs(pos.y - y) <= 20) {
				const info = (this.info[name] ??= { found: {} });
				info.found ??= {};
				info.found[blockName] = (info.found[blockName] || 0) + n;
				changed = true;
			}
		}
		if (changed) this._save();
	}

	getJson() {
		return { places: this.memory, info: this.info };
	}

	loadJson(json) {
		this.memory = json.places || json || {};
		this.info = json.info || {};
	}

	getKeys() {
		return Object.keys(this.memory).join(', ')
	}
}

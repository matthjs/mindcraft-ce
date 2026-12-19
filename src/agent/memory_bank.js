import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';

// Named places the bot remembers (base, last death spot, collection spots...). Saved to
// bots/<name>/places.json so a restart does not forget them. Each place can carry a note and a tally of what
// has been dug near it, so a collection spot learns what it yields.
// The list is kept small on purpose (it is shown to the model on every request): at most MAX_PLACES places,
// the oldest non-essential ones go first; a note is cut to NOTE_LEN; a found-tally keeps its top FOUND_KEYS.
const MAX_PLACES = 20;
const NOTE_LEN = 120;
const FOUND_KEYS = 12;
const ESSENTIAL = name => name === 'base' || name === 'last_death_position' || /^collection_spot/.test(name);

export class MemoryBank {
	constructor(file = null) {
		this.file = file;
		this.memory = {}; // name -> [x, y, z]
		this.info = {};   // name -> { note, found: { blockName: count } }
		this.chests = {}; // "x,y,z" -> { at, items: { itemName: count } } (last seen contents)
		try {
			if (file && existsSync(file)) {
				const j = JSON.parse(readFileSync(file, 'utf8'));
				this.memory = j.places || {};
				this.info = j.info || {};
				this.chests = j.chests || {};
			}
		} catch {}
	}

	_save() {
		if (!this.file) return;
		try {
			this._mergeDisk(); // keep places/chests edited on disk while the bot was running
			mkdirSync(dirname(this.file), { recursive: true });
			writeFileSync(this.file, JSON.stringify({ places: this.memory, info: this.info, chests: this.chests }, null, 1));
		} catch {}
	}

	// places.json can be edited from outside the running bot (an owner setting a collection spot, a script
	// adding a place). Without this, the next save from the bot's older in-memory copy silently dropped those
	// entries - collection_spot_stone disappeared that way. Merge disk entries the bot has never seen, and any
	// owner place whose disk copy is newer than the one in memory.
	_mergeDisk() {
		if (!this.file || !existsSync(this.file)) return;
		try {
			const disk = JSON.parse(readFileSync(this.file, 'utf8'));
			for (const [name, pos] of Object.entries(disk.places || {})) {
				const dinfo = disk.info?.[name] || {};
				const mine = this.info[name] || {};
				const outsideOwner = dinfo.source === 'owner' && (dinfo.at || 0) > (mine.at || 0);
				if (!this.memory[name] || outsideOwner) {
					this.memory[name] = pos;
					this.info[name] = { ...dinfo };
				}
			}
			for (const [key, c] of Object.entries(disk.chests || {})) {
				const mine = this.chests[key];
				if (!mine || (c.at || 0) > (mine.at || 0)) this.chests[key] = c;
			}
		} catch {}
	}

	// source: 'owner' for places an owner set (written into places.json, or a spot an owner pointed at),
	// 'bot' for places the bot saved itself with rememberHere. Owner places are never moved or dropped by the
	// bot or by the size cap; the two groups are listed apart in the prompt.
	rememberPlace(name, x, y, z, note = null, source = 'bot') {
		name = String(name || '').trim().slice(0, 40);
		if (!name) return false;
		const existing = this.info[name];
		if (existing?.source === 'owner' && source !== 'owner') return false; // the bot may not move an owner's place
		// Over the cap: drop the oldest bot-remembered place that is not essential; owner places stay.
		if (!this.memory[name] && Object.keys(this.memory).length >= MAX_PLACES) {
			const victims = Object.keys(this.memory).filter(n => !ESSENTIAL(n) && this.info[n]?.source !== 'owner')
				.sort((a, b) => (this.info[a]?.at || 0) - (this.info[b]?.at || 0));
			while (Object.keys(this.memory).length >= MAX_PLACES && victims.length) {
				const v = victims.shift();
				delete this.memory[v]; delete this.info[v];
			}
			if (Object.keys(this.memory).length >= MAX_PLACES) return false; // all full of protected places
		}
		this.memory[name] = [x, y, z];
		this.info[name] ??= { found: {} };
		this.info[name].found ??= {};
		this.info[name].source = source === 'owner' ? 'owner' : (this.info[name].source || 'bot');
		this.info[name].at = Date.now();
		if (note != null && String(note).trim()) this.info[name].note = String(note).trim().slice(0, NOTE_LEN);
		this._save();
		return true;
	}

	recallPlace(name) {
		return this.memory[name];
	}

	forgetPlace(name) {
		delete this.memory[name];
		delete this.info[name];
		this._save();
	}

	// The contents of a chest as last seen (viewChest / putInChest / takeFromChest): what was banked stays known
	// instead of being gathered all over again. Kept small: top 16 item kinds, max 12 chests.
	rememberChest(pos, itemCounts) {
		if (!pos) return;
		const items = Object.entries(itemCounts || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 16);
		const key = `${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}`;
		this.chests[key] = { at: Date.now(), items: Object.fromEntries(items) };
		const keys = Object.keys(this.chests);
		if (keys.length > 12) {
			const oldest = keys.sort((a, b) => (this.chests[a].at || 0) - (this.chests[b].at || 0)).slice(0, keys.length - 12);
			for (const k of oldest) delete this.chests[k];
		}
		this._save();
	}

	chestList() {
		return Object.entries(this.chests).map(([pos, c]) => ({ pos, at: c.at || 0, items: c.items || {} }));
	}

	notePlace(name, note) {
		if (!this.memory[name]) return false;
		this.info[name] ??= { found: {} };
		this.info[name].note = String(note || '').trim().slice(0, NOTE_LEN);
		this._save();
		return true;
	}

	listPlaces() {
		return Object.keys(this.memory).map(name => ({
			name, pos: this.memory[name],
			note: this.info[name]?.note || '', found: this.info[name]?.found || {},
			source: this.info[name]?.source === 'owner' ? 'owner' : 'bot',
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
				info.found[blockName] = Math.min(9999, (info.found[blockName] || 0) + n);
				// Keep the tally small: only the FOUND_KEYS most-dug blocks stay on record.
				const keys = Object.keys(info.found);
				if (keys.length > FOUND_KEYS) {
					const keep = keys.sort((a, b) => info.found[b] - info.found[a]).slice(0, FOUND_KEYS);
					info.found = Object.fromEntries(keep.map(k => [k, info.found[k]]));
				}
				info.at = Date.now();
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

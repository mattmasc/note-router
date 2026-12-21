import {
	type ButtonComponent,
	type TAbstractFile,
	App,
	CachedMetadata,
	Modal,
	Notice,
	Plugin,
	Setting,
	TFile,
	TFolder,
	getAllTags
} from 'obsidian';
import {
	decide,
	evaluate,
	Note,
	PreparedRules,
	prepareRules,
	targetPath
} from './rules';
import {matchModeLabels} from './rule-labels';
import {RouterSettings} from './settings-tab';

interface Settings {
	excludedFolders: string[];
	metadata: boolean;
	open: boolean;
	interval: boolean;
	minutes: number
}

const defaults: Settings = {excludedFolders: [], metadata: false, open: false, interval: false, minutes: 15};
const scanChunkSize = 256;
const pageSize = 100;

interface Row {
	file: TFile;
	source: string;
	target: string;
	index: number;
	rule: string;
	stamp: number;
	blocked?: string
}

interface Move {
	source: string;
	target: string;
	file: TFile;
	stamp: number
}

interface MoveResult {
	source: string;
	target: string;
	status: 'moved' | 'blocked' | 'skipped' | 'failed';
	reason?: string
}

interface BatchResult {
	items: MoveResult[];
	batch: Move[]
}

interface ScanOptions {
	summary?: PreviewSummary;
	automatic?: boolean;
	shouldContinue?: () => boolean;
}

interface ApplyOptions {
	showFailureNotices?: boolean;
	shouldContinue?: () => boolean;
}

interface PreviewSummary {
	total: number;
	excluded: number;
	protected: number;
	waiting: number;
	unmatched: number;
	alreadyFiled: number
}

type RoutingAssessment =
	| {kind: 'excluded' | 'waiting' | 'protected'}
	| {kind: 'defer' | 'unmatched'; note: Note}
	| {kind: 'alreadyFiled'; note: Note; index: number}
	| {kind: 'move'; note: Note; row: Row};

export default class NoteRouter extends Plugin {
	settings: Settings = {...defaults, excludedFolders: []};
	private ruleData: unknown = [];
	private preparedRules: PreparedRules | null = prepareRules([]);
	private previewRequest = 0;
	private intervalRevision = 0;
	private settingsWrites: Promise<void> = Promise.resolve();
	stopped = false;
	queue: Promise<void> = Promise.resolve();
	timers = new Map<TFile, number>();
	intervalTimer: number | undefined;
	sweeping = false;
	history: Move[][] = [];
	undoSuppressed = new WeakSet<TFile>();
	pendingOpen = new WeakSet<TFile>();

	async onload() {
		const data: unknown = await this.loadData();
		const saved = data && typeof data === 'object' ? data as Record<string, unknown> : {};
		const {rules = [], ...stored} = saved;
		const {excludedFolders, metadata, open, interval, minutes} = stored;
		this.settings = {
			...stored,
			excludedFolders: Array.isArray(excludedFolders)
				? excludedFolders.filter((folder): folder is string => typeof folder === 'string') : [],
			metadata: typeof metadata === 'boolean' ? metadata : defaults.metadata,
			open: typeof open === 'boolean' ? open : defaults.open,
			interval: interval === true && (minutes === undefined || typeof minutes === 'number'),
			minutes: typeof minutes === 'number' ? minutes : defaults.minutes
		};
		this.setRules(rules);
		if (this.preparedRules) this.ruleData = this.preparedRules.rules;
		else new Notice('Note Router: invalid saved rules; filing suspended.');
		this.addSettingTab(new RouterSettings(this.app, this));
		this.addCommand({id: 'preview-note-moves', name: 'Preview note moves', callback: () => void this.preview()});
		this.addCommand({
			id: 'undo-last-moves',
			name: 'Undo last note moves',
			callback: () => this.enqueue(() => this.undo())
		});
		this.addCommand({
			id: 'diagnose-active-note',
			name: 'Diagnose routing for active note',
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== 'md') return false;
				if (!checking) new DiagnosticModal(this.app, this, file).open();
				return true;
			}
		});
		this.registerEvent(this.app.metadataCache.on('changed', file => {
			if (this.pendingOpen.has(file) && this.app.metadataCache.getFileCache(file)) {
				this.pendingOpen.delete(file);
				if (this.settings.open && !this.undoSuppressed.has(file)) {
					this.enqueueOpen(file);
					return;
				}
			}
			if (this.undoSuppressed.has(file) || !this.settings.metadata) return;
			const old = this.timers.get(file);
			if (old !== undefined) window.clearTimeout(old);
			const path = file.path;
			this.timers.set(file, window.setTimeout(() => {
				this.timers.delete(file);
				if (this.settings.metadata) {
					this.enqueuePaths([path], () => this.settings.metadata && this.app.vault.getAbstractFileByPath(path) === file);
				}
			}, 1500));
		}));
		this.registerEvent(this.app.workspace.on('file-open', file => {
			if (this.settings.open && file instanceof TFile && file.extension === 'md') {
				this.enqueueOpen(file);
			}
		}));
		this.resetInterval();
	}

	onunload() {
		this.stopped = true;
		for (const t of this.timers.values()) window.clearTimeout(t);
		this.timers.clear();
		if (this.intervalTimer) window.clearInterval(this.intervalTimer);
	}

	private queueSettingsWrite(write: () => Promise<void>): Promise<void> {
		const result = this.settingsWrites.then(write);
		this.settingsWrites = result.catch(() => {});
		return result;
	}

	private persistSettings(rules: unknown): Promise<void> {
		return this.saveData({...this.settings, excludedFolders: this.settings.excludedFolders.slice(), rules});
	}

	save() {
		return this.queueSettingsWrite(() => this.persistSettings(this.ruleData));
	}

	get savedRules(): unknown {
		return this.ruleData;
	}

	getPreparedRules(): PreparedRules | null {
		return this.preparedRules;
	}

	private setRules(rules: unknown) {
		this.ruleData = rules;
		try {
			this.preparedRules = prepareRules(rules);
		} catch {
			this.preparedRules = null;
		}
	}

	updateRules(edit: (rules: unknown[]) => void) {
		return this.queueSettingsWrite(async () => {
			const rules = Array.isArray(this.ruleData) ? this.ruleData.slice() : [];
			edit(rules);
			await this.persistSettings(rules);
			this.setRules(rules);
		});
	}

	resetInterval() {
		const revision = ++this.intervalRevision;
		if (this.intervalTimer) window.clearInterval(this.intervalTimer);
		this.intervalTimer = undefined;
		const {interval, minutes} = this.settings;
		if (!interval || !Number.isFinite(minutes) || minutes <= 0) return;

		const shouldContinue = () => this.settings.interval && revision === this.intervalRevision;
		this.intervalTimer = window.setInterval(() => {
			if (!shouldContinue() || this.sweeping || !this.getPreparedRules()?.enabled.length) return;
			this.sweeping = true;
			this.enqueue(async () => {
				const rules = this.getPreparedRules();
				if (!shouldContinue() || !rules?.enabled.length) return;
				const paths = this.intervalPaths(rules);
				const rows = await this.scanInChunks(paths, rules, {automatic: true, shouldContinue});
				if (rows) await this.apply(rows, {shouldContinue});
			}, () => {
				this.sweeping = false;
			});
		}, minutes * 60000);
	}

	private intervalPaths(rules: PreparedRules): string[] {
		const scopes = new Set(rules.enabled.map(entry => entry.sourceFolder));
		if (scopes.has('')) return this.app.vault.getMarkdownFiles().map(file => file.path);

		const entries: TAbstractFile[] = [...scopes].map(scope => this.app.vault.getAbstractFileByPath(scope))
			.filter((folder): folder is TFolder => folder instanceof TFolder);
		const visited = new Set<TFolder>();
		const paths: string[] = [];
		while (entries.length) {
			const entry = entries.pop();
			if (!entry || this.excluded(entry instanceof TFolder ? entry.path + '/' : entry.path)) continue;
			if (entry instanceof TFolder && !visited.has(entry)) {
				visited.add(entry);
				for (const child of entry.children) entries.push(child);
			} else if (entry instanceof TFile && entry.extension === 'md') {
				paths.push(entry.path);
			}
		}
		return paths;
	}

	note(file: TFile, path = file.path): Note {
		const cache: CachedMetadata | null = this.app.metadataCache.getFileCache(file);
		return {path, tags: cache ? (getAllTags(cache) ?? []) : null, frontmatter: cache?.frontmatter ?? null};
	}

	excluded(path: string, folders = this.settings.excludedFolders): boolean {
		return folders.some(folder => path.startsWith(folder + '/'));
	}

	assessRouting(file: TFile, rules: PreparedRules, now = new Date(), exclusions = this.settings.excludedFolders): RoutingAssessment {
		const path = file.path;
		if (this.excluded(path, exclusions)) return {kind: 'excluded'};
		const note = this.note(file);
		if (note.tags === null) return {kind: 'waiting'};
		if (note.frontmatter?.['note-router'] === 'disabled') return {kind: 'protected'};
		const decision = decide(note, rules);
		if (decision.kind !== 'match') return {kind: decision.kind === 'defer' ? 'defer' : 'unmatched', note};

		const {entry} = decision;
		const resolved = entry.resolve(note.frontmatter, now);
		const target = targetPath(path, 'path' in resolved ? resolved.path : entry.rule.destination);
		if ('path' in resolved && target === path) {
			return {kind: 'alreadyFiled', note, index: entry.index};
		}
		const row: Row = {file, source: path, target, index: entry.index, rule: entry.fingerprint, stamp: file.stat.mtime};
		if ('error' in resolved) {
			row.blocked = resolved.error;
			return {kind: 'move', note, row};
		}
		const dest = resolved.path ? this.app.vault.getAbstractFileByPath(resolved.path) : this.app.vault.getRoot();
		if (!(dest instanceof TFolder)) row.blocked = 'Destination folder is missing';
		else if (this.app.vault.getAbstractFileByPath(target)) row.blocked = 'Target already exists';
		else if (!this.excluded(target, exclusions)) {
			const next = decide({...note, path: target}, rules);
			if (next.kind === 'defer') row.blocked = 'Metadata unavailable at destination';
			else if (next.kind === 'match') {
				const nextDestination = next.entry.resolve(note.frontmatter, now);
				if ('error' in nextDestination) row.blocked = `Next rule: ${nextDestination.error}`;
				else if (targetPath(target, nextDestination.path) !== target) row.blocked = 'Would immediately move again';
			}
		}
		return {kind: 'move', note, row};
	}

	private rowFor(file: TFile, rules: PreparedRules, now: Date, exclusions: string[], summary?: PreviewSummary): Row | undefined {
		const assessment = this.assessRouting(file, rules, now, exclusions);
		if (summary) summary.total++;
		if (assessment.kind === 'move') return assessment.row;
		if (summary) summary[assessment.kind === 'defer' ? 'waiting' : assessment.kind]++;
		return undefined;
	}

	private *scan(paths: string[], rules: PreparedRules, {summary, automatic}: ScanOptions, yieldBetweenChunks = false): Generator<void, Row[]> {
		const rows: Row[] = [];
		if (!summary && !rules.enabled.length) return rows;
		// A file can change while the scan yields. Recheck duplicate claims so a stale claimant can release its target.
		const conflictsToRecheck = yieldBetweenChunks && paths.length > scanChunkSize
			? new Map<string, Row[]>()
			: undefined;
		const now = new Date(), exclusions = this.settings.excludedFolders.slice();
		const seen = new Set<string>(), claims = new Map<string, Row>();
		for (let index = 0; index < paths.length; index++) {
			if (yieldBetweenChunks && index > 0 && index % scanChunkSize === 0) yield;
			const path = paths[index]!;
			if (seen.has(path)) continue;
			seen.add(path);
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile) || file.extension !== 'md' || (automatic && this.undoSuppressed.has(file))) continue;
			const row = this.rowFor(file, rules, now, exclusions, summary);
			if (!row) continue;
			if (!row.blocked) {
				const first = claims.get(row.target);
				if (first) {
					row.blocked = 'Multiple notes claim this target';
					first.blocked = row.blocked;
					if (conflictsToRecheck) {
						const group = conflictsToRecheck.get(row.target);
						if (group) group.push(row);
						else conflictsToRecheck.set(row.target, [first, row]);
					}
				} else {
					claims.set(row.target, row);
				}
			}
			rows.push(row);
		}
		if (conflictsToRecheck?.size) yield* this.recheckConflicts(conflictsToRecheck, rules, automatic);
		return rows;
	}

	rows(paths: string[], options: ScanOptions = {}): Row[] {
		const rules = this.getPreparedRules();
		if (!rules) return [];
		const scan = this.scan(paths, rules, options);
		for (let step = scan.next(); ; step = scan.next()) {
			if (step.done) return step.value;
		}
	}

	private async scanInChunks(paths: string[], rules: PreparedRules, options: ScanOptions): Promise<Row[] | undefined> {
		const scan = this.scan(paths, rules, options, true);
		for (let step = scan.next(); ; step = scan.next()) {
			if (step.done) return step.value;
			await new Promise<void>(resolve => window.setTimeout(resolve, 0));
			if (this.stopped || options.shouldContinue?.() === false) return;
		}
	}

	private *recheckConflicts(conflicts: Map<string, Row[]>, rules: PreparedRules, automatic = false): Generator<void> {
		const now = new Date();
		let checked = 0;
		for (const group of conflicts.values()) {
			let eligible: Row | undefined;
			let eligibleCount = 0;
			for (const row of group) {
				if (checked++ % scanChunkSize === 0) yield;
				const file = this.app.vault.getAbstractFileByPath(row.source);
				const current = this.matchesSource(row, file) && file.extension === 'md' && !(automatic && this.undoSuppressed.has(file))
					? this.rowFor(file, rules, now, this.settings.excludedFolders)
					: undefined;
				if (!current || !this.sameDecision(row, current)) {
					row.blocked = 'Note changed during scan';
				} else if (current.blocked) {
					row.blocked = current.blocked;
				} else {
					eligible = row;
					eligibleCount++;
				}
			}
			if (eligibleCount === 1 && eligible) delete eligible.blocked;
		}
	}

	async preview() {
		const request = ++this.previewRequest;
		const rules = this.getPreparedRules();
		if (!rules) {
			new Notice('Note Router suspended: invalid settings rules');
			return;
		}
		const summary: PreviewSummary = {total: 0, excluded: 0, protected: 0, waiting: 0, unmatched: 0, alreadyFiled: 0};
		const rows = await this.scanInChunks(this.app.vault.getMarkdownFiles().map(file => file.path), rules, {summary, shouldContinue: () => request === this.previewRequest});
		if (rows && !this.stopped && request === this.previewRequest) {
			new PreviewModal(this.app, this, rows, summary, rules.enabled.length > 0).open();
		}
	}

	enqueueOpen(file: TFile) {
		this.enqueue(async () => {
			if (!this.settings.open || this.undoSuppressed.has(file) || this.app.vault.getAbstractFileByPath(file.path) !== file) return;
			if (!this.app.metadataCache.getFileCache(file)) {
				this.pendingOpen.add(file);
				return;
			}
			await this.apply(this.rows([file.path]));
		});
	}

	enqueuePaths(paths: string[], shouldContinue?: () => boolean) {
		this.enqueue(async () => {
			if (shouldContinue?.() === false) return;
			await this.apply(this.rows(paths, {automatic: true}));
		});
	}

	enqueue(job: () => Promise<void>, done?: () => void) {
		this.queue = this.queue.then(async () => {
			if (!this.stopped) await job();
		}).catch(e => {
			new Notice(`Note Router: ${String(e)}`);
		}).finally(() => done?.());
	}

	private matchesSource(row: Row, file: unknown): file is TFile {
		return file === row.file && row.file.stat.mtime === row.stamp;
	}

	private sameDecision(row: Row, current: Row): boolean {
		return current.target === row.target && current.index === row.index && current.rule === row.rule;
	}

	async apply(rows: Row[], {showFailureNotices = true, shouldContinue}: ApplyOptions = {}): Promise<BatchResult> {
		const batch: Move[] = [], items: MoveResult[] = [];
		try {
			for (const row of rows) {
				if (shouldContinue?.() === false) break;
				const record = (status: MoveResult['status'], reason?: string) => items.push({
					source: row.source,
					target: row.target,
					status, ...(reason ? {reason} : {})
				});
				if (row.blocked) {
					record('blocked', row.blocked);
					continue;
				}
				if (this.stopped) {
					record('skipped', 'Plugin stopped');
					continue;
				}
				const rules = this.getPreparedRules();
				if (!rules) {
					record('skipped', 'Routing rules are invalid');
					continue;
				}
				const file = this.app.vault.getAbstractFileByPath(row.source);
				if (!this.matchesSource(row, file)) {
					record('skipped', 'Note changed or is no longer at its original path');
					continue;
				}
				const current = file.extension === 'md' ? this.rowFor(file, rules, new Date(), this.settings.excludedFolders) : undefined;
				if (!current || !this.sameDecision(row, current)) {
					record('skipped', 'Routing decision changed since preview');
					continue;
				}
				if (current.blocked) {
					record('skipped', `Move is now blocked: ${current.blocked}`);
					continue;
				}
				try {
					await this.app.fileManager.renameFile(file, row.target);
					batch.push({source: row.source, target: row.target, file, stamp: file.stat.mtime});
					this.undoSuppressed.delete(file);
					record('moved');
				} catch (e) {
					const reason = String(e);
					record('failed', reason);
					if (showFailureNotices) new Notice(`Note Router: could not move ${row.source}: ${reason}`);
				}
			}
		} finally {
			if (batch.length) this.history.push(batch);
		}
		return {items, batch};
	}

	private canUndo(move: Move): boolean {
		if (this.stopped || move.file.stat.mtime !== move.stamp) return false;
		const vault = this.app.vault;
		if (vault.getAbstractFileByPath(move.target) !== move.file || vault.getAbstractFileByPath(move.source)) return false;

		const separator = move.source.lastIndexOf('/');
		if (separator < 0) return Boolean(vault.getRoot());
		const folder = vault.getAbstractFileByPath(move.source.slice(0, separator));
		return folder instanceof TFolder;
	}

	async undo() {
		const batch = this.history.pop();
		if (!batch) {
			new Notice('Note Router: no moves to undo in this session');
			return;
		}
		const remaining: Move[] = [];
		let undone = 0;
		for (const move of [...batch].reverse()) {
			if (!this.canUndo(move)) {
				remaining.push(move);
				continue;
			}
			const alreadySuppressed = this.undoSuppressed.has(move.file);
			this.undoSuppressed.add(move.file);
			try {
				await this.app.fileManager.renameFile(move.file, move.source);
				undone++;
			} catch {
				if (!alreadySuppressed) this.undoSuppressed.delete(move.file);
				remaining.push(move);
			}
		}
		if (remaining.length) this.history.push(remaining.reverse());
		new Notice(`Note Router: undone ${undone} move(s)${remaining.length ? `; ${remaining.length} skipped` : ''}`);
	}
}

class DiagnosticModal extends Modal {
	constructor(app: App, private plugin: NoteRouter, private file: TFile) {
		super(app);
	}

	onOpen() {
		const el = this.contentEl;
		el.addClass('note-router-modal');
		const prepared = this.plugin.getPreparedRules();
		const path = this.file.path;
		el.createEl('h2', {text: 'Routing diagnostics'});
		el.createEl('p', {text: path});
		if (!prepared) {
			el.createEl('p', {text: 'Filing is suspended: saved rules are invalid.'});
			return;
		}
		const assessment = this.plugin.assessRouting(this.file, prepared);
		if (!('note' in assessment)) {
			const messages = {
				excluded: 'This note is in an excluded folder; no rules are evaluated.',
				waiting: 'Waiting for metadata before routing can be checked.',
				protected: 'Routing is disabled for this note by its note-router frontmatter property.'
			};
			el.createEl('p', {text: messages[assessment.kind]});
			return;
		}
		switch (assessment.kind) {
			case 'defer':
				el.createEl('p', {text: 'Waiting for metadata before a rule can be selected.'});
				break;
			case 'unmatched':
				el.createEl('p', {text: 'No rule matches this note.'});
				break;
			case 'alreadyFiled':
				el.createEl('p', {text: `Rule ${assessment.index + 1} matches; the note is already at its destination.`});
				break;
			case 'move': {
				const {index, target, blocked} = assessment.row;
				el.createEl('p', {text: `Rule ${index + 1} matches → ${target}${blocked ? ` · Blocked: ${blocked}` : ''}`});
				break;
			}
		}
		if (this.plugin.undoSuppressed.has(this.file)) el.createEl('p', {text: 'Automatic routing is paused for this note after undo, until it is moved manually by Note Router or the plugin reloads.'});
		const {diagnostics} = evaluate(assessment.note, prepared);
		for (const diagnostic of diagnostics) {
			const rule = prepared.rules[diagnostic.index]!;
			el.createEl('h3', {text: `Rule ${diagnostic.index + 1}: ${diagnostic.status} · ${matchModeLabels[rule.matchMode ?? 'all']}`});
			diagnostic.conditions.forEach((status, i) => {
				const condition = rule.conditions[i]!;
				el.createEl('p', {text: `Condition ${i + 1} (${condition.type}): ${status}`});
			});
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}

function renderPaged<T>(parent: HTMLElement, items: T[], render: (list: HTMLElement, item: T) => void) {
	if (items.length <= pageSize) {
		for (const item of items) render(parent, item);
		return;
	}
	const controls = new Setting(parent);
	let page = 0, previous: ButtonComponent, next: ButtonComponent;
	controls.addButton(button => { previous = button.setButtonText('Previous page').onClick(() => show(page - 1)); });
	controls.addButton(button => { next = button.setButtonText('Next page').onClick(() => show(page + 1)); });
	const list = parent.createDiv({cls: 'note-router-page'});
	function show(index: number) {
		page = index;
		const start = page * pageSize, end = Math.min(start + pageSize, items.length);
		controls.setName(`${start + 1}–${end} of ${items.length}`);
		previous.setDisabled(start === 0);
		next.setDisabled(end === items.length);
		list.empty();
		for (const item of items.slice(start, end)) render(list, item);
	}
	show(0);
}

class PreviewModal extends Modal {
	constructor(app: App, private plugin: NoteRouter, private rows: Row[], private summary: PreviewSummary, private hasEnabledRules: boolean) {
		super(app);
	}

	onOpen() {
		const el = this.contentEl;
		el.addClass('note-router-modal');
		el.createEl('h2', {text: 'Preview note moves'});
		if (!this.rows.length) {
			el.createEl('p', {text: 'No moves proposed.'});
			if (!this.summary.total) el.createEl('p', {text: 'There are no Markdown notes to check.'});
			else {
				if (!this.hasEnabledRules) el.createEl('p', {text: 'No rules are enabled. Add or enable a rule in Note Router settings.'});
				const reasons: Array<[number, string]> = [[this.summary.excluded, 'in excluded folders'], [this.summary.protected, 'protected by a frontmatter opt-out'], [this.summary.waiting, 'waiting for metadata'], [this.summary.unmatched, 'matched no enabled rule'], [this.summary.alreadyFiled, 'already in their destination']];
				el.createEl('p', {text: `Checked ${this.summary.total} Markdown note(s):`});
				for (const [count, label] of reasons) if (count) el.createEl('p', {text: `${count} ${label}.`});
				if (this.summary.waiting) el.createEl('p', {text: 'Wait for Obsidian to finish indexing, then open the preview again.'});
			}
		}
		renderPaged(el, this.rows, (list, row) => {
			const item = list.createDiv({cls: 'note-router-preview-row'});
			item.createDiv({text: row.source, cls: 'note-router-preview-path'});
			item.createDiv({text: `→ ${row.target}`, cls: 'note-router-preview-path'});
			item.createDiv({
				text: `Rule ${row.index + 1}${row.blocked ? ` · Blocked: ${row.blocked}` : ''}`,
				cls: row.blocked ? 'note-router-preview-blocked' : 'note-router-preview-meta'
			});
		});
		const buttons = new Setting(el).addButton(b => b.setButtonText('Close').onClick(() => this.close()));
		if (!this.rows.length) {
			const file = this.app.workspace.getActiveFile();
			if (file instanceof TFile && file.extension === 'md') buttons.addButton(b => b.setButtonText('Diagnose active note').onClick(() => {
				this.close();
				new DiagnosticModal(this.app, this.plugin, file).open();
			}));
		} else buttons.addButton(b => b.setButtonText('Apply eligible moves').setCta().onClick(() => {
			this.close();
			this.plugin.enqueue(async () => {
				const result = await this.plugin.apply(this.rows, {showFailureNotices: false});
				if (!this.plugin.stopped) new ResultModal(this.app, this.plugin, result).open();
			});
		}));
	}

	onClose() {
		this.contentEl.empty();
	}
}

class ResultModal extends Modal {
	constructor(app: App, private plugin: NoteRouter, private result: BatchResult) {
		super(app);
	}

	onOpen() {
		const el = this.contentEl, items = this.result.items;
		el.addClass('note-router-modal');
		el.createEl('h2', {text: 'Note move results'});
		const counts = {moved: 0, blocked: 0, skipped: 0, failed: 0};
		for (const item of items) counts[item.status]++;
		el.createEl('p', {text: `Moved: ${counts.moved} · Blocked: ${counts.blocked} · Skipped: ${counts.skipped} · Failed: ${counts.failed}`});
		renderPaged(el, items, (list, item) => {
			const row = list.createDiv({cls: 'note-router-preview-row'});
			row.createDiv({text: item.source, cls: 'note-router-preview-path'});
			if (item.status === 'moved') row.createDiv({text: `→ ${item.target}`, cls: 'note-router-preview-path'});
			row.createDiv({
				text: `${item.status[0]!.toUpperCase() + item.status.slice(1)}${item.reason ? `: ${item.reason}` : ''}`,
				cls: item.status === 'failed' || item.status === 'blocked' ? 'note-router-preview-blocked' : 'note-router-preview-meta'
			});
		});
		const buttons = new Setting(el).addButton(b => b.setButtonText('Close').onClick(() => this.close()));
		if (this.result.batch.length) buttons.addButton(b => b.setButtonText('Undo this batch').onClick(() => {
			this.close();
			this.plugin.enqueue(async () => {
				if (this.plugin.history[this.plugin.history.length - 1] !== this.result.batch) {
					new Notice('Note Router: this batch is no longer the latest batch; undo newer moves first');
					return;
				}
				await this.plugin.undo();
			});
		}));
	}

	onClose() {
		this.contentEl.empty();
	}
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {pathToFileURL} from 'node:url';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';

// Export the same mock types from the bundle for instanceof checks.
const mockOut = join(tmpdir(), `note-router-harness-${process.pid}.mjs`);
await build({
	stdin: {
		contents: `export { default } from ${JSON.stringify(resolve('src/main.ts'))}; export {TFile,TFolder,Modal,Setting} from 'obsidian';`,
		resolveDir: process.cwd(),
		loader: 'ts'
	},
	outfile: mockOut,
	bundle: true,
	platform: 'node',
	format: 'esm',
	logLevel: 'silent',
	alias: {obsidian: resolve('tests/obsidian-mock.ts')}
});
const {default: Router, TFile, TFolder, Modal, Setting} = await import(pathToFileURL(mockOut));
globalThis.window ??= globalThis;

function fixture(paths, rules) {
	const files = new Map(paths.map(p => [p, new TFile(p)]));
	files.set('Dest', new TFolder());
	const moves = [];
	const app = {
		workspace: {getActiveFile: () => null, on: () => ({})},
		vault: {
			getAbstractFileByPath: path => files.get(path) ?? null,
			getMarkdownFiles: () => [...files.values()].filter(file => file instanceof TFile),
			getRoot: () => new TFolder()
		},
		metadataCache: {getFileCache: () => ({tags: []}), on: () => ({})},
		fileManager: {
			renameFile: async (f, p) => {
				moves.push([f.path, p]);
				files.delete(f.path);
				f.path = p;
				files.set(p, f);
			}
		}
	};
	const router = new Router(app);
	router.data = {rules};
	router.setRules(rules);
	return {router, files, moves};
}

const rule = (destination = 'Dest', extra = {}) => ({
	enabled: true,
	destination,
	conditions: [{type: 'name', operator: 'equals', value: 'same'}], ...extra
});

function elementsIn(root) {
	return [root, ...(root.children ?? []).flatMap(elementsIn)];
}

function buttonsIn(root) {
	return elementsIn(root).flatMap(element => element.buttons ?? []);
}

function buttonIn(root, label) {
	const button = buttonsIn(root).find(item => item.text === label);
	assert.ok(button, `Expected button "${label}"`);
	return button;
}

function fieldIn(root, label) {
	const field = elementsIn(root).find(element => element.name === label);
	assert.ok(field, `Expected field "${label}"`);
	return field;
}

function sectionIn(root, className) {
	const section = elementsIn(root).find(element => element.cls === className);
	assert.ok(section, `Expected section .${className}`);
	return section;
}

async function openRuleEditor(router) {
	router.app.vault.getMarkdownFiles = () => [];
	await router.onload();
	router.tab.display();
	buttonIn(router.tab.containerEl, 'Edit').click();
	return Modal.last.contentEl;
}

function setIntervalEnabled(router, enabled) {
	router.settings.interval = enabled;
	router.resetInterval();
}

async function withInterval(router, run) {
	const originalWindow = globalThis.window;
	let tick;
	globalThis.window = {
		setInterval(callback) { tick = callback; return 1; },
		clearInterval() { tick = undefined; },
		setTimeout
	};
	try {
		setIntervalEnabled(router, true);
		await run(() => {
			assert.ok(tick, 'Expected a scheduled interval');
			tick();
		});
	} finally {
		router.onunload();
		if (originalWindow === undefined) delete globalThis.window;
		else globalThis.window = originalWindow;
	}
}

const pathsAcrossChunks = (first, last) => [
	first, ...Array.from({length: 255}, (_, index) => `Inbox/note-${index}.md`), last
];
const twoConditionRule = () => rule('Dest', {
	conditions: [
		{type: 'name', operator: 'equals', value: 'same'},
		{type: 'tag', value: 'work'}
	]
});

function conditionCards(root) {
	return elementsIn(root).filter(element => element.cls === 'note-router-condition');
}

function conditionHeading(root) {
	return sectionIn(root, 'note-router-conditions-heading');
}

function matchModeDropdown(root) {
	const setting = elementsIn(conditionHeading(root)).find(element => element.dropdown);
	assert.ok(setting, 'Expected a match-mode dropdown');
	return setting.dropdown;
}

test('duplicate and occupied targets are blocked', () => {
	let f = fixture(['A/same.md', 'B/same.md'], [rule()]);
	assert.deepEqual(f.router.rows(['A/same.md', 'B/same.md']).map(x => x.blocked), ['Multiple notes claim this target', 'Multiple notes claim this target']);
	f = fixture(['A/same.md', 'Dest/same.md'], [rule()]);
	assert.equal(f.router.rows(['A/same.md'])[0].blocked, 'Target already exists');
});
test('blocks immediate rerouting after a move', () => {
	const f = fixture(['A/same.md'], [rule('Else', {sourceFolder: 'Dest'}), rule()]);
	f.files.set('Else', new TFolder());
	assert.equal(f.router.rows(['A/same.md'])[0].blocked, 'Would immediately move again');
});
test('apply skips a modified note and moves it once when a fresh preview is applied twice', async () => {
	const source = 'A/same.md';
	const {router, files, moves} = fixture([source], [rule()]);
	const staleRows = router.rows([source]);
	files.get(source).stat.mtime++;
	const result = await router.apply(staleRows);
	assert.equal(result.items[0].status, 'skipped');

	const freshRows = router.rows([source]);
	await router.apply(freshRows);
	await router.apply(freshRows);
	assert.deepEqual(moves, [[source, 'Dest/same.md']]);
});
test('automatic filing applies match-any and match-none within their source folders', async () => {
	const paths = ['Any/same.md', 'None/draft.md', 'None/final.md'];
	const conditions = [...rule().conditions, {type: 'tag', value: 'draft'}];
	const f = fixture(paths, [
		rule('Dest', {sourceFolder: 'Any', matchMode: 'any', conditions}),
		rule('Dest', {sourceFolder: 'None', matchMode: 'none', conditions})
	]);
	f.router.app.metadataCache.getFileCache = file => ({tags: file.path === 'None/draft.md' ? ['#draft'] : []});
	f.router.enqueuePaths(paths);
	await f.router.queue;
	assert.deepEqual(f.moves, [['Any/same.md', 'Dest/same.md'], ['None/final.md', 'Dest/final.md']]);
});
test('batch results distinguish moved, blocked, skipped and failed notes', async () => {
	const f = fixture(['A/same.md', 'B/same.md', 'C/same.md', 'D/same.md'], [rule('Dest/{{client}}')]);
	f.router.app.metadataCache.getFileCache = file => ({tags: [], frontmatter: {client: file.path.split('/')[0]}});
	for (const name of ['A', 'B', 'C', 'D']) f.files.set('Dest/' + name, new TFolder());
	const rows = ['A/same.md', 'B/same.md', 'C/same.md', 'D/same.md'].map(path => f.router.rows([path])[0]);
	rows[1].blocked = 'Already blocked';
	f.files.get('C/same.md').stat.mtime++;
	const rename = f.router.app.fileManager.renameFile;
	f.router.app.fileManager.renameFile = async (file, path) => {
		if (file.path === 'D/same.md') throw new Error('Permission denied');
		await rename(file, path);
	};
	const result = await f.router.apply(rows, {showFailureNotices: false});
	assert.deepEqual(result.items.map(item => item.status), ['moved', 'blocked', 'skipped', 'failed']);
	assert.match(result.items[2].reason, /changed/);
	assert.match(result.items[3].reason, /Permission denied/);
	assert.equal(result.batch.length, 1);
});
test('preview opens results and can undo the displayed batch', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.files.set('A', new TFolder());
	await f.router.preview();
	const preview = Modal.last;
	buttonIn(preview.contentEl, 'Apply eligible moves').click();
	await f.router.queue;
	const result = Modal.last;
	assert.ok(result.contentEl.children.some(x => x.text === 'Moved: 1 · Blocked: 0 · Skipped: 0 · Failed: 0'));
	buttonIn(result.contentEl, 'Undo this batch').click();
	await f.router.queue;
	assert.equal(f.moves.length, 2);
});
test('empty preview explains each reason and offers active-note diagnostics', async () => {
	const paths = ['Excluded/same.md', 'Protected/same.md', 'Waiting/same.md', 'Other/other.md', 'Dest/same.md'];
	const f = fixture(paths, [rule()]);
	f.router.settings.excludedFolders = ['Excluded'];
	f.router.app.workspace.getActiveFile = () => f.files.get('Other/other.md');
	f.router.app.metadataCache.getFileCache = file => file.path.startsWith('Waiting/') ? null : file.path.startsWith('Protected/') ? {
		tags: [],
		frontmatter: {'note-router': 'disabled'}
	} : {tags: []};
	await f.router.preview();
	const preview = Modal.last;
	const texts = preview.contentEl.children.map(x => x.text);
	for (const text of ['Checked 5 Markdown note(s):', '1 in excluded folders.', '1 protected by a frontmatter opt-out.', '1 waiting for metadata.', '1 matched no enabled rule.', '1 already in their destination.']) assert.ok(texts.includes(text), text);
	assert.ok(!buttonsIn(preview.contentEl).some(button => button.text === 'Apply eligible moves'));
	buttonIn(preview.contentEl, 'Diagnose active note').click();
	assert.ok(Modal.last.contentEl.children.some(x => x.text === 'No rule matches this note.'));
});
test('empty preview distinguishes an empty vault and disabled rules', async () => {
	const f = fixture(['A/same.md'], []);
	f.router.app.vault.getMarkdownFiles = () => [];
	await f.router.preview();
	assert.ok(Modal.last.contentEl.children.some(x => x.text === 'There are no Markdown notes to check.'));
	f.router.app.vault.getMarkdownFiles = () => [f.files.get('A/same.md')];
	await f.router.preview();
	assert.ok(Modal.last.contentEl.children.some(x => x.text.startsWith('No rules are enabled.')));
});
test('excluded folders skip descendants, preserve sibling boundaries and invalidate previews', async () => {
	const f = fixture(['A/same.md', 'A/sub/same.md', 'A-old/same.md'], [rule()]);
	const preview = f.router.rows(['A/same.md']);
	f.router.settings.excludedFolders = ['A'];
	assert.equal(f.router.rows(['A/same.md', 'A/sub/same.md']).length, 0);
	assert.equal(f.router.rows(['A-old/same.md']).length, 1);
	await f.router.apply(preview);
	assert.equal(f.moves.length, 0);
});
test('frontmatter opt-out protects notes and invalidates a preview', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	let cache = {tags: []};
	f.router.app.metadataCache.getFileCache = () => cache;
	const preview = f.router.rows(['A/same.md']);
	assert.equal(preview.length, 1);
	cache = {tags: [], frontmatter: {'note-router': 'disabled'}};
	assert.equal(f.router.rows(['A/same.md']).length, 0);
	await f.router.apply(preview);
	f.router.enqueuePaths(['A/same.md']);
	await f.router.queue;
	assert.equal(f.moves.length, 0);
	cache.frontmatter['note-router'] = 'enabled';
	assert.equal(f.router.rows(['A/same.md']).length, 1);
});
test('routing waits for metadata even for name-only rules', () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.router.app.metadataCache.getFileCache = () => null;
	assert.equal(f.router.rows(['A/same.md']).length, 0);
	f.router.app.metadataCache.getFileCache = () => ({tags: []});
	assert.equal(f.router.rows(['A/same.md']).length, 1);
});
test('open-triggered routing retries when metadata becomes available', async () => {
	const f = fixture(['A/same.md', 'B/same.md'], [rule()]);
	const handlers = {};
	f.router.data = {rules: [rule()], open: true, metadata: false};
	f.router.app.metadataCache.on = (event, callback) => { handlers[event] = callback; return {}; };
	f.router.app.workspace.on = (event, callback) => { handlers[event] = callback; return {}; };
	let ready = false;
	f.router.app.metadataCache.getFileCache = () => ready ? {tags: []} : null;
	await f.router.onload();
	const file = f.files.get('A/same.md');
	handlers['file-open'](file);
	await f.router.queue;
	assert.equal(f.moves.length, 0);
	ready = true;
	handlers.changed(f.files.get('B/same.md'));
	await f.router.queue;
	assert.equal(f.moves.length, 0);
	handlers.changed(file);
	await f.router.queue;
	assert.deepEqual(f.moves, [['A/same.md', 'Dest/same.md']]);
	handlers.changed(file);
	await f.router.queue;
	assert.equal(f.moves.length, 1);
});
test('open retry waits again if metadata disappears while routing is queued', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	const handlers = {};
	f.router.data = {rules: [rule()], open: true, metadata: false};
	f.router.app.metadataCache.on = (event, callback) => { handlers[event] = callback; return {}; };
	f.router.app.workspace.on = (event, callback) => { handlers[event] = callback; return {}; };
	let ready = false;
	f.router.app.metadataCache.getFileCache = () => ready ? {tags: []} : null;
	await f.router.onload();
	const file = f.files.get('A/same.md');
	handlers['file-open'](file);
	await f.router.queue;
	let release;
	f.router.enqueue(() => new Promise(resolve => { release = resolve; }));
	await Promise.resolve();
	ready = true;
	handlers.changed(file);
	ready = false;
	release();
	await f.router.queue;
	assert.equal(f.moves.length, 0);
	ready = true;
	handlers.changed(file);
	await f.router.queue;
	assert.deepEqual(f.moves, [['A/same.md', 'Dest/same.md']]);
});
test('dynamic destinations resolve, block missing folders and recheck stale previews', async () => {
	const f = fixture(['A/same.md'], [rule('Dest/{{client}}/{{date:due:YYYY}}')]);
	let frontmatter = {client: 'Acme', due: '2025-03-01'};
	f.router.app.metadataCache.getFileCache = () => ({tags: [], frontmatter});
	let row = f.router.rows(['A/same.md'])[0];
	assert.equal(row.target, 'Dest/Acme/2025/same.md');
	assert.equal(row.blocked, 'Destination folder is missing');
	f.files.set('Dest/Acme/2025', new TFolder());
	row = f.router.rows(['A/same.md'])[0];
	assert.equal(row.blocked, undefined);
	frontmatter = {client: 'Other', due: '2025-03-01'};
	f.files.set('Dest/Other/2025', new TFolder());
	await f.router.apply([row]);
	assert.equal(f.moves.length, 0);
	frontmatter = {due: '2025-03-01'};
	assert.match(f.router.rows(['A/same.md'])[0].blocked, /missing property/);
});
test('dynamic rules detect collisions and destination rerouting', async () => {
	const f = fixture(['A/same.md', 'B/same.md'], [rule('Dest/{{client}}')]);
	f.router.app.metadataCache.getFileCache = () => ({tags: [], frontmatter: {client: 'Acme'}});
	f.files.set('Dest/Acme', new TFolder());
	assert.deepEqual(f.router.rows(['A/same.md', 'B/same.md']).map(row => row.blocked), ['Multiple notes claim this target', 'Multiple notes claim this target']);
	await f.router.updateRules(rules => {
		rules.splice(0, rules.length, rule('Else', {sourceFolder: 'Dest/Acme'}), rule('Dest/{{client}}'));
	});
	f.files.set('Else', new TFolder());
	assert.equal(f.router.rows(['A/same.md'])[0].blocked, 'Would immediately move again');
});
test('a move into an excluded destination does not reroute', () => {
	const f = fixture(['A/same.md'], [rule('Else', {sourceFolder: 'Dest'}), rule()]);
	f.files.set('Else', new TFolder());
	f.router.settings.excludedFolders = ['Dest'];
	assert.equal(f.router.rows(['A/same.md'])[0].blocked, undefined);
});
test('undo restores the last batch and suppresses automatic rerouting', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.files.set('A', new TFolder());
	await f.router.apply(f.router.rows(['A/same.md']));
	await f.router.undo();
	assert.deepEqual(f.moves, [['A/same.md', 'Dest/same.md'], ['Dest/same.md', 'A/same.md']]);
	assert.ok(f.router.undoSuppressed.has(f.files.get('A/same.md')));
	assert.equal(f.router.history.length, 0);
});
test('undo retains skipped moves for retry when the original path is occupied', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.files.set('A', new TFolder());
	await f.router.apply(f.router.rows(['A/same.md']));
	f.files.set('A/same.md', new TFile('A/same.md'));
	await f.router.undo();
	assert.equal(f.router.history.length, 1);
	assert.equal(f.moves.length, 1);
	f.files.delete('A/same.md');
	await f.router.undo();
	assert.equal(f.moves.length, 2);
});
test('undo skips a file modified after the move', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.files.set('A', new TFolder());
	await f.router.apply(f.router.rows(['A/same.md']));
	f.files.get('Dest/same.md').stat.mtime++;
	await f.router.undo();
	assert.equal(f.moves.length, 1);
	assert.equal(f.router.history.length, 1);
});
test('settings summarize condition values, operators, scope and rule order', async () => {
	const app = {metadataCache: {on: () => ({})}, workspace: {on: () => ({})}};
	const router = new Router(app);
	router.data = {
		rules: [rule('Projects/{{client}}', {
			sourceFolder: 'Inbox',
			conditions: [{type: 'frontmatter', key: 'status', value: 'active'}, {
				type: 'tag',
				value: 'work'
			}, {type: 'name', operator: 'regex', value: '^project'}]
		}), rule('', {
			enabled: false,
			matchMode: 'none',
			sourceFolder: '',
			conditions: [{
				type: 'frontmatter',
				key: 'due',
				operator: 'lessOrEqual',
				valueType: 'date',
				value: '2026-01-01'
			}, {type: 'frontmatter', key: 'archived', operator: 'missing', value: ''}]
		})]
	};
	await router.onload();
	router.tab.display();
	const headings = elementsIn(router.tab.containerEl).filter(el => el.cls === 'note-router-settings-heading');
	buttonIn(headings[0], 'Add excluded folder');
	buttonIn(headings[1], 'Add rule');
	const disclosure = sectionIn(headings[1], 'note-router-settings-disclosure');
	const rulesContent = elementsIn(router.tab.containerEl).find(el => el.attr?.id === disclosure.attr['aria-controls']);
	disclosure.dispatchEvent(new Event('click'));
	assert.equal(disclosure.attr['aria-expanded'], 'false');
	assert.equal(rulesContent.hidden, true);
	disclosure.dispatchEvent(new Event('click'));
	assert.equal(disclosure.attr['aria-expanded'], 'true');
	assert.equal(rulesContent.hidden, false);
	const settings = elementsIn(router.tab.containerEl).filter(el => el.name?.startsWith('Rule '));
	assert.equal(settings[0].name, 'Rule 1: Match all · Property "status" equals "active" (text), Tag "#work", Name matches regex "^project" → Projects/{{client}}');
	assert.equal(settings[0].desc, 'Scope: Inbox and subfolders · enabled');
	assert.equal(settings[1].name, 'Rule 2: Match none · Property "due" is less than or equal to "2026-01-01" (date), Property "archived" is missing → /');
	assert.equal(settings[1].desc, 'Entire vault · disabled');
});
test('destination editor explains placeholders and tests against active metadata', async () => {
	const f = fixture(['A/same.md'], [rule('Dest/{{client}}')]);
	f.router.app.workspace.getActiveFile = () => f.files.get('A/same.md');
	let cache = {tags: [], frontmatter: {client: 'Acme'}};
	f.router.app.metadataCache.getFileCache = () => cache;
	f.files.set('Dest/Acme', new TFolder());

	const editor = await openRuleEditor(f.router);
	assert.ok(elementsIn(editor).some(element => element.text?.includes('Archive/{{date:due:YYYY}}')));
	const testButton = buttonIn(editor, 'Test destination');
	const result = sectionIn(editor, 'note-router-destination-result');
	testButton.click();
	assert.equal(result.text, 'For A/same.md: Dest/Acme (folder exists)');
	cache = {tags: [], frontmatter: {}};
	testButton.click();
	assert.match(result.text, /missing property: client/);
	cache = null;
	testButton.click();
	assert.match(result.text, /Metadata is not available/);
	f.router.app.workspace.getActiveFile = () => null;
	testButton.click();
	assert.match(result.text, /Open a Markdown note/);
	fieldIn(editor, 'Destination folder').input.change('');
	assert.equal(result.text, '');
});

test('rule editor updates the expand control when a condition is opened or closed', async () => {
	const {router} = fixture([], [twoConditionRule()]);
	const editor = await openRuleEditor(router);
	assert.deepEqual(conditionCards(editor).map(card => card.open), [true, false]);

	const [first] = conditionCards(editor);
	first.open = false;
	first.dispatchEvent(new Event('toggle'));
	buttonIn(conditionHeading(editor), 'Expand all');
	first.open = true;
	first.dispatchEvent(new Event('toggle'));
	buttonIn(conditionHeading(editor), 'Collapse all');
});

test('rule editor expands new conditions and preserves the collapsed state after removal', async () => {
	const {router} = fixture([], [twoConditionRule()]);
	const editor = await openRuleEditor(router);
	buttonIn(conditionHeading(editor), 'Add condition').click();
	assert.deepEqual(conditionCards(editor).map(card => card.open), [true, false, true]);
	buttonIn(conditionHeading(editor), 'Collapse all').click();
	assert.deepEqual(conditionCards(editor).map(card => card.open), [false, false, false]);
	buttonIn(conditionHeading(editor), 'Expand all').click();
	assert.deepEqual(conditionCards(editor).map(card => card.open), [true, true, true]);
	buttonIn(conditionHeading(editor), 'Collapse all').click();

	const removeButtons = buttonsIn(editor).filter(button => button.text === 'Remove');
	assert.equal(removeButtons.length, 3);
	removeButtons.at(-1).click();
	assert.deepEqual(conditionCards(editor).map(card => card.open), [false, false]);
	buttonIn(conditionHeading(editor), 'Expand all');
});

test('rule editor loads property suggestions lazily and shares them across fields and renders', async () => {
	const paths = ['Inbox/first.md', 'Inbox/second.md'];
	const {router} = fixture(paths, [rule('Dest', {
		conditions: [
			{type: 'frontmatter', key: 'status', value: 'active'},
			{type: 'frontmatter', key: 'owner', value: 'team'}
		]
	})]);
	let reads = 0;
	router.app.metadataCache.getFileCache = () => {
		reads++;
		return {frontmatter: {status: 'active', owner: 'team'}};
	};
	await router.onload();
	router.tab.display();
	const edit = buttonIn(router.tab.containerEl, 'Edit');
	edit.click();
	const editor = Modal.last.contentEl;
	const query = (index, text) => fieldIn(conditionCards(editor)[index], 'Property key').input.inputEl.suggest.getSuggestions(text);

	assert.equal(reads, 0);
	assert.deepEqual(query(0, ''), ['owner', 'status']);
	assert.deepEqual(query(1, 'STAT'), ['status']);
	assert.equal(reads, paths.length);

	buttonIn(conditionHeading(editor), 'Add condition').click();
	assert.deepEqual(query(0, 'owner'), ['owner']);
	assert.equal(reads, paths.length);

	buttonIn(editor, 'Cancel').click();
	edit.click();
	assert.equal(reads, paths.length);
	assert.deepEqual(fieldIn(conditionCards(Modal.last.contentEl)[0], 'Property key').input.inputEl.suggest.getSuggestions('stat'), ['status']);
	assert.equal(reads, paths.length * 2);
});

test('rule editor shows field errors and saves the corrected rule with its selected match mode', async () => {
	const {router} = fixture([], [twoConditionRule()]);
	const editor = await openRuleEditor(router);
	const scope = () => fieldIn(editor, 'Scope');
	const destination = () => fieldIn(editor, 'Destination folder');
	const tagValue = () => fieldIn(conditionCards(editor)[1], 'Value');

	assert.ok(!elementsIn(editor).some(element => element.name === 'Match conditions'));
	assert.equal(matchModeDropdown(editor).value, 'all');
	assert.deepEqual([...matchModeDropdown(editor).options.values()], ['Match all', 'Match any', 'Match none']);
	matchModeDropdown(editor).change('any');
	buttonIn(conditionHeading(editor), 'Collapse all').click();
	scope().input.change('Missing');
	destination().input.change('Missing');
	tagValue().input.change('');

	await buttonIn(editor, 'Save').click();
	assert.match(scope().settingEl.children[0].text, /existing folder/);
	assert.match(destination().settingEl.children[0].text, /existing destination/);
	assert.match(tagValue().settingEl.children[0].text, /Enter a value/);
	assert.equal(conditionCards(editor)[1].open, true);
	buttonIn(conditionHeading(editor), 'Collapse all');
	assert.equal(matchModeDropdown(editor).value, 'any');
	assert.equal(router.savedRules[0].destination, 'Dest');

	scope().input.change('');
	destination().input.change('Dest');
	tagValue().input.change('work');
	buttonIn(editor, 'Save').click();
	await new Promise(setImmediate);
	assert.equal(editor.children.length, 0);
	assert.equal(router.savedRules[0].destination, 'Dest');
	assert.equal(router.savedRules[0].matchMode, 'any');
});
test('declarative settings expose the controls and refresh when rules change', async () => {
	const {router} = fixture([], [rule()]);
	await router.onload();
	const tab = router.tab;
	tab.update = () => {
		tab.containerEl.empty();
		for (const definition of tab.getSettingDefinitions()) {
			for (const {name, render} of definition.items ?? [definition]) {
				render(new Setting(tab.containerEl).setName(name));
			}
		}
	};
	tab.update();
	assert.ok(buttonIn(tab.containerEl, 'Preview'));
	assert.ok(fieldIn(tab.containerEl, 'When note metadata changes'));
	assert.ok(fieldIn(tab.containerEl, 'When a note opens'));
	assert.ok(fieldIn(tab.containerEl, 'On an interval'));
	assert.equal(fieldIn(tab.containerEl, 'Interval in minutes').settingEl.hidden, true);
	assert.ok(buttonIn(fieldIn(tab.containerEl, 'Excluded folders').settingEl, 'Add excluded folder'));
	const rules = () => fieldIn(tab.containerEl, 'Rules').settingEl;
	await buttonIn(rules(), 'Delete').click();
	assert.equal(router.savedRules.length, 0);
	assert.ok(buttonIn(rules(), 'Add rule'));
	assert.ok(!buttonsIn(rules()).some(button => button.text === 'Delete'));
});

test('invalid interval shows inline feedback and keeps the previous value', async () => {
	const app = {metadataCache: {on: () => ({})}, workspace: {on: () => ({})}};
	const router = new Router(app);
	await router.onload();
	router.tab.display();
	const interval = fieldIn(router.tab.containerEl, 'Interval in minutes');
	await interval.input.change('-1');
	assert.equal(router.settings.minutes, 15);
	assert.match(interval.settingEl.children[0].text, /previous interval/);
	await interval.input.change('5');
	assert.equal(router.settings.minutes, 5);
	assert.equal(interval.settingEl.children[0].text, '');
});
test('settings recover malformed saved rules without discarding valid rules', async () => {
	const app = {metadataCache: {on: () => ({})}, workspace: {on: () => ({})}};
	for (const saved of [{bad: true}, [rule(), null, {enabled: true, destination: 'Dest'}]]) {
		const router = new Router(app);
		router.data = {rules: saved};
		await router.onload();
		assert.equal(router.getPreparedRules(), null);
		router.tab.display();
		const buttonText = Array.isArray(saved) ? 'Delete' : 'Reset rules';
		while (router.getPreparedRules() === null) {
			const setting = elementsIn(router.tab.containerEl).find(element =>
				element.name?.toLowerCase().includes('invalid') && element.buttons?.some(button => button.text === buttonText)
			);
			assert.ok(setting, 'Expected a recovery control for invalid saved rules');
			await buttonIn(setting, buttonText).click();
		}
		assert.deepEqual(router.savedRules, Array.isArray(saved) ? [rule()] : []);
		assert.deepEqual(router.data.rules, router.savedRules);
	}
});

test('apply reuses prepared rules until an edit during a rename', async () => {
	const f = fixture(['Inbox/one.md', 'Inbox/two.md'], [rule('Dest', {
		conditions: [{type: 'name', operator: 'regex', value: '^(one|two)$'}]
	})]);
	const rows = f.router.rows(['Inbox/one.md', 'Inbox/two.md']);
	const prepared = f.router.getPreparedRules();
	assert.strictEqual(f.router.getPreparedRules(), prepared);
	const rename = f.router.app.fileManager.renameFile;
	f.router.app.fileManager.renameFile = async (file, path) => {
		await rename(file, path);
		await f.router.updateRules(rules => { rules[0] = {...rules[0], enabled: false}; });
	};
	const result = await f.router.apply(rows, {showFailureNotices: false});
	assert.deepEqual(result.items.map(item => item.status), ['moved', 'skipped']);
	assert.notStrictEqual(f.router.getPreparedRules(), prepared);
	assert.equal(f.router.getPreparedRules().enabled.length, 0);
});

test('large previews yield before scanning every note', async () => {
	const paths = pathsAcrossChunks('A/first.md', 'B/same.md');
	const {router} = fixture(paths, [rule()]);
	const scanned = new Set();
	router.app.metadataCache.getFileCache = file => {
		scanned.add(file.path);
		return {tags: []};
	};
	const pending = router.preview();
	assert.ok(scanned.size > 0 && scanned.size < paths.length);
	await pending;
	assert.deepEqual(scanned, new Set(paths));
});

test('a preview blocks duplicate target claims across scan chunks', async () => {
	const paths = pathsAcrossChunks('A/same.md', 'B/same.md');
	const {router, moves} = fixture(paths, [rule()]);
	await router.preview();
	const preview = Modal.last.contentEl;
	const blockedRows = elementsIn(preview).filter(element => element.text?.includes('Multiple notes claim this target'));
	assert.equal(blockedRows.length, 2);

	buttonIn(preview, 'Apply eligible moves').click();
	await router.queue;
	assert.deepEqual(moves, []);
	assert.ok(elementsIn(Modal.last.contentEl).some(element => element.text === 'Moved: 0 · Blocked: 2 · Skipped: 0 · Failed: 0'));
});

test('preview and results paginate while apply moves the entire batch', async () => {
	const paths = Array.from({length: 101}, (_, index) => `Inbox/note-${index}.md`);
	const {router, moves} = fixture(paths, [rule('Dest', {
		conditions: [{type: 'name', operator: 'regex', value: '^note-'}]
	})]);
	const page = root => sectionIn(root, 'note-router-page');
	await router.preview();
	const preview = Modal.last.contentEl;
	assert.equal(page(preview).children.length, 100);
	assert.equal(buttonIn(preview, 'Previous page').disabled, true);

	buttonIn(preview, 'Next page').click();
	assert.equal(page(preview).children.length, 1);
	assert.equal(buttonIn(preview, 'Next page').disabled, true);
	assert.ok(elementsIn(page(preview)).some(element => element.text === 'Inbox/note-100.md'));

	buttonIn(preview, 'Apply eligible moves').click();
	await router.queue;
	assert.equal(moves.length, paths.length);
	const result = Modal.last.contentEl;
	assert.equal(page(result).children.length, 100);
	assert.ok(elementsIn(result).some(element => element.text === 'Moved: 101 · Blocked: 0 · Skipped: 0 · Failed: 0'));
	buttonIn(result, 'Next page').click();
	assert.ok(elementsIn(page(result)).some(element => element.text === 'Inbox/note-100.md'));
});

test('interval skips vault enumeration while no rules are enabled', async () => {
	const {router, moves} = fixture(['Inbox/same.md'], [rule('Dest', {enabled: false})]);
	const listFiles = router.app.vault.getMarkdownFiles;
	let enumerations = 0;
	router.app.vault.getMarkdownFiles = () => {
		enumerations++;
		return listFiles();
	};
	await withInterval(router, async tick => {
		tick();
		await router.queue;
		assert.equal(enumerations, 0);
		await router.updateRules(rules => { rules[0] = {...rules[0], enabled: true}; });
		tick();
		await router.queue;
		assert.equal(enumerations, 1);
		assert.deepEqual(moves, [['Inbox/same.md', 'Dest/same.md']]);
	});
});

test('scoped interval routing visits only eligible notes in the configured folders', async () => {
	const {router, files, moves} = fixture(
		['Inbox/Sub/same.md', 'Inbox/Excluded/same.md', 'Other/same.md'],
		[rule('Dest', {sourceFolder: 'Inbox'}), rule('Dest', {sourceFolder: 'Inbox/Sub'})]
	);
	for (const [path, children] of [
		['Inbox', ['Inbox/Sub', 'Inbox/Excluded']],
		['Inbox/Sub', ['Inbox/Sub/same.md']],
		['Inbox/Excluded', ['Inbox/Excluded/same.md']]
	]) {
		files.set(path, Object.assign(new TFolder(), {path, childPaths: children}));
	}
	for (const file of files.values()) {
		if (file.childPaths) file.children = file.childPaths.map(path => files.get(path));
	}
	router.settings.excludedFolders = ['Inbox/Excluded'];
	let enumerations = 0;
	router.app.vault.getMarkdownFiles = () => {
		enumerations++;
		return [];
	};
	const metadataReads = [];
	router.app.metadataCache.getFileCache = file => {
		metadataReads.push(file.path);
		return {tags: []};
	};

	await withInterval(router, async tick => {
		tick();
		await router.queue;
		assert.equal(enumerations, 0);
		assert.deepEqual(new Set(metadataReads), new Set(['Inbox/Sub/same.md']));
		assert.deepEqual(moves, [['Inbox/Sub/same.md', 'Dest/same.md']]);
	});
});

test('applying a preview skips a different file with the same path and modification time', async () => {
	const f = fixture(['Inbox/same.md'], [rule()]);
	const original = f.files.get('Inbox/same.md');
	const rows = f.router.rows([original.path]);
	const replacement = new TFile(original.path);
	replacement.stat.mtime = original.stat.mtime;
	f.files.set(replacement.path, replacement);
	const {items} = await f.router.apply(rows);
	assert.equal(items[0].status, 'skipped');
	assert.strictEqual(f.files.get(replacement.path), replacement);
	assert.deepEqual(f.moves, []);
});

test('disabling interval routing cancels a queued sweep before vault enumeration', async () => {
	const {router, moves} = fixture(['A/same.md'], [rule()]);
	const listFiles = router.app.vault.getMarkdownFiles;
	let enumerations = 0;
	router.app.vault.getMarkdownFiles = () => {
		enumerations++;
		return listFiles();
	};
	await withInterval(router, async tick => {
		tick();
		setIntervalEnabled(router, false);
		await router.queue;
		assert.equal(enumerations, 0);
		assert.equal(router.sweeping, false);
		assert.deepEqual(moves, []);
	});
});

test('disabling interval routing cancels a sweep between scan chunks', async () => {
	const paths = pathsAcrossChunks('A/same.md', 'B/last.md');
	const {router, moves} = fixture(paths, [rule()]);
	let signalScanStarted;
	const scanStarted = new Promise(resolve => { signalScanStarted = resolve; });
	let reads = 0;
	router.app.metadataCache.getFileCache = () => {
		if (++reads === 1) signalScanStarted();
		return {tags: []};
	};
	await withInterval(router, async tick => {
		tick();
		await scanStarted;
		assert.ok(reads > 0 && reads < paths.length);
		setIntervalEnabled(router, false);
		await router.queue;
		assert.ok(reads < paths.length);
		assert.equal(router.sweeping, false);
		assert.deepEqual(moves, []);
	});
});

test('disabling interval routing cancels a sweep within a large conflict group', async () => {
	const paths = Array.from({length: 600}, (_, index) => `Inbox/${index}/same.md`);
	const {router, moves} = fixture(paths, [rule()]);
	let startRecheck;
	const recheckStarted = new Promise(resolve => { startRecheck = resolve; });
	let reads = 0;
	router.app.metadataCache.getFileCache = () => {
		if (++reads === paths.length + 1) startRecheck();
		return {tags: []};
	};

	await withInterval(router, async tick => {
		tick();
		await recheckStarted;
		const readsBeforeCancel = reads;
		assert.ok(readsBeforeCancel < 2 * paths.length);
		setIntervalEnabled(router, false);
		await router.queue;
		assert.equal(reads, readsBeforeCancel);
		assert.equal(router.sweeping, false);
		assert.deepEqual(moves, []);
	});
});

test('disabling interval routing during apply keeps the first move and skips the rest', async () => {
	const {router, moves} = fixture(['A/first.md', 'B/second.md'], [rule('Dest', {
		conditions: [{type: 'name', operator: 'regex', value: '^(first|second)$'}]
	})]);
	const rename = router.app.fileManager.renameFile;
	router.app.fileManager.renameFile = async (file, path) => {
		await rename(file, path);
		setIntervalEnabled(router, false);
	};
	await withInterval(router, async tick => {
		tick();
		await router.queue;
		assert.equal(router.sweeping, false);
		assert.deepEqual(moves, [['A/first.md', 'Dest/first.md']]);
		assert.equal(router.history[0].length, 1);
	});
});

test('a stale claimant in an earlier preview chunk no longer blocks a surviving move', async () => {
	for (const change of ['deleted', 'changed metadata']) {
		const paths = pathsAcrossChunks('A/same.md', 'B/same.md');
		const f = fixture(paths, [rule()]);
		const first = f.files.get('A/same.md');
		let protectedNote;
		f.router.app.metadataCache.getFileCache = file => ({
			tags: [],
			frontmatter: file === protectedNote ? {'note-router': 'disabled'} : {}
		});
		const pending = f.router.preview();
		if (change === 'deleted') f.files.delete(first.path);
		else protectedNote = first;
		await pending;
		const preview = Modal.last;
		assert.ok(!elementsIn(preview.contentEl).some(element => element.text?.includes('Multiple notes claim this target')), change);
		buttonIn(preview.contentEl, 'Apply eligible moves').click();
		await f.router.queue;
		assert.deepEqual(f.moves, [['B/same.md', 'Dest/same.md']], change);
	}
});

test('undo suppression follows the restored file across a rename', async () => {
	const f = fixture(['A/same.md'], [rule()]);
	f.files.set('A', new TFolder());
	f.files.set('C', new TFolder());
	const original = f.files.get('A/same.md');
	await f.router.apply(f.router.rows([original.path]));
	await f.router.undo();
	await f.router.app.fileManager.renameFile(original, 'C/same.md');

	const replacement = new TFile('A/same.md');
	f.files.set(replacement.path, replacement);
	f.router.enqueuePaths([original.path, replacement.path]);
	await f.router.queue;
	assert.strictEqual(f.files.get('C/same.md'), original);
	assert.strictEqual(f.files.get('Dest/same.md'), replacement);
});

test('a metadata change never routes a replacement note at the same path', async () => {
	for (const replaceAfterTimeout of [false, true]) {
		const {router, files, moves} = fixture(['A/same.md'], [rule()]);
		const original = files.get('A/same.md');
		let changed, fire;
		router.data = {rules: [rule()], metadata: true};
		router.app.metadataCache.on = (_event, handler) => { changed = handler; return {}; };
		const previousWindow = globalThis.window;
		globalThis.window = {
			setTimeout(handler) { fire = handler; return 1; },
			clearTimeout() {}
		};
		try {
			await router.onload();
			changed(original);
			if (replaceAfterTimeout) fire();
			const replacement = new TFile(original.path);
			files.set(original.path, replacement);
			if (!replaceAfterTimeout) fire();
			await router.queue;
			assert.deepEqual(moves, []);
			assert.strictEqual(files.get(original.path), replacement);

			changed(replacement);
			fire();
			await router.queue;
			assert.deepEqual(moves, [['A/same.md', 'Dest/same.md']]);
		} finally {
			router.onunload();
			if (previousWindow === undefined) delete globalThis.window;
			else globalThis.window = previousWindow;
		}
	}
});

test('disabling open routing before a queued check runs prevents the move', async () => {
	const {router, files, moves} = fixture(['A/same.md'], [rule()]);
	let onOpen;
	router.data = {rules: [rule()], open: true};
	router.app.workspace.on = (_event, handler) => { onOpen = handler; return {}; };
	await router.onload();
	onOpen(files.get('A/same.md'));
	router.settings.open = false;
	await router.queue;
	assert.deepEqual(moves, []);
});

test('a failed rule save leaves automatic routing unchanged and can be retried', async () => {
	const {router, moves} = fixture(['A/same.md'], []);
	await router.onload();
	router.tab.display();
	buttonIn(router.tab.containerEl, 'Add rule').click();
	const editor = Modal.last.contentEl;
	fieldIn(editor, 'Destination folder').input.change('Dest');
	fieldIn(editor, 'Value').input.change('same');
	const saveData = router.saveData.bind(router);
	router.saveData = async () => { throw new Error('disk write failed'); };

	await buttonIn(editor, 'Save').click();
	router.enqueuePaths(['A/same.md']);
	await router.queue;
	assert.deepEqual(moves, []);
	assert.deepEqual(router.savedRules, []);
	assert.deepEqual(router.data.rules, []);

	router.saveData = saveData;
	const save = buttonIn(editor, 'Save');
	await Promise.all([save.click(), save.click()]);
	assert.equal(router.data.rules.length, 1);
	router.enqueuePaths(['A/same.md']);
	await router.queue;
	assert.deepEqual(moves, [['A/same.md', 'Dest/same.md']]);
});

test('repeated delete clicks during a save remove only the selected rule', async () => {
	const {router} = fixture([], [rule('Dest'), rule('Other')]);
	await router.onload();
	router.tab.display();
	const saveData = router.saveData.bind(router);
	let finish;
	const pendingWrite = new Promise(resolve => { finish = resolve; });
	router.saveData = async data => {
		await pendingWrite;
		await saveData(data);
	};
	const button = buttonIn(router.tab.containerEl, 'Delete');
	const first = button.click();
	const second = button.click();
	finish();
	await Promise.all([first, second]);
	assert.deepEqual(router.savedRules.map(entry => entry.destination), ['Other']);
	assert.deepEqual(router.data.rules, router.savedRules);
});

import {AbstractInputSuggest, App, TFolder, getAllTags} from 'obsidian';

function styleSuggestionPopover(el: HTMLElement) {
	// Obsidian can render suggestions before attaching the popover.
	queueMicrotask(() => el.closest('.suggestion-container')?.classList.add('note-router-suggestion-container'));
}

export class FolderSuggest extends AbstractInputSuggest<TFolder> {
	constructor(app: App, input: HTMLInputElement, private selected: (path: string) => void) {
		super(app, input);
	}

	protected getSuggestions(query: string): TFolder[] {
		const search = query.trim().toLowerCase();
		return this.app.vault.getAllFolders(false).filter(folder => folder.path.toLowerCase().includes(search)).sort((a, b) => a.path.localeCompare(b.path));
	}

	renderSuggestion(folder: TFolder, el: HTMLElement) {
		styleSuggestionPopover(el);
		el.setText(folder.path);
	}

	selectSuggestion(folder: TFolder) {
		this.setValue(folder.path);
		this.selected(folder.path);
		this.close();
	}
}

type MetadataKind = 'tag' | 'property' | 'name';

export class MetadataSuggestionCache {
	private values = new Map<MetadataKind, string[]>();

	constructor(private app: App) {}

	get(kind: MetadataKind): string[] {
		const cached = this.values.get(kind);
		if (cached) return cached;
		const values = new Map<string, string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (kind === 'name') {
				values.set(file.basename.toLowerCase(), file.basename);
				continue;
			}
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache) continue;
			const items = kind === 'tag' ? (getAllTags(cache) ?? []) : Object.keys(cache.frontmatter ?? {});
			for (const item of items) values.set(kind === 'tag' ? item.replace(/^#/, '').toLowerCase() : item, item);
		}
		const sorted = [...values.values()].sort((a, b) => a.localeCompare(b));
		this.values.set(kind, sorted);
		return sorted;
	}

	clear() {
		this.values.clear();
	}
}

export class MetadataSuggest extends AbstractInputSuggest<string> {
	constructor(app: App, input: HTMLInputElement, private kind: MetadataKind, private cache: MetadataSuggestionCache, private selected: (value: string) => void) {
		super(app, input);
	}

	protected getSuggestions(query: string): string[] {
		const normalize = (value: string) => (this.kind === 'tag' ? value.replace(/^#/, '') : value).toLowerCase();
		const search = normalize(query.trim());
		return this.cache.get(this.kind).filter(value => normalize(value).includes(search));
	}

	renderSuggestion(value: string, el: HTMLElement) {
		styleSuggestionPopover(el);
		el.setText(value);
	}

	selectSuggestion(value: string) {
		this.setValue(value);
		this.selected(value);
		this.close();
	}
}

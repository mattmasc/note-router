export class Plugin {
	app: any;
	data: any;
	tab: any;

	constructor(app: any) {
		this.app = app;
	}

	async loadData() {
		return this.data;
	}

	async saveData(data: any) {
		this.data = JSON.parse(JSON.stringify(data));
	}

	addSettingTab(tab: any) {
		this.tab = tab;
	}

	addCommand() {
	}

	registerEvent() {
	}
}

export class TFile {
	path: string;
	extension = 'md';
	stat = {mtime: 1};

	constructor(path: string) {
		this.path = path;
	}

	get basename() {
		return this.path.slice(this.path.lastIndexOf('/') + 1, -(this.extension.length + 1));
	}
}

export class TFolder {
}

export class Modal {
	app: any;
	contentEl = new Element();
	modalEl = new Element();
	static last: any;

	constructor(app: any) {
		this.app = app;
	}

	open() {
		Modal.last = this;
		(this as any).onOpen();
	}

	close() {
		(this as any).onClose();
	}
}

export class PluginSettingTab {
	app: any;
	containerEl: any;

	constructor(app: any, _plugin: any) {
		this.app = app;
		this.containerEl = new Element();
	}
}

export class Element extends EventTarget {
	children: any[] = [];
	open = false;
	hidden = false;
	isConnected = true;

	empty() {
		this.children = [];
	}

	createEl(_tag: string, options: any = {}) {
		const el = new Element();
		Object.assign(el, options);
		this.children.push(el);
		return el;
	}

	createDiv(options: any = {}) {
		return this.createEl('div', options);
	}

	querySelector(selector: string) {
		return this.children.find(child => child.cls === selector.slice(1)) ?? null;
	}

	scrollIntoView() {
	}

	addClass() {
	}

	setAttribute(name: string, value: string) {
		const el = this as Element & {attr?: Record<string, string>};
		(el.attr ??= {})[name] = value;
	}

	setText(text: string) {
		(this as any).text = text;
	}
}

export class Setting {
	settingEl = new Element();
	nameEl = new Element();
	children = [this.nameEl];
	name = '';
	desc = '';
	buttons: any[] = [];

	constructor(parent: any) {
		parent.children.push(this);
	}

	setClass(cls: string) {
		Object.assign(this.settingEl, {cls});
		return this;
	}

	setHeading() {
		return this;
	}

	setName(name: string) {
		this.name = name;
		return this;
	}

	setDesc(desc: string) {
		this.desc = desc;
		return this;
	}

	addToggle(cb: any) {
		cb({
			setValue() {
				return this;
			}, onChange() {
				return this;
			}
		});
		return this;
	}

	addText(cb: any) {
		const input: any = {
			inputEl: {}, value: '', setValue(value: string) {
				this.value = value;
				return this;
			}, onChange(fn: any) {
				this.change = fn;
				return this;
			}
		};
		(this as any).input = input;
		cb(input);
		return this;
	}

	addDropdown(cb: any) {
		const dropdown = {
			selectEl: {setAttribute() {}},
			options: new Map<string, string>(),
			value: '',
			change: (_value: string) => {},
			addOption(value: string, label: string) {
				this.options.set(value, label);
				return this;
			}, setValue(value: string) {
				this.value = value;
				return this;
			}, onChange(change: (value: string) => void) {
				this.change = change;
				return this;
			}
		};
		Object.assign(this, {dropdown});
		cb(dropdown);
		return this;
	}

	addButton(cb: any) {
		const button: any = {
			text: '', setButtonText(text: string) {
				this.text = text;
				return this;
			}, setTooltip() {
				return this;
			}, setDisabled(disabled: boolean) {
				this.disabled = disabled;
				return this;
			}, setCta() {
				return this;
			}, onClick(fn: any) {
				this.click = fn;
				return this;
			}
		};
		this.buttons.push(button);
		cb(button);
		return this;
	}
}

export class Notice {
	constructor(_message: string) {
	}
}

export function getAllTags(cache: any) {
	return cache.tags || [];
}

export class AbstractInputSuggest<T> {
	app: any;

	constructor(app: any, input: any) {
		this.app = app;
		input.suggest = this;
	}

	close() {
	}

	setValue(_value: string) {
	}
}

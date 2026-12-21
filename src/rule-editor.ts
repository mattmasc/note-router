import {App, type ButtonComponent, Modal, Notice, Setting, TFile, TFolder} from 'obsidian';
import type NoteRouter from './main';
import {describeCondition, matchModeLabels} from './rule-labels';
import {
	type Condition,
	type MatchMode,
	type PropertyOperator,
	type PropertyType,
	type Rule,
	conditionIssues,
	propertyAllowsType,
	propertyNeedsValue,
	resolveDestination,
	validDestination,
	validPath,
	validateRules
} from './rules';
import {FolderSuggest, MetadataSuggest, MetadataSuggestionCache} from './suggestions';

type Reveal = 'errors' | 'new-condition';
type FieldErrors = Partial<Record<'key' | 'value', string>>;

function fieldErrors(condition: Condition): FieldErrors {
	const errors: FieldErrors = {};
	for (const {field, message} of conditionIssues(condition)) errors[field] ??= message;
	return errors;
}

export class RuleModal extends Modal {
	private collapsed: boolean[];
	private destinationHelpOpen = false;
	private destinationFeedback = '';
	private suggestions: { close(): void }[] = [];
	private metadataSuggestions = new MetadataSuggestionCache(this.app);
	private rule: Rule;
	private attempted = false;
	private saving = false;

	constructor(app: App, private plugin: NoteRouter, private index: number, private refresh: () => void, existing?: Rule) {
		super(app);
		this.rule = existing ? {...existing, conditions: existing.conditions.map(condition => ({...condition}))} : {
			enabled: true,
			destination: '',
			matchMode: 'all',
			conditions: [{type: 'name', operator: 'equals', value: ''}]
		};
		this.collapsed = this.rule.conditions.map((_, i) => i > 0);
	}

	onOpen() {
		this.modalEl.addClass('note-router-rule-modal');
		this.render();
	}

	private render(reveal?: Reveal) {
		const scrollPositions: Array<[HTMLElement, number]> = [];
		for (let node: HTMLElement | null = this.contentEl; node; node = node.parentElement) {
			scrollPositions.push([node, node.scrollTop]);
			if (node === this.modalEl) break;
		}
		for (const suggest of this.suggestions) suggest.close();
		this.suggestions = [];
		const previousBody = this.contentEl.querySelector<HTMLElement>('.note-router-rule-body');
		const bodyScroll = previousBody?.scrollTop ?? 0;
		const el = this.contentEl;
		el.empty();
		el.addClass('note-router-modal', 'note-router-rule-editor');
		el.createEl('h2', {text: this.index < 0 ? 'Add rule' : 'Edit rule'});
		const body = el.createDiv({cls: 'note-router-rule-body'});
		const folders = body.createDiv({cls: 'note-router-editor-fields'});
		const scope = this.renderScope(folders);
		const destination = this.renderDestination(folders, body);
		const condition = this.renderConditions(body, reveal);
		this.renderFooter(el);

		for (const [node, scrollTop] of scrollPositions) node.scrollTop = scrollTop;
		body.scrollTop = bodyScroll;
		let revealTarget = condition;
		if (reveal === 'errors') {
			if (this.scopeError()) revealTarget = scope;
			else if (this.destinationError()) revealTarget = destination;
		}
		revealTarget?.scrollIntoView({block: 'nearest'});
	}

	private scopeError(): string {
		const folder = this.rule.sourceFolder;
		if (!folder) return '';
		return validPath(folder, true) && this.app.vault.getAbstractFileByPath(folder) instanceof TFolder
			? '' : 'Choose an existing folder or leave the scope blank.';
	}

	private destinationError(): string {
		const destination = this.rule.destination;
		if (!validDestination(destination)) return 'Enter a valid folder path and supported placeholders.';
		if (destination.includes('{{')) return '';
		const folder = destination ? this.app.vault.getAbstractFileByPath(destination) : this.app.vault.getRoot();
		return folder instanceof TFolder ? '' : 'Choose an existing destination folder.';
	}

	private renderScope(folders: HTMLElement): HTMLElement {
		const scopeSetting = new Setting(folders).setName('Scope').setDesc('Includes subfolders. Blank means the entire vault.');
		const scopeMessage = scopeSetting.settingEl.createDiv({
			cls: 'note-router-field-error',
			text: this.attempted ? this.scopeError() : ''
		});
		scopeSetting.addText(t => {
			const update = (v: string) => {
				const folder = v.trim();
				if (folder) this.rule.sourceFolder = folder;
				else delete this.rule.sourceFolder;
				scopeMessage.setText('');
			};
			t.setValue(this.rule.sourceFolder ?? '').onChange(update);
			this.suggestions.push(new FolderSuggest(this.app, t.inputEl, update));
		});
		return scopeSetting.settingEl;
	}

	private renderDestination(folders: HTMLElement, body: HTMLElement): HTMLElement {
		const destinationSetting = new Setting(folders).setName('Destination folder').setDesc('Must exist. Blank means the vault root.');
		const destinationMessage = destinationSetting.settingEl.createDiv({
			cls: 'note-router-field-error',
			text: this.attempted ? this.destinationError() : ''
		});
		destinationSetting.addText(t => {
			const update = (v: string) => {
				this.rule.destination = v.trim();
				showDestinationFeedback('');
				destinationMessage.setText('');
			};
			t.setValue(this.rule.destination).onChange(update);
			this.suggestions.push(new FolderSuggest(this.app, t.inputEl, update));
		});
		const tools = body.createDiv({cls: 'note-router-destination-tools'});
		const help = tools.createEl('details', {cls: 'note-router-destination-help'});
		help.open = this.destinationHelpOpen;
		help.addEventListener('toggle', () => {
			if (help.isConnected) this.destinationHelpOpen = help.open;
		});
		help.createEl('summary', {text: 'Destination templates'});
		help.createEl('p', {text: 'Clients/{{client}} uses the note’s client property. Properties must contain a safe, nonempty folder name.'});
		help.createEl('p', {text: 'Journal/{{date:YYYY}}/{{date:MM}} uses the current UTC date. Use YYYY, MM, or DD.'});
		help.createEl('p', {text: 'Archive/{{date:due:YYYY}} uses the year from the note’s due date property (YYYY-MM-DD). Replace YYYY with MM or DD for other parts.'});
		help.createEl('p', {text: 'Missing or unsafe values and missing destination folders block moves. Check the full preview for rule matches and conflicts.'});
		new Setting(tools).setClass('note-router-actions').addButton(b => b.setButtonText('Test destination').setTooltip('Resolve the folder using the active note').onClick(() => {
			showDestinationFeedback(this.testDestination());
		}));
		const destinationResult = tools.createEl('p', {
			cls: 'note-router-destination-result',
			text: this.destinationFeedback,
			attr: {role: 'status'}
		});
		const showDestinationFeedback = (message: string) => {
			this.destinationFeedback = message;
			destinationResult.setText(message);
		};
		return destinationSetting.settingEl;
	}

	private testDestination(): string {
		const file = this.app.workspace.getActiveFile();
		if (!(file instanceof TFile) || file.extension !== 'md') {
			return 'Open a Markdown note, then test again.';
		}
		const note = this.plugin.note(file);
		if (note.tags === null) {
			return 'Metadata is not available yet. Wait for indexing and test again.';
		}
		const resolved = resolveDestination(this.rule.destination, note.frontmatter);
		if ('error' in resolved) {
			return `Cannot resolve for ${file.path}: ${resolved.error}`;
		}
		const folder = resolved.path ? this.app.vault.getAbstractFileByPath(resolved.path) : this.app.vault.getRoot();
		return `For ${file.path}: ${resolved.path || '/'}${folder instanceof TFolder ? ' (folder exists)' : ' (folder does not exist; moves will be blocked)'}`;
	}

	private renderConditions(body: HTMLElement, reveal?: Reveal): HTMLElement | undefined {
		const conditionsHeading = body.createDiv({cls: 'note-router-conditions-heading'});
		conditionsHeading.createEl('h3', {text: 'Conditions'});
		const conditionGroups: HTMLDetailsElement[] = [];
		const hasOpenConditions = () => conditionGroups.some(group => group.open);
		let toggleAllButton: ButtonComponent;
		const updateToggleAllButton = () => {
			toggleAllButton.setButtonText(hasOpenConditions() ? 'Collapse all' : 'Expand all');
		};
		new Setting(conditionsHeading).setClass('note-router-actions')
			.addDropdown(d => {
				d.selectEl.setAttribute('aria-label', 'Match conditions');
				for (const [mode, label] of Object.entries(matchModeLabels)) d.addOption(mode, label);
				d.setValue(this.rule.matchMode ?? 'all').onChange(value => {
					this.rule.matchMode = value as MatchMode;
				});
			})
			.addButton(b => {
				toggleAllButton = b.onClick(() => {
					const expand = !hasOpenConditions();
					conditionGroups.forEach((group, i) => {
						group.open = expand;
						this.collapsed[i] = !expand;
					});
					updateToggleAllButton();
				});
			})
			.addButton(b => b.setButtonText('Add condition').onClick(() => {
				this.rule.conditions.push({type: 'name', operator: 'equals', value: ''});
				this.render('new-condition');
			}));
		let revealTarget: HTMLElement | undefined;
		const conditions = this.rule.conditions;
		for (const [index, condition] of conditions.entries()) {
			const errors = fieldErrors(condition);
			const revealError = reveal === 'errors' && Boolean(errors.key || errors.value);
			const group = this.renderCondition(body, condition, index, errors, revealError, updateToggleAllButton);
			conditionGroups.push(group);
			if (revealError) revealTarget ??= group;
			if (reveal === 'new-condition' && index === conditions.length - 1) revealTarget = group;
		}
		updateToggleAllButton();
		return revealTarget;
	}

	private renderCondition(body: HTMLElement, condition: Condition, index: number, errors: FieldErrors, revealError: boolean, updateToggleAllButton: () => void): HTMLDetailsElement {
		const card = body.createDiv({cls: 'note-router-condition-card'});
		const group = card.createEl('details', {cls: 'note-router-condition'});
		group.open = revealError || !this.collapsed[index];
		group.addEventListener('toggle', () => {
			if (group.isConnected) {
				this.collapsed[index] = !group.open;
				updateToggleAllButton();
			}
		});
		const summary = group.createEl('summary');
		const updateSummary = () => summary.setText(`Condition ${index + 1} · ${describeCondition(condition)}`);
		updateSummary();
		const fields = group.createDiv({cls: 'note-router-editor-fields'});
		new Setting(fields).setName('Type').addDropdown(dropdown => dropdown
			.addOption('name', 'Name')
			.addOption('tag', 'Tag')
			.addOption('frontmatter', 'Frontmatter')
			.setValue(condition.type)
			.onChange(type => {
				if (type === 'name') this.rule.conditions[index] = {type, operator: 'equals', value: ''};
				else if (type === 'tag') this.rule.conditions[index] = {type, value: ''};
				else this.rule.conditions[index] = {type: 'frontmatter', key: '', value: ''};
				this.render();
			}));
		if (condition.type === 'name') {
			new Setting(fields).setName('Match').addDropdown(dropdown => dropdown
				.addOption('equals', 'Equals')
				.addOption('contains', 'Contains')
				.addOption('regex', 'Regular expression')
				.setValue(condition.operator)
				.onChange(operator => {
					condition.operator = operator as typeof condition.operator;
					this.render();
				}));
		}
		if (condition.type === 'frontmatter') this.renderPropertyFields(fields, condition, errors, updateSummary);
		this.renderValueField(fields, condition, errors, updateSummary);
		new Setting(card).setClass('note-router-condition-action').addButton(b => b.setButtonText('Remove').setTooltip(`Remove condition ${index + 1}`).setDisabled(this.rule.conditions.length === 1).onClick(() => {
			this.rule.conditions.splice(index, 1);
			this.collapsed.splice(index, 1);
			this.render();
		}));
		return group;
	}

	private renderPropertyFields(fields: HTMLElement, condition: Extract<Condition, {type: 'frontmatter'}>, errors: FieldErrors, updateSummary: () => void) {
		new Setting(fields).setName('Match').addDropdown(dropdown => dropdown
			.addOption('equals', 'Equals')
			.addOption('exists', 'Exists')
			.addOption('missing', 'Missing')
			.addOption('greater', 'Greater than')
			.addOption('greaterOrEqual', 'Greater than or equal')
			.addOption('less', 'Less than')
			.addOption('lessOrEqual', 'Less than or equal')
			.setValue(condition.operator ?? 'equals')
			.onChange(operator => {
				condition.operator = operator as PropertyOperator;
				if (!propertyAllowsType(operator, condition.valueType)) {
					condition.valueType = 'number';
					condition.value = '';
				}
				this.render();
			}));
		const setting = new Setting(fields).setName('Property key');
		const message = setting.settingEl.createDiv({
			cls: 'note-router-field-error',
			text: this.attempted ? errors.key ?? '' : ''
		});
		setting.addText(t => {
			const update = (v: string) => {
				condition.key = v;
				updateSummary();
				message.setText('');
			};
			t.setValue(condition.key).onChange(update);
			this.suggestions.push(new MetadataSuggest(this.app, t.inputEl, 'property', this.metadataSuggestions, update));
		});
		if (propertyNeedsValue(condition.operator)) new Setting(fields).setName('Property type').addDropdown(d => {
			d.addOption('number', 'Number').addOption('date', 'Date');
			if (propertyAllowsType(condition.operator ?? 'equals', 'text')) d.addOption('text', 'Text').addOption('boolean', 'Boolean');
			d.setValue(condition.valueType ?? 'text').onChange(v => {
				condition.valueType = v as PropertyType;
				condition.value = v === 'boolean' ? 'true' : '';
				this.render();
			});
		});
	}

	private renderValueField(fields: HTMLElement, condition: Condition, errors: FieldErrors, updateSummary: () => void) {
		if (condition.type === 'frontmatter' && !propertyNeedsValue(condition.operator)) return;
		const setting = new Setting(fields).setClass('note-router-condition-value').setName('Value');
		if (condition.type === 'frontmatter' && condition.valueType === 'boolean') {
			setting.addDropdown(dropdown => dropdown
				.addOption('true', 'True')
				.addOption('false', 'False')
				.setValue(condition.value || 'true')
				.onChange(value => {
					condition.value = value;
					updateSummary();
				}));
			return;
		}
		setting.setDesc(condition.type === 'frontmatter' && condition.valueType === 'date' ? 'Use YYYY-MM-DD.' : '');
		const message = setting.settingEl.createDiv({
			cls: 'note-router-field-error',
			text: this.attempted ? errors.value ?? '' : ''
		});
		setting.addText(text => {
			const update = (value: string) => {
				condition.value = value;
				updateSummary();
				message.setText('');
			};
			text.setValue(condition.value).onChange(update);
			if (condition.type === 'tag') this.suggestions.push(new MetadataSuggest(this.app, text.inputEl, 'tag', this.metadataSuggestions, update));
			else if (condition.type === 'name' && condition.operator === 'equals') {
				this.suggestions.push(new MetadataSuggest(this.app, text.inputEl, 'name', this.metadataSuggestions, update));
			}
		});
	}

	private renderFooter(el: HTMLElement) {
		new Setting(el).setClass('note-router-editor-footer')
			.addButton(button => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton(button => button.setButtonText('Save').setCta().onClick(() => { void this.saveRule(); }));
	}

	private async saveRule() {
		if (this.saving) return;
		this.attempted = true;
		const hasInvalidCondition = this.rule.conditions.some(condition => conditionIssues(condition).length > 0);
		if (this.scopeError() || this.destinationError() || hasInvalidCondition) {
			this.render('errors');
			return;
		}
		this.saving = true;
		try {
			const saved = validateRules([{...this.rule, conditions: this.rule.conditions.map(condition => ({...condition}))}])[0]!;
			await this.plugin.updateRules(rules => {
				if (this.index < 0) rules.push(saved);
				else rules[this.index] = saved;
			});
			this.close();
			this.refresh();
		} catch (error) {
			new Notice(`Note Router: ${String(error)}`);
		} finally {
			this.saving = false;
		}
	}

	onClose() {
		for (const suggest of this.suggestions) suggest.close();
		this.metadataSuggestions.clear();
		this.contentEl.empty();
	}
}

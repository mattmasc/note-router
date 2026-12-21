import {App, Modal, Notice, PluginSettingTab, Setting, TFolder} from 'obsidian';
import type NoteRouter from './main';
import {describeCondition, matchModeLabels} from './rule-labels';
import {RuleModal} from './rule-editor';
import {type Rule, validateRules} from './rules';
import {FolderSuggest} from './suggestions';

const triggerLabels = [
	['metadata', 'When note metadata changes'],
	['open', 'When a note opens'],
	['interval', 'On an interval']
] as const;

export class RouterSettings extends PluginSettingTab {
	private sectionOpen = {exclusions: true, rules: true};
	private updatingRules = false;
	private intervalSetting?: Setting;

	constructor(app: App, private plugin: NoteRouter) {
		super(app, plugin);
	}

	getSettingDefinitions() {
		return [
			{name: 'Preview note moves', render: (setting: Setting) => {
				this.containerEl.addClass('note-router-settings');
				this.renderPreview(setting);
			}},
			{type: 'group' as const, heading: 'Automatic triggers', items: this.triggerDefinitions()},
			{name: 'Excluded folders', render: (setting: Setting) => {
				this.renderExclusions(setting.setClass('note-router-custom-setting').settingEl);
			}},
			{name: 'Rules', render: (setting: Setting) => {
				this.renderRules(setting.setClass('note-router-custom-setting').settingEl);
			}}
		];
	}

	display() {
		const el = this.containerEl;
		el.empty();
		el.addClass('note-router-settings');
		this.renderPreview(new Setting(el).setName('Preview note moves'));
		new Setting(el).setName('Automatic triggers').setHeading();
		const triggers = el.createDiv({cls: 'note-router-settings-group'});
		for (const {name, render} of this.triggerDefinitions()) render(new Setting(triggers).setName(name));
		this.renderExclusions(el);
		this.renderRules(el);
	}

	private refresh() {
		// Obsidian 1.13+ refreshes declarative settings through update().
		const tab = this as RouterSettings & {update?: () => void};
		if (typeof tab.update === 'function') tab.update();
		else this.display();
	}

	private renderPreview(setting: Setting) {
		setting.addButton(b => b.setButtonText('Preview').onClick(() => void this.plugin.preview()));
	}

	private triggerDefinitions() {
		return [
			...triggerLabels.map(([key, name]) => ({
				name,
				render: (setting: Setting) => {
					const plugin = this.plugin;
					setting.addToggle(toggle => toggle.setValue(plugin.settings[key]).onChange(async enabled => {
						plugin.settings[key] = enabled;
						if (key === 'interval') {
							plugin.resetInterval();
							if (this.intervalSetting) this.intervalSetting.settingEl.hidden = !enabled;
						}
						await plugin.save();
					}));
				}
			})),
			{name: 'Interval in minutes', render: (setting: Setting) => this.renderInterval(setting)}
		];
	}

	private renderInterval(setting: Setting) {
		this.intervalSetting = setting;
		const plugin = this.plugin;
		const intervalError = setting.settingEl.createDiv({cls: 'note-router-field-error'});
		setting.addText(t => t.setValue(String(plugin.settings.minutes)).onChange(async v => {
			const n = Number(v);
			if (!v.trim() || !Number.isFinite(n) || n <= 0 || n * 60000 > 2147483647) {
				intervalError.setText('Enter a number greater than 0 and less than 35792 minutes. The previous interval remains active.');
				return;
			}
			intervalError.setText('');
			plugin.settings.minutes = n;
			await plugin.save();
			plugin.resetInterval();
		}));
		setting.setClass('note-router-interval-setting');
		setting.settingEl.hidden = !plugin.settings.interval;
	}

	private renderExclusions(parent: HTMLElement) {
		const plugin = this.plugin;
		const exclusions = this.createSection(parent, 'exclusions', 'Excluded folders', 'Add excluded folder', () => {
			new ExclusionModal(this.app, plugin, () => this.refresh()).open();
		});
		exclusions.createEl('p', {text: 'Skips notes in these folders and their subfolders.'});
		const folders = exclusions.createDiv({cls: 'note-router-settings-group'});
		for (const [index, folder] of plugin.settings.excludedFolders.entries()) {
			new Setting(folders).setName(folder).addButton(b => b.setButtonText('Remove').onClick(async () => {
				plugin.settings.excludedFolders.splice(index, 1);
				await plugin.save();
				this.refresh();
			}));
		}
	}

	private renderRules(parent: HTMLElement) {
		const plugin = this.plugin;
		const savedRules = plugin.savedRules;
		const canEditRules = () => !this.updatingRules && plugin.savedRules === savedRules;
		const updateRules = async (edit: (rules: unknown[]) => void) => {
			if (!canEditRules()) return;
			this.updatingRules = true;
			try {
				await plugin.updateRules(edit);
			} catch (error) {
				new Notice(`Note Router: ${String(error)}`);
			} finally {
				this.updatingRules = false;
				this.refresh();
			}
		};
		const rules = this.createSection(parent, 'rules', 'Rules', 'Add rule', Array.isArray(savedRules) ? () => {
			if (!canEditRules()) return;
			new RuleModal(this.app, plugin, -1, () => this.refresh()).open();
		} : undefined);
		rules.createEl('p', {text: 'The first enabled rule that matches determines where the note moves.'});
		const ruleList = rules.createDiv({cls: 'note-router-settings-group'});
		if (!Array.isArray(savedRules)) {
			new Setting(ruleList).setName('Invalid saved rules').setDesc('Filing is suspended. Reset the malformed rules to create new ones.').addButton(b => b.setButtonText('Reset rules').onClick(() => updateRules(() => {})));
			return;
		}
		savedRules.forEach((saved, i) => {
			const deleteRule = () => updateRules(rules => { rules.splice(i, 1); });
			let rule: Rule;
			try {
				rule = validateRules([saved])[0]!;
			} catch {
				new Setting(ruleList).setName(`Rule ${i + 1}: invalid`).setDesc('Filing is suspended until invalid rules are removed.').addButton(b => b.setButtonText('Delete').onClick(deleteRule));
				return;
			}
			const matchMode = matchModeLabels[rule.matchMode ?? 'all'];
			const conditions = rule.conditions.map(describeCondition).join(', ');
			const scope = rule.sourceFolder ? `Scope: ${rule.sourceFolder} and subfolders` : 'Entire vault';
			const s = new Setting(ruleList)
				.setClass('note-router-rule-row')
				.setName(`Rule ${i + 1}: ${matchMode} · ${conditions} → ${rule.destination || '/'}`)
				.setDesc(`${scope} · ${rule.enabled ? 'enabled' : 'disabled'}`);
			s.addToggle(t => t.setValue(rule.enabled).onChange(v => updateRules(rules => { rules[i] = {...rule, enabled: v}; })));
			s.addButton(b => b.setButtonText('Edit').onClick(() => {
				if (!canEditRules()) return;
				new RuleModal(this.app, plugin, i, () => this.refresh(), rule).open();
			}));
			s.addButton(b => b.setButtonText('↑').setTooltip('Move rule up').setDisabled(i === 0).onClick(() => updateRules(rules => {
				[rules[i - 1], rules[i]] = [rules[i]!, rules[i - 1]!];
			})));
			s.addButton(b => b.setButtonText('↓').setTooltip('Move rule down').setDisabled(i === savedRules.length - 1).onClick(() => updateRules(rules => {
				[rules[i + 1], rules[i]] = [rules[i]!, rules[i + 1]!];
			})));
			s.addButton(b => b.setButtonText('Delete').onClick(deleteRule));
		});
	}

	private createSection(parent: HTMLElement, key: 'exclusions' | 'rules', title: string, addLabel: string, onAdd?: () => void) {
		const section = parent.createEl('section', {cls: 'note-router-settings-section'});
		const heading = section.createDiv({cls: 'note-router-settings-heading'});
		const contentId = `note-router-settings-${key}`;
		const titleSetting = new Setting(heading).setName(title).setHeading().setClass('note-router-section-title');
		titleSetting.nameEl.empty();
		const disclosure = titleSetting.nameEl.createEl('button', {
			cls: 'note-router-settings-disclosure',
			text: title,
			attr: {
				type: 'button',
				'aria-expanded': String(this.sectionOpen[key]),
				'aria-controls': contentId
			}
		});
		if (onAdd) new Setting(heading).setClass('note-router-actions').addButton(b => b.setButtonText(addLabel).onClick(onAdd));
		const content = section.createDiv({cls: 'note-router-settings-section-content', attr: {id: contentId}});
		content.hidden = !this.sectionOpen[key];
		disclosure.addEventListener('click', () => {
			const open = !this.sectionOpen[key];
			this.sectionOpen[key] = open;
			disclosure.setAttribute('aria-expanded', String(open));
			content.hidden = !open;
		});
		return content;
	}
}

class ExclusionModal extends Modal {
	private path = '';
	private suggest: FolderSuggest | null = null;

	constructor(app: App, private plugin: NoteRouter, private refresh: () => void) {
		super(app);
	}

	onOpen() {
		this.contentEl.addClass('note-router-modal');
		this.contentEl.createEl('h2', {text: 'Add excluded folder'});
		new Setting(this.contentEl).setName('Folder').addText(t => {
			const update = (value: string) => {
				this.path = value.trim();
			};
			t.onChange(update);
			this.suggest = new FolderSuggest(this.app, t.inputEl, update);
		});
		new Setting(this.contentEl).addButton(b => b.setButtonText('Cancel').onClick(() => this.close())).addButton(b => b.setButtonText('Add').setCta().onClick(async () => {
			if (!this.path || !(this.app.vault.getAbstractFileByPath(this.path) instanceof TFolder)) {
				new Notice('Note Router: select an existing folder');
				return;
			}
			if (!this.plugin.settings.excludedFolders.includes(this.path)) {
				this.plugin.settings.excludedFolders.push(this.path);
				await this.plugin.save();
			}
			this.close();
			this.refresh();
		}));
	}

	onClose() {
		this.suggest?.close();
		this.contentEl.empty();
	}
}

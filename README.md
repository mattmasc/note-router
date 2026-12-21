# Note Router

Note Router organizes Markdown notes in your Obsidian vault using rules. Each rule matches a note's name, tags, or frontmatter and sends it to a chosen folder. Rules are checked in order, and the first enabled rule that matches determines the destination.

You can review a batch of proposed moves before applying it, exclude folders, and optionally enable automatic routing.

## Installation

1. Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/note-router/`.
2. Reload Obsidian and enable **Note Router** under **Settings → Community plugins**.
3. Open **Settings → Note Router** to configure your rules.

## Set up routing

1. **Exclude folders you want to protect.** Under **Excluded folders**, add folders such as `Templates`. Notes in those folders and their subfolders are skipped.
2. **Create a rule.** Under **Rules**, select **Add rule**, choose an existing destination folder, and add a condition such as the tag `#project/active`.
3. **Set the rule order.** Use the arrows in settings to put more specific rules first.
4. **Preview and apply.** Run **Preview note moves** from the command palette. Review the proposed moves and any blocked entries before confirming the batch.
5. **Choose when to check.** Automatic checks are off by default. Enable checks on metadata changes, note opening, or an interval if you want notes filed automatically.

![Obsidian’s Add rule dialog with a Tag condition for #project/active and Projects/Active as the destination folder](docs/images/add-tag-rule.png)

## How routing works

### Rules and conditions

Each rule has a destination, an optional source folder scope, and one or more conditions. An empty scope covers the whole vault; a folder scope includes its descendants. An empty destination means the vault root. Destination folders must already exist.

Use **Match conditions** to choose how the rule evaluates its conditions within that scope.

- **Match all** is the default for new and existing rules. Every condition must match.
- **Match any** requires at least one match. A note tagged `#receipt` or `#invoice` can go to `Finance` under one rule.
- **Match none** requires every condition to fail. For example, scope the rule to `Inbox` and add a `#draft` tag condition to file notes in that folder that lack the tag.

Destinations may contain placeholders. For example, `Clients/{{client}}/{{date:due:YYYY}}` uses the note's `client` property and the year of its `due` date. Use `{{date:due:MM}}` or `{{date:due:DD}}` for the month or day, or omit the property (`{{date:YYYY}}`, `{{date:MM}}`, `{{date:DD}}`) to use the current UTC date. Date properties must be valid `YYYY-MM-DD` dates. Plain property placeholders accept nonempty text, numbers, and booleans. Each value must be a single safe folder name; missing, invalid, or unsafe values block the move. Resolved folders must already exist, and the preview shows the resolved path or a blocked template when resolution fails. Destinations are checked again when applying a preview.

| Condition | How it matches |
| --- | --- |
| Note name | Equals, contains, or matches a JavaScript regular expression. The basename is compared without `.md`, ignoring case. Enter patterns without `/` delimiters, for example `^project-[0-9]+$`. |
| Tag | Matches a complete tag, ignoring case. The leading `#` is optional. |
| Frontmatter | Checks a top-level property for existence or a typed value. Keys and text values are case-sensitive. |

Frontmatter conditions support **Exists** and **Missing** without a value. A property exists even if its value is empty, `null`, or `false`. For value matches, choose text, boolean, number, or date. Text and boolean support equality; numbers and dates also support greater than, less than, and inclusive comparisons. Dates use `YYYY-MM-DD` and must be valid calendar dates. Values are compared by type, so the text `"3"` does not match the number `3`. For lists, any matching element satisfies a value condition. Existing text equality rules continue to work unchanged.

### Excluded folders

Excluded folders protect source notes in those folders and their subfolders from previews and automatic checks. A rule can still move a note into an excluded folder.

### Protect an individual note

Add this frontmatter to prevent Note Router from moving a note in previews and automatic checks:

```yaml
---
note-router: disabled
---
```

The property name and value are case-sensitive. Remove the property or change its value to allow routing again. Routing waits until note metadata is available, including for name-only rules, so the opt-out can be checked. The diagnostics command reports when a note is protected.

### Automatic routing

Choose any combination of checks in settings:

- **When note metadata changes:** checks are debounced by 1.5 seconds.
- **When a note opens:** checks the opened note.
- **On an interval:** checks begin after the configured interval, which defaults to 15 minutes.

## Commands

Run these commands from the Obsidian command palette.

### Preview note moves

**Preview note moves** shows the proposed batch before you apply it. It also reports blocked moves, such as occupied destinations, duplicate batch targets, and moves that would immediately route elsewhere. Rows that become stale before application are skipped. Obsidian handles links through its own rename operation.

When no moves are proposed, the preview explains how many notes were excluded, protected by frontmatter, waiting for metadata, unmatched, or already in their destination. It also offers diagnostics for the active Markdown note.

After applying a preview, the results show how many notes moved, were blocked, were skipped, or failed, with reasons for notes that did not move. You can undo that batch from the results while it remains the latest successful batch.

### Diagnose routing for active note

Inspect the winning rule, condition results, exclusions, and blocked destination for the active note. Use the full preview to see conflicts between batch targets.

### Undo last note moves

Run **Undo last note moves** to reverse the latest successful batch in the current plugin session. Undo skips notes that have changed or moved, notes whose original path is occupied, and notes whose original folder no longer exists. Skipped moves remain available for retry.

Automatic routing is paused for restored notes until they are moved through Note Router's preview or the plugin reloads. Undo history and the pause are kept in memory and do not survive a reload.

## Vault access

The preview scans Markdown notes across the local vault to report both eligible moves and skipped notes. Interval routing is off by default. When enabled, it scans only the enabled rules’ source folders, or the whole vault if an enabled rule has a blank scope. Rule-editor suggestions use local folder names and cached Markdown metadata or note names. File-open and metadata-change triggers evaluate individual notes.

## Development

This project starts from the [official Obsidian TypeScript sample plugin](https://github.com/obsidianmd/obsidian-sample-plugin).

```sh
npm ci
npm test
npm run build
```

The build produces `main.js`. Tests use a lightweight Obsidian mock and do not replace desktop or mobile vault acceptance tests. Use `npm run dev` for a development build in watch mode.

## Releases

Update the plugin version in `package.json` and `manifest.json`, and add its minimum Obsidian version to `versions.json`. Push a tag that exactly matches the plugin version, without a `v` prefix. GitHub Actions checks the version files, runs the tests, builds the plugin, attests the provenance of each release asset, and creates a draft release containing `main.js`, `manifest.json`, and `styles.css`. Review the draft and publish it when ready.

Versions with a prerelease suffix, such as `1.1.0-beta.1`, are marked as prereleases. Rerunning the workflow resumes an existing draft and replaces those three plugin assets while preserving its notes and other assets. It refuses to modify a published release.

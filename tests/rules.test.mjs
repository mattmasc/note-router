import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const out = join(tmpdir(), `note-router-rules-${process.pid}.mjs`);
await build({
	entryPoints: ['src/rules.ts'],
	outfile: out,
	bundle: true,
	platform: 'node',
	format: 'esm',
	logLevel: 'silent'
});
const {conditionIssues, decide, evaluate, prepareRules, validateRules, targetPath, resolveDestination} = await import(pathToFileURL(out));
const rule = (condition, extra = {}) => ({enabled: true, destination: 'Dest', conditions: [condition], ...extra});
const name = (value, operator = 'equals') => ({type: 'name', value, operator});
const note = (path, tags = [], frontmatter = {}) => ({path, tags, frontmatter});
const route = (input, rules) => decide(input, prepareRules(rules));
const diagnose = (input, rules) => evaluate(input, prepareRules(rules));
test('name equals and contains ignore case and strip only final markdown extension', () => {
	assert.equal(route(note('a/HELLO.MD'), [rule(name('hello'))]).kind, 'match');
	assert.equal(route(note('hello.md.md'), [rule(name('hello'))]).kind, 'none');
	assert.equal(route(note('Hello world.md'), [rule(name('LO WO', 'contains'))]).kind, 'match');
});
test('tags and scalar or list frontmatter values obey exact matching', () => {
	assert.equal(route(note('a.md', ['#Work/Sub']), [rule({type: 'tag', value: 'work/sub'})]).kind, 'match');
	assert.equal(route(note('a.md', ['#work/sub']), [rule({type: 'tag', value: 'work'})]).kind, 'none');
	for (const v of ['Ready', ['Other', 'Ready']]) assert.equal(route(note('a.md', [], {Status: v}), [rule({
		type: 'frontmatter',
		key: 'Status',
		value: 'Ready'
	})]).kind, 'match');
	assert.equal(route(note('a.md', [], {status: 'Ready'}), [rule({
		type: 'frontmatter',
		key: 'Status',
		value: 'Ready'
	})]).kind, 'none');
});
test('property existence distinguishes missing from null and false', () => {
	for (const value of [null, false, 0, '', []]) {
		assert.equal(route(note('a.md', [], {key: value}), [rule({
			type: 'frontmatter',
			key: 'key',
			operator: 'exists',
			value: ''
		})]).kind, 'match');
		assert.equal(route(note('a.md', [], {key: value}), [rule({
			type: 'frontmatter',
			key: 'key',
			operator: 'missing',
			value: ''
		})]).kind, 'none');
	}
	assert.equal(route(note('a.md'), [rule({
		type: 'frontmatter',
		key: 'key',
		operator: 'missing',
		value: ''
	})]).kind, 'match');
	assert.equal(route(note('a.md', null, null), [rule({
		type: 'frontmatter',
		key: 'key',
		operator: 'missing',
		value: ''
	})]).kind, 'defer');
});
test('typed properties compare without coercion, including list values', () => {
	const cases = [
		['false equals false', 'boolean', 'equals', 'false', false, true],
		['text false is not boolean false', 'boolean', 'equals', 'false', 'false', false],
		['number is greater', 'number', 'greater', '3', 4, true],
		['greater or equal includes equality', 'number', 'greaterOrEqual', '3', 3, true],
		['number is less', 'number', 'less', '3', 2, true],
		['less or equal includes equality', 'number', 'lessOrEqual', '3', 3, true],
		['unequal numbers do not match', 'number', 'equals', '2', 1, false],
		['text 3 is not number 3', 'number', 'equals', '3', '3', false],
		['an earlier date matches less than', 'date', 'less', '2026-03-01', '2026-02-28', true],
		['one date in the list satisfies the comparison', 'date', 'greaterOrEqual', '2026-03-01', ['2026-02-28', '2026-03-01'], true],
		['a Date object matches the equivalent date string', 'date', 'equals', '2026-02-28', new Date('2026-02-28T00:00:00Z'), true],
		['an impossible date does not match', 'date', 'equals', '2026-02-28', '2026-02-30', false]
	];
	for (const [label, valueType, operator, value, actual, matches] of cases) {
		const condition = {type: 'frontmatter', key: 'key', valueType, operator, value};
		assert.equal(route(note('a.md', [], {key: actual}), [rule(condition)]).kind, matches ? 'match' : 'none', label);
	}
});

test('rule preparation rejects invalid property operators, types and values', () => {
	const condition = {type: 'frontmatter', key: 'n', value: '2', operator: 'equals', valueType: 'number'};
	const operatorOrTypeError = /invalid property operator or type/;
	const valueError = /invalid property value/;
	const cases = [
		['ordered text comparison', {operator: 'greater', valueType: 'text', value: 'a'}, operatorOrTypeError],
		['unknown operator', {operator: 'bad'}, operatorOrTypeError],
		['array-valued equality operator', {operator: ['equals']}, operatorOrTypeError],
		['array-valued comparison operator', {operator: ['less']}, operatorOrTypeError],
		['null operator', {operator: null}, operatorOrTypeError],
		['array-valued property type', {valueType: ['number']}, operatorOrTypeError],
		['null property type', {valueType: null}, operatorOrTypeError],
		['unsupported boolean text', {valueType: 'boolean', value: 'yes'}, valueError],
		['non-finite number', {value: 'Infinity'}, valueError],
		['impossible date', {valueType: 'date', value: '2026-02-30'}, valueError]
	];
	for (const [label, changes, error] of cases) {
		assert.throws(() => prepareRules([rule({...condition, ...changes})]), error, label);
	}
});
test('priority and unavailable metadata', () => {
	const rules = [rule({type: 'tag', value: 'a'}), rule(name('n')), rule({type: 'frontmatter', key: 'k', value: 'v'})];
	assert.equal(route(note('n.md', null, null), rules).kind, 'defer');
	assert.equal(route(note('n.md', ['#a'], {k: 'v'}), rules).entry.index, 0);
	assert.equal(route(note('n.md', [], {k: 'v'}), rules).entry.index, 1);
	assert.equal(route(note('x.md', [], {k: 'v'}), rules).entry.index, 2);
});
test('scope includes descendants but not similarly named siblings', () => {
	const r = rule(name('x'), {sourceFolder: 'Inbox'});
	for (const path of ['Inbox/x.md', 'Inbox/sub/x.md']) assert.equal(route(note(path), [r]).kind, 'match');
	assert.equal(route(note('Inbox-old/x.md'), [r]).kind, 'none');
	assert.equal(route(note('x.md'), [rule(name('x'))]).kind, 'match');
});
test('validation rejects malformed models and paths', () => {
	assert.throws(() => validateRules([rule(name('x'), {destination: '../x'})]));
	assert.throws(() => validateRules([rule({type: 'name', operator: 'unknown', value: 'x'})]));
	assert.equal(targetPath('a/x.md', 'b'), 'b/x.md');
});
test('destination templates resolve properties and UTC date parts safely', () => {
	const now = new Date('2026-03-04T23:00:00Z');
	assert.deepEqual(resolveDestination('Clients/{{client}}/{{date:due:YYYY}}/{{date:due:MM}}/{{date:DD}}', {
		client: 'Acme',
		due: '2024-02-29'
	}, now), {path: 'Clients/Acme/2024/02/04'});
	for (const client of [undefined, null, [], {}, '', '../outside', 'a/b', 'a\\b']) assert.ok('error' in resolveDestination('Clients/{{client}}', {client}, now));
	assert.ok('error' in resolveDestination('Dates/{{date:due:YYYY}}', {due: '2025-02-29'}, now));
	for (const destination of ['{{client', '{{date:due:bad}}', '{{}}', '../{{client}}']) assert.throws(() => validateRules([rule(name('x'), {destination})]));
	assert.doesNotThrow(() => validateRules([rule(name('x'), {destination: 'Clients/{{client}}/{{date:YYYY}}'})]));
});

test('name regex matches the basename case-insensitively and rejects invalid patterns', () => {
	const r = rule(name('^project-[0-9]+$', 'regex'));
	assert.deepEqual(validateRules([r]), [{...r, matchMode: 'all'}]);
	assert.equal(route(note('Inbox/Project-42.md'), [r]).kind, 'match');
	assert.equal(route(note('Inbox/project-42.md.md'), [r]).kind, 'none');
	assert.equal(route(note('Inbox/other.md'), [r]).kind, 'none');
	assert.throws(() => validateRules([rule(name('[', 'regex'))]), /invalid regular expression/);
});
test('all conditions must match and metadata defers only possible winners', () => {
	const multi = {
		enabled: true,
		destination: 'Dest',
		conditions: [{type: 'tag', value: 'work'}, name('report'), {type: 'frontmatter', key: 'status', value: 'ready'}]
	};
	const fallback = rule(name('other'));
	assert.equal(route(note('report.md', ['#work'], {status: 'ready'}), [multi]).kind, 'match');
	assert.equal(route(note('report.md', ['#work'], {status: 'draft'}), [multi]).kind, 'none');
	assert.equal(route(note('report.md', null, null), [multi]).kind, 'defer');
	assert.equal(route(note('other.md', null, null), [multi, fallback]).entry.index, 1);
	assert.throws(() => validateRules([{...multi, conditions: []}]));
});
test('existing single condition rules are normalized', () => {
	const legacy = {enabled: true, destination: 'Dest', condition: name('report')};
	assert.deepEqual(validateRules([legacy]), [rule(legacy.condition, {matchMode: 'all'})]);
});
test('match any and match none respect scope, precedence and unavailable metadata', () => {
	const conditions = [name('report'), {type: 'tag', value: 'draft'}];
	const fallback = rule(name('other'));
	const [any, none] = validateRules(['any', 'none'].map(matchMode => rule(conditions[0], {
		matchMode, conditions, sourceFolder: 'Inbox'
	})));
	assert.equal(route(note('Inbox/report.md', null, null), [any]).entry.index, 0);
	assert.equal(route(note('Inbox/other.md', ['#draft']), [any, fallback]).entry.index, 0);
	assert.equal(route(note('Inbox/other.md'), [any, fallback]).entry.index, 1);
	assert.equal(route(note('Inbox/other.md', null, null), [any, fallback]).kind, 'defer');
	assert.equal(route(note('Inbox/report.md', null, null), [none]).kind, 'none');
	assert.equal(route(note('Inbox/other.md', null, null), [none, fallback]).kind, 'defer');
	assert.equal(route(note('Inbox/other.md'), [none, fallback]).entry.index, 0);
	assert.equal(route(note('Inbox/other.md', ['#draft']), [none, fallback]).entry.index, 1);
	assert.equal(route(note('Elsewhere/other.md'), [none]).kind, 'none');
	assert.throws(() => validateRules([rule(conditions[0], {matchMode: 'invalid'})]), /invalid match mode/);
});
test('diagnostics retain individual failures when a match-none rule wins', () => {
	const r = rule(name('report'), {matchMode: 'none'});
	const result = diagnose(note('other.md'), [r]);
	assert.deepEqual(result.diagnostics[0], {index: 0, status: 'matched', conditions: ['failed']});
});
test('diagnostics explain failed conditions, the winner and later rules', () => {
	const rules = [{
		...rule(name('other')),
		conditions: [name('other'), {type: 'tag', value: 'work'}]
	}, rule(name('report')), rule(name('report'))];
	const result = diagnose(note('report.md', ['#work']), rules);
	assert.equal(result.decision.index, 1);
	assert.deepEqual(result.diagnostics.map(d => d.status), ['failed', 'matched', 'not evaluated']);
	assert.deepEqual(result.diagnostics[0].conditions, ['failed', 'matched']);
});
test('diagnostics distinguish unavailable metadata and scope', () => {
	const result = diagnose(note('report.md', null, null), [rule(name('report'), {sourceFolder: 'Inbox'}), rule({
		type: 'tag',
		value: 'work'
	}), rule(name('report'))]);
	assert.deepEqual(result.diagnostics.map(d => d.status), ['outside scope', 'metadata unavailable', 'not evaluated']);
	assert.equal(result.decision.kind, 'defer');
});

test('prepared decisions agree with diagnostics for every match mode and metadata state', () => {
    const conditions = [
        name('report'),
        {type: 'tag', value: '#work'},
        {type: 'frontmatter', key: 'priority', operator: 'greater', valueType: 'number', value: '2'}
    ];
    for (const matchMode of ['all', 'any', 'none']) {
        for (const order of [conditions, conditions.slice().reverse()]) {
            const rules = [
                {...rule(name('report')), enabled: false},
                {...rule(name('report')), sourceFolder: 'Archive'},
                {...rule(order[0]), sourceFolder: 'Inbox', matchMode, conditions: order},
                rule(name('report', 'contains'))
            ];
            const prepared = prepareRules(rules);
            for (const filename of ['report', 'other']) {
                for (const tags of [null, [], ['#WORK']]) {
                    for (const priority of [1, 3]) {
                        const input = note(`Inbox/${filename}.md`, tags, {priority});
                        const actual = decide(input, prepared);
                        const expected = evaluate(input, prepared).decision;
                        assert.equal(actual.kind, expected.kind);
                        if (actual.kind === 'match') assert.equal(actual.entry.index, expected.index);
                    }
                }
            }
        }
    }
});

test('condition validation reports both property fields and accepts valueless operators', () => {
    const condition = {type: 'frontmatter', key: '', value: '2025-02-29', valueType: 'date'};
    assert.deepEqual(conditionIssues(condition).map(({field, message}) => [field, message]), [
        ['key', 'Enter a property key.'],
        ['value', 'Enter a valid date in YYYY-MM-DD format.']
    ]);
    assert.throws(() => validateRules([rule(condition)]), /invalid condition/);
    const existenceCheck = {...condition, key: 'due', operator: 'exists', value: ''};
    assert.deepEqual(conditionIssues(existenceCheck), []);
    assert.deepEqual(prepareRules([rule(existenceCheck)]).rules[0].conditions, [existenceCheck]);
});

test('bare date is a property placeholder alongside formatted date placeholders', () => {
    const now = new Date('2026-04-15T12:00:00Z');
    assert.deepEqual(resolveDestination('Journal/{{date}}/{{date:date:YYYY}}/{{date:MM}}', {date: '2025-01-02'}, now), {
        path: 'Journal/2025-01-02/2025/04'
    });
    assert.match(resolveDestination('Journal/{{date}}', {}, now).error, /missing property: date/);
    assert.match(resolveDestination('Journal/{{date}}', {date: '../bad'}, now).error, /Unsafe value for date/);
});

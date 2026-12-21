export type PropertyOperator = 'equals' | 'exists' | 'missing' | 'greater' | 'greaterOrEqual' | 'less' | 'lessOrEqual';
export type PropertyType = 'text' | 'boolean' | 'number' | 'date';
export type MatchMode = 'all' | 'any' | 'none';
export type Condition = { type: 'name'; operator: 'equals' | 'contains' | 'regex'; value: string } | {
    type: 'tag';
    value: string
} | { type: 'frontmatter'; key: string; value: string; operator?: PropertyOperator; valueType?: PropertyType };

export interface Rule {
    enabled: boolean;
    sourceFolder?: string;
    destination: string;
    matchMode?: MatchMode;
    conditions: Condition[]
}

export interface Note {
    path: string;
    tags: string[] | null;
    frontmatter: Record<string, unknown> | null
}

export type Decision = { kind: 'match'; index: number; rule: Rule } | { kind: 'defer' } | { kind: 'none' };
export type RuleDiagnostic = {
    index: number;
    status: 'disabled' | 'outside scope' | 'failed' | 'metadata unavailable' | 'matched' | 'not evaluated';
    conditions: Array<'matched' | 'failed' | 'metadata unavailable'>
};
const folder = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

function dateValue(value: unknown): number | null {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const time = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

type ConditionStatus = RuleDiagnostic['conditions'][number];
type ConditionTest = (note: NoteContext) => ConditionStatus;

class NoteContext {
    readonly parent: string;
    readonly filename: string;
    readonly lowercaseName: string;
    private tags?: Set<string>;

    constructor(readonly note: Note) {
        this.parent = folder(note.path);
        this.filename = note.path.slice(note.path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
        this.lowercaseName = this.filename.toLowerCase();
    }

    hasTag(tag: string): boolean {
        this.tags ??= new Set(this.note.tags!.map(normalizeTag));
        return this.tags.has(tag);
    }
}

function normalizeTag(tag: string): string {
    return tag.replace(/^#/, '').toLowerCase();
}

function compileCondition(c: Condition): ConditionTest {
    if (c.type === 'name') {
        if (c.operator === 'regex') {
            const pattern = new RegExp(c.value, 'i');
            return note => pattern.test(note.filename) ? 'matched' : 'failed';
        }
        const expected = c.value.toLowerCase();
        if (c.operator === 'equals') return note => note.lowercaseName === expected ? 'matched' : 'failed';
        return note => note.lowercaseName.includes(expected) ? 'matched' : 'failed';
    }

    if (c.type === 'tag') {
        const tag = normalizeTag(c.value);
        return note => note.note.tags === null ? 'metadata unavailable' : note.hasTag(tag) ? 'matched' : 'failed';
    }
    const matches = compileProperty(c);
    return note => note.note.tags === null ? 'metadata unavailable' : matches(note) ? 'matched' : 'failed';
}

function parsePropertyValue(value: string, type: PropertyType): string | boolean | number | null {
    switch (type) {
        case 'text': return value;
        case 'boolean': return value === 'true';
        case 'number': return Number(value);
        case 'date': return dateValue(value);
    }
}

function compileProperty(condition: Extract<Condition, { type: 'frontmatter' }>): (note: NoteContext) => boolean {
    const {key, operator = 'equals', valueType = 'text', value} = condition;
    const hasProperty = (frontmatter: Note['frontmatter']) =>
        frontmatter !== null && Object.prototype.hasOwnProperty.call(frontmatter, key);
    if (operator === 'exists') return ({note}) => hasProperty(note.frontmatter);
    if (operator === 'missing') return ({note}) => !hasProperty(note.frontmatter);

    const expected = parsePropertyValue(value, valueType);
    const match = (raw: unknown): boolean => {
        const actual = valueType === 'date' ? dateValue(raw) : raw;
        if (actual === null || expected === null || typeof actual !== typeof expected) return false;
        if (operator === 'equals') return actual === expected;
        if (typeof actual !== 'number' || typeof expected !== 'number' || !Number.isFinite(actual)) return false;
        switch (operator) {
            case 'greater': return actual > expected;
            case 'greaterOrEqual': return actual >= expected;
            case 'less': return actual < expected;
            case 'lessOrEqual': return actual <= expected;
        }
    };
    return ({note: {frontmatter}}) => {
        if (!hasProperty(frontmatter)) return false;
        const actual = frontmatter?.[key];
        return Array.isArray(actual) ? actual.some(match) : match(actual);
    };
}

export function validPath(path: unknown, root = false): path is string {
    return typeof path === 'string' && (root && path === '' || path.length > 0 && !path.startsWith('/') && !path.endsWith('/') && !path.includes('\\') && path.split('/').every(p => p !== '.' && p !== '..' && p.length > 0));
}

const placeholder = /\{\{([^{}]+)\}\}/g;

export function validDestination(template: unknown): template is string {
    if (typeof template !== 'string') return false;
    let valid = true;
    const sample = template.replace(placeholder, (_full, token: string) => {
        if (!/^(?:[^{}:/]+|date:(?:[^{}:/]+:)?(?:YYYY|MM|DD))$/.test(token) || token.trim() !== token) valid = false;
        return 'x';
    });
    return valid && !sample.includes('{{') && !sample.includes('}}') && validPath(sample, true);
}

type DestinationResult = {path: string} | {error: string};
type DestinationResolver = (frontmatter: Note['frontmatter'], now: Date) => DestinationResult;

function property(frontmatter: Note['frontmatter'], key: string): unknown {
    return frontmatter && Object.prototype.hasOwnProperty.call(frontmatter, key) ? frontmatter[key] : undefined;
}

function compileDestination(template: string): DestinationResolver {
    const parts: Array<string | DestinationResolver> = [];
    let offset = 0;
    for (const match of template.matchAll(placeholder)) {
        const token = match[1]!;
        parts.push(template.slice(offset, match.index), compilePlaceholder(token));
        offset = match.index + match[0].length;
    }
    if (!parts.length) {
        const result = {path: template};
        return () => result;
    }
    parts.push(template.slice(offset));
    return (frontmatter, now) => {
        let path = '', error: string | undefined;
        for (const part of parts) {
            if (typeof part === 'string') {
                path += part;
                continue;
            }
            const result = part(frontmatter, now);
            if ('error' in result) error = result.error;
            else path += result.path;
        }
        return error ? {error} : validPath(path, true) ? {path} : {error: 'Invalid resolved destination'};
    };
}

function compilePlaceholder(token: string): DestinationResolver {
    if (token.startsWith('date:')) {
        const parts = token.split(':');
        const format = parts[parts.length - 1]!, key = parts[1]!;
        const useToday = parts.length === 2;
        return (frontmatter, now) => {
            const time = dateValue(useToday ? now : property(frontmatter, key));
            if (time === null) return {error: `Invalid or missing date for ${token}`};
            const date = new Date(time);
            const value = format === 'YYYY' ? date.getUTCFullYear() : format === 'MM' ? date.getUTCMonth() + 1 : date.getUTCDate();
            return {path: String(value).padStart(format === 'YYYY' ? 4 : 2, '0')};
        };
    }
    return frontmatter => {
        const value = property(frontmatter, token);
        if (typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
            return {error: `Invalid or missing property: ${token}`};
        }
        const part = String(value);
        return !part.trim() || part === '.' || part === '..' || /[\\/:*?"<>|]/.test(part) || [...part].some(character => character.charCodeAt(0) < 32)
            ? {error: `Unsafe value for ${token}`} : {path: part};
    };
}

export function resolveDestination(template: string, frontmatter: Note['frontmatter'], now = new Date()): DestinationResult {
    return validDestination(template) ? compileDestination(template)(frontmatter, now) : {error: 'Invalid destination template'};
}

interface ConditionIssue {
    field: 'key' | 'value';
    message: string;
    ruleError: string;
}

export function propertyNeedsValue(operator: unknown): boolean {
    return operator !== 'exists' && operator !== 'missing';
}

export function propertyAllowsType(operator: unknown, valueType: unknown): boolean {
    return operator === 'equals' || !propertyNeedsValue(operator) || valueType === 'number' || valueType === 'date';
}

export function conditionIssues(input: unknown): ConditionIssue[] {
    const issues: ConditionIssue[] = [];
    const valueIssue = (message: string, ruleError: string) => {
        issues.push({field: 'value', message, ruleError});
    };
    if (!input || typeof input !== 'object') {
        valueIssue('Enter a value.', 'invalid condition fields');
        return issues;
    }

    const {type, value, operator, valueType, key} = input as Record<string, unknown>;
    const needsValue = type !== 'frontmatter' || propertyNeedsValue(operator);
    if (typeof value !== 'string' || (needsValue && !value.trim())) {
        valueIssue('Enter a value.', 'invalid condition fields');
    }
    switch (type) {
        case 'name':
            if (operator !== 'equals' && operator !== 'contains' && operator !== 'regex') {
                valueIssue('Choose a valid name match.', 'an invalid condition');
            } else if (operator === 'regex' && typeof value === 'string' && value.trim()) {
                try {
                    new RegExp(value, 'i');
                } catch {
                    valueIssue('Enter a valid regular expression.', 'an invalid regular expression');
                }
            }
            break;
        case 'tag':
            if (typeof value === 'string' && value.trim() && !value.replace(/^#/, '').trim()) {
                valueIssue('Enter a value.', 'an invalid condition');
            }
            break;
        case 'frontmatter': {
            if (typeof key !== 'string' || !key.trim()) {
                issues.push({field: 'key', message: 'Enter a property key.', ruleError: 'an invalid condition'});
            }
            const op = operator === undefined ? 'equals' : operator;
            const propertyType = valueType === undefined ? 'text' : valueType;
            const validOperator = typeof op === 'string' && ['equals', 'exists', 'missing', 'greater', 'greaterOrEqual', 'less', 'lessOrEqual'].includes(op);
            const validType = typeof propertyType === 'string' && ['text', 'boolean', 'number', 'date'].includes(propertyType);
            if (!validOperator || !validType || !propertyAllowsType(op, propertyType)) {
                valueIssue('Enter a valid value.', 'an invalid property operator or type');
            } else if (needsValue && typeof value === 'string' && value.trim()) {
                if (propertyType === 'boolean' && value !== 'true' && value !== 'false') {
                    valueIssue('Enter a valid value.', 'an invalid property value');
                } else if (propertyType === 'number' && !Number.isFinite(Number(value))) {
                    valueIssue('Enter a finite number.', 'an invalid property value');
                } else if (propertyType === 'date' && dateValue(value) === null) {
                    valueIssue('Enter a valid date in YYYY-MM-DD format.', 'an invalid property value');
                }
            }
            break;
        }
        default:
            valueIssue('Choose a valid condition type.', 'an invalid condition');
    }
    return issues;
}

export function validateRules(input: unknown): Rule[] {
    if (!Array.isArray(input)) throw new Error('rules must be an array');
    return input.map((value: unknown, index: number) => {
        const label = `Rule ${index + 1}`;
        if (!value || typeof value !== 'object') throw new Error(`${label} must be an object`);
        const {enabled, sourceFolder, destination, matchMode = 'all', condition, conditions = condition === undefined ? undefined : [condition]} = value as Record<string, unknown>;
        if (matchMode !== 'all' && matchMode !== 'any' && matchMode !== 'none') throw new Error(`${label} has an invalid match mode`);

        const validScope = sourceFolder === undefined || validPath(sourceFolder, true);
        if (typeof enabled !== 'boolean' || !validDestination(destination) || !validScope || !Array.isArray(conditions) || !conditions.length) {
            throw new Error(`${label} has invalid fields`);
        }
        for (const condition of conditions) {
            const [issue] = conditionIssues(condition);
            if (issue) throw new Error(`${label} has ${issue.ruleError}`);
        }
        return {
            enabled,
            destination,
            ...(sourceFolder !== undefined ? {sourceFolder} : {}),
            matchMode,
            conditions: conditions as Condition[]
        };
    });
}

interface RuleMatcher {
    mode: MatchMode;
    sourceFolder: string;
    scopePrefix: string;
    tests: ConditionTest[];
}

interface PreparedRule extends RuleMatcher {
    rule: Rule;
    index: number;
    fingerprint: string;
    resolve: DestinationResolver;
}

export interface PreparedRules {
    rules: Rule[];
    enabled: PreparedRule[];
}

function compileMatcher(rule: Rule): RuleMatcher {
    const sourceFolder = rule.sourceFolder ?? '';
    return {sourceFolder, scopePrefix: sourceFolder + '/', mode: rule.matchMode ?? 'all', tests: rule.conditions.map(compileCondition)};
}

export function prepareRules(input: unknown): PreparedRules {
    const rules = validateRules(input);
    const enabled = rules.flatMap((rule, index): PreparedRule[] => rule.enabled ? [{
        ...compileMatcher(rule), rule, index, fingerprint: JSON.stringify(rule), resolve: compileDestination(rule.destination)
    }] : []);
    return {rules, enabled};
}

function inScope(parent: string, matcher: RuleMatcher): boolean {
    return !matcher.sourceFolder || parent === matcher.sourceFolder || parent.startsWith(matcher.scopePrefix);
}

function matchStatus(note: NoteContext, matcher: RuleMatcher, conditions?: ConditionStatus[]): ConditionStatus {
    const decisive = matcher.mode === 'all' ? 'failed' : 'matched';
    let hasDecisive = false, hasUnknown = false;
    for (const test of matcher.tests) {
        const status = test(note);
        conditions?.push(status);
        if (status === decisive) {
            hasDecisive = true;
            if (!conditions) break;
        }
        if (status === 'metadata unavailable') hasUnknown = true;
    }
    if (hasDecisive) return matcher.mode === 'any' ? 'matched' : 'failed';
    if (hasUnknown) return 'metadata unavailable';
    return matcher.mode === 'any' ? 'failed' : 'matched';
}

export function evaluate(note: Note, prepared: PreparedRules): { decision: Decision; diagnostics: RuleDiagnostic[] } {
    const context = new NoteContext(note);
    const diagnostics: RuleDiagnostic[] = [];
    let decision: Decision = {kind: 'none'};
    let enabledIndex = 0;
    for (const [index, rule] of prepared.rules.entries()) {
        const conditions: ConditionStatus[] = [];
        let status: RuleDiagnostic['status'];
        if (decision.kind !== 'none') {
            status = 'not evaluated';
        } else if (!rule.enabled) {
            status = 'disabled';
        } else {
            const matcher = prepared.enabled[enabledIndex++]!;
            status = inScope(context.parent, matcher) ? matchStatus(context, matcher, conditions) : 'outside scope';
            if (status === 'matched') decision = {kind: 'match', index, rule};
            else if (status === 'metadata unavailable') decision = {kind: 'defer'};
        }
        diagnostics.push({index, status, conditions});
    }
    return {decision, diagnostics};
}

export function decide(note: Note, rules: PreparedRules): {kind: 'match'; entry: PreparedRule} | {kind: 'defer' | 'none'} {
    if (!rules.enabled.length) return {kind: 'none'};
    const context = new NoteContext(note);
    for (const entry of rules.enabled) {
        if (!inScope(context.parent, entry)) continue;
        const status = matchStatus(context, entry);
        if (status === 'matched') return {kind: 'match', entry};
        if (status === 'metadata unavailable') return {kind: 'defer'};
    }
    return {kind: 'none'};
}

export function targetPath(path: string, destination: string): string {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return destination ? destination + '/' + name : name;
}

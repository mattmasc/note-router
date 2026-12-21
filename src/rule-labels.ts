import type {Condition, MatchMode, PropertyOperator} from './rules';

export const matchModeLabels = {
	all: 'Match all',
	any: 'Match any',
	none: 'Match none'
} satisfies Record<MatchMode, string>;
export function describeCondition(condition: Condition): string {
	const quote = (value: string) => JSON.stringify(value);
	if (condition.type === 'name') return `Name ${condition.operator === 'regex' ? 'matches regex' : condition.operator} ${quote(condition.value)}`;
	if (condition.type === 'tag') return `Tag ${quote('#' + condition.value.replace(/^#/, ''))}`;
	const op = condition.operator ?? 'equals';
	const label: Record<PropertyOperator, string> = {
		equals: 'equals',
		exists: 'exists',
		missing: 'is missing',
		greater: 'is greater than',
		greaterOrEqual: 'is greater than or equal to',
		less: 'is less than',
		lessOrEqual: 'is less than or equal to'
	};
	const property = `Property ${quote(condition.key)} ${label[op]}`;
	if (op === 'exists' || op === 'missing') return property;
	return `${property} ${quote(condition.value)} (${condition.valueType ?? 'text'})`;
}

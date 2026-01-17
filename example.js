import {readFile} from 'node:fs/promises';
import {
	parseAbnf, planGoal, generateRegexFromPlan, generateCodeFromPlan,
} from './index.js';

const src = await readFile('sample.abnf', 'utf8');

const parsed = parseAbnf(src);

const goal = 'addr-spec';
const plan = planGoal(parsed, goal);

console.log(plan);

const regex = generateRegexFromPlan(plan, goal);

console.log(regex);

const code = generateCodeFromPlan(plan);

console.log(code);

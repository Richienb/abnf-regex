// https://github.com/ldthomas/apg-js/blob/d8767b81609bd8357365b8238f63123376fe9f0f/src/apg/apg.js
// https://github.com/ldthomas/apg-js/blob/d8767b81609bd8357365b8238f63123376fe9f0f/src/apg-api/parser.js
import {readFile} from 'node:fs/promises';
import apg from 'apg-js';
import regexpTree from 'regexp-tree';
import {generate as generateJS} from '@babel/generator';

const ApiCtor = apg.apgApi;

function parseAbnf(abnf) {
    const isStrict = false;

    const api = new ApiCtor(abnf);

    api.scan(isStrict);
    if (api.errors.length > 0) {
        throw new Error(`Invalid input grammar`);
    }

    /* parse the grammar - the syntax phase */
    api.parse(isStrict, false);
    if (api.errors.length > 0) {
        throw new Error(`Grammar has syntax errors`);
    }

    /* translate the AST - the semantic phase */
    api.translate();
    if (api.errors.length > 0) {
        throw new Error(`Grammar has semantic errors`);
    }

    /* attribute generation */
    const errorCount = api.attributes();
    if (errorCount > 0) {
        console.log('GRAMMAR ATTRIBUTE ERRORS');
        console.log(api.displayAttributeErrors());
        console.log();
        throw new Error(`Grammar has attribute errors`);
    }

    // There is no way to access attributes, except by displaying them (https://github.com/ldthomas/apg-js/issues/19)
    const attributes = new Map(api.displayAttributes().split('\n').slice(4, -1).map(line => {
        const [sequence, ruleIndex, thisAttributes, type, groupNumber, ruleName] = line.split(":")

        const [left, nested, right, cyclic, finite, empty] = thisAttributes.split(' ').map(attribute => attribute === 't');

        return [ruleName, {
            sequence: Number(sequence),
            ruleIndex: Number(ruleIndex),
            left,
            nested,
            right,
            cyclic,
            finite,
            empty,
            type: type.trim(),
            groupNumber: Number(groupNumber),
        }]
    }))

    // console.log(api.displayRuleDependencies())

    // Check for cyclic dependencies/rules
    // TODO: Only throw if relevant to the goal rule
    for (const [ruleName, {cyclic}] of attributes) {
        if (cyclic) {
            throw new Error(`Grammar has cyclic rule: ${ruleName}`);
        }
    }

    return api.toObject().rules;
}

// https://github.com/ldthomas/apg-js/blob/89b217377c10dfa73838387ebd11d69d347a8961/src/apg-lib/identifiers.js
const ids = apg.apgLib.ids;

function toRegexString(code) {
    return `\\x${code.toString(16).padStart(2, '0')}`;
}

const optimizeRegex = string => regexpTree.optimize(new RegExp(string)).getSource();

function planGoal(rules, goal) {
    const rule_index = rules.findIndex(({name}) => name === goal)

    if (rule_index === -1) {
        throw new Error(`Goal rule not found: ${goal}`);
    }

    const ruleMap = new Map();

    function generateOpAtRule(rule_index, op_index) {
        const rule = rules[rule_index];
        const op = rule.opcodes[op_index];

        const generateOp = op_index => generateOpAtRule(rule_index, op_index);

        const encaseGroup = inside => ({
            type: 'group',
            child: inside
        })

        switch (op.type) {
            // Alternation
            case ids.ALT:
                const base = {
                    type: 'alternation',
                    child: op.children.map(child_index => generateOp(child_index))
                };

                return rule.name === goal ? base : encaseGroup(base);

            // Concatenation
            case ids.CAT:
                const base_ = {
                    type: 'concatenation',
                    child: op.children.map(child_index => generateOp(child_index))
                }

                return rule.name === goal ? base_ : encaseGroup(base_);

            // Repetition
            case ids.REP:
                return {
                    type: 'repetition',
                    child: generateOp(op_index + 1),
                    min: op.min,
                    max: op.max,
                }

            // Rule Name Reference
            case ids.RNM:
                const {name} = rules[op.index]

                if (!ruleMap.has(name)) {
                    ruleMap.set(name, generateOpAtRule(op.index, 0));
                }

                return {
                    type: 'reference',
                    child: name,
                }

            // Terminal Range
            case ids.TRG:
                return {
                    type: 'range',
                    min: op.min,
                    max: op.max,
                };

            // Terminal Binary String, Case-Sensitive
            case ids.TBS:
                return {
                    type: 'string',
                    child: op.string,
                }

            // Terminal Literal String, Case-Insensitive
            case ids.TLS:
                return {
                    type: 'string-insensitive',
                    child: op.string,
                }
        }

        throw new Error(`Unsupported opcode type: ${op.type} at rule "${rule.name}"`);
    }

    ruleMap.set(goal, generateOpAtRule(rule_index, 0));

    return ruleMap;
}

function generateRegexFromPlan(plan, goal) {
    const encaseGroup = inside => `(?:${inside})`;

    const ruleCache = new Map();

    function generateRule(name) {
        if (ruleCache.has(name)) {
            return ruleCache.get(name);
        }

        const op = plan.get(name);
        const generated = generateOp(op);

        // console.log(generated)

        ruleCache.set(name, generated);

        return generated;
    }

    function generateOp(op) {
        switch (op.type) {
            // Group
            case 'group':
                return `(?:${generateOp(op.child)})`

            // Alternation
            case 'alternation':
                return encaseGroup(optimizeRegex(op.child.map(child => generateOp(child)).join("|")));

            // Concatenation
            case 'concatenation':
                return encaseGroup(optimizeRegex(op.child.map(child => generateOp(child)).join("")));

            // Repetition
            case 'repetition':
                const inside = generateOp(op.child);

                // Remove when optimization is added (https://github.com/DmitrySoshnikov/regexp-tree/pull/269)
                if (op.min === 0 && op.max === 1) {
                    return `${inside}?`;
                }

                return optimizeRegex(`${inside}{${op.min},${op.max === Infinity ? '' : op.max}}`);

            // Rule Name Reference
            case 'reference':
                return encaseGroup(optimizeRegex(generateRule(op.child)));

            // Terminal Range
            case 'range':
                const min = toRegexString(op.min);
                const max = toRegexString(op.max);

                return optimizeRegex(`[${min}-${max}]`);

            // Terminal Binary String, Case-Sensitive
            case 'string':
                return optimizeRegex(op.child.map(char => toRegexString(char)).join(""));

            // Terminal Literal String, Case-Insensitive
            case 'string-insensitive':
                return optimizeRegex(op.child.map(char => {
                    // Is letter in the alphabet?
                    if (char >= 65 && char <= 90) {
                        let uppercase, lowercase;

                        // If uppercase, get lowercase
                        if (char >= 65 && char <= 90) {
                            uppercase = String.fromCharCode(char);
                            lowercase = String.fromCharCode(char + 32);
                        } else {
                            // If lowercase, get uppercase
                            lowercase = String.fromCharCode(char);
                            uppercase = String.fromCharCode(char - 32);
                        }

                        return `[${lowercase}${uppercase}]`;
                    }

                    return toRegexString(char);
                }).join(""));
        }

        throw new Error(`Unsupported opcode type: ${op.type}`);
    }

    return generateRule(goal);
}

function optimizeRegexParts(parts) {
    const placeholder = '(?:__ABNF_REGEX_PLACEHOLDER__)';

    const joined = parts.join(placeholder);

    const optimized = optimizeRegex(joined);

    return optimized.split(placeholder);
}

// TODO: Add optimization
// Assumes goal variable is the last one
function generateCodeFromPlan(plan) {
    const body = [];

    // TODO: Check for duplicates, and strictly validate name (https://stackoverflow.com/a/9337047/8384910)
    function composeJSName(name) {
        // Convert to camel case by removing dashes, and making the first letter of each subsequent part uppercase
        const parts = name.split('-');

        return parts[0] + parts.slice(1).map(part => part[0].toUpperCase() + part.slice(1)).join('');
    }

    const jsNameMap = new Map((() => {
        const result = [];

        for (const name of plan.keys()) {
            result.push([name, composeJSName(name)]);
        }

        return result;
    })())

    // All references in the plan are resolved earlier than they are used
    for (const [name, op] of plan) {
        let shouldUseStringRaw = false;
        let shouldUseTemplateLiteral = false;

        function generateOp(op, state) {
            switch (op.type) {
                // Group
                case 'group':
                    state.currentPart += '(?:';

                    generateOp(op.child, state);

                    state.currentPart += ')';

                    break;

                // Alternation
                case 'alternation':
                    state.currentPart += '(?:';

                    generateOp(op.child[0], state);

                    for (const node of op.child.slice(1)) {
                        state.currentPart += '|';
                        generateOp(node, state);
                    }

                    state.currentPart += ')';

                    break;

                // Concatenation
                case 'concatenation':
                    state.currentPart += '(?:';

                    for (const child of op.child) {
                        generateOp(child, state);
                    }

                    state.currentPart += ')';

                    break;

                // Repetition
                case 'repetition':
                    generateOp(op.child, state);

                    // Remove when optimization is added (https://github.com/DmitrySoshnikov/regexp-tree/pull/269)
                    if (op.min === 0 && op.max === 1) {
                        state.currentPart += '?';
                    } else {
                        state.currentPart += `{${op.min},${op.max === Infinity ? '' : op.max}}`;
                    }

                    break;

                // Rule Name Reference
                case 'reference':
                    shouldUseTemplateLiteral = true;

                    state.currentPart += '(?:'

                    state.parts.push(state.currentPart);
                    state.currentPart = '';

                    state.refs.push(op.child);

                    state.currentPart += ')';

                    break;

                // Terminal Range
                case 'range':
                    const min = toRegexString(op.min);
                    const max = toRegexString(op.max);

                    shouldUseStringRaw = true;

                    state.currentPart += `[${min}-${max}]`;

                    break;

                // Terminal Binary String, Case-Sensitive
                case 'string':
                    shouldUseStringRaw = true;

                    state.currentPart += op.child.map(char => toRegexString(char)).join("");

                    break;

                // Terminal Literal String, Case-Insensitive
                case 'string-insensitive':
                    shouldUseTemplateLiteral = true;

                    state.currentPart += op.child.map(char => {
                        // Is letter in the alphabet?
                        if (char >= 65 && char <= 90) {
                            let uppercase, lowercase;

                            // If uppercase, get lowercase
                            if (char >= 65 && char <= 90) {
                                uppercase = String.fromCharCode(char);
                                lowercase = String.fromCharCode(char + 32);
                            } else {
                                // If lowercase, get uppercase
                                lowercase = String.fromCharCode(char);
                                uppercase = String.fromCharCode(char - 32);
                            }

                            return `${lowercase}${uppercase}`;
                        }

                        return toRegexString(char);
                    }).join("");
            }
        }

        const state = {
            parts: [],
            currentPart: '',
            refs: [],
        }

        generateOp(op, state);

        if (state.currentPart.length > 0) {
            state.parts.push(state.currentPart);
        }

        state.parts = optimizeRegexParts(state.parts);

        const content = {
            type: 'VariableDeclaration',
            kind: 'const',
            declarations: [
                {
                    type: 'VariableDeclarator',
                    id: {
                        type: 'Identifier',
                        name: jsNameMap.get(name),
                    },
                    init: (() => {
                        if (shouldUseStringRaw) {
                            return {
                                type: 'TaggedTemplateExpression',
                                tag: {
                                    type: 'MemberExpression',
                                    object: {
                                        type: 'Identifier',
                                        name: 'String',
                                    },
                                    property: {
                                        type: 'Identifier',
                                        name: 'raw',
                                    },
                                    computed: false,
                                    optional: false,
                                },
                                quasi: {
                                    type: 'TemplateLiteral',
                                    expressions: state.refs.map(ref => ({
                                        type: 'Identifier',
                                        name: jsNameMap.get(ref)
                                    })),
                                    quasis: state.parts.map(part => ({
                                        type: 'TemplateElement',
                                        value: {
                                            raw: part.replaceAll('`', '\\`'),
                                        }
                                    }))
                                }
                            };
                        }

                        if (shouldUseTemplateLiteral) {
                            return {
                                type: 'TemplateLiteral',
                                expressions: state.refs.map(ref => ({
                                    type: 'Identifier',
                                    name: jsNameMap.get(ref)
                                })),
                                quasis: state.parts.map(part => ({
                                    type: 'TemplateElement',
                                    value: {
                                        raw: part.replaceAll('`', '\\`'),
                                    }
                                }))
                            }
                        }

                        return {
                            type: 'Literal',
                            raw: `"${state.parts.map(part => part.replaceAll('"', '\\"')).join('')}"`,
                        }
                    })()
                }
            ]
        }

        body.push(content);
    }

    return generateJS({
        type: 'File',
        program: {
            type: 'Program',
            body,
        }
    }).code
}

function generateGoal(rules, goal) {
    const rule_index = rules.findIndex(({name}) => name === goal)

    if (rule_index === -1) {
        throw new Error(`Goal rule not found: ${goal}`);
    }

    const ruleCache = new Map();

    const generateRuleAtIndex = rule_index => {
        const {name} = rules[rule_index]

        if (ruleCache.has(name)) {
            return ruleCache.get(name);
        }

        const rule = generateOpAtRule(rule_index, 0);

        ruleCache.set(name, rule);

        return rule;
    };

    function generateOpAtRule(rule_index, op_index) {
        const rule = rules[rule_index];
        const op = rule.opcodes[op_index];

        const generateOp = op_index => generateOpAtRule(rule_index, op_index);

        const encaseGroup = inside => `(?:${inside})`;

        // function generateInside() {
        switch (op.type) {
            // Alternation
            case ids.ALT:
                return encaseGroup(optimizeRegex(op.child.map(child_index => generateOp(child_index)).join("|")));

            // Concatenation
            case ids.CAT:
                return encaseGroup(optimizeRegex(op.child.map(child_index => generateOp(child_index)).join("")));

            // Repetition
            case ids.REP:
                const inside = generateOp(op_index + 1);

                // Compile-time optimizations
                // https://github.com/DmitrySoshnikov/regexp-tree/pull/269
                if (op.min === 0 && op.max === 1) {
                    return `${inside}?`;
                }

                return optimizeRegex(`${inside}{${op.min},${op.max === Infinity ? '' : op.max}}`);

            // Rule Name Reference
            case ids.RNM:
                // generateRuleAtIndex(op.index)
                // return `\${${rules[op.index].name}}`
                return encaseGroup(optimizeRegex(generateRuleAtIndex(op.index)));

            // Terminal Range
            case ids.TRG:
                const min = toRegexString(op.min);
                const max = toRegexString(op.max);

                return optimizeRegex(`[${min}-${max}]`)

            // Terminal Binary String, Case-Sensitive
            case ids.TBS:
                return optimizeRegex(op.string.map(char => toRegexString(char)).join(""));

            // Terminal Literal String, Case-Insensitive
            case ids.TLS:
                return optimizeRegex(op.string.map(char => {
                    // Is letter in the alphabet?
                    if (char >= 65 && char <= 90) {
                        let uppercase, lowercase;

                        // If uppercase, get lowercase
                        if (char >= 65 && char <= 90) {
                            uppercase = String.fromCharCode(char);
                            lowercase = String.fromCharCode(char + 32);
                        } else {
                            // If lowercase, get uppercase
                            lowercase = String.fromCharCode(char);
                            uppercase = String.fromCharCode(char - 32);
                        }

                        return `[${lowercase}${uppercase}]`;
                    }

                    return toRegexString(char);
                }).join(""));
        }

        throw new Error(`Unsupported opcode type: ${op.type} at rule "${rule.name}"`);
    }

    const result = generateRuleAtIndex(rule_index)

    // console.log(ruleCache)

    return result;
}

// const src = await readFile('sample.abnf', 'utf8');
//
// const parsed = parseAbnf(src);
//
// const goal = 'addr-spec';
// const plan = planGoal(parsed, goal);
//
// const regex = generateRegexFromPlan(plan, goal);

// console.log(regex)

// console.log(generateCodeFromPlan(plan))

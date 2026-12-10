

import { parse, type LangId, type SyntaxNode } from './languages.js'
import type { FileAnalysis, Symbols, TypeDef, TypeKind, RawCall, ImportBinding, ReExportBinding } from './types.js'

const JS_LIKE = new Set<LangId>(['typescript', 'tsx', 'javascript'])


const FUNCTION_TYPES: Record<LangId, string[]> = {
    typescript: ['function_declaration', 'generator_function_declaration', 'method_definition'],
    tsx: ['function_declaration', 'generator_function_declaration', 'method_definition'],
    javascript: ['function_declaration', 'generator_function_declaration', 'method_definition'],
    python: ['function_definition'],
    go: ['function_declaration', 'method_declaration'],
    rust: ['function_item', 'function_signature_item'],
    java: ['method_declaration', 'constructor_declaration'],
    c: ['function_definition'],
    cpp: ['function_definition'],
    ruby: ['method', 'singleton_method'],
}



const CONTAINER_TYPES: Record<LangId, Record<string, TypeKind | null>> = {
    typescript: { class_declaration: 'class', abstract_class_declaration: 'class' },
    tsx: { class_declaration: 'class', abstract_class_declaration: 'class' },
    javascript: { class_declaration: 'class' },
    python: { class_definition: 'class' },
    go: {},
    rust: { impl_item: null, trait_item: 'trait' },
    java: { class_declaration: 'class', interface_declaration: 'interface', enum_declaration: 'enum', record_declaration: 'class' },
    c: {},
    cpp: { class_specifier: 'class', struct_specifier: 'struct' },
    ruby: { class: 'class', module: 'class' },
}


const TYPE_TYPES: Record<LangId, Record<string, TypeKind>> = {
    typescript: { interface_declaration: 'interface', type_alias_declaration: 'type', enum_declaration: 'enum' },
    tsx: { interface_declaration: 'interface', type_alias_declaration: 'type', enum_declaration: 'enum' },
    javascript: {},
    python: {},
    go: { type_spec: 'type' },
    rust: { struct_item: 'struct', enum_item: 'enum', type_item: 'type', union_item: 'struct' },
    java: {},
    c: { struct_specifier: 'struct', enum_specifier: 'enum', union_specifier: 'struct' },
    cpp: { enum_specifier: 'enum', union_specifier: 'struct' },
    ruby: {},
}

const CALL_TYPES = new Set(['call_expression', 'call', 'method_invocation'])

const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function'])
const IDENTIFIERS = new Set(['identifier', 'property_identifier', 'field_identifier', 'type_identifier', 'constant',
    'package_identifier', 'shorthand_property_identifier', 'private_property_identifier'])

const MEMBER_TYPES = new Set(['property_signature', 'method_signature', 'public_field_definition', 'field_definition',
    'field_declaration', 'method_spec', 'method_elem', 'enum_variant', 'enum_assignment', 'enumerator',
    'enum_constant', 'abstract_method_signature', 'index_signature'])
const MAX_SIGNATURE_CHARS = 300
const MAX_MEMBERS = 40

const unquote = (s: string) => s.replace(/^[`'"<]|[`'">]$/g, '')
const oneLine = (s: string) => {
    const flat = s.trim().replace(/\s+/g, ' ')
    return flat.length > MAX_SIGNATURE_CHARS ? `${flat.slice(0, MAX_SIGNATURE_CHARS)}…` : flat
}


function declaratorName(node: SyntaxNode): string | undefined {
    let d: SyntaxNode | null = node.childForFieldName('declarator')
    for (let i = 0; d && i < 6; i++) {
        if (IDENTIFIERS.has(d.type) || d.type === 'destructor_name' || d.type === 'operator_name') return d.text
        if (d.type === 'qualified_identifier') return d.childForFieldName('name')?.text
        d = d.childForFieldName('declarator') ?? d.namedChildren.find((c) => IDENTIFIERS.has(c.type)) ?? null
    }
    return undefined
}

const nameOf = (node: SyntaxNode) => node.childForFieldName('name')?.text ?? declaratorName(node)


function receiverName(obj: SyntaxNode | null): string | undefined {
    if (!obj) return undefined
    if (obj.type === 'this' || obj.type === 'self' || obj.text === 'self' || obj.text === 'this') return 'this'
    return IDENTIFIERS.has(obj.type) ? obj.text : undefined
}


function calleeOf(call: SyntaxNode, lang: LangId): { objectName?: string, calleeName: string } | undefined {

    if (call.type === 'method_invocation' || (lang === 'ruby' && call.type === 'call')) {
        const name = call.childForFieldName('name') ?? call.childForFieldName('method')
        const obj = call.childForFieldName('object') ?? call.childForFieldName('receiver')
        if (!name) return undefined
        if (!obj) return { calleeName: name.text }
        const objectName = receiverName(obj)
        return objectName ? { objectName, calleeName: name.text } : undefined
    }
    const fn = call.childForFieldName('function')
    if (!fn) return undefined
    if (IDENTIFIERS.has(fn.type)) return { calleeName: fn.text }


    const obj = fn.childForFieldName('object') ?? fn.childForFieldName('operand') ?? fn.childForFieldName('value')
        ?? fn.childForFieldName('argument') ?? fn.childForFieldName('path') ?? fn.childForFieldName('scope')
    const prop = fn.childForFieldName('property') ?? fn.childForFieldName('field') ?? fn.childForFieldName('attribute')
        ?? fn.childForFieldName('name')
    if (!prop || !IDENTIFIERS.has(prop.type)) return undefined
    const objectName = receiverName(obj)
    return objectName ? { objectName, calleeName: prop.text } : undefined
}


const baseTypeName = (text: string) => text.replace(/<.*$/s, '').replace(/^[&*\s]+|\s+$/g, '').split(/::|\./).at(-1) ?? text


export function analyseFile(filePath: string, code: string, lang: LangId): FileAnalysis {
    const tree = parse(lang, code)
    try {
        return analyse(filePath, code, lang, tree.rootNode)
    } finally {
        tree.delete()
    }
}

function analyse(filePath: string, code: string, lang: LangId, root: SyntaxNode): FileAnalysis {
    const symbols = new Map<string, Symbols>()
    const typeMap = new Map<string, TypeDef>()
    const exportsMap = new Map<string, string>()
    const reExports = new Map<string, ReExportBinding>()
    const wildcardReExports: string[] = []
    const importsMap = new Map<string, ImportBinding>()
    const wildcardImports: string[] = []
    const rawCalls: RawCall[] = []
    const receiverVars = new Map<string, string>()
    const outlines: string[] = [`${filePath} (${code.split('\n').length} lines)`]
    const isJs = JS_LIKE.has(lang)
    const functionTypes = new Set(FUNCTION_TYPES[lang])
    const containerTypes = CONTAINER_TYPES[lang]
    const typeTypes = TYPE_TYPES[lang]


    const exportStatementOf = (node: SyntaxNode): SyntaxNode | undefined => {
        let p = node.parent
        if (p && (p.type === 'lexical_declaration' || p.type === 'variable_declaration')) p = p.parent
        return p?.type === 'export_statement' ? p : undefined
    }
    const isDefaultExport = (exp: SyntaxNode | undefined) => !!exp?.children.some((c) => c.type === 'default')
    const indent = (depth: number) => '  '.repeat(depth + 1)




    function registerFunction(name: string, scope: string | null, fullNode: SyntaxNode, fnNode: SyntaxNode, depth: number, exp?: SyntaxNode): string {
        const key = scope ? `${scope}$${name}` : name
        const startLine = fullNode.startPosition.row + 1
        const endLine = fullNode.endPosition.row + 1
        const body = fnNode.childForFieldName('body')

        const signature = oneLine(body
            ? code.slice(fullNode.startIndex, body.startIndex)
            : code.slice(fullNode.startIndex, fullNode.endIndex).split('\n')[0]!)
        const id = `${filePath}:${key}`
        if (!symbols.has(key)) {
            symbols.set(key, { id, filePath, name: key, signature, startOffset: fullNode.startIndex, endOffset: fullNode.endIndex, startLine, endLine })
            outlines.push(`${indent(depth)}${signature} (${startLine}-${endLine})`)
        }
        if (exp && !scope) {
            exportsMap.set(name, key)
            if (isDefaultExport(exp)) exportsMap.set('default', key)
        }
        return id
    }

    function members(node: SyntaxNode): string {
        const found: string[] = []
        const visit = (n: SyntaxNode, level: number) => {
            for (const child of n.namedChildren) {
                if (MEMBER_TYPES.has(child.type) || (child.type === 'property_identifier' && n.type === 'enum_body')) {
                    const name = child.type === 'property_identifier' ? child.text : (nameOf(child) ?? child.childForFieldName('declarator')?.text)
                    if (name) found.push(name)
                } else if (level < 3 && !functionTypes.has(child.type)) {
                    visit(child, level + 1)
                }
            }
        }
        visit(node, 0)
        if (!found.length) return ''
        const shown = found.slice(0, MAX_MEMBERS)
        return ` { ${shown.join(', ')}${found.length > shown.length ? `, …+${found.length - shown.length}` : ''} }`
    }

    function registerType(name: string, kind: TypeKind, node: SyntaxNode, signatureNode: SyntaxNode, isContainer: boolean, depth: number, exp?: SyntaxNode) {
        if (typeMap.has(name)) return
        const startLine = node.startPosition.row + 1
        const endLine = node.endPosition.row + 1
        const body = signatureNode.childForFieldName('body')
        const header = isContainer && body
            ? oneLine(code.slice(node.startIndex, body.startIndex))
            : `${kind} ${name}`
        const line = `${header}${members(signatureNode)}`
        outlines.push(`${indent(depth)}${line} (${startLine}-${endLine})`)
        typeMap.set(name, {
            id: `${filePath}:${name}`,
            kind,
            signature: `${line} (${startLine}-${endLine})`,
            startLine,
            endLine,
            startOffset: node.startIndex,
            endOffset: node.endIndex,
        })
        if (exp && depth === 0) {
            exportsMap.set(name, name)
            if (isDefaultExport(exp)) exportsMap.set('default', name)
        }
    }



    const bind = (local: string, sourcePath: string, importedName: string, isNamespace: boolean) => {
        if (local) importsMap.set(local, { sourcePath, importedName, isNamespace })
    }

    function handleJsImport(node: SyntaxNode) {
        const source = node.childForFieldName('source')
        if (!source) return
        const sourcePath = unquote(source.text)
        const clause = node.namedChildren.find((c) => c.type === 'import_clause')
        for (const part of clause?.namedChildren ?? []) {
            if (part.type === 'identifier') bind(part.text, sourcePath, 'default', false)
            else if (part.type === 'namespace_import') bind(part.namedChildren[0]?.text ?? '', sourcePath, '*', true)
            else if (part.type === 'named_imports') {
                for (const spec of part.namedChildren) {
                    if (spec.type !== 'import_specifier') continue
                    const name = spec.childForFieldName('name')?.text ?? ''
                    bind(spec.childForFieldName('alias')?.text ?? name, sourcePath, name, false)
                }
            }
        }
    }


    function handleJsExport(node: SyntaxNode) {
        const source = node.childForFieldName('source')
        const clause = node.namedChildren.find((c) => c.type === 'export_clause')
        if (source) {
            const sourcePath = unquote(source.text)
            if (!clause) {
                const ns = node.namedChildren.find((c) => c.type === 'namespace_export')
                if (!ns) wildcardReExports.push(sourcePath)
                return
            }
            for (const spec of clause.namedChildren) {
                const name = spec.childForFieldName('name')?.text
                if (name) reExports.set(spec.childForFieldName('alias')?.text ?? name, { sourcePath, importedName: name })
            }
            return
        }
        if (clause) {
            for (const spec of clause.namedChildren) {
                const name = spec.childForFieldName('name')?.text
                if (name) exportsMap.set(spec.childForFieldName('alias')?.text ?? name, name)
            }
        }
        const value = node.childForFieldName('value')
        if (value && isDefaultExport(node) && IDENTIFIERS.has(value.type)) exportsMap.set('default', value.text)
    }


    function handleRequire(declarator: SyntaxNode): boolean {
        const value = declarator.childForFieldName('value')
        if (value?.type !== 'call_expression' || value.childForFieldName('function')?.text !== 'require') return false
        const arg = value.childForFieldName('arguments')?.namedChildren[0]
        if (arg?.type !== 'string') return false
        const sourcePath = unquote(arg.text)
        const target = declarator.childForFieldName('name')
        if (target?.type === 'identifier') bind(target.text, sourcePath, '*', true)
        else if (target?.type === 'object_pattern') {
            for (const prop of target.namedChildren) {
                if (prop.type === 'shorthand_property_identifier_pattern') bind(prop.text, sourcePath, prop.text, false)
                else if (prop.type === 'pair_pattern') {
                    const key = prop.childForFieldName('key')?.text
                    const val = prop.childForFieldName('value')
                    if (key && val?.type === 'identifier') bind(val.text, sourcePath, key, false)
                }
            }
        }
        return true
    }


    function flattenRustUse(node: SyntaxNode, prefix: string) {
        const join = (a: string, b: string) => (a ? `${a}::${b}` : b)
        if (node.type === 'use_as_clause') {
            const full = join(prefix, node.childForFieldName('path')?.text ?? '')
            const parts = full.split('::')
            bind(node.childForFieldName('alias')?.text ?? parts.at(-1)!, parts.slice(0, -1).join('::'), parts.at(-1)!, false)
        } else if (node.type === 'scoped_use_list') {
            const path = join(prefix, node.childForFieldName('path')?.text ?? '')
            const list = node.childForFieldName('list')
            for (const item of list?.namedChildren ?? []) flattenRustUse(item, path)
        } else if (node.type === 'use_list') {
            for (const item of node.namedChildren) flattenRustUse(item, prefix)
        } else if (node.type === 'use_wildcard') {
            wildcardImports.push(join(prefix, node.text.replace(/::\*$/, '').replace(/^\*$/, '')))
        } else {
            const parts = join(prefix, node.text).split('::')
            const last = parts.at(-1)!
            if (last === 'self') bind(parts.at(-2) ?? '', parts.slice(0, -2).join('::'), parts.at(-2) ?? '', false)
            else bind(last, parts.slice(0, -1).join('::'), last, false)
        }
    }


    function handleImport(node: SyntaxNode): boolean {
        switch (lang) {
            case 'typescript': case 'tsx': case 'javascript':
                if (node.type === 'import_statement') { handleJsImport(node); return true }
                return false
            case 'python':
                if (node.type === 'import_statement') {
                    for (const n of node.namedChildren) {
                        if (n.type === 'aliased_import') bind(n.childForFieldName('alias')?.text ?? '', n.childForFieldName('name')?.text ?? '', '*', true)
                        else if (n.type === 'dotted_name') bind(n.text, n.text, '*', true)
                    }
                    return true
                }
                if (node.type === 'import_from_statement') {
                    const module = node.childForFieldName('module_name')?.text ?? ''
                    if (node.namedChildren.some((c) => c.type === 'wildcard_import')) { wildcardImports.push(module); return true }
                    for (const n of node.childrenForFieldName('name')) {
                        if (n.type === 'aliased_import') {
                            const name = n.childForFieldName('name')?.text ?? ''
                            bind(n.childForFieldName('alias')?.text ?? name, module, name, false)
                        } else bind(n.text, module, n.text, false)
                    }
                    return true
                }
                return false
            case 'go':
                if (node.type === 'import_spec') {
                    const importPath = unquote(node.childForFieldName('path')?.text ?? '')
                    const alias = node.childForFieldName('name')?.text
                    if (alias === '.') wildcardImports.push(importPath)
                    else if (alias !== '_') bind(alias ?? importPath.split('/').at(-1)!, importPath, '*', true)
                    return true
                }
                return false
            case 'rust':
                if (node.type === 'use_declaration') {
                    const arg = node.childForFieldName('argument')
                    if (arg) flattenRustUse(arg, '')
                    return true
                }
                return false
            case 'java':
                if (node.type === 'import_declaration') {
                    const path = node.namedChildren.find((c) => c.type === 'scoped_identifier' || c.type === 'identifier')?.text ?? ''
                    if (node.namedChildren.some((c) => c.type === 'asterisk')) wildcardImports.push(path)
                    else {
                        const parts = path.split('.')
                        bind(parts.at(-1)!, parts.slice(0, -1).join('.'), parts.at(-1)!, false)
                    }
                    return true
                }
                return false
            case 'c': case 'cpp':
                if (node.type === 'preproc_include') {
                    const p = node.childForFieldName('path')
                    if (p?.type === 'string_literal') wildcardImports.push(unquote(p.text))
                    return true
                }
                return false
            case 'ruby':
                if (node.type === 'call' && !node.childForFieldName('receiver')) {
                    const method = node.childForFieldName('method')?.text
                    if (method === 'require_relative' || method === 'require') {
                        const arg = node.childForFieldName('arguments')?.namedChildren[0]
                        if (arg?.type === 'string') wildcardImports.push(method === 'require_relative' ? `./${unquote(arg.text)}` : unquote(arg.text))
                        return true
                    }
                }
                return false
        }
    }





    function walk(node: SyntaxNode, scope: string | null, callerId: string | null, depth: number) {
        if (handleImport(node)) return
        const t = node.type

        if (isJs && t === 'export_statement') handleJsExport(node)


        if (functionTypes.has(t)) {
            let name = nameOf(node)
            let fnScope = scope
            if (t === 'method_declaration' && lang === 'go') {

                const param = node.childForFieldName('receiver')?.namedChildren[0]
                const recv = param?.childForFieldName('type')?.text
                if (recv) fnScope = baseTypeName(recv)
                const recvVar = param?.childForFieldName('name')?.text
                if (recvVar && name) receiverVars.set(`${filePath}:${fnScope ? `${fnScope}$${name}` : name}`, recvVar)
            }
            if (!name && isJs && node.parent?.type === 'export_statement') name = 'default'
            if (name) {
                const exp = isJs && !fnScope ? exportStatementOf(node) : undefined
                const id = registerFunction(name, fnScope, exp ?? node, node, depth, exp)
                const key = id.slice(filePath.length + 1)
                for (const child of node.namedChildren) walk(child, key, id, depth + 1)
                return
            }
        }


        if (isJs && (t === 'variable_declarator' || t === 'public_field_definition' || t === 'field_definition')) {
            if (t === 'variable_declarator' && handleRequire(node)) return
            const value = node.childForFieldName('value')
            const nameNode = node.childForFieldName('name') ?? node.childForFieldName('property')
            if (value && nameNode && IDENTIFIERS.has(nameNode.type) && FUNCTION_VALUES.has(value.type)) {
                const decl = t === 'variable_declarator' ? node.parent! : node
                const exp = scope ? undefined : exportStatementOf(node)
                const id = registerFunction(nameNode.text, scope, exp ?? decl, value, depth, exp)
                const key = id.slice(filePath.length + 1)
                for (const child of value.namedChildren) walk(child, key, id, depth + 1)
                return
            }



            if (t === 'variable_declarator' && !scope && value && value.type !== 'class' && nameNode?.type === 'identifier') {
                const exp = exportStatementOf(node)
                if (exp) {
                    const id = registerFunction(nameNode.text, null, exp, value, depth, exp)
                    for (const child of value.namedChildren) walk(child, nameNode.text, id, depth + 1)
                    return
                }
            }
            if (value?.type === 'class' && nameNode) {
                const exp = scope ? undefined : exportStatementOf(node)
                registerType(nameNode.text, 'class', exp ?? node.parent ?? node, value, true, depth, exp)
                for (const child of value.namedChildren) walk(child, nameNode.text, callerId, depth + 1)
                return
            }
        }


        if (t in containerTypes) {
            const kind = containerTypes[t]
            if (t === 'impl_item') {
                const typeName = baseTypeName(node.childForFieldName('type')?.text ?? '')
                const body = node.childForFieldName('body')
                outlines.push(`${indent(depth)}${oneLine(code.slice(node.startIndex, body ? body.startIndex : node.endIndex))} (${node.startPosition.row + 1}-${node.endPosition.row + 1})`)
                for (const child of node.namedChildren) walk(child, typeName || scope, callerId, depth + 1)
                return
            }
            const name = nameOf(node)

            if (name && kind && node.childForFieldName('body')) {
                const exp = isJs && !scope ? exportStatementOf(node) : undefined
                registerType(name, kind, exp ?? node, node, true, depth, exp)
                const nextScope = scope ? `${scope}$${name}` : name
                for (const child of node.namedChildren) walk(child, nextScope, callerId, depth + 1)
                return
            }
        }


        if (t in typeTypes) {
            let kind = typeTypes[t]!
            const name = nameOf(node)
            const hasBody = lang !== 'c' && lang !== 'cpp' ? true : !!node.childForFieldName('body')
            if (name && hasBody) {
                if (lang === 'go') {
                    const inner = node.childForFieldName('type')?.type
                    kind = inner === 'struct_type' ? 'struct' : inner === 'interface_type' ? 'interface' : 'type'
                }
                const exp = isJs && !scope ? exportStatementOf(node) : undefined
                registerType(name, kind, exp ?? node, node, false, depth, exp)
            }
        }


        if (CALL_TYPES.has(t) && callerId) {
            const callee = calleeOf(node, lang)
            if (callee) {
                if (callee.objectName && callee.objectName === receiverVars.get(callerId)) callee.objectName = 'this'
                rawCalls.push({ callerId, ...callee })
            }
        }

        for (const child of node.namedChildren) walk(child, scope, callerId, depth)
    }

    walk(root, null, null, 0)


    if (!isJs) {
        for (const key of symbols.keys()) if (!key.includes('$')) exportsMap.set(key, key)
        for (const name of typeMap.keys()) exportsMap.set(name, name)
    }

    return {
        filePath,
        language: lang,
        outline: outlines.join('\n'),
        symbols,
        typeMap,
        exportsMap,
        reExports,
        wildcardReExports,
        importsMap,
        wildcardImports,
        rawCalls,
    }
}

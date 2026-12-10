import type { LangId } from "./languages.js"
import type { WorkspacePackages } from "./resolve.js"


export interface ImportBinding {
    sourcePath: string,
    importedName: string,
    isNamespace: boolean
}


export interface ReExportBinding {
    sourcePath: string,
    importedName: string
}

export type TypeKind = "interface" | "type" | "class" | "enum" | "struct" | "trait"

export interface TypeDef {
    id: string
    kind: TypeKind;
    signature: string;
    startLine: number;
    endLine: number;
    startOffset: number;
    endOffset: number;
}


export interface RawCall {
    callerId: string,
    objectName?: string,
    calleeName: string
}


export interface FileAnalysis {
    filePath: string,
    language: LangId,
    outline: string,
    symbols: Map<string, Symbols>;
    typeMap: Map<string, TypeDef>;
    exportsMap: Map<string, string>;
    reExports: Map<string, ReExportBinding>;
    wildcardReExports: string[];
    importsMap: Map<string, ImportBinding>;


    wildcardImports: string[];
    rawCalls: RawCall[];
}


export interface Symbols {
    id: string,
    filePath: string,
    name: string,
    signature: string,
    startOffset: number,
    endOffset: number,
    startLine: number,
    endLine: number,
}


export interface FileState {
    analysis: FileAnalysis;
    mtimeMs: number;
    size: number;
}




export interface UnresolvedImport {
    name: string,
    source: string,
    reason: string
}

export interface CallGraphIndex {
    rootDir: string;
    fileCount: number;
    files: Map<string, FileState>;
    outLinesByFile: Map<string, string>;
    symbolTable: Map<string, Symbols>;
    typeTable: Map<string, TypeDef>;
    calleesMap: Map<string, Set<string>>;
    callersMap: Map<string, Set<string>>;
    typeImportsMap: Map<string, Set<string>>;
    typeUsedByMap: Map<string, Set<string>>;
    unresolvedImports: Map<string, UnresolvedImport[]>;
    fileDeps: Map<string, Map<string, number>>;
    packages: WorkspacePackages;
}



export type CallGraphs = Record<string, CallGraphIndex>

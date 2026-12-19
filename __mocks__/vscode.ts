/**
 * Mock for vscode module used in tests
 */

const mockOutputChannel = {
    appendLine: jest.fn(),
    append: jest.fn(),
    clear: jest.fn(),
    show: jest.fn(),
    hide: jest.fn(),
    dispose: jest.fn(),
    replace: jest.fn()
}

const mockClipboard = {
    writeText: jest.fn().mockResolvedValue(undefined),
    readText: jest.fn().mockResolvedValue('')
}

const mockUri = {
    parse: jest.fn((uri: string) => ({ fsPath: uri, toString: () => uri })),
    file: jest.fn((path: string) => ({ fsPath: path, toString: () => `file://${path}` }))
}

// Helper to create a proper Thenable mock backed by a real Promise so that
// callers get standard async scheduling, chaining and error semantics.
const createMockThenable = (resolvedValue?: any): Promise<any> => {
    return Promise.resolve(resolvedValue)
}

export enum ProgressLocation {
    SourceControl = 1,
    Window = 10,
    Notification = 15,
}

export const window = {
    createOutputChannel: jest.fn().mockReturnValue(mockOutputChannel),
    showErrorMessage: jest.fn().mockImplementation(() => createMockThenable(undefined)),
    showWarningMessage: jest.fn().mockImplementation(() => createMockThenable(undefined)),
    showInformationMessage: jest.fn().mockImplementation(() => createMockThenable(undefined)),
    showOpenDialog: jest.fn().mockImplementation(() => Promise.resolve(undefined)),
    showSaveDialog: jest.fn().mockImplementation(() => Promise.resolve(undefined)),
    showTextDocument: jest.fn().mockImplementation(() => Promise.resolve(undefined)),
    showQuickPick: jest.fn().mockImplementation(() => Promise.resolve(undefined)),
    showInputBox: jest.fn().mockImplementation(() => Promise.resolve(undefined)),
    withProgress: jest.fn().mockImplementation((_options: unknown, task: (progress: unknown, token: unknown) => unknown) =>
        Promise.resolve(task({ report: jest.fn() }, { isCancellationRequested: false, onCancellationRequested: jest.fn() }))
    ),
    createTreeView: jest.fn().mockImplementation(() => ({
        dispose: jest.fn(),
        onDidExpandElement: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        onDidCollapseElement: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        reveal: jest.fn()
    })),
    registerTreeDataProvider: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    createTextEditorDecorationType: jest.fn().mockReturnValue({ dispose: jest.fn(), key: 'mock' }),
    activeTextEditor: undefined,
    visibleTextEditors: [],
    onDidChangeActiveTextEditor: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidChangeTextEditorSelection: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    createWebviewPanel: jest.fn().mockImplementation(() => ({
        title: '',
        reveal: jest.fn(),
        dispose: jest.fn(),
        onDidDispose: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        webview: {
            html: '',
            postMessage: jest.fn().mockResolvedValue(true),
            onDidReceiveMessage: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        },
    })),
}

export const ViewColumn = {
    One: 1,
    Two: 2,
    Three: 3,
}

export const languages = {
    registerDocumentLinkProvider: jest.fn().mockReturnValue({ dispose: jest.fn() }),
}

export class DocumentLink {
    public tooltip: string | undefined
    constructor(public range: any, public target?: any) {}
}

export const env = {
    clipboard: mockClipboard,
    openExternal: jest.fn().mockResolvedValue(true),
    appName: 'vscode-test',
    appRoot: '/test',
    appHost: 'desktop',
    uiKind: 1
}

export const Uri = mockUri

export const commands = {
    executeCommand: jest.fn().mockResolvedValue(undefined),
    registerCommand: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    getCommands: jest.fn().mockResolvedValue([])
}

export const debug = {
    activeDebugSession: undefined,
    onDidChangeActiveDebugSession: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidStartDebugSession: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidTerminateDebugSession: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidReceiveDebugSessionCustomEvent: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    registerDebugConfigurationProvider: jest.fn().mockReturnValue({ dispose: jest.fn() })
}

export const workspace = {
    workspaceFolders: undefined,
    rootPath: undefined,
    textDocuments: [],
    onDidChangeWorkspaceFolders: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidChangeTextDocument: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidCloseTextDocument: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    onDidChangeConfiguration: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    getConfiguration: jest.fn().mockReturnValue({
        get: jest.fn(),
        has: jest.fn(),
        update: jest.fn().mockResolvedValue(undefined)
    }),
    registerTextDocumentContentProvider: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    openTextDocument: jest.fn().mockImplementation(() => Promise.resolve({}))
}

export const EventEmitter = jest.fn().mockImplementation(() => ({
    event: jest.fn(),
    fire: jest.fn(),
    dispose: jest.fn()
}))

export const TreeItemCollapsibleState = {
    None: 0,
    Collapsed: 1,
    Expanded: 2
}

export const OverviewRulerLane = {
    Left: 1,
    Center: 2,
    Right: 4,
    Full: 7
}

export const Position = jest.fn().mockImplementation((line: number, character: number) => ({
    line,
    character,
    compareTo: jest.fn(),
    isAfter: jest.fn(),
    isAfterOrEqual: jest.fn(),
    isBefore: jest.fn(),
    isBeforeOrEqual: jest.fn(),
    isEqual: jest.fn(),
    translate: jest.fn(),
    with: jest.fn()
}))

export const Range = jest.fn().mockImplementation((startOrLine: any, startOrChar: any, endLine?: number, endChar?: number) => {
    const isPositionLike = (value: any) =>
        value && typeof value.line === 'number' && typeof value.character === 'number'

    const start = isPositionLike(startOrLine) && isPositionLike(startOrChar)
        ? { line: startOrLine.line, character: startOrLine.character }
        : { line: startOrLine, character: startOrChar }
    const end = isPositionLike(startOrLine) && isPositionLike(startOrChar)
        ? { line: startOrChar.line, character: startOrChar.character }
        : { line: endLine, character: endChar }

    return {
        start,
        end,
        isEmpty: jest.fn(),
        isSingleLine: jest.fn(),
        contains: jest.fn(),
        intersection: jest.fn(),
        union: jest.fn(),
        with: jest.fn()
    }
})

export const ThemeIcon = jest.fn().mockImplementation((id: string, color?: any) => ({
    id,
    color
}))

export const ThemeColor = jest.fn().mockImplementation((id: string) => ({ id }))

export class TreeItem {
    public label: any
    public collapsibleState: any
    public command: any
    public tooltip: any
    public iconPath: any
    public contextValue: any
    public description: any
    constructor(label: any, collapsibleState?: any) {
        this.label = label
        this.collapsibleState = collapsibleState
    }
}

// Default export
export default {
    window,
    ProgressLocation,
    env,
    Uri,
    commands,
    debug,
    workspace,
    EventEmitter,
    TreeItemCollapsibleState,
    OverviewRulerLane,
    Position,
    Range,
    ThemeIcon,
    ThemeColor,
    TreeItem,
    ViewColumn,
    languages,
    DocumentLink
}

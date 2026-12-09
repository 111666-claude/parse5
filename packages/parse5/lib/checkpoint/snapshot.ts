import {
    TokenType,
    type Attribute,
    type CharacterToken,
    type Location,
    type TagToken,
    type Token,
} from '../common/token.js';
import { EntryType, FormattingElementList, type ElementEntry, type Entry } from '../parser/formatting-element-list.js';
import { OpenElementStack } from '../parser/open-element-stack.js';
import type { Parser, ParserOptions } from '../parser/index.js';
import type { TreeAdapter, TreeAdapterTypeMap } from '../tree-adapters/interface.js';

/**
 * Checkpoint version. Bump when the captured machine-state layout changes.
 */
export const CHECKPOINT_VERSION = 1 as const;

/**
 * The compact, JSON-safe description of a parser session at a checkpoint boundary.
 *
 * This is the "control state" of the parser and tokenizer: insertion modes, stack depths,
 * tokenizer state and offsets. It deliberately contains no DOM tree (the tree is retained
 * separately by the checkpoint handle) and no consumed input.
 */
export interface CheckpointStateInfo {
    readonly version: typeof CHECKPOINT_VERSION;
    /** Total UTF-16 code units handed to the session so far (the feed boundary). */
    readonly offset: number;
    /** Parse5's absolute parser offset, accounting for dropped buffers and surrogate gaps. */
    readonly parserOffset: number;
    readonly line: number;
    readonly column: number;
    readonly insertionMode: number;
    readonly originalInsertionMode: number;
    readonly openElementCount: number;
    readonly formattingEntryCount: number;
    readonly templateModeDepth: number;
    readonly tokenizerState: number;
    /** Code units currently retained in the tokenizer's preprocessing buffer. */
    readonly bufferedCodeUnits: number;
    /** Code units dropped from the front of the preprocessing buffer (absolute offset base). */
    readonly droppedBufferSize: number;
    readonly sourceCodeLocationInfo: boolean;
}

interface CapturedOpenRef<T extends TreeAdapterTypeMap> {
    node: T['element'];
    tagID: number;
}

type CapturedFormattingDesc<T extends TreeAdapterTypeMap> =
    | { kind: 'marker' }
    | { kind: 'element'; node: T['element']; token: TagToken };

/**
 * The complete, self-contained state of a {@link Parser} session at a quiescent boundary.
 *
 * The tree is captured as an independent adapter-built clone (`tree`); every node reference in
 * the parser's stacks and lists points into that clone. Restoring a checkpoint clones `tree`
 * once more, so the same checkpoint can be restored repeatedly into independent sessions.
 */
export interface CapturedCheckpoint<T extends TreeAdapterTypeMap> {
    version: typeof CHECKPOINT_VERSION;
    offset: number;
    info: CheckpointStateInfo;
    tree: T['document'];
    openStack: CapturedOpenRef<T>[];
    /** Formatting list chain, newest entry first. */
    formatting: CapturedFormattingDesc<T>[];
    /** Index into `formatting` of the adoption-agency bookmark, when present. */
    bookmarkIndex: number | null;
    head: T['element'] | null;
    form: T['element'] | null;
    annotation: [T['element'], boolean][];
    parserState: {
        insertionMode: number;
        originalInsertionMode: number;
        stopped: boolean;
        currentNotInHTML: boolean;
        tmplModes: number[];
        pendingChars: CharacterToken[];
        hasPendingNonWhitespace: boolean;
        framesetOk: boolean;
        skipNextNewLine: boolean;
        fosterParentingEnabled: boolean;
        currentToken: Token | null;
    };
    tokenizerState: {
        state: number;
        returnState: number;
        entityStartPos: number;
        consumedAfterSnapshot: number;
        currentLocation: Location | null;
        currentCharacterToken: CharacterToken | null;
        currentToken: Token | null;
        /** Index of `currentAttr` inside `currentToken.attrs`, when it has been pushed. */
        currentAttrTokenIndex: number | null;
        currentAttr: Attribute;
        currentAttrLocation: Location | null;
        currentAttrNames: string[] | null;
        runStart: number;
        runEnd: number;
        inForeignNode: boolean;
        lastStartTagName: string;
        active: boolean;
        paused: boolean;
    };
    preprocessorState: {
        html: string;
        pos: number;
        lastGapPos: number;
        gapStack: number[];
        skipNextNewLine: boolean;
        lastChunkWritten: boolean;
        endOfChunkHit: boolean;
        bufferWaterline: number;
        isEol: boolean;
        lineStartPos: number;
        droppedBufferSize: number;
        line: number;
        lastErrOffset: number;
    };
    entityDecoderState: {
        state: number;
        consumed: number;
        result: number;
        decodeMode: number;
        runLength: number;
        nameBuffer: Uint8Array;
    };
    options: ParserOptions<T>;
}

// Structural views over protected/private internals of the parser pipeline. The checkpoint
// module lives in the same package and owns serialization, so it reaches these fields through
// these interfaces instead of scattering `any` casts.

interface EntityDecoderInternals {
    state: number;
    consumed: number;
    result: number;
    decodeMode: number;
    runLength: number;
    nameBuffer: Uint8Array;
}

interface TokenizerInternals {
    state: number;
    returnState: number;
    entityStartPos: number;
    consumedAfterSnapshot: number;
    currentLocation: Location | null;
    currentCharacterToken: CharacterToken | null;
    currentToken: Token | null;
    currentAttr: Attribute;
    currentAttrLocation: Location | null;
    currentAttrNames: Set<string> | null;
    runStart: number;
    runEnd: number;
    inForeignNode: boolean;
    lastStartTagName: string;
    active: boolean;
    paused: boolean;
    entityDecoder: EntityDecoderInternals;
    preprocessor: PreprocessorInternals;
    _flushRun(text: string): void;
}

interface PreprocessorInternals {
    html: string;
    pos: number;
    lastGapPos: number;
    gapStack: number[];
    skipNextNewLine: boolean;
    lastChunkWritten: boolean;
    endOfChunkHit: boolean;
    bufferWaterline: number;
    isEol: boolean;
    lineStartPos: number;
    droppedBufferSize: number;
    line: number;
    col: number;
    offset: number;
    lastErrOffset: number;
}

interface ParserInternals<T extends TreeAdapterTypeMap> {
    currentToken: Token | null;
    currentNotInHTML: boolean;
    annotationXmlIntegrationPoints: Map<T['element'], boolean> | undefined;
    _setContextModes(current: T['parentNode'] | undefined, tid: number | undefined): void;
}

interface ClonedGraph<T extends TreeAdapterTypeMap> {
    document: T['document'];
    /** Maps nodes of the source graph to their clones. */
    map: Map<object, object>;
}

/** Deep-copy plain parser data (tokens, locations, attributes). All of it is JSON-shaped. */
function deepCopyPlain<T>(value: T): T {
    return deepCopyValue(value) as T;
}

function deepCopyValue(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }

    if (Array.isArray(value)) {
        return value.map((item) => deepCopyValue(item));
    }

    if (value instanceof Uint8Array) {
        return new Uint8Array(value);
    }

    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};

    for (const key of Object.keys(source)) {
        copy[key] = deepCopyValue(source[key]);
    }

    return copy;
}

function cloneAttributes(attrs: readonly Attribute[]): Attribute[] {
    return attrs.map((attr) => ({ ...attr }));
}

/**
 * Clones a document graph through the tree adapter, including template content fragments that
 * are not part of the template element's `childNodes` in the default adapter.
 */
function cloneDocumentGraph<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    document: T['document'],
    withLocations: boolean,
): ClonedGraph<T> {
    const map = new Map<object, object>();
    const clone = adapter.createDocument();

    map.set(document as object, clone as object);
    adapter.setDocumentMode(clone, adapter.getDocumentMode(document));

    // Location info is copied verbatim, including an explicit `null` location on nodes the
    // parser created implicitly (e.g. a synthetic `<tbody>`), so location-aware trees match.
    const copyLocation = (sourceNode: T['node'], cloneNode: T['node']): void => {
        if (!withLocations) return;

        const location = adapter.getNodeSourceCodeLocation(sourceNode);
        adapter.setNodeSourceCodeLocation(cloneNode, location ? deepCopyPlain(location) : null);
    };

    const cloneChildren = (sourceParent: T['parentNode'], cloneParent: T['parentNode']): void => {
        for (const child of adapter.getChildNodes(sourceParent)) {
            if (adapter.isDocumentTypeNode(child)) {
                // `setDocumentType` owns creation/insertion of the doctype node.
                adapter.setDocumentType(
                    cloneParent,
                    adapter.getDocumentTypeNodeName(child),
                    adapter.getDocumentTypeNodePublicId(child),
                    adapter.getDocumentTypeNodeSystemId(child),
                );

                const doctypeClone = adapter
                    .getChildNodes(cloneParent)
                    .find((node) => adapter.isDocumentTypeNode(node));

                if (doctypeClone) {
                    map.set(child as object, doctypeClone);
                    copyLocation(child, doctypeClone);
                }
                continue;
            }

            if (adapter.isCommentNode(child)) {
                const nodeClone = adapter.createCommentNode(adapter.getCommentNodeContent(child));
                map.set(child as object, nodeClone as object);
                copyLocation(child, nodeClone);
                adapter.appendChild(cloneParent, nodeClone);
                continue;
            }

            if (adapter.isTextNode(child)) {
                const nodeClone = adapter.createTextNode(adapter.getTextNodeContent(child));
                map.set(child as object, nodeClone as object);
                copyLocation(child, nodeClone);
                adapter.appendChild(cloneParent, nodeClone);
                continue;
            }

            if (adapter.isElementNode(child)) {
                const elementClone = adapter.createElement(
                    adapter.getTagName(child),
                    adapter.getNamespaceURI(child),
                    cloneAttributes(adapter.getAttrList(child)),
                );

                map.set(child as object, elementClone as object);

                copyLocation(child, elementClone);

                adapter.appendChild(cloneParent, elementClone);

                cloneChildren(child, elementClone);

                // Template content lives in a separate fragment in the default adapter.
                if (adapter.getTagName(child) === 'template') {
                    const content = adapter.getTemplateContent(child);

                    if (content) {
                        const contentClone = adapter.createDocumentFragment();
                        map.set(content, contentClone as object);
                        copyLocation(content, contentClone);
                        cloneChildren(content, contentClone);
                        adapter.setTemplateContent(elementClone, contentClone);
                    }
                }
            }
        }
    };

    cloneChildren(document, clone);

    return { document: clone, map };
}

function mapElementRef<T extends TreeAdapterTypeMap>(
    map: Map<object, object>,
    node: T['element'] | null,
): T['element'] | null {
    return node === null ? null : (map.get(node as object) ?? null);
}

/** Captures a complete checkpoint of a live parser session at its current quiescent boundary. */
export function captureCheckpoint<T extends TreeAdapterTypeMap>(
    parser: Parser<T>,
    feedOffset: number | null = null,
): CapturedCheckpoint<T> {
    const tokenizer = parser.tokenizer as unknown as TokenizerInternals;
    const { preprocessor } = tokenizer;
    const decoder = tokenizer.entityDecoder;

    // Materialize the run currently accumulating in the tokenizer so no slice of the input
    // buffer is referenced by an unfinished token after the checkpoint is captured.
    tokenizer._flushRun('');

    const graph = cloneDocumentGraph(parser.treeAdapter, parser.document, parser.options.sourceCodeLocationInfo);
    const { map } = graph;

    // Enumerate the open-element stack bottom-to-top by following its slot links. This works
    // for both the dense and the indexed (sparse-slot) stack representations.
    const openStack: CapturedOpenRef<T>[] = [];
    const slots: number[] = [];
    let stackSlot = parser.openElements.stackTop;

    while (stackSlot !== -1) {
        slots.push(stackSlot);
        stackSlot = parser.openElements.slotBelow(stackSlot);
    }

    // `slots` is collected top-to-bottom; iterate backwards to emit the stack bottom-to-top.
    for (let i = slots.length - 1; i >= 0; i--) {
        const slot = slots[i];
        const node = parser.openElements.items[slot];
        openStack.push({
            node: map.get(node as object),
            tagID: parser.openElements.tagIDs[slot],
        });
    }

    // Snapshot the active formatting-element chain (newest first).
    const formatting: CapturedFormattingDesc<T>[] = [];
    let bookmarkIndex: number | null = null;
    const { bookmark } = parser.activeFormattingElements;
    let entry: Entry<T> | null = parser.activeFormattingElements.newest;

    while (entry !== null) {
        if (entry === bookmark) {
            bookmarkIndex = formatting.length;
        }

        if (entry.type === EntryType.Marker) {
            formatting.push({ kind: 'marker' });
        } else {
            const elementEntry = entry;
            formatting.push({
                kind: 'element',
                node: map.get(elementEntry.element as object) as T['element'],
                token: deepCopyPlain(elementEntry.token),
            });
        }

        entry = entry.older;
    }

    const parserInternals = parser as unknown as ParserInternals<T>;
    const annotation: [T['element'], boolean][] = [];

    const annotationPoints = parserInternals.annotationXmlIntegrationPoints;

    if (annotationPoints) {
        for (const [node, isIntegrationPoint] of annotationPoints) {
            const clone = map.get(node as object);
            if (clone) annotation.push([clone, isIntegrationPoint]);
        }
    }

    const { currentAttr } = tokenizer;
    const { currentToken } = tokenizer;
    let currentAttrTokenIndex: number | null = null;

    if (currentToken && (currentToken.type === TokenType.START_TAG || currentToken.type === TokenType.END_TAG)) {
        const tagToken = currentToken;
        const index = tagToken.attrs.indexOf(currentAttr);
        if (index !== -1) currentAttrTokenIndex = index;
    }

    const offset = feedOffset ?? preprocessor.offset;

    const info: CheckpointStateInfo = {
        version: CHECKPOINT_VERSION,
        offset,
        parserOffset: preprocessor.offset,
        line: preprocessor.line,
        column: preprocessor.col,
        insertionMode: parser.insertionMode,
        originalInsertionMode: parser.originalInsertionMode,
        openElementCount: parser.openElements.depth,
        formattingEntryCount: formatting.length,
        templateModeDepth: parser.tmplInsertionModeStack.length,
        tokenizerState: tokenizer.state,
        bufferedCodeUnits: preprocessor.html.length,
        droppedBufferSize: preprocessor.droppedBufferSize,
        sourceCodeLocationInfo: parser.options.sourceCodeLocationInfo,
    };

    return {
        version: CHECKPOINT_VERSION,
        offset,
        info,
        tree: graph.document,
        openStack,
        formatting,
        bookmarkIndex,
        head: mapElementRef(map, parser.headElement),
        form: mapElementRef(map, parser.formElement),
        annotation,
        parserState: {
            insertionMode: parser.insertionMode,
            originalInsertionMode: parser.originalInsertionMode,
            stopped: parser.stopped,
            currentNotInHTML: parserInternals.currentNotInHTML,
            tmplModes: [...parser.tmplInsertionModeStack],
            pendingChars: deepCopyPlain(parser.pendingCharacterTokens),
            hasPendingNonWhitespace: parser.hasNonWhitespacePendingCharacterToken,
            framesetOk: parser.framesetOk,
            skipNextNewLine: parser.skipNextNewLine,
            fosterParentingEnabled: parser.fosterParentingEnabled,
            currentToken: deepCopyPlain(parserInternals.currentToken),
        },
        tokenizerState: {
            state: tokenizer.state,
            returnState: tokenizer.returnState,
            entityStartPos: tokenizer.entityStartPos,
            consumedAfterSnapshot: tokenizer.consumedAfterSnapshot,
            currentLocation: deepCopyPlain(tokenizer.currentLocation),
            currentCharacterToken: deepCopyPlain(tokenizer.currentCharacterToken),
            currentToken: deepCopyPlain(tokenizer.currentToken),
            currentAttrTokenIndex,
            currentAttr: deepCopyPlain(currentAttr),
            currentAttrLocation: deepCopyPlain(tokenizer.currentAttrLocation),
            currentAttrNames: tokenizer.currentAttrNames ? [...tokenizer.currentAttrNames] : null,
            runStart: tokenizer.runStart,
            runEnd: tokenizer.runEnd,
            inForeignNode: tokenizer.inForeignNode,
            lastStartTagName: tokenizer.lastStartTagName,
            active: tokenizer.active,
            paused: tokenizer.paused,
        },
        preprocessorState: {
            html: preprocessor.html,
            pos: preprocessor.pos,
            lastGapPos: preprocessor.lastGapPos,
            gapStack: [...preprocessor.gapStack],
            skipNextNewLine: preprocessor.skipNextNewLine,
            lastChunkWritten: preprocessor.lastChunkWritten,
            endOfChunkHit: preprocessor.endOfChunkHit,
            bufferWaterline: preprocessor.bufferWaterline,
            isEol: preprocessor.isEol,
            lineStartPos: preprocessor.lineStartPos,
            droppedBufferSize: preprocessor.droppedBufferSize,
            line: preprocessor.line,
            lastErrOffset: preprocessor.lastErrOffset,
        },
        entityDecoderState: {
            state: decoder.state,
            consumed: decoder.consumed,
            result: decoder.result,
            decodeMode: decoder.decodeMode,
            runLength: decoder.runLength,
            nameBuffer: new Uint8Array(decoder.nameBuffer),
        },
        options: parser.options,
    };
}

/**
 * Applies a captured checkpoint to an existing parser session, replacing its tree and all
 * machine state. The checkpoint's frozen tree is cloned, so the checkpoint stays reusable.
 */
export function applyCheckpoint<T extends TreeAdapterTypeMap>(
    parser: Parser<T>,
    snapshot: CapturedCheckpoint<T>,
): void {
    const adapter = parser.treeAdapter;

    // Clone the checkpoint's frozen tree into the parser's new document.
    const graph = cloneDocumentGraph(adapter, snapshot.tree, snapshot.info.sourceCodeLocationInfo);
    const { map } = graph;

    parser.document = graph.document;

    // Rebuild the open-element stack from the captured ordered references. Pushing through the
    // stack's own API keeps template counts and context-mode feedback consistent.
    const openElements = new OpenElementStack<T>(parser.document, adapter, parser);

    for (const ref of snapshot.openStack) {
        const node = map.get(ref.node as object) as T['element'] | undefined;
        if (node) {
            openElements.push(node, ref.tagID);
        }
    }

    parser.openElements = openElements;

    // Rebuild the active formatting list as an unindexed doubly-linked chain. Its index caches
    // are derived and rebuild lazily; correctness never depends on them.
    const formatting = new FormattingElementList<T>();
    const rebuiltEntries: (Entry<T> | null)[] = [];
    let newest: Entry<T> | null = null;

    // The captured chain is newest-first; rebuild it oldest-first by walking backwards.
    for (let descIndex = snapshot.formatting.length - 1; descIndex >= 0; descIndex--) {
        const desc = snapshot.formatting[descIndex];

        if (desc.kind === 'marker') {
            const marker: Entry<T> = {
                type: EntryType.Marker,
                older: newest,
                newer: null,
                outerIndex: null,
            };

            if (newest) newest.newer = marker;
            newest = marker;
            rebuiltEntries.push(marker);
        } else {
            const element = map.get(desc.node as object) as T['element'];
            const entry: ElementEntry<T> = {
                type: EntryType.Element,
                element,
                token: deepCopyPlain(desc.token),
                older: newest,
                newer: null,
                ark: null,
                olderSameTag: null,
                newerSameTag: null,
            };

            if (newest) newest.newer = entry;
            newest = entry;
            rebuiltEntries.push(entry);
        }
    }

    formatting.newest = newest;

    if (snapshot.bookmarkIndex !== null) {
        formatting.bookmark = rebuiltEntries[snapshot.bookmarkIndex] as ElementEntry<T> | null;
    }

    parser.activeFormattingElements = formatting;

    // Parser scalar and reference state.
    parser.insertionMode = snapshot.parserState.insertionMode;
    parser.originalInsertionMode = snapshot.parserState.originalInsertionMode;
    parser.stopped = snapshot.parserState.stopped;
    parser.headElement = mapElementRef(map, snapshot.head);
    parser.formElement = mapElementRef(map, snapshot.form);
    parser.tmplInsertionModeStack = [...snapshot.parserState.tmplModes] as Parser<T>['tmplInsertionModeStack'];
    parser.pendingCharacterTokens = deepCopyPlain(snapshot.parserState.pendingChars);
    parser.hasNonWhitespacePendingCharacterToken = snapshot.parserState.hasPendingNonWhitespace;
    parser.framesetOk = snapshot.parserState.framesetOk;
    parser.skipNextNewLine = snapshot.parserState.skipNextNewLine;
    parser.fosterParentingEnabled = snapshot.parserState.fosterParentingEnabled;

    const parserInternals = parser as unknown as ParserInternals<T>;
    parserInternals.currentToken = deepCopyPlain(snapshot.parserState.currentToken);
    parserInternals.currentNotInHTML = snapshot.parserState.currentNotInHTML;

    const annotation = new Map<T['element'], boolean>();
    for (const [nodeRef, verdict] of snapshot.annotation) {
        const node = map.get(nodeRef as object) as T['element'] | undefined;
        if (node) annotation.set(node, verdict);
    }

    parserInternals.annotationXmlIntegrationPoints = annotation.size > 0 ? annotation : undefined;

    // Tokenizer state.
    const tokenizer = parser.tokenizer as unknown as TokenizerInternals;
    const { tokenizerState } = snapshot;

    tokenizer.state = tokenizerState.state;
    tokenizer.returnState = tokenizerState.returnState;
    tokenizer.entityStartPos = tokenizerState.entityStartPos;
    tokenizer.consumedAfterSnapshot = tokenizerState.consumedAfterSnapshot;
    tokenizer.currentLocation = deepCopyPlain(tokenizerState.currentLocation);
    tokenizer.currentCharacterToken = deepCopyPlain(tokenizerState.currentCharacterToken);
    tokenizer.currentToken = deepCopyPlain(tokenizerState.currentToken);
    tokenizer.runStart = tokenizerState.runStart;
    tokenizer.runEnd = tokenizerState.runEnd;
    tokenizer.inForeignNode = tokenizerState.inForeignNode;
    tokenizer.lastStartTagName = tokenizerState.lastStartTagName;
    tokenizer.active = tokenizerState.active;
    tokenizer.paused = tokenizerState.paused;
    tokenizer.currentAttrLocation = deepCopyPlain(tokenizerState.currentAttrLocation);
    tokenizer.currentAttrNames = tokenizerState.currentAttrNames ? new Set(tokenizerState.currentAttrNames) : null;

    if (tokenizerState.currentAttrTokenIndex !== null && tokenizer.currentToken) {
        const tagToken = tokenizer.currentToken as TagToken;
        tokenizer.currentAttr =
            tagToken.attrs[tokenizerState.currentAttrTokenIndex] ?? deepCopyPlain(tokenizerState.currentAttr);
    } else {
        tokenizer.currentAttr = deepCopyPlain(tokenizerState.currentAttr);
    }

    // Preprocessor state (including absolute offset base and line tracking).
    const { preprocessor } = tokenizer;
    const preState = snapshot.preprocessorState;

    preprocessor.html = preState.html;
    preprocessor.pos = preState.pos;
    preprocessor.lastGapPos = preState.lastGapPos;
    preprocessor.gapStack = [...preState.gapStack];
    preprocessor.skipNextNewLine = preState.skipNextNewLine;
    preprocessor.lastChunkWritten = preState.lastChunkWritten;
    preprocessor.endOfChunkHit = preState.endOfChunkHit;
    preprocessor.bufferWaterline = preState.bufferWaterline;
    preprocessor.isEol = preState.isEol;
    preprocessor.lineStartPos = preState.lineStartPos;
    preprocessor.droppedBufferSize = preState.droppedBufferSize;
    preprocessor.line = preState.line;
    preprocessor.lastErrOffset = preState.lastErrOffset;

    // Entity decoder streaming state (its callbacks stay bound to this tokenizer).
    const decoder = tokenizer.entityDecoder;
    const decState = snapshot.entityDecoderState;
    decoder.state = decState.state;
    decoder.consumed = decState.consumed;
    decoder.result = decState.result;
    decoder.decodeMode = decState.decodeMode;
    decoder.runLength = decState.runLength;
    decoder.nameBuffer = new Uint8Array(decState.nameBuffer);

    // Re-derive the tokenizer's foreign-node context from the restored stack top.
    parserInternals._setContextModes(openElements.current, openElements.currentTagId);
}

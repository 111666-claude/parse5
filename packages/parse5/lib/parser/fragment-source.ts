import { Parser, type ParserOptions } from './index.js';
import { NS, TAG_NAMES as TN } from '../common/html.js';
import type { ElementLocation, Location, LocationWithAttributes } from '../common/token.js';
import type { ParserErrorHandler } from '../common/error-codes.js';
import type { TreeAdapter, TreeAdapterTypeMap } from '../tree-adapters/interface.js';
import type { DefaultTreeAdapterMap } from '../tree-adapters/default.js';

/**
 * A position inside the original source document, using parse5's
 * {@link Location} coordinate convention: `offset` is a zero-based UTF-16 code unit
 * index, while `line` and `col` are one-based. Columns count UTF-16 code units from
 * the start of the line (a surrogate pair occupies two units, matching the locations
 * emitted by the tokenizer).
 */
export interface SourcePosition {
    /** Zero-based index of the character's first UTF-16 code unit. */
    offset: number;
    /** One-based line index. */
    line: number;
    /** One-based column index of the character. */
    col: number;
}

/** Source information about a single node on the fragment's context ancestor path. */
export interface FragmentContextNodeSource {
    /** Tag name of an element context node; `null` for document/fragment contexts. */
    tagName: string | null;
    /** Namespace URI of an element context node; `null` otherwise. */
    namespaceURI: string | null;
    /**
     * The node's `sourceCodeLocation` as attached by the parse of the original document
     * (already in source-document coordinates), or `null` when the node carries none.
     */
    location: Location | ElementLocation | null;
}

/** Source information about the context element a fragment was parsed against. */
export interface FragmentContextSource extends FragmentContextNodeSource {
    /**
     * The context's element ancestor path, starting with the context node itself and
     * continuing up to (but not including) the document node. Every entry carries the
     * location recorded by the original document parse, when available.
     */
    path: FragmentContextNodeSource[];
}

/**
 * Coordinate transform between fragment-relative locations (the coordinates produced by
 * {@link parseFragment}) and source-document coordinates.
 *
 * The transform is an offset shift plus the line/column composition rule: the fragment's
 * first line is anchored at {@link FragmentSourceMapping.start}; columns on that line are
 * shifted by the base column, while every later fragment line starts at a line boundary in
 * both strings and keeps its column.
 */
export interface FragmentSourceMapping {
    /** The fragment string's first code unit position in the source document. */
    readonly start: SourcePosition;
    /** The context element and its ancestor path, when a context node was provided. */
    readonly context: FragmentContextSource | null;
    /** Transforms a fragment-relative point into a source-document point. */
    mapPoint(point: SourcePosition): SourcePosition;
    /**
     * Returns a copy of a fragment-relative {@link Location} (including nested
     * `attrs`, `startTag` and `endTag` locations) in source-document coordinates.
     * Returns `location` unchanged when it is `null` or `undefined`.
     */
    mapLocation<L extends Location | null | undefined>(location: L): L;
    /** Shifts a fragment-relative offset to a source-document offset. */
    mapOffset(fragmentOffset: number): number;
    /** Transforms a source-document point back into a fragment-relative point. */
    toFragmentPoint(sourcePoint: SourcePosition): SourcePosition;
    /**
     * Returns a copy of a source-document {@link Location} in fragment-relative
     * coordinates (including nested locations).
     */
    toFragmentLocation<L extends Location | null | undefined>(location: L): L;
    /** Shifts a source-document offset back to a fragment-relative offset. */
    toFragmentOffset(sourceOffset: number): number;
    /** Slices `source` at the source coordinates of a fragment-relative location. */
    sliceSource(source: string, location: Location): string;
}

/** Options for {@link parseFragmentWithSource}. */
export interface ParseFragmentWithSourceOptions<T extends TreeAdapterTypeMap> extends ParserOptions<T> {
    /**
     * Position of the fragment string's first code unit inside the original source document.
     * Defaults to `{ offset: 0, line: 1, col: 1 }`, i.e. the fragment is treated as its own
     * document and the mapping is the identity.
     *
     * Use {@link getSourcePosition} to derive the line/column for a known offset.
     */
    sourceStart?: SourcePosition;
    /**
     * Rewrite every `sourceCodeLocation` attached to the returned fragment (elements,
     * attributes, start/end tags, text, comments and doctypes) and every parse error range
     * in place to source-document coordinates.
     *
     * Defaults to `false`, so the returned tree carries exactly the same fragment-relative
     * locations as {@link parseFragment}; compose ranges with {@link FragmentSourceMapping.mapLocation}
     * (or the provided `start` base). Set to `true` when consumers should read absolute
     * source ranges directly from the nodes.
     */
    remapLocations?: boolean;
}

/** Result of {@link parseFragmentWithSource}. */
export interface FragmentWithSource<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> {
    /**
     * The parsed fragment tree. Its structure (and, unless `remapLocations` is enabled, its
     * fragment-relative locations) is identical to what {@link parseFragment} returns for the
     * same context, input and parser options.
     */
    fragment: T['documentFragment'];
    /** Context source information and the fragment-to-source coordinate mapping. */
    source: FragmentSourceMapping;
}

const IDENTITY_START: SourcePosition = { offset: 0, line: 1, col: 1 };
const CR = 0x0d;
const LF = 0x0a;

/**
 * Computes the parse5-compatible `{ line, col }` position of a UTF-16 `offset` in `source`.
 *
 * Line breaks are counted with the same rules as the tokenizer's preprocessor: U+000D CR
 * and U+000A LF each end a line, and a CRLF pair counts as a single break. Columns are
 * one-based UTF-16 code-unit columns from the start of the line.
 *
 * @param source The original source document string.
 * @param offset Zero-based UTF-16 offset of the position. Clamped to `[0, source.length]`.
 */
export function getSourcePosition(source: string, offset: number): SourcePosition {
    const clamped = Number.isFinite(offset) ? Math.max(0, Math.min(offset, source.length)) : 0;

    let line = 1;
    let lineStart = 0;
    let i = 0;

    while (i < clamped) {
        const code = source.charCodeAt(i);

        if (code === CR) {
            line++;
            // A CRLF pair is one line break; the next line starts after the LF.
            i = source.charCodeAt(i + 1) === LF ? i + 2 : i + 1;
            lineStart = i;
        } else if (code === LF) {
            line++;
            i++;
            lineStart = i;
        } else {
            i++;
        }
    }

    return { offset: clamped, line, col: clamped - lineStart + 1 };
}

function normalizeSourceStart(start: SourcePosition | undefined): SourcePosition {
    if (start === undefined) return { ...IDENTITY_START };

    const { offset, line, col } = start;

    if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(line) ||
        line < 1 ||
        !Number.isInteger(col) ||
        col < 1
    ) {
        throw new Error(
            'parseFragmentWithSource: `sourceStart` must be a SourcePosition with non-negative integer `offset` and positive integer `line` and `col`.',
        );
    }

    return { offset, line, col };
}

function mapPointToSource(point: SourcePosition, base: SourcePosition): SourcePosition {
    return {
        offset: point.offset + base.offset,
        line: point.line + base.line - 1,
        // Only the fragment's first line is anchored at the base column; later lines begin
        // at a line boundary in both strings.
        col: point.line === 1 ? point.col + base.col - 1 : point.col,
    };
}

function mapPointToFragment(point: SourcePosition, base: SourcePosition): SourcePosition {
    return {
        offset: point.offset - base.offset,
        line: point.line - base.line + 1,
        col: point.line === base.line ? point.col - base.col + 1 : point.col,
    };
}

function shiftLocationFields(location: Location, mapPoint: (point: SourcePosition) => SourcePosition): void {
    const start = mapPoint({
        offset: location.startOffset,
        line: location.startLine,
        col: location.startCol,
    });
    const end = mapPoint({
        offset: location.endOffset,
        line: location.endLine,
        col: location.endCol,
    });

    location.startOffset = start.offset;
    location.startLine = start.line;
    location.startCol = start.col;
    location.endOffset = end.offset;
    location.endLine = end.line;
    location.endCol = end.col;
}

/**
 * In-place coordinate shift on the hot tree-remapping path. Unlike
 * {@link shiftLocationFields} this allocates no intermediate point objects; the column
 * rule is applied from the original line values before the line shift.
 */
function shiftCoordinatesInPlace(location: Location, base: SourcePosition): void {
    const lineShift = base.line - 1;
    const colShift = base.col - 1;

    if (location.startLine === 1) location.startCol += colShift;
    if (location.endLine === 1) location.endCol += colShift;

    location.startLine += lineShift;
    location.endLine += lineShift;
    location.startOffset += base.offset;
    location.endOffset += base.offset;
}

/**
 * Deep-copies a location graph (element locations carry `attrs`, `startTag` and `endTag`,
 * and parse errors additionally carry a `code`) and transforms every coordinate with
 * `mapPoint`. Extra own properties are preserved on the clone.
 */
function transformLocationDeep<L extends Location | null | undefined>(
    location: L,
    mapPoint: (point: SourcePosition) => SourcePosition,
): L {
    if (location == null) return location;

    // Spread first so subclasses/extra fields (e.g. `ParserError.code`) survive; the six
    // coordinate fields are then overwritten with their transformed values.
    const transformed: ElementLocation = { ...location };

    shiftLocationFields(transformed, mapPoint);

    const elementLocation = location as ElementLocation;

    if (elementLocation.attrs) {
        transformed.attrs = Object.create(null) as Record<string, Location>;

        for (const name of Object.keys(elementLocation.attrs)) {
            transformed.attrs[name] = transformLocationDeep(elementLocation.attrs[name], mapPoint);
        }
    }

    if (elementLocation.startTag) {
        transformed.startTag = transformLocationDeep(elementLocation.startTag, mapPoint);
    }

    if (elementLocation.endTag) {
        transformed.endTag = transformLocationDeep(elementLocation.endTag, mapPoint);
    }

    return transformed as L;
}

function mapLocationToSource<L extends Location | null | undefined>(location: L, base: SourcePosition): L {
    return transformLocationDeep(location, (point) => mapPointToSource(point, base));
}

function mapLocationToFragment<L extends Location | null | undefined>(location: L, base: SourcePosition): L {
    return transformLocationDeep(location, (point) => mapPointToFragment(point, base));
}

function describeNode<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    node: T['node'],
): FragmentContextNodeSource {
    const location = adapter.getNodeSourceCodeLocation(node) ?? null;

    if (adapter.isElementNode(node)) {
        return {
            tagName: adapter.getTagName(node),
            namespaceURI: adapter.getNamespaceURI(node),
            location,
        };
    }

    return { tagName: null, namespaceURI: null, location };
}

function describeContext<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    context: T['parentNode'] | null,
): FragmentContextSource | null {
    if (context == null) return null;

    const path: FragmentContextNodeSource[] = [];

    // A document or document-fragment context has no element ancestor chain; record just
    // the context node itself.
    if (!adapter.isElementNode(context)) {
        return { ...describeNode(adapter, context as T['node']), path };
    }

    let current: T['element'] | null = context;

    while (current != null && adapter.isElementNode(current)) {
        path.push(describeNode(adapter, current));
        current = adapter.getParentNode(current) as T['element'] | null;
    }

    const head = path[0]!;

    return {
        tagName: head.tagName,
        namespaceURI: head.namespaceURI,
        location: head.location,
        path,
    };
}

/**
 * Shifts one node's location graph in place.
 *
 * Parse5 builds an element location as a shallow clone of the start-tag token location with
 * `startTag` pointing back at that token location; the clone's `attrs` record is the same
 * object as `startTag.attrs`. Attribute locations are therefore shifted through `attrs`
 * exactly once, and `startTag` only gets its own six coordinates shifted (its `attrs` is the
 * already-shared record). The end-tag location is an independent clone with its own `attrs`.
 * This stays O(number of location objects) with no per-location allocation.
 */
function remapLocationGraphInPlace(location: ElementLocation | Location, base: SourcePosition): void {
    shiftCoordinatesInPlace(location, base);

    const elementLocation = location as ElementLocation;

    if (elementLocation.attrs) {
        for (const name of Object.keys(elementLocation.attrs)) {
            shiftCoordinatesInPlace(elementLocation.attrs[name], base);
        }
    }

    if (elementLocation.startTag) {
        shiftCoordinatesInPlace(elementLocation.startTag, base);
    }

    if (elementLocation.endTag) {
        // End-tag token locations carry their own attribute record (present for end tags
        // with attributes, which are reported as parse errors).
        const endTag = elementLocation.endTag as LocationWithAttributes;

        shiftCoordinatesInPlace(endTag, base);

        if (endTag.attrs) {
            for (const name of Object.keys(endTag.attrs)) {
                shiftCoordinatesInPlace(endTag.attrs[name], base);
            }
        }
    }
}

/**
 * Rewrites every location object in the fragment tree in place to source coordinates.
 */
function remapFragmentLocationsInPlace<T extends TreeAdapterTypeMap>(
    fragment: T['documentFragment'],
    adapter: TreeAdapter<T>,
    base: SourcePosition,
): void {
    // Explicit stack: fragment trees can be deeply nested (e.g. an unclosed `<x>` repeated
    // across a large fragment), so recursive walks would overflow the call stack.
    const stack: T['parentNode'][] = [fragment];

    while (stack.length > 0) {
        const container = stack.pop()!;

        for (const node of adapter.getChildNodes(container)) {
            const location = adapter.getNodeSourceCodeLocation(node);

            if (location) remapLocationGraphInPlace(location, base);

            if (adapter.isElementNode(node)) {
                stack.push(node);

                // The default adapter stores a `<template>`'s children in its separate
                // content fragment; other adapters (e.g. htmlparser2) expose that content
                // as a regular child. The content is visited exactly once: for the default
                // adapter the template's own child list is empty, and for adapters that nest
                // the content document as a child, that non-element document is not pushed
                // as a container while the explicit content push covers its children.
                if (adapter.getNamespaceURI(node) === NS.HTML && adapter.getTagName(node) === TN.TEMPLATE) {
                    stack.push(adapter.getTemplateContent(node));
                }
            }
        }
    }
}

function createSourceMapping(base: SourcePosition, context: FragmentContextSource | null): FragmentSourceMapping {
    return {
        start: base,
        context,
        mapPoint: (point) => mapPointToSource(point, base),
        mapLocation: (location) => mapLocationToSource(location, base),
        mapOffset: (fragmentOffset) => fragmentOffset + base.offset,
        toFragmentPoint: (sourcePoint) => mapPointToFragment(sourcePoint, base),
        toFragmentLocation: (location) => mapLocationToFragment(location, base),
        toFragmentOffset: (sourceOffset) => sourceOffset - base.offset,
        sliceSource: (source, location) => {
            const mapped = mapLocationToSource(location, base);
            return source.slice(mapped.startOffset, mapped.endOffset);
        },
    };
}

/**
 * Parses an HTML fragment in the context of an existing element and returns the fragment
 * together with source-document context information.
 *
 * This is the location-aware companion to {@link parseFragment}. The parser itself behaves
 * exactly like `parseFragment` (same context-driven insertion modes, tree correction and
 * tokenizer states); the addition is the {@link FragmentSourceMapping} that records the
 * fragment's position in the original document and the context element's source location and
 * ancestor path, so fragment-relative node, attribute and text ranges can be composed back
 * into original-document ranges.
 *
 * By default the returned nodes keep fragment-relative `sourceCodeLocation` objects, identical
 * to `parseFragment` with `sourceCodeLocationInfo: true`; use `source.mapLocation(loc)` (or
 * `source.start`) to map ranges. Pass `remapLocations: true` to have all attached locations
 * and parse-error ranges rewritten to source coordinates directly.
 *
 * @example
 *
 * ```ts
 * import { parse, parseFragmentWithSource, getSourcePosition } from 'parse5';
 *
 * // The original document the editor is working on.
 * const doc = '<table><tr><td>Hello</td></tr></table>';
 * const document = parse(doc, { sourceCodeLocationInfo: true });
 * const table = document.childNodes[0].childNodes[1].childNodes[0]; // <table>
 *
 * // The snippet the editor parsed in the table context (here a literal substring of doc).
 * const fragment = '<tr><td>Hello</td></tr>';
 * const start = getSourcePosition(doc, doc.indexOf(fragment));
 * const { fragment: nodes, source } = parseFragmentWithSource(table, fragment, {
 *     sourceStart: start,
 * });
 *
 * // Implicit tbody > tr > td; map the fragment-relative range back to doc coordinates.
 * const td = nodes.childNodes[0].childNodes[0].childNodes[0];
 * const loc = source.mapLocation(td.sourceCodeLocation);
 *
 * doc.slice(loc.startOffset, loc.endOffset); // '<td>Hello</td>'
 * ```
 *
 * @param fragmentContext Parsing context element, as for {@link parseFragment}.
 * @param html Input HTML fragment string.
 * @param options Parsing options plus {@link ParseFragmentWithSourceOptions.sourceStart}.
 * @returns The parsed fragment and its source mapping.
 */
export function parseFragmentWithSource<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap>(
    fragmentContext: T['parentNode'] | null,
    html: string,
    options?: ParseFragmentWithSourceOptions<T>,
): FragmentWithSource<T>;
export function parseFragmentWithSource<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap>(
    html: string,
    options?: ParseFragmentWithSourceOptions<T>,
): FragmentWithSource<T>;
export function parseFragmentWithSource<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap>(
    fragmentContext: T['parentNode'] | null | string,
    html?: string | ParseFragmentWithSourceOptions<T>,
    options?: ParseFragmentWithSourceOptions<T>,
): FragmentWithSource<T> {
    if (typeof fragmentContext === 'string') {
        options = html as ParseFragmentWithSourceOptions<T> | undefined;
        html = fragmentContext;
        fragmentContext = null;
    }

    const fragmentHtml = html as string;
    const opts: ParseFragmentWithSourceOptions<T> = options ?? {};
    const base = normalizeSourceStart(opts.sourceStart);
    const remap = opts.remapLocations === true;

    let onParseError: ParserErrorHandler | null = opts.onParseError ?? null;

    if (remap && onParseError !== null) {
        const userHandler = onParseError;

        onParseError = (error) => {
            shiftLocationFields(error, (point) => mapPointToSource(point, base));
            userHandler(error);
        };
    }

    // Spread the caller's options first so parse5's own defaults (applied by
    // `Parser.getFragmentParser`) are not overridden by explicit `undefined` values;
    // the two source-entry-specific fields are simply ignored by the parser.
    const parserOptions: ParserOptions<T> = {
        ...opts,
        // This entry's purpose is source ranges; locations are on unless explicitly disabled.
        sourceCodeLocationInfo: opts.sourceCodeLocationInfo ?? true,
        onParseError,
    };

    const parser = Parser.getFragmentParser(fragmentContext as T['parentNode'] | null | undefined, parserOptions);

    parser.tokenizer.write(fragmentHtml, true);

    const fragment = parser.getFragment();
    const adapter = parser.treeAdapter;
    const context = describeContext(adapter, fragmentContext as T['parentNode'] | null);
    const source = createSourceMapping(base, context);

    if (remap && parser.options.sourceCodeLocationInfo) {
        remapFragmentLocationsInPlace(fragment, adapter, base);
    }

    return { fragment, source };
}

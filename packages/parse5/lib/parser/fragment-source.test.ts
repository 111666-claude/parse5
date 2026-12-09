import { describe, it, assert } from 'vitest';
import {
    parse,
    parseFragment,
    parseFragmentWithSource,
    getSourcePosition,
    serialize,
    defaultTreeAdapter,
    type TreeAdapter,
    type TreeAdapterTypeMap,
    type DefaultTreeAdapterMap,
    type Token,
    type ParserError,
} from 'parse5';
import { generateTestsForEachTreeAdapter, getSubstringByLineCol } from 'parse5-test-utils/utils/common.js';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

type DElement = DefaultTreeAdapterMap['element'];
type DText = DefaultTreeAdapterMap['textNode'];
type DTemplate = DefaultTreeAdapterMap['template'];
type DChild = DefaultTreeAdapterMap['childNode'];

/** Returns a default-adapter child by index, failing the test with a clear message when absent. */
function dChild(parent: DefaultTreeAdapterMap['parentNode'], index: number): DChild {
    const node = defaultTreeAdapter.getChildNodes(parent)[index];
    assert.ok(node, `Expected child at index ${index}`);
    return node;
}

interface LocationVisit<T extends TreeAdapterTypeMap> {
    node: T['node'];
    location: Token.Location;
    kind: 'node' | 'attr' | 'startTag' | 'endTag';
    name?: string;
}

/** Iterates every location object reachable from a fragment/root, including nested ones. */
function forEachLocation<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    root: T['parentNode'],
    visit: (info: LocationVisit<T>) => void,
): void {
    const stack: T['parentNode'][] = [root];

    while (stack.length > 0) {
        const container = stack.pop()!;

        for (const node of adapter.getChildNodes(container)) {
            const location = adapter.getNodeSourceCodeLocation(node) as Token.ElementLocation | null | undefined;

            if (location) {
                visit({ node, location, kind: 'node' });

                if (location.attrs) {
                    for (const name of Object.keys(location.attrs)) {
                        visit({ node, location: location.attrs[name], kind: 'attr', name });
                    }
                }

                if (location.startTag) visit({ node, location: location.startTag, kind: 'startTag' });
                if (location.endTag) visit({ node, location: location.endTag, kind: 'endTag' });
            }

            if (adapter.isElementNode(node)) {
                stack.push(node);

                // Mirror the serializer: HTML <template> children live in its content fragment.
                if (adapter.getNamespaceURI(node) === HTML_NS && adapter.getTagName(node) === 'template') {
                    stack.push(adapter.getTemplateContent(node));
                }
            }
        }
    }
}

function findElement<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    root: T['parentNode'],
    tagName: string,
): T['element'] | null {
    const stack: T['parentNode'][] = [root];

    while (stack.length > 0) {
        const container = stack.pop()!;

        for (const node of adapter.getChildNodes(container)) {
            if (adapter.isElementNode(node)) {
                if (adapter.getTagName(node) === tagName) {
                    return node;
                }

                stack.push(node);

                if (adapter.getNamespaceURI(node) === HTML_NS && adapter.getTagName(node) === 'template') {
                    stack.push(adapter.getTemplateContent(node));
                }
            }
        }
    }

    return null;
}

/** Collects the coordinate tuples of every location in traversal order. */
function collectCoordinates<T extends TreeAdapterTypeMap>(adapter: TreeAdapter<T>, root: T['parentNode']): number[][] {
    const coordinates: number[][] = [];

    forEachLocation(adapter, root, ({ location }) => {
        coordinates.push([
            location.startLine,
            location.startCol,
            location.startOffset,
            location.endLine,
            location.endCol,
            location.endOffset,
        ]);
    });

    return coordinates;
}

function assertLocationMapsToSource(
    doc: string,
    fragment: string,
    base: { offset: number; line: number; col: number },
    relative: Token.Location,
    mapped: Token.Location,
): void {
    // Offset composition is a pure UTF-16 shift.
    assert.strictEqual(mapped.startOffset, base.offset + relative.startOffset);
    assert.strictEqual(mapped.endOffset, base.offset + relative.endOffset);
    assert.ok(mapped.startOffset >= 0 && mapped.endOffset <= doc.length);

    // The mapped range slices the source document to exactly the fragment-relative range.
    assert.strictEqual(
        doc.slice(mapped.startOffset, mapped.endOffset),
        fragment.slice(relative.startOffset, relative.endOffset),
    );

    // Line/column composition round-trips through the same line/column convention used by the
    // existing location-info test helpers.
    const docLines = doc.split(/\r?\n/g);
    const fragmentLines = fragment.split(/\r?\n/g);

    assert.strictEqual(getSubstringByLineCol(docLines, mapped), getSubstringByLineCol(fragmentLines, relative));
}

function parseContextDocument<T extends TreeAdapterTypeMap>(
    adapter: TreeAdapter<T>,
    doc: string,
    tagName: string,
): T['element'] {
    const document = parse(doc, { treeAdapter: adapter, sourceCodeLocationInfo: true }) as T['parentNode'];
    const context = findElement(adapter, document, tagName);
    assert.ok(context, `Expected <${tagName}> context in ${doc}`);
    return context;
}

describe('parseFragmentWithSource', () => {
    it('exports the new entry point and coordinate helper', () => {
        assert.strictEqual(typeof parseFragmentWithSource, 'function');
        assert.strictEqual(typeof getSourcePosition, 'function');
    });

    it('works with the string-only overload and an identity base', () => {
        const html = '<div class="a">Hi &amp; bye</div>';
        const result = parseFragmentWithSource(html, { sourceCodeLocationInfo: true });

        assert.ok(result.fragment);
        assert.strictEqual(result.source.context, null);
        assert.deepStrictEqual(result.source.start, { offset: 0, line: 1, col: 1 });

        const expected = parseFragment(html, { sourceCodeLocationInfo: true });

        assert.strictEqual(serialize(result.fragment), serialize(expected));
        assert.deepStrictEqual(
            collectCoordinates(defaultTreeAdapter, result.fragment),
            collectCoordinates(defaultTreeAdapter, expected),
        );

        const div = defaultTreeAdapter.getChildNodes(result.fragment)[0];
        const location = defaultTreeAdapter.getNodeSourceCodeLocation(div) as Token.ElementLocation;

        // The pure mapping returns equivalent coordinates for the identity base.
        assert.deepStrictEqual(result.source.mapLocation(location), location);
        assert.strictEqual(result.source.mapOffset(location.startOffset), location.startOffset);
        assert.deepStrictEqual(result.source.toFragmentLocation(result.source.mapLocation(location)), location);
    });

    it('accepts an explicit null context and omits options', () => {
        const result = parseFragmentWithSource(null, '<p>Hello</p>');

        assert.strictEqual(serialize(result.fragment), '<p>Hello</p>');
        assert.strictEqual(result.source.context, null);
        assert.deepStrictEqual(result.source.start, { offset: 0, line: 1, col: 1 });

        // The entry enables location info by default.
        const p = defaultTreeAdapter.getChildNodes(result.fragment)[0];
        assert.ok(defaultTreeAdapter.getNodeSourceCodeLocation(p));
    });

    it('rejects an invalid sourceStart', () => {
        assert.throws(
            () => parseFragmentWithSource('<p>x</p>', { sourceStart: { offset: -1, line: 1, col: 1 } }),
            /sourceStart/,
        );
        assert.throws(
            () => parseFragmentWithSource('<p>x</p>', { sourceStart: { offset: 0, line: 0, col: 1 } }),
            /sourceStart/,
        );
    });

    it('computes parse5-compatible line/column positions from offsets', () => {
        // Indices: 0 'a', 1 'b', 2 LF, 3 'c', 4 'd', 5 CR, 6 LF, 7 'e', 8 'f', 9 LF, 10 'g', 11 'h'.
        const source = 'ab\ncd\r\nef\ngh';
        assert.deepStrictEqual(getSourcePosition(source, 0), { offset: 0, line: 1, col: 1 });
        assert.deepStrictEqual(getSourcePosition(source, 1), { offset: 1, line: 1, col: 2 });
        // An offset pointing at a line-break unit reports that unit's column on the current line.
        assert.deepStrictEqual(getSourcePosition(source, 2), { offset: 2, line: 1, col: 3 });
        // The first unit after the LF starts the next line at column 1.
        assert.deepStrictEqual(getSourcePosition(source, 3), { offset: 3, line: 2, col: 1 });
        // The CRLF pair at indices 5-6 counts as a single break; `e` at index 7 starts line 3.
        assert.deepStrictEqual(getSourcePosition(source, 7), { offset: 7, line: 3, col: 1 });
        assert.deepStrictEqual(getSourcePosition(source, 8), { offset: 8, line: 3, col: 2 });
        // The LF at index 9 ends line 3; `g` at index 10 starts line 4.
        assert.deepStrictEqual(getSourcePosition(source, 10), { offset: 10, line: 4, col: 1 });
        assert.deepStrictEqual(getSourcePosition(source, 11), { offset: 11, line: 4, col: 2 });
        // The end position is one column after the last unit.
        assert.deepStrictEqual(getSourcePosition(source, 999), {
            offset: source.length,
            line: 4,
            col: 3,
        });

        // A lone CR (not followed by LF) is itself a line break.
        assert.deepStrictEqual(getSourcePosition('a\rb', 2), { offset: 2, line: 2, col: 1 });
    });

    it('composes table context ranges with implicit tbody, attributes, text and character references', () => {
        const fragment = '<tr class="row"><td title="A &amp; B">Hello &amp; world</td><td>&#65;&#x42;</td></tr>';
        const doc = `<table>${fragment}</table>`;
        const table = parseContextDocument(defaultTreeAdapter, doc, 'table');
        const baseOffset = doc.indexOf(fragment);
        const start = getSourcePosition(doc, baseOffset);

        assert.deepStrictEqual(start, { offset: baseOffset, line: 1, col: baseOffset + 1 });

        const result = parseFragmentWithSource(table, fragment, {
            sourceStart: start,
            sourceCodeLocationInfo: true,
        });

        // Structure is the table-context parse: an implicit tbody wraps the row.
        const tbody = dChild(result.fragment, 0) as DElement;
        assert.strictEqual(defaultTreeAdapter.getTagName(tbody), 'tbody');
        // Implicitly created nodes have no location.
        assert.strictEqual(defaultTreeAdapter.getNodeSourceCodeLocation(tbody), null);

        const tr = dChild(tbody, 0) as DElement;
        assert.strictEqual(defaultTreeAdapter.getTagName(tr), 'tr');

        // Every node, attribute and nested tag location composes to an exact source range.
        forEachLocation(defaultTreeAdapter, result.fragment, ({ location }) => {
            const mapped = result.source.mapLocation(location);
            assertLocationMapsToSource(doc, fragment, start, location, mapped);
        });

        const trLocation = defaultTreeAdapter.getNodeSourceCodeLocation(tr) as Token.ElementLocation;
        assert.strictEqual(fragment.slice(trLocation.startOffset, trLocation.endOffset), fragment);

        const firstTd = dChild(tr, 0) as DElement;
        const tdLocation = defaultTreeAdapter.getNodeSourceCodeLocation(firstTd) as Token.ElementLocation;

        // Element range (including the entity inside the text and the attribute).
        assert.strictEqual(
            fragment.slice(tdLocation.startOffset, tdLocation.endOffset),
            '<td title="A &amp; B">Hello &amp; world</td>',
        );
        assert.strictEqual(
            doc.slice(start.offset + tdLocation.startOffset, start.offset + tdLocation.endOffset),
            '<td title="A &amp; B">Hello &amp; world</td>',
        );

        // Attribute range covers the whole name="value" source span, including the entity.
        const titleAttr = tdLocation.attrs!['title'];
        assert.ok(titleAttr);
        assert.strictEqual(fragment.slice(titleAttr.startOffset, titleAttr.endOffset), 'title="A &amp; B"');
        assert.strictEqual(
            doc.slice(start.offset + titleAttr.startOffset, start.offset + titleAttr.endOffset),
            'title="A &amp; B"',
        );

        // Text range spans the raw character reference rather than the decoded value.
        const textNode = dChild(firstTd, 0) as DText;
        const textLocation = defaultTreeAdapter.getNodeSourceCodeLocation(textNode) as Token.Location;
        assert.strictEqual(textNode.value, 'Hello & world');
        assert.strictEqual(fragment.slice(textLocation.startOffset, textLocation.endOffset), 'Hello &amp; world');

        // Numeric/hex references in the second cell are covered by its text range.
        const secondTd = dChild(tr, 1) as DElement;
        const secondText = dChild(secondTd, 0) as DText;
        const secondLoc = defaultTreeAdapter.getNodeSourceCodeLocation(secondText) as Token.Location;
        assert.strictEqual(secondText.value, 'AB');
        assert.strictEqual(fragment.slice(secondLoc.startOffset, secondLoc.endOffset), '&#65;&#x42;');

        // Context source information anchors the mapping to the original document.
        assert.strictEqual(result.source.context?.tagName, 'table');
        assert.strictEqual(result.source.context?.namespaceURI, HTML_NS);
        assert.deepStrictEqual(
            result.source.context?.path.map((entry) => entry.tagName),
            ['table', 'body', 'html'],
        );

        const contextLocation = result.source.context!.location as Token.ElementLocation;
        assert.ok(contextLocation.startTag);
        assert.strictEqual(
            doc.slice(contextLocation.startTag.startOffset, contextLocation.startTag.endOffset),
            '<table>',
        );
        assert.strictEqual(contextLocation.startTag?.startOffset, 0);
        assert.strictEqual(contextLocation.startTag?.endOffset, '<table>'.length);

        // The context location is already in source coordinates and is not shifted by the mapping.
        assert.strictEqual(result.source.mapOffset(0), start.offset);
    });

    it('maps line and column across newlines, CRLF and surrogate pairs from a mid-line base', () => {
        const fragment = '<tr>\n  <td>a 😀 &amp; b</td>\r\n  <td>&#65;</td>\n</tr>';
        const doc = `<table><caption>x</caption>${fragment}</table>`;
        const table = parseContextDocument(defaultTreeAdapter, doc, 'table');
        const start = getSourcePosition(doc, doc.indexOf(fragment));

        // The fragment starts on line 1 after `</caption>`: a mid-line column base.
        assert.strictEqual(start.line, 1);
        assert.ok(start.col > 1);

        const result = parseFragmentWithSource(table, fragment, { sourceStart: start });

        let checked = 0;
        forEachLocation(defaultTreeAdapter, result.fragment, ({ location }) => {
            const mapped = result.source.mapLocation(location);
            assertLocationMapsToSource(doc, fragment, start, location, mapped);
            checked++;
        });
        assert.ok(checked > 10, `Expected many locations to be checked, got ${checked}`);

        // The emoji is a surrogate pair: offset arithmetic stays in UTF-16 units and the
        // text range still slices the raw source.
        const td = findElement(defaultTreeAdapter, result.fragment, 'td');
        assert.ok(td);
        const textNode = dChild(td, 0) as DText;
        const textLoc = defaultTreeAdapter.getNodeSourceCodeLocation(textNode) as Token.Location;
        assert.strictEqual(textNode.value, 'a 😀 & b');
        assert.strictEqual(fragment.slice(textLoc.startOffset, textLoc.endOffset), 'a 😀 &amp; b');

        const mappedText = result.source.mapLocation(textLoc);
        assert.strictEqual(doc.slice(mappedText.startOffset, mappedText.endOffset), 'a 😀 &amp; b');
        assert.strictEqual(mappedText.startLine, start.line + textLoc.startLine - 1);
    });

    it('keeps default fragment-relative locations identical to parseFragment', () => {
        const contexts: Array<[string, string]> = [
            ['table', '<tr><td>Shake &amp; baby</td></tr>'],
            ['select', '<option value="1">One</option><option>Two</option>'],
            ['svg', '<path d="M0 0" fill="red"/><circle cx="1" cy="2"/>'],
        ];

        for (const [contextTag, fragment] of contexts) {
            const contextDoc = parse(`<${contextTag}></${contextTag}>`, {
                sourceCodeLocationInfo: true,
            });
            const context = findElement(defaultTreeAdapter, contextDoc, contextTag)!;

            const viaNew = parseFragmentWithSource(context, fragment, {
                sourceCodeLocationInfo: true,
            });
            const viaOld = parseFragment(context, fragment, { sourceCodeLocationInfo: true });

            assert.strictEqual(
                serialize(viaNew.fragment),
                serialize(viaOld),
                `serialized output mismatch for ${contextTag}`,
            );
            assert.deepStrictEqual(
                collectCoordinates(defaultTreeAdapter, viaNew.fragment),
                collectCoordinates(defaultTreeAdapter, viaOld),
                `location coordinates mismatch for ${contextTag}`,
            );
        }
    });

    it('remaps attached locations and error ranges in place when remapLocations is enabled', () => {
        const fragment = '<tr><td title="a">x &amp; y</td></tr>';
        const doc = `<table>${fragment}</table>`;
        const table = parseContextDocument(defaultTreeAdapter, doc, 'table');
        const start = getSourcePosition(doc, doc.indexOf(fragment));

        const errors: ParserError[] = [];
        const result = parseFragmentWithSource(table, fragment, {
            sourceStart: start,
            remapLocations: true,
            onParseError: (error) => errors.push(error),
        });

        // Every attached location (including nested tag/attr locations) is now absolute.
        forEachLocation(defaultTreeAdapter, result.fragment, ({ location }) => {
            assert.strictEqual(
                doc.slice(location.startOffset, location.endOffset),
                fragment.slice(location.startOffset - start.offset, location.endOffset - start.offset),
            );
            assert.ok(location.startOffset >= start.offset);
        });

        // The mapping helper still converts a fragment-relative location and back.
        const relative = parseFragmentWithSource(table, fragment, { sourceStart: start }).source;
        const td = findElement(defaultTreeAdapter, result.fragment, 'td');
        assert.ok(td);
        const absoluteLoc = defaultTreeAdapter.getNodeSourceCodeLocation(td) as Token.ElementLocation;
        const back = relative.toFragmentLocation(absoluteLoc);
        assert.strictEqual(back.startOffset, absoluteLoc.startOffset - start.offset);
        assert.strictEqual(back.endOffset, absoluteLoc.endOffset - start.offset);
        assert.deepStrictEqual(relative.mapLocation(back), absoluteLoc);
    });

    it('reports deterministic, composable error ranges for truncated and invalid input', () => {
        const tableDoc = parse('<table></table>', { sourceCodeLocationInfo: true });
        const table = findElement(defaultTreeAdapter, tableDoc, 'table')!;
        const start = { offset: 100, line: 3, col: 12 };

        const cases = [
            '<table><tr><td>abc',
            '<div data-x="abc',
            '<!-- truncated comment',
            '<td>x &amp',
            '<table><tr><td>x</td>',
            '<p>ok &unknown; tail',
        ];

        for (const fragment of cases) {
            const runDefault = (): ParserError[] => {
                const errors: ParserError[] = [];
                parseFragmentWithSource(table, fragment, {
                    sourceStart: start,
                    onParseError: (error) => errors.push({ ...error }),
                });
                return errors;
            };

            const first = runDefault();
            const second = runDefault();
            assert.deepStrictEqual(first, second, `non-deterministic errors for ${fragment}`);

            // Default-mode errors are exactly the fragment-relative ranges parseFragment emits.
            const legacyErrors: ParserError[] = [];
            parseFragment(table, fragment, {
                sourceCodeLocationInfo: true,
                onParseError: (error) => legacyErrors.push({ ...error }),
            });
            assert.deepStrictEqual(first, legacyErrors, `error mismatch vs parseFragment for ${fragment}`);

            // Remapped errors compose with the same base.
            const remappedErrors: ParserError[] = [];
            const result = parseFragmentWithSource(table, fragment, {
                sourceStart: start,
                remapLocations: true,
                onParseError: (error) => remappedErrors.push({ ...error }),
            });

            assert.strictEqual(remappedErrors.length, first.length);

            const mapping = result.source;
            first.forEach((error, index) => {
                const mapped = mapping.mapLocation(error);
                const remapped = remappedErrors[index]!;

                // The pure mapping preserves error-specific fields such as `code`.
                assert.strictEqual(mapped.code, error.code);
                assert.strictEqual(remapped.code, error.code);

                assert.strictEqual(remapped.startOffset, mapped.startOffset);
                assert.strictEqual(remapped.endOffset, mapped.endOffset);
                assert.strictEqual(remapped.startLine, mapped.startLine);
                assert.strictEqual(remapped.startCol, mapped.startCol);

                // Error ranges always stay inside the composed document coordinate space.
                assert.ok(remapped.startOffset >= start.offset - 1);
                assert.ok(remapped.endOffset <= start.offset + fragment.length + 1);
            });

            // Truncated input still yields a complete tree; in remap mode every range is in
            // source coordinates and stays within the composed fragment span.
            forEachLocation(defaultTreeAdapter, result.fragment, ({ location }) => {
                assert.ok(location.startOffset >= start.offset);
                assert.ok(location.endOffset <= start.offset + fragment.length);
            });
        }
    });

    it('maps comment ranges and matches parseFragment for doctype tokens', () => {
        const fragment = '<!-- a comment --><!doctype html><p>x</p>';
        const doc = `<div>${fragment}</div>`;
        const div = parseContextDocument(defaultTreeAdapter, doc, 'div');
        const start = getSourcePosition(doc, doc.indexOf(fragment));

        const result = parseFragmentWithSource(div, fragment, { sourceStart: start });
        const legacy = parseFragment(div, fragment, { sourceCodeLocationInfo: true });

        // A doctype token in fragment mode is recorded on the parser's mock document and is
        // not part of the returned fragment; the new entry must match parseFragment exactly.
        assert.strictEqual(serialize(result.fragment), serialize(legacy));
        assert.deepStrictEqual(
            result.fragment.childNodes.map((node) => node.nodeName),
            ['#comment', 'p'],
        );

        const comment = defaultTreeAdapter.getChildNodes(result.fragment)[0];
        assert.ok(defaultTreeAdapter.isCommentNode(comment));
        const commentLoc = defaultTreeAdapter.getNodeSourceCodeLocation(comment) as Token.Location;
        assert.strictEqual(fragment.slice(commentLoc.startOffset, commentLoc.endOffset), '<!-- a comment -->');

        const mappedComment = result.source.mapLocation(commentLoc);
        assert.strictEqual(doc.slice(mappedComment.startOffset, mappedComment.endOffset), '<!-- a comment -->');
    });

    it('handles <template> content locations', () => {
        const fragment = '<template><p>inside</p></template>';
        const result = parseFragmentWithSource(fragment, { sourceCodeLocationInfo: true });
        const template = dChild(result.fragment, 0) as DTemplate;
        const content = defaultTreeAdapter.getTemplateContent(template);
        const p = dChild(content, 0);

        const templateLoc = defaultTreeAdapter.getNodeSourceCodeLocation(template) as Token.ElementLocation;
        const pLoc = defaultTreeAdapter.getNodeSourceCodeLocation(p) as Token.Location;

        assert.strictEqual(
            fragment.slice(templateLoc.startOffset, templateLoc.endOffset),
            '<template><p>inside</p></template>',
        );
        assert.strictEqual(fragment.slice(pLoc.startOffset, pLoc.endOffset), '<p>inside</p>');

        // The remap pass descends into template content.
        const remapped = parseFragmentWithSource(fragment, { remapLocations: true });
        const remappedTemplate = dChild(remapped.fragment, 0) as DTemplate;
        const remappedContent = defaultTreeAdapter.getTemplateContent(remappedTemplate);
        const remappedP = dChild(remappedContent, 0);
        const remappedPLoc = defaultTreeAdapter.getNodeSourceCodeLocation(remappedP) as Token.Location;
        // Identity base: coordinates unchanged.
        assert.strictEqual(remappedPLoc.startOffset, pLoc.startOffset);
    });

    function buildLargeTableFragment(targetBytes: number): string {
        const unit = '<tr><td>cell data &amp; more</td><td><b>bold</b></td></tr>';
        const wrapperLength = '<tbody></tbody>'.length;
        const rows = Math.max(1, Math.floor((targetBytes - wrapperLength) / unit.length));
        return `<tbody>${unit.repeat(rows)}</tbody>`;
    }

    it('completes a 16 MiB fragment within the acceptance time budget', () => {
        const fragment = buildLargeTableFragment(16 * 1024 * 1024);
        assert.ok(fragment.length >= 16 * 1024 * 1024 - 64);

        const tableDoc = parse('<table></table>', { sourceCodeLocationInfo: true });
        const table = findElement(defaultTreeAdapter, tableDoc, 'table')!;

        const started = performance.now();
        const result = parseFragmentWithSource(table, fragment, { sourceCodeLocationInfo: true });
        const elapsed = performance.now() - started;

        assert.ok(elapsed < 5000, `16 MiB fragment took ${elapsed.toFixed(0)}ms`);
        assert.ok(defaultTreeAdapter.getChildNodes(result.fragment).length > 0);

        // The first row's ranges still compose exactly after the large parse.
        const tbody = dChild(result.fragment, 0) as DElement;
        const tr = dChild(tbody, 0) as DElement;
        const trLoc = defaultTreeAdapter.getNodeSourceCodeLocation(tr) as Token.ElementLocation;
        assert.strictEqual(fragment.slice(trLoc.startOffset, trLoc.endOffset).startsWith('<tr>'), true);
    }, 30000);

    it('remapping the location graph of a 16 MiB fragment stays within the time budget', () => {
        const fragment = buildLargeTableFragment(16 * 1024 * 1024);
        const tableDoc = parse('<table></table>', { sourceCodeLocationInfo: true });
        const table = findElement(defaultTreeAdapter, tableDoc, 'table')!;
        const start = getSourcePosition(fragment, 0);

        const started = performance.now();
        const remapped = parseFragmentWithSource(table, fragment, {
            sourceStart: start,
            remapLocations: true,
        });
        const elapsed = performance.now() - started;

        assert.ok(elapsed < 5000, `16 MiB remap took ${elapsed.toFixed(0)}ms`);
        assert.ok(defaultTreeAdapter.getChildNodes(remapped.fragment).length > 0);

        // Every shifted range still slices the fragment at the composed coordinates (identity base).
        const tbody = dChild(remapped.fragment, 0) as DElement;
        const tr = dChild(tbody, 0) as DElement;
        const trLoc = defaultTreeAdapter.getNodeSourceCodeLocation(tr) as Token.ElementLocation;
        assert.strictEqual(
            fragment.slice(trLoc.startOffset, trLoc.endOffset),
            '<tr><td>cell data &amp; more</td><td><b>bold</b></td></tr>',
        );
    }, 30000);
});

// Cross-adapter coverage: the mapping pass and parity must work with the htmlparser2
// tree adapter as well as the default adapter.
generateTestsForEachTreeAdapter('parseFragmentWithSource across tree adapters', (treeAdapter) => {
    it('maps table/select/svg contexts with precise ranges and matches parseFragment output', () => {
        const scenarios: Array<{ tag: string; fragment: string; namespace: string }> = [
            {
                tag: 'table',
                fragment: '<tr><td class="c">A &amp; B</td><td title="t">C&#68;</td></tr>',
                namespace: HTML_NS,
            },
            {
                tag: 'select',
                fragment: '<option value="1">One &amp; one</option><optgroup label="g"><option>Two</option></optgroup>',
                namespace: HTML_NS,
            },
            {
                tag: 'svg',
                fragment: '<path d="M0 0L10 10" fill="red"/><circle cx="1" cy="2"/>',
                namespace: SVG_NS,
            },
        ];

        for (const scenario of scenarios) {
            const doc = `<${scenario.tag}>${scenario.fragment}</${scenario.tag}>`;
            const context = parseContextDocument(treeAdapter, doc, scenario.tag);
            const base = getSourcePosition(doc, doc.indexOf(scenario.fragment));

            const result = parseFragmentWithSource(context, scenario.fragment, {
                treeAdapter,
                sourceStart: base,
                sourceCodeLocationInfo: true,
            });

            const legacy = parseFragment(context, scenario.fragment, {
                treeAdapter,
                sourceCodeLocationInfo: true,
            });

            assert.strictEqual(
                serialize(result.fragment, { treeAdapter }),
                serialize(legacy, { treeAdapter }),
                `tree mismatch for ${scenario.tag}`,
            );

            assert.strictEqual(result.source.context?.namespaceURI, scenario.namespace);

            let checked = 0;
            forEachLocation(treeAdapter, result.fragment, ({ location }) => {
                const mapped = result.source.mapLocation(location);
                assertLocationMapsToSource(doc, scenario.fragment, base, location, mapped);
                checked++;
            });
            assert.ok(checked > 0, `no locations checked for ${scenario.tag}`);

            // In-place remap mode works with the adapter's location storage too.
            const remapped = parseFragmentWithSource(context, scenario.fragment, {
                treeAdapter,
                sourceStart: base,
                remapLocations: true,
            });

            forEachLocation(treeAdapter, remapped.fragment, ({ location }) => {
                assert.strictEqual(
                    doc.slice(location.startOffset, location.endOffset),
                    scenario.fragment.slice(location.startOffset - base.offset, location.endOffset - base.offset),
                    `remapped range mismatch for ${scenario.tag}`,
                );
            });
        }
    });

    it('preserves fragment output for character references and truncated input', () => {
        const fragment = '<table><tr><td>X &amp; Y &#65;</td></tr>';
        const doc = `<table>${fragment}</table>`;
        const context = parseContextDocument(treeAdapter, doc, 'table');
        const base = getSourcePosition(doc, doc.indexOf(fragment));

        const result = parseFragmentWithSource(context, fragment, {
            treeAdapter,
            sourceStart: base,
        });

        const legacy = parseFragment(context, fragment, { treeAdapter, sourceCodeLocationInfo: true });
        assert.strictEqual(serialize(result.fragment, { treeAdapter }), serialize(legacy, { treeAdapter }));

        forEachLocation(treeAdapter, result.fragment, ({ location }) => {
            const mapped = result.source.mapLocation(location);
            assertLocationMapsToSource(doc, fragment, base, location, mapped);
        });

        // Truncated entity/comment input must not throw and must keep bounded ranges.
        for (const truncated of ['<td>x &amp', '<!-- oops', '<tr><td>z']) {
            const errors: ParserError[] = [];
            const truncatedResult = parseFragmentWithSource(context, truncated, {
                treeAdapter,
                sourceStart: base,
                remapLocations: true,
                onParseError: (error) => errors.push(error),
            });

            forEachLocation(treeAdapter, truncatedResult.fragment, ({ location }) => {
                assert.ok(location.startOffset >= base.offset);
                assert.ok(location.endOffset <= base.offset + truncated.length);
            });

            for (const error of errors) {
                assert.ok(error.startOffset >= base.offset);
                assert.ok(error.endOffset <= base.offset + truncated.length + 1);
            }
        }
    });
});

/* oxlint-disable typescript/no-unsafe-declaration-merging, typescript/explicit-module-boundary-types -- The stream merges event overloads into the class and uses any in its end override. */
import { Writable } from 'node:stream';
import { Parser, type ParserOptions, type TreeAdapterTypeMap, type DefaultTreeAdapterMap, type Token } from 'parse5';

/**
 * A verifiable snapshot of a {@link ParserStream} at cancellation time.
 *
 * The offsets are UTF-16 code-unit indices into the input strings written to the stream
 * (the same indexing as JavaScript strings), so a surrogate pair counts as two units.
 * Chunks still queued in the Writable buffer (backpressure) are not counted.
 */
export interface ParserStreamCancelResult<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> {
    /** Number of UTF-16 code units of input consumed by the tokenizer when cancellation happened. */
    consumedOffset: number;
    /** The last token fully emitted to the tree builder before cancellation; `null` if none was emitted. */
    lastToken: Token.Token | null;
    /** The partial document tree built so far. It stays owned by the stream's parser and can be serialized with `serialize`. */
    document: T['document'];
}

const TOKEN_HANDLER_NAMES = [
    'onStartTag',
    'onEndTag',
    'onComment',
    'onDoctype',
    'onCharacter',
    'onNullCharacter',
    'onWhitespaceCharacter',
] as const;

type TokenHandlerName = (typeof TOKEN_HANDLER_NAMES)[number];

/**
 * Streaming HTML parser with scripting support.
 * A [writable stream](https://nodejs.org/api/stream.html#stream_class_stream_writable).
 *
 * @example
 *
 * ```js
 * const ParserStream = require('parse5-parser-stream');
 * const http = require('http');
 * const { finished } = require('node:stream');
 *
 * // Fetch the page content and obtain it's <head> node
 * http.get('http://inikulin.github.io/parse5/', res => {
 *     const parser = new ParserStream();
 *
 *     finished(parser, () => {
 *         console.log(parser.document.childNodes[1].childNodes[0].tagName); //> 'head'
 *     });
 *
 *     res.pipe(parser);
 * });
 * ```
 *
 */
export class ParserStream<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> extends Writable {
    static getFragmentStream<T extends TreeAdapterTypeMap>(
        fragmentContext?: T['parentNode'] | null,
        options?: ParserOptions<T>,
    ): ParserStream<T> {
        const parser = Parser.getFragmentParser(fragmentContext, options);
        const stream = new ParserStream(options, parser);
        return stream;
    }

    private lastChunkWritten = false;
    private writeCallback: undefined | (() => void) = undefined;

    private readonly pendingHtmlInsertions: string[] = [];
    /** Whether {@link cancel} (or a terminating {@link destroy}) has run. */
    private cancelled = false;
    /** Cached result so repeated cancellation is stable and returns the same snapshot. */
    private cancelResult: ParserStreamCancelResult<T> | null = null;
    /** The most recent token handed to the tree builder; the last *complete* token at cancellation. */
    private lastCompleteToken: Token.Token | null = null;

    /** The resulting document node. */
    public get document(): T['document'] {
        return this.parser.document;
    }
    public getFragment(): T['documentFragment'] {
        return this.parser.getFragment();
    }

    /**
     * Absolute UTF-16 code-unit offset of the parsing frontier. Reflects the consumed input even
     * before cancellation; after {@link cancel} it stays fixed at the cancellation offset.
     */
    public get consumedOffset(): number {
        return this.cancelResult?.consumedOffset ?? this.parser.tokenizer.getConsumedOffset();
    }

    /** The last token fully emitted to the tree builder, or `null` before the first token. */
    public get lastToken(): Token.Token | null {
        return this.cancelResult?.lastToken ?? this.lastCompleteToken;
    }

    /**
     * Synchronously delivers buffered character tokens to the tree builder without ending the input stream.
     * Incomplete tags and character references are retained for subsequent writes. This does not resume a
     * suspended script or process queued writes, and must not be called from a parser callback.
     *
     * Flushing splits character-token runs. Their source locations do not extend through subsequently
     * ignored input, such as CDATA delimiters or the leading newline in a `pre` element, so text-node
     * source ranges can differ from parsing without flushing.
     *
     * @example
     *
     * ```js
     * const stream = new ParserStream();
     * stream.write('<p>hello');
     * stream.flushCharacters();
     * // The paragraph's text is now available in `stream.document`.
     * stream.end(' world</p>');
     * ```
     */
    public flushCharacters(): void {
        this.parser.tokenizer.flushCharacters();
    }

    /**
     * @param options Parsing options.
     */
    constructor(
        options?: ParserOptions<T>,
        public parser = new Parser<T>(options),
    ) {
        super({ decodeStrings: false });

        const resume = (): void => {
            // Cancellation is terminal: a script handler that finishes asynchronously after
            // cancel() must not replay document.write() insertions or resume the tokenizer.
            if (this.cancelled) {
                return;
            }

            for (let i = this.pendingHtmlInsertions.length - 1; i >= 0; i--) {
                this.parser.tokenizer.insertHtmlAtCurrentPos(this.pendingHtmlInsertions[i]);
            }

            this.pendingHtmlInsertions.length = 0;

            //NOTE: keep parsing if we don't wait for the next input chunk
            this.parser.tokenizer.resume(this.writeCallback);
        };

        const documentWrite = (html: string): void => {
            if (!this.parser.stopped && !this.cancelled) {
                this.pendingHtmlInsertions.push(html);
            }
        };

        const scriptHandler = (scriptElement: T['element']): void => {
            if (this.listenerCount('script') > 0) {
                this.parser.tokenizer.pause();
                this.emit('script', scriptElement, documentWrite, resume);
            }
        };

        this.parser.scriptHandler = scriptHandler;

        this._trackLastToken();
    }

    /**
     * Records every token the tokenizer hands to the parser. The parser instance is the tokenizer's
     * handler, so wrapping its handler methods (instead of touching the tokenizer) captures the last
     * *complete* token without changing parsing behavior.
     */
    private _trackLastToken(): void {
        const handler = this.parser as unknown as Record<TokenHandlerName, (token: Token.Token) => void>;

        for (const name of TOKEN_HANDLER_NAMES) {
            const original = handler[name];

            handler[name] = (token: Token.Token): void => {
                this.lastCompleteToken = token;
                original.call(this.parser, token);
            };
        }
    }

    //WritableStream implementation
    override _write(chunk: string, _encoding: string, callback: () => void): void {
        if (typeof chunk !== 'string') {
            throw new TypeError('Parser can work only with string streams.');
        }

        if (this.cancelled) {
            callback();
            return;
        }

        // The tokenizer may invoke the callback synchronously (normal chunk) or defer it until a
        // suspended script is resumed. Wrap it so cancellation can settle an outstanding write
        // exactly once, even when cancel() is called re-entrantly from a parser callback.
        let settled = false;
        const settle = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            this.writeCallback = undefined;
            callback();
        };

        this.writeCallback = settle;
        this.parser.tokenizer.write(chunk, this.lastChunkWritten, settle);
    }

    // TODO [engine:node@>=16]: Due to issues with Node < 16, we are overriding `end` instead of `_final`.

    // oxlint-disable-next-line typescript/no-explicit-any
    override end(chunk?: any, encoding?: any, callback?: any): any {
        this.lastChunkWritten = true;
        super.end(chunk || '', encoding as BufferEncoding, callback as (() => void) | undefined);
    }

    /**
     * Cancels the streaming parse immediately and returns a verifiable snapshot of the progress so
     * far: the consumed UTF-16 offset, the last complete token and the current partial document.
     *
     * All chunks queued for backpressure in the Writable buffer, buffered input and pending
     * `document.write()` insertions are released, the parser cannot be resumed afterwards and the
     * stream is destroyed. The returned `document` is the live partial tree and can be serialized
     * with `serialize`.
     *
     * Calling `cancel()` repeatedly returns the same result object and has no additional effect.
     *
     * @example
     *
     * ```js
     * const preview = new ParserStream();
     * source.on('data', chunk => preview.write(chunk));
     * request.on('abort', () => {
     *     const { consumedOffset, lastToken, document } = preview.cancel();
     *     console.log(consumedOffset, lastToken?.tagName, serialize(document));
     * });
     * ```
     */
    public cancel(): ParserStreamCancelResult<T> {
        if (this.cancelResult !== null) {
            return this.cancelResult;
        }

        const result = this._snapshotCancellation();
        this.cancelResult = result;
        this._terminateCancellation();
        this.emit('cancel', result);

        return result;
    }

    /**
     * Abort-style alias for {@link cancel}, for integrations that drive cancellation from an
     * `AbortSignal` or use the `abort` naming convention.
     */
    public abort(): ParserStreamCancelResult<T> {
        return this.cancel();
    }

    /**
     * Destroys the stream. Unlike the base Writable implementation, an outstanding parse is torn
     * down and its input/queue references are released; a subsequent {@link cancel} returns the
     * cached cancellation snapshot.
     */
    override destroy(error?: Error): this {
        if (this.cancelResult === null) {
            this.cancelResult = this._snapshotCancellation();
            this._terminateCancellation(error);
        } else {
            super.destroy(error);
        }

        return this;
    }

    /** Builds the cancellation snapshot from the live parser state without releasing anything. */
    private _snapshotCancellation(): ParserStreamCancelResult<T> {
        const tokenizer = this.parser.tokenizer;

        // Deliver completed character runs so the partial tree includes all finished text. When
        // cancel() is invoked from inside a tokenizer callback (e.g. a 'script' listener), the
        // parsing loop is on the stack and the current character token was already emitted at the
        // token boundary; flushing there is both impossible and unnecessary.
        if (!tokenizer.parsingInProgress) {
            tokenizer.flushCharacters();
        }

        return {
            consumedOffset: tokenizer.getConsumedOffset(),
            lastToken: this.lastCompleteToken,
            document: this.parser.document,
        };
    }

    /** Stops parsing and drops every reference to unprocessed input and queued chunks. */
    private _terminateCancellation(error?: Error): void {
        this.cancelled = true;
        this.pendingHtmlInsertions.length = 0;

        const pendingWrite = this.writeCallback;
        this.writeCallback = undefined;

        // Destroy first: when the suspended `_write` callback is settled below, Node's Writable
        // state machine discards the buffered queue instead of dispatching its chunks to `_write`.
        if (!this.destroyed) {
            super.destroy(error);
        }

        this._clearWritableQueue();

        // Release the tokenizer's input string and in-progress token objects (which may hold
        // slices of the input buffer).
        this.parser.tokenizer.cancel();

        // Settle the write suspended at a script pause (or the current re-entrant write) exactly
        // once so the Writable write state does not stay pending.
        pendingWrite?.();

        // Reconcile counters after Node's write callback ran and drop any remaining queue entries.
        this._clearWritableQueue();
    }

    /**
     * Drops chunks held in the Writable internal buffer by synchronous writes that were queued
     * behind a suspended write (backpressure). Accesses the stream's internal state via a structural
     * cast so this stays independent of the `_writableState` type shape across Node versions.
     */
    private _clearWritableQueue(): void {
        const state = (this as unknown as { _writableState?: WritableQueueState })._writableState;

        if (Array.isArray(state?.buffered)) {
            state.buffered.length = 0;
        }

        if (typeof state?.length === 'number') {
            state.length = 0;
        }
    }
}

interface WritableQueueState {
    buffered?: unknown[];
    length?: number;
}

export interface ParserStream<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> {
    /**
     * Raised when parser encounters a `<script>` element. If this event has listeners, parsing will be suspended once
     * it is emitted. So, if `<script>` has the `src` attribute, you can fetch it, execute and then resume parsing just
     * like browsers do.
     *
     * @example
     *
     * ```js
     * const ParserStream = require('parse5-parser-stream');
     * const http = require('http');
     *
     * const parser = new ParserStream();
     *
     * parser.on('script', (scriptElement, documentWrite, resume) => {
     *     const src = scriptElement.attrs.find(({ name }) => name === 'src').value;
     *
     *     http.get(src, res => {
     *         // Fetch the script content, execute it with DOM built around `parser.document` and
     *         // `document.write` implemented using `documentWrite`.
     *         ...
     *         // Then resume parsing.
     *         resume();
     *     });
     * });
     *
     * parser.end('<script src="example.com/script.js"></script>');
     * ```
     *
     * @param event Name of the event
     * @param handler
     */
    on(
        event: 'script',
        handler: (scriptElement: T['element'], documentWrite: (html: string) => void, resume: () => void) => void,
    ): void;
    /**
     * Raised once when {@link ParserStream.cancel} runs, carrying the same cancellation snapshot
     * that `cancel()` returns.
     *
     * @param event Name of the event
     * @param handler
     */
    on(event: 'cancel', handler: (result: ParserStreamCancelResult<T>) => void): void;
    /**
     * Base event handler.
     *
     * @param event Name of the event
     * @param handler Event handler
     */
    // oxlint-disable-next-line typescript/no-explicit-any
    on(event: string, handler: (...args: any[]) => void): this;
}

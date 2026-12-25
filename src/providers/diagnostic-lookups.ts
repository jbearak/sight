/**
 * Lookups the diagnostics provider repeats for every diagnostic of a file.
 *
 * Each one indexes its input once, so a file with many diagnostics does
 * not scan the same list for each of them. An index is built for one
 * `get_diagnostics` run and dropped with it: nothing here watches for
 * later changes to the tables or text it was built from.
 */
import { Position } from 'vscode-languageserver';
import { ContextRange, LanguageContext } from '../context-tracker/types';
import { SymbolTable, VariableSymbol } from '../types';
import { DocumentLike, get_line_count, get_line_text } from '../utils/line-utils';
import { compare_positions } from '../utils/scope-position';

/** The Mata and Python parts of a file. */
export class EmbeddedRanges {
    /** Range starts, in order. */
    private readonly the_starts: Position[] = [];
    /** The latest end among the ranges up to and including each start. */
    private readonly the_latest_ends: Position[] = [];

    constructor(context_ranges: ContextRange[]) {
        const the_ranges = context_ranges
            .filter((my_range) => my_range.context !== LanguageContext.STATA)
            .map((my_range) => my_range.range)
            .sort((a, b) => compare_positions(a.start, b.start));
        let latest_end: Position | undefined;
        for (const my_range of the_ranges) {
            if (latest_end === undefined ||
                compare_positions(my_range.end, latest_end) > 0) {
                latest_end = my_range.end;
            }
            this.the_starts.push(my_range.start);
            this.the_latest_ends.push(latest_end);
        }
    }

    /** True if `position` is in one of the ranges, both ends included. */
    contains(position: Position): boolean {
        let low = 0;
        let high = this.the_starts.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (compare_positions(this.the_starts[middle], position) <= 0) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        return low > 0 &&
            compare_positions(this.the_latest_ends[low - 1], position) >= 0;
    }
}

/** Variables that files other than `document_uri` define. */
export class ExternalVariables {
    private readonly the_sorted_names =
        new Map<ReadonlyMap<string, VariableSymbol>, string[]>();

    constructor(private readonly document_uri: string) {}

    /**
     * True when another file defines the variable `name`, or one whose
     * name starts with it: Stata accepts an abbreviation of a variable
     * name (`su pri` for `price`), as the analyzer does for a file's own.
     */
    has(variables: ReadonlyMap<string, VariableSymbol>, name: string): boolean {
        if (this.is_external(variables.get(name))) {
            return true;
        }
        let the_names = this.the_sorted_names.get(variables);
        if (the_names === undefined) {
            the_names = [];
            for (const [my_name, my_symbol] of variables) {
                if (this.is_external(my_symbol)) {
                    the_names.push(my_name);
                }
            }
            the_names.sort();
            this.the_sorted_names.set(variables, the_names);
        }
        // Names that start with `name` sort together, from the first name
        // that is not before it.
        let low = 0;
        let high = the_names.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (the_names[middle] < name) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        return low < the_names.length && the_names[low].startsWith(name);
    }

    private is_external(symbol: VariableSymbol | undefined): boolean {
        return !!symbol?.sourceUri && symbol.sourceUri !== this.document_uri;
    }
}

/** Prefixes a program call may follow. Lowercase, as Stata requires. */
const CALL_PREFIXES = [
    'quietly ', 'qui ', 'capture ', 'cap ', 'noisily ', 'noi ',
    'nobreak ', 'break ',
];
const NAME_END_RE = /[ \t,]/;

/** True if `line` calls `program_name`: the name, then a break or the end. */
function starts_with_program(line: string, program_name: string): boolean {
    return line.startsWith(program_name) &&
        (line.length === program_name.length ||
            NAME_END_RE.test(line[program_name.length]));
}

/**
 * Macros that `c_local` in a called program sets in the calling file.
 *
 * The file's lines are read once, and only as far as the furthest line
 * asked about. Names are case-sensitive, as in Stata.
 */
export class CLocalCalls {
    /** Every macro some program sets. */
    private readonly the_settable = new Set<string>();
    /** Programs no line read so far calls, with the macros they set. */
    private readonly the_uncalled = new Map<string, string[]>();
    /** Names with a space or comma, from a macro in `program define`. */
    private readonly the_split_names: string[] = [];
    /** The first line that calls a program setting each macro. */
    private readonly the_first_calls = new Map<string, number>();
    private next_line = 0;

    constructor(
        programs: SymbolTable['programs'],
        private readonly document: DocumentLike
    ) {
        for (const [my_name, my_program] of programs) {
            if (!my_program.c_locals || my_program.c_locals.length === 0) {
                continue;
            }
            this.the_uncalled.set(my_name, my_program.c_locals);
            if (NAME_END_RE.test(my_name)) {
                this.the_split_names.push(my_name);
            }
            for (const my_macro of my_program.c_locals) {
                this.the_settable.add(my_macro);
            }
        }
    }

    /** True if a call on a line before `line` sets `macro_name`. */
    sets_before(macro_name: string, line: number): boolean {
        if (!this.the_settable.has(macro_name)) {
            return false;
        }
        const end_line = Math.min(line, get_line_count(this.document));
        while (this.next_line < end_line && this.the_uncalled.size > 0) {
            this.read_line(this.next_line);
            this.next_line++;
        }
        const first_call = this.the_first_calls.get(macro_name);
        return first_call !== undefined && first_call < line;
    }

    private read_line(line: number): void {
        const text = get_line_text(this.document, line).trim();
        if (text === '' || text.startsWith('*') || text.startsWith('//')) {
            return;
        }
        this.note_call(text, line);
        for (const my_prefix of CALL_PREFIXES) {
            if (text.startsWith(my_prefix)) {
                this.note_call(text.slice(my_prefix.length).trim(), line);
            }
        }
    }

    /** Record the program that `text` calls, if it is one of ours. */
    private note_call(text: string, line: number): void {
        const name_end = text.search(NAME_END_RE);
        this.note_program(name_end < 0 ? text : text.slice(0, name_end), line);
        for (const my_name of this.the_split_names) {
            if (starts_with_program(text, my_name)) {
                this.note_program(my_name, line);
            }
        }
    }

    private note_program(program_name: string, line: number): void {
        const the_macros = this.the_uncalled.get(program_name);
        if (the_macros === undefined) {
            return;
        }
        this.the_uncalled.delete(program_name);
        for (const my_macro of the_macros) {
            if (!this.the_first_calls.has(my_macro)) {
                this.the_first_calls.set(my_macro, line);
            }
        }
    }
}

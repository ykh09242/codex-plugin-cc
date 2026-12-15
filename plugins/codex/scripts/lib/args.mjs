export function parseArgs(argv, config = {}) {
  const valueOptions = new Set(config.valueOptions ?? []);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  // Value options that may be given more than once; their values collect into an array.
  const repeatableOptions = new Set(config.repeatableOptions ?? []);
  const setValue = (key, value) => {
    options[key] = repeatableOptions.has(key) ? [...(options[key] ?? []), value] : value;
  };
  const aliasMap = config.aliasMap ?? {};
  // A strict command takes only its own options and plain words (a job id): an option it does not
  // know is a mistake to report, not a word to pass along, wherever it stands before a "--".
  const strict = Boolean(config.strict);
  const options = {};
  const positionals = [];
  // Unrecognized --options seen before any positional text: almost certainly a mistyped or
  // unsupported flag rather than prompt text, so callers can warn or refuse.
  const unknownOptions = [];
  let passthrough = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (passthrough) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      passthrough = true;
      continue;
    }

    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    if (token.startsWith("--")) {
      // Split at the first "=" only, so values may contain "=" themselves.
      const body = token.slice(2);
      const separator = body.indexOf("=");
      const rawKey = separator === -1 ? body : body.slice(0, separator);
      const inlineValue = separator === -1 ? undefined : body.slice(separator + 1);
      const key = aliasMap[rawKey] ?? rawKey;

      if (booleanOptions.has(key)) {
        // Only true and false: reading any other value as "on" turned `--delete-threads=no` into
        // a delete.
        const inline = inlineValue?.toLowerCase();
        if (inline !== undefined && inline !== "true" && inline !== "false") {
          throw new Error(`--${rawKey} is on or off and takes no value; got "${token}". Use --${rawKey}, or --${rawKey}=false to turn it off.`);
        }
        options[key] = inline !== "false";
        continue;
      }

      if (valueOptions.has(key)) {
        const nextValue = inlineValue ?? argv[index + 1];
        if (nextValue === undefined) {
          throw new Error(`Missing value for --${rawKey}`);
        }
        setValue(key, nextValue);
        if (inlineValue === undefined) {
          index += 1;
        }
        continue;
      }

      if (strict) {
        throw new Error(`Unknown option ${separator === -1 ? token : `--${rawKey}`}.`);
      }
      if (positionals.length === 0) {
        unknownOptions.push(token);
      }
      positionals.push(token);
      continue;
    }

    const shortKey = token.slice(1);
    const key = aliasMap[shortKey] ?? shortKey;

    if (booleanOptions.has(key)) {
      options[key] = true;
      continue;
    }

    if (valueOptions.has(key)) {
      const nextValue = argv[index + 1];
      if (nextValue === undefined) {
        throw new Error(`Missing value for -${shortKey}`);
      }
      setValue(key, nextValue);
      index += 1;
      continue;
    }

    if (strict) {
      throw new Error(`Unknown option ${token}.`);
    }
    positionals.push(token);
  }

  return { options, positionals, unknownOptions };
}

const QUOTES = new Set(["'", "\""]);
// Inside the raw string a backslash only escapes these; elsewhere it stays, so text such as a
// regex (\d+) or a Windows path keeps its backslashes.
const ESCAPABLE = new Set(["'", "\"", "\\", " ", "\t"]);

function readQuotedText(text, start, quote) {
  let value = "";
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === quote) {
      return { value, closing: index };
    }
    if (text[index] !== "\\") {
      value += text[index];
      continue;
    }

    const slashesStart = index;
    while (text[index + 1] === "\\") {
      index += 1;
    }
    const slashes = index - slashesStart + 1;
    if (text[index + 1] !== quote) {
      value += text.slice(slashesStart, index + 1);
      continue;
    }
    // Preserve quoted paths and regexes. Only a run directly before this quote escapes it
    // (odd length) or escapes its own backslashes and leaves the quote as the closer (even).
    value += "\\".repeat(Math.floor(slashes / 2));
    if (slashes % 2 === 1) {
      value += quote;
      index += 1;
    }
  }
  return null;
}

/**
 * Splits a slash command's raw argument string into tokens. Quotes group words only when they
 * open a token (or follow "=") and have a matching closing quote, so apostrophes in ordinary
 * text, such as "the user's bug", stay literal instead of swallowing the rest of the line.
 */
export function splitRawArgumentString(raw) {
  const text = String(raw ?? "");
  const tokens = [];
  let current = "";
  let started = false;

  const finish = () => {
    if (started) {
      tokens.push(current);
    }
    current = "";
    started = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (character === "\\" && index + 1 < text.length && ESCAPABLE.has(text[index + 1])) {
      current += text[index + 1];
      started = true;
      index += 1;
      continue;
    }

    const opensQuote = QUOTES.has(character) && (!started || current.endsWith("="));
    if (opensQuote) {
      const quoted = readQuotedText(text, index + 1, character);
      if (quoted) {
        current += quoted.value;
        started = true;
        index = quoted.closing;
        continue;
      }
    }

    if (/\s/.test(character)) {
      finish();
      continue;
    }

    current += character;
    started = true;
  }

  finish();
  return tokens;
}
